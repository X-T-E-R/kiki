import {
  ACCEPTED_IMAGE_MIMES,
  MAX_IMAGE_BYTES,
  type FileMention,
  type ImageAttachment,
  type SelectionQuote,
} from '@kiki/session-core/composer';

import type { EmbedMode } from './embedContext';

export type { EmbedMode };
export type EmbedTheme = 'light' | 'dark';

export interface EmbedContextFile {
  readonly path: string;
  readonly name?: string;
  readonly isDir?: boolean;
}

export interface EmbedContextImage {
  readonly name?: string;
  readonly mediaType: string;
  readonly dataUrl: string;
}

export interface EmbedContextQuote {
  readonly id?: string;
  readonly quote: string;
  readonly source?: string;
}

export interface EmbedReadyMessage {
  readonly type: 'kiki-embed:ready';
  readonly sessionId: string;
}

export interface EmbedThemeMessage {
  readonly type: 'kiki-embed:theme';
  readonly theme: EmbedTheme;
}

export interface EmbedSessionMessage {
  readonly type: 'kiki-embed:session';
  readonly sessionId: string;
}

export interface EmbedContextMessage {
  readonly type: 'kiki-embed:context';
  readonly action: 'upsert' | 'remove' | 'clear';
  readonly contextKey?: string;
  readonly files?: readonly EmbedContextFile[];
  readonly images?: readonly EmbedContextImage[];
  readonly quotes?: readonly EmbedContextQuote[];
  readonly text?: string;
}

export type EmbedInboundMessage =
  | EmbedThemeMessage
  | EmbedSessionMessage
  | EmbedContextMessage;

export function parseEmbedMode(value: string | null): EmbedMode {
  return value === 'studio' ? 'studio' : 'chat';
}

export function resolveEmbedTheme(value: string | null, mode: EmbedMode): EmbedTheme {
  if (value === 'light' || value === 'dark') return value;
  return mode === 'studio' ? 'light' : 'dark';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseOptionalNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function parseContextFiles(raw: unknown): readonly EmbedContextFile[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return undefined;
  const result: EmbedContextFile[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item['path'] !== 'string') continue;
    const path = item['path'].trim();
    if (path === '') continue;
    const name = parseOptionalNonEmptyString(item['name']);
    const isDir = typeof item['isDir'] === 'boolean' ? item['isDir'] : undefined;
    result.push({
      path,
      ...(name !== undefined ? { name } : {}),
      ...(isDir !== undefined ? { isDir } : {}),
    });
  }
  return result;
}

function parseContextImages(raw: unknown): readonly EmbedContextImage[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return undefined;
  const result: EmbedContextImage[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const mediaType = parseOptionalNonEmptyString(item['mediaType']);
    const dataUrl = parseOptionalNonEmptyString(item['dataUrl']);
    if (mediaType === undefined || dataUrl === undefined) continue;
    const name = parseOptionalNonEmptyString(item['name']);
    result.push({
      mediaType,
      dataUrl,
      ...(name !== undefined ? { name } : {}),
    });
  }
  return result;
}

function parseContextQuotes(raw: unknown): readonly EmbedContextQuote[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return undefined;
  const result: EmbedContextQuote[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item['quote'] !== 'string') continue;
    const quote = item['quote'].trim();
    if (quote === '') continue;
    const id = parseOptionalNonEmptyString(item['id']);
    const source = parseOptionalNonEmptyString(item['source']);
    result.push({
      quote,
      ...(id !== undefined ? { id } : {}),
      ...(source !== undefined ? { source } : {}),
    });
  }
  return result;
}

export function parseEmbedInboundMessage(raw: unknown): EmbedInboundMessage | null {
  if (!isRecord(raw) || typeof raw['type'] !== 'string') return null;
  switch (raw['type']) {
    case 'kiki-embed:theme': {
      const theme = raw['theme'];
      if (theme !== 'light' && theme !== 'dark') return null;
      return { type: 'kiki-embed:theme', theme };
    }
    case 'kiki-embed:session': {
      const sessionId = parseOptionalNonEmptyString(raw['sessionId']);
      if (sessionId === undefined) return null;
      return { type: 'kiki-embed:session', sessionId };
    }
    case 'kiki-embed:context': {
      const action = raw['action'];
      if (action !== 'upsert' && action !== 'remove' && action !== 'clear') return null;
      const contextKey = parseOptionalNonEmptyString(raw['contextKey']);
      const files = parseContextFiles(raw['files']);
      const images = parseContextImages(raw['images']);
      const quotes = parseContextQuotes(raw['quotes']);
      const text = typeof raw['text'] === 'string' ? raw['text'] : undefined;
      return {
        type: 'kiki-embed:context',
        action,
        ...(contextKey !== undefined ? { contextKey } : {}),
        ...(files !== undefined ? { files } : {}),
        ...(images !== undefined ? { images } : {}),
        ...(quotes !== undefined ? { quotes } : {}),
        ...(text !== undefined ? { text } : {}),
      };
    }
    default:
      return null;
  }
}

const ACCEPTED_MIME_SET = new Set<string>(ACCEPTED_IMAGE_MIMES);
const MAX_BASE64_CHARS = Math.ceil(MAX_IMAGE_BYTES / 3) * 4;
// Upper bound on raw `dataUrl` string length before scanning (base64 payload + header + line-wrap slack).
const MAX_EMBED_IMAGE_DATA_URL_CHARS = MAX_BASE64_CHARS + 262_144;
const MAX_DATA_URL_HEADER_CHARS = 128;
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

function decodedBase64Bytes(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

/** Decode a host-provided image `dataUrl` into a native `ImageAttachment`. */
export function imageAttachmentFromEmbedImage(image: EmbedContextImage): ImageAttachment | null {
  if (image.dataUrl.length > MAX_EMBED_IMAGE_DATA_URL_CHARS) return null;
  const trimmed = image.dataUrl.trim();
  if (!trimmed.startsWith('data:')) return null;
  const markerIdx = trimmed.indexOf(';base64,');
  if (markerIdx < 'data:'.length || markerIdx > MAX_DATA_URL_HEADER_CHARS) return null;
  const dataUrlMime = trimmed.slice('data:'.length, markerIdx).trim().toLowerCase();
  if (!ACCEPTED_MIME_SET.has(dataUrlMime)) return null;
  const declaredMime = image.mediaType.trim().toLowerCase();
  if (declaredMime !== '' && declaredMime !== dataUrlMime) return null;
  const data = trimmed.slice(markerIdx + ';base64,'.length).replaceAll(/\s+/gu, '');
  if (data.length === 0 || data.length > MAX_BASE64_CHARS || !STRICT_BASE64_RE.test(data)) {
    return null;
  }
  const size = decodedBase64Bytes(data);
  if (size <= 0 || size > MAX_IMAGE_BYTES) return null;
  const imageName = image.name?.trim();
  return {
    kind: 'image',
    name: imageName !== undefined && imageName !== '' ? imageName : 'image',
    mediaType: dataUrlMime,
    data,
    size,
    previewUrl: `data:${dataUrlMime};base64,${data}`,
  };
}

function fileBaseName(path: string): string {
  const normalized = path.replaceAll('\\', '/').replace(/\/+$/u, '');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

export function fileMentionFromEmbedFile(file: EmbedContextFile): FileMention {
  const path = file.path.trim();
  const explicitName = file.name?.trim();
  const baseName = fileBaseName(path);
  return {
    kind: 'file',
    path,
    name: explicitName !== undefined && explicitName !== '' ? explicitName : baseName !== '' ? baseName : path,
    isDir: file.isDir === true,
  };
}

export function quoteFromEmbedQuote(
  contextKey: string,
  index: number,
  item: EmbedContextQuote,
): SelectionQuote {
  const id = item.id !== undefined ? `embed:${contextKey}:${item.id}` : `embed:${contextKey}:${index}`;
  const quote = item.source !== undefined ? `${item.source}: ${item.quote}` : item.quote;
  return { id, quote };
}

/**
 * Notify the same-origin parent host that the embed frame's message listener
 * and active session view are ready to receive protocol messages.
 */
export function emitEmbedReady(sessionId: string): void {
  if (typeof window === 'undefined') return;
  if (window.parent === window) return;
  const targetOrigin = window.location.origin;
  if (targetOrigin === '' || targetOrigin === 'null') return;
  const payload: EmbedReadyMessage = { type: 'kiki-embed:ready', sessionId };
  window.parent.postMessage(payload, targetOrigin);
}
