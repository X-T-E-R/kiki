/**
 * Remote Kiki connections, GUI side: the space-switcher entries ("remote
 * spaces") and the two lists on Settings → Spaces — "Kikis I connect to"
 * (outbound) and "Kikis allowed to connect to me" (inbound).
 *
 * The records, the allow list and every credential live in the local control
 * home's server (`/api/remote-connections`); this window is a thin client that
 * holds none of them. A remote space is a real scope (`remote:<connectionId>`)
 * whose client reaches the remote Kiki through that home's broker, so two
 * connections that happen to share a session id never share a query cache, a
 * controller, a draft or a reading position.
 *
 * Between two Kikis the person moves three things by hand: this Kiki's identity,
 * an invitation, and the resulting connection form. `identityBlock` and
 * `invitationBlock` are that transfer format — one paste block each, carrying
 * the real target identity so nobody retypes a UUID.
 */

import { useQuery } from '@tanstack/react-query';
import { useDeferCatalogQueries } from './bootHydrationGate';

import type { ConnectionsFacade } from '@kiki/klient/http';
import {
  connectionPathSnapshotSchema,
  connectionPolicyPatchInputSchema,
  extractRelayTargetFingerprint,
  formatPairingUri,
  isDirectConnectionHost,
  normalizePairingCode,
  normalizeRelayEndpoint,
  parsePairingUri,
  relayStatusSchema,
  remoteConnectionSchema,
  type ActiveTransport,
  type ConnectionIdentity,
  type ConnectionPathSnapshot,
  type ConnectionPolicyPatchInput,
  type RelayStatus,
  type RemoteConnection,
  type SpacePlatform,
  type SshRemoteProfile,
} from '@kiki/protocol';
import type { I18nKey } from '@kiki/session-core/i18n';

import { fallbackOnEmbedForbidden, isForbiddenHttpError, shouldRetryInEmbed, useEmbedMode } from '../embed/embedContext';
import type { KikiClient } from './client';
import { isLocalOwnerRequiredError } from './peerAccess';
import { readHomeViewRoute } from './spaceViewState';

export { extractRelayTargetFingerprint, formatPairingUri, parsePairingUri };

export const REMOTE_SPACE_PREFIX = 'remote:';
const CONNECTION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UUID_PATTERN = CONNECTION_ID_PATTERN;
/** Past this age a space summary is shown as a stale reading, not as "now". */
export const REMOTE_SUMMARY_STALE_MS = 60_000;
const BLOCK_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;

export function isConnectionId(value: string): boolean {
  return CONNECTION_ID_PATTERN.test(value);
}

/** The storage/route/scope key of one remote space. */
export function remoteSpaceKey(connectionId: string): string {
  return `${REMOTE_SPACE_PREFIX}${connectionId}`;
}

/** The connection a space key names, or null for a local space. */
export function connectionIdOfSpaceKey(spaceKey: string): string | null {
  if (!spaceKey.startsWith(REMOTE_SPACE_PREFIX)) return null;
  const id = spaceKey.slice(REMOTE_SPACE_PREFIX.length);
  return isConnectionId(id) ? id : null;
}

/** The nav-scope identity pair a remote space is entered and compared by. */
export function remoteSpaceScope(connectionId: string): { readonly homeId: string; readonly scopeId: string } {
  const key = remoteSpaceKey(connectionId);
  return { homeId: key, scopeId: key };
}

/** A remote space's last page, or undefined when it has never been there. */
export function remoteViewRoute(connectionId: string): string | undefined {
  const key = remoteSpaceKey(connectionId);
  return readHomeViewRoute(key, key);
}

export const remoteConnectionKeys = {
  all: ['remote-connections'] as const,
  list: () => [...remoteConnectionKeys.all, 'list'] as const,
  inbound: () => [...remoteConnectionKeys.all, 'inbound'] as const,
  relays: () => [...remoteConnectionKeys.all, 'relays'] as const,
};

/** The connection control surface. Only a local/control client may own this. */
export function connectionsApi(client: KikiClient): ConnectionsFacade {
  const rest = client.klient.rest;
  if (rest === undefined) throw new Error('Remote connections need an HTTP connection to the server.');
  return rest.connections;
}

export function useRemoteConnections(
  client: KikiClient | null,
  options?: { readonly poll?: boolean; readonly staleTime?: number },
) {
  const embedMode = useEmbedMode();
  const deferCatalog = useDeferCatalogQueries();
  const poll = options?.poll !== false;
  return useQuery({
    queryKey: [...remoteConnectionKeys.list(), client?.baseUrl ?? null],
    queryFn: async () => {
      if (client === null) throw new Error('The local control connection is not ready.');
      return fallbackOnEmbedForbidden(embedMode, () => connectionsApi(client).list(), () => []);
    },
    placeholderData: (previous) => (previous !== undefined && previous.length > 0 ? previous : undefined),
    enabled: !deferCatalog && client !== null && client.klient?.rest?.connections !== undefined,
    retry: (failureCount, error) => shouldRetryInEmbed(embedMode, error, !isLocalOwnerRequiredError(error) && failureCount < 2),
    refetchInterval: (query) => (
      !poll || isLocalOwnerRequiredError(query.state.error) || (embedMode !== null && isForbiddenHttpError(query.state.error))
        ? false
        : 15_000
    ),
    refetchIntervalInBackground: false,
    refetchOnReconnect: true,
    refetchOnWindowFocus: poll,
    staleTime: options?.staleTime ?? 15_000,
  });
}

export function useInboundStatus(client: KikiClient | null) {
  return useQuery({
    queryKey: [...remoteConnectionKeys.inbound(), client?.baseUrl ?? null],
    queryFn: async () => {
      if (client === null) throw new Error('The local control connection is not ready.');
      return connectionsApi(client).inbound();
    },
    enabled: client !== null && client.klient?.rest?.connections !== undefined,
    retry: (failureCount, error) => !isLocalOwnerRequiredError(error) && failureCount < 2,
    refetchInterval: (query) => (isLocalOwnerRequiredError(query.state.error) ? false : 8_000),
    staleTime: 4_000,
  });
}

export function shouldAcceptRelayStatusRevision(
  current: RelayStatus | null | undefined,
  incoming: RelayStatus,
): boolean {
  if (current === null || current === undefined) return true;
  const curRev = current.revision;
  const nextRev = incoming.revision;
  if (typeof curRev === 'number' && typeof nextRev === 'number') {
    return nextRev >= curRev;
  }
  if (typeof curRev === 'number' && nextRev === undefined) {
    return false;
  }
  return true;
}

export async function updateRemoteConnectionPolicy(
  client: KikiClient,
  connectionId: string,
  patch: ConnectionPolicyPatchInput,
): Promise<RemoteConnection> {
  if (typeof client.updateRemoteConnectionPolicy === 'function') {
    return client.updateRemoteConnectionPolicy(connectionId, patch);
  }
  if (typeof client.requestApiJson === 'function') {
    const body = connectionPolicyPatchInputSchema.parse(patch);
    const raw = await client.requestApiJson<unknown>(
      'PATCH',
      `/remote-connections/${encodeURIComponent(connectionId)}/policy`,
      { body },
    );
    return remoteConnectionSchema.parse(raw);
  }
  throw new Error('Remote connection policy updates require an HTTP connection to the server.');
}

export function useRelayStatus(
  client: KikiClient | null,
  options?: { readonly enabled?: boolean },
) {
  const canRequest =
    options?.enabled !== false &&
    client !== null &&
    (typeof client.getRelayStatus === 'function' || typeof client.requestApiJson === 'function');
  return useQuery<RelayStatus | null>({
    queryKey: [...remoteConnectionKeys.relays(), client?.baseUrl ?? null],
    enabled: canRequest,
    staleTime: 30_000,
    retry: false,
    structuralSharing: (oldData, newData) => {
      const prev = oldData as RelayStatus | null | undefined;
      const next = newData as RelayStatus | null;
      if (next !== null && prev !== null && prev !== undefined && !shouldAcceptRelayStatusRevision(prev, next)) {
        return prev;
      }
      return next;
    },
    queryFn: async ({ signal }) => {
      if (client === null) return null;
      try {
        if (typeof client.getRelayStatus === 'function') {
          return await client.getRelayStatus(signal);
        }
        if (typeof client.requestApiJson === 'function') {
          const raw = await client.requestApiJson<unknown>('GET', '/remote-connections/relays', { signal });
          return relayStatusSchema.parse(raw);
        }
        return null;
      } catch {
        return null;
      }
    },
  });
}

export function deriveRelayStatusDotTone(
  status: RelayStatus | null | undefined,
): 'none' | 'idle' | 'ok' | 'warn' | 'error' {
  if (status === null || status === undefined) return 'none';
  if (status.localServer?.state === 'error') return 'error';
  const enabledNodes = status.nodes.filter((node) => node.enabled);
  const preferredId = status.policy?.preferredNodeId ?? undefined;
  const isFallback =
    preferredId !== undefined &&
    (Boolean(status.preferredFallbackReason) ||
      (status.homeNodeId !== undefined && status.homeNodeId !== preferredId));
  if (enabledNodes.some((node) => node.connected) || status.localServer?.state === 'running') {
    return isFallback ? 'warn' : 'ok';
  }
  if (enabledNodes.length > 0) {
    return enabledNodes.some((node) => Boolean(node.lastError)) ? 'warn' : 'idle';
  }
  return 'none';
}

// ---------------------------------------------------------------------------
// Purpose and state, as the record really says them.
// ---------------------------------------------------------------------------

/** Browsing (spaces, sessions, chat) is one purpose among several. */
export function hasGuiPurpose(record: RemoteConnection): boolean {
  return record.purposes.includes('gui');
}

/** A remote space can be entered: browsing allowed, switched on, not refused. */
export function browsableRemote(record: RemoteConnection): boolean {
  return hasGuiPurpose(record) && record.enabled && record.state !== 'disabled';
}

/** Purpose labels for the management rows; never inferred from the entry's existence. */
export function purposeKeys(record: RemoteConnection): I18nKey[] {
  const keys: I18nKey[] = [];
  if (hasGuiPurpose(record)) keys.push('st.remote.purpose.gui');
  if (record.purposes.includes('bridge')) keys.push('st.remote.purpose.bridge');
  return keys;
}

export type ExtendedRemoteConnectionState =
  | RemoteConnection['state']
  | 'degraded'
  | 'reconnecting';

export type ActiveRemoteTransportKind = ActiveTransport;

export interface ExtendedRemoteConnectionFields {
  readonly state: ExtendedRemoteConnectionState;
  readonly rawState: ExtendedRemoteConnectionState;
  readonly activeTransport?: ActiveRemoteTransportKind;
  readonly activeEndpoint?: string;
  readonly reversePeerGrantId?: string;
  readonly failureSinceAt?: number;
  readonly nextRetryAt?: number;
  readonly retryAttempt?: number;
  readonly forceRelay: boolean;
  readonly pathSnapshot?: ConnectionPathSnapshot;
}

const EXTENDED_STATES = new Set<string>([
  'online',
  'degraded',
  'reconnecting',
  'offline',
  'authentication_required',
  'identity_changed',
  'disabled',
]);

const ACTIVE_TRANSPORTS = new Set<string>([
  'lan',
  'tailscale',
  'https',
  'p2p_ice',
  'relay',
  'relay_transit',
  'peer_socket',
  'ssh',
  'ccp_tunnel',
]);

export function inferEndpointTransportKind(
  endpoint: string | undefined,
  record?: Pick<RemoteConnection, 'transport' | 'relayEndpoints'>,
): ActiveRemoteTransportKind | undefined {
  const kind = record?.transport?.kind;
  if (kind === 'ssh' || kind === 'ccp_tunnel' || kind === 'peer_socket') return kind;
  if (typeof endpoint !== 'string') {
    return (record?.relayEndpoints?.length ?? 0) > 0 ? 'relay' : undefined;
  }
  const trimmed = endpoint.trim();
  if (
    trimmed.startsWith('ws://') ||
    trimmed.startsWith('wss://') ||
    extractRelayTargetFingerprint(trimmed) !== undefined
  ) {
    return 'relay';
  }
  const net = endpointNetworkKind(trimmed);
  if (net === 'lan') return 'lan';
  if (net === 'tailscale') return 'tailscale';
  if (net === 'https') return 'https';
  if ((record?.relayEndpoints?.length ?? 0) > 0) return 'relay';
  return undefined;
}

/**
 * Narrow typed reader for additive connection fields produced by `kap-server`
 * while remaining 100% compatible with older servers.
 * Promotes `online` links with `rttMs >= 1000` to `'degraded'`.
 */
export function readExtendedRemoteConnection(
  record: RemoteConnection,
): ExtendedRemoteConnectionFields {
  const bag = record as unknown as Record<string, unknown>;
  const wireState = typeof bag['state'] === 'string' && EXTENDED_STATES.has(bag['state'])
    ? (bag['state'] as ExtendedRemoteConnectionState)
    : record.state;
  const parsedSnapshot =
    record.pathSnapshot !== undefined
      ? connectionPathSnapshotSchema.safeParse(record.pathSnapshot)
      : undefined;
  const pathSnapshot = parsedSnapshot?.success ? parsedSnapshot.data : undefined;
  const measuredRtt = pathSnapshot?.rttMs ?? record.rttMs;
  const effectiveState: ExtendedRemoteConnectionState =
    wireState === 'online' && typeof measuredRtt === 'number' && measuredRtt >= 1000
      ? 'degraded'
      : wireState;
  const wireActiveEndpoint =
    typeof bag['activeEndpoint'] === 'string' && bag['activeEndpoint'].trim() !== ''
      ? bag['activeEndpoint'].trim()
      : undefined;
  const wireTransport =
    pathSnapshot !== undefined
      ? pathSnapshot.carrier
      : typeof bag['activeTransport'] === 'string' && ACTIVE_TRANSPORTS.has(bag['activeTransport'])
        ? (bag['activeTransport'] as ActiveRemoteTransportKind)
        : inferEndpointTransportKind(wireActiveEndpoint ?? record.endpoint, record);
  const reversePeerGrantId =
    typeof bag['reversePeerGrantId'] === 'string' && bag['reversePeerGrantId'] !== ''
      ? bag['reversePeerGrantId']
      : undefined;
  const failureSinceAt =
    typeof bag['failureSinceAt'] === 'number' && Number.isFinite(bag['failureSinceAt'])
      ? bag['failureSinceAt']
      : undefined;
  const nextRetryAt =
    typeof bag['nextRetryAt'] === 'number' && Number.isFinite(bag['nextRetryAt'])
      ? bag['nextRetryAt']
      : undefined;
  const retryAttempt =
    typeof bag['retryAttempt'] === 'number' && Number.isFinite(bag['retryAttempt'])
      ? bag['retryAttempt']
      : undefined;
  const forceRelay = bag['forceRelay'] === true;
  return {
    state: !record.enabled ? 'disabled' : effectiveState,
    rawState: wireState,
    forceRelay,
    ...(pathSnapshot !== undefined ? { pathSnapshot } : {}),
    ...(wireTransport !== undefined ? { activeTransport: wireTransport } : {}),
    ...(wireActiveEndpoint !== undefined ? { activeEndpoint: wireActiveEndpoint } : {}),
    ...(reversePeerGrantId !== undefined ? { reversePeerGrantId } : {}),
    ...(failureSinceAt !== undefined ? { failureSinceAt } : {}),
    ...(nextRetryAt !== undefined ? { nextRetryAt } : {}),
    ...(retryAttempt !== undefined ? { retryAttempt } : {}),
  };
}

export function isRemoteReachableState(state: ExtendedRemoteConnectionState): boolean {
  return state === 'online' || state === 'degraded';
}

export function isRemoteReachable(record: RemoteConnection): boolean {
  return record.enabled && isRemoteReachableState(readExtendedRemoteConnection(record).state);
}

export function formatCompactRtt(rttMs: number | undefined): string | undefined {
  if (typeof rttMs !== 'number' || !Number.isFinite(rttMs) || rttMs < 0) return undefined;
  return rttMs >= 1000 ? `${(rttMs / 1000).toFixed(1)}s` : `${Math.round(rttMs)} ms`;
}

export function formatByteCount(bytes: number | undefined): string | undefined {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return undefined;
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kib = bytes / 1024;
  if (kib < 1024) return `${kib >= 100 ? Math.round(kib) : kib.toFixed(1)} KiB`;
  const mib = kib / 1024;
  if (mib < 1024) return `${mib >= 100 ? Math.round(mib) : mib.toFixed(1)} MiB`;
  const gib = mib / 1024;
  return `${gib.toFixed(2)} GiB`;
}

function remoteRecordRank(record: RemoteConnection): number {
  if (!record.enabled) return 0;
  const { state } = readExtendedRemoteConnection(record);
  if (state === 'online') return 4;
  if (state === 'degraded') return 3;
  if (state === 'reconnecting') return 2;
  return 1;
}

/**
 * Coalesces duplicate GUI `RemoteConnection` records targeting the same `homeId`
 * and drops self-loopback peers matching `localServerHomeId`.
 */
export function dedupeCanonicalGuiConnections(
  records: readonly RemoteConnection[],
  localServerHomeId?: string,
): RemoteConnection[] {
  const byHome = new Map<string, RemoteConnection>();
  const order: string[] = [];
  for (const record of records) {
    if (!hasGuiPurpose(record)) continue;
    const homeId = record.target?.homeId;
    if (localServerHomeId !== undefined && homeId !== undefined && homeId === localServerHomeId) continue;
    const key = homeId || record.id;
    const existing = byHome.get(key);
    if (existing === undefined) {
      order.push(key);
      byHome.set(key, record);
      continue;
    }
    const nextRank = remoteRecordRank(record);
    const prevRank = remoteRecordRank(existing);
    if (
      nextRank > prevRank ||
      (nextRank === prevRank && (record.lastConnectedAt ?? 0) > (existing.lastConnectedAt ?? 0))
    ) {
      byHome.set(key, record);
    }
  }
  return order.map((key) => byHome.get(key)!);
}

export function connectionStateKey(state: ExtendedRemoteConnectionState): I18nKey {
  return `st.remote.state.${state}` as I18nKey;
}

export type RemoteStateTone =
  | 'online'
  | 'degraded'
  | 'reconnecting'
  | 'attention'
  | 'offline'
  | 'muted';

export function connectionStateTone(state: ExtendedRemoteConnectionState): RemoteStateTone {
  if (state === 'online') return 'online';
  if (state === 'degraded') return 'degraded';
  if (state === 'reconnecting') return 'reconnecting';
  if (state === 'authentication_required' || state === 'identity_changed') return 'attention';
  if (state === 'disabled') return 'muted';
  return 'offline';
}

// ---------------------------------------------------------------------------
// Readings that stay honest when the other side is away.
// ---------------------------------------------------------------------------

export interface RemoteSummaryView {
  readonly busy: number;
  readonly needsYou: number;
  readonly asOf: number | undefined;
  readonly stale: boolean;
  readonly platform?: SpacePlatform;
  readonly borrowableTools?: number;
  readonly rttMs?: number;
}

export function spacePlatformLabel(platform: SpacePlatform): 'Windows' | 'Linux' | 'macOS';
export function spacePlatformLabel(platform: SpacePlatform | undefined): 'Windows' | 'Linux' | 'macOS' | undefined;
export function spacePlatformLabel(platform: SpacePlatform | undefined): 'Windows' | 'Linux' | 'macOS' | undefined {
  switch (platform) {
    case 'win32':
      return 'Windows';
    case 'linux':
      return 'Linux';
    case 'darwin':
      return 'macOS';
    default:
      return undefined;
  }
}

/**
 * Busy and waiting counts from the last background summary. Offline keeps the
 * last known numbers and marks them stale; nothing is shown as a fresh zero.
 */
export function remoteSummaryView(record: RemoteConnection, now = Date.now()): RemoteSummaryView | null {
  const summary = record.summary;
  if (summary === undefined) return null;
  return {
    busy: summary.value.busy_sessions,
    needsYou: summary.value.needs_you_sessions,
    asOf: summary.lastSeen,
    stale: summary.stale || now - summary.lastSeen > REMOTE_SUMMARY_STALE_MS,
    platform: summary.value.platform,
    borrowableTools: summary.value.borrowable_tool_count,
    rttMs: record.rttMs,
  };
}

/** `host:port` — the address belongs in the secondary position, never the name. */
export function connectionAddress(endpoint: string): string {
  try {
    const url = new URL(endpoint);
    return url.port === '' ? url.hostname : `${url.hostname}:${url.port}`;
  } catch {
    return endpoint;
  }
}

export type EndpointNetworkKind = 'lan' | 'tailscale' | 'https' | 'other';

/** Classifies a suggested pairing endpoint so pills can label LAN vs Tailscale vs HTTPS. */
export function endpointNetworkKind(endpoint: string): EndpointNetworkKind {
  try {
    const url = new URL(endpoint);
    const bare = url.hostname.toLowerCase().replaceAll(/^\[|\]$/g, '');
    if (bare.endsWith('.ts.net') || bare.endsWith('.tailscale.net') || bare.startsWith('fd7a:115c:a1e0:')) {
      return 'tailscale';
    }
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare);
    if (ipv4 !== null) {
      const a = Number(ipv4[1]);
      const b = Number(ipv4[2]);
      if (a === 100 && b >= 64 && b <= 127) return 'tailscale';
      if (a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)) return 'lan';
    }
    if (bare.endsWith('.local')) return 'lan';
    return url.protocol === 'https:' ? 'https' : 'other';
  } catch {
    return 'other';
  }
}

/** A UUID/host id that is recognizable without printing the whole thing. */
export function fingerprint(value: string, head = 8, tail = 4): string {
  const text = value.trim();
  if (text.length <= head + tail + 1) return text;
  return `${text.slice(0, head)}…${text.slice(-tail)}`;
}

// ---------------------------------------------------------------------------
// What the person carries between the two machines.
// ---------------------------------------------------------------------------

const IDENTITY_BLOCK_KIND = 'kiki.identity/1';
const INVITATION_BLOCK_KIND = 'kiki.connection-invitation/1';

function isIdentity(value: unknown): value is ConnectionIdentity {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<ConnectionIdentity>;
  return typeof record.homeId === 'string' && UUID_PATTERN.test(record.homeId) &&
    typeof record.hostId === 'string' && record.hostId !== '' && record.hostId.length <= 128 && record.protocol === 1;
}

/** This Kiki's own identity, to send to the other machine's owner. */
export function identityBlock(identity: ConnectionIdentity, label?: string): string {
  return JSON.stringify({ kiki: IDENTITY_BLOCK_KIND, identity, label });
}

/** The invitation issued on the other Kiki, with the target identity it binds. */
export function invitationBlock(input: { readonly invitation: string; readonly target: ConnectionIdentity; readonly label?: string }): string {
  return JSON.stringify({ kiki: INVITATION_BLOCK_KIND, invitation: input.invitation, target: input.target, label: input.label });
}

export type IdentityBlockRead =
  | { readonly ok: true; readonly identity: ConnectionIdentity; readonly label?: string }
  | { readonly ok: false; readonly problem: I18nKey };

export type InvitationBlockRead =
  | { readonly ok: true; readonly invitation: string; readonly target: ConnectionIdentity; readonly label?: string }
  | { readonly ok: false; readonly problem: I18nKey };

function parseBlock(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text.trim());
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export function readIdentityBlock(text: string): IdentityBlockRead {
  if (BLOCK_TOKEN_PATTERN.test(text.trim())) return { ok: false, problem: 'st.remote.paste.invitationOnly' };
  const block = parseBlock(text);
  if (block === null) return { ok: false, problem: 'st.remote.paste.invalid' };
  if (block['kiki'] !== IDENTITY_BLOCK_KIND || !isIdentity(block['identity'])) return { ok: false, problem: 'st.remote.paste.notIdentity' };
  const label = typeof block['label'] === 'string' && block['label'] !== '' ? block['label'] : undefined;
  return { ok: true, identity: block['identity'], label };
}

export function readInvitationBlock(text: string): InvitationBlockRead {
  // A bare code is a real thing a person can paste; it just cannot carry the
  // target identity, which the connection form must send back unchanged.
  if (BLOCK_TOKEN_PATTERN.test(text.trim())) return { ok: false, problem: 'st.remote.paste.targetMissing' };
  const block = parseBlock(text);
  if (block === null) return { ok: false, problem: 'st.remote.paste.invalid' };
  if (block['kiki'] !== INVITATION_BLOCK_KIND) return { ok: false, problem: 'st.remote.paste.notInvitation' };
  const invitation = block['invitation'];
  if (typeof invitation !== 'string' || !BLOCK_TOKEN_PATTERN.test(invitation)) return { ok: false, problem: 'st.remote.paste.invalid' };
  if (!isIdentity(block['target'])) return { ok: false, problem: 'st.remote.paste.targetMissing' };
  const label = typeof block['label'] === 'string' && block['label'] !== '' ? block['label'] : undefined;
  return { ok: true, invitation, target: block['target'], label };
}

/**
 * The typed profile an SSH plan takes, from a profile the person already saved.
 * `home@` is how the OpenSSH-style root carries the user; a saved host that
 * names one keeps it, and an alias is passed through as the alias it is.
 */
export function remoteProfileFor(host: {
  readonly id: string;
  readonly name: string;
  readonly hostname?: string | undefined;
  readonly user?: string | undefined;
  readonly port?: number | undefined;
  readonly identityFile?: string | undefined;
  readonly roots?: readonly string[] | undefined;
}, defaultHome: string): SshRemoteProfile {
  const first = (host.roots ?? [])[0] ?? defaultHome;
  const home = first.replace(/^home@/, '');
  return {
    id: host.id,
    label: host.name,
    target: host.hostname === undefined || host.hostname === ''
      ? { kind: 'alias', alias: host.id }
      : { kind: 'host', hostname: host.hostname, username: host.user, port: host.port },
    identityFile: host.identityFile,
    releaseChannel: 'stable',
    remoteHome: home,
    remoteExecutable: 'kiki',
    remoteShell: 'posix',
  };
}

/** The `home@host:port` a saved profile points at, for its own summary line. */
export function sshRemoteHomeLabel(profile: SshRemoteProfile): string {
  const host = profile.target.kind === 'host' ? profile.target.hostname : profile.target.alias;
  return `home@${host}${profile.target.kind === 'host' && profile.target.port !== undefined ? `:${profile.target.port}` : ''}`;
}

// ---------------------------------------------------------------------------
// Field checks the server would also make, said before the round trip.
// ---------------------------------------------------------------------------

/** Adds http:// for a direct host and https:// otherwise, when the scheme was left off. */
export function completeConnectionEndpoint(raw: string): string {
  const text = raw.trim();
  if (text === '' || /^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return text;
  const host = text.split('/')[0] ?? text;
  const name = host.startsWith('[') ? host.slice(1, host.indexOf(']')) : host.split(':')[0] ?? host;
  return `${isDirectConnectionHost(name) ? 'http' : 'https'}://${text}`;
}

/** Mirrors the server's endpoint rules so the answer arrives while typing. */
export function endpointIssue(raw: string): I18nKey | null {
  const text = raw.trim();
  if (text === '') return 'st.remote.endpoint.required';
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return 'st.remote.endpoint.invalid';
  }
  if (url.protocol === 'ws:' || url.protocol === 'wss:') {
    if (normalizeRelayEndpoint(text) !== undefined) return null;
    if (url.protocol === 'ws:' && !isDirectConnectionHost(url.hostname)) return 'st.remote.endpoint.tls';
    return 'st.remote.endpoint.invalid';
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username !== '' || url.password !== '' ||
      url.search !== '' || url.hash !== '' || (url.pathname !== '/' && url.pathname !== '')) {
    return 'st.remote.endpoint.invalid';
  }
  if (url.protocol !== 'https:' && !isDirectConnectionHost(url.hostname)) return 'st.remote.endpoint.tls';
  return null;
}

export function labelIssue(raw: string): I18nKey | null {
  const text = raw.trim();
  if (text === '') return null;
  return text.length > 128 ? 'st.remote.label.tooLong' : null;
}

/** The 4+4 code, after trimming, case folding and an optional hyphen. */
export function pairingCodeIssue(raw: string): I18nKey | null {
  const text = raw.trim();
  if (text === '') return 'st.remote.code.required';
  return normalizePairingCode(text) === undefined ? 'st.remote.code.invalid' : null;
}

/** Uppercase and insert the hyphen as the eight characters arrive. */
export function formatPairingCode(raw: string): string {
  const compact = raw.toUpperCase().replaceAll(/[^23456789ABCDEFGHJKLMNPQRSTUVWXYZ]/g, '').slice(0, 8);
  return compact.length <= 4 ? compact : `${compact.slice(0, 4)}-${compact.slice(4)}`;
}
