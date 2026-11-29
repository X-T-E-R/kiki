import type { RemoteConnection } from '@kiki/protocol';
import { relativeTime } from '@kiki/session-core/util/time';

import { useI18n } from '../../../i18n';
import {
  connectionAddress,
  formatByteCount,
  formatCompactRtt,
  inferEndpointTransportKind,
  isRemoteReachableState,
  readExtendedRemoteConnection,
  type ActiveRemoteTransportKind,
  type ExtendedRemoteConnectionState,
} from '../../../lib/remoteConnections';
import { Toggle } from '../../controls';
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
  const seenKeys = new Map<string, number>();
  const items: CandidateRouteItem[] = [];

  const pushEndpoint = (
    raw: string,
    options?: {
      readonly fallbackKind?: ActiveRemoteTransportKind;
      readonly authoritativeKind?: ActiveRemoteTransportKind;
    },
  ) => {
    const trimmed = raw.trim();
    if (trimmed === '') return;
    const isActive = activeEp !== undefined && activeEp.trim() === trimmed;
    const kind =
      options?.authoritativeKind ??
      inferEndpointTransportKind(trimmed, record) ??
      options?.fallbackKind ??
      'https';
    const displayAddress = connectionAddress(trimmed);
    const dedupeTransport = kind === 'relay_transit' ? 'relay' : kind;
    const dedupeKey = `${dedupeTransport}:${displayAddress.toLowerCase()}`;
    const existingIndex = seenKeys.get(dedupeKey);
    if (existingIndex !== undefined) {
      if (isActive && !items[existingIndex]!.active) {
        items[existingIndex] = { endpoint: trimmed, displayAddress, transport: kind, active: true };
      }
      return;
    }
    seenKeys.set(dedupeKey, items.length);
    items.push({
      endpoint: trimmed,
      displayAddress,
      transport: kind,
      active: isActive,
    });
  };

  if (ext.activeEndpoint !== undefined) {
    const activeAuthoritative =
      ext.activeTransport === 'p2p_ice' || ext.activeTransport === 'relay_transit'
        ? ext.activeTransport
        : undefined;
    pushEndpoint(ext.activeEndpoint, {
      fallbackKind: ext.activeTransport,
      authoritativeKind: activeAuthoritative,
    });
  }
  pushEndpoint(record.endpoint, { fallbackKind: ext.activeTransport });
  for (const ep of record.endpoints ?? []) {
    pushEndpoint(ep);
  }
  for (const relayEp of record.relayEndpoints ?? []) {
    pushEndpoint(relayEp, { fallbackKind: 'relay' });
  }
  const effectiveReverseGrant = ext.reversePeerGrantId ?? reverseGrantId;
  if (effectiveReverseGrant !== undefined && effectiveReverseGrant !== '') {
    const revKey = `peer://${effectiveReverseGrant.slice(0, 8)}`;
    const dedupeKey = `peer_socket:${revKey.toLowerCase()}`;
    if (!seenKeys.has(dedupeKey)) {
      seenKeys.set(dedupeKey, items.length);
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
    case 'p2p_ice':
      return t('spaces.diag.pathP2pIce');
    case 'lan':
      return t('spaces.diag.pathLan');
    case 'tailscale':
      return t('spaces.diag.pathTailscale');
    case 'relay':
      return t('spaces.diag.pathRelay');
    case 'relay_transit':
      return t('spaces.diag.pathRelayTransit');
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

export function carrierPillClass(
  carrier: ActiveRemoteTransportKind | undefined,
  state: ExtendedRemoteConnectionState,
): string {
  if (state === 'degraded') {
    return 'border-amber-rule/45 bg-amber-card text-amber-ink';
  }
  if (state === 'reconnecting') {
    return 'border-accent/30 bg-accent/10 text-accent-ink';
  }
  if (state === 'online') {
    if (carrier === 'p2p_ice') {
      return 'border-success/35 bg-success/12 text-success';
    }
    if (carrier === 'relay_transit') {
      return 'border-selected-ink/30 bg-selected/65 text-selected-ink';
    }
    if (carrier === 'lan' || carrier === 'tailscale' || carrier === 'https') {
      return 'border-success/25 bg-success/8 text-success';
    }
  }
  return 'border-hairline bg-ink/[0.045] text-ink-soft';
}

export function RemoteCarrierPill({
  carrier,
  state,
  rttText,
  degradedLabel,
  className = '',
}: {
  readonly carrier: ActiveRemoteTransportKind | undefined;
  readonly state: ExtendedRemoteConnectionState;
  readonly rttText?: string;
  readonly degradedLabel?: string;
  readonly className?: string;
}) {
  const { t } = useI18n();
  const reachable = isRemoteReachableState(state);
  const label = reachable ? transportKindLabel(carrier, t) : t('spaces.diag.pathNone');
  const isLiveP2p = state === 'online' && carrier === 'p2p_ice';
  const suffixParts = [rttText, degradedLabel].filter((part): part is string => part !== undefined && part !== '');

  return (
    <span
      data-remote-carrier={carrier ?? 'none'}
      data-spaces-transport-badge={state === 'degraded' ? 'degraded' : isLiveP2p ? 'p2p' : 'normal'}
      className={`inline-flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] leading-4 tabular-nums ${carrierPillClass(carrier, state)} ${className}`}
    >
      {isLiveP2p ? (
        <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-success" />
      ) : null}
      <span>{label}</span>
      {suffixParts.length > 0 ? (
        <span className="font-mono text-[10.5px] opacity-85">· {suffixParts.join(' · ')}</span>
      ) : null}
    </span>
  );
}

export function RemoteE2eeBadge({
  pinVerified,
  showPending = false,
}: {
  readonly pinVerified: boolean;
  readonly showPending?: boolean;
}) {
  const { t } = useI18n();
  if (pinVerified) {
    return (
      <span
        data-remote-e2ee-badge="verified"
        className="inline-flex shrink-0 items-center gap-1 rounded border border-success/35 bg-success/10 px-1.5 py-0.5 text-[11px] leading-4 text-success"
      >
        <Icon name="lock" size={12} />
        <span>{t('spaces.diag.e2eePinned')}</span>
      </span>
    );
  }
  if (!showPending) return null;
  return (
    <span
      data-remote-e2ee-badge="pending"
      className="inline-flex shrink-0 items-center gap-1 rounded border border-hairline bg-ink/[0.04] px-1.5 py-0.5 text-[11px] leading-4 text-ink-faint"
    >
      <span>{t('spaces.diag.e2eeUnverified')}</span>
    </span>
  );
}

function formatDrainingCarrierLabel(
  drainingCarrier: string,
  t: ReturnType<typeof useI18n>['t'],
): string {
  const normalized = drainingCarrier.trim() as ActiveRemoteTransportKind;
  const known: ReadonlySet<string> = new Set([
    'p2p_ice',
    'lan',
    'tailscale',
    'https',
    'relay',
    'relay_transit',
    'peer_socket',
    'ssh',
    'ccp_tunnel',
  ]);
  const carrierLabel = known.has(normalized)
    ? transportKindLabel(normalized, t)
    : drainingCarrier.trim();
  return t('spaces.diag.drainingCarrier', { carrier: carrierLabel });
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
  onToggleForceRelay,
}: {
  readonly record: RemoteConnection;
  readonly reverseGrantId?: string;
  readonly failureText?: string;
  readonly busy?: boolean;
  readonly onReprobe?: () => void;
  readonly onOpenSettings?: () => void;
  readonly onToggleForceRelay?: (forceRelay: boolean) => void;
}) {
  const { t, locale } = useI18n();
  const ext = readExtendedRemoteConnection(record);
  const snapshot = ext.pathSnapshot;
  const reachable = isRemoteReachableState(ext.state);
  const candidates = buildRemoteCandidateRoutes(record, reverseGrantId);
  const carrier = snapshot?.carrier ?? ext.activeTransport;
  const activeAddress = connectionAddress(ext.activeEndpoint ?? record.endpoint);
  const effectiveRttMs = reachable ? (snapshot?.rttMs ?? record.rttMs) : undefined;
  const rttText = formatCompactRtt(effectiveRttMs);
  const measuredAgeText =
    reachable && snapshot?.rttMeasuredAt !== undefined
      ? relativeTime(new Date(snapshot.rttMeasuredAt).toISOString(), locale)
      : undefined;
  const bytesSentText = formatByteCount(snapshot?.bytesSent);
  const bytesRecvText = formatByteCount(snapshot?.bytesReceived);
  const hasByteCounters = bytesSentText !== undefined || bytesRecvText !== undefined;
  const reconnectNote = progressiveReconnectCopy(record, t);
  const hasIceEndpoints =
    carrier === 'p2p_ice' &&
    ((snapshot?.localCandidate !== undefined && snapshot.localCandidate !== '') ||
      (snapshot?.remoteCandidate !== undefined && snapshot.remoteCandidate !== ''));
  const hops = snapshot?.hops ?? [];
  const unknown = t('spaces.diag.unknownMetric');

  return (
    <div
      data-remote-path-diagnostics={record.id}
      data-spaces-remote-diag={record.id}
      className="space-y-2.5 border-t border-hairline/70 bg-canvas/55 px-4 py-3 text-[12px] leading-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-ink-faint">{t('spaces.diag.activePath')}:</span>
          <RemoteCarrierPill carrier={carrier} state={ext.state} />
          <RemoteE2eeBadge
            pinVerified={reachable && snapshot?.pinVerified === true}
            showPending={reachable ? (snapshot !== undefined || record.fingerprintToVerify !== undefined) : record.fingerprintToVerify !== undefined}
          />
          {reachable && snapshot?.drainingCarrier !== undefined && snapshot.drainingCarrier.trim() !== '' ? (
            <span
              data-remote-draining={snapshot.drainingCarrier}
              className="inline-flex shrink-0 items-center rounded border border-amber-rule/40 bg-amber-card/75 px-1.5 py-0.5 text-[11px] leading-4 text-amber-ink"
            >
              {formatDrainingCarrierLabel(snapshot.drainingCarrier, t)}
            </span>
          ) : null}
          <span className="truncate font-mono text-[11.5px] text-ink-soft">
            {activeAddress}
          </span>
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
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-hairline bg-paper px-2 text-[11.5px] leading-4 font-normal text-ink transition-colors hover:bg-ink/[0.04] disabled:opacity-45 pointer-coarse:h-9"
            >
              <Icon name="refresh" size={12} />
              <span>{t('spaces.diag.reprobe')}</span>
            </button>
          ) : null}
          {onOpenSettings !== undefined ? (
            <button
              type="button"
              onClick={onOpenSettings}
              className="inline-flex h-7 shrink-0 items-center rounded-md px-2 text-[11.5px] leading-4 font-normal text-ink-soft transition-colors hover:bg-ink/[0.05] hover:text-ink pointer-coarse:h-9"
            >
              {t('spaces.hub.connectionSettings')}
            </button>
          ) : null}
        </div>
      </div>

      {hops.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]" data-remote-hops>
          <span className="text-ink-faint">{t('spaces.diag.hops')}:</span>
          <span className="inline-flex flex-wrap items-center gap-1 font-mono text-ink">
            {hops.map((hop, position) => (
              <span key={`${hop}@${hops.slice(0, position).join('>')}`} className="inline-flex items-center gap-1">
                {position > 0 ? <span aria-hidden className="text-ink-faint">→</span> : null}
                <span className="rounded border border-hairline/75 bg-paper px-1.5 py-0.5 text-[11px] leading-4">
                  {hop}
                </span>
              </span>
            ))}
          </span>
        </div>
      ) : null}

      {hasIceEndpoints ? (
        <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]" data-remote-ice-pair>
          <span className="text-ink-faint">{t('spaces.diag.endpoints')}:</span>
          <span className="rounded border border-success/30 bg-paper px-2 py-0.5 font-mono text-[11px] leading-4 text-ink">
            {snapshot?.localCandidate || unknown}
            <span aria-hidden className="mx-1.5 text-ink-faint">↔</span>
            {snapshot?.remoteCandidate || unknown}
          </span>
        </div>
      ) : null}

      <div
        className="flex flex-wrap items-center gap-x-5 gap-y-1.5 text-[11.5px] tabular-nums"
        data-remote-metrics
      >
        <div className="flex items-center gap-1.5" data-remote-metric="latency">
          <span className="text-ink-faint">{t('spaces.diag.latency')}:</span>
          <span className="font-mono text-ink">
            {rttText ?? unknown}
          </span>
          {ext.state === 'degraded' && rttText !== undefined ? (
            <span className="text-amber-ink">· {t('spaces.diag.degraded')}</span>
          ) : null}
          {measuredAgeText !== undefined ? (
            <span className="text-[11px] text-ink-faint">({measuredAgeText})</span>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5" data-remote-metric="bytes">
          <span className="text-ink-faint">{t('spaces.diag.bytesTransferred')}:</span>
          <span className="font-mono text-ink">
            {hasByteCounters
              ? `↑ ${bytesSentText ?? unknown} · ↓ ${bytesRecvText ?? unknown}`
              : unknown}
          </span>
        </div>
      </div>

      {onToggleForceRelay !== undefined ? (
        <div
          data-remote-force-relay-row={record.id}
          className="flex flex-wrap items-center justify-between gap-2 border-t border-hairline/60 pt-2"
        >
          <div className="min-w-0">
            <span className="text-[12px] font-normal text-ink">{t('spaces.diag.forceRelay')}</span>
            <span className="ml-2 text-[11px] text-ink-faint">{t('spaces.diag.forceRelayHint')}</span>
          </div>
          <Toggle
            id={`remote-force-relay-${record.id}`}
            layout="bare"
            label={t('spaces.diag.forceRelay')}
            checked={ext.forceRelay}
            disabled={busy}
            dataAttr="data-remote-force-relay"
            dataAttrValue={record.id}
            onChange={(checked) => { onToggleForceRelay(checked); }}
          />
        </div>
      ) : null}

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
