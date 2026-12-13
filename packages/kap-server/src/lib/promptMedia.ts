import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

import { buildDaemonFileUrl } from '@kiki/agent-core-v2/agent/media/mediaRef';
import { buildImageCompressionCaption, compressBase64ForModel, compressImageForModel, validateImageDataUrl, type ImageCompressionTelemetry } from '@kiki/agent-core-v2/agent/media/image-compress';
import { decodeBase64Prefix, isModelAcceptedImageMime, normalizeImageMime, resolveEffectiveImageMime } from '@kiki/agent-core-v2/agent/media/image-format-policy';
import { persistOriginalImage } from '@kiki/agent-core-v2/agent/media/image-originals';
import { fileNotFoundError, type FileMeta, type GetResult, type IFileService, type SaveOptions } from '@kiki/agent-core-v2/app/file/fileService';
import type { ISessionMediaStore, SessionMediaFile } from '@kiki/agent-core-v2/agent/media/sessionMediaStore';
import type { ICpuWorkerService } from '@kiki/agent-core-v2/app/cpuWorker/cpuWorkerService';
import type { ContentPart } from '@kiki/agent-core-v2/kosong/contract/message';
import type { ITelemetryService } from '@kiki/agent-core-v2/app/telemetry/telemetry';
import { Error2 } from '@kiki/agent-core-v2/errors';
import type { PromptSubmission } from '@kiki/protocol';
import type { PublishedMediaReader } from '../services/publishedMedia';
import { audioWavAttachmentPath, inspectWav, type WavAudioFormat } from './ffmpegAudio';

type WireContent = PromptSubmission['content'];

interface VerifiedFileAttachment {
  readonly fileId: string;
  readonly uri: string;
  readonly name: string;
  readonly mimeType: string;
  readonly size: number;
}

const verifiedFileNotes = new WeakMap<object, VerifiedFileAttachment>();
const mediaPartSizes = new WeakMap<object, number>();

function sizeOfMediaPart(part: object): number | undefined {
  return mediaPartSizes.get(part);
}

function stampMediaSize(part: object, size: number): void {
  mediaPartSizes.set(part, size);
}

/**
 * The prompt-media file view of one session: a `file_id` resolves to the
 * session's canonical media first and falls back to the global staged
 * upload. Accepted prompts keep their media under the same id the upload
 * had, so a queued or historical message stays editable after its staged
 * upload expired or was deleted. Canonical media of another session is not
 * visible here. Saves and deletes stay on the staged store.
 */
export function sessionPromptFiles(staged: IFileService, media: ISessionMediaStore): IFileService {
  function save(source: Readable, name: string, options?: SaveOptions): Promise<FileMeta>;
  function save(source: Readable, name: string, options: () => SaveOptions): Promise<FileMeta>;
  function save(
    source: Readable,
    name: string,
    options?: SaveOptions | (() => SaveOptions),
  ): Promise<FileMeta> {
    if (typeof options === 'function') return staged.save(source, name, options);
    return staged.save(source, name, options);
  }
  return {
    _serviceBrand: undefined,
    save,
    delete: (fileId) => staged.delete(fileId),
    pin: staged.pin === undefined ? undefined : (fileId) => staged.pin!(fileId),
    promoteToCas: staged.promoteToCas === undefined ? undefined : (fileId, expectedSessionId) => staged.promoteToCas!(fileId, expectedSessionId),
    get: async (fileId) => {
      const file = await media.open(fileId);
      if (file === undefined) return staged.get(fileId);
      return {
        meta: { id: fileId, name: file.name, media_type: file.mediaType, size: file.size, created_at: new Date(0).toISOString() },
        stream: (range) => Readable.from(file.stream(range)),
      };
    },
  };
}

async function materializeSessionMedia(
  media: ISessionMediaStore,
  file: GetResult,
  preloaded?: Buffer,
  staged?: IFileService,
): Promise<SessionMediaFile> {
  await media.materialize({
    fileId: file.meta.id,
    size: file.meta.size,
    name: file.meta.name,
    mimeType: file.meta.media_type,
    data: preloaded,
    stream: () => (preloaded !== undefined ? Readable.from(preloaded) : file.stream()),
  });
  if (media.isSharedCasEnabled?.() === true && staged?.promoteToCas !== undefined) {
    await staged.promoteToCas(file.meta.id).catch(() => undefined);
  }
  const retained = await media.open(file.meta.id);
  if (retained === undefined) {
    throw new Error2('storage.io_failed', 'Failed to save the message attachment. Retry the request.');
  }
  return retained;
}

async function retainSessionMedia(
  media: ISessionMediaStore | undefined,
  file: GetResult,
  preloaded?: Buffer,
  knownAbsent = false,
  staged?: IFileService,
): Promise<void> {
  if (media === undefined) return;
  if (!knownAbsent && await media.open(file.meta.id) !== undefined) {
    if (media.isSharedCasEnabled?.() === true && staged?.promoteToCas !== undefined) {
      await staged.promoteToCas(file.meta.id).catch(() => undefined);
    }
    return;
  }
  const materialized = await media.materialize({
    fileId: file.meta.id,
    size: file.meta.size,
    name: file.meta.name,
    mimeType: file.meta.media_type,
    data: preloaded,
    stream: () => (preloaded !== undefined ? Readable.from(preloaded) : file.stream()),
  });
  if (materialized === undefined) {
    throw new Error2('storage.io_failed', 'Failed to save the message attachment. Retry the request.');
  }
  if (media.isSharedCasEnabled?.() === true && staged?.promoteToCas !== undefined) {
    await staged.promoteToCas(file.meta.id).catch(() => undefined);
  }
}

/**
 * Fail fast on stale or mis-kinded file references before anything
 * session-scoped happens: a bad `file_id` (unknown, or a real file used with
 * the wrong media kind, e.g. a PDF submitted as a video) must reject the
 * request without creating the prompt agent and without touching the
 * session's model/thinking/permission.
 */
export async function assertPromptFileRefs(content: WireContent, store: IFileService): Promise<void> {
  for (const part of content) {
    if (part.type === 'file') {
      await store.get(part.file_id);
    } else if ((part.type === 'image' || part.type === 'video') && part.source.kind === 'file') {
      const file = await store.get(part.source.file_id);
      assertMediaFile(file, part.type);
    }
  }
}

/**
 * Fail fast on stale `session_media` references: a file id with no canonical
 * copy in this session must reject the request before anything is resolved
 * or mutated. A reference whose canonical copy is not written yet (a queued
 * prompt's upload) resolves through the staged upload and is retained as
 * this session's canonical media. A resolvable reference also backfills the
 * caller's original filename when the request omitted it, so re-sent stored
 * media keeps its name instead of degrading to a synthesized one.
 */
export async function resolvePromptSessionMediaRefs(
  content: WireContent,
  store: ISessionMediaStore,
  readPublishedMedia?: PublishedMediaReader,
  staged?: IFileService,
): Promise<WireContent> {
  const resolved: WireContent = [];
  let changed = false;
  for (const part of content) {
    if (
      (part.type !== 'image' && part.type !== 'video' && part.type !== 'audio') ||
      part.source.kind !== 'session_media'
    ) {
      resolved.push(part);
      continue;
    }
    const fileId = part.source.file_id;
    const published = fileId.startsWith('inline:') || fileId.startsWith('inline-content:');
    let file = published ? await readPublishedMedia?.(fileId) : await store.open(fileId);
    if (file === undefined && !published && staged !== undefined) {
      const upload = await staged.get(fileId);
      if (part.type === 'audio') assertAudioFile(upload, false);
      else assertMediaFile(upload, part.type);
      file = await materializeSessionMedia(store, upload, undefined, staged);
    }
    if (file === undefined) throw fileNotFoundError(fileId);
    if (published) {
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of file.stream()) { chunks.push(chunk); size += chunk.byteLength; }
      if (size !== file.size || !file.mediaType.startsWith(`${part.type}/`)) {
        throw new Error2('validation.failed', 'The original media attachment is invalid. Reattach the original file and retry.');
      }
      const data = Buffer.concat(chunks).toString('base64');
      if (part.type === 'image' && await validateImageDataUrl(`data:${file.mediaType};base64,${data}`) === null) {
        throw new Error2('validation.failed', 'The original image attachment is invalid. Reattach the original image and retry.');
      }
      const rewritten = { ...part, name: part.name ?? file.name, source: { kind: 'base64', media_type: file.mediaType, data } } as WireContent[number];
      stampMediaSize(rewritten, size);
      resolved.push(rewritten);
      changed = true;
      continue;
    }
    if (part.name === undefined) {
      const rewritten = { ...part, name: file.name } as WireContent[number];
      stampMediaSize(rewritten, file.size);
      resolved.push(rewritten);
      changed = true;
    } else {
      stampMediaSize(part, file.size);
      resolved.push(part);
    }
  }
  return changed ? resolved : content;
}

export function contentToCoreParts(content: WireContent): ContentPart[] {
  const parts: ContentPart[] = [];
  for (const part of content) {
    if (part.type === 'text') {
      const verified = verifiedFileNotes.get(part);
      parts.push(
        verified === undefined
          ? { type: 'text', text: part.text, presentation: part.presentation }
          : {
              type: 'text',
              text: part.text,
              presentation: part.presentation,
              attachment: {
                fileId: verified.fileId,
                name: verified.name,
                mimeType: verified.mimeType,
                size: verified.size,
              },
              resourceLink: {
                uri: verified.uri,
                name: verified.name,
                mimeType: verified.mimeType,
                size: verified.size,
              },
            },
      );
    }
    else if (part.type === 'image' && part.source.kind === 'url') parts.push({ type: 'image_url', imageUrl: { url: part.source.url, id: part.source.id, name: part.name, ...(part.original_file_id !== undefined ? { originalFileId: part.original_file_id } : {}), size: sizeOfMediaPart(part) } });
    else if (part.type === 'image' && part.source.kind === 'base64') parts.push({ type: 'image_url', imageUrl: { url: `data:${part.source.media_type};base64,${part.source.data}`, name: part.name, ...(part.original_file_id !== undefined ? { originalFileId: part.original_file_id } : {}), size: sizeOfMediaPart(part) } });
    else if (part.type === 'image' && part.source.kind === 'session_media') parts.push({ type: 'image_url', imageUrl: { url: buildDaemonFileUrl(part.source.file_id), id: part.source.file_id, name: part.name, ...(part.original_file_id !== undefined ? { originalFileId: part.original_file_id } : {}), size: sizeOfMediaPart(part) } });
    else if (part.type === 'video' && part.source.kind === 'url') parts.push({ type: 'video_url', videoUrl: { url: part.source.url, id: part.source.id, name: part.name, size: sizeOfMediaPart(part) } });
    else if (part.type === 'video' && part.source.kind === 'base64') parts.push({ type: 'video_url', videoUrl: { url: `data:${part.source.media_type};base64,${part.source.data}`, name: part.name, size: sizeOfMediaPart(part) } });
    else if (part.type === 'video' && part.source.kind === 'session_media') parts.push({ type: 'video_url', videoUrl: { url: buildDaemonFileUrl(part.source.file_id), id: part.source.file_id, name: part.name, size: sizeOfMediaPart(part) } });
    else if (part.type === 'audio' && part.source.kind === 'url') parts.push({ type: 'audio_url', audioUrl: { url: part.source.url, id: part.source.id, name: part.name, size: sizeOfMediaPart(part) } });
    else if (part.type === 'audio' && part.source.kind === 'base64') parts.push({ type: 'audio_url', audioUrl: { url: `data:${part.source.media_type};base64,${part.source.data}`, name: part.name, size: sizeOfMediaPart(part) } });
    else if (part.type === 'audio' && (part.source.kind === 'session_media' || part.source.kind === 'file')) parts.push({ type: 'audio_url', audioUrl: { url: buildDaemonFileUrl(part.source.file_id), id: part.source.file_id, name: part.name, size: sizeOfMediaPart(part) } });
  }
  return parts;
}

export interface ResolvePromptMediaOptions {
  /**
   * Lazily resolve the session's media-originals dir for persisting the
   * pre-compression bytes of inline base64 images. Only invoked when an image
   * was actually compressed; a failure or undefined result falls back to the
   * shared temp-dir cache.
   */
  readonly resolveOriginalsDir?: () => Promise<string | undefined>;
  /**
   * Lazily resolve the session's attachments dir for materializing arbitrary
   * file uploads into a path the model can open with the Read tool. A failure
   * or undefined result falls back to the shared cache dir.
   */
  readonly resolveAttachmentsDir?: () => Promise<string | undefined>;
  /** Report an `image_compress` event per compressed prompt image. */
  readonly telemetry?: ITelemetryService;
  /**
   * Provider type of the model this request resolves to (`providers.<n>.type`,
   * e.g. `kimi`). Unset falls back to the baseline accepted-format set.
   */
  readonly providerType?: string;
  /**
   * The target session's canonical media store. Every image/video reference
   * the preparation emits is retained there under its file id when the
   * request is accepted, so the message no longer depends on the staged
   * upload while it waits in the queue or after it ran.
   */
  readonly sessionMedia?: ISessionMediaStore;
  /** Optional App-scoped CPU worker pool for off-thread image compression. */
  readonly cpuWorker?: ICpuWorkerService;
}

export interface PromptMediaImageStat {
  readonly bytes: number;
  readonly width: number;
  readonly height: number;
  readonly originalWidth: number;
  readonly originalHeight: number;
  readonly changed: boolean;
  readonly compressMs: number;
}

export interface PromptMediaPreparation {
  readonly content: WireContent;
  /** Output spans keyed by the original non-text input slot, including inserted captions and file notices. */
  readonly sourceRanges: readonly { index: number; start: number; end: number }[];
  /** Lightweight per-image preparation metrics for admission latency attribution. */
  readonly imageStats?: readonly PromptMediaImageStat[];
  /**
   * Delete the transient daemon uploads this preparation created (the
   * compressed re-save). Call on failure, or after the engine has either
   * materialized the Session-owned copy or terminally rejected the prompt.
   */
  readonly discard: () => Promise<void>;
}

/**
 * Resolve a wire content list's media/file references into their final wire
 * form: uploaded files materialize to a session-local path notice, supported
 * images retain the existing compression path, unsupported originals remain
 * machine-readable media references, and image/video uploads enter context as
 * bare internal `kimi-file://` references. The preparation's `content` is the
 * input array unchanged when nothing needed resolving; `discard` rolls back
 * or releases the daemon uploads the preparation created after intake.
 */
export async function resolvePromptMediaFiles(
  input: WireContent,
  store: IFileService,
  cacheDir: string,
  options: ResolvePromptMediaOptions = {},
): Promise<PromptMediaPreparation> {
  const resolvedFiles = new Map<string, Promise<GetResult>>();
  const knownAbsentInSessionMedia = new Set<string>();
  const attachmentPaths = new Map<string, Promise<string>>();
  const attachmentNotes = new Set<string>();
  const pinReleases: Array<() => void> = [];
  const releasePins = (): void => {
    while (pinReleases.length > 0) {
      try { pinReleases.pop()!(); } catch {}
    }
  };
  const getFile = (fileId: string): Promise<GetResult> => {
    let pending = resolvedFiles.get(fileId);
    if (pending === undefined) {
      pending = (async () => {
        if (options.sessionMedia !== undefined) {
          const retained = await options.sessionMedia.open(fileId);
          if (retained !== undefined) {
            return {
              meta: { id: fileId, name: retained.name, media_type: retained.mediaType, size: retained.size, created_at: new Date(0).toISOString() },
              stream: (range) => Readable.from(retained.stream(range)),
            };
          }
          knownAbsentInSessionMedia.add(fileId);
        }
        const releasePin = store.pin?.(fileId);
        if (releasePin !== undefined) {
          if (discarded) releasePin();
          else pinReleases.push(releasePin);
        }
        return store.get(fileId);
      })();
      resolvedFiles.set(fileId, pending);
    }
    return pending;
  };
  const materialize = (file: GetResult, dir: string, preloaded?: Buffer): Promise<string> => {
    let pending = attachmentPaths.get(file.meta.id);
    if (pending === undefined) {
      pending = materializeAttachmentToDir(file, dir, preloaded, options.sessionMedia);
      attachmentPaths.set(file.meta.id, pending);
    }
    return pending;
  };
  const imageStats: PromptMediaImageStat[] = [];
  const ownedFileIds = new Set<string>();
  let discarded = false;
  const discard = async (): Promise<void> => {
    if (discarded) return;
    discarded = true;
    releasePins();
    await Promise.all(
      [...ownedFileIds].map((fileId) => store.delete(fileId).catch(() => undefined)),
    );
  };
  let changed = false;
  let originalsDirPromise: Promise<string | undefined> | undefined;
  const resolveOriginalsDir = (): Promise<string | undefined> => {
    originalsDirPromise ??= Promise.resolve().then(() => options.resolveOriginalsDir?.()).catch(() => undefined);
    return originalsDirPromise;
  };
  let attachmentsDirPromise: Promise<string> | undefined;
  const resolveAttachmentsDir = (): Promise<string> => {
    attachmentsDirPromise ??= Promise.resolve()
      .then(() => options.resolveAttachmentsDir?.())
      .catch(() => undefined)
      .then((dir) => dir ?? cacheDir);
    return attachmentsDirPromise;
  };
  const telemetryFor = (source: string): ImageCompressionTelemetry | undefined =>
    options.telemetry === undefined ? undefined : { client: options.telemetry, source };
  type AttachmentNoteInput = {
    readonly path: string;
    readonly fileId?: string;
    readonly name: string;
    readonly mediaType: string;
    readonly size: number;
    readonly kind: 'audio' | 'file' | 'image' | 'video';
    readonly audioFormat?: string;
  };
  type PreparedSlot = {
    readonly notes: AttachmentNoteInput[];
    readonly items: WireContent[number][];
    readonly changed: boolean;
  };
  const content: WireContent = [];
  const addAttachmentNote = (noteInput: AttachmentNoteInput): void => {
    if (attachmentNotes.has(noteInput.path)) return;
    attachmentNotes.add(noteInput.path);
    const name = sanitizeAttachmentName(noteInput.name);
    const text = noteInput.kind === 'audio'
      ? buildAttachedAudioNotice(name, noteInput.audioFormat ?? noteInput.mediaType, noteInput.size, noteInput.path)
      : noteInput.kind === 'image'
        ? buildAttachedImageNotice(name, noteInput.mediaType, noteInput.size, noteInput.path)
        : noteInput.kind === 'video'
          ? buildAttachedVideoNotice(name, noteInput.mediaType, noteInput.size, noteInput.path)
          : buildAttachedFileNotice(name, noteInput.mediaType, noteInput.size, noteInput.path);
    const notePart: WireContent[number] = {
      type: 'text', text,
      presentation: { spans: [{ start: 0, end: text.length, kind: 'attachment', attachment: { path: noteInput.path, name, mime: noteInput.mediaType, size: noteInput.size } }] },
    };
    if (noteInput.kind === 'file' && noteInput.fileId !== undefined) {
      verifiedFileNotes.set(notePart, {
        fileId: noteInput.fileId,
        uri: pathToFileURL(noteInput.path).href,
        name,
        mimeType: noteInput.mediaType,
        size: noteInput.size,
      });
    }
    content.push(notePart);
  };
  const preparePart = async (part: WireContent[number]): Promise<PreparedSlot> => {
    const notes: AttachmentNoteInput[] = [];
    const items: WireContent[number][] = [];
    if (part.type === 'image' && part.source.kind === 'base64') {
      const effectiveMime = resolveEffectiveImageMime(
        part.source.media_type,
        decodeBase64Prefix(part.source.data),
      );
      const canonicalMime = normalizeImageMime(effectiveMime);
      if (!isModelAcceptedImageMime(canonicalMime, options.providerType)) {
        const bytes = Buffer.from(part.source.data, 'base64');
        const saved = await store.save(
          Readable.from(bytes),
          part.name ?? `image.${imageExtensionForMime(canonicalMime)}`,
          { mimeType: canonicalMime },
        );
        ownedFileIds.add(saved.id);
        await retainSessionMedia(options.sessionMedia, await store.get(saved.id));
        items.push({
          type: 'image',
          source: { kind: 'url', url: buildDaemonFileUrl(saved.id) },
          name: part.name,
        });
        return { notes, items, changed: true };
      }
      const compressed = await compressBase64ForModel(part.source.data, canonicalMime, {
        telemetry: telemetryFor('prompt_inline'),
        cpuWorker: options.cpuWorker,
      });
      if (compressed.changed) {
        const rawBytes = Buffer.from(part.source.data, 'base64');
        let originalPath: string | null = null;
        let originalFileId = part.original_file_id;
        if (options.sessionMedia !== undefined) {
          const origId = `f_${randomUUID()}`;
          const origName = part.name ?? `original.${imageExtensionForMime(part.source.media_type)}`;
          await options.sessionMedia.materialize({
            fileId: origId,
            size: rawBytes.byteLength,
            name: origName,
            mimeType: part.source.media_type,
            data: rawBytes,
            stream: () => Readable.from(rawBytes),
          });
          originalFileId ??= origId;
          const attachmentsDir = await resolveAttachmentsDir();
          originalPath = await materializeAttachmentToDir(
            {
              meta: {
                id: origId,
                name: origName,
                media_type: part.source.media_type,
                size: rawBytes.byteLength,
                created_at: new Date().toISOString(),
              },
              stream: () => Readable.from(rawBytes),
            },
            attachmentsDir,
            rawBytes,
            options.sessionMedia,
          ).catch(() => null);
        } else {
          const dir = await resolveOriginalsDir();
          originalPath = await persistOriginalImage(rawBytes, part.source.media_type, { dir });
        }
        const text = buildImageCompressionCaption({
          original: {
            width: compressed.originalWidth,
            height: compressed.originalHeight,
            byteLength: compressed.originalByteLength,
            mimeType: part.source.media_type,
          },
          final: {
            width: compressed.width,
            height: compressed.height,
            byteLength: compressed.finalByteLength,
            mimeType: compressed.mimeType,
          },
          originalPath,
        });
        items.push({
          type: 'text',
          text,
          presentation: { spans: [{ start: 0, end: text.length, kind: 'image_compression' }] },
        });
        items.push({
          type: 'image',
          source: { kind: 'base64', media_type: compressed.mimeType, data: compressed.base64 },
          name: part.name,
          ...(originalFileId !== undefined ? { original_file_id: originalFileId } : {}),
        });
        return { notes, items, changed: true };
      }
      items.push(part);
      return { notes, items, changed: false };
    }

    if (part.type === 'image' && part.source.kind === 'url') {
      items.push(part);
      return { notes, items, changed: false };
    }

    if ((part.type === 'image' || part.type === 'video') && part.source.kind === 'session_media') {
      const file = await getFile(part.source.file_id);
      assertMediaFile(file, part.type);
      const attachedPath = await materialize(file, await resolveAttachmentsDir());
      notes.push({ path: attachedPath, name: file.meta.name, mediaType: file.meta.media_type, size: file.meta.size, kind: part.type });
      const item = { ...part, name: sanitizeAttachmentName(part.name ?? file.meta.name) };
      stampMediaSize(item, file.meta.size);
      items.push(item);
      return { notes, items, changed: true };
    }

    if (part.type === 'audio' && (part.source.kind === 'file' || part.source.kind === 'session_media')) {
      const fileId = part.source.file_id;
      const file = await getFile(fileId);
      if (part.source.kind === 'file' && options.sessionMedia !== undefined) await retainSessionMedia(options.sessionMedia, file, undefined, false, store);
      const dir = await resolveAttachmentsDir();
      const wavPath = audioWavAttachmentPath(dir, file.meta.id);
      const wavFormat = await inspectWav(wavPath);
      const wav = wavFormat !== undefined;
      if (part.source.kind === 'file') assertAudioFile(file, false);
      else if (!wav) assertAudioFile(file, true);
      const originalPath = await materialize(file, dir);
      notes.push({ path: originalPath, name: file.meta.name, mediaType: file.meta.media_type, size: file.meta.size, kind: 'audio' });
      const wavName = `${file.meta.name.replace(/\.[^./\\]*$/u, '')}.wav`;
      const name = sanitizeAttachmentName(wav ? wavName : file.meta.name);
      const mediaType = wav ? 'audio/wav' : file.meta.media_type;
      const attachedPath = wav ? wavPath : originalPath;
      const size = wav ? (await stat(wavPath)).size : file.meta.size;
      const audioFormat = wavFormat === undefined ? undefined : describeWavFormat(wavFormat);
      if (wav) notes.push({ path: attachedPath, name, mediaType, size, kind: 'audio', audioFormat });
      const item = {
        ...part,
        name: sanitizeAttachmentName(part.name ?? file.meta.name),
        source: part.source.kind === 'file' && options.sessionMedia !== undefined ? { kind: 'session_media', file_id: fileId } : part.source,
      } as WireContent[number];
      stampMediaSize(item, file.meta.size);
      items.push(item);
      return { notes, items, changed: true };
    }

    if (part.type === 'file') {
      const file = await getFile(part.file_id);
      if (options.sessionMedia !== undefined) {
        await retainSessionMedia(options.sessionMedia, file, undefined, knownAbsentInSessionMedia.has(file.meta.id), store);
      }
      const attachedPath = await materialize(file, await resolveAttachmentsDir());
      notes.push({ path: attachedPath, fileId: file.meta.id, name: file.meta.name, mediaType: file.meta.media_type, size: file.meta.size, kind: 'file' });
      return { notes, items, changed: true };
    }

    if ((part.type !== 'image' && part.type !== 'video') || (part.source.kind !== 'file' && part.source.kind !== 'session_media')) {
      items.push(part);
      return { notes, items, changed: false };
    }

    const file = await getFile(part.source.file_id);
    assertMediaFile(file, part.type);
    if (part.type === 'image') {
      const data = await readFileOrStream(file);
      let mediaType = file.meta.media_type;
      mediaType = resolveEffectiveImageMime(mediaType, data);
      mediaType = normalizeImageMime(mediaType);
      let compressMs = 0;
      if (part.source.kind === 'file' && options.sessionMedia !== undefined) {
        await retainSessionMedia(options.sessionMedia, file, data, knownAbsentInSessionMedia.has(file.meta.id), store);
      }
      const [attachedPath, compressed] = await Promise.all([
        resolveAttachmentsDir().then((dir) => materialize(file, dir, data)),
        (async () => {
          const compressStarted = performance.now();
          const result = await compressImageForModel(data, mediaType, {
            telemetry: telemetryFor('prompt_file'),
            cpuWorker: options.cpuWorker,
          });
          compressMs = Number((performance.now() - compressStarted).toFixed(2));
          return result;
        })(),
      ]);
      imageStats.push({
        bytes: data.length,
        width: compressed.width,
        height: compressed.height,
        originalWidth: compressed.originalWidth,
        originalHeight: compressed.originalHeight,
        changed: compressed.changed,
        compressMs,
      });
      notes.push({ path: attachedPath, name: file.meta.name, mediaType: file.meta.media_type, size: file.meta.size, kind: part.type });
      let finalFile = file;
      if (compressed.changed) {
        const compressedBuffer = Buffer.from(compressed.data.buffer, compressed.data.byteOffset, compressed.data.byteLength);
        const compressedName = compressedUploadName(file.meta.name, compressed.mimeType);
        const saved = await store.save(
          Readable.from(compressedBuffer),
          compressedName,
          { mimeType: compressed.mimeType },
        );
        ownedFileIds.add(saved.id);
        const savedFile: GetResult = {
          meta: saved,
          stream: () => Readable.from(compressedBuffer),
        };
        await retainSessionMedia(options.sessionMedia, savedFile, compressedBuffer, true, store);
        finalFile = savedFile;
        const text = buildImageCompressionCaption({
          original: {
            width: compressed.originalWidth,
            height: compressed.originalHeight,
            byteLength: compressed.originalByteLength,
            mimeType: mediaType,
          },
          final: {
            width: compressed.width,
            height: compressed.height,
            byteLength: compressed.finalByteLength,
            mimeType: compressed.mimeType,
          },
          originalPath: attachedPath,
        });
        items.push({
          type: 'text',
          text,
          presentation: { spans: [{ start: 0, end: text.length, kind: 'image_compression' }] },
        });
      }
      const originalFileId = compressed.changed
        ? (part.original_file_id ?? file.meta.id)
        : part.original_file_id;
      items.push({
        type: 'image',
        source: { kind: 'url', url: buildDaemonFileUrl(finalFile.meta.id) },
        name: sanitizeAttachmentName(part.name ?? file.meta.name),
        ...(originalFileId !== undefined && originalFileId !== finalFile.meta.id ? { original_file_id: originalFileId } : {}),
      });
      return { notes, items, changed: true };
    }

    if (part.source.kind === 'file' && options.sessionMedia !== undefined) await retainSessionMedia(options.sessionMedia, file, undefined, false, store);
    const attachedPath = await materialize(file, await resolveAttachmentsDir());
    notes.push({ path: attachedPath, name: file.meta.name, mediaType: file.meta.media_type, size: file.meta.size, kind: part.type });
    const item = {
      type: 'video',
      source: { kind: 'url', url: buildDaemonFileUrl(file.meta.id) },
      name: part.name ?? file.meta.name,
    } as WireContent[number];
    stampMediaSize(item, file.meta.size);
    items.push(item);
    return { notes, items, changed: true };
  };

  const sourceStarts: number[] = [];
  try {
    const slots: (PreparedSlot | undefined)[] = Array.from({ length: input.length });
    let nextIndex = 0;
    let failed = false;
    const concurrency = Math.min(6, input.length);
    const settled = await Promise.allSettled(
      Array.from({ length: concurrency }, async () => {
        while (!failed && nextIndex < input.length) {
          const index = nextIndex++;
          try {
            slots[index] = await preparePart(input[index]!);
          } catch (error) {
            failed = true;
            throw error;
          }
        }
      }),
    );
    const rejected = settled.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (rejected !== undefined) throw rejected.reason;
    for (let index = 0; index < slots.length; index += 1) {
      sourceStarts.push(content.length);
      const slot = slots[index]!;
      if (slot.changed) changed = true;
      for (const note of slot.notes) addAttachmentNote(note);
      for (const item of slot.items) content.push(item);
    }
    const sourceRanges = input.flatMap((part, index) => part.type === 'text' ? [] : [{
      index, start: sourceStarts[index]!, end: sourceStarts[index + 1] ?? content.length,
    }]);
    return {
      content: changed ? content : input,
      sourceRanges,
      imageStats: imageStats.length > 0 ? imageStats : undefined,
      discard,
    };
  } catch (error) {
    await discard();
    throw error;
  }
}

function compressedUploadName(originalName: string, mimeType: string): string {
  const base = originalName.replace(/\.[^./\\]*$/, '');
  return `${base.length > 0 ? base : 'image'}.${imageExtensionForMime(mimeType)}`;
}

const ATTACHMENT_NAME_MAX = 100;

export function sanitizeAttachmentName(name: string): string {
  let cleaned = name
    .replaceAll(/[\\/:*?"<>|]/g, '_')
    .replaceAll(/[\u0000-\u001F\u007F]/g, '')
    .replace(/^\.+/, '')
    .trim()
    .replace(/[ .]+$/u, '')
    .slice(0, ATTACHMENT_NAME_MAX);
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(cleaned)) cleaned = `_${cleaned}`;
  return cleaned.length > 0 ? cleaned : 'attachment';
}

async function digestTargetFile(filePath: string): Promise<string | undefined> {
  try {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath, { highWaterMark: 64 * 1024 });
    try {
      for await (const chunk of stream) hash.update(chunk as Uint8Array);
      return hash.digest('hex');
    } finally {
      stream.destroy();
    }
  } catch {
    return undefined;
  }
}

async function materializeAttachmentToDir(
  file: GetResult,
  dir: string,
  preloaded?: Buffer,
  sessionMedia?: ISessionMediaStore,
): Promise<string> {
  await mkdir(dir, { recursive: true });
  const leafName = `${file.meta.id}-${sanitizeAttachmentName(file.meta.name)}`;
  if (sessionMedia?.linkAttachmentAlias !== undefined) {
    const linked = await sessionMedia.linkAttachmentAlias(file.meta.id, dir, leafName).catch(() => undefined);
    if (linked !== undefined) return linked;
  }
  const target = join(dir, leafName);
  const tempPath = `${target}.tmp.${process.pid}.${randomUUID()}`;
  try {
    if (preloaded !== undefined) {
      const existingDigest = await digestTargetFile(target);
      if (existingDigest !== undefined && existingDigest === createHash('sha256').update(preloaded).digest('hex')) {
        return target;
      }
      await writeFile(tempPath, preloaded);
    } else {
      const hash = createHash('sha256');
      const source = Readable.from((async function* () {
        for await (const chunk of file.stream()) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
          hash.update(buf);
          yield buf;
        }
      })());
      await pipeline(source, createWriteStream(tempPath));
      const newDigest = hash.digest('hex');
      const existingDigest = await digestTargetFile(target);
      if (existingDigest !== undefined && existingDigest === newDigest) {
        await unlink(tempPath).catch(() => undefined);
        return target;
      }
    }
    await rename(tempPath, target);
    return target;
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

function imageExtensionForMime(mediaType: string): string {
  const subtype = mediaType.split('/')[1]?.toLowerCase().split('+')[0] ?? '';
  const ext = subtype.replaceAll(/[^a-z0-9-]/g, '');
  return ext.length > 0 ? ext : 'img';
}

function buildAttachedFileNotice(name: string, mediaType: string, size: number, path: string): string {
  return `Attached file "${name}" (${mediaType}, ${size} bytes): ${path} — open it with the Read tool`;
}

function buildAttachedImageNotice(name: string, mediaType: string, size: number, path: string): string {
  return `Attached image "${name}" (${mediaType}, ${size} bytes): ${path} — already visible inline in this message; use this path only when passing the file to a script, subagent, or pixel-crop tool, do not re-read the whole image with ReadMediaFile`;
}

function buildAttachedVideoNotice(name: string, mediaType: string, size: number, path: string): string {
  return `Attached video "${name}" (${mediaType}, ${size} bytes): ${path} — already attached to this message; use this path when a tool or script needs the local file`;
}

function describeWavFormat(format: WavAudioFormat): string {
  if (format.audioFormat === 1 && format.channels === 1 && format.sampleRate === 16_000 && format.bitsPerSample === 16) {
    return '16 kHz mono 16-bit PCM WAV';
  }
  const channels = `${format.channels} channel${format.channels === 1 ? '' : 's'}`;
  const codec = format.audioFormat === 1 ? 'PCM' : `format ${format.audioFormat}`;
  return `unconverted WAV source (${format.sampleRate} Hz, ${channels}, ${format.bitsPerSample}-bit ${codec}; not normalized for ASR)`;
}

function buildAttachedAudioNotice(name: string, mediaType: string, size: number, path: string): string {
  return `Attached audio "${name}" (${mediaType}, ${size} bytes): ${path} — listen with an audio-capable tool or use this path`;
}

async function readFileOrStream(file: GetResult): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of file.stream()) {
    chunks.push(Buffer.from(chunk as string | Uint8Array));
  }
  return Buffer.concat(chunks);
}

function assertMediaFile(file: GetResult, expected: 'image' | 'video'): void {
  const prefix = expected === 'video' ? 'video/' : 'image/';
  if (file.meta.media_type.toLowerCase().startsWith(prefix)) return;
  throw new Error2(
    'validation.failed',
    `file ${file.meta.id} is ${file.meta.media_type}, not ${expected === 'video' ? 'a video' : 'an image'}`,
  );
}

function assertAudioFile(file: GetResult, canonical: boolean): void {
  const mediaType = file.meta.media_type.toLowerCase();
  if (mediaType.startsWith('audio/') || canonical && mediaType === 'application/octet-stream') return;
  throw new Error2('validation.failed', `file ${file.meta.id} is ${file.meta.media_type}, not audio`);
}
