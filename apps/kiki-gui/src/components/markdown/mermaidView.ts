/**
 * Pure geometry and SVG sizing helpers for crisp width-driven Mermaid zoom/pan
 * (adapted from Codeg's Apache-2.0 `src/components/ai-elements/mermaid-view.ts`).
 *
 * Zoom is driven by setting the SVG container's real layout width (`natural.width * zoom`)
 * rather than `transform: scale()` + `will-change`, so vectors re-rasterize crisply
 * at every magnification.
 */

export const MIN_ZOOM = 0.2;
export const MAX_ZOOM = 8;
export const ZOOM_FACTOR = 1.25;

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface Size {
  readonly width: number;
  readonly height: number;
}

export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

export function stepZoom(zoom: number, direction: 1 | -1): number {
  return clampZoom(direction > 0 ? zoom * ZOOM_FACTOR : zoom / ZOOM_FACTOR);
}

export function fitZoom(naturalWidth: number, viewportWidth: number): number {
  if (naturalWidth <= 0 || viewportWidth <= 0) return 1;
  return clampZoom(Math.min(1, viewportWidth / naturalWidth));
}

export function containZoom(natural: Size, viewport: Size): number {
  if (
    natural.width <= 0 ||
    natural.height <= 0 ||
    viewport.width <= 0 ||
    viewport.height <= 0
  ) {
    return 1;
  }
  return clampZoom(
    Math.min(1, viewport.width / natural.width, viewport.height / natural.height),
  );
}

export function zoomAroundPoint(opts: {
  readonly zoom: number;
  readonly nextZoom: number;
  readonly offset: Point;
  readonly point: Point;
}): Point {
  const { zoom, nextZoom, offset, point } = opts;
  if (zoom <= 0) return offset;
  const ratio = nextZoom / zoom;
  return {
    x: point.x - (point.x - offset.x) * ratio,
    y: point.y - (point.y - offset.y) * ratio,
  };
}

export function clampAxis(
  offset: number,
  contentSize: number,
  viewportSize: number,
): number {
  if (contentSize <= viewportSize) return (viewportSize - contentSize) / 2;
  return Math.min(0, Math.max(viewportSize - contentSize, offset));
}

export function clampOffset(offset: Point, content: Size, viewport: Size): Point {
  return {
    x: clampAxis(offset.x, content.width, viewport.width),
    y: clampAxis(offset.y, content.height, viewport.height),
  };
}

const SVG_TAG = /<svg\b[^>]*>/i;
const VIEW_BOX_ATTR = /\bviewBox\s*=\s*["']([^"']*)["']/i;
const WIDTH_ATTR = /\bwidth\s*=\s*["']([^"']*)["']/i;
const HEIGHT_ATTR = /\bheight\s*=\s*["']([^"']*)["']/i;

function finitePositive(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function pixelAttr(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const match = /^\s*(-?[\d.]+)(px)?\s*$/i.exec(raw);
  if (match === null) return null;
  const value = Number.parseFloat(match[1]!);
  return finitePositive(value) ? value : null;
}

export function parseSvgSize(svg: string): Size | null {
  const tag = SVG_TAG.exec(svg)?.[0];
  if (tag === undefined) return null;
  const viewBox = VIEW_BOX_ATTR.exec(tag)?.[1];
  if (viewBox !== undefined) {
    const parts = viewBox
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (parts.length === 4) {
      const width = parts[2]!;
      const height = parts[3]!;
      if (finitePositive(width) && finitePositive(height)) {
        return { width, height };
      }
    }
  }
  const width = pixelAttr(WIDTH_ATTR.exec(tag)?.[1]);
  const height = pixelAttr(HEIGHT_ATTR.exec(tag)?.[1]);
  return width !== null && height !== null ? { width, height } : null;
}

export function stripSvgMaxWidth(svg: string): string {
  return svg.replace(SVG_TAG, (tag) =>
    tag.replace(
      /\bstyle\s*=\s*(["'])([\s\S]*?)\1/i,
      (_match, quote: string, css: string) => {
        const next = css
          .replaceAll(/(?:^|;)\s*max-width\s*:[^;]*/gi, ';')
          .replaceAll(/^;+|;+$/g, '');
        return `style=${quote}${next}${quote}`;
      },
    ),
  );
}
