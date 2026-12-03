import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
} from 'react';
import { Menu } from '@base-ui/react/menu';

import { useI18n } from '../../i18n';
import { pushToast } from '../../lib/toasts';
import { Icon } from '../icons';
import { MarkdownFullscreenModal } from './MarkdownFullscreenHost';
import {
  hasMarkdownFullscreenHost,
  openMarkdownFullscreen,
  type MarkdownFullscreenPayload,
} from './markdownFullscreenStore';
import {
  copyTableToClipboard,
  downloadTableCsv,
  extractCleanCellText,
  resolveCellAlign,
  type TableCopyFormat,
} from './tableExport';
import {
  StreamingTailContext,
  TableViewContext,
  type TableViewMode,
} from './tableViewContext';

type TableProps = ComponentProps<'table'> & { node?: unknown };
type ThProps = ComponentProps<'th'> & { node?: unknown };
type TdProps = ComponentProps<'td'> & { node?: unknown };

interface ScrollOverflowState {
  readonly hasOverflow: boolean;
  readonly canScrollLeft: boolean;
  readonly canScrollRight: boolean;
}

interface TableLayoutMetrics {
  readonly laneWidth: number;
  readonly naturalWidth: number;
  readonly stickyCol1: boolean;
  readonly canToggleCards: boolean;
  readonly showExpand: boolean;
  readonly isCompactTable: boolean;
}

const NO_OVERFLOW: ScrollOverflowState = {
  hasOverflow: false,
  canScrollLeft: false,
  canScrollRight: false,
};

const INITIAL_METRICS: TableLayoutMetrics = {
  laneWidth: 0,
  naturalWidth: 0,
  stickyCol1: false,
  canToggleCards: false,
  showExpand: false,
  isCompactTable: true,
};

const EMPTY_HEADERS: readonly string[] = [];
const TABLE_MODE_VIEW_CONTEXT = { mode: 'table' as const, headers: EMPTY_HEADERS };

const EDGE_TOLERANCE_PX = 2;
const BREAKOUT_ENTER_HYSTERESIS_PX = 16;
const BREAKOUT_EXIT_HYSTERESIS_PX = 8;
const STICKY_COL1_MAX_PX = 180;
const STICKY_COL1_MAX_RATIO = 0.38;

const MENU_POPUP_CLASS =
  'z-[120] min-w-[148px] rounded-lg border border-hairline bg-panel p-1 shadow-[0_10px_28px_-12px_rgb(var(--kiki-shadow-ink)/0.28)] outline-none';
const MENU_ITEM_CLASS =
  'flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left font-sans text-[12px] text-ink outline-none transition-colors data-[highlighted]:bg-paper';

function readTableStructure(tableEl: HTMLTableElement): {
  readonly headerCells: HTMLTableCellElement[];
  readonly colCount: number;
  readonly rowCount: number;
} {
  const theadRow = tableEl.tHead?.rows[0];
  const firstRow = theadRow ?? tableEl.rows[0];
  const headerCells = firstRow !== undefined ? Array.from(firstRow.cells) : [];
  const colCount = headerCells.length;
  let rowCount = 0;
  if (tableEl.tBodies.length > 0) {
    for (let i = 0; i < tableEl.tBodies.length; i += 1) {
      rowCount += tableEl.tBodies[i]?.rows.length ?? 0;
    }
  } else {
    rowCount = Math.max(0, tableEl.rows.length - (theadRow !== undefined ? 1 : 0));
  }
  return { headerCells, colCount, rowCount };
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function KikiTableHeaderCell({
  children,
  align,
  style,
  node: _node,
  ...props
}: ThProps) {
  const dataAlign = resolveCellAlign(
    typeof style?.textAlign === 'string' ? style.textAlign : undefined,
    align,
  );
  return (
    <th {...props} style={style} data-align={dataAlign}>
      {children}
    </th>
  );
}

export function KikiTableDataCell({
  children,
  align,
  style,
  node: _node,
  ...props
}: TdProps) {
  const { mode, headers } = useContext(TableViewContext);
  const tdRef = useRef<HTMLTableCellElement>(null);
  const [colIndex, setColIndex] = useState(-1);
  const dataAlign = resolveCellAlign(
    typeof style?.textAlign === 'string' ? style.textAlign : undefined,
    align,
  );

  useLayoutEffect(() => {
    if (mode !== 'cards') return;
    const cell = tdRef.current;
    if (cell === null) return;
    const nextIndex =
      cell.cellIndex >= 0
        ? cell.cellIndex
        : cell.parentElement === null
          ? -1
          : [...cell.parentElement.children].indexOf(cell);
    setColIndex((prev) => (prev === nextIndex ? prev : nextIndex));
  }, [mode, children]);

  const cardLabel = mode === 'cards' && colIndex >= 0 ? (headers[colIndex] ?? '') : '';

  return (
    <td {...props} ref={tdRef} style={style} data-align={dataAlign}>
      {mode === 'cards' ? (
        <>
          <span className="kiki-md-card-label" data-source-ignore="true">
            {cardLabel}
          </span>
          <div className="kiki-md-card-value">{children}</div>
        </>
      ) : (
        children
      )}
    </td>
  );
}

export function KikiMarkdownTable({ children, className, node: _node, ...props }: TableProps) {
  const { t } = useI18n();
  const isLiveTail = useContext(StreamingTailContext);
  const wrapRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const [overflow, setOverflow] = useState(NO_OVERFLOW);
  const [metrics, setMetrics] = useState(INITIAL_METRICS);
  const [breakout, setBreakout] = useState(false);
  const [mode, setMode] = useState<TableViewMode>('table');
  const [cardHeaders, setCardHeaders] = useState(EMPTY_HEADERS);
  const [menuMounted, setMenuMounted] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [fallbackModal, setFallbackModal] = useState<MarkdownFullscreenPayload | null>(null);
  const naturalWidthRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
  }, []);

  const measureScroll = useCallback(() => {
    const element = scrollRef.current;
    if (element === null) return;
    const { scrollLeft, scrollWidth, clientWidth } = element;
    const hasOverflow = scrollWidth > clientWidth + EDGE_TOLERANCE_PX;
    const canScrollLeft = hasOverflow && scrollLeft > EDGE_TOLERANCE_PX;
    const canScrollRight = hasOverflow && scrollLeft + clientWidth < scrollWidth - EDGE_TOLERANCE_PX;
    setOverflow((previous) =>
      previous.hasOverflow === hasOverflow &&
      previous.canScrollLeft === canScrollLeft &&
      previous.canScrollRight === canScrollRight
        ? previous
        : { hasOverflow, canScrollLeft, canScrollRight },
    );
  }, []);

  const measureGeometry = useCallback(() => {
    const wrap = wrapRef.current;
    const scrollEl = scrollRef.current;
    const tableEl = tableRef.current;
    if (wrap === null || scrollEl === null || tableEl === null) return;

    // Lane width comes from the prose parent, never the outer breakout wrapper,
    // so `<table>` (`width: max-content; min-width: min(100%, var(--kiki-md-lane-w))`)
    // reports an intrinsic width invariant to whether breakout is ON or OFF.
    const laneHost = wrap.parentElement;
    const laneWidth = laneHost !== null ? Math.round(laneHost.clientWidth) : Math.round(scrollEl.clientWidth);
    const paneHost = wrap.closest<HTMLElement>('[data-transcript-virtual-content]');
    const containerWidth = paneHost !== null ? Math.round(paneHost.clientWidth) : laneWidth;

    const { headerCells, colCount, rowCount } = readTableStructure(tableEl);
    if (mode === 'cards') {
      const nextHeaders = headerCells.map((cell) => extractCleanCellText(cell));
      setCardHeaders((prev) => (sameStringArray(prev, nextHeaders) ? prev : nextHeaders));
    }

    const naturalWidth =
      mode === 'table'
        ? Math.ceil(Math.max(tableEl.getBoundingClientRect().width, tableEl.scrollWidth))
        : naturalWidthRef.current;
    naturalWidthRef.current = naturalWidth;

    const { scrollLeft, scrollWidth, clientWidth } = scrollEl;
    const hasOverflow = mode === 'table' && scrollWidth > clientWidth + EDGE_TOLERANCE_PX;
    const canScrollLeft = hasOverflow && scrollLeft > EDGE_TOLERANCE_PX;
    const canScrollRight = hasOverflow && scrollLeft + clientWidth < scrollWidth - EDGE_TOLERANCE_PX;

    setOverflow((previous) =>
      previous.hasOverflow === hasOverflow &&
      previous.canScrollLeft === canScrollLeft &&
      previous.canScrollRight === canScrollRight
        ? previous
        : { hasOverflow, canScrollLeft, canScrollRight },
    );

    const firstCell = headerCells[0];
    const col1Width = firstCell !== undefined ? Math.ceil(firstCell.getBoundingClientRect().width) : 0;
    const stickyCol1 =
      mode === 'table' &&
      hasOverflow &&
      colCount >= 5 &&
      col1Width > 0 &&
      clientWidth > 0 &&
      col1Width <= Math.min(STICKY_COL1_MAX_PX, clientWidth * STICKY_COL1_MAX_RATIO);

    const canToggleCards =
      mode === 'cards' ||
      (colCount >= 4 && hasOverflow) ||
      (containerWidth > 0 && containerWidth < 560 && colCount >= 3);
    const showExpand = colCount >= 4 || rowCount >= 8 || hasOverflow;
    const isCompactTable = colCount <= 2 && !hasOverflow && mode !== 'cards';

    setMetrics((prev) =>
      prev.laneWidth === laneWidth &&
      prev.naturalWidth === naturalWidth &&
      prev.stickyCol1 === stickyCol1 &&
      prev.canToggleCards === canToggleCards &&
      prev.showExpand === showExpand &&
      prev.isCompactTable === isCompactTable
        ? prev
        : { laneWidth, naturalWidth, stickyCol1, canToggleCards, showExpand, isCompactTable },
    );

    if (mode === 'cards') {
      setBreakout(false);
    } else if (laneWidth > 0) {
      setBreakout((prev) => {
        if (!prev) return naturalWidth > laneWidth + BREAKOUT_ENTER_HYSTERESIS_PX;
        // Streaming latch: defer ON -> OFF release until the tail settles.
        if (isLiveTail) return true;
        return naturalWidth > laneWidth - BREAKOUT_EXIT_HYSTERESIS_PX;
      });
    }
  }, [isLiveTail, mode]);

  useLayoutEffect(() => {
    measureGeometry();
    const wrap = wrapRef.current;
    const scrollElement = scrollRef.current;
    const tableElement = tableRef.current;
    if (wrap === null || scrollElement === null || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measureGeometry);
    if (wrap.parentElement !== null) observer.observe(wrap.parentElement);
    const paneHost = wrap.closest<HTMLElement>('[data-transcript-virtual-content]');
    if (paneHost !== null && paneHost !== wrap.parentElement) observer.observe(paneHost);
    observer.observe(scrollElement);
    if (tableElement !== null) observer.observe(tableElement);
    return () => { observer.disconnect(); };
  }, [measureGeometry, children]);

  const handleCopy = (format: TableCopyFormat) => {
    const tableEl = tableRef.current;
    if (tableEl === null) return;
    void copyTableToClipboard(tableEl, format)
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

  const handleDownloadCsv = () => {
    const tableEl = tableRef.current;
    if (tableEl === null) return;
    try {
      downloadTableCsv(tableEl);
    } catch {
      pushToast({ tone: 'error', text: t('md.table.exportFailed') });
    }
  };

  const handleExpand = () => {
    const tableEl = tableRef.current;
    const structure = tableEl !== null ? readTableStructure(tableEl) : null;
    const headers = structure !== null ? structure.headerCells.map((cell) => extractCleanCellText(cell)) : [];
    const payload: MarkdownFullscreenPayload = {
      kind: 'table',
      children,
      rows: structure?.rowCount ?? 0,
      cols: structure?.colCount ?? 0,
      headers,
      initialMode: mode,
    };
    if (hasMarkdownFullscreenHost()) {
      openMarkdownFullscreen(payload);
    } else {
      setFallbackModal(payload);
    }
  };

  const canToggleCards = mode === 'cards' || metrics.canToggleCards;
  const showExpand = metrics.showExpand || breakout;
  const isCompactTable = metrics.isCompactTable && mode !== 'cards';

  const wrapStyle = useMemo(() => {
    const next: Record<string, string> = {};
    if (metrics.laneWidth > 0) next['--kiki-md-lane-w'] = `${metrics.laneWidth}px`;
    if (breakout && metrics.naturalWidth > 0) {
      next['--kiki-block-intrinsic-w'] = `${metrics.naturalWidth}px`;
    }
    return next as CSSProperties;
  }, [breakout, metrics.laneWidth, metrics.naturalWidth]);

  const viewContextValue = useMemo(
    () => (mode === 'table' ? TABLE_MODE_VIEW_CONTEXT : { mode, headers: cardHeaders }),
    [mode, cardHeaders],
  );

  return (
    <div
      ref={wrapRef}
      data-streamdown="table-wrapper"
      data-breakout={breakout ? 'true' : undefined}
      data-view={mode}
      data-menu-open={menuOpen ? 'true' : undefined}
      data-compact-table={isCompactTable ? 'true' : undefined}
      data-sticky-col1={metrics.stickyCol1 ? 'true' : undefined}
      data-overflow-x={overflow.hasOverflow || undefined}
      data-can-scroll-left={overflow.canScrollLeft || undefined}
      data-can-scroll-right={overflow.canScrollRight || undefined}
      style={wrapStyle}
      className="kiki-md-table-wrap kiki-md-breakout"
    >
      <div
        ref={scrollRef}
        data-base-ui-swipe-ignore="x"
        tabIndex={overflow.hasOverflow ? 0 : undefined}
        onScroll={measureScroll}
        className="kiki-md-table-scroll"
      >
        <TableViewContext.Provider value={viewContextValue}>
          <table
            {...props}
            ref={tableRef}
            data-streamdown="table"
            className={['kiki-md-table-el', className].filter(Boolean).join(' ')}
          >
            {children}
          </table>
        </TableViewContext.Provider>
      </div>

      {/* Quiet bottom-right micro-strip in normal flow below the scrollport:
          zero header occlusion, zero top-paragraph overlap, and ignored by DOM annotation offsets. */}
      <div
        role="group"
        aria-label={t('md.table.actionsAria')}
        data-source-ignore="true"
        className="kiki-md-table-actions"
      >
        <div className="kiki-md-table-action-group">
          <button
            type="button"
            data-table-copy=""
            onClick={() => { handleCopy('markdown'); }}
            title={t('md.table.copyMarkdown')}
            aria-label={t('md.table.copyMarkdown')}
            className={`kiki-md-table-btn ${copied ? 'text-success' : ''}`}
          >
            <Icon name={copied ? 'check' : 'copy'} size={12} />
            <span>{copied ? t('cb.copied') : t('md.table.copy')}</span>
          </button>

          {menuMounted ? (
            <Menu.Root open={menuOpen} onOpenChange={setMenuOpen}>
              <Menu.Trigger
                type="button"
                data-table-copy-menu=""
                aria-label={t('md.table.copyMenuAria')}
                title={t('md.table.copyMenuAria')}
                className="kiki-md-table-btn kiki-md-table-btn--icon"
              >
                <Icon name="chevronDown" size={12} />
              </Menu.Trigger>
              <Menu.Portal>
                <Menu.Positioner side="bottom" align="end" sideOffset={4} className="z-[120]">
                  <Menu.Popup className={MENU_POPUP_CLASS}>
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
                    <div className="mx-1 my-1 border-t border-hairline" />
                    <Menu.Item className={MENU_ITEM_CLASS} onClick={handleDownloadCsv}>
                      <Icon name="download" size={12} className="text-ink-faint" />
                      {t('md.table.downloadCsv')}
                    </Menu.Item>
                  </Menu.Popup>
                </Menu.Positioner>
              </Menu.Portal>
            </Menu.Root>
          ) : (
            <button
              type="button"
              data-table-copy-menu=""
              aria-haspopup="menu"
              aria-expanded={false}
              aria-label={t('md.table.copyMenuAria')}
              title={t('md.table.copyMenuAria')}
              onClick={() => {
                setMenuMounted(true);
                setMenuOpen(true);
              }}
              className="kiki-md-table-btn kiki-md-table-btn--icon"
            >
              <Icon name="chevronDown" size={12} />
            </button>
          )}
        </div>

        {canToggleCards ? (
          <button
            type="button"
            data-table-view-toggle=""
            aria-pressed={mode === 'cards'}
            onClick={() => { setMode((prev) => (prev === 'table' ? 'cards' : 'table')); }}
            title={t('md.table.toggleViewAria')}
            className="kiki-md-table-btn"
          >
            <Icon name={mode === 'cards' ? 'table' : 'cards'} size={12} />
            <span>{mode === 'cards' ? t('md.table.viewTable') : t('md.table.viewCards')}</span>
          </button>
        ) : null}

        {showExpand ? (
          <button
            type="button"
            data-table-expand=""
            onClick={handleExpand}
            title={t('md.table.expand')}
            aria-label={t('md.table.expand')}
            className="kiki-md-table-btn"
          >
            <Icon name="expand" size={12} />
            <span>{t('md.table.expand')}</span>
          </button>
        ) : null}
      </div>

      {fallbackModal !== null ? (
        <MarkdownFullscreenModal
          payload={fallbackModal}
          onClose={() => { setFallbackModal(null); }}
        />
      ) : null}
    </div>
  );
}
