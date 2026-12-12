/**
 * Media helpers for the transcript: structured refs for image/video/audio/file
 * content parts (replacing the old `[image]` placeholder flattening), tool
 * result media extraction (ReadMediaFile-style engine part arrays), and the
 * local-file link resolution behind clickable file paths + previews.
 *
 * Wire facts (packages/protocol/src/message.ts, kap-server messageProjection):
 *   - message image/video parts carry `source: { kind: 'url' | 'base64' | 'file' }`;
 *     base64 data is bare (no data-URL prefix), url may itself be a data: URI.
 *   - file parts are daemon upload references (file_id + name + size); the
 *     session media route resolves both canonical media and staged uploads.
 *   - tool results with media keep the raw engine part array as `output`:
 *     `[{ type: 'text', text: '<image path="/abs/x.png">' },
 *       { type: 'image_url', imageUrl: { url: 'data:…' } }, …]`.
 */

import { type Message } from '@kiki/protocol';
import { mediaUrlFromPart, parseMediaBlobRef } from '@kiki/transcript';

/** A renderable (or at least describable) media reference from a message part. */
export interface MediaRef {
  readonly kind: 'image' | 'video' | 'audio' | 'file';
  /** Ready-to-use URL: a data: URI, blob: URL, or remote http(s) URL. */
  readonly url?: string;
  /** Absolute host path, when the part references a file on disk. */
  readonly path?: string;
  /** Persisted tool-result bytes, scoped to the session and producing agent. */
  readonly blobHash?: string;
  readonly name?: string;
  readonly mime?: string;
  readonly size?: number;
  /** Canonical session-media or staged-upload id, resolved through the session. */
  readonly fileId?: string;
  /** Uncompressed original session-media id when `fileId` / `url` holds a compressed copy. */
  readonly originalFileId?: string;
  /** Absolute host path to the uncompressed original file when the displayed copy was compressed or downsampled. */
  readonly originalPath?: string;
  /** Host-persisted attachment source identity for disambiguating identical blobs sent from different directories. */
  readonly sourceId?: string;
  /** Trusted original path recorded by the engine for a SendMessage attachment with source_id. */
  readonly origin?: { readonly path: string; readonly trusted: true };
  /**
   * The transcript window omitted this attachment's source (too large or an
   * inline data URL); read it by reference when the user opens it.
   */
  readonly detail?: { readonly agentId: string; readonly attachmentId: string };
}

type ContentPart = Message['content'][number];

function mimeFromDataUrl(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  const match = /^data:([^;,]+)/.exec(url);
  return match?.[1];
}

function refFromSource(
  kind: 'image' | 'video' | 'audio',
  source: Extract<ContentPart, { type: 'image' }>['source'],
): MediaRef {
  switch (source.kind) {
    case 'base64':
      return {
        kind,
        url: `data:${source.media_type};base64,${source.data}`,
        mime: source.media_type,
      };
    case 'url':
      return mediaRefFromUrl(kind, source.url);
    case 'file':
    case 'session_media':
      return { kind, fileId: source.file_id };
  }
}

const DAEMON_FILE_RE = /^kimi-file:\/\/([^?]*)/;

/**
 * A media ref for a message part addressed by URL. Persisted history rewrites
 * inline image bytes to agent-scoped `blobref:<mime>;<sha256>` references and
 * uploads to `kimi-file://<fileId>`; neither scheme is browser-loadable, so
 * they become a blob hash / session media id the preview resolves through the
 * session media route. Anything else that a browser cannot load (an empty
 * daemon id, an unknown scheme) keeps no url, so the preview degrades to a
 * file chip instead of a broken image.
 */
export function mediaRefFromUrl(
  kind: 'image' | 'video' | 'audio',
  url: string,
  extra?: Pick<MediaRef, 'name' | 'mime' | 'size'>,
): MediaRef {
  const blobref = parseMediaBlobRef(url);
  if (blobref?.kind === 'mime') {
    return { kind, name: extra?.name, size: extra?.size, mime: blobref.mime, blobHash: blobref.hash };
  }
  const daemon = DAEMON_FILE_RE.exec(url);
  if (daemon !== null) {
    const fileId = daemon[1] ?? '';
    return { kind, ...extra, fileId: fileId === '' ? undefined : fileId };
  }
  if (!BROWSER_MEDIA_URL_RE.test(url)) return { kind, ...extra };
  return { kind, ...extra, url, mime: extra?.mime ?? mimeFromDataUrl(url) };
}

/**
 * Refine a media ref with the attachment detail read for it. A transcript
 * window that omitted an attachment only knows its id and projects it as a
 * `file`; the detail's media type identifies images, video and audio, so
 * an edited message re-sends it as session media instead of an upload id.
 */
export function mediaRefWithAttachmentDetail(
  media: MediaRef,
  attachment: { readonly mediaType: string; readonly name?: string },
): MediaRef {
  if (media.kind !== 'file') return media;
  const kind = attachment.mediaType.startsWith('image/') ? 'image'
    : attachment.mediaType.startsWith('video/') ? 'video'
    : attachment.mediaType.startsWith('audio/') ? 'audio' : undefined;
  if (kind === undefined) return media;
  return {
    ...media,
    kind,
    name: media.name ?? attachment.name,
    mime: attachment.mediaType.endsWith('/*') ? media.mime : attachment.mediaType,
  };
}

/** Collect the structured media parts of a wire message content array. */
export function mediaFromContentParts(content: readonly ContentPart[]): MediaRef[] {
  const media: MediaRef[] = [];
  for (const part of content) {
    if (part.type === 'image' || part.type === 'video' || part.type === 'audio') {
      const ref = refFromSource(part.type, part.source);
      const originalFileId =
        part.type === 'image' && part.original_file_id !== undefined && part.original_file_id !== ref.fileId
          ? part.original_file_id
          : undefined;
      media.push(
        originalFileId !== undefined
          ? { ...ref, name: part.name, originalFileId }
          : { ...ref, name: part.name },
      );
    } else if (part.type === 'file') {
      media.push({
        kind: 'file',
        fileId: part.file_id,
        name: part.name,
        mime: part.media_type,
        size: part.size,
      });
    }
  }
  return media;
}

// ---------------------------------------------------------------------------
// Tool result media
// ---------------------------------------------------------------------------

function samePublishedInlineMedia(left: string, right: string, agentId: string | undefined): boolean {
  const pattern = /^(inline|inline-content):([^:]+):[A-Za-z0-9_-]+:([0-9a-f]{64})$/u;
  const first = pattern.exec(left);
  const second = pattern.exec(right);
  return first !== null && second !== null && first[1] !== second[1] && first[2] === second[2] && first[3] === second[3] &&
    (agentId === undefined || first[2] === agentId);
}

/**
 * The media a tool call produced, as one list per file. A result reports the
 * same bytes twice when it has both a canonical attachment reference (file id,
 * name, MIME) and the engine's own content part (url, and sometimes the host
 * path the read came from). Shared identities fold normally; `sameFrameOrder`
 * additionally pairs the two lists by ordinal only when a frame's adapter
 * derived its attachment IDs from those content parts. A bounded head-prefix
 * output may omit later parts; only matching published inline revisions pair
 * its visible prefix, leaving every unseen attachment in place.
 */
export function toolResultMedia(
  references: readonly MediaRef[] | undefined,
  parts: readonly MediaRef[] | undefined,
  agentId?: string,
  sameFrameOrder = false,
  partialOutputPrefix = false,
): readonly MediaRef[] {
  const isOmittedTypedPlaceholder = (item: MediaRef, part: MediaRef): boolean =>
    item.kind === 'file' &&
    item.detail !== undefined &&
    item.fileId === undefined &&
    item.blobHash === undefined &&
    item.url === undefined &&
    item.mime === undefined &&
    item.name === undefined &&
    (part.kind === 'image' || part.kind === 'video' || part.kind === 'audio');
  const fullFrame = references !== undefined && parts !== undefined && references.length === parts.length;
  const boundedPrefix = partialOutputPrefix && references !== undefined && parts !== undefined &&
    parts.length > 0 && references.length > parts.length && parts.every((part, index) => {
      const reference = references[index]!;
      if (reference.detail !== undefined && reference.fileId === undefined) {
        return (reference.kind === part.kind || isOmittedTypedPlaceholder(reference, part)) &&
          (agentId === undefined || reference.detail.agentId === agentId);
      }
      return reference.kind === part.kind && reference.fileId !== undefined && part.fileId !== undefined &&
        (reference.fileId === part.fileId || samePublishedInlineMedia(reference.fileId, part.fileId, agentId));
    });
  const paired = sameFrameOrder && (fullFrame || boundedPrefix) && parts !== undefined && references !== undefined &&
    parts.every((part, index) => {
      const item = references[index]!;
      const blob = item.fileId === undefined ? undefined : parseMediaBlobRef(item.fileId);
      const referenceHash = item.blobHash ?? blob?.hash;
      const omittedTypedPlaceholder = isOmittedTypedPlaceholder(item, part);
      return (item.kind === part.kind || omittedTypedPlaceholder) &&
        (blob?.kind !== 'agent' || agentId === undefined || blob.agentId === agentId) &&
        (item.detail === undefined || agentId === undefined || item.detail.agentId === agentId) &&
        (referenceHash === undefined || part.blobHash === undefined || referenceHash === part.blobHash) &&
        (item.fileId === undefined || part.fileId === undefined || item.fileId === part.fileId || samePublishedInlineMedia(item.fileId, part.fileId, agentId)) &&
        (item.url === undefined || part.url === undefined || item.url === part.url);
    });
  const inputs = paired
    ? references.map((item, index): MediaRef => {
      const part = parts[index];
      if (part === undefined) return item;
      const url = item.url ?? part.url;
      const fileId = item.fileId ?? part.fileId;
      const blobHash = item.blobHash ?? part.blobHash;
      const hasLoadablePart = part.url !== undefined || part.fileId !== undefined || part.blobHash !== undefined;
      return {
        ...part, ...item,
        kind: item.kind === 'file' && item.detail !== undefined && (part.kind === 'image' || part.kind === 'video' || part.kind === 'audio')
          ? part.kind
          : item.kind,
        url,
        path: item.path ?? part.path,
        fileId,
        originalFileId: item.originalFileId ?? part.originalFileId,
        originalPath: item.originalPath ?? part.originalPath,
        blobHash,
        detail: hasLoadablePart ? undefined : (item.detail ?? part.detail),
        name: item.name ?? part.name,
        mime: item.mime ?? part.mime,
        size: item.size ?? part.size,
      };
    })
    : [...(references ?? []), ...(parts ?? [])];
  const merged: MediaRef[] = [];
  const positions = new Map<string, number>();
  for (const item of inputs) {
    const blob = item.fileId === undefined ? undefined : parseMediaBlobRef(item.fileId);
    const owner = blob?.kind === 'agent' ? blob.agentId : item.detail?.agentId ?? agentId;
    const hash = item.blobHash ?? blob?.hash;
    // One ref can name both a canonical file and its original bytes. Paths and
    // labels describe media, but cannot identify crops or individual frames.
    const identities = [
      item.fileId === undefined ? undefined : ['file', item.fileId],
      hash === undefined ? undefined : ['blob', hash],
      item.url === undefined ? undefined : ['url', item.url],
      item.detail === undefined ? undefined : ['detail', item.detail.attachmentId],
    ].filter((identity) => identity !== undefined).map((identity) => JSON.stringify([item.kind, owner, ...identity]));
    const at = identities.map((key) => positions.get(key)).find((position) => position !== undefined);
    const index = at ?? merged.length;
    for (const key of identities) positions.set(key, index);
    if (at === undefined) {
      merged.push(item);
      continue;
    }
    const kept = merged[at]!;
    merged[at] = {
      ...kept,
      url: kept.url ?? item.url,
      path: kept.path ?? item.path,
      fileId: kept.fileId ?? item.fileId,
      originalFileId: kept.originalFileId ?? item.originalFileId,
      originalPath: kept.originalPath ?? item.originalPath,
      blobHash: kept.blobHash ?? item.blobHash,
      detail: kept.detail ?? item.detail,
      name: kept.name ?? item.name,
      mime: kept.mime ?? item.mime,
      size: kept.size ?? item.size,
    };
  }
  return merged;
}

export interface ToolOutputMedia {
  /** Text parts joined, with image/video/audio wrapper tags stripped. */
  readonly text: string;
  readonly media: readonly MediaRef[];
}

const MEDIA_TAG_RE = /<(\/?)(image|video|audio)\b([^>]*)>/gi;
const MEDIA_PATH_RE = /\bpath=(?:"([^"]*)"|'([^']*)')/i;
const BROWSER_MEDIA_URL_RE = /^(?:data:|blob:|https?:\/\/)/i;

function toolMediaRef(ref: MediaRef, path: string | undefined): MediaRef {
  const url = ref.url;
  if (url?.startsWith('blobref:')) {
    const match = parseMediaBlobRef(url);
    if (match?.kind === 'mime' && match.mime.startsWith(`${ref.kind}/`)) {
      return { ...ref, url: undefined, path, mime: match.mime, blobHash: match.hash };
    }
    return { ...ref, url: undefined, path: undefined, name: path, mime: undefined };
  }
  const daemon = url === undefined ? null : DAEMON_FILE_RE.exec(url);
  if (daemon !== null) {
    // `kimi-file://<id>` addresses the session's own media store, so it is a
    // canonical file id the session read resolves — never a dead <img src>.
    const fileId = daemon[1] ?? '';
    return { ...ref, url: undefined, path, fileId: fileId === '' ? undefined : fileId };
  }
  return {
    ...ref,
    url: url !== undefined && BROWSER_MEDIA_URL_RE.test(url) ? url : undefined,
    path,
  };
}



/**
 * Split a tool result output into renderable text + media when it carries
 * engine content parts (ReadMediaFile & friends). Returns undefined for plain
 * strings, JSON-able objects, and arrays without media, so callers keep their
 * existing fallback rendering for those.
 */
export function extractToolOutputMedia(output: unknown): ToolOutputMedia | undefined {
  if (!Array.isArray(output)) return undefined;
  const media: MediaRef[] = [];
  const texts: string[] = [];
  let pending: { kind: 'image' | 'video' | 'audio'; path: string } | undefined;
  for (const item of output) {
    if (typeof item !== 'object' || item === null) continue;
    const part = item as Record<string, unknown>;
    const type = part['type'];
    const nested = type === 'image_url' ? part['imageUrl'] : type === 'audio_url' ? part['audioUrl'] : type === 'video_url' ? part['videoUrl'] : undefined;
    const ref = typeof nested === 'object' && nested !== null ? nested as Record<string, unknown> : undefined;
    const metadata = ref?.['attachment'] ?? part['attachment'];
    if (typeof metadata === 'object' && metadata !== null) {
      const attachment = metadata as Record<string, unknown>;
      if (typeof attachment['fileId'] === 'string') {
        media.push({ kind: type === 'image_url' || type === 'image' ? 'image' : type === 'video_url' || type === 'video' ? 'video' : type === 'audio_url' || type === 'audio' ? 'audio' : 'file',
          fileId: attachment['fileId'], name: typeof attachment['name'] === 'string' ? attachment['name'] : undefined,
          mime: typeof attachment['mimeType'] === 'string' ? attachment['mimeType'] : undefined,
          size: typeof attachment['size'] === 'number' ? attachment['size'] : undefined });
        if (type !== 'text') continue;
      }
    }
    if (part['type'] === 'text') {
      const text = part['text'];
      if (typeof text !== 'string') continue;
      for (const tag of text.matchAll(MEDIA_TAG_RE)) {
        const kind = tag[2]?.toLowerCase() as 'image' | 'video' | 'audio';
        if (tag[1] === '/') {
          if (pending?.kind === kind) pending = undefined;
        } else {
          const path = MEDIA_PATH_RE.exec(tag[3] ?? '')?.slice(1).find((value) => value !== undefined && value !== '');
          pending = path === undefined ? undefined : { kind, path };
        }
      }
      const cleaned = text.replaceAll(MEDIA_TAG_RE, '').trim();
      if (cleaned !== '') texts.push(cleaned);
      continue;
    }
    const engineRef = type === 'image_url' || type === 'video_url' || type === 'audio_url' ? mediaUrlFromPart(part) : undefined;
    if (engineRef !== undefined) {
      const originalFileId =
        engineRef.kind === 'image' && typeof ref?.['originalFileId'] === 'string'
          ? ref['originalFileId']
          : undefined;
      media.push(toolMediaRef({
        kind: engineRef.kind,
        url: engineRef.url,
        mime: mimeFromDataUrl(engineRef.url),
        ...(originalFileId !== undefined ? { originalFileId } : {}),
      }, pending?.kind === engineRef.kind ? pending.path : undefined));
      pending = undefined;
      continue;
    }
    if (part['type'] === 'image' || part['type'] === 'video' || part['type'] === 'audio') {
      const source = part['source'];
      if (typeof source === 'object' && source !== null) {
        const refPart = refFromSource(part['type'], source as Extract<ContentPart, { type: 'image' }>['source']);
        const rawOriginalFileId = part['type'] === 'image' && typeof part['original_file_id'] === 'string'
          ? part['original_file_id']
          : undefined;
        const withOriginal = rawOriginalFileId !== undefined && rawOriginalFileId !== refPart.fileId
          ? { ...refPart, originalFileId: rawOriginalFileId }
          : refPart;
        media.push(toolMediaRef(
          withOriginal,
          pending?.kind === part['type'] ? pending.path : undefined,
        ));
        pending = undefined;
      }
    }
  }
  if (media.length === 0) return undefined;
  return { text: texts.join('\n'), media };
}

const DOWNSAMPLED_TOOL_NOTE_RE = /The attached image was downsampled to /;
const REGION_CROP_TOOL_NOTE_RE = /Showing region \(/;
const NON_HOST_PATH_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

function isHostFilesystemPath(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed === '') return false;
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) return true;
  return !NON_HOST_PATH_SCHEME_RE.test(trimmed);
}

/**
 * Attach `originalPath` to image media produced by a full-image downsampled
 * `ReadMediaFile` call so the lightbox can load the uncompressed source file
 * from disk while timeline thumbnails stay on the saved blob preview.
 * Region crops and SSH remote reads are strictly excluded.
 */
export function enrichDownsampledToolMedia(
  media: readonly MediaRef[],
  context: {
    readonly args?: unknown;
    readonly note?: string;
  },
): readonly MediaRef[] {
  if (media.length === 0) return media;
  const note = context.note;
  if (note === undefined || !DOWNSAMPLED_TOOL_NOTE_RE.test(note) || REGION_CROP_TOOL_NOTE_RE.test(note)) {
    return media;
  }
  const args =
    context.args !== null && typeof context.args === 'object' && !Array.isArray(context.args)
      ? (context.args as Record<string, unknown>)
      : undefined;
  if (args?.['region'] !== undefined) return media;
  if (typeof args?.['host'] === 'string' && args['host'].trim() !== '') return media;
  const argPath = typeof args?.['path'] === 'string' && isHostFilesystemPath(args['path'])
    ? args['path'].trim()
    : undefined;
  let changed = false;
  const enriched = media.map((item) => {
    if (item.kind !== 'image' || item.originalPath !== undefined) return item;
    const candidate = item.path !== undefined && isHostFilesystemPath(item.path)
      ? item.path.trim()
      : argPath;
    if (candidate === undefined) return item;
    changed = true;
    return { ...item, originalPath: candidate };
  });
  return changed ? enriched : media;
}

export * from './fileLinks';
export { formatBytes } from '../util/bytes';
