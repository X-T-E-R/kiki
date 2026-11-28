import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { TerminalConnectionStatus } from '@kiki/klient';

import { useI18n } from '../i18n';
import { useSpaceLocation } from '../lib/spaceLocation';
import { useOptionalConnection } from '../state/connection';
import { connectionLog, subscribeConnectionLog, type ConnectionLogEntry } from '../state/connectionDiagnostics';
import type { DesktopRecovery } from '../state/desktopConnection';
import { Dialog } from './Dialog';
import { SECONDARY_BUTTON } from './ui';

const REPEATED_RETRY_THRESHOLD = 3;
export const BANNER_SHOW_AFTER_MS = 400;
export const BANNER_CONNECTING_AFTER_MS = 3_000;
export const BANNER_RESTORED_MS = 1_600;

function latestRetryAttempt(log: readonly ConnectionLogEntry[]): number {
  for (let i = log.length - 1; i >= 0; i -= 1) {
    const entry = log[i];
    if (entry === undefined) continue;
    if (entry.kind === 'open') return 0;
    if (entry.kind === 'retry') return entry.attempt;
  }
  return 0;
}

/** One stable strip across discovery, backoff and socket reconnection, with 400ms/3000ms/1600ms hysteresis. */
export function AppConnectionBanner({
  wsStatus, suppressInitialConnecting, onReconnect, recovery, onOpenConnectionSettings, onBackToLocal,
}: {
  readonly wsStatus: TerminalConnectionStatus;
  readonly suppressInitialConnecting?: boolean;
  readonly onReconnect: () => void;
  readonly recovery?: DesktopRecovery;
  readonly onOpenConnectionSettings?: () => void;
  readonly onBackToLocal?: () => void;
}) {
  const { t } = useI18n();
  const [details, setDetails] = useState(false);

  const blocked = recovery?.status === 'blocked';
  const hasHardFailure = blocked || (recovery?.failure !== undefined && recovery.failure !== null);
  const isHealthyOpen = wsStatus === 'open' && recovery === undefined;
  const suppressedTransient =
    suppressInitialConnecting === true &&
    (wsStatus === 'connecting' || wsStatus === 'closed') &&
    (recovery === undefined || (recovery.status === 'retrying' && recovery.failure === null));

  const prevHealthyOpenRef = useRef<boolean>(isHealthyOpen);
  const shownSinceOpenRef = useRef<boolean>(!isHealthyOpen && !suppressedTransient);
  const [microBlipSuppressed, setMicroBlipSuppressed] = useState(false);
  const [escalatedReconnecting, setEscalatedReconnecting] = useState(false);
  const [restoredVisible, setRestoredVisible] = useState(false);

  let effectiveMicroBlipSuppressed = microBlipSuppressed;
  let effectiveEscalatedReconnecting = escalatedReconnecting;
  let effectiveRestoredVisible = restoredVisible;

  // Synchronously reconcile state transitions during render so micro-drops never flash for 1 frame.
  if (isHealthyOpen && !prevHealthyOpenRef.current) {
    prevHealthyOpenRef.current = true;
    if (effectiveMicroBlipSuppressed) {
      effectiveMicroBlipSuppressed = false;
      setMicroBlipSuppressed(false);
    }
    if (effectiveEscalatedReconnecting) {
      effectiveEscalatedReconnecting = false;
      setEscalatedReconnecting(false);
    }
    if (shownSinceOpenRef.current) {
      shownSinceOpenRef.current = false;
      if (!effectiveRestoredVisible) {
        effectiveRestoredVisible = true;
        setRestoredVisible(true);
      }
    }
  } else if (!isHealthyOpen && prevHealthyOpenRef.current) {
    prevHealthyOpenRef.current = false;
    if (effectiveRestoredVisible) {
      effectiveRestoredVisible = false;
      setRestoredVisible(false);
    }
    if (!suppressedTransient && !hasHardFailure) {
      shownSinceOpenRef.current = false;
      if (!effectiveMicroBlipSuppressed) {
        effectiveMicroBlipSuppressed = true;
        setMicroBlipSuppressed(true);
      }
    } else if (hasHardFailure) {
      shownSinceOpenRef.current = true;
      if (effectiveMicroBlipSuppressed) {
        effectiveMicroBlipSuppressed = false;
        setMicroBlipSuppressed(false);
      }
    }
  } else if (!isHealthyOpen && hasHardFailure && effectiveMicroBlipSuppressed) {
    shownSinceOpenRef.current = true;
    effectiveMicroBlipSuppressed = false;
    setMicroBlipSuppressed(false);
  }

  useEffect(() => {
    if (!effectiveMicroBlipSuppressed || isHealthyOpen || suppressedTransient || hasHardFailure) {
      return undefined;
    }
    const showTimer = window.setTimeout(() => {
      shownSinceOpenRef.current = true;
      setMicroBlipSuppressed(false);
    }, BANNER_SHOW_AFTER_MS);
    return () => {
      window.clearTimeout(showTimer);
    };
  }, [effectiveMicroBlipSuppressed, hasHardFailure, isHealthyOpen, suppressedTransient]);

  useEffect(() => {
    if (isHealthyOpen || blocked || suppressedTransient) {
      setEscalatedReconnecting(false);
      return undefined;
    }
    const escalateTimer = window.setTimeout(() => {
      setEscalatedReconnecting(true);
    }, BANNER_CONNECTING_AFTER_MS);
    return () => {
      window.clearTimeout(escalateTimer);
    };
  }, [blocked, isHealthyOpen, suppressedTransient]);

  useEffect(() => {
    if (!effectiveRestoredVisible) return undefined;
    const hideTimer = window.setTimeout(() => {
      setRestoredVisible(false);
    }, BANNER_RESTORED_MS);
    return () => {
      window.clearTimeout(hideTimer);
    };
  }, [effectiveRestoredVisible]);

  const disconnectBannerVisible = !(isHealthyOpen || suppressedTransient || effectiveMicroBlipSuppressed);
  if (disconnectBannerVisible && !isHealthyOpen) {
    shownSinceOpenRef.current = true;
  }
  const bannerVisible = disconnectBannerVisible || (isHealthyOpen && effectiveRestoredVisible);
  const location = useSpaceLocation({ enabled: bannerVisible });
  const conn = useOptionalConnection();
  const log = useSyncExternalStore(subscribeConnectionLog, connectionLog, connectionLog);

  if (!bannerVisible) return null;

  if (isHealthyOpen && effectiveRestoredVisible) {
    const restoredText = location.inRemoteScope
      ? t('app.connectionRestoredRemote', { space: location.spaceName })
      : t('app.connectionRestored');
    return (
      <div className="pointer-events-none fixed inset-x-0 top-[calc(env(safe-area-inset-top,0px)+3.25rem)] z-40 flex justify-center px-3">
        <div
          data-app-banner
          data-recovery-state="restored"
          role="status"
          className="pointer-events-auto inline-flex min-h-7 max-w-[min(calc(100vw-1.5rem),32rem)] items-center justify-center gap-2 rounded-full border border-success/35 bg-paper/95 px-3 py-1 text-center text-[12px] leading-4 font-normal text-success shadow-sm backdrop-blur-xs"
        >
          <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-success" />
          <span>{restoredText}</span>
        </div>
      </div>
    );
  }

  const retrying =
    recovery?.status === 'retrying' ||
    (!blocked && (wsStatus === 'connecting' || effectiveEscalatedReconnecting));
  const canReconnect = !blocked;
  const failure = recovery?.failure;

  const retryAttempt = latestRetryAttempt(log);
  const repeatedRemoteFailure = location.inRemoteScope && !blocked && (retryAttempt >= REPEATED_RETRY_THRESHOLD || !retrying);
  const backAction = onBackToLocal ?? conn?.activateLocal;

  let label: string;
  if (blocked) {
    label = t(
      failure?.kind === 'authentication'
        ? 'app.connectionAuthBlocked'
        : failure?.kind === 'protocol'
          ? 'app.connectionProtocolBlocked'
          : 'app.connectionIdentityBlocked',
    );
  } else if (location.inRemoteScope) {
    if (retrying && retryAttempt >= REPEATED_RETRY_THRESHOLD) {
      label = t('app.stillUnreachableRemote', { space: location.spaceName });
    } else if (retrying) {
      label = t('app.reconnectingRemote', { space: location.spaceName });
    } else {
      label = t('app.disconnectedRemote', { space: location.spaceName });
    }
  } else {
    label = retrying ? t('app.reconnecting') : t('app.disconnected');
  }

  const reconnectLabel = repeatedRemoteFailure ? t('app.retryNow') : t('app.reconnectNow');
  const buttonClass = 'shrink-0 rounded-full border border-amber-ink/35 px-2 py-0.5 text-[11.5px] font-normal transition-colors hover:bg-amber-ink/10 disabled:opacity-50';
  return <>
    <div className="pointer-events-none fixed inset-x-0 top-[calc(env(safe-area-inset-top,0px)+3.25rem)] z-40 flex justify-center px-3">
      <div data-app-banner data-recovery-state={blocked ? 'blocked' : retrying ? 'retrying' : 'closed'} role="status"
        className="pointer-events-auto flex min-h-8 max-w-[min(calc(100vw-1.5rem),42rem)] flex-wrap content-center items-center justify-center gap-x-2.5 gap-y-1 rounded-full border border-amber-rule/50 bg-amber-card/95 px-3.5 py-1 text-center text-[12px] leading-4 font-normal text-amber-ink shadow-sm backdrop-blur-xs">
        <span>{label}</span>
        {blocked && onOpenConnectionSettings ? <button type="button" className={buttonClass} onClick={onOpenConnectionSettings}>{t('app.connectionSettings')}</button> : null}
        {canReconnect ? <button type="button" data-banner-reconnect onClick={onReconnect} className={buttonClass}>{reconnectLabel}</button> : null}
        {repeatedRemoteFailure && backAction !== undefined ? (
          <button type="button" data-banner-back-local onClick={backAction} className={buttonClass}>
            {t('app.backToSpace', { space: location.localSpaceName })}
          </button>
        ) : null}
        {recovery ? <button type="button" data-banner-details className={buttonClass} disabled={!failure} onClick={() => { setDetails(true); }}>{t('app.connectionDetails')}</button> : null}
      </div>
    </div>
    {details && failure ? <Dialog onClose={() => { setDetails(false); }} ariaLabel={t('app.connectionDetails')} overlayId="connection-failure-details" stacked>
      <h2 className="font-display text-lg text-ink">{t('app.connectionDetails')}</h2>
      <pre className="mt-4 max-h-[50vh] overflow-auto whitespace-pre-wrap break-words rounded-lg bg-panel-soft p-3 font-mono text-xs text-ink">{[failure.message, ...failure.stderrTail, failure.logPath].filter(Boolean).join('\n')}</pre>
      <div className="mt-4 flex justify-end gap-3">
        {onOpenConnectionSettings ? <button type="button" className={SECONDARY_BUTTON} onClick={() => { setDetails(false); onOpenConnectionSettings(); }}>{t('app.connectionSettings')}</button> : null}
        <button type="button" className={SECONDARY_BUTTON} onClick={() => { setDetails(false); }}>{t('common.close')}</button>
      </div>
    </Dialog> : null}
  </>;
}
