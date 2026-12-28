import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react';
import type { Token, Tokens } from 'marked';
import type { Components } from 'streamdown';
import { useVirtualizer } from '@tanstack/react-virtual';

import { hasMathSyntax, normalizeMarkdownMath } from './mathNormalize';
import type { LoadedStreamdownRuntime } from './streamdown-runtime';
import type { StreamingTableAlignment, StreamingTableRow, StreamingTableState } from './streamingDocument';
import {
  KikiMarkdownTable,
  KikiTableDataCell,
  KikiTableHeaderCell,
} from './KikiMarkdownTable';
import {
  extractCleanMarkdownCellText,
  extractCleanTableDataFromMarkdownTable,
} from './tableExport';
import type { TableViewMode } from './tableViewContext';

/** Body-row threshold above which a top-level GFM table uses virtualized row rendering. */
export const VIRTUALIZED_TABLE_ROW_THRESHOLD = 40;

const ESTIMATED_TABLE_ROW_HEIGHT_PX = 36;
const ESTIMATED_CARD_ROW_HEIGHT_PX = 132;
const VIRTUAL_OVERSCAN = 8;
const MAX_INLINE_TOKEN_CACHE = 512;
const TAIL_FOLLOW_RELEASE_PX = 48;
const TAIL_FOLLOW_REENGAGE_PX = 24;

const PLAIN_CELL_RE = /[*_~`[\]\\<&$\n]|(?:https?|wss?|ftp):\/\/|www\.|[\w.+-]+@[\w-]+\.\w/i;
const COMPLEX_HTML_TAG_RE = /<(?!br\s*\/?>)[a-zA-Z/!]/;
const SAFE_LINK_HREF_RE = /^(?:https?:\/\/|mailto:|tel:|\/|#|(?:\.\.?\/))/i;

const inlineTokenCache = new Map<string, readonly Token[]>();

function lexInlineCached(
  markdown: string,
  lexInline: (input: string) => Token[],
): readonly Token[] {
  const cached = inlineTokenCache.get(markdown);
  if (cached !== undefined) return cached;
  const tokens = lexInline(markdown);
  if (inlineTokenCache.size >= MAX_INLINE_TOKEN_CACHE) {
    const oldest = inlineTokenCache.keys().next().value;
    if (oldest !== undefined) inlineTokenCache.delete(oldest);
  }
  inlineTokenCache.set(markdown, tokens);
  return tokens;
}

function decodeHtmlEntities(value: string): string {
  if (!value.includes('&')) return value;
  return value
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&#x27;', "'")
    .replaceAll('&nbsp;', ' ');
}

function isComplexCellMarkdown(
  cell: string,
  refDefinitions: string,
  enableUserTokens: boolean,
): boolean {
  if (refDefinitions !== '' && cell.includes('[')) return true;
  if (enableUserTokens && (cell.includes('@') || cell.includes('kiki://') || cell.includes('/s/'))) return true;
  if (cell.includes('![')) return true;
  if (COMPLEX_HTML_TAG_RE.test(cell)) return true;
  if (hasMathSyntax(cell)) return true;
  return false;
}

function renderInlineTokens(
  tokens: readonly Token[],
  Anchor: ComponentType<{ href?: string; title?: string; children?: ReactNode }> | undefined,
  keyPrefix: string,
): ReactNode {
  return tokens.map((token, index) => {
    const key = `${keyPrefix}-${index}`;
    switch (token.type) {
      case 'text': {
        const textTok = token as Tokens.Text;
        if (Array.isArray(textTok.tokens) && textTok.tokens.length > 0) {
          return <Fragment key={key}>{renderInlineTokens(textTok.tokens, Anchor, key)}</Fragment>;
        }
        return decodeHtmlEntities(textTok.text);
      }
      case 'strong': {
        const strong = token as Tokens.Strong;
        return (
          <strong key={key}>
            {Array.isArray(strong.tokens) ? renderInlineTokens(strong.tokens, Anchor, key) : decodeHtmlEntities(strong.text)}
          </strong>
        );
      }
      case 'em': {
        const em = token as Tokens.Em;
        return (
          <em key={key}>
            {Array.isArray(em.tokens) ? renderInlineTokens(em.tokens, Anchor, key) : decodeHtmlEntities(em.text)}
          </em>
        );
      }
      case 'del': {
        const del = token as Tokens.Del;
        return (
          <del key={key}>
            {Array.isArray(del.tokens) ? renderInlineTokens(del.tokens, Anchor, key) : decodeHtmlEntities(del.text)}
          </del>
        );
      }
      case 'codespan':
        return <code key={key}>{decodeHtmlEntities((token as Tokens.Codespan).text)}</code>;
      case 'br':
        return <br key={key} />;
      case 'escape':
        return (token as Tokens.Escape).text;
      case 'html': {
        const raw = token.raw.trim();
        if (/^<br\s*\/?>$/i.test(raw)) return <br key={key} />;
        return token.raw;
      }
      case 'link': {
        const link = token as Tokens.Link;
        const inner = Array.isArray(link.tokens)
          ? renderInlineTokens(link.tokens, Anchor, key)
          : decodeHtmlEntities(link.text);
        if (!SAFE_LINK_HREF_RE.test(link.href)) {
          return <Fragment key={key}>{inner}</Fragment>;
        }
        if (Anchor !== undefined) {
          return (
            <Anchor key={key} href={link.href} title={link.title ?? undefined}>
              {inner}
            </Anchor>
          );
        }
        return (
          <a key={key} href={link.href} title={link.title ?? undefined} rel="noreferrer" target="_blank">
            {inner}
          </a>
        );
      }
      default: {
        const withChildren = token as { readonly tokens?: readonly Token[]; readonly text?: string };
        if (Array.isArray(withChildren.tokens) && withChildren.tokens.length > 0) {
          return <Fragment key={key}>{renderInlineTokens(withChildren.tokens, Anchor, key)}</Fragment>;
        }
        return decodeHtmlEntities(withChildren.text ?? token.raw);
      }
    }
  });
}

interface InlineCellContext {
  readonly runtime: LoadedStreamdownRuntime;
  readonly remarkPlugins: unknown[];
  readonly rehypePlugins: unknown[];
  readonly renderers: Components;
  readonly inlineRenderers: Components;
  readonly refDefinitions: string;
  readonly enableUserTokens: boolean;
}

const InlineCellContent = memo(function InlineCellContent({
  cell,
  isMutable,
  ctx,
}: {
  readonly cell: string;
  readonly isMutable: boolean;
  readonly ctx: InlineCellContext;
}) {
  if (cell === '') return null;
  if (!PLAIN_CELL_RE.test(cell)) return cell;

  if (!isComplexCellMarkdown(cell, ctx.refDefinitions, ctx.enableUserTokens)) {
    const tokens = lexInlineCached(cell, ctx.runtime.lexInlineTokens);
    const Anchor = ctx.renderers.a as
      | ComponentType<{ href?: string; title?: string; children?: ReactNode }>
      | undefined;
    return <>{renderInlineTokens(tokens, Anchor, 't')}</>;
  }

  const normalized = normalizeMarkdownMath(cell);
  const content = ctx.refDefinitions === '' ? normalized : `${normalized}\n\n${ctx.refDefinitions}`;
  return (
    <ctx.runtime.Block
      content={content}
      index={0}
      isIncomplete={isMutable}
      shouldParseIncompleteMarkdown={isMutable}
      shouldNormalizeHtmlIndentation={false}
      remarkPlugins={ctx.remarkPlugins as never}
      rehypePlugins={ctx.rehypePlugins as never}
      components={ctx.inlineRenderers}
    />
  );
});

const VirtualizedTableRow = memo(function VirtualizedTableRow({
  row,
  alignments,
  ctx,
}: {
  readonly row: StreamingTableRow;
  readonly alignments: readonly StreamingTableAlignment[];
  readonly ctx: InlineCellContext;
}) {
  return (
    <tr data-index={row.index} aria-rowindex={row.index + 2}>
      {row.cells.map((cell, colIndex) => (
        <KikiTableDataCell
          key={colIndex}
          colIndex={colIndex}
          align={alignments[colIndex]}
        >
          <InlineCellContent cell={cell} isMutable={!row.frozen} ctx={ctx} />
        </KikiTableDataCell>
      ))}
    </tr>
  );
});

const DEFAULT_VIRTUAL_RECT = { width: 720, height: 520 } as const;

function observeVirtualTableRect(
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
    const width = rect.width > 0 ? rect.width : DEFAULT_VIRTUAL_RECT.width;
    const height = rect.height > 0 ? rect.height : DEFAULT_VIRTUAL_RECT.height;
    cb({ width, height });
  };
  emit();
  if (typeof ResizeObserver === 'undefined') return;
  const observer = new ResizeObserver(emit);
  observer.observe(el);
  return () => { observer.disconnect(); };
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
  readonly ctx: InlineCellContext;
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

  if (colMinWidthsRef.current.length !== colCount) {
    colMinWidthsRef.current = Array.from({ length: colCount }, () => 0);
  }

  const virtualizer = useVirtualizer<HTMLDivElement, HTMLTableRowElement>({
    count: rowCount,
    getScrollElement: () => scrollContainer,
    observeElementRect: observeVirtualTableRect,
    estimateSize: () => (mode === 'cards' ? ESTIMATED_CARD_ROW_HEIGHT_PX : ESTIMATED_TABLE_ROW_HEIGHT_PX),
    overscan: VIRTUAL_OVERSCAN,
    initialRect: DEFAULT_VIRTUAL_RECT,
  });

  // Latch monotonically non-shrinking column min-widths after initial layout so
  // scrolling through virtualized rows never causes column-width jitter.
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

  const virtualItems = virtualizer.getVirtualItems();
  const totalSize = virtualizer.getTotalSize();
  const topPad = virtualItems.length > 0 ? virtualItems[0]!.start : 0;
  const bottomPad = virtualItems.length > 0 ? Math.max(0, totalSize - virtualItems.at(-1)!.end) : 0;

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
        {topPad > 0 ? (
          <tr data-table-spacer="top" data-source-ignore="true" aria-hidden="true">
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
            />
          );
        })}
        {bottomPad > 0 ? (
          <tr data-table-spacer="bottom" data-source-ignore="true" aria-hidden="true">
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
  readonly enableUserTokens: boolean;
  readonly runtime: LoadedStreamdownRuntime;
  readonly remarkPlugins: unknown[];
  readonly rehypePlugins: unknown[];
  readonly renderers: Components;
}

export const VirtualizedMarkdownTable = memo(function VirtualizedMarkdownTable({
  table,
  isLiveTail,
  refDefinitions,
  enableUserTokens,
  runtime,
  remarkPlugins,
  rehypePlugins,
  renderers,
}: VirtualizedMarkdownTableProps) {
  const followingTailRef = useRef(isLiveTail);
  const lastScrollTopRef = useRef(0);
  const tableRef = useRef(table);
  tableRef.current = table;

  const inlineRenderers = useMemo<Components>(() => ({
    ...renderers,
    p: ({ children }: { children?: ReactNode }) => <>{children}</>,
  }), [renderers]);

  const cellCtx = useMemo<InlineCellContext>(() => ({
    runtime,
    remarkPlugins,
    rehypePlugins,
    renderers,
    inlineRenderers,
    refDefinitions,
    enableUserTokens,
  }), [runtime, remarkPlugins, rehypePlugins, renderers, inlineRenderers, refDefinitions, enableUserTokens]);

  const plainHeaders = useMemo(
    () => table.headers.map((header) => extractCleanMarkdownCellText(header, runtime.lexInlineTokens)),
    [table.headers, runtime],
  );

  const getFullTableData = useCallback(
    () => extractCleanTableDataFromMarkdownTable(tableRef.current, runtime.lexInlineTokens),
    [runtime],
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
        table={tableRef.current}
        scrollContainer={scrollContainer}
        mode={mode}
        isLiveTail={false}
        ctx={cellCtx}
      />
    ),
    [cellCtx],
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
