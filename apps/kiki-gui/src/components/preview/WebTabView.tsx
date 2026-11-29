/**
 * External web URL iframe preview tab.
 */

import { useCallback, useEffect, useState } from 'react';

import { openExternalUrl, useHost } from '#/host';
import { useI18n } from '#/i18n';
import { copyTextToClipboard } from '#/lib/clipboard';
import { usePhoneMode } from '#/lib/layoutHooks';
import { useOptionalConnection } from '#/state/connection';
import { Icon } from '../icons';
import { MiniContextMenu } from '../MiniContextMenu';
import { PreviewHeaderActionsPortal, usePreviewHeaderSlot } from './PreviewHeaderSlot';
import {
  BODY_ACTION_CLASS,
  DelayedReadingNotice,
  HEADER_ACTION_CLASS,
  webUrlDisplayLabel,
} from './shared';

const WEB_EMBED_TIMEOUT_MS = 10_000;

export function PreviewWebView({
  tabKey,
  url,
  title,
  visible,
  externalReloadNonce,
  timeoutMs = WEB_EMBED_TIMEOUT_MS,
}: {
  readonly tabKey: string;
  readonly url: string;
  readonly title?: string;
  readonly visible: boolean;
  readonly externalReloadNonce?: number;
  readonly timeoutMs?: number;
}) {
  const host = useHost();
  const connection = useOptionalConnection();
  let sandbox = 'allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox';
  try {
    const target = new URL(url);
    const server = new URL(connection?.client.baseUrl || window.location.origin, window.location.href);
    const hostname = target.hostname.toLowerCase().replace(/\.+$/, '');
    const local = /^(?:localhost|.*\.localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[::1?\]|\[::ffff:(?:7f[\da-f]{2}:[\da-f]{1,4}|0:0)\])$/u.test(hostname);
    if ((target.protocol === 'http:' || target.protocol === 'https:') &&
        target.origin !== window.location.origin && target.origin !== server.origin &&
        !local) {
      sandbox += ' allow-same-origin';
    }
  } catch {}
  const { t } = useI18n();
  const phoneMode = usePhoneMode();
  const headerSlot = usePreviewHeaderSlot();
  const useUnifiedHead = visible && headerSlot.unifiedHead && headerSlot.actionsSlot !== null;
  const compact = phoneMode || headerSlot.widthTier === 'compact';
  const wide = !compact && headerSlot.widthTier === 'wide';
  const [reloadKey, setReloadKey] = useState(0);
  const [frameState, setFrameState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [moreAnchor, setMoreAnchor] = useState<{ x: number; y: number } | null>(null);
  const label = webUrlDisplayLabel(url, title);

  const reload = useCallback(() => {
    setFrameState('loading');
    setReloadKey((k) => k + 1);
  }, []);

  useEffect(() => {
    if (externalReloadNonce !== undefined && externalReloadNonce > 0) reload();
  }, [externalReloadNonce, reload]);

  useEffect(() => {
    setFrameState('loading');
    const timer = setTimeout(() => {
      setFrameState((current) => (current === 'loading' ? 'failed' : current));
    }, timeoutMs);
    return () => {
      clearTimeout(timer);
    };
  }, [url, reloadKey, timeoutMs]);

  const iconButtonClass = phoneMode
    ? 'flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-ink-soft transition-colors hover:bg-ink/[0.04] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink'
    : 'flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-ink-soft transition-colors hover:bg-ink/[0.05] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink pointer-coarse:h-11 pointer-coarse:w-11';

  const toolbarControls = (
    <>
      {wide ? (
        <>
          <button
            type="button"
            title={t('preview.reloadFile')}
            aria-label={t('preview.reloadFile')}
            data-web-reload
            onClick={reload}
            className={HEADER_ACTION_CLASS}
          >
            <Icon name="refresh" size={12} />
          </button>
          <button
            type="button"
            title={t('preview.copyUrl')}
            aria-label={t('preview.copyUrl')}
            data-web-copy-url
            onClick={() => { void copyTextToClipboard(url); }}
            className={HEADER_ACTION_CLASS}
          >
            <Icon name="copy" size={12} />
          </button>
        </>
      ) : null}
      <button
        type="button"
        data-web-open-external
        title={t('message.openInBrowser')}
        aria-label={t('message.openInBrowser')}
        onClick={() => { void openExternalUrl(host, url, t('common.popupBlocked')); }}
        className={
          compact
            ? `${iconButtonClass} border border-hairline bg-paper text-ink hover:border-accent hover:text-accent`
            : 'shrink-0 inline-flex items-center gap-1 rounded-full border border-hairline bg-paper px-2.5 py-0.5 text-[11px] font-normal text-ink transition-colors hover:border-accent hover:text-accent focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink'
        }
      >
        {compact ? null : <span>{t('message.openInBrowser')}</span>}
        <Icon name="external" size={phoneMode ? 16 : 12} />
      </button>
      <button
        type="button"
        title={t('preview.moreActions')}
        aria-label={t('preview.moreActions')}
        data-header-more
        onClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          setMoreAnchor({ x: rect.right, y: rect.bottom + 4 });
        }}
        className={iconButtonClass}
      >
        <Icon name="more" size={phoneMode ? 16 : 14} />
      </button>
    </>
  );

  return (
    <div
      role="tabpanel"
      hidden={!visible}
      className={`min-h-0 flex-1 flex-col ${visible ? 'flex' : 'hidden'}`}
      data-preview-tabpanel={tabKey}
      data-preview-web-panel={url}
    >
      {useUnifiedHead ? (
        <PreviewHeaderActionsPortal active={visible}>
          {toolbarControls}
        </PreviewHeaderActionsPortal>
      ) : (
        <div data-preview-secondary-bar className="flex h-9 shrink-0 items-center gap-2 border-b border-hairline px-3">
          <Icon name="compass" size={12} className="shrink-0 text-ink-faint" />
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-soft" title={url}>
            {compact ? label : url}
          </span>
          {toolbarControls}
        </div>
      )}
      {moreAnchor !== null ? (
        <MiniContextMenu
          x={moreAnchor.x}
          y={moreAnchor.y}
          entries={[
            { key: 'web-hint', label: t('preview.webHint'), disabled: true, run: () => {} },
            { separator: true },
            { key: 'open-external', label: t('message.openInBrowser'), run: () => openExternalUrl(host, url, t('common.popupBlocked')) },
            { key: 'copy-url', label: t('preview.copyUrl'), run: () => copyTextToClipboard(url) },
            { key: 'reload', label: t('preview.reloadFile'), run: reload },
          ]}
          onClose={() => { setMoreAnchor(null); }}
          ariaLabel={t('preview.moreActions')}
          overlayId="preview-web-more"
          dataAttribute="data-preview-header-more-menu"
        />
      ) : null}
      {frameState === 'failed' ? (
        <div
          className="flex min-h-0 flex-1 flex-col items-start gap-3 p-4"
          data-web-embed-failed
        >
          <p className="text-[13px] text-ink-soft" role="alert">
            {t('preview.webFailed')}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-web-open-failed
              onClick={() => { void openExternalUrl(host, url, t('common.popupBlocked')); }}
              className={BODY_ACTION_CLASS}
            >
              {t('message.openInBrowser')}
            </button>
            <button
              type="button"
              data-web-retry
              onClick={reload}
              className={BODY_ACTION_CLASS}
            >
              {t('preview.reloadFile')}
            </button>
          </div>
        </div>
      ) : (
        <div className="relative flex min-h-0 flex-1 flex-col bg-white">
          {frameState === 'loading' ? (
            <div className="pointer-events-none absolute inset-x-0 top-0 z-10 bg-paper/90" data-web-loading>
              <DelayedReadingNotice active />
            </div>
          ) : null}
          <iframe
            key={`${url}:${reloadKey}`}
            title={label}
            data-preview-web
            src={url}
            onLoad={() => { setFrameState('ready'); }}
            onError={() => { setFrameState('failed'); }}
            sandbox={sandbox}
            allow="fullscreen"
            allowFullScreen
            referrerPolicy="no-referrer"
            style={{ colorScheme: 'light' }}
            className="min-h-0 min-w-0 flex-1 border-0 bg-white"
          />
        </div>
      )}
    </div>
  );
}
