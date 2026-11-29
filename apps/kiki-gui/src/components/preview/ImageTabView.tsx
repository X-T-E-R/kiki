/**
 * Full-resolution image preview tab.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import { basenameOf, formatBytes } from '@kiki/session-core/composer/media';
import { useHost } from '#/host';
import { useI18n } from '#/i18n';
import { usePhoneMode } from '#/lib/layoutHooks';
import { useOptionalConnection } from '#/state/connection';
import { classifyHostFileReadError } from '#/state/hostFileEditor';
import type { PreviewReadFailureReason, PreviewReadState } from '#/state/previewResource';
import { CodeEditor } from '../CodeEditor';
import { Icon } from '../icons';
import { resolveImageMime } from '../imageActions';
import { ImageViewport } from '../ImageViewport';
import { useMessageImageMenu } from '../mediaParts';
import { useMediaPreview } from '../mediaPreviewContext';
import { PreviewHeaderActionsPortal, usePreviewHeaderSlot } from './PreviewHeaderSlot';
import { HeaderFileActions } from './ResourceHeader';
import {
  CAPTION_ACTION_CLASS,
  ChangedOnDiskStrip,
  DelayedReadingNotice,
  downloadHostFile,
  isLocalKikiComputer,
  PreviewReadFailureView,
  readPreviewFileBytes,
} from './shared';

export function ImageTabView({
  path,
  sessionId,
  workspaceRoot,
  visible = true,
  fileWriteEpoch = 0,
  externalReloadNonce,
  onOpenImage,
  onCloseTab,
  onReadStateChange,
}: {
  readonly path: string;
  readonly sessionId?: string;
  readonly workspaceRoot?: string;
  readonly visible?: boolean;
  readonly fileWriteEpoch?: number;
  readonly externalReloadNonce?: number;
  readonly onOpenImage: (src: string, name?: string, sourcePath?: string) => void;
  readonly onCloseTab?: () => void;
  readonly onReadStateChange?: (state: PreviewReadState) => void;
}) {
  const host = useHost();
  const { t } = useI18n();
  const phoneMode = usePhoneMode();
  const headerSlot = usePreviewHeaderSlot();
  const useUnifiedHead = visible && headerSlot.unifiedHead && headerSlot.actionsSlot !== null;
  const compact = phoneMode || headerSlot.widthTier === 'compact';
  const connection = useOptionalConnection();
  const client = connection?.client;
  const mediaPreview = useMediaPreview();
  const localKikiComputer = isLocalKikiComputer(connection);
  const remoteBrokered = connection?.connectionSource === 'remote';
  const name = basenameOf(path);
  const isSvg = /\.svg$/iu.test(path);
  const [attempt, setAttempt] = useState(0);
  const [changedOnDisk, setChangedOnDisk] = useState(false);
  const [viewMode, setViewMode] = useState<'rendered' | 'source'>('rendered');
  const [state, setState] = useState<
    | { readonly status: 'loading' }
    | { readonly status: 'error'; readonly reason: PreviewReadFailureReason }
    | { readonly status: 'ready'; readonly url: string; readonly size: number; readonly etag?: string; readonly svgText?: string; readonly generation: number }
  >({ status: 'loading' });
  const generationRef = useRef(0);
  const imageMenu = useMessageImageMenu(
    { kind: 'image', path, name },
    state.status === 'ready' ? state.url : undefined,
    name,
  );

  useEffect(() => {
    setViewMode('rendered');
  }, [path]);

  const reload = useCallback(() => {
    setChangedOnDisk(false);
    setAttempt((value) => value + 1);
  }, []);

  useEffect(() => {
    if (externalReloadNonce !== undefined && externalReloadNonce > 0) reload();
  }, [externalReloadNonce, reload]);

  useEffect(() => {
    const status = state.status === 'error' ? 'failed' : state.status;
    const reason = state.status === 'error' ? state.reason : undefined;
    onReadStateChange?.({
      status,
      readableFromDevice: status !== 'failed' && reason !== 'remote-unreadable',
      originalReadable: status !== 'failed' && reason !== 'remote-unreadable',
      failureReason: reason,
    });
  }, [state, onReadStateChange]);

  useEffect(() => {
    if (client === undefined) {
      setState({ status: 'error', reason: 'error' });
      return;
    }
    let cancelled = false;
    let objectUrl: string | undefined;
    setChangedOnDisk(false);
    setState({ status: 'loading' });
    readPreviewFileBytes(client, path, { sessionId, workspaceRoot, localKikiComputer, remoteBrokered }).then(
      ({ bytes, mime, etag }) => {
        if (cancelled) return;
        const resolvedMime = resolveImageMime(bytes, mime) ?? mime;
        objectUrl = URL.createObjectURL(new Blob([bytes as BlobPart], { type: resolvedMime }));
        const svgText = isSvg ? new TextDecoder('utf-8').decode(bytes) : undefined;
        generationRef.current += 1;
        setState({ status: 'ready', url: objectUrl, size: bytes.byteLength, etag, svgText, generation: generationRef.current });
      },
      (error: unknown) => {
        if (!cancelled) setState({ status: 'error', reason: classifyHostFileReadError(error) });
      },
    );
    return () => {
      cancelled = true;
      if (objectUrl !== undefined) URL.revokeObjectURL(objectUrl);
    };
  }, [attempt, client, isSvg, localKikiComputer, path, remoteBrokered, sessionId, workspaceRoot]);

  const lastProbeAtRef = useRef(0);
  const checkDiskChange = useCallback(async (force = false) => {
    if (client === undefined || state.status !== 'ready' || state.etag === undefined) return;
    const now = Date.now();
    if (!force && now - lastProbeAtRef.current < 3_000) return;
    lastProbeAtRef.current = now;
    try {
      const probe = await readPreviewFileBytes(
        client,
        path,
        { sessionId, workspaceRoot, localKikiComputer, remoteBrokered },
        { ifNoneMatch: state.etag, probeOnly: true },
      );
      if (probe.notModified === true || probe.etag === state.etag) return;
      if (probe.etag !== undefined && probe.etag !== state.etag) {
        setChangedOnDisk(true);
      }
    } catch {
      // Ignore transient conditional-probe errors; explicit Reload shows any failure.
    }
  }, [client, localKikiComputer, path, remoteBrokered, sessionId, state, workspaceRoot]);

  const prevVisibleRef = useRef(visible);
  useEffect(() => {
    const becameVisible = visible && !prevVisibleRef.current;
    prevVisibleRef.current = visible;
    if (becameVisible) void checkDiskChange(true);
  }, [visible, checkDiskChange]);

  const prevWriteEpochRef = useRef(fileWriteEpoch);
  useEffect(() => {
    if (fileWriteEpoch !== prevWriteEpochRef.current) {
      prevWriteEpochRef.current = fileWriteEpoch;
      void checkDiskChange(true);
    }
  }, [fileWriteEpoch, checkDiskChange]);

  useEffect(() => {
    if (!visible) return undefined;
    const onFocus = () => { void checkDiskChange(false); };
    window.addEventListener('focus', onFocus);
    return () => { window.removeEventListener('focus', onFocus); };
  }, [visible, checkDiskChange]);

  if (state.status !== 'ready') {
    const readFailed = state.status === 'error';
    const failureReason = state.status === 'error' ? state.reason : undefined;
    const pendingControls = compact ? (
      <HeaderFileActions
        path={path}
        name={name}
        sessionId={sessionId}
        workspaceRoot={workspaceRoot}
        resourceType="image"
        canDownload={false}
        readFailed={readFailed}
        failureReason={failureReason}
        onReload={reload}
        widthTier={headerSlot.widthTier}
      />
    ) : (
      <button
        type="button"
        title={t('preview.reloadFile')}
        aria-label={t('preview.reloadFile')}
        data-header-reload
        onClick={reload}
        className={CAPTION_ACTION_CLASS}
      >
        <Icon name="refresh" size={12} />
      </button>
    );
    return (
      <>
        {useUnifiedHead ? (
          <PreviewHeaderActionsPortal active={visible}>
            {pendingControls}
          </PreviewHeaderActionsPortal>
        ) : (
          <div data-preview-secondary-bar className="flex h-9 shrink-0 items-center gap-2 border-b border-hairline px-3">
            <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-faint" title={path}>
              {name}
            </span>
            {pendingControls}
          </div>
        )}
        <div className="flex min-h-0 flex-1 flex-col overflow-auto">
          {state.status === 'loading' ? (
            <DelayedReadingNotice active />
          ) : readFailed && failureReason !== undefined ? (
            <PreviewReadFailureView
              reason={failureReason}
              path={path}
              onReload={reload}
              onCloseTab={onCloseTab}
              onDownload={
                failureReason === 'corrupted' && client !== undefined
                  ? () => {
                      void downloadHostFile(host, client, path, name, t, {
                        sessionId,
                        workspaceRoot,
                        localKikiComputer,
                      });
                    }
                  : undefined
              }
            />
          ) : null}
        </div>
      </>
    );
  }

  const svgModeToggle = isSvg && state.svgText !== undefined ? (
    <span
      role="group"
      aria-label={t('preview.rendered')}
      data-svg-view-mode
      className="flex shrink-0 items-center gap-0.5 rounded-md bg-ink/[0.05] p-0.5 text-[11px]"
    >
      {(['rendered', 'source'] as const).map((option) => (
        <button
          key={option}
          type="button"
          aria-pressed={viewMode === option}
          data-svg-mode={option}
          onClick={() => { setViewMode(option); }}
          className={`rounded-[5px] px-2 py-0.5 transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink ${
            viewMode === option ? 'bg-paper text-ink shadow-[var(--kiki-sheet-shadow)]' : 'text-ink-faint hover:text-ink-soft'
          }`}
        >
          {option === 'rendered' ? t('preview.rendered') : t('preview.source')}
        </button>
      ))}
    </span>
  ) : null;

  if (isSvg && viewMode === 'source' && state.svgText !== undefined) {
    const sourceActions = (
      <>
        {svgModeToggle}
        <HeaderFileActions
          path={path}
          name={name}
          sessionId={sessionId}
          workspaceRoot={workspaceRoot}
          resourceType="image"
          canDownload
          contentText={state.svgText}
          onReload={reload}
          widthTier={headerSlot.widthTier}
        />
      </>
    );
    return (
      <>
        {useUnifiedHead ? (
          <PreviewHeaderActionsPortal active={visible}>
            {sourceActions}
          </PreviewHeaderActionsPortal>
        ) : (
          <div data-preview-secondary-bar className="flex h-9 shrink-0 items-center gap-2 border-b border-hairline px-3">
            <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-faint" title={path}>
              {compact ? name : path}
            </span>
            {sourceActions}
          </div>
        )}
        {changedOnDisk ? <ChangedOnDiskStrip onReload={reload} /> : null}
        <div className="flex min-h-0 flex-1 flex-col bg-paper" data-svg-source-editor>
          <CodeEditor
            path={path}
            value={state.svgText}
            generation={state.generation}
            readOnly
            onChange={() => {}}
            ariaLabel={name}
          />
        </div>
      </>
    );
  }

  return (
    <>
      {compact ? (
        useUnifiedHead ? (
          <PreviewHeaderActionsPortal active={visible}>
            {svgModeToggle}
            <HeaderFileActions
              path={path}
              name={name}
              sessionId={sessionId}
              workspaceRoot={workspaceRoot}
              resourceType="image"
              canDownload
              onReload={reload}
              widthTier={headerSlot.widthTier}
            />
          </PreviewHeaderActionsPortal>
        ) : (
          <div data-preview-secondary-bar className="flex h-9 shrink-0 items-center gap-2 border-b border-hairline px-3">
            <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-faint" title={path}>
              {name}
            </span>
            {svgModeToggle}
            <HeaderFileActions
              path={path}
              name={name}
              sessionId={sessionId}
              workspaceRoot={workspaceRoot}
              resourceType="image"
              canDownload
              onReload={reload}
              widthTier={headerSlot.widthTier}
            />
          </div>
        )
      ) : null}
      {changedOnDisk ? <ChangedOnDiskStrip onReload={reload} /> : null}
      <ImageViewport
        src={state.url}
        alt={name}
        caption={useUnifiedHead ? undefined : <span title={path}>{name}</span>}
        meta={formatBytes(state.size)}
        showHeader={!compact}
        onContextMenu={imageMenu.openMenu}
        onError={() => { setState({ status: 'error', reason: 'corrupted' }); }}
        actions={
          <>
            {svgModeToggle}
            <button
              type="button"
              onClick={reload}
              title={t('preview.reloadFile')}
              aria-label={t('preview.reloadFile')}
              data-header-reload
              className={CAPTION_ACTION_CLASS}
            >
              <Icon name="refresh" size={12} />
            </button>
            <button
              type="button"
              onClick={() => {
                if (mediaPreview?.openGalleryImage !== undefined && sessionId === mediaPreview.sessionId) {
                  mediaPreview.openGalleryImage({ kind: 'image', path, name }, undefined, state.url);
                  return;
                }
                onOpenImage(state.url, name, path);
              }}
              title={t('media.viewImage')}
              aria-label={t('media.viewImage')}
              className={CAPTION_ACTION_CLASS}
            >
              <Icon name="eye" size={14} />
            </button>
          </>
        }
      />
      {imageMenu.menuElement}
    </>
  );
}
