/**
 * Audio and video HTML5 preview tabs.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import { basenameOf, formatBytes } from '@kiki/session-core/composer/media';
import type { KikiClient } from '#/lib/client';
import { usePhoneMode } from '#/lib/layoutHooks';
import { useOptionalConnection } from '#/state/connection';
import { classifyHostFileReadError } from '#/state/hostFileEditor';
import type { PreviewReadFailureReason, PreviewReadState } from '#/state/previewResource';
import { BinaryTabView } from './BinaryTabView';
import { PreviewHeaderActionsPortal, usePreviewHeaderSlot } from './PreviewHeaderSlot';
import { HeaderFileActions } from './ResourceHeader';
import {
  ChangedOnDiskStrip,
  DelayedReadingNotice,
  isLocalKikiComputer,
  PreviewReadFailureView,
  readPreviewFileBytes,
  type SessionWorkspaceReadScope,
} from './shared';

interface PlayableMedia {
  readonly url: string;
  readonly size: number;
  readonly via: 'capability' | 'blob';
  readonly release: () => void;
}

interface MediaTabViewProps {
  readonly path: string;
  readonly scopeId?: string;
  readonly sessionId?: string;
  readonly workspaceRoot?: string;
  readonly visible?: boolean;
  readonly fileWriteEpoch?: number;
  readonly externalReloadNonce?: number;
  readonly onCloseTab?: () => void;
  readonly onReadStateChange?: (state: PreviewReadState) => void;
}

type MediaLoadState =
  | { readonly status: 'loading' }
  | { readonly status: 'error'; readonly reason: PreviewReadFailureReason }
  | {
    readonly status: 'ready';
    readonly client: KikiClient;
    readonly path: string;
    readonly scopeId: string | undefined;
    readonly url: string;
    readonly size: number;
    readonly via: 'capability' | 'blob';
  };

function loadPlayableBlob(
  client: KikiClient,
  path: string,
  scope: SessionWorkspaceReadScope,
  signal: AbortSignal,
): Promise<PlayableMedia> {
  return readPreviewFileBytes(client, path, scope, { signal }).then(({ bytes, mime }) => {
    if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('cancelled');
    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime }));
    return { url, size: bytes.byteLength, via: 'blob', release: () => { URL.revokeObjectURL(url); } };
  });
}

/** Capability URL when this connection can mint one; otherwise the file bytes. */
function loadPlayableMedia(
  client: KikiClient,
  path: string,
  scope: SessionWorkspaceReadScope,
  signal: AbortSignal,
  forceBlob: boolean,
): Promise<PlayableMedia> {
  if (!forceBlob && scope.localKikiComputer !== false && typeof client.openHostMediaPreview === 'function') {
    return client.openHostMediaPreview({ path }, { signal }).then((opened) => {
      if (signal.aborted) {
        void client.closeHostMediaPreview(opened.preview_id);
        throw signal.reason instanceof Error ? signal.reason : new Error('cancelled');
      }
      return {
        url: opened.url,
        size: opened.size,
        via: 'capability' as const,
        release: () => { void client.closeHostMediaPreview(opened.preview_id); },
      };
    }, (error: unknown) => {
      if (signal.aborted) throw error;
      return loadPlayableBlob(client, path, scope, signal);
    });
  }
  return loadPlayableBlob(client, path, scope, signal);
}

function HostMediaTabView({
  kind,
  path,
  scopeId,
  sessionId,
  workspaceRoot,
  visible = true,
  fileWriteEpoch = 0,
  externalReloadNonce,
  onCloseTab,
  onReadStateChange,
}: MediaTabViewProps & { readonly kind: 'audio' | 'video' }) {
  const phoneMode = usePhoneMode();
  const headerSlot = usePreviewHeaderSlot();
  const useUnifiedHead = visible && headerSlot.unifiedHead && headerSlot.actionsSlot !== null;
  const compact = phoneMode || headerSlot.widthTier === 'compact';
  const connection = useOptionalConnection();
  const client = connection?.client;
  const localKikiComputer = isLocalKikiComputer(connection);
  const remoteBrokered = connection?.connectionSource === 'remote';
  const name = basenameOf(path);
  const mediaKey = `${scopeId ?? ''}\0${path}`;
  const [attempt, setAttempt] = useState(0);
  const [unplayable, setUnplayable] = useState(false);
  const [changedOnDisk, setChangedOnDisk] = useState(false);
  const [blobFallbackKey, setBlobFallbackKey] = useState<string | undefined>(undefined);
  const [state, setState] = useState<MediaLoadState>({ status: 'loading' });
  const audioRef = useRef<HTMLAudioElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);

  const reload = useCallback(() => {
    setUnplayable(false);
    setChangedOnDisk(false);
    setBlobFallbackKey(undefined);
    setAttempt((value) => value + 1);
  }, []);

  useEffect(() => {
    if (externalReloadNonce !== undefined && externalReloadNonce > 0) reload();
  }, [externalReloadNonce, reload]);

  const prevWriteEpochRef = useRef(fileWriteEpoch);
  useEffect(() => {
    prevWriteEpochRef.current = fileWriteEpoch;
    setChangedOnDisk(false);
  }, [mediaKey]);

  useEffect(() => {
    if (fileWriteEpoch !== prevWriteEpochRef.current) {
      prevWriteEpochRef.current = fileWriteEpoch;
      setChangedOnDisk(true);
    }
  }, [fileWriteEpoch]);

  // A tab that is not on screen must not keep playing. The one exception is a
  // video the user put in native fullscreen: it is still what they are
  // watching, so it plays on and is paused when it leaves fullscreen hidden.
  useEffect(() => {
    if (visible) return undefined;
    const pauseOffscreen = () => {
      const media = kind === 'audio' ? audioRef.current : videoRef.current;
      if (media === null || media.paused || document.fullscreenElement === media) return;
      media.pause();
    };
    pauseOffscreen();
    document.addEventListener('fullscreenchange', pauseOffscreen);
    return () => { document.removeEventListener('fullscreenchange', pauseOffscreen); };
  }, [kind, visible]);

  useEffect(() => {
    if (unplayable) {
      onReadStateChange?.({
        status: 'ready',
        readableFromDevice: true,
        originalReadable: true,
        failureReason: 'corrupted',
      });
      return;
    }
    const status = state.status === 'error' ? 'failed' : state.status;
    const reason = state.status === 'error' ? state.reason : undefined;
    onReadStateChange?.({
      status,
      readableFromDevice: status !== 'failed' && reason !== 'remote-unreadable',
      originalReadable: status !== 'failed' && reason !== 'remote-unreadable',
      failureReason: reason,
    });
  }, [unplayable, state, onReadStateChange]);

  useEffect(() => {
    setUnplayable(false);
    setChangedOnDisk(false);
    if (client === undefined) {
      setState({ status: 'error', reason: 'error' });
      return;
    }
    const abort = new AbortController();
    let release: (() => void) | undefined;
    let cancelled = false;
    setState({ status: 'loading' });
    loadPlayableMedia(
      client,
      path,
      { sessionId, workspaceRoot, localKikiComputer, remoteBrokered },
      abort.signal,
      blobFallbackKey === mediaKey,
    ).then((ready) => {
      if (cancelled) {
        ready.release();
        return;
      }
      release = ready.release;
      setState({ status: 'ready', client, path, scopeId, url: ready.url, size: ready.size, via: ready.via });
    }, (error: unknown) => {
      if (!cancelled && !abort.signal.aborted) {
        setState({ status: 'error', reason: classifyHostFileReadError(error) });
      }
    });
    return () => {
      cancelled = true;
      abort.abort();
      release?.();
    };
  }, [attempt, blobFallbackKey, client, localKikiComputer, mediaKey, path, remoteBrokered, scopeId, sessionId, workspaceRoot]);

  const readyState = state.status === 'ready' && state.client === client && state.path === path && state.scopeId === scopeId
    ? state
    : undefined;
  if (unplayable) {
    return (
      <BinaryTabView
        path={path}
        sessionId={sessionId}
        workspaceRoot={workspaceRoot}
        visible={visible}
        reason="corrupted"
      />
    );
  }

  const readFailed = readyState === undefined && state.status === 'error';
  const failureReason = state.status === 'error' ? state.reason : undefined;

  const toolbarControls = (
    <>
      {!compact && readyState !== undefined ? (
        <span
          className="shrink-0 font-mono text-[11px] text-ink-faint"
          {...(kind === 'audio' ? { 'data-audio-meta': '' } : { 'data-video-meta': '' })}
        >
          {formatBytes(readyState.size)}
        </span>
      ) : null}
      <HeaderFileActions
        path={path}
        name={name}
        sessionId={sessionId}
        workspaceRoot={workspaceRoot}
        resourceType={kind}
        canDownload={!readFailed}
        readFailed={readFailed}
        failureReason={failureReason}
        onReload={reload}
        widthTier={headerSlot.widthTier}
      />
    </>
  );

  return (
    <>
      {useUnifiedHead ? (
        <PreviewHeaderActionsPortal active={visible}>
          {toolbarControls}
        </PreviewHeaderActionsPortal>
      ) : (
        <div data-preview-secondary-bar className="flex h-9 shrink-0 items-center gap-2 border-b border-hairline px-3">
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-faint" title={path}>
            {compact ? name : path}
          </span>
          {toolbarControls}
        </div>
      )}
      {changedOnDisk && readyState !== undefined ? <ChangedOnDiskStrip onReload={reload} /> : null}
      <div className="flex min-h-0 flex-1 flex-col overflow-auto">
        {readyState === undefined && state.status === 'loading' ? (
          <DelayedReadingNotice active />
        ) : readFailed && failureReason !== undefined ? (
          <PreviewReadFailureView
            reason={failureReason}
            path={path}
            onReload={reload}
            onCloseTab={onCloseTab}
          />
        ) : readyState !== undefined ? (
          <div className="flex min-h-0 flex-1 items-center justify-center p-3">
            {kind === 'audio' ? (
              <audio
                ref={audioRef}
                src={readyState.url}
                controls
                preload="metadata"
                aria-label={name}
                data-preview-audio
                onError={() => {
                  if (readyState.via === 'capability') setBlobFallbackKey(mediaKey);
                  else setUnplayable(true);
                }}
                className="w-full max-w-2xl"
              />
            ) : (
              <video
                ref={videoRef}
                src={readyState.url}
                controls
                playsInline
                aria-label={name}
                data-preview-video
                onError={() => {
                  if (readyState.via === 'capability') setBlobFallbackKey(mediaKey);
                  else setUnplayable(true);
                }}
                className="max-h-full max-w-full"
              />
            )}
          </div>
        ) : null}
      </div>
    </>
  );
}

/**
 * Audio tab: play the host file through a short-lived media URL when the
 * connection can mint one, otherwise from the original bytes. A failed read
 * stays actionable so the same tab can retry; a browser decode failure uses
 * the damaged-file state with download.
 */
export function AudioTabView(props: MediaTabViewProps) {
  return <HostMediaTabView kind="audio" {...props} />;
}

/**
 * Video tab: the file's own bytes in a plain HTML5 player — native controls,
 * no frame around the picture, intrinsic size capped by the panel rather than
 * stretched to fill it. A truncated or unplayable video lands in the
 * damaged-file state ("corrupted") with a neutral ink download button, not
 * "unsupported".
 */
export function VideoTabView(props: MediaTabViewProps) {
  return <HostMediaTabView kind="video" {...props} />;
}
