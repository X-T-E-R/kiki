import {
  enrichDownsampledToolMedia,
  extractToolOutputMedia,
  resolveFileReference,
  toolResultMedia,
  unwrapFileLinkTarget,
  type MediaRef,
} from '@kiki/session-core/composer/media';
import type { Block, ToolBlock } from '@kiki/session-core/session';
import { parseDaemonFileRefFileId, parseMediaBlobRef } from '@kiki/transcript';

import { safeImagePreviewName } from './imagePreviewName';
import { artifactToMediaRef, readMediaJobResult, visibleArtifacts } from './media/mediaJobParser';
import {
  attachmentReceiptKind,
  messageMediaKind,
  messageMediaRef,
  trustedAttachmentOrigin,
  withheldKinds,
} from './message/messageMedia';

export interface GalleryImage {
  readonly id: string;
  readonly agentId: string;
  readonly order: readonly number[];
  /** The emitting block and media slot; the same bytes in another call are another occurrence. */
  readonly occurrenceId?: string;
  readonly blockId?: string;
  readonly item: MediaRef;
}

export function galleryOccurrenceId(blockId: string | undefined, index: number, lane = 1): string | undefined {
  return blockId === undefined ? undefined : JSON.stringify([blockId, lane, index]);
}

export function galleryImageId(item: MediaRef, agentId: string): string | undefined {
  if (item.blobHash !== undefined) return `${agentId}:blob:${item.blobHash}`;
  if (item.fileId !== undefined) return `${agentId}:file:${item.fileId}`;
  if (item.path !== undefined) return `${agentId}:path:${item.path}`;
  if (item.url !== undefined) return `${agentId}:url:${item.url}`;
  return undefined;
}

export function canonicalGalleryItem(item: MediaRef, agentId: string): MediaRef {
  const isImage = item.kind === 'image' || item.mime?.startsWith('image/') === true;
  const normalized: MediaRef = isImage && item.kind !== 'image' ? { ...item, kind: 'image' } : item;
  return normalized.blobHash === undefined ? normalized : {
    ...normalized,
    path: undefined,
    fileId: normalized.fileId ?? `blobref:${agentId}:${normalized.blobHash}`,
  };
}

function parseFileUriPath(target: string): string | undefined {
  if (!/^file:\/\//i.test(target)) return undefined;
  try {
    const url = new URL(target);
    let path = decodeURIComponent(url.pathname);
    if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
    if (url.hostname !== '' && url.hostname !== 'localhost') path = `//${url.hostname}${path}`;
    return path === '' ? undefined : path;
  } catch {
    return undefined;
  }
}

function normalizePath(p: string): string {
  return p.replaceAll('\\', '/');
}

export function matchesMediaRef(item: MediaRef, rawTarget: string): boolean {
  if (item.kind !== 'image') return false;

  const unwrapped = unwrapFileLinkTarget(rawTarget) ?? rawTarget;
  const target = unwrapped.trim();
  if (target === '') return false;

  if (item.fileId !== undefined) {
    const daemonFileId = parseDaemonFileRefFileId(target);
    if (daemonFileId !== undefined && daemonFileId === item.fileId) return true;
    if (target === item.fileId || target === `kimi-file://${item.fileId}`) return true;
  }

  if (item.blobHash !== undefined) {
    const blobref = parseMediaBlobRef(target);
    if (blobref !== undefined && blobref.hash === item.blobHash) return true;
    if (target === item.blobHash) return true;
  }

  if (item.detail?.attachmentId !== undefined) {
    if (target === item.detail.attachmentId || target === `attachment://${item.detail.attachmentId}`) {
      return true;
    }
  }

  if (item.url !== undefined && target === item.url) {
    return true;
  }

  if (item.path !== undefined) {
    const normItemPath = normalizePath(item.path);
    const fileUriPath = parseFileUriPath(target);
    const candidatePath = fileUriPath !== undefined ? normalizePath(fileUriPath) : normalizePath(target);
    if (candidatePath === normItemPath) return true;
  }

  return false;
}

export interface MarkdownImageEntry {
  readonly offset: number;
  readonly rawTarget: string;
  readonly item: MediaRef;
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const REF_DEF_LINE_RE = /^ {0,3}\[([^\]\n]+)\]:[ \t]*(?:<([^>\n]+)>|([^\s\n]+))/;
const IMG_SRC_ATTR_RE = /\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))/i;
const IMG_ALT_ATTR_RE = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;
const BROWSER_URL_RE = /^(?:https?:\/\/|data:|blob:)/i;
const BLANK_LINE_RE = /^[ \t]*$/;
const NON_PARAGRAPH_SINGLE_LINE_RE = /^ {0,3}(?:#{1,6}(?:[ \t]|$)|(?:[-*_][ \t]*){3,}$|<!--)/;

function stripBlockquotePrefix(line: string): { readonly quoteDepth: number; readonly rest: string } {
  let index = 0;
  let quoteDepth = 0;
  while (index < line.length) {
    let spaces = 0;
    while (index + spaces < line.length && line[index + spaces] === ' ' && spaces < 3) spaces += 1;
    if (line[index + spaces] !== '>') break;
    index += spaces + 1;
    if (line[index] === ' ') index += 1;
    quoteDepth += 1;
  }
  return { quoteDepth, rest: line.slice(index) };
}

function isIndentedCodeLine(rest: string): boolean {
  if (BLANK_LINE_RE.test(rest)) return false;
  let cols = 0;
  for (let idx = 0; idx < rest.length; idx += 1) {
    const ch = rest[idx]!;
    if (ch === ' ') {
      cols += 1;
    } else if (ch === '\t') {
      cols += 4 - (cols % 4);
    } else {
      return cols >= 4;
    }
    if (cols >= 4) return true;
  }
  return false;
}

function htmlCommentEnd(text: string, start: number): number {
  if (text.startsWith('<!-->', start)) return start + 5;
  if (text.startsWith('<!--->', start)) return start + 6;
  const close = text.indexOf('-->', start + 4);
  return close === -1 ? -1 : close + 3;
}

function normalizeMarkdownRefLabel(label: string): string {
  return label.replaceAll(/[\t\n\r ]+/g, ' ').trim().toLowerCase();
}

function collectMarkdownRefDefs(text: string): ReadonlyMap<string, string> {
  if (!text.includes(']:')) return new Map();
  const defs = new Map<string, string>();
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  let fenceQuoteDepth = 0;
  let canStartIndentedCode = true;
  let inIndentedCode = false;
  let inHtmlComment = false;
  let pos = 0;
  const len = text.length;
  while (pos < len) {
    let lineEnd = text.indexOf('\n', pos);
    if (lineEnd === -1) lineEnd = len;
    const contentEnd = lineEnd > pos && text.codePointAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
    const line = text.slice(pos, contentEnd);
    pos = lineEnd < len ? lineEnd + 1 : len;

    if (inHtmlComment) {
      if (line.includes('-->')) {
        inHtmlComment = false;
        canStartIndentedCode = true;
      }
      continue;
    }

    const { quoteDepth, rest } = stripBlockquotePrefix(line);
    if (fenceChar !== null) {
      if (fenceQuoteDepth > 0 && quoteDepth < fenceQuoteDepth) {
        fenceChar = null;
        fenceLen = 0;
        fenceQuoteDepth = 0;
        canStartIndentedCode = true;
      } else {
        const close = quoteDepth === fenceQuoteDepth ? FENCE_CLOSE_RE.exec(rest) : null;
        if (close !== null && close[1]![0] === fenceChar && close[1]!.length >= fenceLen) {
          fenceChar = null;
          fenceLen = 0;
          fenceQuoteDepth = 0;
          canStartIndentedCode = true;
        }
        continue;
      }
    }

    if (BLANK_LINE_RE.test(rest)) {
      canStartIndentedCode = true;
      continue;
    }
    if ((inIndentedCode || canStartIndentedCode) && isIndentedCodeLine(rest)) {
      inIndentedCode = true;
      canStartIndentedCode = true;
      continue;
    }
    inIndentedCode = false;

    const open = FENCE_OPEN_RE.exec(rest);
    if (open !== null) {
      const marker = open[1]!;
      if (marker[0] !== '`' || !rest.slice(open[0].length).includes('`')) {
        fenceChar = marker[0] as '`' | '~';
        fenceLen = marker.length;
        fenceQuoteDepth = quoteDepth;
        continue;
      }
    }

    const trimmedRest = rest.trimStart();
    if (trimmedRest.startsWith('<!--')) {
      const closeIndex = htmlCommentEnd(trimmedRest, 0);
      if (closeIndex === -1) {
        inHtmlComment = true;
        continue;
      }
      canStartIndentedCode = true;
      if (closeIndex >= trimmedRest.length) continue;
    }

    canStartIndentedCode = NON_PARAGRAPH_SINGLE_LINE_RE.test(rest);
    const match = REF_DEF_LINE_RE.exec(rest);
    if (match !== null) {
      const label = normalizeMarkdownRefLabel(match[1]!);
      const dest = (match[2] ?? match[3] ?? '').trim();
      if (label !== '' && dest !== '' && !defs.has(label)) {
        defs.set(label, dest);
      }
    }
  }
  return defs;
}

function markdownTargetToMediaRef(rawDest: string, alt: string | undefined, cwd: string | undefined): MediaRef | undefined {
  const unwrapped = unwrapFileLinkTarget(rawDest) ?? rawDest;
  const target = unwrapped.trim();
  if (target === '') return undefined;
  const fileId = parseDaemonFileRefFileId(target);
  if (fileId !== undefined) return { kind: 'image', fileId };
  const path = resolveFileReference(target.split(/[?#]/, 1)[0]!, cwd)?.path;
  if (path !== undefined) {
    return { kind: 'image', path, name: safeImagePreviewName({ path }) };
  }
  if (BROWSER_URL_RE.test(target)) {
    return { kind: 'image', url: target, name: safeImagePreviewName({ name: alt }) };
  }
  return undefined;
}

function parseInlineDestination(text: string, openParenIndex: number): { readonly dest: string; readonly endIndex: number } | undefined {
  let i = openParenIndex + 1;
  const len = text.length;
  while (i < len && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r')) i += 1;
  if (i >= len) return undefined;
  let dest = '';
  if (text[i] === '<') {
    i += 1;
    const start = i;
    while (i < len && text[i] !== '>' && text[i] !== '\n') {
      if (text[i] === '\\' && i + 1 < len) i += 2;
      else i += 1;
    }
    if (i >= len || text[i] !== '>') return undefined;
    dest = text.slice(start, i);
    i += 1;
  } else {
    const start = i;
    let parenDepth = 0;
    while (i < len) {
      const ch = text[i]!;
      if (ch === '\\' && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') break;
      if (ch === '(') {
        parenDepth += 1;
      } else if (ch === ')') {
        if (parenDepth === 0) break;
        parenDepth -= 1;
      }
      i += 1;
    }
    dest = text.slice(start, i);
  }
  while (i < len && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r')) i += 1;
  if (i < len && (text[i] === '"' || text[i] === '\'' || text[i] === '(')) {
    const closeQuote = text[i] === '(' ? ')' : text[i]!;
    i += 1;
    while (i < len && text[i] !== closeQuote) {
      if (text[i] === '\\' && i + 1 < len) i += 2;
      else i += 1;
    }
    if (i >= len) return undefined;
    i += 1;
    while (i < len && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r')) i += 1;
  }
  if (i >= len || text[i] !== ')') return undefined;
  return { dest, endIndex: i + 1 };
}

/**
 * Lightweight, code-fence- and inline-code-safe scanner that extracts Markdown
 * and HTML `<img>` references with exact verbatim character offsets matching
 * remark's `node.position.start.offset`.
 */
export function extractMarkdownImageEntries(text: string, cwd?: string): MarkdownImageEntry[] {
  if (!text.includes('![') && !/<img\b/i.test(text)) return [];
  const refDefs = collectMarkdownRefDefs(text);
  const out: MarkdownImageEntry[] = [];
  const len = text.length;
  let i = 0;
  let atLineStart = true;
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  let fenceQuoteDepth = 0;
  let canStartIndentedCode = true;
  let inIndentedCode = false;

  while (i < len) {
    if (atLineStart) {
      let lineEnd = text.indexOf('\n', i);
      if (lineEnd === -1) lineEnd = len;
      const contentEnd = lineEnd > i && text.codePointAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
      const line = text.slice(i, contentEnd);
      const { quoteDepth, rest } = stripBlockquotePrefix(line);
      if (fenceChar !== null) {
        if (fenceQuoteDepth > 0 && quoteDepth < fenceQuoteDepth) {
          fenceChar = null;
          fenceLen = 0;
          fenceQuoteDepth = 0;
          canStartIndentedCode = true;
        } else {
          const close = quoteDepth === fenceQuoteDepth ? FENCE_CLOSE_RE.exec(rest) : null;
          if (close !== null && close[1]![0] === fenceChar && close[1]!.length >= fenceLen) {
            fenceChar = null;
            fenceLen = 0;
            fenceQuoteDepth = 0;
            canStartIndentedCode = true;
          }
          i = lineEnd < len ? lineEnd + 1 : len;
          atLineStart = true;
          continue;
        }
      }
      if (BLANK_LINE_RE.test(rest)) {
        canStartIndentedCode = true;
        i = lineEnd < len ? lineEnd + 1 : len;
        atLineStart = true;
        continue;
      }
      if ((inIndentedCode || canStartIndentedCode) && isIndentedCodeLine(rest)) {
        inIndentedCode = true;
        canStartIndentedCode = true;
        i = lineEnd < len ? lineEnd + 1 : len;
        atLineStart = true;
        continue;
      }
      inIndentedCode = false;
      const open = FENCE_OPEN_RE.exec(rest);
      if (open !== null) {
        const marker = open[1]!;
        if (marker[0] !== '`' || !rest.slice(open[0].length).includes('`')) {
          fenceChar = marker[0] as '`' | '~';
          fenceLen = marker.length;
          fenceQuoteDepth = quoteDepth;
          i = lineEnd < len ? lineEnd + 1 : len;
          atLineStart = true;
          continue;
        }
      }
      const trimmedRest = rest.trimStart();
      if (trimmedRest.startsWith('<!--')) {
        const commentStart = i + (line.length - rest.length) + (rest.length - trimmedRest.length);
        const commentEnd = htmlCommentEnd(text, commentStart);
        if (commentEnd === -1) break;
        canStartIndentedCode = true;
        i = commentEnd;
        atLineStart = false;
        continue;
      }
      canStartIndentedCode = NON_PARAGRAPH_SINGLE_LINE_RE.test(rest);
      atLineStart = false;
    }

    const ch = text[i]!;
    if (ch === '\n') {
      atLineStart = true;
      i += 1;
      continue;
    }
    if (ch === '\\' && i + 1 < len) {
      i += 2;
      continue;
    }
    if (ch === '`') {
      let ticks = 1;
      while (i + ticks < len && text[i + ticks] === '`') ticks += 1;
      let search = i + ticks;
      let closed = -1;
      while (search < len) {
        const next = text.indexOf('`', search);
        if (next === -1) break;
        let run = 1;
        while (next + run < len && text[next + run] === '`') run += 1;
        if (run === ticks) {
          closed = next + run;
          break;
        }
        search = next + run;
      }
      if (closed !== -1) {
        const slice = text.slice(i, closed);
        atLineStart = slice.endsWith('\n');
        i = closed;
        continue;
      }
      i += ticks;
      continue;
    }
    if (ch === '<' && text.startsWith('<!--', i)) {
      const commentEnd = htmlCommentEnd(text, i);
      if (commentEnd !== -1) {
        i = commentEnd;
        atLineStart = false;
        continue;
      }
    }
    if (ch === '!' && i + 1 < len && text[i + 1] === '[') {
      const start = i;
      let j = i + 2;
      let depth = 1;
      while (j < len && depth > 0) {
        const c = text[j]!;
        if (c === '\\' && j + 1 < len) {
          j += 2;
          continue;
        }
        if (c === '[') depth += 1;
        else if (c === ']') depth -= 1;
        j += 1;
      }
      if (depth === 0) {
        const alt = text.slice(i + 2, j - 1);
        if (j < len && text[j] === '(') {
          const parsed = parseInlineDestination(text, j);
          if (parsed !== undefined) {
            const item = markdownTargetToMediaRef(parsed.dest, alt, cwd);
            if (item !== undefined) {
              out.push({ offset: start, rawTarget: parsed.dest, item });
            }
            i = parsed.endIndex;
            continue;
          }
        } else if (refDefs.size > 0) {
          let label: string | undefined;
          let nextPos = j;
          if (j < len && text[j] === '[') {
            const closeBracket = text.indexOf(']', j + 1);
            if (closeBracket !== -1) {
              const inner = text.slice(j + 1, closeBracket);
              label = normalizeMarkdownRefLabel(inner === '' ? alt : inner);
              nextPos = closeBracket + 1;
            }
          } else {
            label = normalizeMarkdownRefLabel(alt);
          }
          const dest = label === undefined ? undefined : refDefs.get(label);
          if (dest !== undefined) {
            const item = markdownTargetToMediaRef(dest, alt, cwd);
            if (item !== undefined) {
              out.push({ offset: start, rawTarget: dest, item });
            }
            i = nextPos;
            continue;
          }
        }
      }
      i += 2;
      continue;
    }
    if (ch === '<' && (text[i + 1] === 'i' || text[i + 1] === 'I') && /^<img(?=[\s/>])/i.test(text.slice(i, i + 6))) {
      const end = text.indexOf('>', i + 4);
      if (end !== -1) {
        const tag = text.slice(i, end + 1);
        const srcMatch = IMG_SRC_ATTR_RE.exec(tag);
        const rawSrc = srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3];
        const altMatch = IMG_ALT_ATTR_RE.exec(tag);
        const alt = altMatch?.[1] ?? altMatch?.[2] ?? altMatch?.[3];
        if (rawSrc !== undefined) {
          const item = markdownTargetToMediaRef(rawSrc, alt, cwd);
          if (item !== undefined) {
            out.push({ offset: i, rawTarget: rawSrc, item });
          }
        }
        i = end + 1;
        continue;
      }
    }
    i += 1;
  }
  return out;
}

function externalToolOutputMedia(output: unknown): readonly MediaRef[] | undefined {
  if (typeof output !== 'object' || output === null || Array.isArray(output)) return undefined;
  const value = output as Record<string, unknown>;
  if (value['kind'] !== 'external_tool_output' || value['protocol'] !== 'acp-v1') return undefined;
  return Array.isArray(value['media']) ? extractToolOutputMedia(value['media'])?.media : undefined;
}

function toolBlockPrimaryMedia(block: ToolBlock, agentId: string): readonly MediaRef[] {
  const externalMedia = externalToolOutputMedia(block.output);
  if (externalMedia !== undefined) return externalMedia;
  const outputMedia = block.output === undefined || block.output === null ? undefined : extractToolOutputMedia(block.output)?.media;
  const resultMedia = toolResultMedia(block.media, outputMedia, agentId, true, block.outputPending === true);
  return enrichDownsampledToolMedia(resultMedia, { args: block.args, note: block.note });
}

function isGalleryImageItem(item: MediaRef): boolean {
  const isImage = item.kind === 'image' || item.mime?.startsWith('image/') === true;
  return isImage && item.detail === undefined;
}

export interface BlockGalleryOptions {
  readonly cwd?: string;
  readonly sessionId?: string;
}

/** The source window, not DOM mount order, owns gallery ordering across all block types. */
export function blockGalleryImages(
  blocks: readonly Block[],
  agentId: string,
  options?: BlockGalleryOptions,
): GalleryImage[] {
  const cwd = options?.cwd;
  const sessionId = options?.sessionId;
  const out: GalleryImage[] = [];

  for (let blockIndex = 0; blockIndex < blocks.length; blockIndex += 1) {
    const block = blocks[blockIndex]!;
    const blockId = block.id;
    let inlineTargets: string[] | undefined;

    // Lane 0: inline Markdown images in document order.
    if (
      block.kind === 'assistant' ||
      block.kind === 'user' ||
      (block.kind === 'message' && block.status !== 'sending' && block.status !== 'failed' && block.status !== 'cancelled')
    ) {
      const text = block.text;
      if (typeof text === 'string' && text !== '') {
        const mdImages = extractMarkdownImageEntries(text, cwd);
        if (mdImages.length > 0) {
          inlineTargets = [];
          for (const entry of mdImages) {
            inlineTargets.push(entry.rawTarget);
            const id = galleryImageId(entry.item, agentId);
            if (id === undefined) continue;
            out.push({
              id,
              agentId,
              order: [blockIndex, 0, entry.offset],
              occurrenceId: galleryOccurrenceId(blockId, entry.offset, 0),
              blockId,
              item: canonicalGalleryItem(entry.item, agentId),
            });
          }
        }
      }
    }

    // Lane 1: primary block media attachments.
    if (block.kind === 'tool') {
      const media = toolBlockPrimaryMedia(block, agentId);
      for (let attachmentIndex = 0; attachmentIndex < media.length; attachmentIndex += 1) {
        const item = media[attachmentIndex]!;
        if (!isGalleryImageItem(item)) continue;
        const id = galleryImageId(item, agentId);
        if (id === undefined) continue;
        out.push({
          id,
          agentId,
          order: [blockIndex, 1, attachmentIndex],
          occurrenceId: galleryOccurrenceId(blockId, attachmentIndex, 1),
          blockId,
          item: canonicalGalleryItem(item, agentId),
        });
      }

      // Lane 2: media generation job artifacts rendered by MediaArtifactList.
      const job = readMediaJobResult(block.output)?.job;
      if (job !== undefined && job.artifacts.length > 0) {
        const visible = visibleArtifacts(job.artifacts);
        for (let artifactIndex = 0; artifactIndex < visible.length; artifactIndex += 1) {
          const artifact = visible[artifactIndex]!;
          if (artifact.kind !== 'image') continue;
          const item = artifactToMediaRef(artifact);
          const id = galleryImageId(item, agentId);
          if (id === undefined) continue;
          out.push({
            id,
            agentId,
            order: [blockIndex, 2, artifactIndex],
            occurrenceId: galleryOccurrenceId(blockId, artifactIndex, 2),
            blockId,
            item: canonicalGalleryItem(item, agentId),
          });
        }
      }
      continue;
    }

    if (block.kind === 'message') {
      const readable = block.sourceSessionId === undefined || sessionId === undefined || block.sourceSessionId === sessionId;
      if (readable && block.status !== 'failed' && block.status !== 'cancelled' && block.attachments.length > 0) {
        const withheld = withheldKinds(block);
        const visual = block.attachments.filter(
          (attachment) => !withheld.has(attachmentReceiptKind(attachment)) &&
            (messageMediaKind(attachment) === 'image' || messageMediaKind(attachment) === 'video'),
        );
        for (let visualIndex = 0; visualIndex < visual.length; visualIndex += 1) {
          const attachment = visual[visualIndex]!;
          if (messageMediaKind(attachment) !== 'image') continue;
          const item = messageMediaRef(attachment, 'image', undefined, trustedAttachmentOrigin(attachment));
          const id = galleryImageId(item, agentId);
          if (id === undefined) continue;
          out.push({
            id,
            agentId,
            order: [blockIndex, 1, visualIndex],
            occurrenceId: galleryOccurrenceId(blockId, visualIndex, 1),
            blockId,
            item: canonicalGalleryItem(item, agentId),
          });
        }
      }
      continue;
    }

    if ('media' in block && block.media !== undefined) {
      const remainingInlineTargets = block.kind === 'assistant' && inlineTargets !== undefined ? [...inlineTargets] : undefined;
      for (let attachmentIndex = 0; attachmentIndex < block.media.length; attachmentIndex += 1) {
        const item = block.media[attachmentIndex]!;
        if (remainingInlineTargets !== undefined && item.kind === 'image') {
          const matchIndex = remainingInlineTargets.findIndex((target) => matchesMediaRef(item, target));
          if (matchIndex >= 0) {
            remainingInlineTargets.splice(matchIndex, 1);
            continue;
          }
        }
        if (!isGalleryImageItem(item)) continue;
        const id = galleryImageId(item, agentId);
        if (id === undefined) continue;
        out.push({
          id,
          agentId,
          order: [blockIndex, 1, attachmentIndex],
          occurrenceId: galleryOccurrenceId(blockId, attachmentIndex, 1),
          blockId,
          item: canonicalGalleryItem(item, agentId),
        });
      }
    }
  }

  return out;
}

export function orderedGalleryImages(images: readonly GalleryImage[], agentId: string): GalleryImage[] {
  const sorted = images.filter((image) => image.agentId === agentId).toSorted((a, b) => {
    for (let index = 0; index < Math.max(a.order.length, b.order.length); index += 1) {
      const difference = (a.order[index] ?? 0) - (b.order[index] ?? 0);
      if (difference !== 0) return difference;
    }
    return a.id.localeCompare(b.id);
  });
  const seen = new Set<string>();
  return sorted.filter(({ id, occurrenceId }) => {
    const key = occurrenceId ?? id;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export interface ResolveGalleryImagesInput {
  readonly blocks?: readonly Block[];
  readonly registered: readonly GalleryImage[];
  readonly agentId: string;
  readonly targetItem?: MediaRef;
  readonly cwd?: string;
  readonly sessionId?: string;
  readonly isAllowedRemoteUrl?: (url: string | undefined, approved: ReadonlySet<string>) => boolean;
}

/**
 * Resolve the canonical ordered lightbox gallery for `agentId`.
 *
 * Whenever live `blocks` are known for `agentId`, every registered entry's
 * `order[0]` is re-projected from `blockId -> currentBlockIndex`, entries whose
 * `blockId` left `blocks` (or came from outside the timeline) are pruned, and
 * canonical block entries are merged with mounted registrations without stale
 * mount-time indices ever shadowing or jumping ahead of fresh entries.
 */
export function resolveGalleryImages({
  blocks,
  registered,
  agentId,
  targetItem,
  cwd,
  sessionId,
  isAllowedRemoteUrl,
}: ResolveGalleryImagesInput): GalleryImage[] {
  const agentRegistered = registered.filter((entry) => entry.agentId === agentId);
  let entries: GalleryImage[];

  if (blocks !== undefined) {
    const blockOrder = new Map<string, number>();
    for (let index = 0; index < blocks.length; index += 1) {
      const id = blocks[index]!.id;
      if (id !== undefined && !blockOrder.has(id)) blockOrder.set(id, index);
    }

    const reprojected: GalleryImage[] = [];
    const approved = new Set<string>();
    for (const entry of agentRegistered) {
      if (entry.blockId === undefined) continue;
      const liveIndex = blockOrder.get(entry.blockId);
      if (liveIndex === undefined) continue;
      if (entry.item.url !== undefined) approved.add(entry.item.url);
      reprojected.push(
        entry.order[0] === liveIndex
          ? entry
          : { ...entry, order: [liveIndex, ...entry.order.slice(1)] },
      );
    }

    const source = blockGalleryImages(blocks, agentId, { cwd, sessionId }).filter(
      (entry) => isAllowedRemoteUrl === undefined || isAllowedRemoteUrl(entry.item.url, approved),
    );

    // If math normalization shifted a mounted Markdown image's offset slightly
    // relative to the verbatim text scan, pair that registered lane-0 entry with
    // the unmatched source lane-0 entry of the same `(blockId, id)` so the image
    // appears once and clicking the rendered thumbnail opens its exact occurrenceId.
    const sourceOccurrenceIds = new Set(source.map((entry) => entry.occurrenceId).filter((id): id is string => id !== undefined));
    const regOccurrenceIds = new Set(reprojected.map((entry) => entry.occurrenceId).filter((id): id is string => id !== undefined));
    const shiftedRegCounts = new Map<string, number>();
    for (const entry of reprojected) {
      if (entry.order[1] !== 0 || entry.blockId === undefined || entry.occurrenceId === undefined) continue;
      if (sourceOccurrenceIds.has(entry.occurrenceId)) continue;
      const pairKey = `${entry.blockId}\0${entry.id}`;
      shiftedRegCounts.set(pairKey, (shiftedRegCounts.get(pairKey) ?? 0) + 1);
    }

    const filteredSource = shiftedRegCounts.size === 0
      ? source
      : source.filter((entry) => {
          if (entry.order[1] !== 0 || entry.blockId === undefined || entry.occurrenceId === undefined) return true;
          if (regOccurrenceIds.has(entry.occurrenceId)) return true;
          const pairKey = `${entry.blockId}\0${entry.id}`;
          const count = shiftedRegCounts.get(pairKey) ?? 0;
          if (count <= 0) return true;
          shiftedRegCounts.set(pairKey, count - 1);
          return false;
        });

    entries = [...filteredSource, ...reprojected];
  } else {
    entries = [...agentRegistered];
  }

  if (targetItem !== undefined) {
    const targetId = galleryImageId(targetItem, agentId);
    if (targetId !== undefined && !entries.some((entry) => entry.id === targetId)) {
      entries.push({
        id: targetId,
        agentId,
        order: [Number.MAX_SAFE_INTEGER],
        item: canonicalGalleryItem(targetItem, agentId),
      });
    }
  }

  return orderedGalleryImages(entries, agentId);
}
