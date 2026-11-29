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
      media.push({ ...refFromSource(part.type, part.source), name: part.name });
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
      media.push(toolMediaRef({
        kind: engineRef.kind,
        url: engineRef.url,
        mime: mimeFromDataUrl(engineRef.url),
      }, pending?.kind === engineRef.kind ? pending.path : undefined));
      pending = undefined;
      continue;
    }
    if (part['type'] === 'image' || part['type'] === 'video' || part['type'] === 'audio') {
      const source = part['source'];
      if (typeof source === 'object' && source !== null) {
        media.push(toolMediaRef(
          refFromSource(part['type'], source as Extract<ContentPart, { type: 'image' }>['source']),
          pending?.kind === part['type'] ? pending.path : undefined,
        ));
        pending = undefined;
      }
    }
  }
  if (media.length === 0) return undefined;
  return { text: texts.join('\n'), media };
}

// ---------------------------------------------------------------------------
// File link resolution + preview classification
// ---------------------------------------------------------------------------

const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;
const WINDOWS_ROOTED_RE = /^\/[A-Za-z]:[\\/]/;
const UNC_RE = /^\\\\/;
const HOME_ABS_RE = /^~[\\/]/;
const SCHEME_RE = /^[a-z][a-z\d+.-]*:/i;
const EXTERNAL_SCHEME_RE = /^(?:https?|ftp|ws|wss|mailto|tel|sms|ms|app|blob|data|javascript|about|urn|magnet|tg|weixin|vscode|cursor|ssh|kiki|kiki-relay|file):/i;
/** Bare or ./ ../-prefixed relative tokens that look like files (have an extension). */
const RELATIVE_FILE_RE = /^\.?\.?[\\/]|^(?:[^/\\]+[/\\])*[^/\\]+\.[A-Za-z0-9]{1,10}(?:$|[^A-Za-z0-9])/u;
const FILE_EXTENSION_RE = /(?:^|[\\/])[^/\\\s.][^/\\\s]*\.[A-Za-z][A-Za-z0-9]{0,9}(?:$|[?#])/u;
const IPV4_HOST_RE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?::(\d{1,5}))?$/u;
const IPV6_HOST_RE = /^\[[0-9a-fA-F:]+\](?::(\d{1,5}))?$/u;
const LOCALHOST_HOST_RE = /^localhost(?::(\d{1,5}))?$/i;
const WWW_HOST_RE = /^www\.[a-z\d](?:[a-z\d-]*[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]*[a-z\d])?)+(?::(\d{1,5}))?$/i;
const DNS_HOST_RE = /^([a-z\d](?:[a-z\d-]*[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]*[a-z\d])?)+)(?::(\d{1,5}))?$/i;
const CJK_PREFIXED_ASCII_RE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+([A-Za-z0-9].*)$/u;

/** Unambiguous web TLDs that do not collide with code identifiers or file extensions. */
const CORE_WEB_TLDS = new Set([
  'com', 'org', 'net', 'edu', 'gov', 'mil', 'int', 'io', 'ai', 'art',
  'cn', 'uk', 'jp', 'de', 'fr', 'au', 'ca', 'eu', 'hk', 'tw', 'sg', 'kr',
  'nl', 'se', 'ch', 'ru', 'br', 'gg', 'xyz', 'vip', 'icu',
  'cloud', 'tech', 'online', 'site', 'biz', 'ly', 'arpa',
]);

/**
 * Web TLDs that are common words or extensions when bare 2-label (`Kiki.app`, `api.docs`,
 * `room.chat`, `agent.bot`), so require `/path`, `:port`, or `>= 3` host labels
 * (`my.vercel.app`, `web.dev/learn`, `linux.do/t/123`).
 */
const SUBDOMAIN_OR_PATH_WEB_TLDS = new Set([
  'dev', 'app', 'do', 'page', 'blog', 'shop', 'store', 'news', 'studio', 'design',
  'network', 'digital', 'space', 'world', 'live', 'wiki', 'docs', 'chat', 'bot',
  'codes', 'media', 'tools', 'systems', 'works', 'me', 'co', 'us', 'tv', 'fm', 'im',
  'es', 'cz', 'fi', 'dk', 'be', 'nz', 'mx', 'vn',
]);

/**
 * TLDs that frequently appear as file extensions or JS/TS property chains (`session.id`,
 * `console.info`, `button.click`, `task.run`, `meson.build`, `config.local`, `env.example`,
 * `rect.top`, `router.link`, `build.sh`, `app.pro`), so only treat as network hosts with
 * `/path` or `:port`.
 */
const PATH_OR_PORT_ONLY_TLDS = new Set([
  'sh', 'cc', 'to', 'so', 'in', 'pl', 'rs', 'is', 'it', 'at', 'no',
  'id', 'info', 'click', 'run', 'build', 'link', 'top', 'pro',
  'local', 'internal', 'lan', 'home', 'localhost', 'test', 'example', 'invalid',
  'my', 'ph', 'th',
]);

const MACOS_APP_BUNDLE_RE = /^[^/]+\.app\/Contents(?:\/|$)/i;

const LOCAL_NETWORK_TLDS = new Set(['local', 'internal', 'lan', 'home', 'arpa', 'localhost']);

function isValidPort(portText: string | undefined): boolean {
  if (portText === undefined) return true;
  const port = Number(portText);
  return Number.isSafeInteger(port) && port >= 1 && port <= 65535;
}

function canParseWebUrl(url: string): boolean {
  if (typeof URL.canParse === 'function') return URL.canParse(url);
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
}

export interface FileReference {
  readonly path: string;
  /** One-based source position, separate from the filesystem path. */
  readonly line?: number;
  readonly column?: number;
  /** Inclusive one-based end line for a line range citation. */
  readonly endLine?: number;
  /** A Markdown heading fragment, without the leading hash. */
  readonly heading?: string;
  /** The target named a position that could not be represented safely. */
  readonly invalidTarget?: boolean;
}

function isExternalReferenceScheme(path: string): boolean {
  if (WINDOWS_ABS_RE.test(path)) return false;
  if (/^file:\/\//i.test(path)) return false;
  if (path.includes('://')) return true;
  if (!SCHEME_RE.test(path)) return false;
  return EXTERNAL_SCHEME_RE.test(path);
}

/**
 * True when an unrooted token names a web host (`www.example.com`, `havetml.com/f/...`,
 * `app.devin.ai`, `localhost:5173`, `127.0.0.1:8080/index.html`, `bun.sh/docs`)
 * rather than a workspace-relative file path. Explicit local roots (`./`, `../`,
 * `/`, `~/`, `C:\`, `file://`) always return false.
 */
export function isNetworkHostTarget(raw: string): boolean {
  const value = raw.trim();
  if (
    value === ''
    || /\s/u.test(value)
    || value.includes('\\')
    || value.startsWith('./')
    || value.startsWith('../')
    || value.startsWith('/')
    || value.startsWith('~/')
    || WINDOWS_ABS_RE.test(value)
    || /^file:\/\//i.test(value)
    || isExternalReferenceScheme(value)
  ) {
    return false;
  }
  const sepIndex = value.search(/[/?#]/u);
  const firstSegment = sepIndex === -1 ? value : value.slice(0, sepIndex);
  if (firstSegment === '') return false;
  const hasSlash = value.includes('/');

  const localhostMatch = LOCALHOST_HOST_RE.exec(firstSegment);
  if (localhostMatch !== null) {
    return isValidPort(localhostMatch[1]) && canParseWebUrl(`http://${value}`);
  }
  const ipv4Match = IPV4_HOST_RE.exec(firstSegment);
  if (ipv4Match !== null) {
    return isValidPort(ipv4Match[1]) && canParseWebUrl(`http://${value}`);
  }
  const ipv6Match = IPV6_HOST_RE.exec(firstSegment);
  if (ipv6Match !== null) {
    return isValidPort(ipv6Match[1]) && canParseWebUrl(`http://${value}`);
  }
  const wwwMatch = WWW_HOST_RE.exec(firstSegment);
  if (wwwMatch !== null) {
    return isValidPort(wwwMatch[1]) && canParseWebUrl(`https://${value}`);
  }
  const dnsMatch = DNS_HOST_RE.exec(firstSegment);
  if (dnsMatch === null || !isValidPort(dnsMatch[2])) return false;
  if (MACOS_APP_BUNDLE_RE.test(value)) return false;
  const host = dnsMatch[1]!.toLowerCase();
  const port = dnsMatch[2];
  const labels = host.split('.');
  const labelCount = labels.length;
  const tld = labels[labelCount - 1]!;
  if (CORE_WEB_TLDS.has(tld)) {
    return canParseWebUrl(`https://${value}`);
  }
  if (SUBDOMAIN_OR_PATH_WEB_TLDS.has(tld) && (hasSlash || port !== undefined || labelCount >= 3)) {
    return canParseWebUrl(`https://${value}`);
  }
  if (PATH_OR_PORT_ONLY_TLDS.has(tld) && (hasSlash || port !== undefined)) {
    return canParseWebUrl(`${LOCAL_NETWORK_TLDS.has(tld) ? 'http' : 'https'}://${value}`);
  }
  if (port !== undefined && hasSlash) {
    return canParseWebUrl(`http://${value}`);
  }
  return false;
}

/** Normalize a bare network host target (`www.example.com`, `localhost:5173`) to an absolute http(s) URL. */
export function normalizeNetworkHostHref(raw: string): string {
  const value = raw.trim();
  if (value === '' || isExternalReferenceScheme(value)) return value;
  const sepIndex = value.search(/[/?#]/u);
  const firstSegment = sepIndex === -1 ? value : value.slice(0, sepIndex);
  if (
    LOCALHOST_HOST_RE.test(firstSegment)
    || IPV4_HOST_RE.test(firstSegment)
    || IPV6_HOST_RE.test(firstSegment)
  ) {
    return `http://${value}`;
  }
  const hostOnly = firstSegment.replace(/:\d{1,5}$/u, '').toLowerCase();
  const dot = hostOnly.lastIndexOf('.');
  const tld = dot >= 0 ? hostOnly.slice(dot + 1) : '';
  return LOCAL_NETWORK_TLDS.has(tld) ? `http://${value}` : `https://${value}`;
}

function isFileLookingPath(path: string): boolean {
  return /^file:\/\//i.test(path)
    || WINDOWS_ABS_RE.test(path)
    || UNC_RE.test(path)
    || HOME_ABS_RE.test(path)
    || path.startsWith('/')
    || path.startsWith('./')
    || path.startsWith('../')
    || /[\\/]/u.test(path)
    || RELATIVE_FILE_RE.test(path);
}

function isMarkdownPath(path: string): boolean {
  const base = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
  return /\.(?:md|markdown|mdx)$/i.test(base);
}

function decodeReferencePart(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function positiveReferenceNumber(value: string): number | undefined {
  if (!/^\d+$/u.test(value)) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

function positionReference(
  path: string,
  lineText: string,
  columnText: string | undefined,
  endLineText?: string,
): FileReference {
  const line = positiveReferenceNumber(lineText);
  const column = columnText === undefined ? undefined : positiveReferenceNumber(columnText);
  const endLine = endLineText === undefined ? undefined : positiveReferenceNumber(endLineText);
  if (line === undefined || (columnText !== undefined && column === undefined) ||
      (endLineText !== undefined && (endLine === undefined || endLine < line))) {
    return { path, invalidTarget: true };
  }
  if (endLineText === undefined) return { path, line, column };
  return { path, line, column, endLine };
}

function splitFilePosition(value: string): FileReference {
  if (isExternalReferenceScheme(value) || isNetworkHostTarget(value)) return { path: value };
  const colonPosition = /^(.*?):(\d+)(?::(\d+))?$/u.exec(value);
  if (colonPosition !== null && isFileLookingPath(colonPosition[1]!)) {
    return positionReference(colonPosition[1]!, colonPosition[2]!, colonPosition[3]);
  }

  const hashIndex = value.indexOf('#');
  if (hashIndex === -1) return { path: value };
  const path = value.slice(0, hashIndex);
  const fragment = value.slice(hashIndex + 1);
  if (!isFileLookingPath(path)) return { path: value };

  const lineRange = /^L(\d+)-L(\d+)$/u.exec(fragment);
  if (lineRange !== null) return positionReference(path, lineRange[1]!, undefined, lineRange[2]!);
  const hashPosition = /^L(\d+)(?:C(\d+))?$/u.exec(fragment);
  if (hashPosition !== null) return positionReference(path, hashPosition[1]!, hashPosition[2]);

  if (isMarkdownPath(path) && fragment !== '') return { path, heading: decodeReferencePart(fragment) };
  if (/^L(?:\d|$)/u.test(fragment)) return { path, invalidTarget: true };
  // A non-Markdown hash is potentially a literal filename character. Keep it
  // intact unless it was an explicit line citation handled above.
  return { path: value };
}

/**
 * Streamdown's sanitize+harden pipeline drops or mangles local-file link
 * targets (`file:` and `C:` protocols are stripped, `./x` is resolved against
 * a dummy origin). Markdown rewrites file-ish link URLs to this sentinel path
 * at the remark layer (where the pristine URL is still available); the anchor
 * component unwraps it back to the original target. See Markdown.tsx.
 */
export const FILE_LINK_SENTINEL = '/__kiki-file/';
export const FILE_TEXT_REFERENCE_SENTINEL = '/__kiki-reference/';

/** True when a markdown link target names a local file (any platform form). */
export function isLocalFileLinkTarget(url: string): boolean {
  if (isExternalReferenceScheme(url) || isNetworkHostTarget(url)) return false;
  const path = splitFilePosition(url).path;
  if (/^file:\/\//i.test(path)) return true;
  if (isExternalReferenceScheme(path) || isNetworkHostTarget(path)) return false;
  if (WINDOWS_ABS_RE.test(path) || UNC_RE.test(path) || /^\/[A-Za-z]:[\\/]/.test(path) || HOME_ABS_RE.test(path)) return true;
  if (path.startsWith('/')) return false; // posix absolute passes sanitize untouched
  return RELATIVE_FILE_RE.test(path);
}

/** Wrap a local-file link target in the sentinel, undefined when not a file. */
export function wrapFileLinkTarget(url: string, literalPath = false): string | undefined {
  return isLocalFileLinkTarget(url)
    ? `${literalPath ? FILE_TEXT_REFERENCE_SENTINEL : FILE_LINK_SENTINEL}${encodeURIComponent(url.toWellFormed())}`
    : undefined;
}

/** Unwrap a sentinel href back to the original link target. */
export function unwrapFileLinkTarget(href: string): string | undefined {
  const prefix = href.startsWith(FILE_TEXT_REFERENCE_SENTINEL) ? FILE_TEXT_REFERENCE_SENTINEL : FILE_LINK_SENTINEL;
  if (!href.startsWith(prefix)) return undefined;
  try {
    return decodeURIComponent(href.slice(prefix.length));
  } catch {
    return undefined;
  }
}

const APP_ROUTE_PREFIXES = ['/new', '/s', '/r', '/rooms', '/board', '/cron', '/memory', '/activity', '/personas', '/settings', '/usage', '/capabilities', '/spaces', '/p', '/h'];

/** Href targets react-router should keep handling (app routes, not files). */
export function isAppRouteHref(href: string): boolean {
  const path = href.split(/[?#]/, 1)[0]!;
  if (path === '/') return true;
  return APP_ROUTE_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

function parseFileUrl(value: string): { readonly path: string; readonly suffix: string } | undefined {
  if (!/^file:\/\//i.test(value)) return undefined;
  const hashIndex = value.indexOf('#');
  const queryIndex = value.indexOf('?');
  const suffixIndex = [hashIndex, queryIndex].filter((index) => index >= 0).toSorted((a, b) => a - b)[0];
  const urlValue = suffixIndex === undefined ? value : value.slice(0, suffixIndex);
  const suffix = suffixIndex === undefined ? '' : value.slice(suffixIndex);
  try {
    const url = new URL(urlValue);
    let path = decodeURIComponent(url.pathname);
    // file:///C:/work/x → C:/work/x
    if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
    if (url.hostname !== '' && url.hostname !== 'localhost') path = `//${url.hostname}${path}`;
    return path === '' ? undefined : { path, suffix };
  } catch {
    return undefined;
  }
}

/** Join a workspace cwd with a relative reference, resolving . and .. segments. */
export function joinPath(base: string, ...relative: string[]): string {
  const combined = `${base.replace(/[\\/]+$/, '')}/${relative.join('/')}`.replaceAll('\\', '/');
  const drive = WINDOWS_ABS_RE.test(combined);
  const absolute = drive || combined.startsWith('/');
  const unc = combined.startsWith('//');
  const rootDepth = unc ? 2 : drive ? 1 : 0;
  const stack: string[] = [];
  for (const segment of combined.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (stack.length > rootDepth && stack.at(-1) !== '..') stack.pop();
      else if (!absolute) stack.push('..');
      continue;
    }
    stack.push(segment);
  }
  return `${unc ? '//' : absolute && !drive ? '/' : ''}${stack.join('/')}${drive && stack.length === 1 ? '/' : ''}`;
}

/**
 * Normalize a raw filesystem path and resolve relative paths against `cwd`.
 * Unlike `resolveFileReference`, this preserves literal `%` and `:line` text.
 */
export function resolveHostPath(path: string, cwd?: string): string {
  const normalized = WINDOWS_ROOTED_RE.test(path) ? path.slice(1) : path;
  if (
    normalized === ''
    || WINDOWS_ABS_RE.test(normalized)
    || UNC_RE.test(normalized)
    || HOME_ABS_RE.test(normalized)
    || normalized.startsWith('//')
    || normalized.startsWith('/')
  ) {
    return normalized;
  }
  if (cwd === undefined) return normalized;
  const base = cwd.trim();
  if (base === '') return normalized;
  return joinPath(WINDOWS_ROOTED_RE.test(base) ? base.slice(1) : base, normalized);
}

/**
 * Resolve a markdown link target to an absolute host file path, or undefined
 * when the href is not a file reference (external URL, app route, anchor).
 * Relative references need the session cwd or document directory to anchor against.
 * Use literalPath for prose/inline-code citations: their percent characters are
 * filename bytes, unlike URL-encoded hrefs. Explicit file:// URIs decode once.
 */
export function resolveFileReference(href: string, cwd: string | undefined, literalPath = false): FileReference | undefined {
  const value = href.trim();
  if (
    value === ''
    || value.startsWith('#')
    || value.startsWith('//')
    || isAppRouteHref(value)
    || isExternalReferenceScheme(value)
    || isNetworkHostTarget(value)
  ) {
    return undefined;
  }
  // Split before URL decoding: %3A and %23 can name literal filename characters.
  let reference = splitFilePosition(value);
  let path = reference.path;
  const fileUrl = parseFileUrl(path);
  if (fileUrl !== undefined) {
    path = fileUrl.path;
    if (fileUrl.suffix !== '') reference = splitFilePosition(`${path}${fileUrl.suffix}`);
  }
  if (isExternalReferenceScheme(path) || isNetworkHostTarget(path)) return undefined;
  if (fileUrl === undefined && !literalPath) path = decodeReferencePart(path);
  // Only the explicit slash + drive-root form is Windows, not arbitrary POSIX paths.
  if (/^\/[A-Za-z]:[\\/]/.test(path)) path = path.slice(1);
  if (WINDOWS_ABS_RE.test(path) || UNC_RE.test(path) || HOME_ABS_RE.test(path)) return { ...reference, path };
  if (path.startsWith('/')) return isAppRouteHref(path) ? undefined : { ...reference, path };
  if (cwd === undefined || cwd.trim() === '' || !RELATIVE_FILE_RE.test(path)) return undefined;
  const base = /^\/[A-Za-z]:[\\/]/.test(cwd) ? cwd.slice(1) : cwd;
  return { ...reference, path: joinPath(base, path) };
}

function codeSpanRanges(text: string): readonly (readonly [number, number])[] {
  const ranges: Array<readonly [number, number]> = [];
  const delimiters = /`+/gu;
  let opening: { readonly start: number; readonly length: number } | undefined;
  for (const match of text.matchAll(delimiters)) {
    const start = match.index ?? 0;
    const length = match[0].length;
    if (opening === undefined) {
      opening = { start, length };
    } else if (length === opening.length) {
      ranges.push([opening.start, start + length]);
      opening = undefined;
    }
  }
  if (opening !== undefined) ranges.push([opening.start, text.length]);
  return ranges;
}

function trimReferencePunctuation(value: string): { readonly start: number; readonly end: number } {
  let start = 0;
  let end = value.length;
  while (start < end && /[<([{"'“‘*_（【《「『〈]/u.test(value[start]!)) start += 1;
  while (end > start && /[)\]}>.,;:!?"'”’*_，。；：！？、）】》」』〉]/u.test(value[end - 1]!)) end -= 1;
  return { start, end };
}

const CAPITALIZED_JS_LIB_RE = /^[A-Z][A-Za-z0-9]*\.js$/;
const TIMESTAMP_LIKE_FILE_RE = /^\d{1,2}:\d{2}(?::\d{2})?\./;
const BARE_PROSE_IDENTIFIERS = new Set(['console.log', 'process.env']);
const EXTRA_BARE_FILE_EXTS = new Set([
  'zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'dmg', 'exe', 'msi', 'apk', 'ipa', 'deb', 'rpm', 'whl', 'wasm',
  'so', 'dll', 'dylib', 'bin', 'dat', 'db', 'sqlite', 'sqlite3', 'parquet', 'arrow', 'feather', 'npy', 'npz', 'pt', 'pth', 'ckpt', 'onnx', 'safetensors',
  'glb', 'gltf', 'stl', 'obj', 'fbx', 'step', 'stp', 'blend', 'psd', 'fig', 'sketch', 'ttf', 'otf', 'woff', 'woff2',
  'doc', 'xls', 'ppt', 'rtf', 'epub', 'tex', 'bib', 'rst', 'adoc', 'patch', 'diff', 'pem', 'crt', 'cer', 'key', 'pub', 'p12',
  'proto', 'avsc', 'tf', 'tfvars', 'hcl', 'nix', 'zig', 'sv', 'vhd', 'dart', 'ex', 'exs', 'erl', 'hrl', 'clj', 'cljs',
  'scala', 'groovy', 'hs', 'ml', 'mli', 'fs', 'fsx', 'elm', 'nim', 'jl', 'f90', 'asm', 'map', 'bak', 'tmp', 'sample', 'dist',
  'local', 'example', 'info', 'app', 'build', 'run', 'pro',
]);

let cachedBareFileExts: ReadonlySet<string> | undefined;
function scannableBareExts(): ReadonlySet<string> {
  if (cachedBareFileExts === undefined) {
    cachedBareFileExts = new Set([
      ...IMAGE_EXTS,
      ...MARKDOWN_EXTS,
      ...PDF_EXTS,
      ...OFFICE_EXTS,
      ...VIDEO_EXTS,
      ...AUDIO_EXTS,
      ...TEXT_EXTS,
      ...EXTRA_BARE_FILE_EXTS,
    ]);
  }
  return cachedBareFileExts;
}

function isScannableFileReference(target: string, followedByOpenParen = false): boolean {
  if (target === '' || target.startsWith('-') || target.startsWith(':') || target.includes('@') || target.includes('=')) return false;
  if (target.startsWith('//') || target.startsWith('/') && !WINDOWS_ABS_RE.test(target) && !WINDOWS_ROOTED_RE.test(target)) return false;
  if (isExternalReferenceScheme(target) || isNetworkHostTarget(target)) return false;
  const cjkPrefixed = CJK_PREFIXED_ASCII_RE.exec(target);
  if (cjkPrefixed !== null && (isExternalReferenceScheme(cjkPrefixed[1]!) || isNetworkHostTarget(cjkPrefixed[1]!))) {
    return false;
  }
  const parsed = splitFilePosition(target);
  const path = parsed.path;
  if (isExternalReferenceScheme(path) || isNetworkHostTarget(path)) return false;
  if (!FILE_EXTENSION_RE.test(path)) return false;
  const hasPathSeparator = path.includes('/') || path.includes('\\');
  if (!hasPathSeparator) {
    if (followedByOpenParen) return false;
    if (TIMESTAMP_LIKE_FILE_RE.test(path)) return false;
    const hasExplicitPosition = parsed.line !== undefined || parsed.heading !== undefined;
    if (!hasExplicitPosition) {
      if (CAPITALIZED_JS_LIB_RE.test(path)) return false;
      if (BARE_PROSE_IDENTIFIERS.has(path.toLowerCase())) return false;
    }
    const ext = extOf(path);
    if (ext === '' || !scannableBareExts().has(ext)) return false;
  }
  return true;
}

/**
 * Find file-looking references in Markdown plain prose without parsing links or
 * inline code. Returned offsets are JavaScript string offsets and target keeps
 * the original spelling for the resolver to interpret later.
 */
export function findFileReferences(text: string): readonly { start: number; end: number; target: string }[] {
  const references: Array<{ start: number; end: number; target: string }> = [];
  const codeSpans = codeSpanRanges(text);
  let codeSpanIndex = 0;
  const tokens = /(?:[a-z][a-z\d+.-]*:\/\/)?\[[0-9a-fA-F:]+\](?::\d{1,5})?(?:\/[^\s<>"'()`\u005B\u005D{},;!?，。；：！？、（）【】「」『』〈〉《》“”‘’]*)?|[^\s<>"'()`\u005B\u005D{},;!?，。；：！？、（）【】「」『』〈〉《》“”‘’]+/gu;
  for (const token of text.matchAll(tokens)) {
    const tokenStart = token.index ?? 0;
    const tokenText = token[0];
    const trimmed = trimReferencePunctuation(tokenText);
    const start = tokenStart + trimmed.start;
    const end = tokenStart + trimmed.end;
    if (start >= end) continue;
    while (codeSpanIndex < codeSpans.length && codeSpans[codeSpanIndex]![1] <= start) {
      codeSpanIndex += 1;
    }
    if (codeSpanIndex < codeSpans.length && end > codeSpans[codeSpanIndex]![0]) continue;
    const target = text.slice(start, end);
    const followedByOpenParen = text[end] === '(';
    if (!isScannableFileReference(target, followedByOpenParen)) continue;
    references.push({ start, end, target });
  }
  return references;
}

/** Path-only compatibility helper for filesystem operations. */
export function resolveFileHref(href: string, cwd: string | undefined): string | undefined {
  return resolveFileReference(href, cwd)?.path;
}

export type PreviewKind = 'image' | 'markdown' | 'text' | 'video' | 'audio' | 'pdf' | 'office' | 'binary';
export type DocumentPreviewFormat = 'pdf' | 'docx' | 'xlsx' | 'pptx';

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif', 'bmp', 'ico']);
const MARKDOWN_EXTS = new Set(['md', 'markdown', 'mdx']);
const PDF_EXTS = new Set(['pdf']);
const OFFICE_EXTS = new Set(['docx', 'xlsx', 'pptx']);
// Common video containers. Playback still depends on the codecs the runtime's
// HTML5 stack ships; an unplayable one degrades to the download fallback.
const VIDEO_EXTS = new Set(['mp4', 'm4v', 'webm', 'mov', 'mkv', 'avi', 'mpg', 'mpeg', '3gp', 'ogv']);
const AUDIO_EXTS = new Set(['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac', 'opus']);
const TEXT_EXTS = new Set([
  'txt', 'log', 'csv', 'tsv', 'json', 'jsonc', 'jsonl', 'ipynb', 'xml', 'yml', 'yaml', 'toml',
  'ini', 'cfg', 'conf', 'env', 'properties', 'lock',
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'mts', 'cts', 'css', 'scss', 'less',
  'html', 'htm', 'xhtml', 'vue', 'svelte', 'astro',
  'py', 'pyi', 'rb', 'go', 'rs', 'java', 'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'cs',
  'swift', 'kt', 'kts', 'm', 'mm', 'php', 'pl', 'pm', 'r', 'lua', 'sql', 'graphql',
  'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd',
  'dockerfile', 'makefile', 'cmake', 'mk', 'gradle',
  'gitignore', 'gitattributes', 'editorconfig', 'npmrc', 'nvmrc',
]);

export function basenameOf(path: string): string {
  const normalized = path.replace(/[\\/]+$/, '');
  const index = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
  return index === -1 ? normalized : normalized.slice(index + 1);
}

export function extOf(path: string): string {
  const base = basenameOf(path);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) {
    // Extension-less (or dotfile) known filenames classify by their whole name.
    const lower = base.toLowerCase().replace(/^\.+/, '');
    return TEXT_EXTS.has(lower) ? lower : '';
  }
  return base.slice(dot + 1).toLowerCase();
}

/** Route a path to its preview renderer by extension. */
export function previewKindOf(path: string): PreviewKind {
  const ext = extOf(path);
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (MARKDOWN_EXTS.has(ext)) return 'markdown';
  if (TEXT_EXTS.has(ext)) return 'text';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  if (PDF_EXTS.has(ext)) return 'pdf';
  if (OFFICE_EXTS.has(ext)) return 'office';
  // Extension-less files are usually scripts/config; the text view degrades
  // gracefully on the rare binary one.
  if (ext === '') return 'text';
  return 'binary';
}

export function documentPreviewFormatOf(path: string): DocumentPreviewFormat | undefined {
  const ext = extOf(path);
  if (PDF_EXTS.has(ext)) return 'pdf';
  if (OFFICE_EXTS.has(ext)) return ext as Exclude<DocumentPreviewFormat, 'pdf'>;
  return undefined;
}

export { formatBytes } from '../util/bytes';
