import type { RemoteConnection } from '@kiki/protocol';

import { useI18n } from '../../../i18n';
import {
  connectionAddress,
  formatCompactRtt,
  inferEndpointTransportKind,
  isRemoteReachableState,
  readExtendedRemoteConnection,
  type ActiveRemoteTransportKind,
} from '../../../lib/remoteConnections';
import { Icon } from '../../icons';

export interface CandidateRouteItem {
  readonly endpoint: string;
  readonly displayAddress: string;
  readonly transport: ActiveRemoteTransportKind;
  readonly active: boolean;
}

export function buildRemoteCandidateRoutes(
  record: RemoteConnection,
  reverseGrantId?: string,
): CandidateRouteItem[] {
  const ext = readExtendedRemoteConnection(record);
  const reachable = isRemoteReachableState(ext.state);
  const activeEp = reachable ? (ext.activeEndpoint ?? record.endpoint) : undefined;
  const seen = new Set<string>();
  const items: CandidateRouteItem[] = [];

  const pushEndpoint = (raw: string, fallbackKind?: ActiveRemoteTransportKind) => {
    const trimmed = raw.trim();
    if (trimmed === '' || seen.has(trimmed)) return;
    seen.add(trimmed);
    const kind = inferEndpointTransportKind(trimmed, record) ?? fallbackKind ?? 'https';
    items.push({
      endpoint: trimmed,
      displayAddress: connectionAddress(trimmed),
      transport: kind,
      active: activeEp !== undefined && activeEp.trim() === trimmed,
    });
  };

  if (ext.activeEndpoint !== undefined) {
    pushEndpoint(ext.activeEndpoint, ext.activeTransport);
  }
  pushEndpoint(record.endpoint, ext.activeTransport);
  for (const ep of record.endpoints ?? []) {
    pushEndpoint(ep);
  }
  for (const relayEp of record.relayEndpoints ?? []) {
    pushEndpoint(relayEp, 'relay');
  }
  const effectiveReverseGrant = ext.reversePeerGrantId ?? reverseGrantId;
  if (effectiveReverseGrant !== undefined && effectiveReverseGrant !== '') {
    const revKey = `peer://${effectiveReverseGrant.slice(0, 8)}`;
    if (!seen.has(revKey)) {
      seen.add(revKey);
      items.push({
        endpoint: revKey,
        displayAddress: revKey,
        transport: 'peer_socket',
        active: reachable && ext.activeTransport === 'peer_socket',
      });
    }
  }
  return items;
}

export function transportKindLabel(
  kind: ActiveRemoteTransportKind | undefined,
  t: ReturnType<typeof useI18n>['t'],
): string {
  switch (kind) {
    case 'lan':
      return t('spaces.diag.pathLan');
    case 'tailscale':
      return t('spaces.diag.pathTailscale');
    case 'relay':
      return t('spaces.diag.pathRelay');
    case 'peer_socket':
      return t('spaces.diag.pathReverse');
    case 'ssh':
    case 'ccp_tunnel':
      return t('spaces.diag.pathSsh');
    case 'https':
      return t('spaces.diag.pathDirectHttps');
    default:
      return t('spaces.diag.pathNone');
  }
}

export function progressiveReconnectCopy(
  record: RemoteConnection,
  t: ReturnType<typeof useI18n>['t'],
  now = Date.now(),
): string | undefined {
  const ext = readExtendedRemoteConnection(record);
  if (ext.state !== 'reconnecting') return undefined;
  const elapsedMs = ext.failureSinceAt !== undefined ? Math.max(0, now - ext.failureSinceAt) : 0;
  if (elapsedMs >= 30_000 || (ext.retryAttempt ?? 0) >= 4) {
    return t('spaces.diag.reconnectingAttempt', { attempt: Math.max(1, ext.retryAttempt ?? 1) });
  }
  if (elapsedMs >= 3_000) {
    return t('spaces.diag.reconnectingSoon');
  }
  return t('st.remote.state.reconnecting');
}

export function RemotePathDiagnostics({
  record,
  reverseGrantId,
  failureText,
  busy = false,
  onReprobe,
  onOpenSettings,
}: {
  readonly record: RemoteConnection;
  readonly reverseGrantId?: string;
  readonly failureText?: string;
  readonly busy?: boolean;
  readonly onReprobe?: () => void;
  readonly onOpenSettings?: () => void;
}) {
  const { t } = useI18n();
  const ext = readExtendedRemoteConnection(record);
  const reachable = isRemoteReachableState(ext.state);
  const candidates = buildRemoteCandidateRoutes(record, reverseGrantId);
  const activeLabel = reachable
    ? transportKindLabel(ext.activeTransport, t)
    : t('spaces.diag.pathNone');
  const activeAddress = connectionAddress(ext.activeEndpoint ?? record.endpoint);
  const rttText = formatCompactRtt(record.rttMs);
  const reconnectNote = progressiveReconnectCopy(record, t);

  return (
    <div
      data-remote-path-diagnostics={record.id}
      data-spaces-remote-diag={record.id}
      className="space-y-2 border-t border-hairline/65 bg-canvas/55 px-4 py-2.5 text-[12px] leading-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-ink-faint">{t('spaces.diag.activePath')}:</span>
          <span
            className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] leading-4 ${
              ext.state === 'online'
                ? 'bg-success/12 text-success'
                : ext.state === 'degraded'
                  ? 'bg-amber-card text-amber-ink'
                  : ext.state === 'reconnecting'
                    ? 'bg-accent/10 text-accent-ink'
                    : 'bg-ink/[0.05] text-ink-soft'
            }`}
          >
            {activeLabel}
          </span>
          <span className="truncate font-mono text-[11.5px] text-ink-soft">
            {activeAddress}
          </span>
          {rttText !== undefined ? (
            <span className="font-mono text-[11.5px] text-ink-soft tabular-nums">
              · {rttText}
              {ext.state === 'degraded' ? ` · ${t('spaces.diag.degraded')}` : ''}
            </span>
          ) : null}
          {reconnectNote !== undefined ? (
            <span className="text-ink-faint">· {reconnectNote}</span>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {onReprobe !== undefined ? (
            <button
              type="button"
              data-remote-reprobe={record.id}
              disabled={busy}
              onClick={onReprobe}
              className="inline-flex h-6.5 shrink-0 items-center gap-1 rounded-md border border-hairline bg-paper px-2 text-[11.5px] leading-4 font-normal text-ink transition-colors hover:bg-ink/[0.04] disabled:opacity-45"
            >
              <Icon name="refresh" size={12} />
              <span>{t('spaces.diag.reprobe')}</span>
            </button>
          ) : null}
          {onOpenSettings !== undefined ? (
            <button
              type="button"
              onClick={onOpenSettings}
              className="inline-flex h-6.5 shrink-0 items-center rounded-md px-2 text-[11.5px] leading-4 font-normal text-ink-soft transition-colors hover:bg-ink/[0.05] hover:text-ink"
            >
              {t('spaces.hub.connectionSettings')}
            </button>
          ) : null}
        </div>
      </div>

      {candidates.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] text-ink-faint">{t('spaces.diag.candidates')}:</span>
          {candidates.map((cand) => (
            <span
              key={cand.endpoint}
              data-remote-candidate={cand.transport}
              data-remote-candidate-active={cand.active ? 'true' : undefined}
              className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[11px] leading-4 ${
                cand.active
                  ? 'border-success/40 bg-paper text-ink'
                  : 'border-hairline/70 bg-paper/65 text-ink-faint'
              }`}
            >
              <span className="font-sans text-[10.5px] text-ink-soft">
                {transportKindLabel(cand.transport, t)}
              </span>
              <span>{cand.displayAddress}</span>
            </span>
          ))}
        </div>
      ) : null}

      {failureText !== undefined && !reachable ? (
        <p className="text-[11.5px] text-amber-ink">{failureText}</p>
      ) : null}
    </div>
  );
}
