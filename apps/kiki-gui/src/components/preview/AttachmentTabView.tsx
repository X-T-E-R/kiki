/**
 * Session-copy / URL resource preview view — renders `session-copy` and `url`
 * `PreviewResource` instances driven by `resource.type` (`classifyResource`),
 * sharing `DocumentTabView`, `SandboxedHtmlPreview`, `Markdown`, `CodeEditor`,
 * `ImageViewport`, and HTML5 players with host-file tabs, plus shared
 * `resourceActions` header controls.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { appendToDraft } from '@kiki/session-core/composer';
import { basenameOf, formatBytes, resolveHostPath, type MediaRef } from '@kiki/session-core/composer/media';
import { errorToText } from '@kiki/session-core/util';
import { useHost } from '#/host';
import type { HostSaveSink } from '#/host/host';
import { browserSaveSink, bufferedSaveSink } from '#/host/saveSink';
import { useI18n } from '#/i18n';
import { copyTextToClipboard } from '#/lib/clipboard';
import { pushToast, runToastAction } from '#/lib/toasts';
import { useOptionalConnection } from '#/state/connection';
import {
  classifyResource,
  resourceActions,
  resourceMutability,
  type PreviewReadState,
  type PreviewResource,
  type ResourceActionId,
} from '#/state/previewResource';
import { CodeEditor } from '../CodeEditor';
import { Icon } from '../icons';
import { imageDownloadFailureText, imageDownloadSink, imageDownloadStep, saveMediaToDisk, streamMediaSourceToSink } from '../imageActions';
import { safeImagePreviewName } from '../imagePreviewName';
import { ImageViewport } from '../ImageViewport';
import { Markdown } from '../Markdown';
import { MediaLoadFailure, useActiveDraftKey, useSessionMedia } from '../mediaParts';
import { useMediaPreview } from '../mediaPreviewContext';
import { MiniContextMenu, type MiniMenuEntry } from '../MiniContextMenu';
import { useSessionMediaPlayback } from '../useSessionMediaPlayback';
import { DocumentTabView } from './DocumentTabView';
import { PreviewHeaderActionsPortal, usePreviewHeaderSlot } from './PreviewHeaderSlot';
import {
  BODY_ACTION_CLASS,
  CAPTION_ACTION_CLASS,
  classifyHtmlPreviewError,
  DelayedReadingNotice,
  HEADER_ACTION_CLASS,
  HtmlExternalResourcesStrip,
  INK_BUTTON_CLASS,
  isLocalKikiComputer,
  mentionTokenFor,
  relativeToCwd,
  resolvePreviewUrl,
  SandboxedHtmlPreview,
  useHtmlPreviewCspBlocked,
  usePreviewEnvironment,
  usePreviewReadingScroll,
  type HtmlPreviewState,
  type PreviewScrollPosition,
} from './shared';

export function PreviewAttachmentView({
  tabKey,
  resource,
  size,
  sessionId: fallbackSessionId,
  workspaceRoot,
  visible,
  externalReloadNonce,
  onOpenImage,
  onOpenCurrentFile,
  onReadStateChange,
  position,
  onScrollPosition,
}: {
  readonly tabKey: string;
  readonly resource: PreviewResource;
  readonly size?: number;
  readonly sessionId?: string;
  readonly workspaceRoot?: string;
  readonly visible: boolean;
  readonly externalReloadNonce?: number;
  readonly onOpenImage: (src: string, name?: string, sourcePath?: string) => void;
  readonly onOpenCurrentFile?: (path: string) => void;
  readonly onReadStateChange?: (state: PreviewReadState) => void;
  readonly position?: PreviewScrollPosition;
  readonly onScrollPosition?: (position: { top: number; left?: number }) => void;
}) {
  const host = useHost();
  const { t } = useI18n();
  const connection = useOptionalConnection();
  const client = connection?.client;
  const mediaPreview = useMediaPreview();
  const remoteScope = !isLocalKikiComputer(connection);
  const remoteBrokered = connection?.connectionSource === 'remote' || client?.isBrokeredRemote === true;
  const { source } = resource;
  const sessionId =
    source.kind === 'session-copy' && source.sessionId !== ''
      ? source.sessionId
      : fallbackSessionId;
  const activeDraftKey = useActiveDraftKey(sessionId);
  const environment = usePreviewEnvironment(sessionId);
  const remotePlaybackScope = !environment.isKikiComputer;
  const fallbackName = resource.type === 'image' ? t('media.image') : t('media.attachment');
  const name =
    resource.name ??
    (source.kind === 'session-copy'
      ? basenameOf(source.fileId)
      : source.kind === 'host-file'
        ? basenameOf(source.path)
        : fallbackName);
  const isCopy = resourceMutability(resource) === 'copy';
  const trustedPath =
    resource.origin !== undefined && resource.origin.trusted
      ? resolveHostPath(resource.origin.path, workspaceRoot)
      : source.kind === 'host-file'
        ? resolveHostPath(source.path, workspaceRoot)
        : undefined;
  const trustedDirectory = useMemo(() => {
    if (trustedPath === undefined) return undefined;
    const normalized = trustedPath.replaceAll('\\', '/');
    return normalized.slice(0, normalized.lastIndexOf('/')) || '/';
  }, [trustedPath]);
  const downloadName = safeImagePreviewName({ name: resource.name, path: trustedPath });

  const fileId = source.kind === 'session-copy' ? source.fileId : undefined;
  const sourceId = source.kind === 'session-copy' ? source.sourceId : undefined;
  const url = source.kind === 'url' ? source.url : undefined;

  const html = resource.type === 'html';
  const markdown = resource.type === 'markdown';
  const documentPreview =
    (resource.type === 'pdf' || resource.type === 'office' || resource.type === 'table') &&
    fileId !== undefined &&
    sessionId !== undefined;
  const textPreview =
    !html &&
    !documentPreview &&
    (markdown || resource.type === 'text' || resource.type === 'table');
  const viewable =
    html ||
    documentPreview ||
    textPreview ||
    resource.type === 'image' ||
    resource.type === 'video' ||
    resource.type === 'audio';

  const [mode, setMode] = useState<'rendered' | 'source'>('rendered');
  const [attempt, setAttempt] = useState(0);
  const [failedMediaBlobKey, setFailedMediaBlobKey] = useState<string | null>(null);
  const [searchNonce, setSearchNonce] = useState(0);
  const [htmlPreviewState, setHtmlPreviewState] = useState<HtmlPreviewState>({ status: 'idle' });
  const [allowExternalScope, setAllowExternalScope] = useState<{
    readonly client: typeof client;
    readonly fileId: string | undefined;
    readonly sessionId: string | undefined;
    readonly source: PreviewResource['source'];
  } | null>(null);
  const allowExternalResources =
    allowExternalScope !== null &&
    allowExternalScope.client === client &&
    allowExternalScope.fileId === fileId &&
    allowExternalScope.sessionId === sessionId &&
    allowExternalScope.source === source;
  const blockedExternalCount = useHtmlPreviewCspBlocked(htmlPreviewState, allowExternalResources);
  const [docReadStatus, setDocReadStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [moreAnchor, setMoreAnchor] = useState<{ x: number; y: number } | null>(null);
  const expiryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (externalReloadNonce !== undefined && externalReloadNonce > 0) {
      setAttempt((value) => value + 1);
    }
  }, [externalReloadNonce]);

  const mediaElementsRef = useRef<Set<HTMLMediaElement>>(new Set());
  const registerMediaElement = useCallback((element: HTMLMediaElement | null) => {
    if (element !== null) mediaElementsRef.current.add(element);
    return () => {
      if (element !== null) mediaElementsRef.current.delete(element);
    };
  }, []);

  useEffect(() => {
    if (visible) return;
    for (const element of mediaElementsRef.current) {
      if (document.fullscreenElement !== element && !element.paused) {
        element.pause();
      }
    }
  }, [visible]);

  const canonicalItem = useMemo<MediaRef>(() => {
    const kind: MediaRef['kind'] =
      resource.type === 'image'
        ? 'image'
        : resource.type === 'video'
          ? 'video'
          : resource.type === 'audio'
            ? 'audio'
            : 'file';
    return {
      kind,
      fileId,
      sourceId,
      url,
      name,
      mime: resource.mime,
      size,
      origin:
        resource.origin !== undefined && resource.origin.trusted
          ? { path: resource.origin.path, trusted: true }
          : undefined,
    };
  }, [fileId, sourceId, url, name, resource.mime, resource.origin, resource.type, size]);

  const playback = useSessionMediaPlayback(canonicalItem, sessionId, client, remotePlaybackScope, attempt);
  const shouldLoadBytes =
    viewable &&
    !documentPreview &&
    playback.status === 'fallback' &&
    (!html || mode === 'source' || htmlPreviewState.status === 'error');
  const load = useSessionMedia(canonicalItem, sessionId, shouldLoadBytes, false, attempt);
  const mediaBlobKey = `${tabKey}\0${attempt}\0${load.status === 'ready' ? load.url : ''}`;
  const blobPlaybackFailed = failedMediaBlobKey === mediaBlobKey;
  const isImageAttachment = resource.type === 'image' || canonicalItem.kind === 'image';
  const openAttachmentLightbox = useCallback((fallbackSrc: string) => {
    if (
      mediaPreview?.openGalleryImage !== undefined &&
      sessionId === mediaPreview.sessionId &&
      isImageAttachment &&
      (canonicalItem.fileId !== undefined || canonicalItem.url !== undefined)
    ) {
      mediaPreview.openGalleryImage(canonicalItem, undefined, fallbackSrc);
      return;
    }
    onOpenImage(fallbackSrc, name, trustedPath);
  }, [canonicalItem, isImageAttachment, mediaPreview, name, onOpenImage, sessionId, trustedPath]);
  const { panelRef, onReadingReady } = usePreviewReadingScroll(visible, position, onScrollPosition);
  const [transfer, setTransfer] = useState<{
    readonly status: 'idle' | 'downloading' | 'saving' | 'saved' | 'failed';
    readonly bytes?: number;
    readonly total?: number;
    readonly message?: string;
  }>({ status: 'idle' });
  const downloadControllerRef = useRef<AbortController | null>(null);
  useEffect(() => () => { downloadControllerRef.current?.abort(); }, [client, sessionId, fileId, source]);

  const effectiveResource = useMemo<PreviewResource>(() => {
    if (load.status !== 'ready') return resource;
    const refined = classifyResource({
      name,
      mime: load.mime || resource.mime,
      head: load.bytes.subarray(0, 512),
    });
    return refined === resource.type ? resource : { ...resource, type: refined, mime: load.mime || resource.mime };
  }, [load, name, resource]);

  const hasPreviewFallback = isImageAttachment && load.status === 'loading' && load.thumbnailUrl !== undefined;
  const readState = useMemo<PreviewReadState>(() => {
    let status: 'loading' | 'ready' | 'failed';
    if (documentPreview) {
      status = docReadStatus;
    } else if (!viewable) {
      status = 'ready';
    } else if (html && mode === 'rendered') {
      if (htmlPreviewState.status === 'ready') status = 'ready';
      else if (htmlPreviewState.status === 'error') {
        status = load.status === 'failed' ? 'failed' : load.status === 'ready' ? 'ready' : 'loading';
      } else {
        status = 'loading';
      }
    } else if (playback.status === 'ready' || load.status === 'ready' || (playback.status !== 'failed' && hasPreviewFallback)) {
      status = 'ready';
    } else if (playback.status === 'failed' || load.status === 'failed') {
      status = 'failed';
    } else {
      status = 'loading';
    }
    return {
      status,
      readableFromDevice: status !== 'failed',
      originalReadable: trustedPath !== undefined && status !== 'failed',
    };
  }, [documentPreview, docReadStatus, viewable, html, mode, htmlPreviewState.status, playback.status, load.status, hasPreviewFallback, trustedPath]);

  useEffect(() => {
    onReadStateChange?.(readState);
  }, [readState, onReadStateChange]);

  const actions = useMemo(
    () => resourceActions(effectiveResource, environment, readState),
    [effectiveResource, environment, readState],
  );
  const actionIds = useMemo<ReadonlySet<ResourceActionId>>(
    () => new Set(actions.map((action) => action.id)),
    [actions],
  );

  useEffect(() => {
    if (load.status === 'ready' || htmlPreviewState.status === 'ready') onReadingReady();
  }, [load.status, htmlPreviewState.status, mode, onReadingReady]);

  useEffect(() => {
    if (!html) {
      setHtmlPreviewState({ status: 'idle' });
      return undefined;
    }
    if (client === undefined) {
      setHtmlPreviewState({ status: 'loading' });
      return undefined;
    }
    let cancelled = false;
    let activePreviewId: string | null = null;
    setHtmlPreviewState({ status: 'loading' });
    const openHtml = async () => {
      if (fileId !== undefined && sessionId !== undefined) {
        return client.openHtmlPreview({
          session_id: sessionId,
          file_id: fileId,
          source_id: sourceId,
          name,
          ...(allowExternalResources ? { allow_external_resources: true } : {}),
        });
      }
      const hostPath = !remoteScope && source.kind === 'host-file' ? resolveHostPath(source.path, workspaceRoot) : undefined;
      if (hostPath !== undefined) {
        return client.openHtmlPreview({
          path: hostPath,
          workspace_root: workspaceRoot,
          ...(allowExternalResources ? { allow_external_resources: true } : {}),
        });
      }
      throw new Error('html_preview_unavailable');
    };
    openHtml().then(
      (response) => {
        if (cancelled) {
          void client.closeHtmlPreview(response.preview_id);
          return;
        }
        activePreviewId = response.preview_id;
        const resolvedUrl = resolvePreviewUrl(response.url, client.baseUrl);
        setHtmlPreviewState({
          status: 'ready',
          previewId: response.preview_id,
          url: resolvedUrl,
          sandbox: response.sandbox,
          expiresAt: response.expires_at,
          networkMode: response.network_mode,
        });
        const ttl = Math.max(0, response.expires_at - Date.now());
        if (expiryTimerRef.current !== null) clearTimeout(expiryTimerRef.current);
        expiryTimerRef.current = setTimeout(() => {
          if (!cancelled) setHtmlPreviewState({ status: 'error', error: new Error('html_preview_expired') });
        }, ttl);
      },
      (error: unknown) => {
        if (!cancelled) setHtmlPreviewState({ status: 'error', error });
      },
    );
    return () => {
      cancelled = true;
      if (expiryTimerRef.current !== null) {
        clearTimeout(expiryTimerRef.current);
        expiryTimerRef.current = null;
      }
      if (activePreviewId !== null) {
        void client.closeHtmlPreview(activePreviewId);
        activePreviewId = null;
      }
    };
  }, [client, html, fileId, sourceId, source, sessionId, workspaceRoot, remoteScope, name, attempt, allowExternalResources]);

  const downloadAttachment = useCallback(async () => {
    const targetName = downloadName ?? name;
    const hostPath = fileId !== undefined ? undefined : (source.kind === 'host-file' ? source.path : undefined);
    const canStream =
      client !== undefined &&
      ((hostPath !== undefined && (
        typeof (client as { downloadHostFile?: unknown }).downloadHostFile === 'function' ||
        (sessionId !== undefined && typeof (client as { fsRead?: unknown }).fsRead === 'function')
      )) ||
        (sessionId !== undefined && fileId !== undefined && typeof (client as { downloadSessionMedia?: unknown }).downloadSessionMedia === 'function'));
    const downloadScope = { localKikiComputer: !remoteScope, workspaceRoot, remoteBrokered };
    if (!canStream) {
      try {
        await saveMediaToDisk(
          {
            url: url ?? (load.status === 'ready' ? load.url : undefined),
            path: hostPath,
            fileId,
          },
          targetName,
          host,
          client as Parameters<typeof saveMediaToDisk>[3],
          sessionId,
          undefined,
          downloadScope,
        );
        setTransfer({ status: 'saved' });
      } catch (error) {
        const message = imageDownloadFailureText(error, t);
        setTransfer({ status: 'failed', message });
        pushToast({ tone: 'error', text: message, detail: errorToText(error) });
      }
      return;
    }
    downloadControllerRef.current?.abort();
    const controller = new AbortController();
    downloadControllerRef.current = controller;
    let sink: HostSaveSink | null = null;
    setTransfer({ status: 'downloading', bytes: 0, total: size });
    try {
      sink = await imageDownloadStep('write', () =>
        host.openSaveSink !== undefined
          ? host.openSaveSink(targetName)
          : host.saveBlob !== undefined
            ? Promise.resolve(bufferedSaveSink((blob) => host.saveBlob!(blob, targetName)))
            : browserSaveSink(targetName),
      );
      if (sink === null) {
        if (!controller.signal.aborted) setTransfer({ status: 'idle' });
        return;
      }
      controller.signal.throwIfAborted();
      const target = imageDownloadSink(sink);
      const consume = async (chunk: Uint8Array, progress: { bytes: number; totalBytes?: number }) => {
        await target.write(chunk);
        if (!controller.signal.aborted) {
          setTransfer({ status: 'downloading', bytes: progress.bytes, total: progress.totalBytes });
        }
      };
      await imageDownloadStep('read', () => streamMediaSourceToSink(
        { path: hostPath, fileId },
        client as Parameters<typeof streamMediaSourceToSink>[1],
        sessionId,
        consume,
        { signal: controller.signal, ...downloadScope },
      ));
      controller.signal.throwIfAborted();
      setTransfer({ status: 'saving' });
      const saved = await target.close();
      if (!controller.signal.aborted) setTransfer({ status: saved ? 'saved' : 'idle' });
    } catch (error) {
      await sink?.abort().catch(() => {});
      if (!controller.signal.aborted) {
        const message = imageDownloadFailureText(error, t);
        setTransfer({ status: 'failed', message });
        pushToast({ tone: 'error', text: message, detail: errorToText(error) });
      }
    } finally {
      if (downloadControllerRef.current === controller) downloadControllerRef.current = null;
    }
  }, [url, fileId, source, load, downloadName, name, size, host, client, sessionId, remoteScope, workspaceRoot, remoteBrokered, t]);

  const decodedText = useMemo(
    () => (load.status === 'ready' && (textPreview || html) ? new TextDecoder().decode(load.bytes) : undefined),
    [load, textPreview, html],
  );

  const phoneForm = environment.phoneForm === true;
  const headerSlot = usePreviewHeaderSlot();
  const useUnifiedHead = visible && headerSlot.unifiedHead && headerSlot.actionsSlot !== null;
  const compact = phoneForm || headerSlot.widthTier === 'compact';
  const wide = !compact && headerSlot.widthTier === 'wide';
  const hasRenderedToggle = html || markdown;
  const canOpenCurrent = actionIds.has('open-current-file') && trustedPath !== undefined && onOpenCurrentFile !== undefined;
  const canDownload = actionIds.has('download');
  const showOpenCurrentInline = !compact && canOpenCurrent;
  const showRenderedToggleInline = !compact && hasRenderedToggle && actionIds.has('rendered-source');
  const showDownloadInline = canDownload && (wide || compact || (!showOpenCurrentInline && !showRenderedToggleInline));

  const moreEntries = useMemo<readonly MiniMenuEntry[]>(() => {
    const list: MiniMenuEntry[] = [];
    for (const action of actions) {
      if (
        action.id === 'open-current-file' &&
        !showOpenCurrentInline &&
        trustedPath !== undefined &&
        onOpenCurrentFile !== undefined
      ) {
        list.push({
          key: 'open-current-file',
          label: t('preview.openCurrentFile'),
          run: () => { onOpenCurrentFile(trustedPath); },
        });
      } else if (action.id === 'rendered-source' && !showRenderedToggleInline && hasRenderedToggle) {
        const nextMode = mode === 'rendered' ? 'source' : 'rendered';
        list.push({
          key: 'rendered-source',
          label: nextMode === 'source' ? t('preview.switchToSource') : t('preview.switchToRendered'),
          run: () => { setMode(nextMode); },
        });
      } else if (action.id === 'download' && canDownload && !showDownloadInline) {
        list.push({
          key: 'download',
          label: t('media.download'),
          run: () => { void downloadAttachment(); },
        });
      } else if (action.id === 'find-in-file' && textPreview) {
        list.push({
          key: 'find-in-file',
          label: t('preview.findInFile'),
          run: () => {
            if (markdown && mode !== 'source') setMode('source');
            setSearchNonce((n) => n + 1);
          },
        });
      } else if (action.id === 'add-to-chat' && (activeDraftKey ?? sessionId) !== undefined && trustedPath !== undefined) {
        const targetDraftKey = activeDraftKey ?? sessionId!;
        list.push({
          key: 'add-to-chat',
          label: t('preview.addToChat'),
          run: () => { appendToDraft(targetDraftKey, mentionTokenFor(trustedPath, workspaceRoot)); },
        });
      } else if (action.id === 'copy-content' && decodedText !== undefined) {
        list.push({
          key: 'copy-content',
          label: t('preview.copyContent'),
          run: () => copyTextToClipboard(decodedText),
        });
      } else if (action.id === 'copy-path' && trustedPath !== undefined) {
        const relativePath = relativeToCwd(trustedPath, workspaceRoot);
        if (relativePath !== trustedPath) {
          list.push({
            key: 'copy-relative',
            label: t('file.copyRelativePath'),
            run: () => copyTextToClipboard(relativePath),
          });
        }
        list.push({
          key: 'copy-absolute',
          label: t('file.copyPath'),
          run: () => copyTextToClipboard(trustedPath),
        });
      } else if (action.id === 'show-on-this-computer' && trustedPath !== undefined && host.revealPath !== undefined) {
        list.push({
          key: 'show-in-folder',
          label: isCopy ? t('preview.showOnThisComputer') : t('file.showInFolder'),
          run: () => { runToastAction(t('preview.showOnThisComputer'), () => host.revealPath!(trustedPath)); },
        });
      } else if (action.id === 'open-with-default-app' && trustedPath !== undefined && host.openPath !== undefined) {
        list.push({
          key: 'open-default-app',
          label: isCopy ? t('preview.openOriginalFile') : t('file.openDefaultApp'),
          run: () => {
            runToastAction(
              isCopy ? t('preview.openOriginalFile') : t('file.openDefaultApp'),
              () => host.openPath!(trustedPath),
            );
          },
        });
      }
    }
    return list;
  }, [actions, activeDraftKey, canDownload, sessionId, trustedPath, workspaceRoot, decodedText, host, isCopy, t, showOpenCurrentInline, showRenderedToggleInline, showDownloadInline, onOpenCurrentFile, hasRenderedToggle, mode, textPreview, markdown, downloadAttachment]);

  const sizeBytes = load.status === 'ready' ? load.bytes.byteLength : size;

  const copyNoticeNode = !compact && isCopy ? (
    <span className="flex min-w-0 items-center gap-1 text-[10.5px] text-ink-faint">
      <span className="truncate" data-preview-copy-notice>{t('preview.sentCopyNotice')}</span>
      {sizeBytes !== undefined ? (
        <span className="shrink-0 font-mono">· {formatBytes(sizeBytes)}</span>
      ) : null}
    </span>
  ) : null;

  const openCurrentButton = showOpenCurrentInline ? (
    <button
      type="button"
      data-open-current-file
      onClick={() => { onOpenCurrentFile(trustedPath); }}
      className={HEADER_ACTION_CLASS}
    >
      {t('preview.openCurrentFile')}
    </button>
  ) : null;

  const moreButton = moreEntries.length > 0 ? (
    <button
      type="button"
      title={t('preview.moreActions')}
      aria-label={t('preview.moreActions')}
      data-attachment-more
      onClick={(event) => {
        const rect = event.currentTarget.getBoundingClientRect();
        setMoreAnchor({ x: rect.right, y: rect.bottom + 4 });
      }}
      className={
        phoneForm
          ? 'flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-ink-soft transition-colors hover:bg-ink/[0.04] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink'
          : 'flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-ink-soft transition-colors hover:bg-ink/[0.05] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink pointer-coarse:h-11 pointer-coarse:w-11'
      }
    >
      <Icon name="more" size={phoneForm ? 16 : 14} />
    </button>
  ) : null;

  const attachmentToolbarControls = (
    <div className="flex shrink-0 items-center gap-1.5">
      {wide && !isCopy && sizeBytes !== undefined ? (
        <span className="shrink-0 font-mono text-[11px] text-ink-faint">
          {formatBytes(sizeBytes)}
        </span>
      ) : null}
      {openCurrentButton}
      {showRenderedToggleInline ? (
        <span className="flex shrink-0 items-center gap-0.5 rounded-md bg-ink/[0.05] p-0.5 text-[11px]">
          {(['rendered', 'source'] as const).map((option) => (
            <button
              key={option}
              type="button"
              data-preview-mode={option}
              data-md-mode={markdown ? option : undefined}
              data-html-mode={html ? option : undefined}
              aria-pressed={mode === option}
              onClick={() => { setMode(option); }}
              className={`rounded-[5px] px-2 py-0.5 transition-colors duration-[var(--kiki-motion-quick)] ${
                mode === option
                  ? 'bg-paper text-ink shadow-[var(--kiki-sheet-shadow)]'
                  : 'text-ink-faint hover:text-ink-soft'
              }`}
            >
              {option === 'rendered' ? t('preview.rendered') : t('preview.source')}
            </button>
          ))}
        </span>
      ) : null}
      {showDownloadInline ? (
        <button
          type="button"
          title={t('media.download')}
          aria-label={t('media.download')}
          data-download-file
          onClick={() => { void downloadAttachment(); }}
          className={
            phoneForm
              ? 'flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-ink-soft transition-colors hover:bg-ink/[0.04] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink'
              : compact
                ? 'flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-ink-soft transition-colors hover:bg-ink/[0.05] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink pointer-coarse:h-11 pointer-coarse:w-11'
                : HEADER_ACTION_CLASS
          }
        >
          <Icon name="arrowDown" size={phoneForm ? 16 : 12} />
        </button>
      ) : null}
      {moreButton}
    </div>
  );

  return (
    <div
      ref={panelRef}
      role="tabpanel"
      hidden={!visible}
      className={`min-h-0 flex-1 flex-col ${visible ? 'flex' : 'hidden'}`}
      data-preview-tabpanel={tabKey}
      data-attachment-preview
    >
      {documentPreview ? (
        <DocumentTabView
          source={{
            kind: 'session-media',
            fileId: fileId!,
            name,
            mediaType: resource.mime,
          }}
          sessionId={sessionId}
          client={client}
          active={visible}
          externalReloadNonce={externalReloadNonce}
          headerSubtitle={
            !phoneForm && isCopy ? (
              <span className="block truncate text-[10.5px] text-ink-faint" data-preview-copy-notice>
                {t('preview.sentCopyNotice')}
              </span>
            ) : undefined
          }
          headerActions={
            openCurrentButton !== null || moreButton !== null ? (
              <>
                {openCurrentButton}
                {moreButton}
              </>
            ) : undefined
          }
          onReadStateChange={setDocReadStatus}
          onOpenLocally={
            actionIds.has('open-with-default-app') && trustedPath !== undefined && host.openPath !== undefined
              ? () => {
                  runToastAction(
                    isCopy ? t('preview.openOriginalFile') : t('file.openDefaultApp'),
                    () => host.openPath!(trustedPath),
                  );
                }
              : undefined
          }
          onDownload={canDownload ? () => { void downloadAttachment(); } : undefined}
        />
      ) : (
        <>
          {useUnifiedHead ? (
            <PreviewHeaderActionsPortal active={visible}>
              {attachmentToolbarControls}
            </PreviewHeaderActionsPortal>
          ) : (
            <div data-preview-secondary-bar className="flex shrink-0 items-center gap-x-2 border-b border-hairline px-3 py-1.5">
              <div className="min-w-0 flex-1">
                <span className="block truncate font-mono text-[11px] text-ink-faint" title={trustedPath ?? name}>
                  {name}
                </span>
                {copyNoticeNode}
              </div>
              <div className="ml-auto flex shrink-0 items-center gap-1.5">
                {attachmentToolbarControls}
              </div>
            </div>
          )}
          {transfer.status !== 'idle' ? (
            <div
              role={transfer.status === 'failed' ? 'alert' : 'status'}
              className="flex shrink-0 items-center gap-3 border-b border-hairline px-3 py-1.5 text-[11px] text-ink-soft"
            >
              {transfer.status === 'downloading' ? (
                <>
                  <span className="font-mono">
                    {formatBytes(transfer.bytes ?? 0)}
                    {transfer.total === undefined ? '' : ` / ${formatBytes(transfer.total)}`}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      downloadControllerRef.current?.abort();
                      setTransfer({ status: 'idle' });
                    }}
                    className="text-accent"
                  >
                    {t('common.cancel')}
                  </button>
                </>
              ) : transfer.status === 'saving' ? (
                t('preview.saving')
              ) : transfer.status === 'saved' ? (
                t('preview.saved')
              ) : (
                <span className="text-danger">{transfer.message}</span>
              )}
            </div>
          ) : null}
          <div className="flex min-h-0 flex-1 flex-col">
            {html && mode === 'rendered' ? (
              htmlPreviewState.status === 'ready' ? (
                <>
                  <HtmlExternalResourcesStrip
                    blockedCount={blockedExternalCount}
                    onAllowExternal={() => {
                      setAllowExternalScope({ client, fileId, sessionId, source });
                    }}
                  />
                  <SandboxedHtmlPreview key={attempt} url={htmlPreviewState.url} sandbox={htmlPreviewState.sandbox} title={name} />
                </>
              ) : htmlPreviewState.status === 'loading' ? (
                <DelayedReadingNotice active />
              ) : htmlPreviewState.status === 'error' ? (
                <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center" data-html-preview-error={classifyHtmlPreviewError(htmlPreviewState.error)}>
                  <p className="max-w-md text-[13px] text-danger" role="alert">{t('preview.failed')}</p>
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <button
                      type="button"
                      data-html-reload
                      onClick={() => { setAttempt((value) => value + 1); }}
                      className="rounded-full bg-accent px-3 py-1 text-[12px] font-normal text-white shadow-sm transition-opacity hover:opacity-90"
                    >
                      {t('preview.htmlReload')}
                    </button>
                    <button
                      type="button"
                      data-html-view-source
                      onClick={() => { setMode('source'); }}
                      className="rounded-full border border-hairline px-3 py-1 text-[12px] text-ink-soft hover:border-hairline-strong hover:text-ink"
                    >
                      {t('preview.source')}
                    </button>
                  </div>
                </div>
              ) : null
            ) : !viewable ? (
              <div className="flex flex-1 flex-col items-start gap-3 p-4" data-preview-unsupported data-preview-read-state="unsupported">
                <p className="text-[13px] text-ink-soft">{t('preview.readUnsupported')}</p>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    data-download-file
                    onClick={() => { void downloadAttachment(); }}
                    className={INK_BUTTON_CLASS}
                  >
                    {t('media.download')}
                  </button>
                  {actionIds.has('open-with-default-app') && trustedPath !== undefined && host.openPath !== undefined ? (
                    <button
                      type="button"
                      data-open-default-app
                      onClick={() => {
                        runToastAction(
                          isCopy ? t('preview.openOriginalFile') : t('file.openDefaultApp'),
                          () => host.openPath!(trustedPath),
                        );
                      }}
                      className={BODY_ACTION_CLASS}
                    >
                      {isCopy ? t('preview.openOriginalFile') : t('file.open')}
                    </button>
                  ) : null}
                </div>
              </div>
            ) : playback.status === 'ready' ? (
              <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-3">
                {playback.mime.startsWith('video/') ? (
                  <video ref={registerMediaElement} src={playback.url} controls playsInline onError={playback.fail} data-preview-video className="max-h-full max-w-full" />
                ) : (
                  <audio ref={registerMediaElement} src={playback.url} controls preload="metadata" onError={playback.fail} data-preview-audio className="w-full max-w-2xl" />
                )}
              </div>
            ) : playback.status === 'failed' ? (
              <div className="flex min-h-0 flex-1 items-center justify-center p-4" data-preview-attachment-error>
                <MediaLoadFailure name={name} decode={false} onRetry={() => { setAttempt((value) => value + 1); }} />
              </div>
            ) : load.status === 'loading' ? (
              load.thumbnailUrl !== undefined && (effectiveResource.type === 'image' || canonicalItem.kind === 'image') ? (
                <ImageViewport
                  identity={tabKey}
                  src={load.thumbnailUrl}
                  alt={name}
                  caption={<span title={trustedPath ?? name}>{name}</span>}
                  meta={size !== undefined ? formatBytes(size) : undefined}
                  showHeader={!phoneForm}
                  actions={
                    <button
                      type="button"
                      onClick={() => { openAttachmentLightbox(load.thumbnailUrl!); }}
                      title={t('media.viewImage')}
                      aria-label={t('media.viewImage')}
                      className={CAPTION_ACTION_CLASS}
                    >
                      <Icon name="eye" size={14} />
                    </button>
                  }
                />
              ) : (
                <DelayedReadingNotice active />
              )
            ) : load.status === 'failed' ? (
              <div className="flex min-h-0 flex-1 items-center justify-center p-4" data-preview-attachment-error>
                <MediaLoadFailure name={name} decode={false} onRetry={() => { setAttempt((value) => value + 1); }} />
              </div>
            ) : load.mime.startsWith('image/') || effectiveResource.type === 'image' ? (
              <ImageViewport
                identity={tabKey}
                src={load.url}
                alt={name}
                caption={<span title={trustedPath ?? name}>{name}</span>}
                meta={formatBytes(load.bytes.byteLength)}
                showHeader={!phoneForm}
                actions={
                  <button
                    type="button"
                    onClick={() => { openAttachmentLightbox(load.url); }}
                    title={t('media.viewImage')}
                    aria-label={t('media.viewImage')}
                    className={CAPTION_ACTION_CLASS}
                  >
                    <Icon name="eye" size={14} />
                  </button>
                }
              />
            ) : (load.mime.startsWith('video/') || effectiveResource.type === 'video' || load.mime.startsWith('audio/') || effectiveResource.type === 'audio') && blobPlaybackFailed ? (
              <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-4" data-preview-attachment-error data-preview-media-decode-error>
                <MediaLoadFailure
                  name={name}
                  decode
                  failureKind="decode"
                  onRetry={() => {
                    setFailedMediaBlobKey(null);
                    setAttempt((value) => value + 1);
                  }}
                />
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <button
                    type="button"
                    data-download-file
                    onClick={() => { void downloadAttachment(); }}
                    className={INK_BUTTON_CLASS}
                  >
                    {t('media.download')}
                  </button>
                  {actionIds.has('open-with-default-app') && trustedPath !== undefined && host.openPath !== undefined ? (
                    <button
                      type="button"
                      data-open-default-app
                      onClick={() => {
                        runToastAction(
                          isCopy ? t('preview.openOriginalFile') : t('file.openDefaultApp'),
                          () => host.openPath!(trustedPath),
                        );
                      }}
                      className={BODY_ACTION_CLASS}
                    >
                      {isCopy ? t('preview.openOriginalFile') : t('file.open')}
                    </button>
                  ) : null}
                </div>
              </div>
            ) : load.mime.startsWith('video/') || effectiveResource.type === 'video' ? (
              <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-3">
                <video
                  ref={registerMediaElement}
                  src={load.url}
                  controls
                  playsInline
                  onError={() => { setFailedMediaBlobKey(mediaBlobKey); }}
                  data-preview-video
                  className="max-h-full max-w-full"
                />
              </div>
            ) : load.mime.startsWith('audio/') || effectiveResource.type === 'audio' ? (
              <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-3">
                <audio
                  ref={registerMediaElement}
                  src={load.url}
                  controls
                  preload="metadata"
                  onError={() => { setFailedMediaBlobKey(mediaBlobKey); }}
                  data-preview-audio
                  className="w-full max-w-2xl"
                />
              </div>
            ) : textPreview || html || effectiveResource.type === 'text' || effectiveResource.type === 'markdown' ? (
              (() => {
                const text = decodedText ?? new TextDecoder().decode(load.bytes);
                if ((markdown || effectiveResource.type === 'markdown') && mode === 'rendered') {
                  return (
                    <div data-preview-scroll className="min-h-0 flex-1 overflow-auto p-4">
                      <Markdown
                        mode="static"
                        text={text}
                        documentDirectory={trustedDirectory}
                      />
                    </div>
                  );
                }
                return (
                  <div className="min-h-0 flex-1 flex-col flex">
                    <CodeEditor
                      key={`${name}:${attempt}`}
                      path={name}
                      value={text}
                      generation={attempt}
                      readOnly
                      onChange={() => {}}
                      searchNonce={searchNonce}
                      ariaLabel={t('preview.openFile', { name })}
                    />
                  </div>
                );
              })()
            ) : (
              <div className="flex flex-1 flex-col items-start gap-3 p-4" data-preview-unsupported data-preview-read-state="unsupported">
                <p className="text-[13px] text-ink-soft">{t('preview.readUnsupported')}</p>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    data-download-file
                    onClick={() => { void downloadAttachment(); }}
                    className={INK_BUTTON_CLASS}
                  >
                    {t('media.download')}
                  </button>
                  {actionIds.has('open-with-default-app') && trustedPath !== undefined && host.openPath !== undefined ? (
                    <button
                      type="button"
                      data-open-default-app
                      onClick={() => {
                        runToastAction(
                          isCopy ? t('preview.openOriginalFile') : t('file.openDefaultApp'),
                          () => host.openPath!(trustedPath),
                        );
                      }}
                      className={BODY_ACTION_CLASS}
                    >
                      {isCopy ? t('preview.openOriginalFile') : t('file.open')}
                    </button>
                  ) : null}
                </div>
              </div>
            )}
          </div>
        </>
      )}
      {moreAnchor !== null && moreEntries.length > 0 ? (
        <MiniContextMenu
          x={moreAnchor.x}
          y={moreAnchor.y}
          entries={moreEntries}
          onClose={() => { setMoreAnchor(null); }}
          ariaLabel={t('preview.moreActions')}
          overlayId="preview-attachment-more-menu"
          dataAttribute="data-attachment-more-menu"
        />
      ) : null}
    </div>
  );
}
