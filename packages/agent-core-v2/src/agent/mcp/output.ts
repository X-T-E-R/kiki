import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

import type {
  ContentPart,
  ContentPartAttachment,
  ResourceLinkMetadata,
} from '#/kosong/contract/message';
import type { ITelemetryService } from '#/app/telemetry/telemetry';
import type { ExecutableToolResult } from '#/tool/toolContract';

import { compressImageContentParts, gateImageFormatParts } from '#/agent/media/image-compress';
import {
  buildUnsupportedImageNotice,
  decodeBase64Prefix,
  isModelAcceptedImageMime,
  parseImageDataUrl,
  resolveEffectiveImageMime,
} from '#/agent/media/image-format-policy';
import { persistOriginalImage } from '#/agent/media/image-originals';
import {
  buildDaemonFileUrl,
  mediaExtensionForMime,
  mediaKindForMime,
} from '#/agent/media/mediaRef';
import type { ISessionMediaStore } from '#/agent/media/sessionMediaStore';
import type { MCPContentBlock, MCPToolResult } from '#/mcpCore/types';
import {
  formatSafeSourceSummary,
  redactRawUrlString,
  redactUrisInText,
  redactUrl,
  sanitizeDiagnosticError,
} from '#/mcpCore/url-redaction';

export type McpResourceFetch = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface McpOutputOptions {
  readonly signal?: AbortSignal;
  readonly attachmentStore?: ISessionMediaStore;
  readonly originalsDir?: string;
  readonly telemetry?: ITelemetryService;
  readonly providerType?: string;
  readonly preserveStructuredContent?: boolean;
  readonly fetch?: McpResourceFetch;
  readonly resourceLinkMaxBytes?: number;
  readonly resourceLinkDownloadTimeoutMs?: number;
}

export const MCP_MAX_BINARY_PART_BYTES = 10 * 1024 * 1024;
export const MCP_RESOURCE_LINK_DEFAULT_MAX_BYTES = 128 * 1024 * 1024;
export const MCP_RESOURCE_LINK_DEFAULT_TIMEOUT_MS = 120_000;
const MCP_RESOURCE_LINK_MAX_REDIRECTS = 5;
const MCP_MAX_BINARY_PART_CHARS = Math.ceil((MCP_MAX_BINARY_PART_BYTES * 4) / 3);
const MCP_MAX_INLINE_NOTICES_CHARS = 4096;
const SAFE_EXTENSION_RE = /^\.[A-Za-z0-9]{1,16}$/u;
const MAX_RESOURCE_FILENAME_LENGTH = 128;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const RESOURCE_LINK_DOWNLOAD_META_KEYS = ['openai/downloadUrl', 'downloadUrl'] as const;

const TEXT_EXTENSION_BY_MIME: Readonly<Record<string, string>> = Object.freeze({
  'text/plain': '.txt',
  'text/markdown': '.md',
  'text/csv': '.csv',
  'application/json': '.json',
});

function binaryPartTooLargeNotice(kind: 'image' | 'audio' | 'video', urlLength: number): string {
  const approxMb = ((urlLength * 3) / 4 / (1024 * 1024)).toFixed(1);
  const capMb = String(MCP_MAX_BINARY_PART_BYTES / (1024 * 1024));
  return `[${kind}_url dropped: ~${approxMb} MB exceeds ${capMb} MB per-part limit. Try a smaller resource.]`;
}

function droppedBlockNotice(reason: string): ContentPart {
  return { type: 'text', text: `[MCP content dropped: ${reason}]` };
}

export function convertMCPContentBlock(
  block: MCPContentBlock,
  providerType?: string,
): ContentPart {
  if (block.type === 'text' && typeof block.text === 'string') {
    return { type: 'text', text: block.text };
  }

  if (block.type === 'image' && typeof block.data === 'string') {
    const mimeType = block.mimeType ?? 'image/png';
    return {
      type: 'image_url',
      imageUrl: { url: `data:${mimeType};base64,${block.data}` },
    };
  }

  if (block.type === 'audio' && typeof block.data === 'string') {
    const mimeType = block.mimeType ?? 'audio/mpeg';
    return {
      type: 'audio_url',
      audioUrl: { url: `data:${mimeType};base64,${block.data}` },
    };
  }

  if (block.type === 'resource' && typeof block.resource === 'object' && block.resource !== null) {
    const res = block.resource;
    if (typeof res.text === 'string') {
      return { type: 'text', text: res.text };
    }
    if (typeof res.blob === 'string') {
      const mimeType = res.mimeType ?? 'application/octet-stream';
      if (mimeType.startsWith('image/')) {
        return {
          type: 'image_url',
          imageUrl: { url: `data:${mimeType};base64,${res.blob}` },
        };
      }
      if (mimeType.startsWith('audio/')) {
        return {
          type: 'audio_url',
          audioUrl: { url: `data:${mimeType};base64,${res.blob}` },
        };
      }
      if (mimeType.startsWith('video/')) {
        return {
          type: 'video_url',
          videoUrl: { url: `data:${mimeType};base64,${res.blob}` },
        };
      }
      const approxMb = ((res.blob.length * 3) / 4 / (1024 * 1024)).toFixed(1);
      return droppedBlockNotice(
        `resource blob with unsupported mimeType "${mimeType}" (~${approxMb} MB, uri: ${res.uri}) was not delivered.`,
      );
    }
    return droppedBlockNotice(`resource (uri: ${res.uri}) carried no text or blob payload.`);
  }

  if (block.type === 'resource_link' && typeof block.uri === 'string') {
    const mimeType = block.mimeType ?? 'application/octet-stream';
    if (!isDeliverableMediaUri(block.uri)) {
      const safeName =
        typeof block.name === 'string' && block.name.trim().length > 0
          ? redactUrisInText(block.name.trim())
          : undefined;
      const label =
        safeName !== undefined && safeName.length > 0
          ? `${JSON.stringify(safeName)} (${mimeType})`
          : `mimeType "${mimeType}"`;
      return droppedBlockNotice(
        `resource_link ${label} uses an unsupported non-HTTP(S) URI and cannot be delivered directly.`,
      );
    }
    if (mimeType.startsWith('image/')) {
      if (!isModelAcceptedImageMime(mimeType, providerType)) {
        return {
          type: 'text',
          text: buildUnsupportedImageNotice(mimeType, redactRawUrlString(block.uri), providerType),
        };
      }
      return { type: 'image_url', imageUrl: { url: block.uri } };
    }
    if (mimeType.startsWith('audio/')) {
      return { type: 'audio_url', audioUrl: { url: block.uri } };
    }
    if (mimeType.startsWith('video/')) {
      return { type: 'video_url', videoUrl: { url: block.uri } };
    }
    return droppedBlockNotice(
      `resource_link with unsupported mimeType "${mimeType}" was not delivered (${redactRawUrlString(block.uri)}).`,
    );
  }

  return droppedBlockNotice(`content block of unsupported type "${block.type}" was not delivered.`);
}

export async function mcpResultToExecutableOutput(
  result: MCPToolResult,
  qualifiedToolName: string,
  options: McpOutputOptions = {},
): Promise<ExecutableToolResult> {
  options.signal?.throwIfAborted();
  const converted: ContentPart[] = [];
  const attachmentNotices: string[] = [];
  const preservedUrls = new Set<string>();
  let omittedAttachment = false;

  const preserveInlineMedia = async (url: string): Promise<void> => {
    options.signal?.throwIfAborted();
    if (preservedUrls.has(url)) return;
    const parsed = parseImageDataUrl(url);
    if (parsed === null) return;
    preservedUrls.add(url);
    const mimeType = parsed.mimeType.startsWith('image/')
      ? resolveEffectiveImageMime(parsed.mimeType, decodeBase64Prefix(parsed.base64))
      : parsed.mimeType;
    attachmentNotices.push(await preserveAttachment(parsed.base64, mimeType, options));
  };

  for (const block of result.content) {
    options.signal?.throwIfAborted();
    if (block.type === 'resource_link' && typeof block.uri === 'string') {
      const downloadSpec = extractResourceLinkDownloadSpec(block);
      if (downloadSpec.kind !== 'none') {
        const outcome = await downloadAndSaveResourceLink(block, downloadSpec, options);
        if (outcome.ok) {
          const delivered = buildDownloadedResourceLinkParts(
            block,
            block.uri,
            outcome.saved,
            options.providerType,
          );
          converted.push(...delivered.parts);
          attachmentNotices.push(delivered.notice);
          if (delivered.omitted) omittedAttachment = true;
        } else {
          omittedAttachment = true;
          const notice = formatFailedResourceLinkNotice(block, block.uri, outcome.reason);
          converted.push({ type: 'text', text: notice });
          attachmentNotices.push(notice);
        }
        continue;
      }
    }
    const part = convertMCPContentBlock(block, options.providerType);
    const gated = gateImageFormatParts([part], options.providerType);
    converted.push(...gated);
    if (part.type === 'image_url' && gated[0]?.type === 'text') {
      omittedAttachment = true;
      await preserveInlineMedia(part.imageUrl.url);
      continue;
    }
    const blob = droppedResourceBlob(block);
    if (blob !== undefined) {
      omittedAttachment = true;
      attachmentNotices.push(await preserveAttachment(blob.blob, blob.mimeType, options));
    }
  }

  const wrapped = wrapMediaOnly(converted, qualifiedToolName);
  const hasUsableContent = converted.some((part) =>
    part.type === 'text' ? part.text.trim().length > 0 : true,
  );
  const structuredExtras: Record<string, unknown> = {};
  if (
    result.structuredContent !== undefined &&
    result.structuredContent !== null &&
    (options.preserveStructuredContent === true || !hasUsableContent)
  ) {
    structuredExtras['structuredContent'] = result.structuredContent;
  }
  if (
    typeof result._meta === 'object' &&
    result._meta !== null &&
    !Array.isArray(result._meta)
  ) {
    const meta = stripReservedMetaKeys(result._meta);
    if (meta !== undefined) {
      structuredExtras['_meta'] = sanitizeMetaValue(meta);
    }
  }
  if (Object.keys(structuredExtras).length > 0) {
    const serialized = serializeStructuredExtras(structuredExtras, options.preserveStructuredContent);
    if (serialized !== undefined) {
      wrapped.push({
        type: 'text',
        text: `\n<mcp-result-extras>\n${serialized}\n</mcp-result-extras>`,
      });
    }
  }

  const compressed = await compressImageContentParts(wrapped, {
    providerType: options.providerType,
    telemetry:
      options.telemetry === undefined
        ? undefined
        : { client: options.telemetry, source: 'mcp_tool_result' },
    annotate: {
      persistOriginal: (bytes, mimeType) =>
        persistOriginalImage(
          bytes,
          mimeType,
          options.originalsDir === undefined ? {} : { dir: options.originalsDir },
        ),
    },
  });
  const capped = await applyBinaryPartCap(compressed.parts, preserveInlineMedia);
  const output = collapseSingleText(capped.parts);
  const details = await attachmentDetails(
    [...compressed.captions, ...attachmentNotices],
    options,
  );
  const spillSuffix = [...capped.notices, details.suffix]
    .filter((notice) => notice.length > 0)
    .join('\n');
  const base = {
    output,
    note: details.content.length > 0 ? details.content : undefined,
    truncated: capped.truncated || omittedAttachment ? (true as const) : undefined,
    spill: spillSuffix.length > 0 ? { suffix: spillSuffix } : undefined,
  };
  return result.isError ? { ...base, isError: true } : base;
}

function droppedResourceBlob(
  block: MCPContentBlock,
): { readonly blob: string; readonly mimeType: string } | undefined {
  if (block.type !== 'resource' || typeof block.resource !== 'object' || block.resource === null) {
    return undefined;
  }
  const res = block.resource;
  if (typeof res.text === 'string' || typeof res.blob !== 'string') return undefined;
  const mimeType = res.mimeType ?? 'application/octet-stream';
  if (
    mimeType.startsWith('image/') ||
    mimeType.startsWith('audio/') ||
    mimeType.startsWith('video/')
  ) {
    return undefined;
  }
  return { blob: res.blob, mimeType };
}

async function attachmentDetails(
  notices: readonly string[],
  options: McpOutputOptions,
): Promise<{ readonly content: string; readonly suffix: string }> {
  options.signal?.throwIfAborted();
  const content = [...new Set(notices)].join('\n');
  if (content.length <= MCP_MAX_INLINE_NOTICES_CHARS) return { content, suffix: content };
  try {
    const store = options.attachmentStore;
    if (store === undefined) throw new Error('Session attachment storage is unavailable');
    const saved = await saveAttachment(
      Buffer.from(content, 'utf8'),
      'text/plain',
      store,
      options.signal,
    );
    const pointer = [
      `MCP attachment details saved at: ${JSON.stringify(saved.path)}`,
      `Attachment details reference: ${JSON.stringify(saved.reference)}`,
      'Pass the saved path to Read to retrieve every original attachment reference and compression detail from this call.',
    ].join('\n');
    return { content: pointer, suffix: pointer };
  } catch {
    options.signal?.throwIfAborted();
    return { content, suffix: content };
  }
}

async function preserveAttachment(
  base64: string,
  mimeType: string,
  options: McpOutputOptions,
): Promise<string> {
  options.signal?.throwIfAborted();
  const name = JSON.stringify(mimeType);
  try {
    const store = options.attachmentStore;
    if (store === undefined) throw new Error('Session attachment storage is unavailable');
    const compact = base64.replaceAll(/\s/g, '');
    const bytes = Buffer.from(compact, 'base64');
    const canonical = bytes.toString('base64');
    if (canonical !== compact && canonical.replace(/=+$/, '') !== compact) {
      throw new Error('Invalid base64 attachment');
    }
    const saved = await saveAttachment(bytes, mimeType, store, options.signal);
    return attachmentNotice(saved, mimeType, bytes.length);
  } catch (error) {
    options.signal?.throwIfAborted();
    return (
      `Original attachment could not be saved (${name}): ` +
      `${error instanceof Error ? error.message : String(error)}. ` +
      'No readable original path is available; original attachment preservation is incomplete. ' +
      'Do not repeat the MCP call automatically.'
    );
  }
}

interface SavedAttachment {
  readonly path: string;
  readonly reference: string;
}

function attachmentNotice(saved: SavedAttachment, mimeType: string, size: number): string {
  return [
    `Original attachment saved at: ${JSON.stringify(saved.path)}`,
    `Attachment reference: ${JSON.stringify(saved.reference)}`,
    `MIME: ${JSON.stringify(mimeType)}; size: ${String(size)} bytes. ` +
      'Pass the saved path to Read or ReadMediaFile to inspect the original.',
  ].join('\n');
}

async function saveAttachment(
  bytes: Uint8Array,
  mimeType: string,
  store: ISessionMediaStore,
  signal?: AbortSignal,
): Promise<SavedAttachment> {
  signal?.throwIfAborted();
  const mime = mimeType.split(';')[0]!.trim().toLowerCase();
  const hash = createHash('sha256').update(mime).update('\0').update(bytes).digest('hex');
  const ext =
    mime === 'application/pdf'
      ? '.pdf'
      : mime === 'image/svg+xml'
        ? bytes[0] === 0x1f && bytes[1] === 0x8b
          ? '.svgz'
          : '.svg'
        : (mediaExtensionForMime(mime) ?? TEXT_EXTENSION_BY_MIME[mime] ?? '.bin');
  const fileId = `f_mcp_${hash}`;
  const path = await store.materialize({
    fileId,
    size: bytes.length,
    name: `attachment${ext}`,
    mimeType: mime,
    stream: () => Readable.from([bytes]),
    signal,
  });
  signal?.throwIfAborted();
  if (path === undefined) {
    throw new Error('Session attachment storage rejected the attachment');
  }
  return { path, reference: buildDaemonFileUrl(fileId) };
}

function serializeStructuredExtras(extras: Record<string, unknown>, preserve?: boolean): string | undefined {
  try {
    return JSON.stringify(extras).replaceAll('</mcp-result-extras>', preserve === true ? '\\u003c/mcp-result-extras>' : '');
  } catch {
    return undefined;
  }
}

function sanitizeMetaValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return redactUrisInText(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= 32) return '[redacted]';
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeMetaValue(item, depth + 1));
  }
  const entries = Object.entries(value as Record<string, unknown>);
  const reservedKeys = new Set<string>();
  for (const [key] of entries) {
    if (redactUrisInText(key) === key) {
      reservedKeys.add(key);
    }
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of entries) {
    const baseKey = redactUrisInText(key);
    let safeKey = baseKey;
    if (baseKey !== key) {
      let suffix = 2;
      while (Object.hasOwn(out, safeKey) || reservedKeys.has(safeKey)) {
        safeKey = `${baseKey} #${String(suffix)}`;
        suffix += 1;
      }
    }
    Object.defineProperty(out, safeKey, {
      value: sanitizeMetaValue(entry, depth + 1),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

function stripReservedMetaKeys(
  meta: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (!isReservedMetaKey(key)) {
      out[key] = value;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function isReservedMetaKey(key: string): boolean {
  const slash = key.indexOf('/');
  if (slash <= 0) return false;
  const labels = key.slice(0, slash).split('.');
  return labels.some(
    (label, i) =>
      (label === 'modelcontextprotocol' || label === 'mcp') && i < labels.length - 1,
  );
}

function wrapMediaOnly(parts: readonly ContentPart[], qualifiedToolName: string): ContentPart[] {
  const hasMedia = parts.some(
    (p) => p.type === 'image_url' || p.type === 'audio_url' || p.type === 'video_url',
  );
  const hasNonEmptyText = parts.some((p) => p.type === 'text' && p.text.length > 0);
  if (!hasMedia || hasNonEmptyText) return [...parts];
  return [
    { type: 'text', text: `<mcp_tool_result name="${qualifiedToolName}">` },
    ...parts,
    { type: 'text', text: '</mcp_tool_result>' },
  ];
}

async function applyBinaryPartCap(
  parts: readonly ContentPart[],
  preserve: (url: string) => Promise<void>,
): Promise<{
  readonly parts: ContentPart[];
  readonly truncated: boolean;
  readonly notices: string[];
}> {
  let truncated = false;
  const out: ContentPart[] = [];
  const notices: string[] = [];

  for (const part of parts) {
    if (part.type === 'text' || part.type === 'think') {
      out.push(part);
      continue;
    }

    const url =
      part.type === 'image_url'
        ? part.imageUrl.url
        : part.type === 'audio_url'
          ? part.audioUrl.url
          : part.videoUrl.url;
    if (url.length > MCP_MAX_BINARY_PART_CHARS) {
      await preserve(url);
      const kind =
        part.type === 'image_url' ? 'image' : part.type === 'audio_url' ? 'audio' : 'video';
      const notice = binaryPartTooLargeNotice(kind, url.length);
      out.push({ type: 'text', text: notice });
      notices.push(notice);
      truncated = true;
      continue;
    }
    out.push(part);
  }

  return { parts: out, truncated, notices };
}

function collapseSingleText(parts: readonly ContentPart[]): string | ContentPart[] {
  if (
    parts.length === 1 &&
    parts[0]?.type === 'text' &&
    parts[0].attachment === undefined &&
    parts[0].resourceLink === undefined
  ) {
    return parts[0].text;
  }
  return [...parts];
}

type ResourceLinkDownloadSpec =
  | { readonly kind: 'none' }
  | { readonly kind: 'invalid'; readonly reason: string }
  | { readonly kind: 'valid'; readonly url: URL; readonly raw: string };

interface SavedResourceLink {
  readonly fileId: string;
  readonly path: string;
  readonly reference: string;
  readonly name: string;
  readonly mimeType: string;
  readonly size: number;
}

type ResourceLinkDownloadOutcome =
  | { readonly ok: true; readonly saved: SavedResourceLink }
  | { readonly ok: false; readonly reason: string };

function isDeliverableMediaUri(uri: string): boolean {
  try {
    const { protocol } = new URL(uri);
    return protocol === 'https:' || protocol === 'http:' || protocol === 'data:';
  } catch {
    return false;
  }
}

function extractSignedDirectMediaDownloadSpec(block: MCPContentBlock): ResourceLinkDownloadSpec {
  if (typeof block.uri !== 'string') return { kind: 'none' };
  const mimeType = block.mimeType ?? 'application/octet-stream';
  if (
    !mimeType.startsWith('audio/') &&
    !mimeType.startsWith('image/') &&
    !mimeType.startsWith('video/')
  ) {
    return { kind: 'none' };
  }
  const trimmed = block.uri.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { kind: 'none' };
  }
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.search.length <= 1) {
    return { kind: 'none' };
  }
  return { kind: 'valid', url: parsed, raw: trimmed };
}

function extractResourceLinkDownloadSpec(block: MCPContentBlock): ResourceLinkDownloadSpec {
  const fromMeta = extractResourceLinkDownloadUrl(block);
  if (fromMeta.kind !== 'none') return fromMeta;
  return extractSignedDirectMediaDownloadSpec(block);
}

function extractResourceLinkDownloadUrl(block: MCPContentBlock): ResourceLinkDownloadSpec {
  const meta = block._meta;
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) {
    return { kind: 'none' };
  }
  let firstInvalid: { readonly key: string } | undefined;
  for (const key of RESOURCE_LINK_DOWNLOAD_META_KEYS) {
    if (!Object.hasOwn(meta, key)) continue;
    const rawCandidate = meta[key];
    if (rawCandidate === undefined || rawCandidate === null) continue;
    if (typeof rawCandidate !== 'string') {
      firstInvalid ??= { key };
      continue;
    }
    const trimmed = rawCandidate.trim();
    if (trimmed.length === 0) continue;
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return {
        kind: 'invalid',
        reason: `Invalid download URL in _meta[${JSON.stringify(key)}]`,
      };
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return {
        kind: 'invalid',
        reason: `Unsupported download URL scheme "${parsed.protocol}" — only http(s) URLs are allowed`,
      };
    }
    return { kind: 'valid', url: parsed, raw: trimmed };
  }
  if (firstInvalid !== undefined) {
    return {
      kind: 'invalid',
      reason: `Download URL in _meta[${JSON.stringify(firstInvalid.key)}] must be a string`,
    };
  }
  return { kind: 'none' };
}

function resolveResourceLinkMaxBytes(configured: number | undefined): number {
  if (configured === undefined) return MCP_RESOURCE_LINK_DEFAULT_MAX_BYTES;
  if (configured === 0 || configured === Number.POSITIVE_INFINITY) {
    return Number.POSITIVE_INFINITY;
  }
  return Number.isFinite(configured) && configured > 0
    ? Math.floor(configured)
    : MCP_RESOURCE_LINK_DEFAULT_MAX_BYTES;
}

function resolveResourceLinkTimeoutMs(configured: number | undefined): number | undefined {
  if (configured === undefined) return MCP_RESOURCE_LINK_DEFAULT_TIMEOUT_MS;
  if (configured === 0 || configured === Number.POSITIVE_INFINITY) return undefined;
  return Number.isFinite(configured) && configured > 0
    ? Math.floor(configured)
    : MCP_RESOURCE_LINK_DEFAULT_TIMEOUT_MS;
}

function parseContentLength(header: string | null): number | undefined {
  if (header === null) return undefined;
  const trimmed = header.trim();
  if (!/^\d+$/u.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function normalizeMimeBase(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const base = raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return base.length > 0 ? base : undefined;
}

function resolveDownloadMime(
  blockMime: string | undefined,
  responseContentType: string | null,
): string {
  const declared = normalizeMimeBase(blockMime);
  const fromHeader = normalizeMimeBase(responseContentType);
  if (
    declared !== undefined &&
    declared !== 'application/octet-stream' &&
    declared !== 'binary/octet-stream'
  ) {
    return declared;
  }
  if (
    fromHeader !== undefined &&
    fromHeader !== 'application/octet-stream' &&
    fromHeader !== 'binary/octet-stream'
  ) {
    return fromHeader;
  }
  return declared ?? fromHeader ?? 'application/octet-stream';
}

function extensionForMime(mimeType: string): string {
  const mime = mimeType.split(';', 1)[0]!.trim().toLowerCase();
  if (mime === 'application/pdf') return '.pdf';
  if (mime === 'image/svg+xml') return '.svg';
  return mediaExtensionForMime(mime) ?? TEXT_EXTENSION_BY_MIME[mime] ?? '.bin';
}

function extractBasenameCandidate(rawName: string | undefined): string | undefined {
  if (typeof rawName !== 'string') return undefined;
  const cleaned = rawName.replaceAll(/[\u0000-\u001F\u007F]/g, '').trim();
  if (cleaned.length === 0) return undefined;
  const safe = redactUrisInText(cleaned);
  if (safe === '[redacted-uri]') return undefined;
  const segments = safe.split(/[\\/]/).filter((segment) => segment.length > 0);
  const last = segments.at(-1);
  if (last === undefined || last === '.' || last === '..') return undefined;
  return last;
}

function extractUrlBasename(url: URL): string | undefined {
  let pathname = url.pathname;
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    pathname = url.pathname;
  }
  return extractBasenameCandidate(pathname);
}

function sanitizeResourceFilename(
  rawName: string | undefined,
  mimeType: string,
  downloadUrl: URL,
): string {
  const fallbackExt = extensionForMime(mimeType);
  const candidate = extractBasenameCandidate(rawName) ?? extractUrlBasename(downloadUrl);
  if (candidate === undefined) {
    return `attachment${fallbackExt}`;
  }
  const lastDot = candidate.lastIndexOf('.');
  const rawStem = lastDot > 0 ? candidate.slice(0, lastDot) : candidate;
  const rawExt = lastDot > 0 ? candidate.slice(lastDot) : '';
  const hasSafeExt = SAFE_EXTENSION_RE.test(rawExt);
  const ext = hasSafeExt ? rawExt.toLowerCase() : fallbackExt;
  const stemSource = hasSafeExt ? rawStem : candidate;
  const cleanStem = stemSource
    .replaceAll(/[<>:"/\\|?*\u0000-\u001F\u007F]/g, '_')
    .replace(/^[.\s]+/u, '')
    .replace(/[\s.]+$/u, '');
  const maxStemLen = Math.max(1, MAX_RESOURCE_FILENAME_LENGTH - ext.length);
  const finalStem = cleanStem.length > 0 ? cleanStem.slice(0, maxStemLen) : 'attachment';
  return `${finalStem}${ext}`;
}

function formatByteLimit(bytes: number): string {
  if (bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0) {
    return `${String(bytes)} bytes (${String(bytes / (1024 * 1024))} MiB)`;
  }
  return `${String(bytes)} bytes`;
}

function hasTransferContentEncoding(header: string | null): boolean {
  if (header === null) return false;
  const encodings = header
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0);
  return encodings.some((encoding) => encoding !== 'identity');
}

async function fetchWithValidatedRedirects(
  fetchImpl: McpResourceFetch,
  initialUrl: URL,
  signal: AbortSignal,
  seenUrls: Array<{ readonly raw: string; readonly parsed?: URL }>,
): Promise<{ readonly response: Response; readonly finalUrl: URL }> {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= MCP_RESOURCE_LINK_MAX_REDIRECTS; hop += 1) {
    signal.throwIfAborted();
    const response = await fetchImpl(currentUrl.toString(), {
      method: 'GET',
      credentials: 'omit',
      redirect: 'manual',
      signal,
    });
    if (!REDIRECT_STATUSES.has(response.status)) {
      return { response, finalUrl: currentUrl };
    }
    const location = response.headers.get('location');
    await response.body?.cancel().catch(() => undefined);
    if (location === null || location.trim().length === 0) {
      throw new Error(
        `HTTP ${String(response.status)} redirect without Location header from ${redactUrl(currentUrl)}`,
      );
    }
    if (hop === MCP_RESOURCE_LINK_MAX_REDIRECTS) {
      throw new Error(
        `Too many redirects (>${String(MCP_RESOURCE_LINK_MAX_REDIRECTS)}) downloading ${redactUrl(initialUrl)}`,
      );
    }
    let nextUrl: URL;
    try {
      nextUrl = new URL(location, currentUrl);
    } catch {
      seenUrls.push({ raw: location });
      throw new Error(`Invalid redirect Location URL from ${redactUrl(currentUrl)}`);
    }
    seenUrls.push({ raw: nextUrl.toString(), parsed: nextUrl });
    if (nextUrl.protocol !== 'https:' && nextUrl.protocol !== 'http:') {
      throw new Error(
        `Unsupported redirect URL scheme "${nextUrl.protocol}" — only http(s) URLs are allowed`,
      );
    }
    currentUrl = nextUrl;
  }
  throw new Error(`Too many redirects downloading ${redactUrl(initialUrl)}`);
}

async function downloadAndSaveResourceLink(
  block: MCPContentBlock,
  spec: Exclude<ResourceLinkDownloadSpec, { readonly kind: 'none' }>,
  options: McpOutputOptions,
): Promise<ResourceLinkDownloadOutcome> {
  options.signal?.throwIfAborted();
  if (spec.kind === 'invalid') {
    return { ok: false, reason: spec.reason };
  }
  const store = options.attachmentStore;
  if (store === undefined) {
    return { ok: false, reason: 'Session attachment storage is unavailable' };
  }

  const seenUrls: Array<{ readonly raw: string; readonly parsed?: URL }> = [
    { raw: spec.raw, parsed: spec.url },
  ];
  const maxBytes = resolveResourceLinkMaxBytes(options.resourceLinkMaxBytes);
  const timeoutMs = resolveResourceLinkTimeoutMs(options.resourceLinkDownloadTimeoutMs);
  const fetchImpl = options.fetch ?? fetch;

  const controller = new AbortController();
  let timedOut = false;
  const onCallerAbort = (): void => {
    controller.abort(options.signal?.reason);
  };
  if (options.signal !== undefined) {
    if (options.signal.aborted) {
      options.signal.throwIfAborted();
    }
    options.signal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const timer =
    timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          controller.abort(new Error(`Download timed out after ${String(timeoutMs)} ms`));
        }, timeoutMs);
  timer?.unref?.();

  let response: Response | undefined;
  let streamStarted = false;
  let streamError: unknown;

  try {
    const fetched = await fetchWithValidatedRedirects(
      fetchImpl,
      spec.url,
      controller.signal,
      seenUrls,
    );
    response = fetched.response;
    const finalUrl = fetched.finalUrl;

    if (!response.ok) {
      throw new Error(`HTTP ${String(response.status)} from ${redactUrl(finalUrl)}`);
    }
    if (response.status === 206 || response.headers.get('content-range') !== null) {
      throw new Error(
        `Partial HTTP response (HTTP ${String(response.status)}) from ${redactUrl(finalUrl)} is not a complete resource`,
      );
    }

    const encodedTransfer = hasTransferContentEncoding(response.headers.get('content-encoding'));
    const expectedContentLength = encodedTransfer
      ? undefined
      : parseContentLength(response.headers.get('content-length'));
    if (expectedContentLength !== undefined && expectedContentLength > maxBytes) {
      throw new Error(
        `Download size (${String(expectedContentLength)} bytes) exceeds limit (${formatByteLimit(maxBytes)})`,
      );
    }

    const declaredBlockSize =
      typeof block.size === 'number' && Number.isSafeInteger(block.size) && block.size > 0
        ? block.size
        : undefined;
    if (declaredBlockSize !== undefined && declaredBlockSize > maxBytes) {
      throw new Error(
        `Declared resource size (${String(declaredBlockSize)} bytes) exceeds limit (${formatByteLimit(maxBytes)})`,
      );
    }

    const mimeType = resolveDownloadMime(block.mimeType, response.headers.get('content-type'));
    const safeName = sanitizeResourceFilename(block.name, mimeType, finalUrl);
    const fileId = `f_mcp_${randomUUID().replaceAll('-', '')}`;
    const initialSize =
      expectedContentLength ??
      declaredBlockSize ??
      (typeof block.size === 'number' && Number.isSafeInteger(block.size) && block.size >= 0
        ? block.size
        : 0);

    let totalBytes = 0;
    const body = response.body;

    const generateChunks = async function* (): AsyncGenerator<Uint8Array> {
      streamStarted = true;
      if (body === null) {
        if (expectedContentLength !== undefined && expectedContentLength > 0) {
          const err = new Error(
            `Download stream ended early: received 0 of ${String(expectedContentLength)} bytes`,
          );
          streamError = err;
          throw err;
        }
        if (declaredBlockSize !== undefined) {
          const err = new Error(
            `Download size mismatch: received 0 bytes, expected ${String(declaredBlockSize)} bytes`,
          );
          streamError = err;
          throw err;
        }
        return;
      }
      const reader = body.getReader();
      try {
        while (true) {
          controller.signal.throwIfAborted();
          const chunk = await reader.read();
          if (chunk.done) break;
          const value = chunk.value;
          if (value === undefined || value.byteLength === 0) continue;
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            const err = new Error(
              `Download size (${String(totalBytes)} bytes received) exceeds limit (${formatByteLimit(maxBytes)})`,
            );
            streamError = err;
            throw err;
          }
          yield value;
        }
        if (expectedContentLength !== undefined && totalBytes !== expectedContentLength) {
          const err = new Error(
            `Download stream ended early: received ${String(totalBytes)} of ${String(expectedContentLength)} bytes`,
          );
          streamError = err;
          throw err;
        }
        if (declaredBlockSize !== undefined && totalBytes !== declaredBlockSize) {
          const err = new Error(
            `Download size mismatch: received ${String(totalBytes)} bytes, expected ${String(declaredBlockSize)} bytes`,
          );
          streamError = err;
          throw err;
        }
      } catch (error) {
        if (streamError === undefined) {
          streamError = timedOut && timeoutMs !== undefined
            ? new Error(`Download timed out after ${String(timeoutMs)} ms`)
            : error;
        }
        throw error;
      } finally {
        await reader.cancel().catch(() => undefined);
      }
    };

    const savedPath = await store.materialize({
      fileId,
      size: initialSize,
      name: safeName,
      mimeType,
      stream: () => Readable.from(generateChunks()),
      signal: controller.signal,
    });

    options.signal?.throwIfAborted();
    if (savedPath === undefined) {
      throw new Error('Session attachment storage rejected the attachment');
    }

    return {
      ok: true,
      saved: {
        fileId,
        path: savedPath,
        reference: buildDaemonFileUrl(fileId),
        name: safeName,
        mimeType,
        size: totalBytes,
      },
    };
  } catch (error) {
    options.signal?.throwIfAborted();
    const effectiveError =
      streamError ??
      (timedOut && timeoutMs !== undefined
        ? new Error(`Download timed out after ${String(timeoutMs)} ms`)
        : error);
    return {
      ok: false,
      reason: sanitizeDiagnosticError(effectiveError, seenUrls, 'Unknown download error'),
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    options.signal?.removeEventListener('abort', onCallerAbort);
    if (response !== undefined && !streamStarted) {
      await response.body?.cancel().catch(() => undefined);
    }
  }
}

function buildResourceLinkMetadata(
  block: MCPContentBlock,
  uri: string,
  saved: SavedResourceLink,
): ResourceLinkMetadata {
  return {
    uri: formatSafeSourceSummary(uri) ?? saved.reference,
    name: saved.name,
    mimeType: saved.mimeType,
    size: saved.size,
    title:
      typeof block.title === 'string' && block.title.length > 0
        ? redactUrisInText(block.title)
        : undefined,
    description:
      typeof block.description === 'string' && block.description.length > 0
        ? redactUrisInText(block.description)
        : undefined,
  };
}

function formatSavedResourceLinkNotice(
  saved: SavedResourceLink,
  uri: string,
  extraDetail?: string,
): string {
  const safeSource = formatSafeSourceSummary(uri);
  const metaSummary =
    safeSource === undefined
      ? `Name: ${JSON.stringify(saved.name)}; MIME: ${JSON.stringify(saved.mimeType)}; size: ${String(saved.size)} bytes.`
      : `Name: ${JSON.stringify(saved.name)}; MIME: ${JSON.stringify(saved.mimeType)}; size: ${String(saved.size)} bytes; source: ${JSON.stringify(safeSource)}.`;
  const lines = [
    `MCP resource_link saved at: ${JSON.stringify(saved.path)}`,
    `Attachment reference: ${JSON.stringify(saved.reference)}`,
    metaSummary,
  ];
  if (extraDetail !== undefined && extraDetail.length > 0) {
    lines.push(extraDetail);
  }
  lines.push(
    mediaKindForMime(saved.mimeType) !== undefined
      ? 'Pass the saved path to ReadMediaFile or downstream tools to inspect or reuse the downloaded file.'
      : 'Pass the saved path to Read or downstream tools to inspect or reuse the downloaded file.',
  );
  return lines.join('\n');
}

function formatFailedResourceLinkNotice(
  block: MCPContentBlock,
  uri: string,
  reason: string,
): string {
  const safeName =
    typeof block.name === 'string' && block.name.trim().length > 0
      ? redactUrisInText(block.name.trim())
      : undefined;
  const label =
    safeName !== undefined && safeName.length > 0
      ? `${JSON.stringify(safeName)} (${JSON.stringify(block.mimeType ?? 'application/octet-stream')})`
      : JSON.stringify(block.mimeType ?? 'application/octet-stream');
  const safeSource = formatSafeSourceSummary(uri);
  const sourcePart = safeSource === undefined ? '' : ` (source: ${JSON.stringify(safeSource)})`;
  return (
    `MCP resource_link download failed for ${label}${sourcePart}: ` +
    `${reason}. ` +
    'No local file path is available. Do not repeat the MCP call automatically.'
  );
}

function buildDownloadedResourceLinkParts(
  block: MCPContentBlock,
  uri: string,
  saved: SavedResourceLink,
  providerType?: string,
): {
  readonly parts: ContentPart[];
  readonly notice: string;
  readonly omitted: boolean;
} {
  const resourceLink = buildResourceLinkMetadata(block, uri, saved);
  const attachment: ContentPartAttachment = {
    fileId: saved.fileId,
    mimeType: saved.mimeType,
    size: saved.size,
    name: saved.name,
  };
  const mediaKind = mediaKindForMime(saved.mimeType);

  if (mediaKind === 'image') {
    if (!isModelAcceptedImageMime(saved.mimeType, providerType)) {
      const unsupported = buildUnsupportedImageNotice(
        saved.mimeType,
        formatSafeSourceSummary(uri) ?? saved.reference,
        providerType,
      );
      const notice = formatSavedResourceLinkNotice(saved, uri, unsupported);
      return {
        parts: [{ type: 'text', text: notice, attachment, resourceLink }],
        notice,
        omitted: true,
      };
    }
    const notice = formatSavedResourceLinkNotice(saved, uri);
    return {
      parts: [
        { type: 'text', text: notice, resourceLink },
        {
          type: 'image_url',
          imageUrl: {
            url: saved.reference,
            id: saved.fileId,
            name: saved.name,
            mimeType: saved.mimeType,
            size: saved.size,
            attachment,
          },
        },
      ],
      notice,
      omitted: false,
    };
  }

  if (mediaKind === 'audio') {
    const notice = formatSavedResourceLinkNotice(saved, uri);
    return {
      parts: [
        { type: 'text', text: notice, resourceLink },
        {
          type: 'audio_url',
          audioUrl: {
            url: saved.reference,
            id: saved.fileId,
            name: saved.name,
            mimeType: saved.mimeType,
            size: saved.size,
            attachment,
          },
        },
      ],
      notice,
      omitted: false,
    };
  }

  if (mediaKind === 'video') {
    const notice = formatSavedResourceLinkNotice(saved, uri);
    return {
      parts: [
        { type: 'text', text: notice, resourceLink },
        {
          type: 'video_url',
          videoUrl: {
            url: saved.reference,
            id: saved.fileId,
            name: saved.name,
            mimeType: saved.mimeType,
            size: saved.size,
            attachment,
          },
        },
      ],
      notice,
      omitted: false,
    };
  }

  const notice = formatSavedResourceLinkNotice(saved, uri);
  return {
    parts: [{ type: 'text', text: notice, attachment, resourceLink }],
    notice,
    omitted: false,
  };
}
