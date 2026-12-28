import {
  Children,
  cloneElement,
  isValidElement,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from 'react';
import { Menu } from '@base-ui/react/menu';
import { useVirtualizer } from '@tanstack/react-virtual';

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
  type CleanTableData,
  type TableColumnAlign,
  type TableCopyFormat,
} from './tableExport';
import {
  StreamingTailContext,
  TableViewContext,
  type TableViewMode,
} from './tableViewContext';

export type KikiMarkdownTableProps = ComponentProps<'table'> & {
  node?: unknown;
  /** When true, applies bounded vertical scrolling + sticky header styling. */
  readonly virtualized?: boolean;
  /** Authoritative total body row count when the DOM body is virtualized. */
  readonly totalRowCount?: number;
  /** Authoritative column count when the DOM body is virtualized. */
  readonly totalColCount?: number;
  /** Authoritative header labels for Cards view & modal header without DOM rescans. */
  readonly tableHeaders?: readonly string[];
  /** Lossless full-table data extractor for Copy/Export/Fullscreen on virtualized tables. */
  readonly getFullTableData?: () => CleanTableData;
  /** Optional renderer that binds virtualized table rows to the inline scrollport. */
  readonly renderTableContent?: (scrollContainer: HTMLDivElement | null, mode: TableViewMode) => ReactNode;
  /** Optional renderer that binds virtualized table rows to the fullscreen modal scrollport. */
  readonly renderFullscreenContent?: (scrollContainer: HTMLDivElement | null, mode: TableViewMode) => ReactNode;
  /** Optional external scroll handler for auto-follow tracking in virtualized tables. */
  readonly onScrollViewport?: (element: HTMLDivElement) => void;
};
type ThProps = ComponentProps<'th'> & { node?: unknown };
type TdProps = ComponentProps<'td'> & { node?: unknown; readonly colIndex?: number };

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
const STREAMING_MEASURE_THROTTLE_MS = 150;
const FALLBACK_VIRTUAL_ROW_THRESHOLD = 60;
const ESTIMATED_TABLE_ROW_HEIGHT_PX = 36;
const ESTIMATED_CARD_ROW_HEIGHT_PX = 132;
const FALLBACK_VIRTUAL_OVERSCAN = 8;

function extractTextFromReactNode(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractTextFromReactNode).join('');
  if (isValidElement<{ children?: ReactNode; 'data-source-ignore'?: unknown }>(node)) {
    if (node.props['data-source-ignore'] !== undefined) return '';
    if (node.type === 'br') return '\n';
    return extractTextFromReactNode(node.props.children);
  }
  return '';
}

function readReactCellAlign(props: Record<string, unknown>): TableColumnAlign {
  const style = props['style'] as CSSProperties | undefined;
  const align = typeof props['align'] === 'string' ? props['align'] : undefined;
  const dataAlign = typeof props['data-align'] === 'string' ? props['data-align'] : undefined;
  return resolveCellAlign(
    dataAlign ?? (typeof style?.textAlign === 'string' ? style.textAlign : undefined),
    align,
  );
}

interface ParsedChildrenTable {
  readonly thead: ReactElement | null;
  readonly tbody: ReactElement<{ children?: ReactNode }> | null;
  readonly bodyRows: readonly ReactElement[];
  readonly otherChildren: readonly ReactNode[];
}

function inspectChildrenTable(children: ReactNode): ParsedChildrenTable | null {
  let thead: ReactElement | null = null;
  let tbody: ReactElement<{ children?: ReactNode }> | null = null;
  const otherChildren: ReactNode[] = [];
  for (const child of Children.toArray(children)) {
    if (isValidElement<{ children?: ReactNode }>(child)) {
      if (child.type === 'thead' && thead === null) {
        thead = child;
        continue;
      }
      if (child.type === 'tbody' && tbody === null) {
        tbody = child;
        continue;
      }
    }
    otherChildren.push(child);
  }
  if (tbody === null) return null;
  const bodyRows: ReactElement[] = [];
  for (const row of Children.toArray(tbody.props.children)) {
    if (isValidElement(row)) bodyRows.push(row);
  }
  if (bodyRows.length < FALLBACK_VIRTUAL_ROW_THRESHOLD) return null;
  return { thead, tbody, bodyRows, otherChildren };
}

function extractCleanTableDataFromReactTable(parsed: ParsedChildrenTable): CleanTableData {
  const headers: string[] = [];
  const alignments: TableColumnAlign[] = [];
  const rows: string[][] = [];

  if (parsed.thead !== null) {
    const theadChildren = Children.toArray((parsed.thead.props as { children?: ReactNode }).children);
    const headerRow = theadChildren.find((child): child is ReactElement<{ children?: ReactNode }> => isValidElement(child));
    if (headerRow !== undefined) {
      for (const cell of Children.toArray(headerRow.props.children)) {
        if (!isValidElement<Record<string, unknown>>(cell)) continue;
        headers.push(extractTextFromReactNode(cell.props['children'] as ReactNode).trim());
        alignments.push(readReactCellAlign(cell.props));
      }
    }
  }

  for (const row of parsed.bodyRows) {
    const values: string[] = [];
    const rowChildren = Children.toArray((row.props as { children?: ReactNode }).children);
    for (let index = 0; index < rowChildren.length; index += 1) {
      const cell = rowChildren[index];
      if (!isValidElement<Record<string, unknown>>(cell)) continue;
      values.push(extractTextFromReactNode(cell.props['children'] as ReactNode).trim());
      if (alignments[index] === undefined) {
        const align = readReactCellAlign(cell.props);
        if (align !== undefined) alignments[index] = align;
      }
    }
    if (values.length > 0) rows.push(values);
  }

  return { headers, rows, alignments };
}

const DEFAULT_VIRTUAL_RECT = { width: 720, height: 520 } as const;

function observeFallbackTableRect(
  instance: { scrollElement: HTMLDivElement | null },
  cb: (rect: { width: number; height: number }) => void,
): (() => void) | void {
  const el = instance.scrollElement;
  if (el === null) {
    cb(DEFAULT_VIRTUAL_RECT);
    return;
  }
  const emit = () => {
    const rect = el.getBoundingClientRect();
    cb({
      width: rect.width > 0 ? rect.width : DEFAULT_VIRTUAL_RECT.width,
      height: rect.height > 0 ? rect.height : DEFAULT_VIRTUAL_RECT.height,
    });
  };
  emit();
  if (typeof ResizeObserver === 'undefined') return;
  const observer = new ResizeObserver(emit);
  observer.observe(el);
  return () => { observer.disconnect(); };
}

function VirtualizedChildrenTableContent({
  parsed,
  scrollContainer,
  mode,
}: {
  readonly parsed: ParsedChildrenTable;
  readonly scrollContainer: HTMLDivElement | null;
  readonly mode: TableViewMode;
}) {
  const rowCount = parsed.bodyRows.length;
  const colCount = useMemo(() => {
    const firstRow = parsed.bodyRows[0];
    if (firstRow === undefined) return 1;
    return Math.max(1, Children.count((firstRow.props as { children?: ReactNode }).children));
  }, [parsed.bodyRows]);

  const virtualizer = useVirtualizer<HTMLDivElement, HTMLTableRowElement>({
    count: rowCount,
    getScrollElement: () => scrollContainer,
    observeElementRect: observeFallbackTableRect,
    estimateSize: () => (mode === 'cards' ? ESTIMATED_CARD_ROW_HEIGHT_PX : ESTIMATED_TABLE_ROW_HEIGHT_PX),
    overscan: FALLBACK_VIRTUAL_OVERSCAN,
    initialRect: DEFAULT_VIRTUAL_RECT,
  });

  const virtualItems = virtualizer.getVirtualItems();
  const totalSize = virtualizer.getTotalSize();
  const topPad = virtualItems.length > 0 ? virtualItems[0]!.start : 0;
  const bottomPad = virtualItems.length > 0 ? Math.max(0, totalSize - virtualItems.at(-1)!.end) : 0;

  const windowedRows: ReactNode[] = [];
  if (topPad > 0) {
    windowedRows.push(
      <tr key="__kiki-vtop" data-table-spacer="top" data-source-ignore="true" aria-hidden="true">
        <td colSpan={colCount} style={{ height: `${topPad}px` }} />
      </tr>,
    );
  }
  for (const item of virtualItems) {
    const rowEl = parsed.bodyRows[item.index];
    if (rowEl === undefined) continue;
    windowedRows.push(
      cloneElement(rowEl as ReactElement<Record<string, unknown>>, {
        key: rowEl.key ?? `vrow-${item.index}`,
        'data-index': item.index,
        'aria-rowindex': item.index + 2,
      }),
    );
  }
  if (bottomPad > 0) {
    windowedRows.push(
      <tr key="__kiki-vbot" data-table-spacer="bottom" data-source-ignore="true" aria-hidden="true">
        <td colSpan={colCount} style={{ height: `${bottomPad}px` }} />
      </tr>,
    );
  }

  return (
    <>
      {parsed.thead}
      {parsed.tbody !== null ? cloneElement(parsed.tbody, undefined, windowedRows) : null}
      {parsed.otherChildren}
    </>
  );
}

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
  colIndex: explicitColIndex,
  ...props
}: TdProps) {
  const { mode, headers } = useContext(TableViewContext);
  const tdRef = useRef<HTMLTableCellElement>(null);
  const [measuredColIndex, setMeasuredColIndex] = useState(-1);
  const dataAlign = resolveCellAlign(
    typeof style?.textAlign === 'string' ? style.textAlign : undefined,
    align,
  );

  useLayoutEffect(() => {
    if (mode !== 'cards' || explicitColIndex !== undefined) return;
    const cell = tdRef.current;
    if (cell === null) return;
    const nextIndex =
      cell.cellIndex >= 0
        ? cell.cellIndex
        : cell.parentElement === null
          ? -1
          : [...cell.parentElement.children].indexOf(cell);
    setMeasuredColIndex((prev) => (prev === nextIndex ? prev : nextIndex));
  }, [mode, children, explicitColIndex]);

  const resolvedColIndex = explicitColIndex ?? measuredColIndex;
  const cardLabel = mode === 'cards' && resolvedColIndex >= 0 ? (headers[resolvedColIndex] ?? '') : '';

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

export function KikiMarkdownTable({
  children,
  className,
  node: _node,
  virtualized: explicitVirtualized = false,
  totalRowCount,
  totalColCount,
  tableHeaders,
  getFullTableData,
  renderTableContent,
  renderFullscreenContent,
  onScrollViewport,
  ...props
}: KikiMarkdownTableProps) {
  const { t } = useI18n();
  const isLiveTail = useContext(StreamingTailContext);
  const wrapRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [scrollContainerEl, setScrollContainerEl] = useState<HTMLDivElement | null>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const [overflow, setOverflow] = useState(NO_OVERFLOW);
  const [metrics, setMetrics] = useState(INITIAL_METRICS);
  const [breakout, setBreakout] = useState(false);
  const [mode, setMode] = useState<TableViewMode>('table');
  const [cardHeaders, setCardHeaders] = useState<readonly string[]>(() => tableHeaders ?? EMPTY_HEADERS);
  const [menuMounted, setMenuMounted] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [fallbackModal, setFallbackModal] = useState<MarkdownFullscreenPayload | null>(null);
  const naturalWidthRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const metricsRef = useRef(metrics);
  metricsRef.current = metrics;
  const lastMeasureAtRef = useRef(0);
  const measureRafRef = useRef<number | null>(null);
  const measureTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevLiveTailRef = useRef(isLiveTail);

  const fallbackParsed = useMemo(
    () => (renderTableContent !== undefined || explicitVirtualized ? null : inspectChildrenTable(children)),
    [children, explicitVirtualized, renderTableContent],
  );
  const isVirtualized = explicitVirtualized || fallbackParsed !== null;
  const authoritativeRowCount = totalRowCount ?? fallbackParsed?.bodyRows.length;
  const authoritativeColCount = totalColCount ?? tableHeaders?.length;
  const authoritativeCountsRef = useRef({ rows: authoritativeRowCount, cols: authoritativeColCount });
  authoritativeCountsRef.current = { rows: authoritativeRowCount, cols: authoritativeColCount };

  const resolveFullTableData = useCallback((): CleanTableData | undefined => {
    if (getFullTableData !== undefined) return getFullTableData();
    if (fallbackParsed !== null) return extractCleanTableDataFromReactTable(fallbackParsed);
    return undefined;
  }, [fallbackParsed, getFullTableData]);

  const setScrollNode = useCallback((el: HTMLDivElement | null) => {
    scrollRef.current = el;
    setScrollContainerEl((prev) => (prev === el ? prev : el));
  }, []);

  useEffect(() => {
    if (tableHeaders !== undefined) {
      setCardHeaders((prev) => (sameStringArray(prev, tableHeaders) ? prev : tableHeaders));
    }
  }, [tableHeaders]);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    if (measureRafRef.current !== null) cancelAnimationFrame(measureRafRef.current);
    if (measureTimerRef.current !== null) clearTimeout(measureTimerRef.current);
  }, []);

  const measureScroll = useCallback(() => {
    const element = scrollRef.current;
    if (element === null) return;
    onScrollViewport?.(element);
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
  }, [onScrollViewport]);

  const measureGeometry = useCallback(() => {
    const wrap = wrapRef.current;
    const scrollEl = scrollRef.current;
    const tableEl = tableRef.current;
    if (wrap === null || scrollEl === null || tableEl === null) return;
    lastMeasureAtRef.current = performance.now();

    // Lane width comes from the prose parent, never the outer breakout wrapper,
    // so `<table>` (`width: max-content; min-width: min(100%, var(--kiki-md-lane-w))`)
    // reports an intrinsic width invariant to whether breakout is ON or OFF.
    const laneHost = wrap.parentElement;
    const laneWidth = laneHost !== null ? Math.round(laneHost.clientWidth) : Math.round(scrollEl.clientWidth);
    const paneHost = wrap.closest<HTMLElement>('[data-transcript-virtual-content]');
    const containerWidth = paneHost !== null ? Math.round(paneHost.clientWidth) : laneWidth;

    const structure = readTableStructure(tableEl);
    const colCount = authoritativeCountsRef.current.cols ?? structure.colCount;
    const rowCount = authoritativeCountsRef.current.rows ?? structure.rowCount;
    if (mode === 'cards' && tableHeaders === undefined) {
      const nextHeaders = structure.headerCells.map((cell) => extractCleanCellText(cell));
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

    const firstCell = structure.headerCells[0];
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
  }, [isLiveTail, mode, tableHeaders]);

  const scheduleCoalescedMeasure = useCallback(() => {
    if (measureRafRef.current !== null || measureTimerRef.current !== null) return;
    if (isLiveTail) {
      const elapsed = performance.now() - lastMeasureAtRef.current;
      const wait = STREAMING_MEASURE_THROTTLE_MS - elapsed;
      if (wait > 0) {
        measureTimerRef.current = setTimeout(() => {
          measureTimerRef.current = null;
          measureRafRef.current = requestAnimationFrame(() => {
            measureRafRef.current = null;
            measureGeometry();
          });
        }, wait);
        return;
      }
    }
    measureRafRef.current = requestAnimationFrame(() => {
      measureRafRef.current = null;
      measureGeometry();
    });
  }, [isLiveTail, measureGeometry]);

  // Mount-level & mode-change layout measurement + stable ResizeObserver that
  // ignores height-only table growth once `showExpand` is already settled.
  useLayoutEffect(() => {
    measureGeometry();
    const wrap = wrapRef.current;
    const scrollElement = scrollRef.current;
    const tableElement = tableRef.current;
    if (wrap === null || scrollElement === null || typeof ResizeObserver === 'undefined') return;
    const lastWidths = new WeakMap<Element, number>();
    const observer = new ResizeObserver((entries) => {
      let widthChanged = false;
      for (const entry of entries) {
        const nextWidth = Math.round(entry.contentRect.width);
        const prevWidth = lastWidths.get(entry.target);
        if (prevWidth !== nextWidth) {
          lastWidths.set(entry.target, nextWidth);
          widthChanged = true;
        }
      }
      if (!widthChanged && metricsRef.current.showExpand) return;
      scheduleCoalescedMeasure();
    });
    if (wrap.parentElement !== null) observer.observe(wrap.parentElement);
    const paneHost = wrap.closest<HTMLElement>('[data-transcript-virtual-content]');
    if (paneHost !== null && paneHost !== wrap.parentElement) observer.observe(paneHost);
    observer.observe(scrollElement);
    if (tableElement !== null) observer.observe(tableElement);
    return () => {
      observer.disconnect();
      if (measureRafRef.current !== null) {
        cancelAnimationFrame(measureRafRef.current);
        measureRafRef.current = null;
      }
      if (measureTimerRef.current !== null) {
        clearTimeout(measureTimerRef.current);
        measureTimerRef.current = null;
      }
    };
  }, [measureGeometry, scheduleCoalescedMeasure]);

  // Settle geometry once when a live streaming tail finishes.
  useEffect(() => {
    const wasLive = prevLiveTailRef.current;
    prevLiveTailRef.current = isLiveTail;
    if (wasLive && !isLiveTail) {
      scheduleCoalescedMeasure();
    }
  }, [isLiveTail, scheduleCoalescedMeasure]);

  const handleCopy = (format: TableCopyFormat) => {
    const tableEl = tableRef.current;
    if (tableEl === null) return;
    void copyTableToClipboard(tableEl, format, resolveFullTableData())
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
      downloadTableCsv(tableEl, 'table.csv', resolveFullTableData());
    } catch {
      pushToast({ tone: 'error', text: t('md.table.exportFailed') });
    }
  };

  const handleExpand = () => {
    const tableEl = tableRef.current;
    const structure = tableEl !== null ? readTableStructure(tableEl) : null;
    const headers =
      tableHeaders !== undefined
        ? [...tableHeaders]
        : structure !== null
          ? structure.headerCells.map((cell) => extractCleanCellText(cell))
          : [];
    const payload: MarkdownFullscreenPayload = {
      kind: 'table',
      children,
      rows: authoritativeRowCount ?? structure?.rowCount ?? 0,
      cols: authoritativeColCount ?? structure?.colCount ?? 0,
      headers,
      initialMode: mode,
      ...(isVirtualized ? { getFullTableData: () => resolveFullTableData() ?? (tableEl !== null ? { headers, rows: [], alignments: [] } : { headers: [], rows: [], alignments: [] }) } : {}),
      ...(renderFullscreenContent !== undefined
        ? { renderTableContent: renderFullscreenContent }
        : fallbackParsed !== null
          ? {
              renderTableContent: (modalScroll: HTMLDivElement | null, modalMode: TableViewMode) => (
                <VirtualizedChildrenTableContent
                  parsed={fallbackParsed}
                  scrollContainer={modalScroll}
                  mode={modalMode}
                />
              ),
            }
          : {}),
    };
    if (hasMarkdownFullscreenHost()) {
      openMarkdownFullscreen(payload);
    } else {
      setFallbackModal(payload);
    }
  };

  const canToggleCards = mode === 'cards' || metrics.canToggleCards;
  const showExpand = metrics.showExpand || breakout || isVirtualized;
  const isCompactTable = metrics.isCompactTable && mode !== 'cards' && !isVirtualized;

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

  const renderedTableBody =
    renderTableContent !== undefined
      ? renderTableContent(scrollContainerEl, mode)
      : fallbackParsed !== null
        ? (
            <VirtualizedChildrenTableContent
              parsed={fallbackParsed}
              scrollContainer={scrollContainerEl}
              mode={mode}
            />
          )
        : children;

  return (
    <div
      ref={wrapRef}
      data-streamdown="table-wrapper"
      data-virtualized={isVirtualized ? 'true' : undefined}
      data-table-total-rows={authoritativeRowCount !== undefined ? String(authoritativeRowCount) : undefined}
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
        ref={setScrollNode}
        data-base-ui-swipe-ignore="x"
        tabIndex={overflow.hasOverflow || isVirtualized ? 0 : undefined}
        onScroll={measureScroll}
        className="kiki-md-table-scroll"
      >
        <TableViewContext.Provider value={viewContextValue}>
          <table
            {...props}
            ref={tableRef}
            aria-rowcount={authoritativeRowCount !== undefined ? authoritativeRowCount + 1 : props['aria-rowcount']}
            data-streamdown="table"
            className={['kiki-md-table-el', className].filter(Boolean).join(' ')}
          >
            {renderedTableBody}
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
        {isVirtualized && authoritativeRowCount !== undefined && authoritativeColCount !== undefined ? (
          <span className="mr-auto font-sans text-[11px] text-ink-faint tabular-nums">
            {authoritativeRowCount.toLocaleString()} × {authoritativeColCount}
          </span>
        ) : null}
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
