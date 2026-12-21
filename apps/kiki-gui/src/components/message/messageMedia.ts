/**
 * A delivered message's attachments, read the way the receipt declared them.
 *
 * The receipt carries the sender's delivery intent (`kind`: image, audio,
 * voice, video, file — an open set) next to the bytes it stored. That intent
 * decides how the attachment is drawn; only a receipt that predates the field
 * falls back to the media type. An intent is never inferred back from a MIME
 * type, so a plain audio file is not presented as a voice note, and a voice
 * note is not reduced to a file chip.
 */

import { resolveHostPath, type MediaRef } from '@kiki/session-core/composer/media';
import type { MessageAttachment, MessageBlock, MessageChannelDelivery } from '@kiki/session-core/session';

export type MessageMediaKind = 'image' | 'video' | 'audio' | 'file';

export type MessageAttachmentSubtype =
  | 'html'
  | 'pdf'
  | 'docx'
  | 'doc'
  | 'xlsx'
  | 'xls'
  | 'pptx'
  | 'ppt'
  | 'csv'
  | 'markdown'
  | 'code'
  | 'archive'
  | 'file';

export interface MessageWebLink {
  readonly url: string;
  readonly hostname: string;
  readonly title: string;
}

const EXTENSION_KIND: Readonly<Record<string, MessageMediaKind>> = {
  png: 'image', jpg: 'image', jpeg: 'image', webp: 'image', gif: 'image', avif: 'image', svg: 'image',
  mp4: 'video', webm: 'video', mov: 'video', mkv: 'video',
  mp3: 'audio', wav: 'audio', ogg: 'audio', oga: 'audio', m4a: 'audio', opus: 'audio', flac: 'audio', aac: 'audio',
};

const EXTENSION_SUBTYPE: Readonly<Record<string, MessageAttachmentSubtype>> = {
  html: 'html', htm: 'html', xhtml: 'html',
  pdf: 'pdf',
  docx: 'docx', doc: 'doc',
  xlsx: 'xlsx', xls: 'xls',
  pptx: 'pptx', ppt: 'ppt',
  csv: 'csv', tsv: 'csv',
  md: 'markdown', markdown: 'markdown', mdx: 'markdown',
  ts: 'code', tsx: 'code', js: 'code', jsx: 'code', mjs: 'code', cjs: 'code',
  py: 'code', rs: 'code', go: 'code', java: 'code', c: 'code', cc: 'code', cpp: 'code', h: 'code', hpp: 'code',
  json: 'code', jsonl: 'code', yaml: 'code', yml: 'code', toml: 'code', xml: 'code', css: 'code', scss: 'code',
  sh: 'code', bash: 'code', zsh: 'code', ps1: 'code', sql: 'code', txt: 'code', log: 'code', ini: 'code',
  zip: 'archive', tar: 'archive', gz: 'archive', tgz: 'archive', '7z': 'archive', rar: 'archive',
};

/**
 * The kind a receipt attachment reports: its declared intent, else the media
 * type the receipt recorded, else the file's own extension — a display
 * decision, not a claim about what the sender asked for.
 */
export function messageMediaKind(attachment: MessageAttachment): MessageMediaKind {
  const declared = attachment.kind?.trim().toLowerCase();
  if (declared === 'image' || declared === 'video' || declared === 'audio' || declared === 'voice') {
    return declared === 'voice' ? 'audio' : declared;
  }
  if (declared === 'file') return 'file';
  const mime = attachment.mimeType?.toLowerCase() ?? '';
  const slash = mime.indexOf('/');
  if (slash > 0) {
    const family = mime.slice(0, slash);
    if (family === 'image' || family === 'video' || family === 'audio') return family;
  }
  const name = attachment.title ?? attachment.path;
  const extension = /\.([A-Za-z0-9]+)$/u.exec(name)?.[1]?.toLowerCase();
  return extension === undefined ? 'file' : EXTENSION_KIND[extension] ?? 'file';
}

export function messageAttachmentSubtype(attachment: MessageAttachment): MessageAttachmentSubtype {
  const name = attachment.title ?? attachment.path;
  const extension = /\.([A-Za-z0-9]+)$/u.exec(name)?.[1]?.toLowerCase();
  if (extension !== undefined && EXTENSION_SUBTYPE[extension] !== undefined) {
    return EXTENSION_SUBTYPE[extension]!;
  }
  const mime = attachment.mimeType?.split(';')[0]?.trim().toLowerCase() ?? '';
  if (mime === 'text/html' || mime === 'application/xhtml+xml') return 'html';
  if (mime === 'application/pdf') return 'pdf';
  if (mime === 'text/csv' || mime === 'text/tab-separated-values') return 'csv';
  if (mime === 'text/markdown' || mime === 'text/x-markdown') return 'markdown';
  if (mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'docx';
  if (mime === 'application/msword') return 'doc';
  if (mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') return 'xlsx';
  if (mime === 'application/vnd.ms-excel') return 'xls';
  if (mime === 'application/vnd.openxmlformats-officedocument.presentationml.presentation') return 'pptx';
  if (mime === 'application/vnd.ms-powerpoint') return 'ppt';
  if (mime === 'application/zip' || mime === 'application/gzip' || mime === 'application/x-tar' || mime === 'application/x-7z-compressed') return 'archive';
  if (mime.startsWith('text/') || mime === 'application/json' || mime === 'application/xml' || mime.endsWith('+json')) return 'code';
  return 'file';
}

/** A voice note is the sender's declared intent; an audio file stays audio. */
export function isVoiceIntent(attachment: MessageAttachment): boolean {
  return attachment.kind?.trim().toLowerCase() === 'voice';
}

/** Attachments this conversation did not receive, according to its own channel. */
export function withheldKinds(block: MessageBlock): ReadonlySet<string> {
  const internal: MessageChannelDelivery | undefined = block.channels?.find((channel) => channel.channelId === 'internal');
  return new Set(internal?.status === 'delivered' ? internal.unsupported ?? [] : []);
}

/** The receipt's own kind token, for matching a channel's `unsupported` list. */
export function attachmentReceiptKind(attachment: MessageAttachment): string {
  const kind = attachment.kind?.trim();
  return kind === undefined || kind === '' ? 'file' : kind;
}

export function attachmentDisplayName(attachment: MessageAttachment): string {
  if (attachment.title !== undefined && attachment.title.trim() !== '') return attachment.title;
  const leaf = attachment.path.split(/[\\/]/u).at(-1);
  return leaf === undefined || leaf === '' ? attachment.path : leaf;
}

/**
 * Resolves a local host path for an attachment only when it belongs to the
 * active local session and carries a real filesystem path (never for cross-session
 * receipts or remote connections).
 */
export function resolveSameSessionAttachmentPath(
  attachment: MessageAttachment,
  options?: { readonly readable?: boolean; readonly remote?: boolean; readonly cwd?: string },
): string | undefined {
  if (options?.readable === false || options?.remote === true) return undefined;
  const raw = attachment.path.trim();
  if (
    raw === '' ||
    raw === attachment.blobId ||
    /^(?:blobref|kimi-file|https?|data|blob):/iu.test(raw)
  ) {
    return undefined;
  }
  if (/^[A-Za-z]:[\\/]/u.test(raw) || raw.startsWith('/') || raw.startsWith('\\\\')) {
    return resolveHostPath(raw, options?.cwd);
  }
  if (options?.cwd !== undefined && (raw.includes('/') || raw.includes('\\'))) {
    return resolveHostPath(raw, options.cwd);
  }
  return undefined;
}

/**
 * Resolves the trusted original host path recorded on a SendMessage receipt
 * when it carried `source_id`. Attachments without `sourceId`, cross-session
 * receipts, and opaque/empty paths carry no trusted original path.
 */
export function trustedAttachmentOrigin(
  attachment: MessageAttachment,
  options?: { readonly readable?: boolean },
): { readonly path: string; readonly trusted: true } | undefined {
  if (options?.readable === false) return undefined;
  if (attachment.sourceId === undefined || attachment.sourceId.trim() === '') return undefined;
  const raw = attachment.path.trim();
  if (
    raw === '' ||
    raw === attachment.blobId ||
    /^(?:blobref|kimi-file|https?|data|blob):/iu.test(raw)
  ) {
    return undefined;
  }
  return { path: raw, trusted: true };
}

/**
 * The canonical session-media reference for an attachment. Only the blob id is
 * carried by default: it is the bytes the send stored, and the receipt's `path`
 * is the sender's own machine, which another host cannot read and must not be
 * asked to. When the attachment belongs to the same local session, `hostPath`
 * may be attached so HTML previews resolve their sibling resource tree; when the
 * receipt carries `sourceId`, `origin` preserves the engine-recorded real path
 * without changing how bytes are fetched.
 */
export function messageMediaRef(
  attachment: MessageAttachment,
  kind: MessageMediaKind,
  hostPath?: string,
  origin?: { readonly path: string; readonly trusted: true },
): MediaRef {
  return {
    kind,
    fileId: attachment.blobId,
    sourceId: attachment.sourceId,
    origin,
    path: hostPath,
    name: attachmentDisplayName(attachment),
    mime: attachment.mimeType,
    size: attachment.size,
  };
}

const BARE_URL_RE = /(?<![(["'])(https?:\/\/[^\s<>"'`，。；：！？、（）【】「」『』〈〉《》“”‘’]+)/giu;
const IMAGE_URL_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|svg)(?:[?#].*)?$/iu;

interface ParsedMarkdownSpan {
  readonly start: number;
  readonly end: number;
  readonly isImage: boolean;
  readonly labelStart: number;
  readonly labelEnd: number;
  readonly urlStart: number;
  readonly urlEnd: number;
}

function isAsciiWhitespace(code: number | undefined): boolean {
  if (code === undefined) return false;
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11;
}

function isAsciiPunctuation(code: number | undefined): boolean {
  if (code === undefined) return false;
  return (
    (code >= 33 && code <= 47)
    || (code >= 58 && code <= 64)
    || (code >= 91 && code <= 96)
    || (code >= 123 && code <= 126)
  );
}

function unescapeMarkdownPunctuation(raw: string): string {
  let backslash = raw.indexOf('\\');
  if (backslash === -1) return raw;
  const parts: string[] = [];
  let segStart = 0;
  while (backslash !== -1 && backslash + 1 < raw.length) {
    if (isAsciiPunctuation(raw.codePointAt(backslash + 1))) {
      if (backslash > segStart) parts.push(raw.slice(segStart, backslash));
      segStart = backslash + 1;
      backslash = raw.indexOf('\\', backslash + 2);
    } else {
      backslash = raw.indexOf('\\', backslash + 1);
    }
  }
  if (segStart === 0) return raw;
  if (segStart < raw.length) parts.push(raw.slice(segStart));
  return parts.join('');
}

function startsWithHttpProtocol(text: string, index: number): boolean {
  const head = text.slice(index, index + 8).toLowerCase();
  return head.startsWith('http://') || head.startsWith('https://');
}

/**
 * Strictly O(N) Markdown link/image scanner returning non-overlapping
 * outermost index spans without eagerly slicing or unescaping labels.
 */
function scanMarkdownLinks(text: string): readonly ParsedMarkdownSpan[] {
  const spans: ParsedMarkdownSpan[] = [];
  const openStack: { readonly index: number; readonly isImage: boolean }[] = [];
  const len = text.length;
  let pos = 0;
  let disabledLinkBefore = 0;
  let noDoubleQuoteFrom = len;
  let noSingleQuoteFrom = len;
  let noParenCloseFrom = len;

  while (pos < len) {
    const ch = text.codePointAt(pos);

    if (ch === 92 && pos + 1 < len && isAsciiPunctuation(text.codePointAt(pos + 1))) {
      pos += 2;
      continue;
    }

    if (ch === 33 && pos + 1 < len && text.codePointAt(pos + 1) === 91) {
      openStack.push({ index: pos + 1, isImage: true });
      pos += 2;
      continue;
    }

    if (ch === 91) {
      openStack.push({ index: pos, isImage: false });
      pos += 1;
      continue;
    }

    if (ch !== 93 || openStack.length === 0) {
      pos += 1;
      continue;
    }

    const opener = openStack.pop()!;
    const close = pos;
    if ((!opener.isImage && opener.index < disabledLinkBefore) || close + 1 >= len || text.codePointAt(close + 1) !== 40) {
      pos += 1;
      continue;
    }

    const start = opener.isImage ? opener.index - 1 : opener.index;
    let scan = close + 2;
    while (scan < len && isAsciiWhitespace(text.codePointAt(scan))) {
      scan += 1;
    }
    if (!startsWithHttpProtocol(text, scan)) {
      pos = scan;
      continue;
    }

    const urlStart = scan;
    let parenDepth = 0;
    while (scan < len) {
      const code = text.codePointAt(scan);
      if (code === 92 && scan + 1 < len && isAsciiPunctuation(text.codePointAt(scan + 1))) {
        scan += 2;
        continue;
      }
      if (code === 40) {
        parenDepth += 1;
        scan += 1;
      } else if (code === 41) {
        if (parenDepth === 0) break;
        parenDepth -= 1;
        scan += 1;
      } else if (isAsciiWhitespace(code)) {
        break;
      } else {
        scan += 1;
      }
    }
    const urlEnd = scan;

    if (parenDepth !== 0 || urlEnd <= urlStart) {
      pos = scan;
      continue;
    }

    let matchedEnd = -1;
    if (scan < len && text.codePointAt(scan) === 41) {
      matchedEnd = scan + 1;
    } else {
      while (scan < len && isAsciiWhitespace(text.codePointAt(scan))) {
        scan += 1;
      }
      if (scan < len && text.codePointAt(scan) === 41) {
        matchedEnd = scan + 1;
      } else if (scan < len) {
        const delim = text.codePointAt(scan);
        const closeDelim = delim === 34 ? 34 : delim === 39 ? 39 : delim === 40 ? 41 : 0;
        if (closeDelim !== 0) {
          const blockedFrom =
            closeDelim === 34 ? noDoubleQuoteFrom : closeDelim === 39 ? noSingleQuoteFrom : noParenCloseFrom;
          if (scan < blockedFrom) {
            const titleScanStart = scan;
            scan += 1;
            let closed = false;
            while (scan < len) {
              const code = text.codePointAt(scan);
              if (code === 92 && scan + 1 < len) {
                scan += 2;
                continue;
              }
              if (code === closeDelim) {
                scan += 1;
                closed = true;
                break;
              }
              if (closeDelim === 41 && code === 40) {
                break;
              }
              scan += 1;
            }
            if (!closed && scan >= len) {
              if (closeDelim === 34) noDoubleQuoteFrom = Math.min(noDoubleQuoteFrom, titleScanStart);
              else if (closeDelim === 39) noSingleQuoteFrom = Math.min(noSingleQuoteFrom, titleScanStart);
              else noParenCloseFrom = Math.min(noParenCloseFrom, titleScanStart);
            }
            if (closed) {
              while (scan < len && isAsciiWhitespace(text.codePointAt(scan))) {
                scan += 1;
              }
              if (scan < len && text.codePointAt(scan) === 41) {
                matchedEnd = scan + 1;
              }
            }
          }
        }
      }
    }

    if (matchedEnd !== -1) {
      while (spans.length > 0 && spans.at(-1)!.start >= start) {
        spans.pop();
      }
      spans.push({
        start,
        end: matchedEnd,
        isImage: opener.isImage,
        labelStart: opener.index + 1,
        labelEnd: close,
        urlStart,
        urlEnd,
      });
      if (!opener.isImage) {
        // CommonMark forbids links inside links, while images may wrap links.
        disabledLinkBefore = matchedEnd;
      }
      pos = matchedEnd;
      continue;
    }

    pos = urlEnd;
  }

  return spans;
}

function cleanCapturedUrl(raw: string): string {
  let end = raw.length;
  let parenOpen = 0;
  let parenClose = 0;
  let bracketOpen = 0;
  let bracketClose = 0;
  let braceOpen = 0;
  let braceClose = 0;
  let counted = false;

  const ensureCounted = () => {
    if (counted) return;
    counted = true;
    for (let i = 0; i < end; i += 1) {
      const c = raw[i];
      if (c === '(') parenOpen += 1;
      else if (c === ')') parenClose += 1;
      else if (c === '[') bracketOpen += 1;
      else if (c === ']') bracketClose += 1;
      else if (c === '{') braceOpen += 1;
      else if (c === '}') braceClose += 1;
    }
  };

  while (end > 0) {
    const ch = raw[end - 1]!;
    if (/[.,;:!?*_~，。；：！？、]/.test(ch)) {
      end -= 1;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      ensureCounted();
      if (ch === ')' && parenClose > parenOpen) {
        parenClose -= 1;
        end -= 1;
        continue;
      }
      if (ch === ']' && bracketClose > bracketOpen) {
        bracketClose -= 1;
        end -= 1;
        continue;
      }
      if (ch === '}' && braceClose > braceOpen) {
        braceClose -= 1;
        end -= 1;
        continue;
      }
    }
    break;
  }
  return raw.slice(0, end);
}

function safeDecodeUrlPathname(pathname: string): string {
  if (!pathname || pathname === '/') return '';
  try {
    return decodeURIComponent(pathname).replace(/^\/+/u, '');
  } catch {
    return pathname.replace(/^\/+/u, '');
  }
}

export function extractMessageWebLinks(text: string): readonly MessageWebLink[] {
  if (!/https?:\/\//iu.test(text)) return [];
  const stripped = text
    .replaceAll(/```[\s\S]*?```/gu, ' ')
    .replaceAll(/`[^`\n]+`/gu, ' ');
  const seen = new Set<string>();
  const links: MessageWebLink[] = [];

  const pushLink = (rawUrl: string, rawTitle?: string, trimTrailingPunctuation = false) => {
    const trimmed = rawUrl.trim();
    const url = trimTrailingPunctuation ? cleanCapturedUrl(trimmed) : trimmed;
    if (seen.has(url) || IMAGE_URL_EXT_RE.test(url)) return;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
    seen.add(url);
    const hostname = parsed.hostname.replace(/^www\./iu, '') || parsed.hostname;
    const pathSummary = safeDecodeUrlPathname(parsed.pathname);
    const title =
      rawTitle !== undefined && rawTitle.trim() !== '' && rawTitle.trim() !== url
        ? rawTitle.trim()
        : pathSummary !== ''
          ? `${hostname} / ${pathSummary}`
          : hostname;
    links.push({ url, hostname, title });
  };

  const markdownSpans = scanMarkdownLinks(stripped);
  for (const span of markdownSpans) {
    if (span.isImage || links.length >= 4) continue;
    const url = unescapeMarkdownPunctuation(stripped.slice(span.urlStart, span.urlEnd));
    const label = unescapeMarkdownPunctuation(stripped.slice(span.labelStart, span.labelEnd));
    pushLink(url, label, false);
  }
  if (links.length < 4) {
    let bareSource = stripped;
    if (markdownSpans.length > 0) {
      const parts: string[] = [];
      let cursor = 0;
      for (const span of markdownSpans) {
        if (span.start > cursor) parts.push(stripped.slice(cursor, span.start));
        parts.push(' ');
        cursor = span.end;
      }
      if (cursor < stripped.length) parts.push(stripped.slice(cursor));
      bareSource = parts.join('');
    }
    for (const match of bareSource.matchAll(BARE_URL_RE)) {
      pushLink(match[1] ?? '', undefined, true);
      if (links.length >= 4) break;
    }
  }
  return links.slice(0, 4);
}
