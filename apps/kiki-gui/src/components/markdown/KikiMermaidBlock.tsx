import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';

import { useI18n } from '../../i18n';
import { copyTextToClipboard } from '../../lib/clipboard';
import { isDarkTheme, onThemeChange } from '../../lib/theme';
import { pushToast } from '../../lib/toasts';
import { Icon } from '../icons';
import { MarkdownFullscreenModal } from './MarkdownFullscreenHost';
import {
  hasMarkdownFullscreenHost,
  openMarkdownFullscreen,
  type MarkdownFullscreenPayload,
} from './markdownFullscreenStore';
import { toXmlSvg } from './mermaidSvg';
import { fitZoom, parseSvgSize, stripSvgMaxWidth } from './mermaidView';
import { useMermaidEngine } from './streamdown-plugins';

let nextDiagramId = 0;

const INLINE_MAX_HEIGHT_PX = 520;
const MERMAID_BREAKOUT_THRESHOLD_PX = 660;

export function KikiMermaidBlock({
  code,
  effectiveIncomplete,
  fallback,
}: {
  readonly code: string;
  readonly effectiveIncomplete: boolean;
  readonly fallback: ReactNode;
}) {
  const { t } = useI18n();
  const engine = useMermaidEngine();
  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const activeUrlRef = useRef<string | undefined>(undefined);
  const [visible, setVisible] = useState(typeof IntersectionObserver === 'undefined');
  const [isDark, setIsDark] = useState(isDarkTheme);
  const [attempt, setAttempt] = useState(0);
  const [mode, setMode] = useState<'diagram' | 'code'>('diagram');
  const [showErrorSource, setShowErrorSource] = useState(true);
  const [copied, setCopied] = useState(false);
  const [canvasWidth, setCanvasWidth] = useState(0);
  const [fallbackModal, setFallbackModal] = useState<MarkdownFullscreenPayload | null>(null);
  const [state, setState] = useState<{
    readonly source: string;
    readonly theme: 'dark' | 'default';
    readonly svg: string;
    readonly url: string;
  } | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    if (activeUrlRef.current !== undefined) {
      URL.revokeObjectURL(activeUrlRef.current);
      activeUrlRef.current = undefined;
    }
  }, []);

  useEffect(() => {
    setIsDark(isDarkTheme());
    return onThemeChange(() => {
      setIsDark(isDarkTheme());
    });
  }, []);

  useEffect(() => {
    if (visible || typeof IntersectionObserver === 'undefined') return;
    const node = rootRef.current;
    if (node === null) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: '300px' },
    );
    observer.observe(node);
    return () => { observer.disconnect(); };
  }, [visible]);

  useEffect(() => {
    if (!visible || engine === null || effectiveIncomplete || code.trim() === '') return;
    let active = true;
    const theme = isDark ? 'dark' : 'default';
    const id = `kiki-mermaid-${theme}-${++nextDiagramId}`;
    setErrorMsg(null);
    void engine
      .getMermaid({ theme })
      .render(id, code)
      .then(({ svg }) => {
        if (!active) return;
        // Render through an inert `image/svg+xml` blob URL so Mermaid output
        // never injects live SVG markup into the app origin while still staying
        // crisp vector graphics at any layout width.
        const xmlSvg = toXmlSvg(stripSvgMaxWidth(svg));
        const nextUrl = URL.createObjectURL(new Blob([xmlSvg], { type: 'image/svg+xml' }));
        const previousUrl = activeUrlRef.current;
        activeUrlRef.current = nextUrl;
        if (previousUrl !== undefined) URL.revokeObjectURL(previousUrl);
        setState({ source: code, theme, svg: xmlSvg, url: nextUrl });
        setErrorMsg(null);
      })
      .catch((error: unknown) => {
        if (!active) return;
        const message = error instanceof Error && error.message.trim() !== ''
          ? error.message
          : t('md.mermaid.renderError');
        setErrorMsg(message);
      });
    return () => {
      active = false;
    };
  }, [attempt, code, effectiveIncomplete, engine, isDark, t, visible]);

  useLayoutEffect(() => {
    const el = canvasRef.current;
    if (el === null) return;
    const read = () => {
      const next = Math.round(el.clientWidth);
      setCanvasWidth((prev) => (prev === next ? prev : next));
    };
    read();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(read);
    observer.observe(el);
    return () => { observer.disconnect(); };
  }, [state, mode]);

  const currentDiagram = state !== null && state.source === code ? state : null;
  const natural = useMemo(
    () => (currentDiagram !== null ? parseSvgSize(currentDiagram.svg) : null),
    [currentDiagram],
  );

  if (effectiveIncomplete) {
    return fallback;
  }

  const copySource = () => {
    void copyTextToClipboard(code)
      .then(() => {
        setCopied(true);
        if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => {
          copyTimerRef.current = null;
          setCopied(false);
        }, 1500);
      })
      .catch(() => {
        pushToast({ tone: 'error', text: t('transcript.copyFailed') });
      });
  };

  if (errorMsg !== null && currentDiagram === null) {
    return (
      <div
        ref={rootRef}
        data-mermaid-error="true"
        className="kiki-md-mermaid kiki-md-mermaid--error my-3 overflow-hidden rounded-[10px] border bg-panel"
      >
        <div
          data-source-ignore="true"
          className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-[12px]"
        >
          <span className="inline-flex items-center gap-1.5 font-sans text-danger">
            <Icon name="warning" size={14} />
            <span>{t('md.mermaid.renderError')}</span>
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => { setAttempt((value) => value + 1); }}
              className="inline-flex min-h-7 items-center gap-1 rounded-md px-2 font-sans text-[12px] text-ink-soft transition-colors hover:bg-paper hover:text-ink"
            >
              <Icon name="refresh" size={12} />
              {t('common.retry')}
            </button>
            <button
              type="button"
              onClick={() => { setShowErrorSource((prev) => !prev); }}
              className="inline-flex min-h-7 items-center gap-1 rounded-md px-2 font-sans text-[12px] text-ink-soft transition-colors hover:bg-paper hover:text-ink"
            >
              <Icon name="code" size={12} />
              {showErrorSource ? t('md.mermaid.hideSource') : t('md.mermaid.showSource')}
            </button>
          </div>
        </div>
        {showErrorSource ? (
          <pre className="m-0 overflow-x-auto border-t border-hairline bg-paper/60 px-3.5 py-2.5 font-mono text-[12.5px] leading-relaxed whitespace-pre text-ink">
            <code>{code}</code>
          </pre>
        ) : null}
      </div>
    );
  }

  if (currentDiagram === null) {
    return <div ref={rootRef}>{fallback}</div>;
  }

  const fit = natural !== null && canvasWidth > 0 ? fitZoom(natural.width, canvasWidth) : 1;
  const fittedHeight = natural !== null ? natural.height * fit : 0;
  const maxInlineHeight =
    typeof window !== 'undefined'
      ? Math.min(window.innerHeight * 0.6, INLINE_MAX_HEIGHT_PX)
      : INLINE_MAX_HEIGHT_PX;
  const hasContentBelow = fittedHeight > maxInlineHeight + 2;
  const wantsBreakout = natural !== null && natural.width > MERMAID_BREAKOUT_THRESHOLD_PX;
  const breakoutStyle = wantsBreakout
    ? ({ '--kiki-block-intrinsic-w': `${Math.ceil(natural.width + 32)}px` } as CSSProperties)
    : undefined;

  const openFullscreen = () => {
    const payload: MarkdownFullscreenPayload = {
      kind: 'mermaid',
      source: code,
      svg: currentDiagram.svg,
      theme: currentDiagram.theme,
    };
    if (hasMarkdownFullscreenHost()) {
      openMarkdownFullscreen(payload);
    } else {
      setFallbackModal(payload);
    }
  };

  return (
    <div
      ref={rootRef}
      data-base-ui-swipe-ignore="x"
      data-mermaid-theme={currentDiagram.theme}
      data-breakout={wantsBreakout && mode === 'diagram' ? 'true' : undefined}
      style={breakoutStyle}
      className="kiki-md-mermaid kiki-md-breakout my-3 overflow-hidden rounded-[10px] border bg-panel"
    >
      {/* Trimmed 3-control bar: Diagram | Code, Copy, Fullscreen (zoom & download live in Fullscreen Modal). */}
      <div
        data-source-ignore="true"
        className="kiki-md-mermaid-bar flex items-center justify-between gap-2 border-b px-3 py-1.5 select-none"
      >
        <span className="font-sans text-[12px] text-ink-faint">mermaid</span>
        <div className="flex items-center gap-1">
          <div className="inline-flex items-center rounded-md border border-hairline bg-paper p-0.5">
            <button
              type="button"
              data-mermaid-mode="diagram"
              aria-pressed={mode === 'diagram'}
              onClick={() => { setMode('diagram'); }}
              className={`inline-flex min-h-6 items-center gap-1 rounded px-2 font-sans text-[11.5px] transition-colors ${
                mode === 'diagram'
                  ? 'bg-panel font-medium text-ink shadow-[0_1px_2px_rgb(var(--kiki-shadow-ink)/0.08)]'
                  : 'text-ink-faint hover:text-ink'
              }`}
            >
              <Icon name="diagram" size={12} />
              <span>{t('md.mermaid.diagram')}</span>
            </button>
            <button
              type="button"
              data-mermaid-mode="code"
              aria-pressed={mode === 'code'}
              onClick={() => { setMode('code'); }}
              className={`inline-flex min-h-6 items-center gap-1 rounded px-2 font-sans text-[11.5px] transition-colors ${
                mode === 'code'
                  ? 'bg-panel font-medium text-ink shadow-[0_1px_2px_rgb(var(--kiki-shadow-ink)/0.08)]'
                  : 'text-ink-faint hover:text-ink'
              }`}
            >
              <Icon name="code" size={12} />
              <span>{t('md.mermaid.code')}</span>
            </button>
          </div>

          <button
            type="button"
            data-mermaid-copy=""
            onClick={copySource}
            title={t('cb.copyTitle')}
            aria-label={t('cb.copyTitle')}
            className={`inline-flex min-h-7 items-center gap-1 rounded-md px-2 font-sans text-[12px] transition-colors ${
              copied ? 'text-success' : 'text-ink-soft hover:bg-paper hover:text-ink'
            }`}
          >
            <Icon name={copied ? 'check' : 'copy'} size={12} />
            <span className="max-sm:hidden">{copied ? t('cb.copied') : t('cb.copy')}</span>
          </button>

          <button
            type="button"
            data-mermaid-fullscreen=""
            onClick={openFullscreen}
            title={t('md.mermaid.fullscreen')}
            aria-label={t('md.mermaid.fullscreen')}
            className="inline-flex min-h-7 items-center gap-1 rounded-md px-2 font-sans text-[12px] text-ink-soft transition-colors hover:bg-paper hover:text-ink"
          >
            <Icon name="expand" size={12} />
          </button>
        </div>
      </div>

      {mode === 'code' ? (
        <div className="overflow-x-auto px-3.5 py-3">
          <pre className="m-0 border-none bg-transparent p-0 font-mono text-[12.5px] leading-[1.55] whitespace-pre text-ink">
            <code>{code}</code>
          </pre>
        </div>
      ) : (
        <div
          ref={canvasRef}
          data-mermaid-diagram=""
          className="kiki-md-mermaid-stage relative max-h-[min(60dvh,520px)] overflow-hidden p-4"
        >
          <img
            src={currentDiagram.url}
            alt={code}
            draggable={false}
            className="kiki-md-mermaid-img mx-auto block h-auto"
            style={
              natural !== null && canvasWidth > 0
                ? { width: `${Math.round(natural.width * fit)}px`, maxWidth: '100%' }
                : { maxWidth: '100%' }
            }
          />
          {hasContentBelow ? (
            <div
              aria-hidden="true"
              data-source-ignore="true"
              className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-panel to-transparent"
            />
          ) : null}
          {/* Hidden searchable source for Cmd+F find-in-thread (T3 Code pattern). */}
          <pre className="sr-only" data-source-ignore="true">
            {code}
          </pre>
        </div>
      )}

      {fallbackModal !== null ? (
        <MarkdownFullscreenModal
          payload={fallbackModal}
          onClose={() => { setFallbackModal(null); }}
        />
      ) : null}
    </div>
  );
}
