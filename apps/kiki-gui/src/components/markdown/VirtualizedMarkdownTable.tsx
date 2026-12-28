import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { observeElementRect, useVirtualizer } from '@tanstack/react-virtual';
import type { Components } from 'streamdown';
import { canonicalSelectionText } from '@kiki/session-core/composer';

import { KikiMarkdownTable, KikiTableDataCell, KikiTableHeaderCell } from './KikiMarkdownTable';
import { hasMathSyntax, normalizeMarkdownMath } from './mathNormalize';
import type { LoadedStreamdownRuntime } from './streamdown-runtime';
import type { StreamingTableAlignment, StreamingTableRow, StreamingTableState } from './streamingDocument';
import {
  extractCleanMarkdownCellText,
  extractCleanTableDataFromMarkdownTable,
} from './tableExport';
import type { TableViewMode } from './tableViewContext';

/** Tables at or above this body-row count switch to bounded virtualized rendering. */
export const VIRTUALIZED_TABLE_ROW_THRESHOLD = 40;

const ESTIMATED_TABLE_ROW_HEIGHT_PX = 36;
const ESTIMATED_CARD_ROW_HEIGHT_PX = 140;
const CARDS_ROW_GAP_PX = 8;
const VIRTUAL_OVERSCAN = 8;
const TAIL_FOLLOW_RELEASE_PX = 48;
const TAIL_FOLLOW_REENGAGE_PX = 24;
const DEFAULT_VIRTUAL_RECT = { width: 720, height: 520 } as const;

/**
 * Pure-text fast-path guard: ONLY skip `runtime.Block` when a cell has zero
 * Markdown, HTML, entity, math, link, file-path, or user-token syntax.
 */
const CELL_RICH_SYNTAX_RE = /[*_`~\\[\]<>&#$@!./:]|https?:|www\./i;

const rowPlainTextCache = new WeakMap<StreamingTableRow, string>();
const rowCanonicalLengthCache = new WeakMap<StreamingTableRow, number>();

function getRowPlainText(
  row: StreamingTableRow,
  parseInlineHtml: (markdown: string) => string,
): string {
  const cached = rowPlainTextCache.get(row);
  if (cached !== undefined) return cached;
  const text = row.cells.map((cell) => extractCleanMarkdownCellText(cell, parseInlineHtml)).join(' ');
  if (row.frozen) rowPlainTextCache.set(row, text);
  return text;
}

function getRowEstimatedCanonicalLength(
  row: StreamingTableRow,
  parseInlineHtml: (markdown: string) => string,
): number {
  const cached = rowCanonicalLengthCache.get(row);
  if (cached !== undefined) return cached;
  const len = canonicalSelectionText(getRowPlainText(row, parseInlineHtml)).length;
  if (row.frozen) rowCanonicalLengthCache.set(row, len);
  return len;
}

function measureDomCanonicalLength(rowEl: HTMLTableRowElement): number {
  let raw = '';
  const visit = (node: Node): void => {
    for (let child = node.firstChild; child !== null; child = child.nextSibling) {
      if (child.nodeType === 3) {
        raw += child.textContent ?? '';
      } else if (child.nodeType === 1) {
        const el = child as Element;
        if (el.hasAttribute('data-source-ignore')) continue;
        visit(el);
      }
    }
  };
  visit(rowEl);
  return canonicalSelectionText(raw).length;
}

function countRegexMatches(text: string, pattern: RegExp): number {
  const re = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
  let count = 0;
  for (const match of text.matchAll(re)) {
    if (match[0].length === 0) break;
    count += 1;
  }
  return count;
}

function countMatchesBeforeElement(root: HTMLElement | null, stopAt: Element, pattern: RegExp): number {
  if (root === null) return 0;
  let total = 0;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node: Node | null;
  while ((node = walker.nextNode()) !== null) {
    const rel = stopAt.compareDocumentPosition(node);
    if ((rel & Node.DOCUMENT_POSITION_PRECEDING) === 0) break;
    const parent = node.parentElement;
    if (parent?.closest('[data-activity-toggle], [data-source-ignore="true"]') !== null) continue;
    const text = node.textContent ?? '';
    if (text !== '') total += countRegexMatches(text, pattern);
  }
  return total;
}

export interface TableCellPluginChain {
  readonly runtime: LoadedStreamdownRuntime;
  readonly remarkPlugins: unknown[];
  readonly rehypePluginsRaw: unknown[];
  readonly rehypePluginsNoRaw: unknown[];
  readonly renderers: Components;
  readonly inlineRenderers: Components;
  readonly refDefinitions: string;
}

const InlineCellContent = memo(function InlineCellContent({
  cell,
  isMutable,
  ctx,
}: {
  readonly cell: string;
  readonly isMutable: boolean;
  readonly ctx: TableCellPluginChain;
}) {
  if (cell === '') return null;
  if (!CELL_RICH_SYNTAX_RE.test(cell)) {
    return cell;
  }

  const normalized = hasMathSyntax(cell) ? normalizeMarkdownMath(cell) : cell;
  const content =
    ctx.refDefinitions !== '' && normalized.includes('[')
      ? `${normalized}\n\n${ctx.refDefinitions}`
      : normalized;
  const rehypePlugins = content.includes('<') ? ctx.rehypePluginsRaw : ctx.rehypePluginsNoRaw;

  return (
    <ctx.runtime.Block
      content={content}
      index={0}
      isIncomplete={isMutable}
      shouldParseIncompleteMarkdown={isMutable}
      shouldNormalizeHtmlIndentation={false}
      remarkPlugins={ctx.remarkPlugins as never}
      rehypePlugins={rehypePlugins as never}
      components={ctx.inlineRenderers}
    />
  );
});

const VirtualizedTableRow = memo(function VirtualizedTableRow({
  row,
  alignments,
  ctx,
  onMountRow,
}: {
  readonly row: StreamingTableRow;
  readonly alignments: readonly StreamingTableAlignment[];
  readonly ctx: TableCellPluginChain;
  readonly onMountRow: (index: number, el: HTMLTableRowElement | null) => void;
}) {
  const rowRef = useCallback(
    (el: HTMLTableRowElement | null) => {
      onMountRow(row.index, el);
    },
    [onMountRow, row.index],
  );

  return (
    <tr ref={rowRef} data-index={row.index} aria-rowindex={row.index + 2}>
      {row.cells.map((cell, colIndex) => (
        <KikiTableDataCell key={colIndex} align={alignments[colIndex]} colIndex={colIndex}>
          <InlineCellContent cell={cell} isMutable={!row.frozen} ctx={ctx} />
        </KikiTableDataCell>
      ))}
    </tr>
  );
});

interface RevealTableMatchDetail {
  readonly pattern: RegExp;
  readonly occurrence: number;
  readonly blockRoot?: HTMLElement | null;
}

function VirtualizedTableBody({
  table,
  scrollContainer,
  mode,
  isLiveTail,
  ctx,
  followingTailRef,
  lastScrollTopRef,
}: {
  readonly table: StreamingTableState;
  readonly scrollContainer: HTMLDivElement | null;
  readonly mode: TableViewMode;
  readonly isLiveTail: boolean;
  readonly ctx: TableCellPluginChain;
  readonly followingTailRef?: { current: boolean };
  readonly lastScrollTopRef?: { current: number };
}) {
  const theadRowRef = useRef<HTMLTableRowElement>(null);
  const colCount = table.headers.length;
  const rowCount = table.rows.length;
  const colMinWidthsRef = useRef<number[]>([]);
  const [colMinWidths, setColMinWidths] = useState<readonly number[]>([]);
  const scrollTailRafRef = useRef<number | null>(null);
  const prevRowCountRef = useRef(rowCount);
  const wasLiveTailRef = useRef(isLiveTail);
  const prevModeRef = useRef<TableViewMode>(mode);
  const measuredCanonicalRef = useRef<Map<number, number>>(new Map());
  const tableRef = useRef(table);
  tableRef.current = table;

  if (colMinWidthsRef.current.length !== colCount) {
    colMinWidthsRef.current = Array.from({ length: colCount }, () => 0);
  }

  const virtualizer = useVirtualizer<HTMLDivElement, HTMLTableRowElement>({
    count: rowCount,
    getScrollElement: () => scrollContainer,
    observeElementRect: (instance, cb) =>
      observeElementRect(instance, (rect) => {
        cb(
          rect.height > 0
            ? rect
            : {
                width: rect.width > 0 ? rect.width : DEFAULT_VIRTUAL_RECT.width,
                height: DEFAULT_VIRTUAL_RECT.height,
              },
        );
      }),
    estimateSize: () => (mode === 'cards' ? ESTIMATED_CARD_ROW_HEIGHT_PX : ESTIMATED_TABLE_ROW_HEIGHT_PX),
    gap: mode === 'cards' ? CARDS_ROW_GAP_PX : 0,
    overscan: VIRTUAL_OVERSCAN,
    initialRect: DEFAULT_VIRTUAL_RECT,
    measureElement: (element, entry, instance) => {
      const height = Math.round(entry?.borderBoxSize?.[0]?.blockSize ?? element.getBoundingClientRect().height);
      if (height > 0) return height;
      const index = instance.indexFromElement(element);
      return instance.options.estimateSize(Math.max(index, 0));
    },
  });

  const handleMountRow = useCallback(
    (index: number, el: HTMLTableRowElement | null) => {
      virtualizer.measureElement(el);
      if (el !== null) {
        measuredCanonicalRef.current.set(index, measureDomCanonicalLength(el));
      }
    },
    [virtualizer],
  );

  // Invalidate cached row measurements and preserve reading position when switching Table <-> Cards.
  useLayoutEffect(() => {
    if (prevModeRef.current === mode) return;
    prevModeRef.current = mode;
    const scrollTop = scrollContainer?.scrollTop ?? 0;
    const currentItems = virtualizer.getVirtualItems();
    const anchorItem = currentItems.find((item) => item.end > scrollTop) ?? currentItems[0];
    const anchorIndex = anchorItem?.index ?? 0;
    virtualizer.measure();
    if (scrollContainer !== null && anchorIndex > 0) {
      virtualizer.scrollToIndex(anchorIndex, { align: 'start' });
      if (lastScrollTopRef !== undefined) {
        lastScrollTopRef.current = scrollContainer.scrollTop;
      }
    }
  }, [mode, scrollContainer, virtualizer, lastScrollTopRef]);

  // Latch monotonically non-shrinking column min-widths after initial layout so
  // scrolling through virtualized rows avoids column-width jitter.
  useLayoutEffect(() => {
    if (mode !== 'table') return;
    const rowEl = theadRowRef.current;
    if (rowEl === null) return;
    const cells = rowEl.cells;
    if (cells.length !== colCount) return;
    let changed = false;
    const next = colMinWidthsRef.current.slice();
    for (let i = 0; i < colCount; i += 1) {
      const measured = Math.ceil(cells[i]!.getBoundingClientRect().width);
      if (measured > next[i]!) {
        next[i] = measured;
        changed = true;
      }
    }
    if (changed) {
      colMinWidthsRef.current = next;
      setColMinWidths(next);
    }
  }, [colCount, mode, scrollContainer]);

  // Auto-follow the latest rows while streaming (and on the final settling batch)
  // when the user has not explicitly scrolled upward.
  useEffect(() => {
    const grew = rowCount > prevRowCountRef.current;
    const activeOrSettlingTail = isLiveTail || wasLiveTailRef.current;
    prevRowCountRef.current = rowCount;
    wasLiveTailRef.current = isLiveTail;
    if (!grew || !activeOrSettlingTail || scrollContainer === null || followingTailRef?.current !== true) return;
    if (scrollTailRafRef.current !== null) return;
    scrollTailRafRef.current = requestAnimationFrame(() => {
      scrollTailRafRef.current = null;
      if (followingTailRef.current) {
        scrollContainer.scrollTop = scrollContainer.scrollHeight;
        if (lastScrollTopRef !== undefined) {
          lastScrollTopRef.current = scrollContainer.scrollTop;
        }
      }
    });
  }, [rowCount, isLiveTail, scrollContainer, followingTailRef, lastScrollTopRef]);

  useEffect(() => () => {
    if (scrollTailRafRef.current !== null) cancelAnimationFrame(scrollTailRafRef.current);
  }, []);

  // Wire Ctrl+F find-in-transcript reveal to scroll and mount matching unmounted rows.
  useEffect(() => {
    if (scrollContainer === null) return;
    const reveal = (event: Event) => {
      const { pattern, occurrence, blockRoot = null } = (event as CustomEvent<RevealTableMatchDetail>).detail;
      const currentTable = tableRef.current;
      const wrapper = scrollContainer.closest('[data-streamdown="table-wrapper"]') ?? scrollContainer;
      const preceding = countMatchesBeforeElement(blockRoot, wrapper, pattern);
      const headerText = currentTable.headers
        .map((header) => extractCleanMarkdownCellText(header, ctx.runtime.parseInlineHtml))
        .join(' ');
      const headerMatches = countRegexMatches(headerText, pattern);
      let remaining = occurrence - preceding - headerMatches;
      if (remaining < 0) {
        delete scrollContainer.dataset['findTargetRow'];
        delete scrollContainer.dataset['findTargetOcc'];
        return;
      }
      for (let rowIndex = 0; rowIndex < currentTable.rows.length; rowIndex += 1) {
        const row = currentTable.rows[rowIndex]!;
        const matchesInRow = countRegexMatches(getRowPlainText(row, ctx.runtime.parseInlineHtml), pattern);
        if (remaining < matchesInRow) {
          scrollContainer.dataset['findTargetRow'] = String(rowIndex);
          scrollContainer.dataset['findTargetOcc'] = String(remaining);
          virtualizer.scrollToIndex(rowIndex, { align: 'center' });
          return;
        }
        remaining -= matchesInRow;
      }
      delete scrollContainer.dataset['findTargetRow'];
      delete scrollContainer.dataset['findTargetOcc'];
    };
    scrollContainer.addEventListener('kiki:reveal-table-match', reveal);
    return () => {
      scrollContainer.removeEventListener('kiki:reveal-table-match', reveal);
    };
  }, [scrollContainer, virtualizer, ctx.runtime]);

  const virtualItems = virtualizer.getVirtualItems();
  const totalSize = virtualizer.getTotalSize();
  const rawTopPad = virtualItems.length > 0 ? virtualItems[0]!.start : 0;
  const rawBottomPad = virtualItems.length > 0 ? Math.max(0, totalSize - virtualItems.at(-1)!.end) : 0;
  const topPad = mode === 'cards' && rawTopPad > 0 ? Math.max(0, rawTopPad - CARDS_ROW_GAP_PX) : rawTopPad;
  const bottomPad = mode === 'cards' && rawBottomPad > 0 ? Math.max(0, rawBottomPad - CARDS_ROW_GAP_PX) : rawBottomPad;

  // Canonical character-count compensation for unmounted rows so Selection/Annotation
  // source anchors stay invariant as the virtual window scrolls.
  const firstVisibleIndex = virtualItems.length > 0 ? virtualItems[0]!.index : 0;
  const lastVisibleIndex = virtualItems.length > 0 ? virtualItems.at(-1)!.index : -1;
  let omittedTopChars = 0;
  for (let i = 0; i < firstVisibleIndex; i += 1) {
    const measured = measuredCanonicalRef.current.get(i);
    omittedTopChars += measured ?? getRowEstimatedCanonicalLength(table.rows[i]!, ctx.runtime.parseInlineHtml);
  }
  let omittedBottomChars = 0;
  for (let i = lastVisibleIndex + 1; i < rowCount; i += 1) {
    const measured = measuredCanonicalRef.current.get(i);
    omittedBottomChars += measured ?? getRowEstimatedCanonicalLength(table.rows[i]!, ctx.runtime.parseInlineHtml);
  }

  return (
    <>
      {mode === 'table' && colMinWidths.length === colCount ? (
        <colgroup>
          {colMinWidths.map((width, index) => (
            <col key={index} style={width > 0 ? { minWidth: `${width}px` } : undefined} />
          ))}
        </colgroup>
      ) : null}
      <thead>
        <tr ref={theadRowRef} aria-rowindex={1}>
          {table.headers.map((header, index) => (
            <KikiTableHeaderCell key={index} align={table.alignments[index]}>
              <InlineCellContent cell={header} isMutable={false} ctx={ctx} />
            </KikiTableHeaderCell>
          ))}
        </tr>
      </thead>
      <tbody>
        {topPad > 0 || omittedTopChars > 0 ? (
          <tr
            data-table-spacer="top"
            data-source-omitted-canonical-chars={omittedTopChars > 0 ? String(omittedTopChars) : undefined}
            aria-hidden="true"
          >
            <td colSpan={Math.max(1, colCount)} style={{ height: `${topPad}px` }} />
          </tr>
        ) : null}
        {virtualItems.map((item) => {
          const row = table.rows[item.index];
          if (row === undefined) return null;
          return (
            <VirtualizedTableRow
              key={row.index}
              row={row}
              alignments={table.alignments}
              ctx={ctx}
              onMountRow={handleMountRow}
            />
          );
        })}
        {bottomPad > 0 || omittedBottomChars > 0 ? (
          <tr
            data-table-spacer="bottom"
            data-source-omitted-canonical-chars={omittedBottomChars > 0 ? String(omittedBottomChars) : undefined}
            aria-hidden="true"
          >
            <td colSpan={Math.max(1, colCount)} style={{ height: `${bottomPad}px` }} />
          </tr>
        ) : null}
      </tbody>
    </>
  );
}

export interface VirtualizedMarkdownTableProps {
  readonly table: StreamingTableState;
  readonly isLiveTail: boolean;
  readonly refDefinitions: string;
  readonly runtime: LoadedStreamdownRuntime;
  readonly remarkPlugins: unknown[];
  readonly rehypePluginsRaw: unknown[];
  readonly rehypePluginsNoRaw: unknown[];
  readonly renderers: Components;
}

export const VirtualizedMarkdownTable = memo(function VirtualizedMarkdownTable({
  table,
  isLiveTail,
  refDefinitions,
  runtime,
  remarkPlugins,
  rehypePluginsRaw,
  rehypePluginsNoRaw,
  renderers,
}: VirtualizedMarkdownTableProps) {
  const followingTailRef = useRef(isLiveTail);
  const lastScrollTopRef = useRef(0);

  const inlineRenderers = useMemo<Components>(() => ({
    ...renderers,
    p: ({ children }: { children?: ReactNode }) => <>{children}</>,
  }), [renderers]);

  const cellCtx = useMemo<TableCellPluginChain>(() => ({
    runtime,
    remarkPlugins,
    rehypePluginsRaw,
    rehypePluginsNoRaw,
    renderers,
    inlineRenderers,
    refDefinitions,
  }), [runtime, remarkPlugins, rehypePluginsRaw, rehypePluginsNoRaw, renderers, inlineRenderers, refDefinitions]);

  const plainHeaders = useMemo(
    () => table.headers.map((header) => extractCleanMarkdownCellText(header, runtime.parseInlineHtml)),
    [table.headers, runtime],
  );

  // Bind directly to `table` so inline and fullscreen modal headers, counts, body,
  // and Copy/CSV exports always reflect the exact same table snapshot version.
  const getFullTableData = useCallback(
    () => extractCleanTableDataFromMarkdownTable(table, runtime.parseInlineHtml),
    [table, runtime],
  );

  const handleScrollViewport = useCallback((el: HTMLDivElement) => {
    const scrollTop = el.scrollTop;
    const scrolledUp = scrollTop < lastScrollTopRef.current - 4;
    lastScrollTopRef.current = scrollTop;
    const distanceFromBottom = el.scrollHeight - scrollTop - el.clientHeight;
    if (scrolledUp && distanceFromBottom > TAIL_FOLLOW_RELEASE_PX) {
      followingTailRef.current = false;
    } else if (distanceFromBottom <= TAIL_FOLLOW_REENGAGE_PX) {
      followingTailRef.current = true;
    }
  }, []);

  const renderTableContent = useCallback(
    (scrollContainer: HTMLDivElement | null, mode: TableViewMode) => (
      <VirtualizedTableBody
        table={table}
        scrollContainer={scrollContainer}
        mode={mode}
        isLiveTail={isLiveTail}
        ctx={cellCtx}
        followingTailRef={followingTailRef}
        lastScrollTopRef={lastScrollTopRef}
      />
    ),
    [table, isLiveTail, cellCtx],
  );

  const renderFullscreenContent = useCallback(
    (scrollContainer: HTMLDivElement | null, mode: TableViewMode) => (
      <VirtualizedTableBody
        table={table}
        scrollContainer={scrollContainer}
        mode={mode}
        isLiveTail={false}
        ctx={cellCtx}
      />
    ),
    [table, cellCtx],
  );

  return (
    <KikiMarkdownTable
      virtualized
      totalRowCount={table.rows.length}
      totalColCount={table.headers.length}
      tableHeaders={plainHeaders}
      getFullTableData={getFullTableData}
      onScrollViewport={handleScrollViewport}
      renderTableContent={renderTableContent}
      renderFullscreenContent={renderFullscreenContent}
    />
  );
});
