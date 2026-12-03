import type { DiffHunk, DiffLine } from '@kiki/session-core/util';

import { buildHunkIntralineMap, type IntralineSpan } from '../DiffCard';

export type UnifiedDiffLineKind = 'meta' | 'hunk' | 'add' | 'del' | 'context';

export interface ParsedDiffRow {
  readonly kind: UnifiedDiffLineKind;
  readonly raw: string;
  readonly text: string;
  readonly oldLine: number | null;
  readonly newLine: number | null;
  readonly spans?: readonly IntralineSpan[];
}

export interface ParsedUnifiedDiff {
  readonly rows: readonly ParsedDiffRow[];
  readonly hasLineNumbers: boolean;
  readonly oldGutterWidth: number;
  readonly newGutterWidth: number;
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/;
const QUOTED_TITLE_RE = /\b(?:title|filename|file)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s]+))/i;
const BARE_PATH_RE = /^(?:[A-Za-z0-9_.@-]+\/)*[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,12}(?:#L\d+(?:-L?\d+)?)?$/;

/**
 * Extract an optional filename/title from a fenced code block's `metastring`
 * (e.g. `title="src/app.ts"`, `filename=foo.rs`, or a bare path token `src/main.ts`).
 */
export function parseFenceFilename(metastring: string | undefined): string | undefined {
  if (metastring === undefined) return undefined;
  const trimmed = metastring.trim();
  if (trimmed === '') return undefined;
  const quoted = QUOTED_TITLE_RE.exec(trimmed);
  if (quoted !== null) {
    const value = (quoted[1] ?? quoted[2] ?? quoted[3] ?? '').trim();
    return value === '' ? undefined : value;
  }
  const firstToken = trimmed.split(/\s+/)[0];
  if (firstToken !== undefined && !firstToken.startsWith('{') && BARE_PATH_RE.test(firstToken)) {
    return firstToken;
  }
  return undefined;
}

function isFileMetaLine(line: string): boolean {
  return (
    line.startsWith('diff --git ') ||
    line.startsWith('index ') ||
    line.startsWith('new file mode ') ||
    line.startsWith('deleted file mode ') ||
    line.startsWith('rename from ') ||
    line.startsWith('rename to ') ||
    line.startsWith('--- ') ||
    line.startsWith('+++ ') ||
    line === '---' ||
    line === '+++'
  );
}

/**
 * Tolerant line-prefix unified diff parser for LLM-authored ```` ```diff ```` /
 * ```` ```patch ```` fences. Never throws on missing `---`/`+++` headers or
 * approximate hunk counts, tracks dual `old | new` line numbers whenever `@@`
 * headers are present, and optionally computes intraline word-diff spans via
 * `DiffCard.tsx`'s `buildHunkIntralineMap` when settled.
 */
export function parseTolerantUnifiedDiff(
  code: string,
  computeIntraline: boolean,
): ParsedUnifiedDiff {
  const rawLines = code === '' ? [] : code.split('\n');
  const rows: ParsedDiffRow[] = [];
  let hasLineNumbers = false;
  let oldNum: number | null = null;
  let newNum: number | null = null;
  let maxOld = 0;
  let maxNew = 0;

  for (const raw of rawLines) {
    const hunkMatch = HUNK_HEADER_RE.exec(raw);
    if (hunkMatch !== null) {
      hasLineNumbers = true;
      oldNum = Number.parseInt(hunkMatch[1]!, 10);
      newNum = Number.parseInt(hunkMatch[2]!, 10);
      rows.push({ kind: 'hunk', raw, text: raw, oldLine: null, newLine: null });
      continue;
    }
    if (isFileMetaLine(raw)) {
      rows.push({ kind: 'meta', raw, text: raw, oldLine: null, newLine: null });
      continue;
    }
    if (raw.startsWith('+') && !raw.startsWith('+++')) {
      const assignedNew = newNum;
      if (newNum !== null) {
        maxNew = Math.max(maxNew, newNum);
        newNum += 1;
      }
      rows.push({ kind: 'add', raw, text: raw.slice(1), oldLine: null, newLine: assignedNew });
      continue;
    }
    if (raw.startsWith('-') && !raw.startsWith('---')) {
      const assignedOld = oldNum;
      if (oldNum !== null) {
        maxOld = Math.max(maxOld, oldNum);
        oldNum += 1;
      }
      rows.push({ kind: 'del', raw, text: raw.slice(1), oldLine: assignedOld, newLine: null });
      continue;
    }
    const assignedOld = oldNum;
    const assignedNew = newNum;
    if (oldNum !== null) {
      maxOld = Math.max(maxOld, oldNum);
      oldNum += 1;
    }
    if (newNum !== null) {
      maxNew = Math.max(maxNew, newNum);
      newNum += 1;
    }
    rows.push({
      kind: 'context',
      raw,
      text: raw.startsWith(' ') ? raw.slice(1) : raw,
      oldLine: assignedOld,
      newLine: assignedNew,
    });
  }

  if (computeIntraline && rows.length > 0) {
    const hunkLines: DiffLine[] = rows.map((row) => ({
      tag: row.kind === 'add' ? 'insert' : row.kind === 'del' ? 'delete' : 'equal',
      text: row.text,
      lo: row.oldLine ?? 0,
      ln: row.newLine ?? 0,
    }));
    const intraline = buildHunkIntralineMap(hunkLines as DiffHunk);
    if (intraline.size > 0) {
      for (let index = 0; index < rows.length; index += 1) {
        const spans = intraline.get(index);
        if (spans !== undefined) {
          rows[index] = { ...rows[index]!, spans };
        }
      }
    }
  }

  return {
    rows,
    hasLineNumbers,
    oldGutterWidth: maxOld > 0 ? String(maxOld).length : 0,
    newGutterWidth: maxNew > 0 ? String(maxNew).length : 0,
  };
}
