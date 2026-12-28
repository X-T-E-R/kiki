/**
 * AST-backed incremental suffix partitioner for zero-unmount streaming Markdown.
 *
 * Calls `marked`'s `Lexer.lex(suffix, { gfm: true })` directly on the real
 * CommonMark+GFM `Token[]` AST, invoked ONLY on the mutable suffix
 * `text.slice(frozenEndOffset)`:
 *
 * - Appends inside an unclosed top-level code fence take an O(suffix) fast
 *   path without re-lexing at all.
 * - The last 2 logical (non-space) blocks stay in the mutable suffix so
 *   retroactive CommonMark merges (`Intro\n#` -> `Intro\n#topic`,
 *   `1. one\n\n2` -> `1. one\n\n2. two`, loose lists, and growing EOF
 *   constructs) always re-lex cleanly as one unit.
 * - HTML block tag balancing and multi-paragraph display math (`$$`, `\[...\]`,
 *   bare `\begin{env}...\end{env}`) coalesce strictly across non-code AST
 *   tokens, so inline prose `$$`, inline code `` `$$` `` / `` `[^n]` ``,
 *   escaped `\[`, and code fences nested at any list/blockquote depth never
 *   block suffix freezing.
 * - Footnote constructs, nested/multiline reference definitions, top-level
 *   `def` blocks, and potential reference labels are extracted directly from
 *   the `marked` AST (zero parallel line-level fence/code pre-scanning).
 * - `sliceByNormalizedLengths` maps `marked`'s LF-normalized token lengths back
 *   to exact CRLF/CR/LF offsets in the verbatim source string.
 */

import type { Token, Tokens, TokensList } from 'marked';

import { BARE_MATH_ENVS, hasMathSyntax } from './mathNormalize';
import { getStreamdownRuntime } from './streamdown-runtime';

export interface OpenFenceState {
  readonly char: '`' | '~';
  readonly length: number;
}

export type StreamingTableAlignment = 'left' | 'center' | 'right' | undefined;

export interface StreamingTableRow {
  /** Stable 0-based body row index. */
  readonly index: number;
  /** Verbatim line without trailing line break. */
  readonly rawLine: string;
  /** Raw Markdown cell contents normalized to the table's header column count. */
  readonly cells: readonly string[];
  readonly startOffset: number;
  readonly endOffset: number;
  /** True once a newline follows this row or the table has settled. */
  readonly frozen: boolean;
}

export interface StreamingTableState {
  readonly headers: readonly string[];
  readonly alignments: readonly StreamingTableAlignment[];
  /** Stable frozen rows followed by at most one mutable trailing row while streaming. */
  readonly rows: readonly StreamingTableRow[];
  /** Document offset right after the last frozen body row's newline (or delimiter line's newline). */
  readonly frozenBodyEndOffset: number;
  /** Leading count of frozen rows in `rows`. */
  readonly frozenRowCount: number;
  /** Document offset right after the final table line (before trailing whitespace). */
  readonly tableEndOffset: number;
  /** True once a terminator followed this table or streaming settled. */
  readonly closed: boolean;
}

export interface StreamingBlock {
  /** Stable key anchored to source offset (or `doc[:sig]` in whole-document mode). */
  readonly key: string;
  /** Exact raw Markdown slice from the source document. */
  readonly raw: string;
  /** True once this block sits before `frozenEndOffset` and is never re-lexed. */
  readonly frozen: boolean;
  /** Normalized reference labels referenced (outside inline links/code) in this block. */
  readonly potentialRefLabels: readonly string[];
  /** True when this block contains code-engine triggers (fenced or indented code tokens). */
  readonly hasCode: boolean;
  /** True when this block contains math-engine triggers (including ```math / ~~~math fences). */
  readonly hasMath: boolean;
  /** Present when an unclosed top-level code fence ends this trailing block. */
  readonly openFence?: OpenFenceState;
  /** Present when this top-level block is a single GFM table supporting O(suffix) row freezing. */
  readonly table?: StreamingTableState;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface StreamingDocumentState {
  readonly text: string;
  readonly blocks: readonly StreamingBlock[];
  /** Active map of normalized label -> raw definition text (frozen + mutable suffix). */
  readonly refDefMap: ReadonlyMap<string, string>;
  /** Subset of `refDefMap` committed from frozen prefix blocks only. */
  readonly frozenRefDefMap: ReadonlyMap<string, string>;
  /** True when a trailing reference definition lacked a terminating newline while streaming. */
  readonly hasPendingRefDefAtEof: boolean;
  /** True when document-wide footnotes or non-top-level definitions require whole-document parsing. */
  readonly wholeDocument: boolean;
  /** True when projected before `marked` runtime loaded (must re-partition once available). */
  readonly awaitingParser?: boolean;
  /** Source offset where the mutable suffix begins (everything before is frozen). */
  readonly frozenEndOffset: number;
  /** Number of frozen prefix blocks in `blocks` before `frozenEndOffset`. */
  readonly frozenCount: number;
  /**
   * Earliest frozen block containing an unclosed multiword `$$ <meta>` line.
   * Replies like `$$ is the shell PID.` stay O(suffix); if a later chunk brings
   * a matching standalone closing `$$` fence, we backtrack once from this block
   * so split-chunk multiword math-fence info strings coalesce identically to
   * one-shot / static rendering.
   */
  readonly frozenUnclosedDollarMeta?: { readonly blockIndex: number; readonly fenceLen: number };
}

export type LexMarkdownTokensFn = (markdown: string) => TokensList;

interface TokenGroup {
  readonly tokens: Token[];
  normalizedLength: number;
}

type OpenMathState =
  | { readonly kind: 'dollars'; readonly fenceLen: number }
  | { readonly kind: 'bracket' }
  | { readonly kind: 'env'; readonly envName: string; depth: number };

const MUTABLE_BLOCK_HOLDBACK = 2;
const TABLE_DELIMITER_CELL_RE = /^:?-{1,}:?$/;
const TABLE_BLOCK_INTERRUPT_RE =
  /^ {0,3}(?:`{3,}|~{3,}|#{1,6}(?:[ \t]|$)|>|(?:[*+-]|\d{1,9}[.)])[ \t]|(?:[-*_][ \t]*){3,}$|<|\[[^\]]+\]:|\$\$|\\\[)/;
const TOPLEVEL_FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/;
const TOPLEVEL_FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const MATH_LANG_RE = /^math(?:\s|$)/i;
const MATH_FENCE_RE = /(?:```|~~~)[^\S\r\n]*math\b/i;
const FOOTNOTE_SYNTAX_RE = /\[\^[^\]\s]+\](?::)?/;
const FOOTNOTE_DEF_LINE_RE = /^ {0,3}\[\^([^\]\s]+)\]:(.*)$/;
const MULTILINE_DEF_LABEL_RE = /^ {0,3}\[[^\]\n]*\n/;
const ANGLE_BRACKET_DEST_RE = /\]:[ \t]*(?:\r?\n[ \t]*)?</;
const DISPLAY_MATH_FENCE_OPEN_RE = /^ {0,3}(?:>[ \t]*)*(\${2,})([^\r\n$]*)$/;
const DISPLAY_MATH_FENCE_CLOSE_RE = /^ {0,3}(?:>[ \t]*)*(\${2,})[ \t]*$/;
const DISPLAY_MATH_COMPACT_META_RE = /^[ \t]*(?:\{[^$\r\n]*\}|[\w-]+)[ \t]*$/;
const DISPLAY_BRACKET_OPEN_RE = /^ {0,3}(?:>[ \t]*)*\\\[/;
const HTML_OPEN_TAG_RE = /<(\w+)[\s>]/;
const HTML_VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);
const EMPTY_REF_DEF_MAP: ReadonlyMap<string, string> = new Map();

const openTagRegexCache = new Map<string, RegExp>();
const closeTagRegexCache = new Map<string, RegExp>();

function countHtmlOpenTags(raw: string, tagName: string): number {
  const lower = tagName.toLowerCase();
  if (HTML_VOID_TAGS.has(lower)) return 0;
  let re = openTagRegexCache.get(lower);
  if (re === undefined) {
    re = new RegExp(`<${lower}(?=[\\s>/])[^>]*>`, 'gi');
    openTagRegexCache.set(lower, re);
  }
  const matches = raw.match(re);
  if (matches === null) return 0;
  let count = 0;
  for (const tag of matches) {
    if (!tag.trimEnd().endsWith('/>')) count += 1;
  }
  return count;
}

function countHtmlCloseTags(raw: string, tagName: string): number {
  const lower = tagName.toLowerCase();
  let re = closeTagRegexCache.get(lower);
  if (re === undefined) {
    re = new RegExp(`</${lower}(?=[\\s>])[^>]*>`, 'gi');
    closeTagRegexCache.set(lower, re);
  }
  const matches = raw.match(re);
  return matches === null ? 0 : matches.length;
}

function isEscaped(line: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && line.codePointAt(i) === 92; i -= 1) {
    slashes += 1;
  }
  return slashes % 2 === 1;
}

/** Match CommonMark §4.7 / `micromark-util-normalize-identifier` Unicode case folding (e.g. `Straße` === `STRASSE`). */
function normalizeRefLabel(label: string): string {
  return label
    .replaceAll(/[\t\n\r ]+/g, ' ')
    .replaceAll(/^ | $/g, '')
    .toLowerCase()
    .toUpperCase()
    .toLowerCase();
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.codePointAt(i) ?? 0;
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash < 0 ? hash + 0x100000000 : hash).toString(16);
}

/**
 * CommonMark §4.7 bare-destination balance check so malformed definitions such
 * as `[x]: not(a` (which `marked` emits as `def` while `remark-parse` keeps as
 * literal prose) stay faithful to Streamdown's renderer.
 */
function isValidCommonMarkDef(token: Tokens.Def): boolean {
  if (token.tag.startsWith('^')) return false;
  if (ANGLE_BRACKET_DEST_RE.test(token.raw)) return true;
  const dest = token.href;
  if (dest === '') return false;
  let parenDepth = 0;
  for (let i = 0; i < dest.length; i += 1) {
    const code = dest.codePointAt(i)!;
    if (code <= 0x1f || code === 0x7f) return false;
    if (code === 92 && i + 1 < dest.length) {
      i += 1;
      continue;
    }
    if (code === 40) {
      parenDepth += 1;
      if (parenDepth > 32) return false;
    } else if (code === 41) {
      parenDepth -= 1;
      if (parenDepth < 0) return false;
    }
  }
  return parenDepth === 0;
}

/**
 * Serialize prose content from an AST token while excluding `code`, `codespan`,
 * `html`, and `checkbox` nodes (replacing `codespan` with equal-length spaces so
 * line-start regexes never false-match backticked content).
 */
function extractProseText(token: Token): string {
  switch (token.type) {
    case 'code':
    case 'html':
    case 'checkbox':
    case 'hr':
    case 'def':
      return '';
    case 'codespan':
      return ' '.repeat(token.raw.length);
    case 'space':
    case 'br':
    case 'escape':
      return token.raw;
    case 'list': {
      const list = token as Tokens.List;
      return list.items.map((item) => item.tokens.map(extractProseText).join('')).join('\n');
    }
    case 'table': {
      const table = token as Tokens.Table;
      const parts: string[] = [];
      for (const cell of table.header) parts.push(cell.tokens.map(extractProseText).join(''));
      for (const row of table.rows) {
        for (const cell of row) parts.push(cell.tokens.map(extractProseText).join(''));
      }
      return parts.join('\n');
    }
    case 'blockquote':
    case 'list_item': {
      const container = token as Tokens.Blockquote | Tokens.ListItem;
      return container.tokens.map(extractProseText).join('\n');
    }
    default: {
      const withChildren = token as { readonly tokens?: readonly Token[] };
      if (Array.isArray(withChildren.tokens) && withChildren.tokens.length > 0) {
        return withChildren.tokens.map(extractProseText).join('');
      }
      return token.raw;
    }
  }
}

function countMathEnvDelta(line: string, envName: string): number {
  const beginToken = `\\begin{${envName}}`;
  const endToken = `\\end{${envName}}`;
  let delta = 0;
  let pos = 0;
  while (pos < line.length) {
    const nextBegin = line.indexOf(beginToken, pos);
    const nextEnd = line.indexOf(endToken, pos);
    if (nextBegin === -1 && nextEnd === -1) break;
    if (nextBegin !== -1 && (nextEnd === -1 || nextBegin < nextEnd)) {
      if (!isEscaped(line, nextBegin)) delta += 1;
      pos = nextBegin + beginToken.length;
    } else {
      if (!isEscaped(line, nextEnd)) delta -= 1;
      pos = nextEnd + endToken.length;
    }
  }
  return delta;
}

function findUnescapedPair(line: string, firstCode: number, secondCode: number, fromIndex = 0): number {
  for (let i = fromIndex; i < line.length - 1; i += 1) {
    if (line.codePointAt(i) === firstCode && line.codePointAt(i + 1) === secondCode && !isEscaped(line, i)) {
      return i;
    }
  }
  return -1;
}

function hasClosingDollarFenceInTokens(
  tokens: readonly Token[],
  startIndex: number,
  minFenceLen: number,
): boolean {
  for (let i = startIndex; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.type === 'code' || token.type === 'html' || token.type === 'space' || token.type === 'def') {
      continue;
    }
    if (!token.raw.includes('$$')) continue;
    const prose = extractProseText(token);
    for (const line of prose.split('\n')) {
      const closeMatch = DISPLAY_MATH_FENCE_CLOSE_RE.exec(line);
      if (closeMatch !== null && closeMatch[1]!.length >= minFenceLen) {
        const idx = line.indexOf('$');
        if (idx !== -1 && !isEscaped(line, idx)) return true;
      }
    }
  }
  return false;
}

function advanceMathState(
  current: OpenMathState | null,
  token: Token,
  allTokens: readonly Token[],
  tokenIndex: number,
): OpenMathState | null {
  if (token.type === 'code' || token.type === 'html' || token.type === 'space' || token.type === 'def') {
    return current;
  }
  if (
    current === null &&
    !token.raw.includes('$$') &&
    !token.raw.includes('\\[') &&
    !token.raw.includes('\\begin{')
  ) {
    return null;
  }

  const prose = extractProseText(token);
  if (prose === '') return current;

  const lines = prose.split('\n');
  let state = current;
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx]!;
    if (state === null) {
      const dollarOpen = DISPLAY_MATH_FENCE_OPEN_RE.exec(line);
      if (dollarOpen !== null) {
        const fenceLen = dollarOpen[1]!.length;
        const meta = dollarOpen[2]!;
        const idx = line.indexOf('$');
        if (idx !== -1 && !isEscaped(line, idx)) {
          const isBareFence = meta.trim() === '';
          const isCompactMeta = !isBareFence && DISPLAY_MATH_COMPACT_META_RE.test(meta);
          const hasCloseInSameToken =
            !isBareFence &&
            !isCompactMeta &&
            lines.slice(lineIdx + 1).some((later) => {
              const m = DISPLAY_MATH_FENCE_CLOSE_RE.exec(later);
              return m !== null && m[1]!.length >= fenceLen;
            });
          const hasCloseLater =
            !isBareFence &&
            !isCompactMeta &&
            !hasCloseInSameToken &&
            hasClosingDollarFenceInTokens(allTokens, tokenIndex + 1, fenceLen);
          if (isBareFence || isCompactMeta || hasCloseInSameToken || hasCloseLater) {
            state = { kind: 'dollars', fenceLen };
            continue;
          }
        }
      }
      const bracketMatch = DISPLAY_BRACKET_OPEN_RE.exec(line);
      if (bracketMatch !== null) {
        const openIdx = bracketMatch[0].length - 2;
        if (!isEscaped(line, openIdx) && findUnescapedPair(line, 92, 93, openIdx + 2) === -1) {
          state = { kind: 'bracket' };
          continue;
        }
      }
      const beginIdx = line.indexOf('\\begin{');
      if (beginIdx !== -1 && !isEscaped(line, beginIdx)) {
        const closeBrace = line.indexOf('}', beginIdx + 7);
        if (closeBrace !== -1) {
          const envName = line.slice(beginIdx + 7, closeBrace);
          if (BARE_MATH_ENVS.has(envName)) {
            const delta = countMathEnvDelta(line, envName);
            if (delta > 0) state = { kind: 'env', envName, depth: delta };
          }
        }
      }
    } else if (state.kind === 'dollars') {
      const closeMatch = DISPLAY_MATH_FENCE_CLOSE_RE.exec(line);
      if (closeMatch !== null && closeMatch[1]!.length >= state.fenceLen) {
        const idx = line.indexOf('$');
        if (idx !== -1 && !isEscaped(line, idx)) state = null;
      }
    } else if (state.kind === 'bracket') {
      if (findUnescapedPair(line, 92, 93) !== -1) state = null;
    } else {
      const nextDepth = state.depth + countMathEnvDelta(line, state.envName);
      state = nextDepth <= 0 ? null : { kind: 'env', envName: state.envName, depth: nextDepth };
    }
  }
  return state;
}

/**
 * Group top-level `marked` tokens into logical non-space blocks:
 * - Balances multi-block HTML tags (`<details>...</details>`) across blank lines.
 * - Coalesces multi-block display math (`$$`, line-start `\[...\]`, bare
 *   `\begin{env}...\end{env}`) ONLY across non-code AST tokens.
 * - Attaches `space` tokens to their preceding logical block.
 */
function groupTokensIntoLogicalBlocks(tokens: readonly Token[]): TokenGroup[] {
  const groups: TokenGroup[] = [];
  const htmlTagStack: string[] = [];
  let openMath: OpenMathState | null = null;
  let pendingLeadingSpace: Token[] = [];
  let pendingLeadingLen = 0;

  const appendToLast = (token: Token) => {
    const last = groups.at(-1)!;
    last.tokens.push(token);
    last.normalizedLength += token.raw.length;
  };

  for (let tokenIndex = 0; tokenIndex < tokens.length; tokenIndex += 1) {
    const token = tokens[tokenIndex]!;
    if (htmlTagStack.length > 0 && groups.length > 0) {
      appendToLast(token);
      if (token.type !== 'code') {
        const expected = htmlTagStack.at(-1)!;
        const opens = countHtmlOpenTags(token.raw, expected);
        const closes = countHtmlCloseTags(token.raw, expected);
        for (let k = 0; k < opens; k += 1) htmlTagStack.push(expected);
        for (let k = 0; k < closes; k += 1) {
          if (htmlTagStack.at(-1) === expected) {
            htmlTagStack.pop();
          }
        }
      }
      continue;
    }

    if (openMath !== null && groups.length > 0) {
      appendToLast(token);
      openMath = advanceMathState(openMath, token, tokens, tokenIndex);
      continue;
    }

    if (token.type === 'space') {
      if (groups.length > 0) {
        appendToLast(token);
      } else {
        pendingLeadingSpace.push(token);
        pendingLeadingLen += token.raw.length;
      }
      continue;
    }

    const groupTokens = pendingLeadingSpace.length > 0 ? [...pendingLeadingSpace, token] : [token];
    const groupLen = pendingLeadingLen + token.raw.length;
    pendingLeadingSpace = [];
    pendingLeadingLen = 0;
    groups.push({ tokens: groupTokens, normalizedLength: groupLen });

    if (token.type === 'html' && (token as Tokens.HTML).block) {
      const match = HTML_OPEN_TAG_RE.exec(token.raw);
      if (match !== null) {
        const tagName = match[1]!;
        if (countHtmlOpenTags(token.raw, tagName) > countHtmlCloseTags(token.raw, tagName)) {
          htmlTagStack.push(tagName);
        }
      }
    } else {
      openMath = advanceMathState(null, token, tokens, tokenIndex);
    }
  }

  if (pendingLeadingSpace.length > 0) {
    groups.push({ tokens: pendingLeadingSpace, normalizedLength: pendingLeadingLen });
  }
  return groups;
}

/**
 * Inspect the `marked` AST for document-wide constructs that require
 * whole-document parsing:
 * - Real prose footnote references or definitions (`[^id]`, `[^id]:`), ignoring
 *   `code`, `codespan`, `html`, and `escape` tokens.
 * - Reference link definitions nested inside containers (`blockquote` / `list`).
 * - Top-level definitions whose label itself spans multiple lines (`[a\nb]: url`).
 */
function hasWholeDocumentConstruct(tokens: readonly Token[], containerDepth = 0): boolean {
  for (const token of tokens) {
    switch (token.type) {
      case 'code':
      case 'codespan':
      case 'html':
      case 'checkbox':
      case 'hr':
      case 'br':
      case 'space':
      case 'escape':
        continue;
      case 'def': {
        const def = token as Tokens.Def;
        if (def.tag.startsWith('^')) return true;
        if (containerDepth > 0) return true;
        if (MULTILINE_DEF_LABEL_RE.test(def.raw)) return true;
        continue;
      }
      case 'list': {
        const list = token as Tokens.List;
        for (const item of list.items) {
          if (hasWholeDocumentConstruct(item.tokens, containerDepth + 1)) return true;
        }
        continue;
      }
      case 'blockquote': {
        const bq = token as Tokens.Blockquote;
        if (hasWholeDocumentConstruct(bq.tokens, containerDepth + 1)) return true;
        continue;
      }
      case 'table': {
        const table = token as Tokens.Table;
        for (const cell of table.header) {
          if (hasWholeDocumentConstruct(cell.tokens, containerDepth)) return true;
        }
        for (const row of table.rows) {
          for (const cell of row) {
            if (hasWholeDocumentConstruct(cell.tokens, containerDepth)) return true;
          }
        }
        continue;
      }
      case 'link':
      case 'image': {
        const link = token as Tokens.Link | Tokens.Image;
        if (/^!?\[\^[^\]\s]+\]/.test(link.raw)) return true;
        if (Array.isArray(link.tokens) && hasWholeDocumentConstruct(link.tokens, containerDepth)) return true;
        continue;
      }
      default: {
        const withChildren = token as { readonly tokens?: readonly Token[] };
        if (Array.isArray(withChildren.tokens) && withChildren.tokens.length > 0) {
          if (hasWholeDocumentConstruct(withChildren.tokens, containerDepth)) return true;
        } else if (token.type === 'text' && FOOTNOTE_SYNTAX_RE.test(token.raw)) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Deterministic signature of effective footnote definitions and link reference
 * definitions extracted directly from the `marked` AST in whole-document mode.
 */
function computeWholeDocDefinitionSignature(tokens: readonly Token[]): string {
  const parts: string[] = [];
  const seenFootnotes = new Map<string, boolean>();

  const recordFootnote = (rawLabel: string, hasBody: boolean) => {
    const label = normalizeRefLabel(rawLabel);
    if (label === '') return;
    const prev = seenFootnotes.get(label);
    if (prev === undefined || (!prev && hasBody)) {
      seenFootnotes.set(label, hasBody);
    }
  };

  const scanTokenList = (list: readonly Token[]) => {
    for (let i = 0; i < list.length; i += 1) {
      const token = list[i]!;
      switch (token.type) {
        case 'code':
        case 'codespan':
        case 'html':
        case 'space':
        case 'hr':
          continue;
        case 'def': {
          const def = token as Tokens.Def;
          if (def.tag.startsWith('^')) {
            recordFootnote(def.tag.slice(1), def.href.trim() !== '');
          } else if (isValidCommonMarkDef(def)) {
            parts.push(`ref:${normalizeRefLabel(def.tag)}:${def.href}:${def.title ?? ''}`);
          }
          continue;
        }
        case 'blockquote': {
          scanTokenList((token as Tokens.Blockquote).tokens);
          continue;
        }
        case 'list': {
          for (const item of (token as Tokens.List).items) {
            scanTokenList(item.tokens);
          }
          continue;
        }
        case 'paragraph':
        case 'text': {
          if (!token.raw.includes('[^')) continue;
          const prose = extractProseText(token);
          let pendingEmpty: string | null = null;
          for (const line of prose.split('\n')) {
            const fnMatch = FOOTNOTE_DEF_LINE_RE.exec(line);
            if (fnMatch !== null) {
              const label = normalizeRefLabel(fnMatch[1]!);
              const hasBody = fnMatch[2]!.trim() !== '';
              recordFootnote(label, hasBody);
              pendingEmpty = hasBody ? null : label;
              continue;
            }
            if (pendingEmpty !== null) {
              if (/^[ \t]+\S/.test(line)) {
                recordFootnote(pendingEmpty, true);
                pendingEmpty = null;
              } else if (line.trim() !== '') {
                pendingEmpty = null;
              }
            }
          }
          // Handle `[^id]:\n\n    Indented continuation.` where `marked` emits
          // an indented `code` sibling right after the separating `space`.
          if (pendingEmpty !== null) {
            for (let next = i + 1; next < list.length; next += 1) {
              const sibling = list[next]!;
              if (sibling.type === 'space') continue;
              if (sibling.type === 'code' && (sibling as Tokens.Code).codeBlockStyle === 'indented') {
                recordFootnote(pendingEmpty, true);
              }
              break;
            }
          }
          continue;
        }
      }
    }
  };

  scanTokenList(tokens);
  for (const [label, hasBody] of seenFootnotes) {
    parts.push(`fn:${label}:${hasBody ? '1' : '0'}`);
  }
  return parts.length === 0 ? '' : fnv1aHex(parts.join('\u001F'));
}

interface InlineSegment {
  readonly kind: 'text' | 'codespan' | 'placeholder';
  readonly raw: string;
}

/** Parse the reference label from an already-resolved CommonMark reference link/image raw string. */
function extractLabelFromResolvedRefRaw(raw: string): string | null {
  const start = raw.startsWith('![') ? 1 : 0;
  if (raw.codePointAt(start) !== 91 || !raw.endsWith(']')) return null;
  let depth = 0;
  let firstClose = -1;
  for (let i = start; i < raw.length; i += 1) {
    const ch = raw.codePointAt(i);
    if (ch === 92 && i + 1 < raw.length) {
      i += 1;
      continue;
    }
    if (ch === 91) depth += 1;
    else if (ch === 93) {
      depth -= 1;
      if (depth === 0) {
        firstClose = i;
        break;
      }
    }
  }
  if (firstClose === -1) return null;
  const firstInner = raw.slice(start + 1, firstClose);
  if (firstClose === raw.length - 1) {
    const label = normalizeRefLabel(firstInner);
    return label === '' ? null : label;
  }
  if (raw.codePointAt(firstClose + 1) === 91 && raw.endsWith(']')) {
    const secondInner = raw.slice(firstClose + 2, -1);
    const label = normalizeRefLabel(secondInner === '' ? firstInner : secondInner);
    return label === '' ? null : label;
  }
  return null;
}

function scanInlineSegmentsForRefLabels(segments: readonly InlineSegment[], labels: Set<string>): void {
  // Flatten into parallel character + kind arrays for exact bracket scanning
  // that ignores outer `codespan` tokens while preserving `codespan` inside `[...]`.
  let text = '';
  const isCodePos: boolean[] = [];
  for (const seg of segments) {
    text += seg.raw;
    const codeFlag = seg.kind === 'codespan';
    for (let k = 0; k < seg.raw.length; k += 1) isCodePos.push(codeFlag);
  }
  if (!text.includes('[')) return;

  for (let i = 0; i < text.length; i += 1) {
    if (isCodePos[i] || text.codePointAt(i) !== 91) continue;

    let close = -1;
    for (let j = i + 1; j < text.length; j += 1) {
      if (isCodePos[j]) continue;
      const c = text.codePointAt(j);
      if (c === 91) break;
      if (c === 93) {
        close = j;
        break;
      }
    }
    if (close === -1) continue;

    const firstInner = text.slice(i + 1, close);
    const nextIsText = close + 1 < text.length && !isCodePos[close + 1];
    const nextChar = nextIsText ? text.codePointAt(close + 1) : undefined;

    if (nextChar === 40) {
      i = close;
      continue;
    }

    if (nextChar === 91) {
      let secondClose = -1;
      for (let k = close + 2; k < text.length; k += 1) {
        if (isCodePos[k]) continue;
        if (text.codePointAt(k) === 93) {
          secondClose = k;
          break;
        }
      }
      if (secondClose !== -1) {
        const secondInner = text.slice(close + 2, secondClose);
        const resolved = normalizeRefLabel(secondInner === '' ? firstInner : secondInner);
        if (resolved !== '') labels.add(resolved);
        i = secondClose;
        continue;
      }
    }

    const normalized = normalizeRefLabel(firstInner);
    if (normalized !== '') labels.add(normalized);
    i = close;
  }
}

/**
 * Extract normalized link-reference labels from a block's `marked` AST,
 * ignoring `code`, `codespan` (outside `[...]`), `html`, `checkbox`, `def`,
 * and inline `[text](url)` links while preserving shortcut refs such as
 * `See [x]: why.` and inline-code labels such as ``[`foo`]``.
 */
function extractPotentialRefLabelsFromTokens(tokens: readonly Token[]): readonly string[] {
  const labels = new Set<string>();

  const collectInline = (inlineTokens: readonly Token[], out: InlineSegment[]): void => {
    for (const tok of inlineTokens) {
      switch (tok.type) {
        case 'codespan':
        case 'escape':
          // Opaque to bracket matching, yet kept verbatim inside `[...]` so
          // labels like ``[`foo`]`` or `[a\*b]` preserve exact raw syntax.
          out.push({ kind: 'codespan', raw: tok.raw });
          break;
        case 'checkbox':
        case 'html':
        case 'br':
          out.push({ kind: 'placeholder', raw: ' ' });
          break;
        case 'link':
        case 'image': {
          const link = tok as Tokens.Link | Tokens.Image;
          const isRefForm = (link.raw.startsWith('[') || link.raw.startsWith('![')) && link.raw.endsWith(']');
          if (isRefForm) {
            const label = extractLabelFromResolvedRefRaw(link.raw);
            if (label !== null) labels.add(label);
          }
          // Placeholder preserves outer `[...][ref]` patterns such as `[![alt](img.png)][ref]`.
          out.push({ kind: 'placeholder', raw: 'x' });
          if (Array.isArray(link.tokens) && link.tokens.length > 0) {
            const nested: InlineSegment[] = [];
            collectInline(link.tokens, nested);
            scanInlineSegmentsForRefLabels(nested, labels);
          }
          break;
        }
        case 'em':
        case 'strong':
        case 'del': {
          const container = tok as Tokens.Em | Tokens.Strong | Tokens.Del;
          if (Array.isArray(container.tokens) && container.tokens.length > 0) {
            // Preserve exact source delimiters (`*`, `**`, `_`, `__`, `~~`) so
            // formatted shortcut labels like `[**API**]` match `[**API**]: url`.
            const delimLen = Math.floor((container.raw.length - container.text.length) / 2);
            const openDelim = delimLen > 0 ? container.raw.slice(0, delimLen) : '';
            const closeDelim = delimLen > 0 ? container.raw.slice(container.raw.length - delimLen) : '';
            if (openDelim !== '') out.push({ kind: 'text', raw: openDelim });
            collectInline(container.tokens, out);
            if (closeDelim !== '') out.push({ kind: 'text', raw: closeDelim });
          } else {
            out.push({ kind: 'text', raw: tok.raw });
          }
          break;
        }
        default: {
          const withChildren = tok as { readonly tokens?: readonly Token[] };
          if (Array.isArray(withChildren.tokens) && withChildren.tokens.length > 0) {
            collectInline(withChildren.tokens, out);
          } else {
            out.push({ kind: 'text', raw: tok.raw });
          }
        }
      }
    }
  };

  const scanBlock = (blockTokens: readonly Token[]): void => {
    for (const token of blockTokens) {
      switch (token.type) {
        case 'code':
        case 'html':
        case 'def':
        case 'hr':
        case 'space':
        case 'checkbox':
          continue;
        case 'blockquote':
          scanBlock((token as Tokens.Blockquote).tokens);
          continue;
        case 'list':
          for (const item of (token as Tokens.List).items) {
            scanBlock(item.tokens);
          }
          continue;
        case 'table': {
          const table = token as Tokens.Table;
          for (const cell of table.header) {
            const segs: InlineSegment[] = [];
            collectInline(cell.tokens, segs);
            scanInlineSegmentsForRefLabels(segs, labels);
          }
          for (const row of table.rows) {
            for (const cell of row) {
              const segs: InlineSegment[] = [];
              collectInline(cell.tokens, segs);
              scanInlineSegmentsForRefLabels(segs, labels);
            }
          }
          continue;
        }
        default: {
          const withChildren = token as { readonly tokens?: readonly Token[] };
          const segs: InlineSegment[] = [];
          if (Array.isArray(withChildren.tokens) && withChildren.tokens.length > 0) {
            collectInline(withChildren.tokens, segs);
          } else if (token.type === 'text') {
            segs.push({ kind: 'text', raw: token.raw });
          }
          if (segs.length > 0) scanInlineSegmentsForRefLabels(segs, labels);
        }
      }
    }
  };

  scanBlock(tokens);
  return [...labels];
}

function analyzeBlockCapabilities(tokens: readonly Token[]): {
  readonly hasCode: boolean;
  readonly hasMath: boolean;
} {
  let hasCode = false;
  let hasMath = false;

  const walk = (list: readonly Token[]): void => {
    for (const token of list) {
      if (token.type === 'code') {
        const code = token as Tokens.Code;
        hasCode = true;
        if (code.lang !== undefined && MATH_LANG_RE.test(code.lang.trim())) {
          hasMath = true;
        }
        continue;
      }
      if (token.type === 'codespan' || token.type === 'html' || token.type === 'space' || token.type === 'hr' || token.type === 'def') {
        continue;
      }
      if (token.type === 'blockquote') {
        walk((token as Tokens.Blockquote).tokens);
        continue;
      }
      if (token.type === 'list') {
        for (const item of (token as Tokens.List).items) walk(item.tokens);
        continue;
      }
      if (!hasMath) {
        const prose = extractProseText(token);
        if (prose !== '' && hasMathSyntax(prose)) hasMath = true;
      }
    }
  };

  walk(tokens);
  return { hasCode, hasMath };
}

/** Return the subset of `refDefMap` entries referenced by `block` (empty string when none match). */
export function resolveBlockRefDefinitions(
  block: StreamingBlock,
  refDefMap: ReadonlyMap<string, string>,
): string {
  if (refDefMap.size === 0 || block.potentialRefLabels.length === 0) return '';
  let out = '';
  for (const label of block.potentialRefLabels) {
    const def = refDefMap.get(label);
    if (def === undefined) continue;
    out = out === '' ? def : `${out}\n${def}`;
  }
  return out;
}

function parseTopLevelFenceOpen(line: string): OpenFenceState | null {
  const match = TOPLEVEL_FENCE_OPEN_RE.exec(line);
  if (match === null) return null;
  const marker = match[1]!;
  const char = marker[0] as '`' | '~';
  if (char === '`' && line.slice(match[0].length).includes('`')) return null;
  return { char, length: marker.length };
}

function isTopLevelFenceClose(line: string, char: '`' | '~', minLength: number): boolean {
  const match = TOPLEVEL_FENCE_CLOSE_RE.exec(line);
  if (match === null) return false;
  const marker = match[1]!;
  return marker[0] === char && marker.length >= minLength;
}

/** Detect whether a top-level fenced `code` token in `raw` is still open at EOF. */
function detectTrailingOpenFence(
  groupTokens: readonly Token[],
  raw: string,
  streaming: boolean,
): OpenFenceState | undefined {
  const nonSpace = groupTokens.filter((token) => token.type !== 'space');
  if (nonSpace.length !== 1) return undefined;
  const only = nonSpace[0]!;
  if (only.type !== 'code' || (only as Tokens.Code).codeBlockStyle === 'indented') return undefined;

  let open: OpenFenceState | null = null;
  let sawContent = false;
  let pos = 0;
  const len = raw.length;
  while (pos < len) {
    let lineEnd = raw.indexOf('\n', pos);
    const hasNewline = lineEnd !== -1;
    if (!hasNewline) lineEnd = len;
    const contentEnd = lineEnd > pos && raw.codePointAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
    const line = raw.slice(pos, contentEnd);
    pos = hasNewline ? lineEnd + 1 : len;

    if (!sawContent) {
      if (line.trim() === '') continue;
      sawContent = true;
      const opened = parseTopLevelFenceOpen(line);
      if (opened === null) return undefined;
      open = opened;
      continue;
    }

    if (open !== null && isTopLevelFenceClose(line, open.char, open.length) && (hasNewline || !streaming)) {
      return undefined;
    }
  }
  return open ?? undefined;
}

function sameOpenFence(a: OpenFenceState | undefined, b: OpenFenceState | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return a.char === b.char && a.length === b.length;
}

/** Split a single GFM table row into raw cell Markdown strings per GFM §4.10. */
export function splitGfmTableCells(line: string, expectedCols?: number): string[] {
  const trimmed = line.trim();
  if (trimmed === '') {
    return expectedCols === undefined ? [] : Array.from({ length: expectedCols }, () => '');
  }
  let start = 0;
  let end = trimmed.length;
  if (trimmed.codePointAt(start) === 124 /* | */) start += 1;
  if (end > start && trimmed.codePointAt(end - 1) === 124 /* | */) {
    let slashes = 0;
    for (let k = end - 2; k >= start && trimmed.codePointAt(k) === 92; k -= 1) slashes += 1;
    if (slashes % 2 === 0) end -= 1;
  }
  const cells: string[] = [];
  let current = '';
  for (let i = start; i < end; i += 1) {
    const code = trimmed.codePointAt(i)!;
    if (code === 92 /* \ */ && i + 1 < end) {
      const nextCode = trimmed.codePointAt(i + 1)!;
      if (nextCode === 124 /* | */) {
        current += '|';
        i += 1;
        continue;
      }
      if (nextCode === 92 /* \ */) {
        current += '\\\\';
        i += 1;
        continue;
      }
    }
    if (code === 124 /* | */) {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += trimmed[i]!;
  }
  cells.push(current.trim());
  if (expectedCols !== undefined) {
    if (cells.length > expectedCols) cells.length = expectedCols;
    while (cells.length < expectedCols) cells.push('');
  }
  return cells;
}

function parseGfmDelimiterRow(line: string, expectedCols: number): StreamingTableAlignment[] | null {
  if (expectedCols <= 0 || !line.includes('-')) return null;
  const cells = splitGfmTableCells(line);
  if (cells.length !== expectedCols) return null;
  const alignments: StreamingTableAlignment[] = [];
  for (const cell of cells) {
    if (!TABLE_DELIMITER_CELL_RE.test(cell)) return null;
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    alignments.push(left && right ? 'center' : right ? 'right' : left ? 'left' : undefined);
  }
  return alignments;
}

function isTableInterruptingLine(line: string): boolean {
  return TABLE_BLOCK_INTERRUPT_RE.test(line);
}

function hasTableBailoutSyntax(line: string): boolean {
  return (
    line.includes('[^') ||
    line.includes('$$') ||
    line.includes('\\[') ||
    line.includes('\\begin{')
  );
}

function extractLinePotentialRefLabels(line: string, into: Set<string>): void {
  if (!line.includes('[')) return;
  scanInlineSegmentsForRefLabels([{ kind: 'text', raw: line }], into);
}

/**
 * Parse a standalone top-level GFM table slice into an incremental
 * `StreamingTableState`. Returns `null` if the slice contains multiple blocks,
 * non-table trailing text, or constructs requiring full `marked` parsing.
 */
export function parseStandaloneGfmTable(
  raw: string,
  baseOffset: number,
  streaming: boolean,
  closed: boolean,
): StreamingTableState | null {
  const len = raw.length;
  let pos = 0;

  // Skip leading blank lines.
  while (pos < len) {
    const nl = raw.indexOf('\n', pos);
    const lineEnd = nl === -1 ? len : nl;
    const contentEnd = lineEnd > pos && raw.codePointAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
    if (raw.slice(pos, contentEnd).trim() !== '') break;
    if (nl === -1) return null;
    pos = nl + 1;
  }
  if (pos >= len) return null;

  // Header line (must be followed by a delimiter line).
  const headerNl = raw.indexOf('\n', pos);
  if (headerNl === -1) return null;
  const headerContentEnd = headerNl > pos && raw.codePointAt(headerNl - 1) === 13 ? headerNl - 1 : headerNl;
  const headerLine = raw.slice(pos, headerContentEnd);
  if (!headerLine.includes('|') || hasTableBailoutSyntax(headerLine)) return null;
  const headers = splitGfmTableCells(headerLine);
  if (headers.length === 0) return null;

  // Delimiter line (must be newline-terminated while streaming so partial delimiter lines stay mutable).
  const delimStart = headerNl + 1;
  if (delimStart >= len) return null;
  const delimNl = raw.indexOf('\n', delimStart);
  if (streaming && delimNl === -1) return null;
  const delimLineEnd = delimNl === -1 ? len : delimNl;
  const delimContentEnd = delimLineEnd > delimStart && raw.codePointAt(delimLineEnd - 1) === 13 ? delimLineEnd - 1 : delimLineEnd;
  const delimLine = raw.slice(delimStart, delimContentEnd);
  if (hasTableBailoutSyntax(delimLine)) return null;
  const alignments = parseGfmDelimiterRow(delimLine, headers.length);
  if (alignments === null) return null;

  const colCount = headers.length;
  const rows: StreamingTableRow[] = [];
  let frozenRowCount = 0;
  let frozenBodyEndOffset = baseOffset + (delimNl === -1 ? delimLineEnd : delimNl + 1);
  let tableEndOffset = baseOffset + delimContentEnd;
  let sawTrailingBlank = false;
  let effectiveClosed = closed || !streaming;

  pos = delimNl === -1 ? len : delimNl + 1;
  while (pos < len) {
    const nl = raw.indexOf('\n', pos);
    const hasNewline = nl !== -1;
    const lineEnd = hasNewline ? nl : len;
    const contentEnd = lineEnd > pos && raw.codePointAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
    const line = raw.slice(pos, contentEnd);
    const absStart = baseOffset + pos;
    const absEnd = baseOffset + contentEnd;

    if (line.trim() === '') {
      if (hasNewline || !streaming) {
        sawTrailingBlank = true;
        effectiveClosed = true;
      }
      pos = hasNewline ? nl + 1 : len;
      continue;
    }

    if (sawTrailingBlank || isTableInterruptingLine(line) || hasTableBailoutSyntax(line)) {
      return null;
    }

    const rowFrozen = hasNewline || !streaming || closed;
    rows.push({
      index: rows.length,
      rawLine: line,
      cells: splitGfmTableCells(line, colCount),
      startOffset: absStart,
      endOffset: absEnd,
      frozen: rowFrozen,
    });
    tableEndOffset = absEnd;
    if (rowFrozen) {
      frozenRowCount = rows.length;
      frozenBodyEndOffset = baseOffset + (hasNewline ? nl + 1 : lineEnd);
    }
    pos = hasNewline ? nl + 1 : len;
  }

  return {
    headers,
    alignments,
    rows,
    frozenBodyEndOffset,
    frozenRowCount,
    tableEndOffset,
    closed: effectiveClosed,
  };
}

function makeBlockFromTokens(
  groupTokens: readonly Token[],
  raw: string,
  startOffset: number,
  endOffset: number,
  frozen: boolean,
  openFence?: OpenFenceState,
  streaming = false,
  isLast = false,
): StreamingBlock {
  const { hasCode, hasMath } = analyzeBlockCapabilities(groupTokens);
  const potentialRefLabels =
    openFence !== undefined ? [] : extractPotentialRefLabelsFromTokens(groupTokens);
  let table: StreamingTableState | undefined;
  if (openFence === undefined) {
    const nonSpace = groupTokens.filter((token) => token.type !== 'space');
    if (nonSpace.length === 1 && nonSpace[0]!.type === 'table') {
      table = parseStandaloneGfmTable(raw, startOffset, streaming && isLast, frozen || !streaming || !isLast) ?? undefined;
    }
  }
  return {
    key: `b-${startOffset}`,
    raw,
    frozen,
    potentialRefLabels,
    hasCode: openFence !== undefined || hasCode,
    hasMath,
    openFence,
    ...(table !== undefined ? { table } : {}),
    startOffset,
    endOffset,
  };
}

function makeWholeDocumentState(
  text: string,
  lexTokensFn: LexMarkdownTokensFn | null | undefined,
  preLexedTokens?: readonly Token[],
): StreamingDocumentState {
  const awaitingParser = lexTokensFn === null || lexTokensFn === undefined;
  const tokens = preLexedTokens ?? (awaitingParser ? null : lexTokensFn(text));
  const defSig = tokens === null ? '' : computeWholeDocDefinitionSignature(tokens);
  const caps =
    tokens === null
      ? { hasCode: true, hasMath: hasMathSyntax(text) }
      : analyzeBlockCapabilities(tokens);
  const single: StreamingBlock = {
    key: defSig === '' ? 'doc' : `doc:${defSig}`,
    raw: text,
    frozen: false,
    potentialRefLabels: [],
    hasCode: caps.hasCode,
    hasMath: caps.hasMath,
    startOffset: 0,
    endOffset: text.length,
  };
  return {
    text,
    blocks: [single],
    refDefMap: EMPTY_REF_DEF_MAP,
    frozenRefDefMap: EMPTY_REF_DEF_MAP,
    hasPendingRefDefAtEof: false,
    wholeDocument: true,
    awaitingParser: awaitingParser || undefined,
    frozenEndOffset: 0,
    frozenCount: 0,
  };
}

/**
 * Map `marked`'s LF-normalized group lengths back onto the original verbatim
 * `source` string (preserving `\r\n` and `\r` without drifting offsets).
 */
function sliceByNormalizedLengths(source: string, groups: readonly TokenGroup[]): string[] {
  const hasCr = source.includes('\r');
  const slices: string[] = [];
  let cursor = 0;
  const len = source.length;

  for (const group of groups) {
    if (!hasCr) {
      const next = Math.min(len, cursor + group.normalizedLength);
      slices.push(source.slice(cursor, next));
      cursor = next;
      continue;
    }
    const start = cursor;
    let remaining = group.normalizedLength;
    while (remaining > 0 && cursor < len) {
      if (source.codePointAt(cursor) === 13 && source.codePointAt(cursor + 1) === 10) {
        cursor += 2;
      } else {
        cursor += 1;
      }
      remaining -= 1;
    }
    slices.push(source.slice(start, cursor));
  }

  if (cursor < len) {
    if (slices.length > 0) slices[slices.length - 1] += source.slice(cursor);
    else slices.push(source.slice(cursor));
  }
  return slices;
}

function findUnclosedMultiwordDollarMetaFenceLen(tokens: readonly Token[]): number | null {
  let openLen: number | null = null;
  for (const token of tokens) {
    const prose = extractProseText(token);
    if (prose === '') continue;
    for (const line of prose.split('\n')) {
      if (openLen === null) {
        const dollarOpen = DISPLAY_MATH_FENCE_OPEN_RE.exec(line);
        if (dollarOpen !== null) {
          const fenceLen = dollarOpen[1]!.length;
          const meta = dollarOpen[2]!;
          const idx = line.indexOf('$');
          if (
            idx !== -1 &&
            !isEscaped(line, idx) &&
            meta.trim() !== '' &&
            !DISPLAY_MATH_COMPACT_META_RE.test(meta)
          ) {
            openLen = fenceLen;
          }
        }
      } else {
        const closeMatch = DISPLAY_MATH_FENCE_CLOSE_RE.exec(line);
        if (closeMatch !== null && closeMatch[1]!.length >= openLen) {
          const idx = line.indexOf('$');
          if (idx !== -1 && !isEscaped(line, idx)) openLen = null;
        }
      }
    }
  }
  return openLen;
}

function hasStandaloneDollarCloseInText(chunk: string, minFenceLen: number): boolean {
  for (const line of chunk.split(/\r?\n/)) {
    const closeMatch = DISPLAY_MATH_FENCE_CLOSE_RE.exec(line);
    if (closeMatch !== null && closeMatch[1]!.length >= minFenceLen) {
      const idx = line.indexOf('$');
      if (idx !== -1 && !isEscaped(line, idx)) return true;
    }
  }
  return false;
}

function partitionSuffix(
  text: string,
  baseOffset: number,
  streaming: boolean,
  existingBlocks: readonly StreamingBlock[],
  previousMutableBlocks: readonly StreamingBlock[],
  existingFrozenRefDefMap: ReadonlyMap<string, string>,
  lexTokensFn: LexMarkdownTokensFn | null | undefined,
  existingUnclosedDollarMeta?: { readonly blockIndex: number; readonly fenceLen: number },
): StreamingDocumentState {
  if (lexTokensFn === null || lexTokensFn === undefined) {
    return makeWholeDocumentState(text, null);
  }

  const suffix = text.slice(baseOffset);
  const tokens = lexTokensFn(suffix);
  if (hasWholeDocumentConstruct(tokens)) {
    return makeWholeDocumentState(text, lexTokensFn, baseOffset === 0 ? tokens : undefined);
  }

  const groups = groupTokensIntoLogicalBlocks(tokens);
  const logicalSlices = sliceByNormalizedLengths(suffix, groups);
  const localFrozenCount = Math.max(0, groups.length - MUTABLE_BLOCK_HOLDBACK);

  const blocks: StreamingBlock[] = [...existingBlocks];
  let frozenRefDefMap: Map<string, string> | null = null;
  let activeRefDefMap: Map<string, string> | null = null;
  let hasPendingRefDefAtEof = false;

  const recordRefDef = (label: string, rawDef: string, isFrozenBlock: boolean) => {
    const normalized = normalizeRefLabel(label);
    if (normalized === '') return;
    if (isFrozenBlock) {
      const currentFrozen = frozenRefDefMap ?? existingFrozenRefDefMap;
      if (!currentFrozen.has(normalized)) {
        frozenRefDefMap ??= new Map(existingFrozenRefDefMap);
        frozenRefDefMap.set(normalized, rawDef);
      }
    }
    const currentActive = activeRefDefMap ?? frozenRefDefMap ?? existingFrozenRefDefMap;
    if (!currentActive.has(normalized)) {
      activeRefDefMap ??= new Map(frozenRefDefMap ?? existingFrozenRefDefMap);
      activeRefDefMap.set(normalized, rawDef);
    }
  };

  let offset = baseOffset;
  let frozenEndOffset = baseOffset;
  let frozenUnclosedDollarMeta = existingUnclosedDollarMeta;

  for (let i = 0; i < groups.length; i += 1) {
    const group = groups[i]!;
    const raw = logicalSlices[i]!;
    const startOffset = offset;
    const endOffset = startOffset + raw.length;
    offset = endOffset;

    const isLast = i === groups.length - 1;
    const frozen = i < localFrozenCount;
    if (frozen) {
      frozenEndOffset = endOffset;
      if (frozenUnclosedDollarMeta === undefined) {
        const metaFenceLen = findUnclosedMultiwordDollarMetaFenceLen(group.tokens);
        if (metaFenceLen !== null) {
          frozenUnclosedDollarMeta = { blockIndex: existingBlocks.length + i, fenceLen: metaFenceLen };
        }
      }
    }

    const nonSpaceTokens = group.tokens.filter((token) => token.type !== 'space');
    if (nonSpaceTokens.length === 1 && nonSpaceTokens[0]!.type === 'def') {
      const def = nonSpaceTokens[0]! as Tokens.Def;
      if (isValidCommonMarkDef(def)) {
        const trimmedEnd = raw.replace(/[ \t\r\n]+$/, '');
        const hasTrailingNewline = raw.includes('\n', trimmedEnd.length);
        const complete = !isLast || !streaming || hasTrailingNewline;
        if (complete) recordRefDef(def.tag, trimmedEnd, frozen);
        else hasPendingRefDefAtEof = true;
      }
    } else if (nonSpaceTokens.length > 1 && nonSpaceTokens.some((token) => token.type === 'def')) {
      return makeWholeDocumentState(text, lexTokensFn, baseOffset === 0 ? tokens : undefined);
    }

    const openFence = isLast ? detectTrailingOpenFence(group.tokens, raw, streaming) : undefined;
    const prevCandidate = previousMutableBlocks[i];
    if (
      prevCandidate !== undefined &&
      prevCandidate.startOffset === startOffset &&
      prevCandidate.endOffset === endOffset &&
      prevCandidate.raw === raw &&
      prevCandidate.frozen === frozen &&
      sameOpenFence(prevCandidate.openFence, openFence)
    ) {
      blocks.push(prevCandidate);
    } else {
      blocks.push(makeBlockFromTokens(group.tokens, raw, startOffset, endOffset, frozen, openFence, streaming, isLast));
    }
  }

  const nextFrozenRefDefMap = frozenRefDefMap ?? existingFrozenRefDefMap;
  return {
    text,
    blocks,
    refDefMap: activeRefDefMap ?? nextFrozenRefDefMap,
    frozenRefDefMap: nextFrozenRefDefMap,
    hasPendingRefDefAtEof,
    wholeDocument: false,
    frozenEndOffset,
    frozenCount: existingBlocks.length + localFrozenCount,
    ...(frozenUnclosedDollarMeta !== undefined ? { frozenUnclosedDollarMeta } : {}),
  };
}

function settleTrailingTableState(
  previous: StreamingDocumentState,
  tail: StreamingBlock,
): StreamingDocumentState {
  const table = tail.table!;
  const settledRows =
    table.frozenRowCount === table.rows.length
      ? table.rows
      : table.rows.map((row) => (row.frozen ? row : { ...row, frozen: true }));
  const settledTable: StreamingTableState = {
    ...table,
    rows: settledRows,
    frozenRowCount: settledRows.length,
    frozenBodyEndOffset: tail.endOffset,
    closed: true,
  };
  const updatedTail: StreamingBlock = {
    ...tail,
    table: settledTable,
  };
  return {
    ...previous,
    blocks: [...previous.blocks.slice(0, -1), updatedTail],
  };
}

/**
 * O(suffix) incremental row freezer for a growing top-level GFM table.
 * Scans only newly arrived bytes after `table.frozenBodyEndOffset` instead of
 * re-lexing the entire table with `marked`.
 */
function advanceStreamingTableBlock(
  previous: StreamingDocumentState,
  tail: StreamingBlock,
  text: string,
  streaming: boolean,
  lexTokensFn: LexMarkdownTokensFn | null | undefined,
): StreamingDocumentState | null {
  const table = tail.table;
  if (table === undefined || table.closed) return null;

  const colCount = table.headers.length;
  const nextRows: StreamingTableRow[] =
    table.frozenRowCount === table.rows.length
      ? [...table.rows]
      : table.rows.slice(0, table.frozenRowCount);

  let frozenRowCount = table.frozenRowCount;
  let frozenBodyEndOffset = table.frozenBodyEndOffset;
  let tableEndOffset = table.tableEndOffset;
  let hasMath = tail.hasMath;
  let refLabelsSet: Set<string> | null = null;
  let closedAtOffset: number | null = null;

  let pos = table.frozenBodyEndOffset;
  const len = text.length;

  while (pos < len) {
    const nl = text.indexOf('\n', pos);
    const hasNewline = nl !== -1;
    const lineEnd = hasNewline ? nl : len;
    const contentEnd = lineEnd > pos && text.codePointAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
    const line = text.slice(pos, contentEnd);

    if (hasNewline) {
      if (line.trim() === '' || isTableInterruptingLine(line)) {
        closedAtOffset = pos;
        break;
      }
      if (hasTableBailoutSyntax(line)) {
        return null;
      }
      nextRows.push({
        index: nextRows.length,
        rawLine: line,
        cells: splitGfmTableCells(line, colCount),
        startOffset: pos,
        endOffset: contentEnd,
        frozen: true,
      });
      frozenRowCount = nextRows.length;
      frozenBodyEndOffset = nl + 1;
      tableEndOffset = contentEnd;
      if (!hasMath && hasMathSyntax(line)) hasMath = true;
      if (line.includes('[')) {
        refLabelsSet ??= new Set(tail.potentialRefLabels);
        extractLinePotentialRefLabels(line, refLabelsSet);
      }
      pos = nl + 1;
      continue;
    }

    // Trailing partial line without newline at EOF.
    if (line === '') break;
    if (hasTableBailoutSyntax(line)) return null;
    if (isTableInterruptingLine(line)) {
      if (!streaming) {
        closedAtOffset = pos;
        break;
      }
      // A line starting a block construct right after a newline terminates the table immediately.
      closedAtOffset = pos;
      break;
    }
    if (line.trim() === '') {
      if (!streaming) closedAtOffset = pos;
      break;
    }

    const rowFrozen = !streaming;
    nextRows.push({
      index: nextRows.length,
      rawLine: line,
      cells: splitGfmTableCells(line, colCount),
      startOffset: pos,
      endOffset: contentEnd,
      frozen: rowFrozen,
    });
    tableEndOffset = contentEnd;
    if (rowFrozen) {
      frozenRowCount = nextRows.length;
      frozenBodyEndOffset = contentEnd;
    }
    if (!hasMath && hasMathSyntax(line)) hasMath = true;
    if (line.includes('[')) {
      refLabelsSet ??= new Set(tail.potentialRefLabels);
      extractLinePotentialRefLabels(line, refLabelsSet);
    }
    break;
  }

  const nextPotentialRefLabels = refLabelsSet === null ? tail.potentialRefLabels : [...refLabelsSet];

  if (closedAtOffset !== null) {
    // The table cleanly ended at `closedAtOffset`: freeze it and any preceding
    // mutable sibling without re-lexing the table, then partition only the remainder.
    if (previous.hasPendingRefDefAtEof) return null;
    if (
      previous.frozenUnclosedDollarMeta === undefined &&
      previous.blocks.length - 1 > previous.frozenCount &&
      previous.blocks.slice(previous.frozenCount, -1).some((block) => block.raw.includes('$$'))
    ) {
      return null;
    }
    const precedingBlocks = previous.blocks.slice(0, -1).map((block) =>
      block.frozen ? block : { ...block, frozen: true },
    );
    const frozenTableBlock: StreamingBlock = {
      ...tail,
      raw: text.slice(tail.startOffset, closedAtOffset),
      endOffset: closedAtOffset,
      frozen: true,
      hasMath,
      potentialRefLabels: nextPotentialRefLabels,
      table: {
        ...table,
        rows: nextRows,
        frozenRowCount,
        frozenBodyEndOffset: closedAtOffset,
        tableEndOffset,
        closed: true,
      },
    };
    const nextFrozenBlocks = [...precedingBlocks, frozenTableBlock];
    const nextFrozenRefDefMap = previous.refDefMap;
    return partitionSuffix(
      text,
      closedAtOffset,
      streaming,
      nextFrozenBlocks,
      [],
      nextFrozenRefDefMap,
      lexTokensFn,
      previous.frozenUnclosedDollarMeta,
    );
  }

  const nextTable: StreamingTableState = {
    ...table,
    rows: nextRows,
    frozenRowCount,
    frozenBodyEndOffset,
    tableEndOffset,
    closed: !streaming,
  };
  const updatedTail: StreamingBlock = {
    ...tail,
    raw: text.slice(tail.startOffset),
    endOffset: len,
    hasMath,
    potentialRefLabels: nextPotentialRefLabels,
    table: nextTable,
  };
  return {
    ...previous,
    text,
    blocks: [...previous.blocks.slice(0, -1), updatedTail],
  };
}

/**
 * Incrementally project `text` into stable frozen prefix blocks + a mutable tail.
 */
export function projectStreamingDocument(
  previous: StreamingDocumentState | null,
  text: string,
  streaming: boolean,
  lexTokensFn: LexMarkdownTokensFn | null | undefined = getStreamdownRuntime()?.lexMarkdownTokens,
): StreamingDocumentState {
  if (text === '') {
    if (previous !== null && previous.text === '') return previous;
    return {
      text: '',
      blocks: [],
      refDefMap: EMPTY_REF_DEF_MAP,
      frozenRefDefMap: EMPTY_REF_DEF_MAP,
      hasPendingRefDefAtEof: false,
      wholeDocument: false,
      frozenEndOffset: 0,
      frozenCount: 0,
    };
  }

  const hasParser = lexTokensFn !== null && lexTokensFn !== undefined;
  const effectivePrevious =
    previous !== null && previous.awaitingParser === true && hasParser
      ? null
      : previous;

  if (effectivePrevious !== null && effectivePrevious.text === text) {
    if (!streaming) {
      const tail = effectivePrevious.blocks.at(-1);
      if (tail !== undefined && !tail.frozen && tail.table !== undefined && !tail.table.closed && !effectivePrevious.hasPendingRefDefAtEof) {
        return settleTrailingTableState(effectivePrevious, tail);
      }
    }
    if (!effectivePrevious.hasPendingRefDefAtEof || streaming) return effectivePrevious;
    return partitionSuffix(
      text,
      effectivePrevious.frozenEndOffset,
      false,
      effectivePrevious.blocks.slice(0, effectivePrevious.frozenCount),
      effectivePrevious.blocks.slice(effectivePrevious.frozenCount),
      effectivePrevious.frozenRefDefMap,
      lexTokensFn,
      effectivePrevious.frozenUnclosedDollarMeta,
    );
  }

  if (effectivePrevious !== null && text.startsWith(effectivePrevious.text)) {
    if (effectivePrevious.wholeDocument) return makeWholeDocumentState(text, lexTokensFn);

    const suffix = text.slice(effectivePrevious.text.length);
    const tail = effectivePrevious.blocks.at(-1);
    // O(suffix) fast path while appending inside an unclosed top-level code fence.
    if (tail !== undefined && !tail.frozen && tail.openFence !== undefined) {
      const marker = tail.openFence.char.repeat(tail.openFence.length);
      const lastLineStart = tail.raw.lastIndexOf('\n') + 1;
      const seam = tail.raw.slice(lastLineStart) + suffix;
      if (!seam.includes(marker)) {
        const nextRaw = tail.raw + suffix;
        const updatedTail: StreamingBlock = {
          ...tail,
          raw: nextRaw,
          hasMath: tail.raw.includes('\n') ? tail.hasMath : MATH_FENCE_RE.test(nextRaw),
          endOffset: text.length,
        };
        return {
          ...effectivePrevious,
          text,
          blocks: [...effectivePrevious.blocks.slice(0, -1), updatedTail],
        };
      }
    }

    // O(suffix) fast path while appending rows to a top-level GFM table.
    if (tail !== undefined && !tail.frozen && tail.table !== undefined && !tail.table.closed) {
      const advanced = advanceStreamingTableBlock(effectivePrevious, tail, text, streaming, lexTokensFn);
      if (advanced !== null) return advanced;
    }

    const pendingMeta = effectivePrevious.frozenUnclosedDollarMeta;
    if (pendingMeta !== undefined) {
      const seamStart = Math.max(0, effectivePrevious.text.lastIndexOf('\n', effectivePrevious.text.length - 1) + 1);
      if (hasStandaloneDollarCloseInText(text.slice(seamStart), pendingMeta.fenceLen)) {
        const rewindIndex = effectivePrevious.frozenRefDefMap.size > 0 ? 0 : pendingMeta.blockIndex;
        const prefixBlocks = effectivePrevious.blocks.slice(0, rewindIndex);
        const rewindOffset = rewindIndex === 0 ? 0 : prefixBlocks[rewindIndex - 1]!.endOffset;
        const rewindRefDefMap = rewindIndex === 0 ? EMPTY_REF_DEF_MAP : effectivePrevious.frozenRefDefMap;
        return partitionSuffix(
          text,
          rewindOffset,
          streaming,
          prefixBlocks,
          [],
          rewindRefDefMap,
          lexTokensFn,
        );
      }
    }

    return partitionSuffix(
      text,
      effectivePrevious.frozenEndOffset,
      streaming,
      effectivePrevious.blocks.slice(0, effectivePrevious.frozenCount),
      effectivePrevious.blocks.slice(effectivePrevious.frozenCount),
      effectivePrevious.frozenRefDefMap,
      lexTokensFn,
      pendingMeta,
    );
  }

  return partitionSuffix(text, 0, streaming, [], [], EMPTY_REF_DEF_MAP, lexTokensFn);
}
