/**
 * ImageViewport — the preview tab's full-resolution image surface. It always
 * renders the original bytes. "Fit" scales the image down to the panel width
 * (never up) and leaves resampling to the browser's high-quality path; "100%"
 * maps one image pixel to one device pixel. A click toggles between the two,
 * anchored on the clicked point, and at 100% a mouse drag pans the scroller
 * (touch keeps native scrolling).
 */

import { useEffect, useLayoutEffect, useRef, useState, type MouseEventHandler, type ReactNode } from 'react';

import { useI18n } from '../i18n';
import { usePhoneMode } from '../lib/layoutHooks';
import { Icon } from './icons';

export type ImageZoom = 'fit' | 'actual';

/** One image pixel per device pixel is 100%; the ceiling is a deliberate 5×. */
export const MAX_ZOOM = 500;
export const MIN_ZOOM = 10;
export const ZOOM_STEPS = [10, 25, 50, 75, 100, 150, 200, 300, 400, 500] as const;

/** `100` reads as "actual size" whatever the device ratio is. */
export function zoomPercentOf(scale: number, dpr: number): number {
  return Math.round(scale * dpr * 100);
}

/** Live devicePixelRatio: re-reads when the window moves to another display or zooms. */
export function useDevicePixelRatio(): number {
  const [dpr, setDpr] = useState(() => window.devicePixelRatio || 1);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia(`(resolution: ${dpr}dppx)`);
    const update = () => { setDpr(window.devicePixelRatio || 1); };
    media.addEventListener('change', update);
    return () => { media.removeEventListener('change', update); };
  }, [dpr]);
  return dpr;
}

const PAN_THRESHOLD = 4;

/**
 * Mouse drag-to-pan for a scroll container. A press only becomes a pan after
 * it travels a few pixels, so a plain click still reaches the element;
 * `consumePan()` reports (once) whether the click that follows ended a pan.
 */
export function useDragPan(enabled: boolean) {
  const drag = useRef<{ id: number; x: number; y: number; left: number; top: number; moved: boolean } | null>(null);
  const panned = useRef(false);
  const [dragging, setDragging] = useState(false);

  const end = (event: React.PointerEvent<HTMLElement>) => {
    const state = drag.current;
    if (state === null || state.id !== event.pointerId) return;
    panned.current = state.moved;
    drag.current = null;
    setDragging(false);
  };

  return {
    dragging,
    consumePan: () => {
      const value = panned.current;
      panned.current = false;
      return value;
    },
    handlers: {
      onPointerDown: (event: React.PointerEvent<HTMLElement>) => {
        panned.current = false;
        if (!enabled || event.button !== 0 || event.pointerType === 'touch') return;
        const element = event.currentTarget;
        drag.current = {
          id: event.pointerId,
          x: event.clientX,
          y: event.clientY,
          left: element.scrollLeft,
          top: element.scrollTop,
          moved: false,
        };
      },
      onPointerMove: (event: React.PointerEvent<HTMLElement>) => {
        const state = drag.current;
        if (state === null || state.id !== event.pointerId) return;
        const dx = event.clientX - state.x;
        const dy = event.clientY - state.y;
        if (!state.moved) {
          if (Math.hypot(dx, dy) < PAN_THRESHOLD) return;
          state.moved = true;
          event.currentTarget.setPointerCapture(event.pointerId);
          setDragging(true);
        }
        event.currentTarget.scrollLeft = state.left - dx;
        event.currentTarget.scrollTop = state.top - dy;
      },
      onPointerUp: end,
      onPointerCancel: end,
    },
  };
}

const SEGMENT_CLASS = 'rounded-[5px] px-2 py-0.5 transition-colors duration-[var(--kiki-motion-quick)] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink';

/** Where the zoom toggle should land: this image fraction under this viewport point. */
interface ZoomAnchor {
  readonly fx: number;
  readonly fy: number;
  readonly px: number;
  readonly py: number;
}

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

export function ImageViewport({
  src,
  identity,
  alt,
  caption,
  meta,
  actions,
  showHeader = true,
  onError,
  onContextMenu,
}: {
  readonly src: string;
  readonly identity?: string;
  readonly alt: string;
  /** Leading header text (the file path). */
  readonly caption: ReactNode;
  /** Trailing detail after the dimensions (e.g. the byte size). */
  readonly meta?: string;
  readonly actions?: ReactNode;
  /** False when a parent header already renders the resource bar (phone mode). */
  readonly showHeader?: boolean;
  readonly onError?: () => void;
  readonly onContextMenu?: MouseEventHandler<HTMLDivElement>;
}) {
  const { t, locale } = useI18n();
  const phoneMode = usePhoneMode();
  const dpr = useDevicePixelRatio();
  const effectiveIdentity = identity ?? src;
  const [zoom, setZoom] = useState<'fit' | number>('fit');
  const [backdrop, setBackdrop] = useState<'none' | 'checker' | 'light'>('none');
  const [natural, setNatural] = useState<{ readonly width: number; readonly height: number } | null>(null);
  const [viewportWidth, setViewportWidth] = useState(0);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const anchor = useRef<ZoomAnchor | null>(null);
  const pan = useDragPan(zoom !== 'fit');

  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (scroller === null) return;
    const measure = () => {
      const next = Math.max(0, scroller.clientWidth - 24);
      setViewportWidth((current) => (current === next ? current : next));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    return () => { observer.disconnect(); };
  }, []);

  useEffect(() => {
    setNatural(null);
    setZoom('fit');
    setBackdrop('none');
    anchor.current = null;
  }, [effectiveIdentity]);

  // After a zoom switch or resolution upgrade, scroll so the anchored image point stays put.
  useLayoutEffect(() => {
    const target = anchor.current;
    const scroller = scrollerRef.current;
    const image = imageRef.current;
    anchor.current = null;
    if (target === null || scroller === null || image === null) return;
    scroller.scrollLeft = image.offsetLeft + target.fx * image.offsetWidth - target.px;
    scroller.scrollTop = image.offsetTop + target.fy * image.offsetHeight - target.py;
  }, [zoom, natural]);

  const switchZoom = (next: 'fit' | number, point?: { readonly x: number; readonly y: number }) => {
    const scroller = scrollerRef.current;
    const image = imageRef.current;
    if (next === zoom) return;
    if (scroller !== null && image !== null) {
      const box = scroller.getBoundingClientRect();
      const rect = image.getBoundingClientRect();
      const x = point?.x ?? box.left + box.width / 2;
      const y = point?.y ?? box.top + box.height / 2;
      anchor.current = {
        fx: rect.width > 0 ? clamp01((x - rect.left) / rect.width) : 0.5,
        fy: rect.height > 0 ? clamp01((y - rect.top) / rect.height) : 0.5,
        px: x - box.left,
        py: y - box.top,
      };
    }
    setZoom(next);
  };

  const fitScale =
    natural === null || natural.width <= 0 || viewportWidth <= 0
      ? 1
      : Math.min(1, viewportWidth / natural.width);
  const fitPercent = Math.max(1, zoomPercentOf(fitScale, dpr));
  const percent = zoom === 'fit' ? fitPercent : zoom;
  const sliderMin = Math.min(MIN_ZOOM, Math.max(1, Math.floor(fitPercent)));
  const mode = zoom === 'fit' ? 'fit' : percent === 100 ? 'actual' : 'custom';
  const displayWidth = zoom === 'fit' || natural === null ? undefined : natural.width * (zoom / (100 * dpr));
  const zoomBy = (direction: 1 | -1) => {
    const next = direction === 1
      ? ZOOM_STEPS.find((step) => step > percent) ?? MAX_ZOOM
      : ZOOM_STEPS.toReversed().find((step) => step < percent) ?? sliderMin;
    switchZoom(next);
  };
  const wheelZoomStateRef = useRef({ percent, sliderMin, switchZoom, hasImage: natural !== null });
  wheelZoomStateRef.current = { percent, sliderMin, switchZoom, hasImage: natural !== null };
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (scroller === null) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      const current = wheelZoomStateRef.current;
      if (!current.hasImage || event.deltaY === 0) return;
      event.preventDefault();
      const factor = Math.exp(-Math.max(-240, Math.min(240, event.deltaY)) * 0.0025);
      const raw = Math.round(current.percent * factor);
      const stepped = raw === current.percent ? current.percent + (event.deltaY < 0 ? 1 : -1) : raw;
      const next = Math.min(MAX_ZOOM, Math.max(current.sliderMin, stepped));
      current.switchZoom(next, { x: event.clientX, y: event.clientY });
    };
    scroller.addEventListener('wheel', onWheel, { passive: false });
    return () => { scroller.removeEventListener('wheel', onWheel); };
  }, []);
  const dimensions = natural === null ? undefined : `${natural.width} × ${natural.height}`;
  const detail = [dimensions, meta].filter((part) => part !== undefined).join(' · ');

  return (
    <>
      {showHeader ? (
        <div className="@container flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-hairline px-3 py-1.5">
          <span className="min-w-[6rem] flex-1 truncate font-mono text-[11px] text-ink-faint">{caption}</span>
          {!phoneMode && detail !== '' ? (
            <span className="hidden @[32rem]:inline shrink-0 font-mono text-[11px] text-ink-faint" data-image-meta>{detail}</span>
          ) : null}
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            {phoneMode ? null : (
              <span role="group" aria-label={t('preview.zoomGroup')} className="flex shrink-0 items-center gap-0.5 rounded-md bg-ink/[0.05] p-0.5 text-[11px]">
                {(['fit', 'actual'] as const).map((option) => (
                  <button
                    key={option}
                    type="button"
                    aria-pressed={mode === option}
                    data-image-zoom={option}
                    onClick={() => { switchZoom(option === 'fit' ? 'fit' : 100); }}
                    className={`${SEGMENT_CLASS} ${
                      mode === option ? 'bg-paper text-ink shadow-[var(--kiki-sheet-shadow)]' : 'text-ink-faint hover:text-ink-soft'
                    }`}
                  >
                    {option === 'fit' ? t('preview.zoomFit') : t('preview.zoomActual')}
                  </button>
                ))}
                <button type="button" aria-label={t('media.zoomOut')} title={t('media.zoomOut')} disabled={percent <= sliderMin} onClick={() => { zoomBy(-1); }}
                  className="flex h-5 w-5 items-center justify-center rounded-[4px] text-ink-faint transition-colors hover:text-ink disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink">
                  <Icon name="dash" size={12} />
                </button>
                <input type="range" min={sliderMin} max={MAX_ZOOM} step={1} value={Math.min(MAX_ZOOM, Math.max(sliderMin, percent))} aria-label={t('preview.zoomGroup')} aria-valuetext={`${percent}%`} data-image-zoom-slider
                  onChange={(event) => { switchZoom(Number(event.currentTarget.value)); }}
                  className="hidden @[26rem]:block h-1 w-14 cursor-pointer accent-accent" />
                <button type="button" aria-label={t('media.zoomIn')} title={t('media.zoomIn')} disabled={percent >= MAX_ZOOM} onClick={() => { zoomBy(1); }}
                  className="flex h-5 w-5 items-center justify-center rounded-[4px] text-ink-faint transition-colors hover:text-ink disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink">
                  <Icon name="plus" size={12} />
                </button>
                {natural !== null ? <span data-image-zoom-percent className="w-9 shrink-0 text-right font-mono text-[11px] text-ink-faint">{percent}%</span> : null}
              </span>
            )}
            <button
              type="button"
              data-image-backdrop-toggle
              aria-pressed={backdrop !== 'none'}
              title={
                locale === 'zh'
                  ? backdrop === 'none'
                    ? '显示浅色透明底板'
                    : backdrop === 'checker'
                      ? '切换纯白底板'
                      : '隐藏底板'
                  : backdrop === 'none'
                    ? 'Show light checkerboard backdrop'
                    : backdrop === 'checker'
                      ? 'Switch to solid white backdrop'
                      : 'Hide backdrop'
              }
              aria-label={
                locale === 'zh'
                  ? backdrop === 'none'
                    ? '显示浅色透明底板'
                    : backdrop === 'checker'
                      ? '切换纯白底板'
                      : '隐藏底板'
                  : backdrop === 'none'
                    ? 'Show light checkerboard backdrop'
                    : backdrop === 'checker'
                      ? 'Switch to solid white backdrop'
                      : 'Hide backdrop'
              }
              onClick={() => {
                setBackdrop((current) => (current === 'none' ? 'checker' : current === 'checker' ? 'light' : 'none'));
              }}
              className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md border transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink ${
                backdrop !== 'none'
                  ? 'border-accent/60 bg-accent-soft text-accent-ink'
                  : 'border-transparent text-ink-faint hover:text-ink'
              }`}
            >
              <Icon name="layoutGrid" size={12} />
            </button>
            {actions}
          </div>
        </div>
      ) : null}
      <div
        ref={scrollerRef}
        tabIndex={0}
        data-image-viewport={mode}
        aria-label={alt}
        onContextMenu={onContextMenu}
        onClick={(event) => {
          if (pan.consumePan()) return;
          switchZoom(zoom === 'fit' ? 100 : 'fit', { x: event.clientX, y: event.clientY });
        }}
        {...pan.handlers}
        className={`relative min-h-0 flex-1 select-none overflow-auto p-3 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink ${
          zoom === 'fit' ? 'cursor-zoom-in' : pan.dragging ? 'cursor-grabbing' : 'cursor-grab'
        }`}
      >
        <img
          ref={imageRef}
          src={src}
          alt={alt}
          referrerPolicy="no-referrer"
          draggable={false}
          decoding="async"
          onLoad={(event) => {
            const image = event.currentTarget;
            const scrollerEl = scrollerRef.current;
            if (scrollerEl !== null) {
              const measured = Math.max(0, scrollerEl.clientWidth - 24);
              setViewportWidth((current) => (current === measured ? current : measured));
            }
            const nextWidth = image.naturalWidth;
            const nextHeight = image.naturalHeight;
            if (
              natural !== null &&
              natural.width > 0 &&
              natural.height > 0 &&
              nextWidth > 0 &&
              nextHeight > 0 &&
              (nextWidth !== natural.width || nextHeight !== natural.height) &&
              zoom !== 'fit'
            ) {
              const scroller = scrollerRef.current;
              if (scroller !== null) {
                const box = scroller.getBoundingClientRect();
                const rect = image.getBoundingClientRect();
                const cx = box.left + box.width / 2;
                const cy = box.top + box.height / 2;
                anchor.current = {
                  fx: rect.width > 0 ? clamp01((cx - rect.left) / rect.width) : 0.5,
                  fy: rect.height > 0 ? clamp01((cy - rect.top) / rect.height) : 0.5,
                  px: box.width / 2,
                  py: box.height / 2,
                };
              }
              setZoom(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(zoom * (natural.width / nextWidth)))));
            }
            setNatural({ width: nextWidth, height: nextHeight });
          }}
          onError={onError}
          data-image-backdrop={backdrop}
          style={displayWidth === undefined ? undefined : { width: displayWidth, maxWidth: 'none' }}
          className={`mx-auto block h-auto rounded-lg border border-hairline ${zoom === 'fit' ? 'max-w-full' : ''} ${
            backdrop === 'checker' ? 'kiki-image-checkerboard' : backdrop === 'light' ? 'bg-white' : ''
          }`}
        />
      </div>
    </>
  );
}
