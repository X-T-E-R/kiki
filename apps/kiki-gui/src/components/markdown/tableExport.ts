import { LRUCache } from 'lru-cache';
import type { TableData } from 'streamdown';

import { copyTextToClipboard } from '../../lib/clipboard';
import { getStreamdownRuntime } from './streamdown-runtime';
import type { StreamingTableState } from './streamingDocument';

export type TableColumnAlign = 'left' | 'center' | 'right' | undefined;

export interface CleanTableData {
  readonly headers: string[];
  readonly rows: string[][];
  readonly alignments: TableColumnAlign[];
}

export type TableCopyFormat = 'markdown' | 'csv' | 'tsv';

const UTF8_BOM = '\uFEFF';

function normalizeAlign(value: string | null | undefined): TableColumnAlign {
  if (value === null || value === undefined) return undefined;
  const trimmed = value.trim().toLowerCase();
  if (trimmed === 'left' || trimmed === 'center' || trimmed === 'right') return trimmed;
  if (trimmed === 'start') return 'left';
  if (trimmed === 'end') return 'right';
  return undefined;
}

export function resolveCellAlign(
  styleAlign: string | undefined,
  htmlAlign: string | undefined,
): TableColumnAlign {
  return normalizeAlign(styleAlign) ?? normalizeAlign(htmlAlign);
}

function readCellAlignment(cell: HTMLTableCellElement): TableColumnAlign {
  return (
    normalizeAlign(cell.getAttribute('data-align')) ??
    normalizeAlign(cell.style.textAlign) ??
    normalizeAlign(cell.getAttribute('align'))
  );
}

function unwrapElement(el: Element): void {
  const parent = el.parentNode;
  if (parent === null) return;
  while (el.firstChild !== null) {
    parent.insertBefore(el.firstChild, el);
  }
  el.remove();
}

function cleanCellClone(cell: HTMLTableCellElement): HTMLTableCellElement {
  const clone = cell.cloneNode(true) as HTMLTableCellElement;
  for (const ignored of clone.querySelectorAll('[data-source-ignore], [data-annotation-bubble], [data-kiki-dom-bubble]')) {
    ignored.remove();
  }
  for (const katex of clone.querySelectorAll('.katex')) {
    const tex = katex.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim();
    if (tex !== undefined && tex !== '') {
      katex.replaceWith(clone.ownerDocument.createTextNode(tex));
    } else {
      for (const visual of katex.querySelectorAll('.katex-html')) {
        visual.remove();
      }
    }
  }
  for (const visual of clone.querySelectorAll('.katex-html')) {
    visual.remove();
  }
  const marks = [...clone.querySelectorAll('mark[data-kiki-dom-mark], mark[data-annotation-ref]')];
  for (let i = marks.length - 1; i >= 0; i -= 1) {
    unwrapElement(marks[i]!);
  }
  return clone;
}

/**
 * Extract plain cell text from a `<th>`/`<td>`, stripping injected UI chrome
 * (`[data-source-ignore]`), KaTeX visual duplicates (`.katex-html`), and
 * DOM annotation marks (`<mark data-kiki-dom-mark>`), while preserving `<br>`
 * as `\n`.
 */
export function extractCleanCellText(cell: HTMLTableCellElement): string {
  const clone = cleanCellClone(cell);
  for (const br of clone.querySelectorAll('br')) {
    br.replaceWith(clone.ownerDocument.createTextNode('\n'));
  }
  return (clone.textContent ?? '')
    .replaceAll(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replaceAll(/[ \t]+/g, ' ').trim())
    .join('\n')
    .trim();
}

export function extractCleanTableData(tableEl: HTMLTableElement): CleanTableData {
  const headers: string[] = [];
  const alignments: TableColumnAlign[] = [];
  const rows: string[][] = [];

  const theadRow = tableEl.querySelector('thead tr');
  const bodyRows = [...tableEl.querySelectorAll('tbody tr')];
  let fallbackBodyRows = bodyRows;

  if (theadRow !== null) {
    const headerCells = [...theadRow.querySelectorAll<HTMLTableCellElement>('th, td')];
    for (const cell of headerCells) {
      headers.push(extractCleanCellText(cell));
      alignments.push(readCellAlignment(cell));
    }
  } else {
    const allRows = [...tableEl.querySelectorAll('tr')];
    const firstRow = allRows[0];
    if (firstRow !== undefined) {
      for (const cell of firstRow.querySelectorAll<HTMLTableCellElement>('th, td')) {
        headers.push(extractCleanCellText(cell));
        alignments.push(readCellAlignment(cell));
      }
      fallbackBodyRows = allRows.slice(1);
    }
  }

  for (const row of fallbackBodyRows) {
    if (row.hasAttribute('data-table-spacer')) continue;
    const cells = [...row.querySelectorAll<HTMLTableCellElement>('td, th')];
    const values: string[] = [];
    for (let index = 0; index < cells.length; index += 1) {
      const cell = cells[index]!;
      values.push(extractCleanCellText(cell));
      if (alignments[index] === undefined) {
        const align = readCellAlignment(cell);
        if (align !== undefined) alignments[index] = align;
      }
    }
    if (values.length > 0) rows.push(values);
  }

  return { headers, rows, alignments };
}

const CSV_FORMULA_TRIGGER_RE = /^[\t\r]*[=+\-@]|^[\t\r]/;

function sanitizeCsvCell(value: string): string {
  return CSV_FORMULA_TRIGGER_RE.test(value) ? `'${value}` : value;
}

function prepareForCsv(data: CleanTableData): TableData {
  const normalize = (value: string) =>
    sanitizeCsvCell(value.replaceAll(/\r\n?/g, '\n').trim());
  return {
    headers: data.headers.map(normalize),
    rows: data.rows.map((row) => row.map(normalize)),
  };
}

function flattenForTsv(data: CleanTableData): TableData {
  const normalize = (value: string) => value.replaceAll(/\r?\n+/g, ' ').trim();
  return {
    headers: data.headers.map(normalize),
    rows: data.rows.map((row) => row.map(normalize)),
  };
}

export function formatTableCsv(data: CleanTableData): string {
  return `${UTF8_BOM}${getStreamdownRuntime()!.tableDataToCSV(prepareForCsv(data))}`;
}

export function formatTableTsv(data: CleanTableData): string {
  return getStreamdownRuntime()!.tableDataToTSV(flattenForTsv(data));
}

function escapeMarkdownCell(value: string): string {
  return value
    .replaceAll('\\', '\\\\')
    .replaceAll('|', '\\|')
    .replaceAll(/\n+/g, '<br>');
}

function alignDivider(align: TableColumnAlign): string {
  if (align === 'right') return '---:';
  if (align === 'center') return ':---:';
  return '---';
}

export function formatTableMarkdown(data: CleanTableData): string {
  const colCount = Math.max(
    data.headers.length,
    ...data.rows.map((row) => row.length),
  );
  if (colCount === 0) return '';
  const padRow = (cells: readonly string[]) =>
    Array.from({ length: colCount }, (_, idx) => escapeMarkdownCell(cells[idx] ?? ''));
  const lines: string[] = [];
  const headerCells = data.headers.length > 0 ? padRow(data.headers) : Array.from({ length: colCount }, () => '');
  lines.push(`| ${headerCells.join(' | ')} |`);
  lines.push(`| ${Array.from({ length: colCount }, (_, idx) => alignDivider(data.alignments[idx])).join(' | ')} |`);
  for (const row of data.rows) {
    lines.push(`| ${padRow(row).join(' | ')} |`);
  }
  return lines.join('\n');
}

export function extractSanitizedTableHtml(tableEl: HTMLTableElement): string {
  const doc = tableEl.ownerDocument;
  const cleanTable = doc.createElement('table');
  const thead = tableEl.querySelector('thead');
  const tbody = tableEl.querySelector('tbody');

  const copySection = (section: Element | null, tagName: 'thead' | 'tbody') => {
    if (section === null) return;
    const targetSection = doc.createElement(tagName);
    for (const row of section.querySelectorAll('tr')) {
      if (row.hasAttribute('data-table-spacer')) continue;
      const tr = doc.createElement('tr');
      for (const cell of row.querySelectorAll<HTMLTableCellElement>('th, td')) {
        const cleanCell = doc.createElement(cell.tagName.toLowerCase());
        const align = readCellAlignment(cell);
        if (align !== undefined) cleanCell.style.textAlign = align;
        const cleaned = cleanCellClone(cell);
        cleanCell.textContent = extractCleanCellText(cleaned);
        tr.append(cleanCell);
      }
      targetSection.append(tr);
    }
    cleanTable.append(targetSection);
  };

  if (thead !== null || tbody !== null) {
    copySection(thead, 'thead');
    copySection(tbody, 'tbody');
  } else {
    copySection(tableEl, 'tbody');
  }

  return cleanTable.outerHTML;
}

const CELL_MARKDOWN_OR_HTML_RE = /[*_~`[\]\\<&]/;
const extractedCellTextCache = new LRUCache<string, string>({ max: 1024 });

function normalizeExtractedCellText(raw: string): string {
  return raw
    .replaceAll(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replaceAll(/[ \t]+/g, ' ').trim())
    .join('\n')
    .trim();
}

/**
 * Decode an HTML fragment parsed by `marked.parseInline` using an inert
 * `<template>` (zero script execution, zero network fetches, full HTML5
 * named/numeric/hex entity decoding, preserving `<br>` as `\n` and `<img>` alt).
 */
function htmlFragmentToPlainText(html: string): string {
  if (typeof document === 'undefined') {
    return html.replaceAll(/<br\s*\/?>/gi, '\n').replaceAll(/<[^>]+>/g, '');
  }
  const template = document.createElement('template');
  template.innerHTML = html;
  const fragment = template.content;
  for (const br of fragment.querySelectorAll('br')) {
    br.replaceWith(document.createTextNode('\n'));
  }
  for (const img of fragment.querySelectorAll('img')) {
    img.replaceWith(document.createTextNode(img.getAttribute('alt') ?? ''));
  }
  return fragment.textContent ?? '';
}

/**
 * Extract clean plain text from a single raw Markdown table cell using
 * `marked.parseInline` + inert `<template>` HTML decoding (matches DOM
 * `extractCleanCellText` semantics for entities, codespans, `<br>`, and links).
 */
export function extractCleanMarkdownCellText(
  cellMarkdown: string,
  parseInlineHtml?: (markdown: string) => string,
): string {
  const trimmed = cellMarkdown.trim();
  if (trimmed === '') return '';
  if (!CELL_MARKDOWN_OR_HTML_RE.test(trimmed)) {
    return normalizeExtractedCellText(trimmed);
  }
  const runtimeParseInline = getStreamdownRuntime()?.parseInlineHtml;
  const parser = parseInlineHtml ?? runtimeParseInline;
  if (parser === undefined) {
    return normalizeExtractedCellText(trimmed.replaceAll(/<br\s*\/?>/gi, '\n'));
  }
  const useSharedCache = parseInlineHtml === undefined || parseInlineHtml === runtimeParseInline;
  if (useSharedCache) {
    const cached = extractedCellTextCache.get(trimmed);
    if (cached !== undefined) return cached;
  }
  const extracted = normalizeExtractedCellText(htmlFragmentToPlainText(parser(trimmed)));
  if (useSharedCache) {
    extractedCellTextCache.set(trimmed, extracted);
  }
  return extracted;
}

/**
 * Extract 100% of headers, alignments, and body rows from an incremental
 * `StreamingTableState`, regardless of how many rows are currently mounted in DOM.
 */
export function extractCleanTableDataFromMarkdownTable(
  table: StreamingTableState,
  parseInlineHtml?: (markdown: string) => string,
): CleanTableData {
  const parser = parseInlineHtml ?? getStreamdownRuntime()?.parseInlineHtml;
  const headers = table.headers.map((cell) => extractCleanMarkdownCellText(cell, parser));
  const alignments = [...table.alignments];
  const rows = table.rows.map((row) =>
    row.cells.map((cell) => extractCleanMarkdownCellText(cell, parser)),
  );
  return { headers, rows, alignments };
}

function escapeHtmlText(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export function formatSanitizedTableHtml(data: CleanTableData): string {
  const colCount = Math.max(data.headers.length, ...data.rows.map((row) => row.length));
  const alignAttr = (index: number) => {
    const align = data.alignments[index];
    return align !== undefined ? ` style="text-align: ${align};"` : '';
  };
  const parts: string[] = ['<table>'];
  if (data.headers.length > 0) {
    parts.push('<thead><tr>');
    for (let i = 0; i < colCount; i += 1) {
      parts.push(`<th${alignAttr(i)}>${escapeHtmlText(data.headers[i] ?? '')}</th>`);
    }
    parts.push('</tr></thead>');
  }
  parts.push('<tbody>');
  for (const row of data.rows) {
    parts.push('<tr>');
    for (let i = 0; i < colCount; i += 1) {
      parts.push(`<td${alignAttr(i)}>${escapeHtmlText(row[i] ?? '')}</td>`);
    }
    parts.push('</tr>');
  }
  parts.push('</tbody></table>');
  return parts.join('');
}

export async function copyTableDataToClipboard(
  data: CleanTableData,
  format: TableCopyFormat,
  htmlOverride?: string,
): Promise<void> {
  const plain =
    format === 'csv'
      ? formatTableCsv(data)
      : format === 'tsv'
        ? formatTableTsv(data)
        : formatTableMarkdown(data);

  if (
    format === 'markdown' &&
    typeof navigator !== 'undefined' &&
    navigator.clipboard !== undefined &&
    typeof navigator.clipboard.write === 'function' &&
    typeof ClipboardItem !== 'undefined'
  ) {
    try {
      const html = htmlOverride ?? formatSanitizedTableHtml(data);
      await navigator.clipboard.write([
        new ClipboardItem({
          'text/plain': new Blob([plain], { type: 'text/plain' }),
          'text/html': new Blob([html], { type: 'text/html' }),
        }),
      ]);
      return;
    } catch {
      // Fall back cleanly to plain-text clipboard helper (non-secure origins, WebViews, JSDOM).
    }
  }

  await copyTextToClipboard(plain);
}

export async function copyTableToClipboard(
  tableEl: HTMLTableElement,
  format: TableCopyFormat,
  dataOverride?: CleanTableData,
): Promise<void> {
  if (dataOverride !== undefined) {
    await copyTableDataToClipboard(dataOverride, format);
    return;
  }
  const data = extractCleanTableData(tableEl);
  const html = format === 'markdown' ? extractSanitizedTableHtml(tableEl) : undefined;
  await copyTableDataToClipboard(data, format, html);
}

export function downloadTableCsvData(data: CleanTableData, filename = 'table.csv'): void {
  const csv = formatTableCsv(data);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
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

export function downloadTableCsv(
  tableEl: HTMLTableElement,
  filename = 'table.csv',
  dataOverride?: CleanTableData,
): void {
  const data = dataOverride ?? extractCleanTableData(tableEl);
  downloadTableCsvData(data, filename);
}
