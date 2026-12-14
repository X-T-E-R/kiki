/**
 * Personal multi-device auto-sync REST adapter and pure helpers.
 *
 * Delegates every HTTP call to the canonical `klient.rest.personalSync`
 * facade over the local control client, normalizing `RPCError` into `ApiError`
 * so server error messages flow cleanly through `@kiki/session-core/i18n`.
 */

import { useQuery } from '@tanstack/react-query';
import { diffLines } from 'diff';
import { renderSVG } from 'uqr';

import type { HttpRestFacade } from '@kiki/klient';
import { RPCError } from '@kiki/klient';
import { HTTP_TRANSPORT_TIMEOUT_REASON } from '@kiki/klient/http';
import type { PersonalSyncJoinPhase, PersonalSyncSpaceStatus, PersonalSyncStatus } from '@kiki/protocol';
import { translate } from '@kiki/session-core/i18n';

import { API_CODES, ApiError, type KikiClient } from './client';

export type PersonalSyncApi = HttpRestFacade['personalSync'];

export const SELF_HOST_STORE_COMMAND = 'kiki sync store serve --data-dir ~/.kiki-sync-store';
export const PERSONAL_SYNC_POLL_INTERVAL_MS = 10_000;

export type PersonalSyncOverviewKind =
  | 'syncing'
  | 'error'
  | 'attention'
  | 'paused'
  | 'waiting'
  | 'pending'
  | 'synced';

export interface PersonalSyncOverviewState {
  readonly kind: PersonalSyncOverviewKind;
  readonly attentionCount: number;
  readonly pendingUploadCount: number;
  readonly pendingApplyCount: number;
  readonly spaceError?: string;
}

export interface ParsedJoinUri {
  readonly vaultId: string;
  readonly inviteId: string;
  readonly sasCode: string;
  readonly storeUrl: string;
}

export interface PersonalSyncJoinRequestItem {
  readonly inviteId: string;
  readonly deviceId: string;
  readonly label?: string;
  readonly platform?: string;
  readonly submittedAt?: string;
  readonly sasConfirmCode?: string;
}

export interface TextDiffLine {
  readonly id: string;
  readonly kind: 'added' | 'removed' | 'unchanged';
  readonly text: string;
}

interface PersonalSyncOverrideClient {
  readonly personalSync?: PersonalSyncApi;
}

const clientScopes = new WeakMap<object, number>();
let nextClientScope = 0;

function clientScope(client: KikiClient | null): number | null {
  if (client === null) return null;
  let scope = clientScopes.get(client);
  if (scope === undefined) {
    scope = ++nextClientScope;
    clientScopes.set(client, scope);
  }
  return scope;
}

export const personalSyncKeys = {
  all: ['personal-sync'] as const,
  status: (client: KikiClient | null) => ['personal-sync', 'status', clientScope(client)] as const,
  joinRequests: (client: KikiClient | null) => ['personal-sync', 'join-requests', clientScope(client)] as const,
};

function toApiError(error: unknown): unknown {
  if (error instanceof RPCError) {
    const timedOut = error.reason === HTTP_TRANSPORT_TIMEOUT_REASON;
    return new ApiError({
      code: timedOut ? API_CODES.TIMEOUT : error.code,
      msg: timedOut ? error.message.replace('call timed out', translate('en', 'common.requestTimedOut')) : error.message,
      data: error.data ?? null,
      details: error.details,
      request_id: error.requestId,
      source: error.source,
      reason: error.reason,
    });
  }
  return error;
}

function wrapFacade(facade: PersonalSyncApi): PersonalSyncApi {
  const wrap = <Args extends readonly unknown[], Result>(
    fn: (...args: Args) => Promise<Result>,
  ): ((...args: Args) => Promise<Result>) => {
    return async (...args: Args) => {
      try {
        return await fn(...args);
      } catch (error) {
        throw toApiError(error);
      }
    };
  };

  return {
    status: wrap(facade.status.bind(facade)),
    devices: wrap(facade.devices.bind(facade)),
    init: wrap(facade.init.bind(facade)),
    createInvite: wrap(facade.createInvite.bind(facade)),
    listJoinRequests: wrap(facade.listJoinRequests.bind(facade)),
    cancelInvite: wrap(facade.cancelInvite.bind(facade)),
    join: wrap(facade.join.bind(facade)),
    joinStatus: wrap(facade.joinStatus.bind(facade)),
    joinPreview: wrap(facade.joinPreview.bind(facade)),
    joinConfirm: wrap(facade.joinConfirm.bind(facade)),
    approve: wrap(facade.approve.bind(facade)),
    removeDevice: wrap(facade.removeDevice.bind(facade)),
    syncNow: wrap(facade.syncNow.bind(facade)),
    pause: wrap(facade.pause.bind(facade)),
    resume: wrap(facade.resume.bind(facade)),
    leave: wrap(facade.leave.bind(facade)),
    spaceStatus: wrap(facade.spaceStatus.bind(facade)),
    conflicts: wrap(facade.conflicts.bind(facade)),
    resolveConflict: wrap(facade.resolveConflict.bind(facade)),
    setAvailability: wrap(facade.setAvailability.bind(facade)),
    enableOnDemand: wrap(facade.enableOnDemand.bind(facade)),
    setException: wrap(facade.setException.bind(facade)),
    batchToggle: wrap(facade.batchToggle.bind(facade)),
    commandStatus: wrap(facade.commandStatus.bind(facade)),
    grantCredential: wrap(facade.grantCredential.bind(facade)),
    rotateCredential: wrap(facade.rotateCredential.bind(facade)),
    revokeCredential: wrap(facade.revokeCredential.bind(facade)),
    listCredentialShares: wrap(facade.listCredentialShares.bind(facade)),
    listSupplements: wrap(facade.listSupplements.bind(facade)),
    putSupplement: wrap(facade.putSupplement.bind(facade)),
    deleteSupplement: wrap(facade.deleteSupplement.bind(facade)),
    setMemoryLane: wrap(facade.setMemoryLane.bind(facade)),
  };
}

const wrappedFacades = new WeakMap<PersonalSyncApi, PersonalSyncApi>();

/**
 * Returns the canonical `klient.rest.personalSync` facade for the local
 * control client (or the test override seam when attached to a mock client).
 */
export function personalSyncApi(client: KikiClient): PersonalSyncApi {
  const override = (client as PersonalSyncOverrideClient).personalSync;
  if (override !== undefined) return override;
  const facade = client.klient?.rest?.personalSync;
  if (facade === undefined) {
    throw new Error('Personal sync requires an HTTP connection to the local Kiki server.');
  }
  let wrapped = wrappedFacades.get(facade);
  if (wrapped === undefined) {
    wrapped = wrapFacade(facade);
    wrappedFacades.set(facade, wrapped);
  }
  return wrapped;
}

export function usePersonalSyncStatus(client: KikiClient | null) {
  return useQuery<PersonalSyncStatus>({
    queryKey: personalSyncKeys.status(client),
    queryFn: () => {
      if (client === null) throw new Error('The local space connection is not ready.');
      return personalSyncApi(client).status();
    },
    enabled: client !== null,
    staleTime: 5_000,
    refetchInterval: PERSONAL_SYNC_POLL_INTERVAL_MS,
    refetchOnWindowFocus: true,
    retry: false,
  });
}

export function usePersonalSyncJoinRequests(client: KikiClient | null, enabled: boolean) {
  return useQuery<readonly PersonalSyncJoinRequestItem[]>({
    queryKey: personalSyncKeys.joinRequests(client),
    queryFn: async () => {
      if (client === null) return [];
      const result = await personalSyncApi(client).listJoinRequests();
      return normalizeJoinRequests(result.requests);
    },
    enabled: client !== null && enabled,
    staleTime: 5_000,
    refetchInterval: PERSONAL_SYNC_POLL_INTERVAL_MS,
    refetchOnWindowFocus: true,
    retry: false,
  });
}

export function resolveJoinPhase(status: PersonalSyncStatus): PersonalSyncJoinPhase {
  if (status.joinPhase !== undefined) return status.joinPhase;
  return status.initialized ? 'joined' : 'uninitialized';
}

export function extractSpaceError(space?: PersonalSyncSpaceStatus): string | undefined {
  if (space === undefined) return undefined;
  if (typeof space.lastError === 'string' && space.lastError.trim() !== '') return space.lastError.trim();
  const cycleError = (space as Record<string, unknown>)['cycleError'];
  if (typeof cycleError === 'string' && cycleError.trim() !== '') return cycleError.trim();
  return undefined;
}

export function derivePersonalSyncOverview(
  status: PersonalSyncStatus,
  activeSpace: PersonalSyncSpaceStatus | undefined,
  syncing: boolean,
): PersonalSyncOverviewState {
  const joinPhase = resolveJoinPhase(status);
  const openConflictsCount = activeSpace?.unresolvedConflicts.filter((entry) => entry.state !== 'resolved').length ?? 0;
  const invalidCount = activeSpace?.localInvalid.length ?? 0;
  const attentionCount = openConflictsCount + invalidCount;
  const pendingUploadCount = activeSpace?.pendingUploadCount ?? 0;
  const pendingApplyCount = activeSpace !== undefined
    ? Math.max(0, activeSpace.remoteHeadSeq - activeSpace.appliedSeq)
    : 0;
  const spaceError = extractSpaceError(activeSpace)
    ?? status.spaces.map((entry) => extractSpaceError(entry)).find((msg) => msg !== undefined);
  const paused = activeSpace?.paused === true;
  const allSpacesJoined = status.spaces.length > 0 && status.spaces.every((entry) => entry.joined);

  let kind: PersonalSyncOverviewKind;
  if (syncing) {
    kind = 'syncing';
  } else if (spaceError !== undefined) {
    kind = 'error';
  } else if (attentionCount > 0) {
    kind = 'attention';
  } else if (paused) {
    kind = 'paused';
  } else if (!status.running || joinPhase !== 'joined' || activeSpace === undefined || !allSpacesJoined) {
    kind = 'waiting';
  } else if (pendingUploadCount > 0 || pendingApplyCount > 0) {
    kind = 'pending';
  } else {
    kind = 'synced';
  }

  return {
    kind,
    attentionCount,
    pendingUploadCount,
    pendingApplyCount,
    spaceError,
  };
}

export function isConflictRefreshError(error: unknown): boolean {
  if (error instanceof ApiError) {
    if (error.code === 40901 || error.code === 409) return true;
  }
  if (error instanceof RPCError) {
    if (error.code === 40901 || error.code === 409) return true;
  }
  if (error instanceof Error) {
    return /CONCURRENT_UPDATE|RESOLUTION_NOT_APPLIED|NO_COMMON_BASE|\b409\b/.test(error.message);
  }
  if (isPlainRecord(error)) {
    const code = error['code'];
    const msg = error['msg'] ?? error['message'];
    if (code === 40901 || code === 409) return true;
    if (typeof msg === 'string' && /CONCURRENT_UPDATE|RESOLUTION_NOT_APPLIED|NO_COMMON_BASE|\b409\b/.test(msg)) return true;
  }
  return false;
}

export function parseJoinUriMeta(raw: string): ParsedJoinUri | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  try {
    const parsed = new URL(trimmed);
    const vaultId = parsed.searchParams.get('vault')?.trim() ?? '';
    const inviteId = parsed.searchParams.get('invite')?.trim() ?? '';
    const sasCode = parsed.searchParams.get('sas')?.trim() ?? '';
    const storeUrl = parsed.searchParams.get('store')?.trim() ?? '';
    if (vaultId === '' || inviteId === '' || sasCode === '' || storeUrl === '') return null;
    return { vaultId, inviteId, sasCode, storeUrl };
  } catch {
    return null;
  }
}

export function isValidStoreUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed === '') return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function extractRealSasConfirmCode(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.length > 16) return undefined;
  const digits = trimmed.replaceAll(/[\s-]+/g, '');
  return /^\d{6}$/.test(digits) ? digits : undefined;
}

export function normalizeJoinRequests(raw: readonly unknown[]): PersonalSyncJoinRequestItem[] {
  const out: PersonalSyncJoinRequestItem[] = [];
  for (const entry of raw) {
    if (!isPlainRecord(entry)) continue;
    const device = isPlainRecord(entry['device']) ? entry['device'] : entry;
    const deviceId = typeof device['deviceId'] === 'string' ? device['deviceId'] : '';
    if (deviceId === '') continue;
    const inviteId = typeof entry['inviteId'] === 'string' ? entry['inviteId'] : '';
    const label = typeof device['label'] === 'string' && device['label'].trim() !== '' ? device['label'].trim() : undefined;
    const platform = typeof device['platform'] === 'string' && device['platform'].trim() !== '' ? device['platform'].trim() : undefined;
    const submittedAt = typeof entry['submittedAt'] === 'string' ? entry['submittedAt'] : undefined;
    const sasConfirmCode = extractRealSasConfirmCode(entry['sasConfirmCode']);
    out.push({ inviteId, deviceId, label, platform, submittedAt, sasConfirmCode });
  }
  return out;
}

export function personalSyncQrImage(value: string): string | undefined {
  if (value.length === 0) return undefined;
  try {
    const svg = renderSVG(value, {
      ecc: 'M',
      border: 2,
      pixelSize: 1,
      whiteColor: '#fbfaf6',
      blackColor: '#1b1a17',
    }).replace('<svg ', '<svg shape-rendering="crispEdges" ');
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  } catch {
    return undefined;
  }
}

export function formatPlatform(platform?: string): string {
  if (platform === undefined || platform === '') return '';
  switch (platform.toLowerCase()) {
    case 'darwin':
    case 'macos':
      return 'macOS';
    case 'win32':
    case 'windows':
      return 'Windows';
    case 'linux':
      return 'Linux';
    default:
      return platform;
  }
}

export function formatShortId(id: string): string {
  if (id.length <= 12) return id;
  return `${id.slice(0, 6)}…${id.slice(-4)}`;
}

export function formatSasDisplay(raw: string): string {
  const clean = raw.trim().toUpperCase();
  const compact = clean.replaceAll(/[\s-]+/g, '');
  if (/^\d{6}$/.test(compact)) return `${compact.slice(0, 3)} ${compact.slice(3)}`;
  if (clean.length <= 16) return clean;
  return '';
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatStoreHost(storeUrl?: string): string {
  if (storeUrl === undefined || storeUrl.trim() === '') return '';
  try {
    return new URL(storeUrl).host;
  } catch {
    return storeUrl;
  }
}

export function computeTextDiff(localText?: string, remoteText?: string): TextDiffLine[] {
  if (localText === undefined && remoteText === undefined) return [];
  const changes = diffLines(localText ?? '', remoteText ?? '');
  const lines: TextDiffLine[] = [];
  let seq = 0;
  for (const part of changes) {
    const kind: TextDiffLine['kind'] = part.added ? 'added' : part.removed ? 'removed' : 'unchanged';
    const rawLines = part.value.replaceAll('\r\n', '\n').split('\n');
    if (rawLines.length > 0 && rawLines.at(-1) === '') rawLines.pop();
    for (const text of rawLines) {
      seq += 1;
      lines.push({ id: `${kind}:${seq}`, kind, text });
    }
  }
  return lines;
}
