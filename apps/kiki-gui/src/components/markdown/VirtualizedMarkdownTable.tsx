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
const USER_SCROLL_INTENT_MS = 650;
const MODE_ANCHOR_SETTLE_FRAMES = 4;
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

function countRegexMatches(text: string, pattern: RegExp): number {
  const re = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
  let count = 0;
  for (const match of text.matchAll(re)) {
    if (match[0].length === 0) break;
    count += 1;
  }
  return count;
}

function countTableMatches(
  table: StreamingTableState,
  pattern: RegExp,
  parseInlineHtml: (markdown: string) => string,
): number {
  const headerText = table.headers
    .map((header) => extractCleanMarkdownCellText(header, parseInlineHtml))
    .join(' ');
  let total = countRegexMatches(headerText, pattern);
  for (let i = 0; i < table.rows.length; i += 1) {
    total += countRegexMatches(getRowPlainText(table.rows[i]!, parseInlineHtml), pattern);
  }
  return total;
}

function countMatchesBeforeElement(root: HTMLElement | null, stopAt: Element, pattern: RegExp): number {
  if (root === null) return 0;
  let total = 0;
  let reached = false;
  const visit = (node: Node): void => {
    if (reached) return;
    if (node === stopAt) {
      reached = true;
      return;
    }
    if (node.nodeType === 3) {
      const text = node.textContent ?? '';
      if (text !== '') total += countRegexMatches(text, pattern);
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    if (el.matches('[data-activity-toggle], [data-source-ignore="true"]')) return;
    if (el.hasAttribute('data-virtual-table-scroll')) {
      const detail = { pattern, count: -1 };
      el.dispatchEvent(new CustomEvent('kiki:count-table-matches', { detail }));
      if (detail.count >= 0) {
        total += detail.count;
        return;
      }
    }
    for (let child = el.firstChild; child !== null && !reached; child = child.nextSibling) {
      visit(child);
    }
  };
  visit(root);
  return total;
}

function readTopVisibleRowIndex(
  scrollContainer: HTMLDivElement,
  stickyHeaderHeight: number,
): number | null {
  const containerRect = scrollContainer.getBoundingClientRect();
  const viewportTop = containerRect.top + stickyHeaderHeight;
  const rows = scrollContainer.querySelectorAll<HTMLTableRowElement>('tbody tr[data-index]');
  let partialFallback: number | null = null;
  for (const row of rows) {
    const rect = row.getBoundingClientRect();
    if (rect.bottom <= viewportTop + 1) continue;
    const index = Number(row.dataset['index']);
    if (!Number.isInteger(index) || index < 0) continue;
    if (rect.top >= viewportTop - 2) return index;
    if (partialFallback === null) partialFallback = index;
  }
  return partialFallback;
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
  measureElement,
}: {
  readonly row: StreamingTableRow;
  readonly alignments: readonly StreamingTableAlignment[];
  readonly ctx: TableCellPluginChain;
  readonly measureElement: (el: HTMLTableRowElement | null) => void;
}) {
  return (
    <tr ref={measureElement} data-index={row.index} aria-rowindex={row.index + 2}>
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

interface CountTableMatchesDetail {
  readonly pattern: RegExp;
  count: number;
}

function VirtualizedTableBody({
  table,
  scrollContainer,
  mode,
  isLiveTail,
  ctx,
  followingTailRef,
  lastScrollTopRef,
  userScrollIntentUntilRef,
  pointerDownOnScrollRef,
  cancelFollowScrollRef,
}: {
  readonly table: StreamingTableState;
  readonly scrollContainer: HTMLDivElement | null;
  readonly mode: TableViewMode;
  readonly isLiveTail: boolean;
  readonly ctx: TableCellPluginChain;
  readonly followingTailRef?: { current: boolean };
  readonly lastScrollTopRef?: { current: number };
  readonly userScrollIntentUntilRef?: { current: number };
  readonly pointerDownOnScrollRef?: { current: boolean };
  readonly cancelFollowScrollRef?: { current: (() => void) | null };
}) {
  const theadRowRef = useRef<HTMLTableRowElement>(null);
  const colCount = table.headers.length;
  const rowCount = table.rows.length;
  const colMinWidthsRef = useRef<number[]>([]);
  const [colMinWidths, setColMinWidths] = useState<readonly number[]>([]);
  const modeAlignRafRef = useRef<number | null>(null);
  const scrollTailRafRef = useRef<number | null>(null);
  const prevRowCountRef = useRef(rowCount);
  const prevTotalSizeRef = useRef(0);
  const wasLiveTailRef = useRef(isLiveTail);
  const isLiveTailRef = useRef(isLiveTail);
  isLiveTailRef.current = isLiveTail;
  const settlingTailRef = useRef(false);
  const prevModeRef = useRef<TableViewMode>(mode);
  const modeRef = useRef<TableViewMode>(mode);
  modeRef.current = mode;
  const topVisibleRowIndexRef = useRef(0);
  const aligningModeRef = useRef(false);
  const tableRef = useRef(table);
  tableRef.current = table;
  const suppressTailSizeAdjust = useCallback(() => false, []);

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
    onChange: (instance) => {
      if (
        settlingTailRef.current &&
        scrollTailRafRef.current === null &&
        !isLiveTailRef.current &&
        !instance.isScrolling &&
        instance.isAtEnd(1)
      ) {
        settlingTailRef.current = false;
        instance.shouldAdjustScrollPositionOnItemSizeChange = undefined;
      }
    },
  });

  virtualizer.shouldAdjustScrollPositionOnItemSizeChange =
    followingTailRef?.current === true && (isLiveTail || settlingTailRef.current)
      ? suppressTailSizeAdjust
      : undefined;

  // Track the top-most visible row index continuously before any mode switch, and
  // record explicit user scroll gestures (wheel/touch/pointer/keyboard) so TanStack's
  // programmatic `measureElement` scrollTop corrections never pause live tail-following.
  useEffect(() => {
    if (scrollContainer === null) return;
    const cancelTailFollowCommand = () => {
      if (scrollTailRafRef.current !== null) {
        cancelAnimationFrame(scrollTailRafRef.current);
        scrollTailRafRef.current = null;
      }
      settlingTailRef.current = false;
      virtualizer.shouldAdjustScrollPositionOnItemSizeChange = undefined;
      virtualizer.cancelScroll();
    };
    if (cancelFollowScrollRef !== undefined) {
      cancelFollowScrollRef.current = cancelTailFollowCommand;
    }
    const captureTopRow = () => {
      if (aligningModeRef.current) return;
      const stickyHeight =
        modeRef.current === 'table' ? (theadRowRef.current?.getBoundingClientRect().height ?? 0) : 0;
      const visibleIndex = readTopVisibleRowIndex(scrollContainer, stickyHeight);
      if (visibleIndex !== null) {
        topVisibleRowIndexRef.current = visibleIndex;
      }
    };
    const markUserIntent = (durationMs = USER_SCROLL_INTENT_MS) => {
      if (aligningModeRef.current) {
        aligningModeRef.current = false;
        if (modeAlignRafRef.current !== null) {
          cancelAnimationFrame(modeAlignRafRef.current);
          modeAlignRafRef.current = null;
        }
      }
      if (userScrollIntentUntilRef !== undefined) {
        userScrollIntentUntilRef.current = Math.max(
          userScrollIntentUntilRef.current,
          performance.now() + durationMs,
        );
      }
    };
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY !== 0 && aligningModeRef.current) {
        aligningModeRef.current = false;
        if (modeAlignRafRef.current !== null) {
          cancelAnimationFrame(modeAlignRafRef.current);
          modeAlignRafRef.current = null;
        }
      }
      if (event.deltaY < 0) {
        cancelTailFollowCommand();
        markUserIntent();
      } else if (event.deltaY > 0 && userScrollIntentUntilRef !== undefined) {
        userScrollIntentUntilRef.current = 0;
      }
    };
    const onTouch = () => {
      cancelTailFollowCommand();
      markUserIntent(800);
    };
    const onPointerDown = () => {
      if (pointerDownOnScrollRef !== undefined) pointerDownOnScrollRef.current = true;
      markUserIntent(1200);
    };
    const onPointerRelease = () => {
      if (pointerDownOnScrollRef !== undefined) pointerDownOnScrollRef.current = false;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === 'ArrowUp' ||
        event.key === 'PageUp' ||
        event.key === 'Home' ||
        (event.key === ' ' && event.shiftKey)
      ) {
        cancelTailFollowCommand();
        markUserIntent();
      }
    };

    captureTopRow();
    scrollContainer.addEventListener('scroll', captureTopRow, { passive: true });
    scrollContainer.addEventListener('wheel', onWheel, { passive: true });
    scrollContainer.addEventListener('touchstart', onTouch, { passive: true });
    scrollContainer.addEventListener('touchmove', onTouch, { passive: true });
    scrollContainer.addEventListener('pointerdown', onPointerDown, { passive: true });
    scrollContainer.addEventListener('keydown', onKeyDown, { passive: true });
    window.addEventListener('pointerup', onPointerRelease, { passive: true });
    window.addEventListener('pointercancel', onPointerRelease, { passive: true });
    return () => {
      if (cancelFollowScrollRef !== undefined) {
        cancelFollowScrollRef.current = null;
      }
      scrollContainer.removeEventListener('scroll', captureTopRow);
      scrollContainer.removeEventListener('wheel', onWheel);
      scrollContainer.removeEventListener('touchstart', onTouch);
      scrollContainer.removeEventListener('touchmove', onTouch);
      scrollContainer.removeEventListener('pointerdown', onPointerDown);
      scrollContainer.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('pointerup', onPointerRelease);
      window.removeEventListener('pointercancel', onPointerRelease);
      if (pointerDownOnScrollRef !== undefined) pointerDownOnScrollRef.current = false;
    };
  }, [scrollContainer, virtualizer, userScrollIntentUntilRef, pointerDownOnScrollRef, cancelFollowScrollRef]);

  // Invalidate cached row measurements and preserve the pre-switch reading row when toggling Table <-> Cards.
  useLayoutEffect(() => {
    if (prevModeRef.current === mode) return;
    prevModeRef.current = mode;
    if (modeAlignRafRef.current !== null) {
      cancelAnimationFrame(modeAlignRafRef.current);
      modeAlignRafRef.current = null;
    }
    const currentRowCount = tableRef.current.rows.length;
    const anchorIndex = Math.min(Math.max(0, topVisibleRowIndexRef.current), Math.max(0, currentRowCount - 1));
    virtualizer.measure();
    if (scrollContainer === null || anchorIndex <= 0) {
      aligningModeRef.current = false;
      topVisibleRowIndexRef.current = 0;
      return;
    }

    aligningModeRef.current = true;
    virtualizer.scrollToIndex(anchorIndex, { align: 'start' });
    if (lastScrollTopRef !== undefined) {
      lastScrollTopRef.current = scrollContainer.scrollTop;
    }

    let framesLeft = MODE_ANCHOR_SETTLE_FRAMES;
    const settleAnchor = () => {
      modeAlignRafRef.current = null;
      const targetRow = scrollContainer.querySelector<HTMLTableRowElement>(`tbody tr[data-index="${anchorIndex}"]`);
      if (targetRow === null) {
        virtualizer.scrollToIndex(anchorIndex, { align: 'start' });
      } else {
        const stickyHeight = mode === 'table' ? (theadRowRef.current?.getBoundingClientRect().height ?? 0) : 0;
        const targetTop = scrollContainer.getBoundingClientRect().top + stickyHeight;
        const delta = Math.round(targetRow.getBoundingClientRect().top - targetTop);
        if (Math.abs(delta) > 1) {
          scrollContainer.scrollTop += delta;
        }
      }
      if (lastScrollTopRef !== undefined) {
        lastScrollTopRef.current = scrollContainer.scrollTop;
      }
      framesLeft -= 1;
      if (framesLeft > 0) {
        modeAlignRafRef.current = requestAnimationFrame(settleAnchor);
      } else {
        aligningModeRef.current = false;
        topVisibleRowIndexRef.current = anchorIndex;
      }
    };
    modeAlignRafRef.current = requestAnimationFrame(settleAnchor);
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

  const virtualItems = virtualizer.getVirtualItems();
  const totalSize = virtualizer.getTotalSize();

  // Auto-follow the latest rows via TanStack's managed `scrollToEnd()` command while
  // streaming (and through final row measurement settling) unless the user scrolled up.
  useLayoutEffect(() => {
    if (scrollContainer === null) return;
    const rowCountChanged = rowCount !== prevRowCountRef.current;
    const totalSizeChanged = totalSize !== prevTotalSizeRef.current;
    const liveTailSettled = wasLiveTailRef.current && !isLiveTail;
    const activeOrSettlingTail = isLiveTail || wasLiveTailRef.current || settlingTailRef.current;
    prevRowCountRef.current = rowCount;
    prevTotalSizeRef.current = totalSize;
    wasLiveTailRef.current = isLiveTail;

    if (!activeOrSettlingTail || followingTailRef?.current !== true || rowCount === 0) {
      if (!isLiveTail && settlingTailRef.current) {
        if (scrollTailRafRef.current !== null) {
          cancelAnimationFrame(scrollTailRafRef.current);
          scrollTailRafRef.current = null;
        }
        settlingTailRef.current = false;
        virtualizer.shouldAdjustScrollPositionOnItemSizeChange = undefined;
      }
      return;
    }
    if (!rowCountChanged && !totalSizeChanged && !liveTailSettled) return;

    if (liveTailSettled) {
      settlingTailRef.current = true;
    }
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = suppressTailSizeAdjust;
    if (scrollTailRafRef.current !== null) return;
    scrollTailRafRef.current = requestAnimationFrame(() => {
      scrollTailRafRef.current = null;
      if (!followingTailRef.current) return;
      if (!isLiveTailRef.current && !settlingTailRef.current) return;
      virtualizer.shouldAdjustScrollPositionOnItemSizeChange = suppressTailSizeAdjust;
      virtualizer.scrollToEnd();
      if (lastScrollTopRef !== undefined) {
        lastScrollTopRef.current = scrollContainer.scrollTop;
      }
    });
  }, [
    rowCount,
    totalSize,
    isLiveTail,
    scrollContainer,
    virtualizer,
    followingTailRef,
    lastScrollTopRef,
    suppressTailSizeAdjust,
  ]);

  useEffect(() => () => {
    if (modeAlignRafRef.current !== null) cancelAnimationFrame(modeAlignRafRef.current);
    if (scrollTailRafRef.current !== null) cancelAnimationFrame(scrollTailRafRef.current);
  }, []);

  // Wire Ctrl+F find-in-transcript reveal and full-table match counting across multiple tables.
  useEffect(() => {
    if (scrollContainer === null) return;
    const countMatches = (event: Event) => {
      const detail = (event as CustomEvent<CountTableMatchesDetail>).detail;
      detail.count = countTableMatches(tableRef.current, detail.pattern, ctx.runtime.parseInlineHtml);
    };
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
    scrollContainer.addEventListener('kiki:count-table-matches', countMatches);
    scrollContainer.addEventListener('kiki:reveal-table-match', reveal);
    return () => {
      scrollContainer.removeEventListener('kiki:count-table-matches', countMatches);
      scrollContainer.removeEventListener('kiki:reveal-table-match', reveal);
    };
  }, [scrollContainer, virtualizer, ctx.runtime]);

  const rawTopPad = virtualItems.length > 0 ? virtualItems[0]!.start : 0;
  const rawBottomPad = virtualItems.length > 0 ? Math.max(0, totalSize - virtualItems.at(-1)!.end) : 0;
  const topPad = mode === 'cards' && rawTopPad > 0 ? Math.max(0, rawTopPad - CARDS_ROW_GAP_PX) : rawTopPad;
  const bottomPad = mode === 'cards' && rawBottomPad > 0 ? Math.max(0, rawBottomPad - CARDS_ROW_GAP_PX) : rawBottomPad;

  // Deterministic, mount-history-independent canonical character-count compensation for
  // unmounted rows so Selection/Annotation source anchors never drift based on scroll history.
  const firstVisibleIndex = virtualItems.length > 0 ? virtualItems[0]!.index : 0;
  const lastVisibleIndex = virtualItems.length > 0 ? virtualItems.at(-1)!.index : -1;
  let omittedTopChars = 0;
  for (let i = 0; i < firstVisibleIndex; i += 1) {
    omittedTopChars += getRowEstimatedCanonicalLength(table.rows[i]!, ctx.runtime.parseInlineHtml);
  }
  let omittedBottomChars = 0;
  for (let i = lastVisibleIndex + 1; i < rowCount; i += 1) {
    omittedBottomChars += getRowEstimatedCanonicalLength(table.rows[i]!, ctx.runtime.parseInlineHtml);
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
              measureElement={virtualizer.measureElement}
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
  readonly sourceId?: string;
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
  sourceId,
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
  const userScrollIntentUntilRef = useRef(0);
  const pointerDownOnScrollRef = useRef(false);
  const cancelFollowScrollRef = useRef<(() => void) | null>(null);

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
    const hasUserScrollIntent =
      pointerDownOnScrollRef.current || performance.now() <= userScrollIntentUntilRef.current;
    if (hasUserScrollIntent && scrolledUp && distanceFromBottom > TAIL_FOLLOW_RELEASE_PX) {
      followingTailRef.current = false;
      cancelFollowScrollRef.current?.();
    } else if (distanceFromBottom <= TAIL_FOLLOW_REENGAGE_PX) {
      followingTailRef.current = true;
      userScrollIntentUntilRef.current = 0;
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
        userScrollIntentUntilRef={userScrollIntentUntilRef}
        pointerDownOnScrollRef={pointerDownOnScrollRef}
        cancelFollowScrollRef={cancelFollowScrollRef}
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
      sourceId={sourceId}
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
