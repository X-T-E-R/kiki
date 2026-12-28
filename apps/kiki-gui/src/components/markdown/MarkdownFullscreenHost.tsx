import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { Menu } from '@base-ui/react/menu';

import { useI18n } from '../../i18n';
import { copyTextToClipboard } from '../../lib/clipboard';
import { pushToast } from '../../lib/toasts';
import { Dialog, MODAL_ESCAPE_ATTRIBUTE } from '../Dialog';
import { Icon } from '../icons';
import {
  closeMarkdownFullscreen,
  registerMarkdownFullscreenHost,
  useMarkdownFullscreen,
  type MarkdownFullscreenPayload,
} from './markdownFullscreenStore';
import { toXmlSvg } from './mermaidSvg';
import {
  clampOffset,
  containZoom,
  MAX_ZOOM,
  MIN_ZOOM,
  parseSvgSize,
  stepZoom,
  stripSvgMaxWidth,
  zoomAroundPoint,
  type Point,
  type Size,
} from './mermaidView';
import {
  copyTableToClipboard,
  downloadTableCsv,
  type TableCopyFormat,
} from './tableExport';
import { TableViewContext, type TableViewMode } from './tableViewContext';

const MENU_POPUP_CLASS =
  'z-[120] min-w-[148px] rounded-lg border border-hairline bg-panel p-1 shadow-[0_10px_28px_-12px_rgb(var(--kiki-shadow-ink)/0.28)] outline-none';
const MENU_ITEM_CLASS =
  'flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left font-sans text-[12px] text-ink outline-none transition-colors data-[highlighted]:bg-paper';

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    window.setTimeout(() => { URL.revokeObjectURL(url); }, 1000);
  }
}

async function downloadSvgAsPng(svg: string, filename: string): Promise<void> {
  const xmlSvg = toXmlSvg(svg);
  const size = parseSvgSize(xmlSvg) ?? { width: 1200, height: 800 };
  const scale = 2;
  const blob = new Blob([xmlSvg], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image();
      image.onload = () => { resolve(image); };
      image.onerror = () => { reject(new Error('Failed to decode SVG for PNG export')); };
      image.src = url;
    });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(size.width * scale));
    canvas.height = Math.max(1, Math.round(size.height * scale));
    const ctx = canvas.getContext('2d');
    if (ctx === null) throw new Error('Canvas 2D context unavailable');
    ctx.scale(scale, scale);
    ctx.drawImage(img, 0, 0, size.width, size.height);
    const pngBlob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((result) => {
        if (result !== null) resolve(result);
        else reject(new Error('PNG encode failed'));
      }, 'image/png');
    });
    triggerDownload(pngBlob, filename);
  } finally {
    URL.revokeObjectURL(url);
  }
}

function TableFullscreenModal({
  payload,
  onClose,
}: {
  readonly payload: Extract<MarkdownFullscreenPayload, { kind: 'table' }>;
  readonly onClose: () => void;
}) {
  const { t } = useI18n();
  const [mode, setMode] = useState<TableViewMode>(payload.initialMode);
  const [copiedFormat, setCopiedFormat] = useState<TableCopyFormat | null>(null);
  const [modalBodyEl, setModalBodyEl] = useState<HTMLDivElement | null>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
  }, []);

  const title = t('md.table.modalTitle', {
    rows: payload.rows,
    cols: payload.cols,
  });

  const handleCopy = (format: TableCopyFormat) => {
    const tableEl = tableRef.current;
    if (tableEl === null) return;
    void copyTableToClipboard(tableEl, format, payload.getFullTableData?.())
      .then(() => {
        setCopiedFormat(format);
        if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => {
          copyTimerRef.current = null;
          setCopiedFormat(null);
        }, 1500);
      })
      .catch(() => {
        pushToast({ tone: 'error', text: t('transcript.copyFailed') });
      });
  };

  const handleDownloadCsv = () => {
    const tableEl = tableRef.current;
    if (tableEl === null) return;
    try {
      downloadTableCsv(tableEl, 'table.csv', payload.getFullTableData?.());
    } catch {
      pushToast({ tone: 'error', text: t('md.table.exportFailed') });
    }
  };

  const viewContextValue = useMemo(
    () => ({ mode, headers: payload.headers }),
    [mode, payload.headers],
  );

  return (
    <Dialog
      ariaLabel={title}
      overlayId="markdown-table-fullscreen"
      onClose={onClose}
      overlayClassName="fixed inset-0 z-50 flex items-center justify-center bg-shell/35 p-4 backdrop-blur-[1px]"
      panelClassName="kiki-md-modal kiki-md-table-modal anim-enter flex max-h-[calc(100dvh-32px)] w-[min(1280px,calc(100vw-32px))] flex-col overflow-hidden rounded-xl border border-hairline bg-panel shadow-[0_20px_56px_-18px_rgb(var(--kiki-shadow-ink)/0.42)] outline-none"
    >
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-hairline px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <Icon name="table" size={14} className="shrink-0 text-ink-faint" />
          <span className="truncate font-sans text-[13px] font-bold text-ink">{title}</span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <div
            role="group"
            aria-label={t('md.table.toggleViewAria')}
            className="inline-flex items-center rounded-md border border-hairline bg-paper p-0.5"
          >
            <button
              type="button"
              data-modal-table-mode="table"
              aria-pressed={mode === 'table'}
              onClick={() => { setMode('table'); }}
              className={`inline-flex min-h-7 items-center gap-1 rounded px-2 font-sans text-[12px] transition-colors ${
                mode === 'table'
                  ? 'bg-panel text-ink shadow-[0_1px_2px_rgb(var(--kiki-shadow-ink)/0.08)]'
                  : 'text-ink-faint hover:text-ink'
              }`}
            >
              <Icon name="table" size={12} />
              {t('md.table.viewTable')}
            </button>
            <button
              type="button"
              data-modal-table-mode="cards"
              aria-pressed={mode === 'cards'}
              onClick={() => { setMode('cards'); }}
              className={`inline-flex min-h-7 items-center gap-1 rounded px-2 font-sans text-[12px] transition-colors ${
                mode === 'cards'
                  ? 'bg-panel text-ink shadow-[0_1px_2px_rgb(var(--kiki-shadow-ink)/0.08)]'
                  : 'text-ink-faint hover:text-ink'
              }`}
            >
              <Icon name="cards" size={12} />
              {t('md.table.viewCards')}
            </button>
          </div>

          <Menu.Root>
            <Menu.Trigger
              type="button"
              aria-label={t('md.table.copyMenuAria')}
              className="inline-flex min-h-7 items-center gap-1 rounded-md border border-hairline bg-paper px-2.5 font-sans text-[12px] text-ink-soft transition-colors hover:bg-panel hover:text-ink"
            >
              <Icon name={copiedFormat !== null ? 'check' : 'copy'} size={12} className={copiedFormat !== null ? 'text-success' : undefined} />
              <span>{copiedFormat !== null ? t('cb.copied') : t('md.table.copy')}</span>
              <Icon name="chevronDown" size={12} className="text-ink-faint" />
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Positioner side="bottom" align="end" sideOffset={4} className="z-[120]">
                <Menu.Popup
                  className={MENU_POPUP_CLASS}
                  {...{ [MODAL_ESCAPE_ATTRIBUTE]: 'markdown-table-fullscreen' }}
                >
                  <Menu.Item className={MENU_ITEM_CLASS} onClick={() => { handleCopy('markdown'); }}>
                    <Icon name="copy" size={12} className="text-ink-faint" />
                    {t('md.table.copyMarkdown')}
                  </Menu.Item>
                  <Menu.Item className={MENU_ITEM_CLASS} onClick={() => { handleCopy('csv'); }}>
                    <Icon name="copy" size={12} className="text-ink-faint" />
                    {t('md.table.copyCsv')}
                  </Menu.Item>
                  <Menu.Item className={MENU_ITEM_CLASS} onClick={() => { handleCopy('tsv'); }}>
                    <Icon name="copy" size={12} className="text-ink-faint" />
                    {t('md.table.copyTsv')}
                  </Menu.Item>
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          </Menu.Root>

          <button
            type="button"
            onClick={handleDownloadCsv}
            className="inline-flex min-h-7 items-center gap-1 rounded-md border border-hairline bg-paper px-2.5 font-sans text-[12px] text-ink-soft transition-colors hover:bg-panel hover:text-ink"
          >
            <Icon name="download" size={12} />
            <span>{t('md.table.downloadCsv')}</span>
          </button>

          <button
            type="button"
            data-autofocus=""
            onClick={onClose}
            aria-label={t('common.close')}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-ink-faint transition-colors hover:bg-paper hover:text-ink"
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      </header>

      <div
        ref={setModalBodyEl}
        className="kiki-md kiki-md-table-modal-body flex-1 overflow-auto overscroll-contain"
        data-view={mode}
      >
        <TableViewContext.Provider value={viewContextValue}>
          <table
            ref={tableRef}
            aria-rowcount={payload.rows + 1}
            className="kiki-md-table-el kiki-md-table-el--modal"
          >
            {payload.renderTableContent !== undefined
              ? payload.renderTableContent(modalBodyEl, mode)
              : payload.children}
          </table>
        </TableViewContext.Provider>
      </div>
    </Dialog>
  );
}

const NO_SIZE: Size = { width: 0, height: 0 };

function MermaidFullscreenModal({
  payload,
  onClose,
}: {
  readonly payload: Extract<MarkdownFullscreenPayload, { kind: 'mermaid' }>;
  readonly onClose: () => void;
}) {
  const { t } = useI18n();
  const [viewMode, setViewMode] = useState<'diagram' | 'code'>('diagram');
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [viewportEl, setViewportEl] = useState<HTMLDivElement | null>(null);
  const [viewport, setViewport] = useState(NO_SIZE);
  const [view, setView] = useState<{ zoom: number | null; offset: Point }>({
    zoom: null,
    offset: { x: 0, y: 0 },
  });
  const [isPanning, setIsPanning] = useState(false);
  const panRef = useRef<{ pointer: number; from: Point; origin: Point } | null>(null);

  const cleanSvg = useMemo(() => toXmlSvg(stripSvgMaxWidth(payload.svg)), [payload.svg]);
  const natural = useMemo(() => parseSvgSize(cleanSvg), [cleanSvg]);
  const [svgBlobUrl, setSvgBlobUrl] = useState<string | null>(null);

  useEffect(() => {
    const nextUrl = URL.createObjectURL(new Blob([cleanSvg], { type: 'image/svg+xml' }));
    setSvgBlobUrl(nextUrl);
    return () => {
      URL.revokeObjectURL(nextUrl);
    };
  }, [cleanSvg]);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
  }, []);

  useLayoutEffect(() => {
    if (viewportEl === null) return;
    const read = () => {
      setViewport({
        width: viewportEl.clientWidth,
        height: viewportEl.clientHeight,
      });
    };
    read();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(read);
    observer.observe(viewportEl);
    return () => { observer.disconnect(); };
  }, [viewportEl]);

  const fit = natural !== null ? containZoom(natural, viewport) : 1;
  const zoom = view.zoom ?? fit;
  const content: Size = natural !== null
    ? { width: natural.width * zoom, height: natural.height * zoom }
    : viewport;
  const offset = clampOffset(view.offset, content, viewport);

  const geometryRef = useRef({ natural, viewport, fit });
  geometryRef.current = { natural, viewport, fit };

  const applyZoom = useCallback((direction: 1 | -1, anchor: Point | null) => {
    setView((prev) => {
      const { natural: nat, viewport: box, fit: fitNow } = geometryRef.current;
      if (nat === null) return prev;
      const current = prev.zoom ?? fitNow;
      const next = stepZoom(current, direction);
      if (next === current) return prev;
      const point = anchor ?? { x: box.width / 2, y: box.height / 2 };
      const from = clampOffset(
        prev.offset,
        { width: nat.width * current, height: nat.height * current },
        box,
      );
      return {
        zoom: next,
        offset: zoomAroundPoint({ zoom: current, nextZoom: next, offset: from, point }),
      };
    });
  }, []);

  // Wheel zoom applies strictly inside the fullscreen modal (never on the inline transcript card).
  useEffect(() => {
    if (viewportEl === null || viewMode !== 'diagram') return;
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY === 0) return;
      event.preventDefault();
      const rect = viewportEl.getBoundingClientRect();
      applyZoom(event.deltaY > 0 ? -1 : 1, {
        x: event.clientX - rect.left,
        y: event.clientY - rect.top,
      });
    };
    viewportEl.addEventListener('wheel', onWheel, { passive: false });
    return () => { viewportEl.removeEventListener('wheel', onWheel); };
  }, [applyZoom, viewportEl, viewMode]);

  const canPan = content.width > viewport.width + 1 || content.height > viewport.height + 1;

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !canPan) return;
    panRef.current = {
      pointer: event.pointerId,
      from: { x: event.clientX, y: event.clientY },
      origin: offset,
    };
    setIsPanning(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const pan = panRef.current;
    if (pan === null || pan.pointer !== event.pointerId) return;
    event.preventDefault();
    setView((prev) => ({
      ...prev,
      offset: {
        x: pan.origin.x + (event.clientX - pan.from.x),
        y: pan.origin.y + (event.clientY - pan.from.y),
      },
    }));
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const pan = panRef.current;
    if (pan === null || pan.pointer !== event.pointerId) return;
    panRef.current = null;
    setIsPanning(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const copySource = () => {
    void copyTextToClipboard(payload.source)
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

  const zoomPercent = `${Math.round(zoom * 100)}%`;

  return (
    <Dialog
      ariaLabel={t('md.mermaid.modalTitle')}
      overlayId="markdown-mermaid-fullscreen"
      onClose={onClose}
      overlayClassName="fixed inset-0 z-50 flex items-center justify-center bg-shell/35 p-4 backdrop-blur-[1px]"
      panelClassName="kiki-md-modal kiki-md-mermaid-modal anim-enter flex h-[min(90dvh,920px)] w-[min(95vw,1440px)] flex-col overflow-hidden rounded-xl border border-hairline bg-panel shadow-[0_20px_56px_-18px_rgb(var(--kiki-shadow-ink)/0.42)] outline-none"
    >
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-hairline px-4 py-2.5">
        <div className="flex items-center gap-2">
          <Icon name="diagram" size={14} className="text-ink-faint" />
          <span className="font-sans text-[13px] font-bold text-ink">{t('md.mermaid.modalTitle')}</span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="inline-flex items-center rounded-md border border-hairline bg-paper p-0.5">
            <button
              type="button"
              aria-pressed={viewMode === 'diagram'}
              onClick={() => { setViewMode('diagram'); }}
              className={`inline-flex min-h-7 items-center gap-1 rounded px-2 font-sans text-[12px] transition-colors ${
                viewMode === 'diagram'
                  ? 'bg-panel text-ink shadow-[0_1px_2px_rgb(var(--kiki-shadow-ink)/0.08)]'
                  : 'text-ink-faint hover:text-ink'
              }`}
            >
              <Icon name="diagram" size={12} />
              {t('md.mermaid.diagram')}
            </button>
            <button
              type="button"
              aria-pressed={viewMode === 'code'}
              onClick={() => { setViewMode('code'); }}
              className={`inline-flex min-h-7 items-center gap-1 rounded px-2 font-sans text-[12px] transition-colors ${
                viewMode === 'code'
                  ? 'bg-panel text-ink shadow-[0_1px_2px_rgb(var(--kiki-shadow-ink)/0.08)]'
                  : 'text-ink-faint hover:text-ink'
              }`}
            >
              <Icon name="code" size={12} />
              {t('md.mermaid.code')}
            </button>
          </div>

          {viewMode === 'diagram' ? (
            <div className="inline-flex items-center rounded-md border border-hairline bg-paper p-0.5 tabular-nums">
              <button
                type="button"
                data-mermaid-zoom-out=""
                disabled={natural === null || zoom <= MIN_ZOOM}
                onClick={() => { applyZoom(-1, null); }}
                aria-label={t('md.mermaid.zoomOut')}
                title={t('md.mermaid.zoomOut')}
                className="inline-flex h-7 w-7 items-center justify-center rounded text-ink-soft transition-colors hover:bg-panel hover:text-ink disabled:opacity-40"
              >
                <Icon name="zoomOut" size={12} />
              </button>
              <span data-mermaid-zoom-label="" className="min-w-[44px] text-center font-sans text-[12px] text-ink-soft">
                {zoomPercent}
              </span>
              <button
                type="button"
                data-mermaid-zoom-in=""
                disabled={natural === null || zoom >= MAX_ZOOM}
                onClick={() => { applyZoom(1, null); }}
                aria-label={t('md.mermaid.zoomIn')}
                title={t('md.mermaid.zoomIn')}
                className="inline-flex h-7 w-7 items-center justify-center rounded text-ink-soft transition-colors hover:bg-panel hover:text-ink disabled:opacity-40"
              >
                <Icon name="zoomIn" size={12} />
              </button>
              <button
                type="button"
                data-mermaid-zoom-reset=""
                onClick={() => { setView({ zoom: null, offset: { x: 0, y: 0 } }); }}
                aria-label={t('md.mermaid.resetZoom')}
                title={t('md.mermaid.resetZoom')}
                className="inline-flex h-7 w-7 items-center justify-center rounded text-ink-soft transition-colors hover:bg-panel hover:text-ink"
              >
                <Icon name="reset" size={12} />
              </button>
            </div>
          ) : null}

          <Menu.Root>
            <Menu.Trigger
              type="button"
              className="inline-flex min-h-7 items-center gap-1 rounded-md border border-hairline bg-paper px-2.5 font-sans text-[12px] text-ink-soft transition-colors hover:bg-panel hover:text-ink"
            >
              <Icon name="download" size={12} />
              <span>{t('md.mermaid.download')}</span>
              <Icon name="chevronDown" size={12} className="text-ink-faint" />
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Positioner side="bottom" align="end" sideOffset={4} className="z-[120]">
                <Menu.Popup
                  className={MENU_POPUP_CLASS}
                  {...{ [MODAL_ESCAPE_ATTRIBUTE]: 'markdown-mermaid-fullscreen' }}
                >
                  <Menu.Item
                    className={MENU_ITEM_CLASS}
                    onClick={() => {
                      triggerDownload(new Blob([toXmlSvg(payload.svg)], { type: 'image/svg+xml;charset=utf-8' }), 'diagram.svg');
                    }}
                  >
                    {t('md.mermaid.downloadSvg')}
                  </Menu.Item>
                  <Menu.Item
                    className={MENU_ITEM_CLASS}
                    onClick={() => {
                      void downloadSvgAsPng(payload.svg, 'diagram.png').catch(() => {
                        pushToast({ tone: 'error', text: t('media.downloadFailed') });
                      });
                    }}
                  >
                    {t('md.mermaid.downloadPng')}
                  </Menu.Item>
                  <Menu.Item
                    className={MENU_ITEM_CLASS}
                    onClick={() => {
                      triggerDownload(new Blob([payload.source], { type: 'text/plain;charset=utf-8' }), 'diagram.mmd');
                    }}
                  >
                    {t('md.mermaid.downloadMmd')}
                  </Menu.Item>
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          </Menu.Root>

          <button
            type="button"
            onClick={copySource}
            className="inline-flex min-h-7 items-center gap-1 rounded-md border border-hairline bg-paper px-2.5 font-sans text-[12px] text-ink-soft transition-colors hover:bg-panel hover:text-ink"
          >
            <Icon name={copied ? 'check' : 'copy'} size={12} className={copied ? 'text-success' : undefined} />
            <span>{copied ? t('cb.copied') : t('cb.copy')}</span>
          </button>

          <button
            type="button"
            data-autofocus=""
            onClick={onClose}
            aria-label={t('common.close')}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-ink-faint transition-colors hover:bg-paper hover:text-ink"
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      </header>

      {viewMode === 'code' ? (
        <div className="flex-1 overflow-auto bg-paper p-5">
          <pre className="m-0 font-mono text-[13px] leading-relaxed whitespace-pre text-ink">
            <code>{payload.source}</code>
          </pre>
        </div>
      ) : (
        <div
          ref={setViewportEl}
          data-mermaid-canvas=""
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          className="relative flex-1 overflow-hidden bg-paper select-none"
          style={{
            cursor: canPan ? (isPanning ? 'grabbing' : 'grab') : 'default',
            touchAction: 'none',
          }}
        >
          {/* Crisp width-driven vector SVG zoom via inert blob <img>: width sets real
              layout size (zero transform:scale blur, zero will-change, zero inline SVG XSS). */}
          <div
            data-mermaid-svg-host=""
            className="kiki-md-mermaid-svg"
            style={{
              width: natural !== null ? `${natural.width * zoom}px` : '100%',
              transform: `translate(${Math.round(offset.x)}px, ${Math.round(offset.y)}px)`,
            }}
          >
            {svgBlobUrl !== null ? (
              <img
                src={svgBlobUrl}
                alt={payload.source}
                draggable={false}
                className="block h-auto w-full max-w-none"
              />
            ) : null}
          </div>
        </div>
      )}
    </Dialog>
  );
}

export function MarkdownFullscreenModal({
  payload,
  onClose,
}: {
  readonly payload: MarkdownFullscreenPayload | null;
  readonly onClose: () => void;
}) {
  if (payload === null) return null;
  if (payload.kind === 'table') {
    return <TableFullscreenModal payload={payload} onClose={onClose} />;
  }
  return <MermaidFullscreenModal payload={payload} onClose={onClose} />;
}

/**
 * Root-level host mounted beside `<Toasts />` (outside virtualized transcript
 * `translate3d` rows) so fullscreen Table & Mermaid modals survive row unmounts.
 */
export function MarkdownFullscreenHost() {
  const payload = useMarkdownFullscreen();
  useEffect(() => registerMarkdownFullscreenHost(), []);
  return <MarkdownFullscreenModal payload={payload} onClose={closeMarkdownFullscreen} />;
}
