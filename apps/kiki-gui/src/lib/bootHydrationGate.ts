import { useSyncExternalStore } from 'react';

const listeners = new Set<() => void>();

const DESKTOP_POST_PAINT_MS = 50;
const DESKTOP_FALLBACK_MS = 800;
const MOBILE_POST_PAINT_MS = 250;
const MOBILE_FALLBACK_MS = 3_000;

export function isSessionBootPath(pathname: string): boolean {
  return /^\/(?:(?:p|h)\/[^/]+\/)?s\/[^/]+/.test(pathname);
}

function shouldDeferInitially(): boolean {
  if (typeof window === 'undefined') return false;
  if (/jsdom/i.test(window.navigator?.userAgent ?? '')) return false;
  return isSessionBootPath(window.location.pathname);
}

let deferred = shouldDeferInitially();
const mobileBoot = deferred && window.innerWidth <= 767;
let releaseScheduled = false;
let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
let postPaintTimer: ReturnType<typeof setTimeout> | undefined;
let postPaintIdleHandle: number | undefined;

function release(): void {
  if (!deferred) return;
  deferred = false;
  if (fallbackTimer !== undefined) {
    clearTimeout(fallbackTimer);
    fallbackTimer = undefined;
  }
  if (postPaintTimer !== undefined) {
    clearTimeout(postPaintTimer);
    postPaintTimer = undefined;
  }
  if (postPaintIdleHandle !== undefined && typeof window !== 'undefined' && typeof window.cancelIdleCallback === 'function') {
    window.cancelIdleCallback(postPaintIdleHandle);
    postPaintIdleHandle = undefined;
  }
  if (typeof window !== 'undefined') {
    window.removeEventListener('pointerdown', release, true);
    window.removeEventListener('keydown', release, true);
    window.removeEventListener('focusin', release, true);
  }
  for (const listener of listeners) listener();
}

if (deferred && typeof window !== 'undefined') {
  fallbackTimer = setTimeout(release, mobileBoot ? MOBILE_FALLBACK_MS : DESKTOP_FALLBACK_MS);
  window.addEventListener('pointerdown', release, { capture: true, once: true, passive: true });
  window.addEventListener('keydown', release, { capture: true, once: true, passive: true });
  window.addEventListener('focusin', release, { capture: true, once: true, passive: true });
}

/**
 * Signal that the first transcript row has mounted so deferred secondary
 * boot queries can hydrate right after the initial transcript frame settles.
 */
export function markTranscriptMounted(): void {
  if (!deferred || releaseScheduled) return;
  releaseScheduled = true;
  if (mobileBoot) {
    postPaintTimer = setTimeout(release, MOBILE_POST_PAINT_MS);
    return;
  }
  if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
    postPaintIdleHandle = window.requestIdleCallback(() => {
      postPaintIdleHandle = undefined;
      release();
    }, { timeout: DESKTOP_POST_PAINT_MS });
  }
  postPaintTimer = setTimeout(release, DESKTOP_POST_PAINT_MS);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): boolean {
  return deferred;
}

function getServerSnapshot(): boolean {
  return false;
}

/**
 * True only during the initial cold-open window of a mobile `/s/:id` view
 * before the first transcript frame paints. Secondary background queries
 * (agent profile catalog, executors, plugin slots, external clients, away
 * completion polls) wait for this gate so the session's own transcript gets
 * uncontested network and main-thread priority.
 */
export function useDeferSecondaryBootQueries(): boolean {
  return useDeferCatalogQueries() && mobileBoot;
}

export function useDeferCatalogQueries(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
