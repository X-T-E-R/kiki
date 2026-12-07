import { useMemo, useRef, useState, type ComponentProps, type CSSProperties } from 'react';

import { resolveFileReference, unwrapFileLinkTarget, type MediaRef } from '@kiki/session-core/composer/media';
import { parseDaemonFileRefFileId } from '@kiki/transcript';

import { useI18n } from '../../i18n';
import { useOptionalConnection } from '../../state/connection';
import { mediaOutcomeKey, useMediaReady } from '../imageActions';
import { safeImagePreviewName } from '../imagePreviewName';
import { MediaLoadFailure, MediaPart, useGalleryImage, useMessageImageMenu, useSessionMedia, type MediaFailureKind } from '../mediaParts';
import { useMediaPreview } from '../mediaPreviewContext';
import { RemoteImageGate } from '../RemoteImageGate';
import { resolveMarkdownImageOffset, useMarkdownOffset } from './markdownOffsetContext';
import { useRecordRenderedImage } from './renderedImages';

type ImageProps = ComponentProps<'img'> & {
  documentDirectory?: string;
  node?: unknown;
  'data-md-offset'?: string;
};

export function MarkdownFileImage(props: ImageProps) {
  const source = props.src;
  useRecordRenderedImage(source);
  return <RemoteImageGate source={source} alt={props.alt}><LoadedMarkdownFileImage {...props} /></RemoteImageGate>;
}

function LoadedMarkdownFileImage({ src, srcSet: _srcSet, alt, title, node: _node, documentDirectory, 'data-md-offset': mdOffset, ...props }: ImageProps) {
  const client = useOptionalConnection()?.client;
  const preview = useMediaPreview();
  const offsetScope = useMarkdownOffset();
  const { t } = useI18n();
  const target = typeof src === 'string' ? unwrapFileLinkTarget(src) ?? src : undefined;
  const directory = documentDirectory ?? preview?.cwd;
  const path = useMemo(() => target === undefined
    ? undefined
    : resolveFileReference(target.split(/[?#]/, 1)[0]!, directory)?.path, [target, directory]);
  const [attempt, setAttempt] = useState(0);
  const [failedMedia, setFailedMedia] = useState<{ client: unknown; path: string | undefined } | null>(null);
  const [wideBreakout, setWideBreakout] = useState<number | null>(null);

  const fileId = target === undefined ? undefined : parseDaemonFileRefFileId(target);
  const localPath = fileId === undefined ? path : undefined;
  const mediaItem = useMemo<MediaRef>(() => ({ kind: 'image', path: localPath }), [localPath]);
  const load = useSessionMedia(mediaItem, preview?.sessionId, localPath !== undefined && client !== undefined, true, attempt);
  const failure = failedMedia !== null && failedMedia.client === client && failedMedia.path === path;
  const failedRef = useRef(false);
  failedRef.current = failure || load.status === 'failed';
  useMediaReady(mediaOutcomeKey({ sessionId: preview?.sessionId, fileId, path: localPath, url: localPath === undefined && typeof src === 'string' ? src : undefined }), () => {
    if (fileId !== undefined || !failedRef.current) return;
    setFailedMedia(null);
    setAttempt((value) => value + 1);
  });
  const name = safeImagePreviewName({ metadataName: load.status === 'ready' ? load.name : undefined, path });
  const galleryItem = useMemo<MediaRef>(() => ({ kind: 'image', fileId, path: localPath, url: localPath === undefined && typeof src === 'string' ? src : undefined, name }), [fileId, localPath, src, name]);
  const daemonItem = useMemo<MediaRef | undefined>(() => (fileId === undefined ? undefined : { kind: 'image', fileId }), [fileId]);
  const parsedMdOffset = mdOffset === undefined ? Number.NaN : Number(mdOffset);
  const localOffset = Number.isFinite(parsedMdOffset)
    ? parsedMdOffset
    : ((_node as { position?: { start?: { offset?: number } } } | undefined)?.position?.start?.offset ?? 0);
  const offset = resolveMarkdownImageOffset(localOffset, offsetScope);
  const openImage = useGalleryImage(fileId === undefined ? galleryItem : undefined, 0, undefined, offset);
  const label = name ?? t('media.image');
  const description = safeImagePreviewName({ name: alt }) ?? label;
  const url = path === undefined ? src : load.status === 'ready' ? load.url : undefined;
  const imageMenu = useMessageImageMenu(galleryItem, typeof url === 'string' ? url : undefined, description);
  const explicitCaption = typeof title === 'string' && title.trim() !== '' ? title.trim() : undefined;

  if (daemonItem !== undefined) return <MediaPart item={daemonItem} markdownOffset={offset} />;

  if (path !== undefined && (load.status === 'failed' || failure)) {
    const failureKind: MediaFailureKind = failure ? 'decode' : (load.status === 'failed' ? (load.failureKind ?? 'transient') : 'transient');
    return (
      <>
        <MediaLoadFailure
          name={label}
          decode={failure}
          failureKind={failureKind}
          title={localPath ?? target ?? label}
          onRetry={() => {
            setFailedMedia(null);
            setAttempt((value) => value + 1);
          }}
          onOpen={preview !== null && localPath !== undefined ? () => { preview.openFile(localPath); } : undefined}
          onContextMenu={imageMenu.openMenu}
        />
        {imageMenu.menuElement}
      </>
    );
  }

  const handleLoad = (event: React.SyntheticEvent<HTMLImageElement>) => {
    props.onLoad?.(event);
    const img = event.currentTarget;
    if (img.closest('p[data-image-gallery="true"]') !== null) return;
    const lane = img.closest<HTMLElement>('.kiki-md');
    const laneWidth = lane?.clientWidth ?? 0;
    if (
      laneWidth > 0 &&
      img.naturalWidth > laneWidth * 1.15 &&
      img.naturalHeight > 0 &&
      img.naturalWidth / img.naturalHeight >= 1.4
    ) {
      const targetWidth = Math.min(896, img.naturalWidth);
      setWideBreakout((prev) => (prev === targetWidth ? prev : targetWidth));
    }
  };

  const content = (
    <img
      {...props}
      data-markdown-image=""
      src={url}
      alt={description}
      referrerPolicy="no-referrer"
      decoding="async"
      onLoad={handleLoad}
      onContextMenu={imageMenu.openMenu}
      onError={() => { setFailedMedia({ client, path }); }}
      className="kiki-md-img max-w-full h-auto"
    />
  );

  const interactive = preview === null
    ? content
    : (
        <button
          type="button"
          title={label}
          aria-label={label}
          className="kiki-md-img-trigger inline-block max-w-full bg-transparent p-0 align-middle focus-visible:outline-2 focus-visible:outline-selected-ink"
          onClick={() => {
            if (typeof url === 'string') openImage(url);
          }}
        >
          {content}
        </button>
      );

  // Explicit Markdown `title` renders a quiet `<figcaption>` (`alt` is never auto-promoted).
  if (explicitCaption !== undefined) {
    return (
      <>
        <span
          className="kiki-md-figure kiki-md-breakout kiki-md-img-breakout"
          data-breakout={wideBreakout !== null ? 'true' : undefined}
          style={wideBreakout !== null ? ({ '--kiki-block-intrinsic-w': `${wideBreakout}px` } as CSSProperties) : undefined}
        >
          {interactive}
          <span className="kiki-md-figcaption" data-source-ignore="true">
            {explicitCaption}
          </span>
        </span>
        {imageMenu.menuElement}
      </>
    );
  }

  if (wideBreakout !== null) {
    return (
      <>
        <span
          className="kiki-md-figure kiki-md-breakout kiki-md-img-breakout"
          data-breakout="true"
          style={{ '--kiki-block-intrinsic-w': `${wideBreakout}px` } as CSSProperties}
        >
          {interactive}
        </span>
        {imageMenu.menuElement}
      </>
    );
  }

  return <>{interactive}{imageMenu.menuElement}</>;
}
