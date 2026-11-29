import { isNetworkHostTarget, normalizeNetworkHostHref } from '@kiki/session-core/composer/media';

export interface MdastNodeLike {
  type?: string;
  position?: { start?: { offset?: number }; end?: { offset?: number } };
  url?: string;
  open?: string;
  close?: string;
  value?: string;
  children?: MdastNodeLike[];
}

const BARE_SCHEME_URL_RE = /(?:https?|wss?|ftp):\/\/[^\s<>"'`，。；：！？、（）【】「」『』〈〉《》“”‘’]+/giu;
const BARE_HOST_TOKEN_RE = /(?<![A-Za-z0-9_@./\\:=-])((?:\[[0-9a-fA-F:]+\](?::\d{1,5})?|[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?(?::\d{1,5})?)(?:\/[^\s<>"'`，。；：！？、（）【】「」『』〈〉《》“”‘’]*)?)/gu;
const BARE_LOCALHOST_ONLY_RE = /^localhost$/iu;
const BARE_IPV4_ONLY_RE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/u;
const RESERVED_PROSE_ONLY_TLDS = new Set(['test', 'example', 'invalid']);

function canParseUrl(url: string): boolean {
  if (typeof URL.canParse === 'function') return URL.canParse(url);
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
}

export function trimTrailingUrlPunctuation(raw: string): string {
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1]!;
    if (/[.,;:!?*_~]/.test(ch)) {
      end -= 1;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      const open = ch === ')' ? '(' : ch === ']' ? '[' : '{';
      let openCount = 0;
      let closeCount = 0;
      for (let i = 0; i < end; i += 1) {
        if (raw[i] === open) openCount += 1;
        else if (raw[i] === ch) closeCount += 1;
      }
      if (closeCount > openCount) {
        end -= 1;
        continue;
      }
    }
    break;
  }
  return raw.slice(0, end);
}

interface BareUrlMatch {
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly href: string;
}

function isAutolinkableBareHost(candidate: string): boolean {
  if (BARE_LOCALHOST_ONLY_RE.test(candidate) || BARE_IPV4_ONLY_RE.test(candidate)) return false;
  if (!isNetworkHostTarget(candidate)) return false;
  if (!candidate.includes('/') && !candidate.includes(':') && !/^www\./i.test(candidate)) {
    const dot = candidate.lastIndexOf('.');
    const tld = dot >= 0 ? candidate.slice(dot + 1).toLowerCase() : '';
    if (RESERVED_PROSE_ONLY_TLDS.has(tld)) return false;
  }
  return true;
}

function scanBareHostTokens(segment: string, baseOffset: number, out: BareUrlMatch[]): void {
  if (!segment.includes('.') && !segment.includes('[') && !segment.toLowerCase().includes('localhost')) return;
  for (const match of segment.matchAll(BARE_HOST_TOKEN_RE)) {
    const raw = match[1]!;
    const candidate = trimTrailingUrlPunctuation(raw);
    if (candidate === '' || !isAutolinkableBareHost(candidate)) continue;
    const href = normalizeNetworkHostHref(candidate);
    if (!canParseUrl(href)) continue;
    const start = baseOffset + (match.index ?? 0);
    out.push({ start, end: start + candidate.length, text: candidate, href });
  }
}

export function findBareUrlsInText(text: string): BareUrlMatch[] {
  if (!text.includes('.') && !text.includes('://') && !text.includes('[') && !text.toLowerCase().includes('localhost')) {
    return [];
  }
  const matches: BareUrlMatch[] = [];
  let cursor = 0;
  for (const match of text.matchAll(BARE_SCHEME_URL_RE)) {
    const matchStart = match.index ?? 0;
    if (matchStart > cursor) {
      scanBareHostTokens(text.slice(cursor, matchStart), cursor, matches);
    }
    const raw = match[0];
    const candidate = trimTrailingUrlPunctuation(raw);
    if (candidate !== '' && canParseUrl(candidate)) {
      matches.push({ start: matchStart, end: matchStart + candidate.length, text: candidate, href: candidate });
    }
    cursor = matchStart + raw.length;
  }
  if (cursor < text.length) {
    scanBareHostTokens(text.slice(cursor), cursor, matches);
  }
  return matches;
}

export function hasBareNetworkHostHint(text: string): boolean {
  return findBareUrlsInText(text).length > 0;
}

/**
 * Autolink bare URLs and unambiguous network hosts that GFM missed (e.g.
 * CJK-prefixed `见https://...`, `wss://...`, `nav.zjuam.art`, `127.0.0.1:8080`,
 * `localhost:5173`), and normalize bare host link targets like `[docs](example.com/guide.md)`
 * so they survive `rehype-sanitize` and open externally instead of as local files.
 */
export function remarkBareUrlAutolinks() {
  return (tree: MdastNodeLike) => {
    const visit = (node: MdastNodeLike): void => {
      if (node.type === 'link' && typeof node.url === 'string') {
        if (isNetworkHostTarget(node.url)) {
          node.url = normalizeNetworkHostHref(node.url);
        }
        return;
      }
      if (node.type === 'code' || node.type === 'inlineCode' || node.type === 'html') return;
      if (node.children === undefined) return;
      node.children = node.children.flatMap((child): MdastNodeLike[] => {
        if (child.type !== 'text' || child.value === undefined) {
          visit(child);
          return [child];
        }
        const value = child.value;
        const found = findBareUrlsInText(value);
        if (found.length === 0) return [child];
        const nodes: MdastNodeLike[] = [];
        let offset = 0;
        for (const item of found) {
          if (item.start > offset) {
            nodes.push({ type: 'text', value: value.slice(offset, item.start) });
          }
          nodes.push({
            type: 'link',
            url: item.href,
            children: [{ type: 'text', value: item.text }],
          });
          offset = item.end;
        }
        if (offset < value.length) {
          nodes.push({ type: 'text', value: value.slice(offset) });
        }
        return nodes;
      });
    };
    visit(tree);
  };
}

/**
 * Preserve single-newline (`Shift+Enter`) soft breaks inside chat paragraphs
 * as `<br />`, without touching fenced code blocks, inline code, or block margins.
 */
export function remarkSoftBreaks() {
  return (tree: MdastNodeLike) => {
    const visit = (node: MdastNodeLike): void => {
      if (node.type === 'code' || node.type === 'inlineCode' || node.type === 'html') return;
      if (node.children === undefined) return;
      node.children = node.children.flatMap((child): MdastNodeLike[] => {
        if (child.type !== 'text' || child.value === undefined || !child.value.includes('\n')) {
          visit(child);
          return [child];
        }
        const parts = child.value.split(/\r?\n/u);
        const nodes: MdastNodeLike[] = [];
        for (let i = 0; i < parts.length; i += 1) {
          if (i > 0) nodes.push({ type: 'break' });
          const segment = parts[i]!;
          if (segment !== '') nodes.push({ type: 'text', value: segment });
        }
        return nodes;
      });
    };
    visit(tree);
  };
}
