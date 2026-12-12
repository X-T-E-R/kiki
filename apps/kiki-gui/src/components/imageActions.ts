import { useEffect, useRef, useSyncExternalStore } from 'react';
import { resolveHostPath } from '@kiki/session-core/composer/media';
import type { I18nKey } from '@kiki/session-core/i18n';

import { copyImageToClipboard, copyTextToClipboard, isPngBlob, readBlobBytes } from '../lib/clipboard';
import type { KikiClient } from '../lib/client';
import { browserSaveSink, bufferedSaveSink } from '../host/saveSink';
import { isDesktopHostKind, type HostAdapter, type HostSaveSink } from '../host/host';
import {
  classifyResource,
  isKikiComputer,
  resourceActions,
  type KikiComputerConnection,
  type PreviewResource,
} from '../state/previewResource';
import type { MiniMenuEntry } from './MiniContextMenu';
import { isRemoteUnavailableError, readPreviewFileBytes } from './preview/workspaceFileRead';

const COPY_IMAGE = 'media.copyImage' as I18nKey;
const URL_SCHEME = /^(?:https?|data|blob|kimi-file|blobref):/i;

export function isOnKikiComputer(connection: KikiComputerConnection | null | undefined): boolean {
  const pageUrl = typeof window !== 'undefined' ? window.location.href : undefined;
  return isKikiComputer(connection, { pageUrl });
}

/**
 * Compatibility helper retained only for same-session HTML attachment routing
 * in `message/MessageRow.tsx` (outside the preview write slice); show/open/copy
 * actions never call this and always gate fail-closed via `isOnKikiComputer`.
 */
export function isRemoteConnection(connection: KikiComputerConnection | null | undefined): boolean {
  if (connection === null || connection === undefined) return false;
  if (connection.scopeId?.startsWith('ssh:') || connection.scopeId === 'direct:peer') return true;
  if (connection.connectionSource === 'remote' || connection.connectionSource === 'app-shell') return true;
  return Boolean(connection.spaceKey?.startsWith('remote:'));
}

export function localImagePath(path: string | undefined): string | undefined {
  if (path === undefined) return undefined;
  const trimmed = path.trim();
  if (trimmed === '' || URL_SCHEME.test(trimmed)) return undefined;
  return trimmed;
}

export function hostActionPath(path: string, cwd?: string): string {
  return resolveHostPath(path, cwd);
}

export function httpImageLink(url: string | undefined): string | undefined {
  if (url === undefined || !/^https?:\/\//i.test(url)) return undefined;
  return url;
}

export function mediaOutcomeKey(item: { sessionId?: string; url?: string; fileId?: string; path?: string }): string | undefined {
  if (item.fileId !== undefined && item.fileId !== '') return `file:${item.sessionId ?? ''}:${item.fileId}`;
  if (localImagePath(item.path) !== undefined) return `path:${item.sessionId ?? ''}:${item.path}`;
  if (item.url !== undefined && item.url !== '') return `url:${item.url}`;
  return undefined;
}

const readyGeneration = new Map<string, number>();
const listeners = new Set<() => void>();

export function noteMediaReady(key: string | undefined): void {
  if (key === undefined) return;
  readyGeneration.set(key, (readyGeneration.get(key) ?? 0) + 1);
  for (const listener of listeners) listener();
}

export function resetMediaOutcomes(): void {
  readyGeneration.clear();
  for (const listener of listeners) listener();
}

function subscribeMediaOutcome(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useMediaReady(key: string | undefined, onReady: () => void): void {
  const generation = useSyncExternalStore(
    subscribeMediaOutcome,
    () => (key === undefined ? 0 : readyGeneration.get(key) ?? 0),
    () => 0,
  );
  const seen = useRef<{ key: string | undefined; generation: number } | null>(null);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  useEffect(() => {
    const current = seen.current;
    if (current === null || current.key !== key) {
      seen.current = { key, generation };
      return;
    }
    if (current.generation === generation) return;
    seen.current = { key, generation };
    onReadyRef.current();
  }, [key, generation]);
}

/**
 * The subset of the GUI client a media save reads from: the same canonical and
 * host download entry points the lightbox and attachment dialog already use.
 */
export interface MediaDownloadClient {
  readingOptions?: () => { timeoutMs: number };
  downloadSessionMedia(sessionId: string, fileId: string, sink: (chunk: Uint8Array, progress: { bytes: number; totalBytes?: number }) => Promise<void>, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<unknown>;
  downloadHostFile(path: string, sink: (chunk: Uint8Array, progress: { bytes: number; totalBytes?: number }) => Promise<void>, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<unknown>;
  readHostFileBytes?: KikiClient['readHostFileBytes'];
  fsRead?: KikiClient['fsRead'];
}

export interface MediaDownloadScope {
  readonly localKikiComputer?: boolean;
  readonly workspaceRoot?: string;
  readonly remoteBrokered?: boolean;
}

export interface MediaSaveHost {
  openSaveSink?: (filename: string) => Promise<HostSaveSink | null>;
  saveBlob?: (blob: Blob, filename: string) => Promise<boolean>;
}

class ImageDownloadError extends Error {
  constructor(readonly stage: 'read' | 'write', error: unknown) {
    super(error instanceof Error ? `${error.name}: ${error.message}` : String(error), { cause: error });
  }
}

export async function imageDownloadStep<T>(stage: 'read' | 'write', action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    throw error instanceof ImageDownloadError ? error : new ImageDownloadError(stage, error);
  }
}

export function imageDownloadSink(sink: HostSaveSink): HostSaveSink {
  return {
    streaming: sink.streaming,
    write: (chunk) => imageDownloadStep('write', () => sink.write(chunk)),
    close: () => imageDownloadStep('write', () => sink.close()),
    abort: () => sink.abort(),
  };
}

export function imageDownloadFailureText(error: unknown, t: (key: I18nKey) => string): string {
  const cause = error instanceof ImageDownloadError ? error.cause : error;
  if ((cause instanceof Error || cause instanceof DOMException) && (cause.name === 'NotAllowedError' || cause.name === 'SecurityError')) return t('media.downloadDenied');
  if (error instanceof ImageDownloadError) return t(error.stage === 'read' ? 'media.downloadReadFailed' : 'media.downloadWriteFailed');
  return t('media.downloadFailed');
}

/**
 * Stream a canonical session-media or host-file source into a sink, preferring
 * canonical session media and workspace `fs:read` on remote connections so
 * brokered spaces never fail on unwhitelisted `/api/fs:content`.
 */
export async function streamMediaSourceToSink(
  item: {
    readonly path?: string;
    readonly fileId?: string;
    readonly originalPath?: string;
    readonly originalFileId?: string;
  },
  client: MediaDownloadClient,
  sessionId: string | undefined,
  consume: (chunk: Uint8Array, progress: { bytes: number; totalBytes?: number }) => Promise<void>,
  options?: { readonly signal?: AbortSignal } & MediaDownloadScope,
): Promise<void> {
  const signal = options?.signal;
  const localKikiComputer = options?.localKikiComputer;
  const workspaceRoot = options?.workspaceRoot;
  const remoteBrokered = options?.remoteBrokered;
  const readOptions = { ...(typeof client.readingOptions === 'function' ? client.readingOptions() : {}), signal };
  const canUseSessionFs = sessionId !== undefined && typeof client.fsRead === 'function';

  const streamSingleHostPath = async (
    targetPath: string,
    targetConsume: typeof consume,
    fallbackSessionFileId?: string,
  ): Promise<void> => {
    const streamWorkspaceBytes = async () => {
      const { bytes } = await readPreviewFileBytes(
        client,
        targetPath,
        { sessionId, workspaceRoot, localKikiComputer, remoteBrokered },
        { signal },
      );
      await targetConsume(bytes, { bytes: bytes.byteLength, totalBytes: bytes.byteLength });
    };

    if (localKikiComputer === false && canUseSessionFs) {
      await streamWorkspaceBytes();
      return;
    }

    try {
      await client.downloadHostFile(targetPath, targetConsume, readOptions);
      return;
    } catch (error) {
      if (isRemoteUnavailableError(error)) {
        if (fallbackSessionFileId !== undefined && sessionId !== undefined) {
          await client.downloadSessionMedia(sessionId, fallbackSessionFileId, targetConsume, readOptions);
          return;
        }
        if (canUseSessionFs) {
          await streamWorkspaceBytes();
          return;
        }
      }
      throw error;
    }
  };

  const hasOriginalSession =
    item.originalFileId !== undefined && item.originalFileId !== item.fileId && sessionId !== undefined;
  const hasOriginalPath = item.originalPath !== undefined && item.originalPath !== item.path;
  const hasPrimarySource = (item.fileId !== undefined && sessionId !== undefined) || item.path !== undefined;

  if (hasOriginalSession || hasOriginalPath) {
    let wroteBytes = false;
    const trackedConsume: typeof consume = async (chunk, progress) => {
      if (chunk.byteLength > 0) wroteBytes = true;
      await consume(chunk, progress);
    };
    let lastError: Error | undefined;
    const originalAttempts: (() => Promise<void>)[] = [];
    if (hasOriginalSession) {
      originalAttempts.push(async () => {
        await client.downloadSessionMedia(sessionId!, item.originalFileId!, trackedConsume, readOptions);
      });
    }
    if (hasOriginalPath) {
      originalAttempts.push(() => streamSingleHostPath(item.originalPath!, trackedConsume));
    }
    for (const attempt of originalAttempts) {
      try {
        await attempt();
        return;
      } catch (error) {
        if (signal?.aborted === true || wroteBytes) throw error;
        lastError = error instanceof Error ? error : new Error(String(error), { cause: error });
      }
    }
    if (!hasPrimarySource && lastError !== undefined) throw lastError;
  }

  const hasSessionFile = item.fileId !== undefined && sessionId !== undefined;

  if (hasSessionFile && localKikiComputer === false) {
    await client.downloadSessionMedia(sessionId!, item.fileId!, consume, readOptions);
    return;
  }

  if (item.path !== undefined) {
    await streamSingleHostPath(item.path, consume, hasSessionFile ? item.fileId : undefined);
    return;
  }

  if (hasSessionFile) {
    await client.downloadSessionMedia(sessionId!, item.fileId!, consume, readOptions);
  }
}

/**
 * Save one media reference to a host save sink, streaming the original bytes.
 * A session-media id or host path streams through the client; a ready URL
 * (data:, blob:, http) is fetched once and written. Returns false when the
 * user cancelled the picker, true when the bytes landed.
 */
export async function saveMediaToDisk(
  item: { url?: string; path?: string; fileId?: string; originalPath?: string; originalFileId?: string },
  downloadName: string,
  host: MediaSaveHost,
  client: MediaDownloadClient | undefined,
  sessionId: string | undefined,
  signal?: AbortSignal,
  scope?: MediaDownloadScope,
): Promise<boolean> {
  // A canonical or host path streams its original bytes through the client into
  // the host save sink (the desktop's native save dialog, or the browser's
  // picker/anchor). A bare URL has no canonical source to stream, so it falls
  // through to the same URL fetch the lightbox uses.
  const hasStreamSource =
    client !== undefined &&
    (item.path !== undefined ||
      item.originalPath !== undefined ||
      ((item.fileId !== undefined || item.originalFileId !== undefined) && sessionId !== undefined));
  if (hasStreamSource) {
    const opened = await imageDownloadStep('write', () => host.openSaveSink !== undefined ? host.openSaveSink(downloadName)
      : host.saveBlob !== undefined ? Promise.resolve(bufferedSaveSink((blob) => host.saveBlob!(blob, downloadName)))
        : browserSaveSink(downloadName));
    if (opened === null) return false;
    const sink = imageDownloadSink(opened);
    let wroteBytes = false;
    try {
      await imageDownloadStep('read', () => streamMediaSourceToSink(
        item,
        client,
        sessionId,
        async (chunk) => {
          if (chunk.byteLength > 0) wroteBytes = true;
          await sink.write(chunk);
        },
        { signal, ...scope },
      ));
      return await sink.close();
    } catch (error) {
      if (!wroteBytes && signal?.aborted !== true && item.url !== undefined && item.fileId === undefined && item.path === undefined) {
        try {
          const response = await fetch(item.url, { signal });
          if (response.ok) {
            const bytes = new Uint8Array(await response.arrayBuffer());
            await sink.write(bytes);
            return await sink.close();
          }
        } catch {
          // Fall through to abort and report the original stream failure.
        }
      }
      await sink.abort().catch(() => {});
      throw error;
    }
  }
  if (item.url === undefined) throw new ImageDownloadError('read', new Error('This image has no readable source'));
  // On the desktop the shell owns the save dialog; in a plain browser the URL
  // downloads directly through an anchor, matching the lightbox's URL path.
  if (host.saveBlob !== undefined) {
    const url = item.url;
    const blob = await imageDownloadStep('read', async () => {
      const response = await fetch(url, { signal });
      if (!response.ok) throw new Error(`Image could not be read (${response.status})`);
      return response.blob();
    });
    return imageDownloadStep('write', () => host.saveBlob!(blob, downloadName));
  }
  const anchor = document.createElement('a');
  anchor.href = item.url;
  anchor.download = downloadName;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  return true;
}

const IMAGE_MIME = /^image\/[a-z0-9.+-]+$/i;

function matches(head: Uint8Array, offset: number, bytes: readonly number[]): boolean {
  if (head.length < offset + bytes.length) return false;
  return bytes.every((byte, index) => head[offset + index] === byte);
}

const ASCII = (text: string): readonly number[] => Array.from(new TextEncoder().encode(text));

/**
 * The image type the bytes actually are, from their signature alone. A media
 * store answers saved tool results as `application/octet-stream`, and a
 * transcoded preview can arrive under a type the decoder will not open, so the
 * bytes decide — a declared type is only a hint.
 */
export function sniffImageMime(bytes: Uint8Array): string | undefined {
  const head = bytes.subarray(0, 64);
  if (matches(head, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (matches(head, 0, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (matches(head, 0, ASCII('GIF87a')) || matches(head, 0, ASCII('GIF89a'))) return 'image/gif';
  if (matches(head, 0, ASCII('RIFF')) && matches(head, 8, ASCII('WEBP'))) return 'image/webp';
  if (matches(head, 4, ASCII('ftyp')) && (matches(head, 8, ASCII('avif')) || matches(head, 8, ASCII('avis')))) return 'image/avif';
  if (matches(head, 0, [0x42, 0x4d])) return 'image/bmp';
  const text = new TextDecoder().decode(head).trimStart().toLowerCase();
  if (text.startsWith('<svg') || (text.startsWith('<?xml') && text.includes('<svg'))) return 'image/svg+xml';
  return undefined;
}

/** A concrete image type for these bytes, preferring what they are over what they claim. */
export function resolveImageMime(bytes: Uint8Array, declared?: string): string | undefined {
  const sniffed = sniffImageMime(bytes);
  if (sniffed !== undefined) return sniffed;
  const trimmed = declared?.split(';')[0]?.trim().toLowerCase();
  if (trimmed === undefined || trimmed === 'image/*' || !IMAGE_MIME.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * The same bytes under the image type they really are. A decoder refuses a blob
 * typed `application/octet-stream` on some engines, and the clipboard bridge
 * only takes an image type, so the generic label has to be replaced before
 * either sees it.
 */
export async function typedImageBlob(blob: Blob): Promise<Blob> {
  const bytes = await readBlobBytes(blob);
  const mime = resolveImageMime(bytes, blob.type);
  if (mime === undefined || blob.type === mime) return blob;
  return new Blob([bytes as BlobPart], { type: mime });
}

class ImageCopyError extends Error {
  constructor(readonly stage: 'read' | 'decode', error: unknown) {
    super(error instanceof Error ? `${error.name}: ${error.message}` : String(error), { cause: error });
  }
}

export function imageCopyFailureText(error: unknown, t: (key: I18nKey) => string, hostKind: HostAdapter['kind']): string {
  const desktop = isDesktopHostKind(hostKind);
  if (error instanceof ImageCopyError) return t(error.stage === 'read' ? 'media.copyReadFailed' : 'media.copyDecodeFailed');
  if ((error instanceof Error || error instanceof DOMException) && error.name === 'NotAllowedError') return t(desktop ? 'media.copyDeniedDesktop' : 'media.copyDeniedWeb');
  if (error instanceof Error && error.message === 'Clipboard image write is unavailable') return t(desktop ? 'media.copyUnavailableDesktop' : 'media.copyUnavailableWeb');
  return t('media.copyFailed');
}

export function copyImageBitmap(src: string): Promise<void> {
  return copyImageToClipboard(imagePngForClipboard(src));
}

async function imagePngForClipboard(src: string): Promise<Blob> {
  let blob: Blob;
  try {
    const response = await fetch(src);
    if (!response.ok) throw new Error(`Image could not be read (${response.status})`);
    blob = await typedImageBlob(await response.blob());
    if (blob.size === 0) throw new Error('Image could not be read');
  } catch (error) {
    throw new ImageCopyError('read', error);
  }
  try {
    if (blob.type !== 'image/png' || !(await isPngBlob(blob))) return await rasterPng(src, blob);
    return blob;
  } catch (error) {
    throw new ImageCopyError('decode', error);
  }
}

const SVG_RASTER_MIN_LONG_EDGE = 512;
const SVG_RASTER_MAX_LONG_EDGE = 2048;

export interface SvgRasterDimensions {
  readonly width: number;
  readonly height: number;
  /** True when the root element states its own pixel size. */
  readonly explicit: boolean;
}

function parseSvgRoot(svgText: string): Element | undefined {
  if (typeof DOMParser !== 'function') return undefined;
  const parsed = new DOMParser().parseFromString(svgText, 'image/svg+xml');
  const root = parsed.documentElement;
  if (root.localName !== 'svg' || parsed.querySelectorAll('parsererror').length > 0) return undefined;
  return root;
}

function svgPixelLength(value: string | null): number | undefined {
  const match = value === null ? null : /^\s*(\d*\.?\d+)(?:px)?\s*$/iu.exec(value);
  if (match === null) return undefined;
  const length = Number(match[1]);
  return Number.isFinite(length) && length > 0 ? length : undefined;
}

function fitLongEdge(width: number, height: number, min: number, max: number): { width: number; height: number } {
  const longEdge = Math.max(width, height);
  const scale = longEdge < min ? min / longEdge : longEdge > max ? max / longEdge : 1;
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

function svgRasterDimensions(root: Element): SvgRasterDimensions | undefined {
  const width = svgPixelLength(root.getAttribute('width'));
  const height = svgPixelLength(root.getAttribute('height'));
  if (width !== undefined && height !== undefined) {
    return { ...fitLongEdge(width, height, 0, SVG_RASTER_MAX_LONG_EDGE), explicit: true };
  }
  const box = root.getAttribute('viewBox')?.trim().split(/[\s,]+/u).map(Number);
  if (box?.length !== 4 || !box.every((value) => Number.isFinite(value)) || box[2]! <= 0 || box[3]! <= 0) return undefined;
  return { ...fitLongEdge(box[2]!, box[3]!, SVG_RASTER_MIN_LONG_EDGE, SVG_RASTER_MAX_LONG_EDGE), explicit: false };
}

/**
 * The pixel size to rasterize an SVG at: its own `width`/`height` when it has
 * them, otherwise its `viewBox` scaled so the long edge lands in 512–2048px.
 * Undefined when the text is not an SVG or names neither.
 */
export function parseSvgRasterDimensions(svgText: string): SvgRasterDimensions | undefined {
  const root = parseSvgRoot(svgText);
  return root === undefined ? undefined : svgRasterDimensions(root);
}

/**
 * An SVG that only has a `viewBox` has no intrinsic size: engines decode it at
 * a small default or at zero, so the copied bitmap is blurry or empty. Give the
 * root a real pixel size before it is decoded.
 */
async function sizedSvgForRaster(blob: Blob): Promise<{ blob: Blob; dimensions?: SvgRasterDimensions }> {
  const root = parseSvgRoot(new TextDecoder().decode(await readBlobBytes(blob)));
  const dimensions = root === undefined ? undefined : svgRasterDimensions(root);
  if (root === undefined || dimensions === undefined || dimensions.explicit) return { blob, dimensions };
  root.setAttribute('width', String(dimensions.width));
  root.setAttribute('height', String(dimensions.height));
  return { blob: new Blob([new XMLSerializer().serializeToString(root)], { type: blob.type }), dimensions };
}

async function rasterPng(src: string, blob?: Blob): Promise<Blob> {
  const svg = blob?.type === 'image/svg+xml' ? await sizedSvgForRaster(blob) : undefined;
  const source = svg?.blob ?? blob;
  if (source !== undefined && typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(source);
      try {
        if (bitmap.width > 0 && bitmap.height > 0) {
          const canvas = document.createElement('canvas');
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
          const context = canvas.getContext('2d');
          if (context === null) throw new Error('Canvas is unavailable');
          context.drawImage(bitmap, 0, 0);
          const out = await new Promise<Blob | null>((resolve) => { canvas.toBlob(resolve, 'image/png'); });
          if (out !== null) return out;
        }
      } finally {
        bitmap.close();
      }
    } catch {
      // Fall through to Image loading
    }
  }

  // Decode the retyped blob rather than the source URL: the source may be a
  // `blob:` URL whose generic type the decoder rejects, and the URL may need
  // authorization a plain <img> cannot send.
  const decodable = source !== undefined && typeof URL.createObjectURL === 'function'
    ? URL.createObjectURL(source)
    : src;
  const isBlobUrl = decodable.startsWith('blob:') || decodable.startsWith('data:');
  const image = new Image();
  if (!isBlobUrl) {
    image.crossOrigin = 'anonymous';
  }
  image.src = decodable;
  try {
    await image.decode();
  } finally {
    if (decodable !== src) URL.revokeObjectURL(decodable);
  }
  // An engine that still reports no intrinsic size is drawn at the parsed one.
  const width = image.naturalWidth > 0 ? image.naturalWidth : svg?.dimensions?.width ?? 0;
  const height = image.naturalHeight > 0 ? image.naturalHeight : svg?.dimensions?.height ?? 0;
  if (width <= 0 || height <= 0) throw new Error('Image has no size to copy');
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (context === null) throw new Error('Canvas is unavailable');
  context.drawImage(image, 0, 0, width, height);
  const out = await new Promise<Blob | null>((resolve) => { canvas.toBlob(resolve, 'image/png'); });
  if (out === null) throw new Error('Image could not be copied');
  return out;
}

export function imageMenuEntries({
  t,
  src,
  path,
  cwd,
  link,
  localKikiComputer,
  remote,
  revealPath,
  openPath,
  canCopyImage,
  canSave,
  annotated,
  onCopyImage,
  onSave,
  onSaveAnnotated,
}: {
  t: (key: I18nKey) => string;
  src?: string;
  path?: string;
  cwd?: string;
  link?: string;
  localKikiComputer?: boolean;
  remote?: boolean;
  revealPath?: (path: string) => Promise<void>;
  openPath?: (path: string) => Promise<void>;
  canCopyImage: boolean;
  canSave: boolean;
  annotated: boolean;
  onCopyImage: () => Promise<void>;
  onSave: () => void | Promise<void>;
  onSaveAnnotated?: () => void | Promise<void>;
}): MiniMenuEntry[] {
  const entries: MiniMenuEntry[] = [];
  const filePath = localImagePath(path);
  const onKikiComputer = localKikiComputer ?? (remote === undefined ? false : !remote);
  const actionable = filePath === undefined ? undefined : hostActionPath(filePath, cwd);
  const resource: PreviewResource =
    actionable !== undefined
      ? {
          source: { kind: 'host-file', path: actionable },
          origin: { path: actionable, trusted: true },
          type: classifyResource({ name: actionable, mime: 'image/*' }),
        }
      : {
          source: { kind: 'url', url: link ?? src ?? '' },
          type: 'image',
        };
  const actions = resourceActions(
    resource,
    {
      isKikiComputer: onKikiComputer,
      capabilities: {
        reveal: revealPath !== undefined,
        open: openPath !== undefined,
      },
    },
    { status: 'ready', readableFromDevice: canSave, originalReadable: true },
  );
  const hasAction = (id: (typeof actions)[number]['id']) => actions.some((action) => action.id === id);

  if (canCopyImage && src !== undefined) entries.push({ key: 'copy-image', label: t(COPY_IMAGE), run: onCopyImage });
  if (link !== undefined) entries.push({ key: 'copy-link', label: t('link.copyLink'), run: () => copyTextToClipboard(link) });
  if (hasAction('copy-path') && filePath !== undefined && actionable !== undefined) {
    entries.push({ key: 'copy-path', label: t('file.copyPath'), run: () => copyTextToClipboard(filePath) });
    if (onKikiComputer && actionable !== filePath) {
      entries.push({ key: 'copy-absolute', label: t('file.copyAbsolutePath'), run: () => copyTextToClipboard(actionable) });
    }
  }
  const canShow = hasAction('show-on-this-computer') && revealPath !== undefined && actionable !== undefined;
  const canOpen = hasAction('open-with-default-app') && openPath !== undefined && actionable !== undefined;
  if (canShow || canOpen) {
    if (entries.length > 0) entries.push({ separator: true });
    if (canShow) {
      entries.push({ key: 'show-in-folder', label: t('file.showInFolder'), run: () => revealPath(actionable) });
    }
    if (canOpen) {
      entries.push({ key: 'open-default-app', label: t('file.openDefaultApp'), run: () => openPath(actionable) });
    }
  }
  if (hasAction('download')) {
    if (entries.length > 0) entries.push({ separator: true });
    entries.push({ key: 'save-image', label: t('media.download'), run: onSave });
    if (annotated && onSaveAnnotated !== undefined) entries.push({ key: 'save-annotated-image', label: t('media.downloadAnnotated'), run: onSaveAnnotated });
  }
  return entries;
}
