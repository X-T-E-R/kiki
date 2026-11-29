import { readFile } from 'node:fs/promises';
import { atomicWriteJson } from '@kiki/kaos/atomic-fs';
import { join } from 'pathe';
import { z } from 'zod';

export interface DisplayWorkArea {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface PersistedWindowState {
  readonly x?: number;
  readonly y?: number;
  readonly width: number;
  readonly height: number;
  readonly isMaximized: boolean;
  readonly isFullScreen: boolean;
}

export interface WindowBoundsSnapshot {
  readonly bounds: DisplayWorkArea;
  readonly normalBounds: DisplayWorkArea;
  readonly isMaximized: boolean;
  readonly isFullScreen: boolean;
  readonly isHtmlFullScreen: boolean;
}

export function selectPersistedWindowState(
  snapshot: WindowBoundsSnapshot,
  preHtmlFullScreenState: PersistedWindowState | null,
): PersistedWindowState | null {
  if (snapshot.isHtmlFullScreen) {
    return preHtmlFullScreenState;
  }
  const normalBounds = snapshot.isMaximized || snapshot.isFullScreen ? snapshot.normalBounds : snapshot.bounds;
  return {
    x: normalBounds.x,
    y: normalBounds.y,
    width: normalBounds.width,
    height: normalBounds.height,
    isMaximized: snapshot.isMaximized,
    isFullScreen: snapshot.isFullScreen,
  };
}

const MIN_WINDOW_WIDTH = 960;
const MIN_WINDOW_HEIGHT = 640;
const MIN_VISIBLE_OVERLAP_X = 120;
const MIN_VISIBLE_OVERLAP_Y = 80;

const windowStateSchema = z.object({
  x: z.number().int().finite().optional(),
  y: z.number().int().finite().optional(),
  width: z.number().int().finite().min(MIN_WINDOW_WIDTH),
  height: z.number().int().finite().min(MIN_WINDOW_HEIGHT),
  isMaximized: z.boolean().optional(),
  isFullScreen: z.boolean().optional(),
});

export function windowStateFilePath(userDataDir: string): string {
  return join(userDataDir, 'window-state.json');
}

function intersectionMetrics(
  bounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  area: DisplayWorkArea,
): { readonly width: number; readonly height: number; readonly area: number } {
  const overlapLeft = Math.max(bounds.x, area.x);
  const overlapTop = Math.max(bounds.y, area.y);
  const overlapRight = Math.min(bounds.x + bounds.width, area.x + area.width);
  const overlapBottom = Math.min(bounds.y + bounds.height, area.y + area.height);
  const width = Math.max(0, overlapRight - overlapLeft);
  const height = Math.max(0, overlapBottom - overlapTop);
  return { width, height, area: width * height };
}

function hasVisibleIntersection(
  bounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  area: DisplayWorkArea,
): boolean {
  const overlap = intersectionMetrics(bounds, area);
  return (
    overlap.width >= Math.min(MIN_VISIBLE_OVERLAP_X, bounds.width) &&
    overlap.height >= Math.min(MIN_VISIBLE_OVERLAP_Y, bounds.height)
  );
}

function clampSizeToWorkArea(
  rawWidth: number,
  rawHeight: number,
  area: DisplayWorkArea | undefined,
): { readonly width: number; readonly height: number } {
  const maxWidth = area !== undefined ? Math.max(MIN_WINDOW_WIDTH, area.width) : rawWidth;
  const maxHeight = area !== undefined ? Math.max(MIN_WINDOW_HEIGHT, area.height) : rawHeight;
  return {
    width: Math.min(Math.max(MIN_WINDOW_WIDTH, Math.trunc(rawWidth)), maxWidth),
    height: Math.min(Math.max(MIN_WINDOW_HEIGHT, Math.trunc(rawHeight)), maxHeight),
  };
}

export function rescueWindowBounds(
  saved: PersistedWindowState | null,
  workAreas: readonly DisplayWorkArea[],
  defaults: { readonly width: number; readonly height: number },
  primaryWorkArea?: DisplayWorkArea,
): PersistedWindowState {
  const primary = primaryWorkArea ?? workAreas[0];
  const rawWidth = Math.max(MIN_WINDOW_WIDTH, Math.trunc(saved?.width ?? defaults.width));
  const rawHeight = Math.max(MIN_WINDOW_HEIGHT, Math.trunc(saved?.height ?? defaults.height));
  const isMaximized = saved?.isMaximized === true;
  const isFullScreen = saved?.isFullScreen === true;

  if (saved?.x !== undefined && saved.y !== undefined && workAreas.length > 0) {
    const rawCandidate = { x: Math.trunc(saved.x), y: Math.trunc(saved.y), width: rawWidth, height: rawHeight };
    let bestArea: DisplayWorkArea | undefined;
    let bestOverlapArea = -1;
    for (const area of workAreas) {
      if (!hasVisibleIntersection(rawCandidate, area)) continue;
      const overlap = intersectionMetrics(rawCandidate, area);
      if (overlap.area > bestOverlapArea) {
        bestOverlapArea = overlap.area;
        bestArea = area;
      }
    }
    if (bestArea !== undefined) {
      const { width, height } = clampSizeToWorkArea(rawWidth, rawHeight, bestArea);
      let x = rawCandidate.x;
      let y = rawCandidate.y;
      if (!hasVisibleIntersection({ x, y, width, height }, bestArea)) {
        x = Math.min(Math.max(x, bestArea.x), bestArea.x + Math.max(0, bestArea.width - width));
        y = Math.min(Math.max(y, bestArea.y), bestArea.y + Math.max(0, bestArea.height - height));
      }
      return {
        x,
        y,
        width,
        height,
        isMaximized,
        isFullScreen,
      };
    }
  }

  const { width, height } = clampSizeToWorkArea(rawWidth, rawHeight, primary);
  if (primary !== undefined) {
    return {
      x: Math.round(primary.x + Math.max(0, (primary.width - width) / 2)),
      y: Math.round(primary.y + Math.max(0, (primary.height - height) / 2)),
      width,
      height,
      isMaximized,
      isFullScreen,
    };
  }

  return {
    width,
    height,
    isMaximized,
    isFullScreen,
  };
}

export async function readWindowState(userDataDir: string): Promise<PersistedWindowState | null> {
  try {
    const raw = await readFile(windowStateFilePath(userDataDir), 'utf8');
    const parsed = windowStateSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    return {
      ...(parsed.data.x !== undefined ? { x: parsed.data.x } : {}),
      ...(parsed.data.y !== undefined ? { y: parsed.data.y } : {}),
      width: parsed.data.width,
      height: parsed.data.height,
      isMaximized: parsed.data.isMaximized === true,
      isFullScreen: parsed.data.isFullScreen === true,
    };
  } catch {
    return null;
  }
}

export async function writeWindowState(
  userDataDir: string,
  state: PersistedWindowState,
): Promise<void> {
  await atomicWriteJson(windowStateFilePath(userDataDir), state, {
    indent: 2,
    preserveDestinationOnError: true,
  });
}
