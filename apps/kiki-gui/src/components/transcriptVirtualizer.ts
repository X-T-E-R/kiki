/**
 * Measurement and scroll-anchoring helpers for the virtualized transcript.
 *
 * Single-owner architecture:
 * - `timeline/timelineViewport.ts` + `timeline/useTimelineFollow.ts` own the
 *   sole viewport DOM input bus, 2-state follow FSM, programmatic scroll holds,
 *   and pre-scroll content-height synchronization.
 * - `@tanstack/react-virtual` owns windowing, `ResizeObserver` measurement,
 *   virtual window sizing/offsetting (`directDomUpdates: false`), and
 *   preceding-row scroll compensation via `shouldAdjustScrollPositionOnItemSizeChange`.
 *
 * This module supplies:
 * 1. `measureTranscriptRow` (ignoring 0px hidden-tab readings and pre-commit
 *    `data-row-key` mismatches, normalizing CSS zoom).
 * 2. `shouldCompensateRowResize` (preceding-row & following-end compensation).
 * 3. `installTranscriptAnchoring` (`TA-F01` same-row prose inset anchoring,
 *    applied after `resizeItem` updates `itemSizeCache` and content height
 *    rather than calling nested `scrollToOffset` inside
 *    `shouldAdjustScrollPositionOnItemSizeChange`).
 * 4. `observeRowMutations` & `reconcileMountedRows` for environments without
 *    native `ResizeObserver` and targeted post-hydration reconciliation.
 */

import type { VirtualItem, Virtualizer } from '@tanstack/react-virtual';
import { markTranscriptMounted } from '../lib/bootHydrationGate';
import { cssZoomFactor } from '../lib/uiZoom';
import {
  attachTimelineViewport,
  TIMELINE_END_BAND_PX,
  type TimelineNavigation,
  type TimelineViewport,
} from './timeline/timelineViewport';

export type TranscriptVirtualizer = Virtualizer<HTMLDivElement, HTMLDivElement>;

export const TRANSCRIPT_ESTIMATED_ROW_HEIGHT = 120;
export const TRANSCRIPT_ROW_GAP = 16;
export const TRANSCRIPT_TAIL_GAP = 12;
export const TRANSCRIPT_END_THRESHOLD = TIMELINE_END_BAND_PX;

export {
  estimateTranscriptRowHeight,
  effectiveTranscriptColumnWidth,
  type TranscriptRowEstimateOptions,
} from './timeline/rowHeightEstimate';

/** Bridge from the single timeline follow controller (or a test stub) into virtualizer anchoring. */
export interface TranscriptStickController {
  /** True only while the follow FSM is in `following` mode. */
  isFollowing(): boolean;
  /** Immediately release follow mode (upward gesture, disclosure click, history jump). */
  stop(): void;
  /** Re-engage follow mode and land at the bottom edge (viewport shrink while following). */
  landAtEnd(): void;
}

export interface InstallTranscriptAnchoringOptions {
  /** Shared viewport bus owned by `useTimelineFollow`. When omitted, attaches a local bus. */
  readonly viewport?: TimelineViewport | null;
  /** Optional gate disabling row-resize compensation (e.g. hidden tab or pending reset). */
  readonly isEnabled?: () => boolean;
}

export interface TranscriptAnchoringHandle {
  /** Capture the first visible prose block's layout-coordinate inset within its spanning row. */
  captureProseAnchor(): void;
  /**
   * Apply pending `TA-F01` same-row prose inset compensation AFTER `resizeItem`
   * updates `itemSizeCache` and `contentRef.style.height` is synced (never
   * nested inside `shouldAdjustScrollPositionOnItemSizeChange`).
   * Returns the layout-pixel delta applied to `scrollTop` (0 if none).
   */
  compensateProseAnchor(): number;
  /** Tear down subscriptions, timers, and virtualizer predicate. */
  dispose(): void;
}

const PROSE_ANCHOR_SELECTOR = '.kiki-md p, .kiki-md pre, .kiki-md li, .kiki-md h1, .kiki-md h2, .kiki-md h3, .kiki-md h4, .kiki-md table';

const activeScrollUntil = new WeakMap<HTMLElement, number>();
const provisionalRowKeys = new WeakMap<TranscriptVirtualizer, Set<VirtualItem['key']>>();

function markTranscriptScrolling(scroll: HTMLElement | null): void {
  if (scroll !== null) activeScrollUntil.set(scroll, performance.now() + 160);
}

function isTranscriptScrolling(scroll: HTMLElement | null): boolean {
  return scroll !== null && (activeScrollUntil.get(scroll) ?? 0) > performance.now();
}

function hasLiveResizeObserver(instance: TranscriptVirtualizer, element?: Element | null): boolean {
  const win = instance.targetWindow
    ?? instance.scrollElement?.ownerDocument?.defaultView
    ?? element?.ownerDocument?.defaultView
    ?? (typeof window !== 'undefined' ? window : null);
  return win !== null && typeof win.ResizeObserver === 'function' && !/jsdom/i.test(win.navigator?.userAgent ?? '');
}

function getProvisionalSet(instance: TranscriptVirtualizer): Set<VirtualItem['key']> {
  let set = provisionalRowKeys.get(instance);
  if (set === undefined) {
    set = new Set();
    provisionalRowKeys.set(instance, set);
  }
  return set;
}

/**
 * Snapshot truly measured row sizes keyed by stable string row key, excluding
 * provisional unmeasured estimates, non-positive sizes, and optional placeholder keys.
 */
export function captureMeasuredItemSizes(
  instance: TranscriptVirtualizer,
  excludeKeys?: ReadonlySet<string>,
): Map<string, number> {
  const provisional = provisionalRowKeys.get(instance);
  const snapshot = new Map<string, number>();
  for (const [key, size] of instance.itemSizeCache) {
    if (typeof key !== 'string' || key === '' || !Number.isFinite(size) || size <= 0) continue;
    if (excludeKeys?.has(key) === true) continue;
    if (provisional?.has(key) === true) continue;
    snapshot.set(key, size);
  }
  return snapshot;
}

function readRowHeight(element: HTMLElement, entry?: ResizeObserverEntry): number {
  const boxSize = entry?.borderBoxSize?.[0]?.blockSize;
  if (boxSize !== undefined && boxSize > 0) return boxSize;
  const rectHeight = element.getBoundingClientRect().height;
  if (rectHeight > 0) return rectHeight / cssZoomFactor();
  return element.offsetHeight;
}

/**
 * Measure a mounted transcript row while guarding two known edge cases:
 * - Pre-commit `data-row-key` mismatch when `setOptions` advances `getItemKey`
 *   before React commits the updated `data-index` onto a mounted row.
 * - Hidden ancestor (`display: none` tab/panel) reporting 0px height; retain
 *   the last measured height from `itemSizeCache` instead of collapsing to 0.
 */
export function measureTranscriptRow(
  element: HTMLDivElement,
  entry: ResizeObserverEntry | undefined,
  instance: TranscriptVirtualizer,
): number {
  const index = instance.indexFromElement(element);
  if (index >= 0 && index < instance.options.count) {
    markTranscriptMounted();
    const rawKey = instance.options.getItemKey(index);
    const modelKey = String(rawKey);
    const domKey = element.dataset['rowKey'];
    if (domKey !== undefined && domKey !== modelKey) {
      return instance.itemSizeCache.get(rawKey) ?? instance.options.estimateSize(index);
    }
    if (entry === undefined) {
      const cached = instance.itemSizeCache.get(rawKey);
      if (cached !== undefined && cached > 0) return cached;
      if (hasLiveResizeObserver(instance, element)) {
        // Defer initial row measurement to `reconcileMountedRows` (single batched
        // pre-paint layout read in `useLayoutEffect`) or TanStack's native
        // ResizeObserver so React's ref-mount loop avoids N interleaved layouts.
        getProvisionalSet(instance).add(rawKey);
        return instance.options.estimateSize(index);
      }
    }
  }
  const size = readRowHeight(element, entry);
  if (entry !== undefined && index >= 0 && index < instance.options.count && size > 0) {
    const rawKey = instance.options.getItemKey(index);
    const cached = instance.itemSizeCache.get(rawKey);
    const baseline = cached ?? instance.measurementsCache?.[index]?.size ?? instance.options.estimateSize(index);
    // Keep `rawKey` marked provisional until `shouldAdjustScrollPositionOnItemSizeChange`
    // consumes `firstMeasure`; when the measured height already matches the model
    // estimate (`delta === 0`), TanStack's `resizeItem` skips both the predicate
    // and `itemSizeCache.set`, so commit the measured height and clear provisional here.
    if (Math.abs(baseline - size) <= 0.5) {
      if (cached === undefined) {
        instance.itemSizeCache.set(rawKey, size);
      }
      provisionalRowKeys.get(instance)?.delete(rawKey);
      if (cached !== undefined) return cached;
    }
  }
  if (size > 0) return size;
  const key = index >= 0 && index < instance.options.count ? instance.options.getItemKey(index) : undefined;
  return (key === undefined ? undefined : instance.itemSizeCache.get(key)) ?? size;
}

export type RowResize = {
  /** Model start of the row, before this resize. */
  readonly itemStart: number;
  /** Model size of the row, before this resize (an estimate on first measure). */
  readonly itemSize: number;
  /** True when the row has never been measured (its size was an estimate). */
  readonly firstMeasure: boolean;
  /** Current scroll offset including pending adjustments. */
  readonly scrollOffset: number;
  /** Rendered distance between the viewport bottom and the content end. */
  readonly distanceFromEnd: number;
  readonly endThreshold: number;
};

/**
 * Whether a row's size change should shift `scrollTop` by the same delta.
 * - While following the end (`distanceFromEnd <= endThreshold`): yes, keeps the
 *   newest content pinned synchronously.
 * - A never-measured row whose estimated top sat above the viewport: yes,
 *   corrects the estimate-to-actual difference above the reader.
 * - Otherwise only rows entirely above the viewport top (`itemStart + itemSize <= scrollOffset`).
 *   Rows spanning the viewport top or sitting below it must NOT drag the reader.
 */
export function shouldCompensateRowResize(resize: RowResize): boolean {
  if (resize.distanceFromEnd <= resize.endThreshold) return true;
  if (resize.firstMeasure) return resize.itemStart < resize.scrollOffset;
  return resize.itemStart + resize.itemSize <= resize.scrollOffset;
}

interface TextRangeAnchor {
  readonly node: Text;
  readonly offset: number;
  readonly screenOffsetFromViewportTop: number;
}

function captureTextRangeAnchor(
  container: HTMLElement,
  viewportTop: number,
  viewportBottom: number,
  zoom: number,
): TextRangeAnchor | undefined {
  const doc = container.ownerDocument;
  if (typeof doc?.createRange !== 'function' || typeof doc?.createTreeWalker !== 'function') {
    return undefined;
  }
  const targetY = viewportTop + 24 * zoom;
  const walker = doc.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  const range = doc.createRange();
  if (typeof range.getBoundingClientRect !== 'function') return undefined;
  let candidateNode: Text | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  let current = walker.nextNode();
  while (current !== null) {
    const textNode = current as Text;
    const text = textNode.nodeValue;
    if (text !== null && text.trim().length > 0) {
      range.selectNodeContents(textNode);
      const rect = range.getBoundingClientRect();
      if (rect.height > 0 && rect.bottom >= viewportTop && rect.top <= viewportBottom) {
        if (rect.top <= targetY && rect.bottom >= targetY) {
          candidateNode = textNode;
          break;
        }
        const dist = Math.abs(rect.top - targetY);
        if (dist < bestDistance) {
          bestDistance = dist;
          candidateNode = textNode;
        }
      }
    }
    current = walker.nextNode();
  }
  if (candidateNode === undefined) return undefined;
  const len = candidateNode.nodeValue?.length ?? 0;
  if (len === 0) return undefined;
  let lo = 0;
  let hi = len - 1;
  let bestOffset = 0;
  let bestRectTop: number | undefined;
  let bestOffsetDist = Number.POSITIVE_INFINITY;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    range.setStart(candidateNode, mid);
    range.setEnd(candidateNode, Math.min(len, mid + 1));
    const rect = range.getBoundingClientRect();
    if (rect.height > 0) {
      const dist = Math.abs(rect.top - targetY);
      if (dist < bestOffsetDist) {
        bestOffsetDist = dist;
        bestOffset = mid;
        bestRectTop = rect.top;
      }
      if (rect.top < targetY) lo = mid + 1;
      else hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  if (bestRectTop === undefined) return undefined;
  let lineLo = 0;
  let lineHi = bestOffset;
  while (lineLo < lineHi) {
    const mid = (lineLo + lineHi) >> 1;
    range.setStart(candidateNode, mid);
    range.setEnd(candidateNode, Math.min(len, mid + 1));
    const rect = range.getBoundingClientRect();
    if (rect.height > 0 && rect.top >= bestRectTop - 1) {
      lineHi = mid;
      bestRectTop = rect.top;
    } else {
      lineLo = mid + 1;
    }
  }
  bestOffset = lineLo;
  return {
    node: candidateNode,
    offset: bestOffset,
    screenOffsetFromViewportTop: (bestRectTop - viewportTop) / zoom,
  };
}

function measureTextRangeAnchorDelta(
  point: TextRangeAnchor,
  viewportTop: number,
  zoom: number,
): number | undefined {
  if (!point.node.isConnected) return undefined;
  const len = point.node.nodeValue?.length ?? 0;
  if (len === 0 || point.offset >= len) return undefined;
  const doc = point.node.ownerDocument;
  if (typeof doc?.createRange !== 'function') return undefined;
  const range = doc.createRange();
  if (typeof range.getBoundingClientRect !== 'function') return undefined;
  range.setStart(point.node, point.offset);
  range.setEnd(point.node, Math.min(len, point.offset + 1));
  const rect = range.getBoundingClientRect();
  if (rect.height <= 0 && rect.width <= 0) return undefined;
  const currentOffset = (rect.top - viewportTop) / zoom;
  return currentOffset - point.screenOffsetFromViewportTop;
}

const WIDTH_REFLOW_HOLD_MAX_MS = 350;
const WIDTH_REFLOW_SETTLE_FRAMES = 2;

/**
 * Install `@tanstack/react-virtual`'s pure `shouldAdjustScrollPositionOnItemSizeChange`
 * predicate and `TA-F01` in-row prose anchoring onto a single `TimelineViewport` bus.
 */
export function installTranscriptAnchoring(
  instance: TranscriptVirtualizer,
  stick: TranscriptStickController,
  options?: InstallTranscriptAnchoringOptions,
): TranscriptAnchoringHandle {
  const scroll = instance.scrollElement;
  const externalViewport = options?.viewport ?? null;
  const ownsViewport = externalViewport === null && scroll !== null;
  const viewport: TimelineViewport | null = externalViewport ?? (scroll !== null ? attachTimelineViewport(scroll) : null);

  let disposed = false;
  let anchor: {
    key: VirtualItem['key'];
    row: HTMLElement;
    prose: HTMLElement | undefined;
    inset: number;
    proseScreenOffset: number | undefined;
    rowScreenOffset: number;
    textRange: TextRangeAnchor | undefined;
    scrollTop: number;
  } | undefined;
  let widthReflowFreeze: {
    readonly intentId: number;
    readonly startedAt: number;
    settledFrames: number;
    rafId: number | undefined;
  } | undefined;
  let pendingProseResizeKey: VirtualItem['key'] | undefined;
  let pendingAboveResizeDelta = 0;
  let anchorRaf: number | undefined;
  let textRangeTimer: ReturnType<typeof setTimeout> | undefined;
  let scrollSettleTimer: ReturnType<typeof setTimeout> | undefined;

  const cancelAnchorRaf = () => {
    if (anchorRaf !== undefined && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(anchorRaf);
      anchorRaf = undefined;
    }
  };

  const cancelTextRangeTimer = () => {
    if (textRangeTimer !== undefined) {
      clearTimeout(textRangeTimer);
      textRangeTimer = undefined;
    }
  };

  const cancelScrollSettleTimer = () => {
    if (scrollSettleTimer !== undefined) {
      clearTimeout(scrollSettleTimer);
      scrollSettleTimer = undefined;
    }
  };

  const scheduleDeferredTextRangeCapture = () => {
    cancelTextRangeTimer();
    if (disposed || anchor === undefined || anchor.textRange !== undefined) return;
    const captured = anchor;
    textRangeTimer = setTimeout(() => {
      textRangeTimer = undefined;
      if (
        disposed ||
        anchor !== captured ||
        anchor.textRange !== undefined ||
        stick.isFollowing() ||
        scroll === null ||
        !scroll.isConnected ||
        !anchor.row.isConnected ||
        scroll.clientHeight <= 0
      ) {
        return;
      }
      const target = anchor.prose !== undefined && anchor.prose.isConnected ? anchor.prose : anchor.row;
      const viewportRect = scroll.getBoundingClientRect();
      anchor.textRange = captureTextRangeAnchor(target, viewportRect.top, viewportRect.bottom, cssZoomFactor());
    }, 120);
  };

  const cancelWidthReflowFreeze = () => {
    if (widthReflowFreeze?.rafId !== undefined && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(widthReflowFreeze.rafId);
    }
    widthReflowFreeze = undefined;
  };

  const captureProseAnchor = (captureOptions?: { readonly includeTextRange?: boolean }) => {
    cancelScrollSettleTimer();
    cancelTextRangeTimer();
    anchor = undefined;
    pendingAboveResizeDelta = 0;
    if (
      disposed ||
      scroll === null ||
      !scroll.isConnected ||
      scroll.clientHeight <= 0 ||
      stick.isFollowing()
    ) {
      return;
    }
    const zoom = cssZoomFactor();
    const viewportRect = scroll.getBoundingClientRect();
    let bestRow: { key: VirtualItem['key']; row: HTMLElement; box: DOMRect } | undefined;
    let nearestBelowTop = Number.POSITIVE_INFINITY;
    for (const [key, row] of instance.elementsCache) {
      const index = instance.indexFromElement(row);
      if (
        !row.isConnected ||
        index < 0 ||
        index >= instance.options.count ||
        instance.options.getItemKey(index) !== key
      ) {
        continue;
      }
      const box = row.getBoundingClientRect();
      if (box.top <= viewportRect.top && box.bottom > viewportRect.top) {
        bestRow = { key, row, box };
        break;
      }
      if (box.top >= viewportRect.top && box.top < nearestBelowTop) {
        nearestBelowTop = box.top;
        bestRow = { key, row, box };
      }
    }
    if (bestRow === undefined) return;
    const { key, row, box } = bestRow;
    let prose: HTMLElement | undefined;
    let proseRect: DOMRect | undefined;
    for (const element of row.querySelectorAll<HTMLElement>(PROSE_ANCHOR_SELECTOR)) {
      if (element.textContent === '') continue;
      const rect = element.getBoundingClientRect();
      if (rect.height > 0 && rect.bottom > viewportRect.top && rect.top < viewportRect.bottom) {
        prose = element;
        proseRect = rect;
        break;
      }
    }
    const includeTextRange = captureOptions?.includeTextRange !== false;
    const textRange = includeTextRange
      ? captureTextRangeAnchor(prose ?? row, viewportRect.top, viewportRect.bottom, zoom)
      : undefined;
    anchor = {
      key,
      row,
      prose,
      inset: proseRect === undefined ? 0 : (proseRect.top - box.top) / zoom,
      proseScreenOffset: proseRect === undefined ? undefined : (proseRect.top - viewportRect.top) / zoom,
      rowScreenOffset: (box.top - viewportRect.top) / zoom,
      textRange,
      scrollTop: scroll.scrollTop,
    };
    if (!includeTextRange) {
      scheduleDeferredTextRangeCapture();
    }
  };

  const reconcileWidthReflowAnchor = (): number => {
    const freeze = widthReflowFreeze;
    if (
      freeze === undefined ||
      disposed ||
      anchor === undefined ||
      stick.isFollowing() ||
      scroll === null ||
      instance.scrollElement !== scroll ||
      !scroll.isConnected ||
      scroll.clientHeight <= 0 ||
      (options?.isEnabled !== undefined && !options.isEnabled())
    ) {
      cancelWidthReflowFreeze();
      return 0;
    }
    if (viewport !== null && viewport.getIntentId() !== freeze.intentId) {
      cancelWidthReflowFreeze();
      return 0;
    }
    if (Date.now() - freeze.startedAt > WIDTH_REFLOW_HOLD_MAX_MS) {
      cancelWidthReflowFreeze();
      if (anchor === undefined || !anchor.row.isConnected) captureProseAnchor();
      else anchor.scrollTop = scroll.scrollTop;
      return 0;
    }
    const zoom = cssZoomFactor();
    const viewportRect = scroll.getBoundingClientRect();
    let delta: number | undefined;
    if (anchor.textRange !== undefined) {
      delta = measureTextRangeAnchorDelta(anchor.textRange, viewportRect.top, zoom);
    }
    if (delta === undefined && anchor.prose !== undefined && anchor.prose.isConnected && anchor.proseScreenOffset !== undefined) {
      delta = (anchor.prose.getBoundingClientRect().top - viewportRect.top) / zoom - anchor.proseScreenOffset;
    }
    if (delta === undefined && anchor.row.isConnected) {
      delta = (anchor.row.getBoundingClientRect().top - viewportRect.top) / zoom - anchor.rowScreenOffset;
    }
    if (delta === undefined || !Number.isFinite(delta) || Math.abs(delta) <= 0.5) {
      return 0;
    }
    const maxScroll = Math.max(0, scroll.scrollHeight - scroll.clientHeight);
    const currentTop = scroll.scrollTop;
    const targetTop = Math.max(0, Math.min(maxScroll, currentTop + delta));
    if (Math.abs(targetTop - currentTop) <= 0.25) {
      return 0;
    }
    const releaseHold = viewport?.holdProgrammaticScroll('resize');
    try {
      scroll.scrollTop = targetTop;
      viewport?.recordProgrammaticWrite('resize');
      instance.scrollOffset = scroll.scrollTop;
      anchor.scrollTop = scroll.scrollTop;
      if (anchor.prose !== undefined && anchor.prose.isConnected && anchor.row.isConnected) {
        anchor.inset = (anchor.prose.getBoundingClientRect().top - anchor.row.getBoundingClientRect().top) / zoom;
      }
      return scroll.scrollTop - currentTop;
    } finally {
      releaseHold?.();
    }
  };

  const scheduleWidthReflowFrame = (freeze: NonNullable<typeof widthReflowFreeze>) => {
    if (typeof requestAnimationFrame !== 'function') {
      reconcileWidthReflowAnchor();
      cancelWidthReflowFreeze();
      return;
    }
    freeze.rafId = requestAnimationFrame(() => {
      if (widthReflowFreeze !== freeze) return;
      freeze.rafId = undefined;
      if (Date.now() - freeze.startedAt > WIDTH_REFLOW_HOLD_MAX_MS) {
        cancelWidthReflowFreeze();
        if (anchor === undefined || !anchor.row.isConnected) captureProseAnchor();
        else if (scroll !== null && scroll.isConnected) anchor.scrollTop = scroll.scrollTop;
        return;
      }
      const applied = reconcileWidthReflowAnchor();
      if (widthReflowFreeze !== freeze) return;
      if (Math.abs(applied) > 0.5) {
        freeze.settledFrames = 0;
      } else {
        freeze.settledFrames += 1;
      }
      if (freeze.settledFrames >= WIDTH_REFLOW_SETTLE_FRAMES) {
        cancelWidthReflowFreeze();
        if (anchor === undefined || !anchor.row.isConnected) captureProseAnchor();
        else if (scroll !== null && scroll.isConnected) anchor.scrollTop = scroll.scrollTop;
        return;
      }
      scheduleWidthReflowFrame(freeze);
    });
  };

  const scheduleFallbackAnchorCapture = () => {
    if (anchor !== undefined || disposed || typeof requestAnimationFrame !== 'function') return;
    cancelAnchorRaf();
    anchorRaf = requestAnimationFrame(() => {
      anchorRaf = undefined;
      if (!disposed && anchor === undefined) {
        captureProseAnchor();
      }
    });
  };

  const scheduleSettledAnchorCapture = () => {
    cancelScrollSettleTimer();
    cancelAnchorRaf();
    if (disposed) return;
    scrollSettleTimer = setTimeout(() => {
      scrollSettleTimer = undefined;
      if (disposed || stick.isFollowing()) return;
      captureProseAnchor({ includeTextRange: true });
      scheduleFallbackAnchorCapture();
    }, 120);
  };

  const handleScrollEnd = () => {
    if (disposed || scrollSettleTimer === undefined) return;
    cancelScrollSettleTimer();
    if (!stick.isFollowing()) {
      captureProseAnchor({ includeTextRange: true });
      scheduleFallbackAnchorCapture();
    }
  };
  const liveRo = hasLiveResizeObserver(instance, scroll);
  if (liveRo) {
    scroll?.addEventListener('scrollend', handleScrollEnd, { passive: true });
  }

  const handleNavigation = (nav: TimelineNavigation) => {
    if (disposed) return;
    if (ownsViewport) {
      if (
        (nav.source === 'wheel' || nav.source === 'touch' || nav.source === 'key') &&
        nav.direction === 'up' &&
        viewport?.contentScrollsUp()
      ) {
        stick.stop();
        captureProseAnchor();
      } else if (nav.source === 'pointer' && nav.onScrollbar && nav.direction === 'up' && viewport?.contentScrollsUp()) {
        stick.stop();
        captureProseAnchor();
      }
    }
    if (
      nav.source === 'wheel' ||
      nav.source === 'touch' ||
      nav.source === 'key' ||
      (nav.source === 'pointer' && nav.onScrollbar) ||
      nav.source === 'command'
    ) {
      cancelWidthReflowFreeze();
    }
    if (nav.source === 'wheel' || nav.source === 'touch') {
      markTranscriptScrolling(scroll);
    }
    if (nav.source === 'scroll') {
      markTranscriptScrolling(scroll);
      pendingAboveResizeDelta = 0;
      if (
        widthReflowFreeze !== undefined &&
        (nav.programmatic || nav.clamped || nav.viewportResized || viewport?.getIntentId() === widthReflowFreeze.intentId)
      ) {
        if (anchor !== undefined && scroll !== null && scroll.isConnected) {
          anchor.scrollTop = scroll.scrollTop;
        }
        return;
      }
      if (!nav.programmatic && (nav.viewportResized || nav.clamped || nav.contentGrew)) {
        if (anchor !== undefined && scroll !== null && scroll.isConnected) {
          anchor.scrollTop = scroll.scrollTop;
        }
        return;
      }
      cancelWidthReflowFreeze();
      if (nav.programmatic) {
        // Explicit resize compensations (TanStack adjustment or TA-F01 inset
        // correction) keep the existing prose anchor synced; programmatic
        // navigations (reading restore, locate, Find, floor jump) always
        // resample even when landing inside the same long prose row.
        if (nav.programmaticCause === 'resize') {
          if (anchor !== undefined && scroll !== null && scroll.isConnected) {
            anchor.scrollTop = scroll.scrollTop;
          }
          return;
        }
        if (!stick.isFollowing()) {
          captureProseAnchor();
          scheduleFallbackAnchorCapture();
        }
        return;
      }
      if (liveRo) {
        // Under live ResizeObserver (real browsers), never force synchronous
        // clientHeight / DOMRect / querySelectorAll walks inside the scroll
        // event hot path. Invalidate the stale anchor and capture once scrolling
        // settles (scrollend or 120ms idle) or on demand before a width reflow.
        cancelTextRangeTimer();
        anchor = undefined;
        pendingProseResizeKey = undefined;
        scheduleSettledAnchorCapture();
        return;
      }
      // In non-RO environments (jsdom tests), capture the lightweight row/prose
      // anchor immediately while deferring TreeWalker text-range sampling.
      captureProseAnchor({ includeTextRange: false });
      scheduleFallbackAnchorCapture();
    }
  };

  const beginWidthReflowFreeze = () => {
    if (
      disposed ||
      stick.isFollowing() ||
      scroll === null ||
      !scroll.isConnected ||
      scroll.clientHeight <= 0 ||
      (options?.isEnabled !== undefined && !options.isEnabled())
    ) {
      return;
    }
    if (anchor === undefined) captureProseAnchor();
    if (anchor === undefined) return;
    cancelWidthReflowFreeze();
    const freeze = {
      intentId: viewport?.getIntentId() ?? 0,
      startedAt: Date.now(),
      settledFrames: 0,
      rafId: undefined,
    };
    widthReflowFreeze = freeze;
    reconcileWidthReflowAnchor();
    if (widthReflowFreeze === freeze) {
      scheduleWidthReflowFrame(freeze);
    }
  };

  let lastObservedWidth = scroll?.clientWidth ?? 0;
  const ownerWindow = scroll?.ownerDocument.defaultView ?? null;
  const handleWindowResize = () => {
    if (disposed || scroll === null || !scroll.isConnected || scroll.clientHeight <= 0) return;
    const nextWidth = scroll.clientWidth;
    if (nextWidth <= 0) return;
    const widthChanged = lastObservedWidth > 0 && Math.abs(nextWidth - lastObservedWidth) > 0.5;
    lastObservedWidth = nextWidth;
    if (widthChanged) {
      beginWidthReflowFreeze();
    }
  };
  ownerWindow?.addEventListener('resize', handleWindowResize, { passive: true });

  const unsubNav = viewport?.subscribe(handleNavigation);
  const unsubFollowReleased = viewport?.onFollowReleased(() => {
    if (disposed) return;
    if (liveRo && isTranscriptScrolling(scroll)) {
      cancelTextRangeTimer();
      anchor = undefined;
      pendingProseResizeKey = undefined;
      scheduleSettledAnchorCapture();
      return;
    }
    captureProseAnchor();
    scheduleFallbackAnchorCapture();
  });
  const unsubResize = viewport?.subscribeResize((resize) => {
    if (disposed) return;
    if (resize.nextWidth > 0) lastObservedWidth = resize.nextWidth;
    const widthChanged = Math.abs(resize.nextWidth - resize.prevWidth) > 0.5;
    if (widthChanged) {
      beginWidthReflowFreeze();
    }
    if (!ownsViewport) return;
    if (resize.movedManually) {
      stick.stop();
    } else if (
      stick.isFollowing() &&
      (resize.nextHeight < resize.prevHeight || widthChanged) &&
      resize.scrollHeight - resize.nextHeight - resize.scrollTop > 0.5
    ) {
      stick.landAtEnd();
    }
  });

  if (hasLiveResizeObserver(instance, scroll) && typeof requestAnimationFrame === 'function') {
    anchorRaf = requestAnimationFrame(() => {
      anchorRaf = undefined;
      captureProseAnchor();
    });
  } else {
    captureProseAnchor();
  }

  const previousShouldAdjust = instance.shouldAdjustScrollPositionOnItemSizeChange;
  instance.shouldAdjustScrollPositionOnItemSizeChange = (item: VirtualItem, delta: number) => {
    const provisional = provisionalRowKeys.get(instance);
    const isProvisional = provisional?.has(item.key) ?? false;
    if (isProvisional) provisional?.delete(item.key);
    if (disposed) return false;
    if (options?.isEnabled !== undefined && !options.isEnabled()) return false;
    const scrollOffset = (instance.scrollOffset ?? 0) + instance.scrollAdjustments;
    const following = stick.isFollowing();
    if (widthReflowFreeze !== undefined && !following && anchor !== undefined) {
      return false;
    }
    const distanceFromEnd = following ? 0 : Number.POSITIVE_INFINITY;
    if (shouldCompensateRowResize({
      itemStart: item.start,
      itemSize: item.size,
      firstMeasure: !instance.itemSizeCache.has(item.key) || isProvisional,
      scrollOffset,
      distanceFromEnd,
      endThreshold: TRANSCRIPT_END_THRESHOLD,
    })) {
      if (pendingProseResizeKey === item.key) pendingProseResizeKey = undefined;
      if (!following && anchor !== undefined && Number.isFinite(delta)) {
        pendingAboveResizeDelta += delta;
      }
      return true;
    }
    if (!following && anchor !== undefined && anchor.key === item.key) {
      pendingProseResizeKey = item.key;
    }
    return false;
  };

  const compensateProseAnchor = (): number => {
    if (widthReflowFreeze !== undefined) {
      pendingProseResizeKey = undefined;
      pendingAboveResizeDelta = 0;
      return reconcileWidthReflowAnchor();
    }
    const resizedKey = pendingProseResizeKey;
    const aboveResizeDelta = pendingAboveResizeDelta;
    pendingProseResizeKey = undefined;
    pendingAboveResizeDelta = 0;
    if (
      disposed ||
      anchor === undefined ||
      anchor.prose === undefined ||
      stick.isFollowing() ||
      scroll === null ||
      instance.scrollElement !== scroll ||
      !scroll.isConnected
    ) {
      return 0;
    }
    // Fast pure-JS exit before touching `scroll.clientHeight` or `scroll.scrollTop`:
    // during ordinary scroll frames where neither the anchored prose row nor any
    // row above it resized (and no programmatic resize write is pending),
    // compensation is a no-op and must not trigger a synchronous forced layout.
    if (
      resizedKey === undefined &&
      aboveResizeDelta === 0 &&
      !(viewport?.hasPendingProgrammaticResize?.() ?? false)
    ) {
      return 0;
    }
    if ((instance.scrollRect?.height ?? 0) <= 0 && scroll.clientHeight <= 0) {
      return 0;
    }
    const atCapturedScrollTop = Math.abs(scroll.scrollTop - anchor.scrollTop) <= 0.5;
    const atAboveAdjustedScrollTop =
      aboveResizeDelta !== 0 &&
      Math.abs(scroll.scrollTop - Math.max(0, anchor.scrollTop + aboveResizeDelta)) <= 1;
    const atProgrammaticResizeScrollTop = viewport?.isAtProgrammaticResizeOffset(scroll.scrollTop) === true;
    if (resizedKey === undefined) {
      if (atAboveAdjustedScrollTop || atProgrammaticResizeScrollTop) {
        anchor.scrollTop = scroll.scrollTop;
      }
      return 0;
    }
    if (
      anchor.key !== resizedKey ||
      anchor.row !== instance.elementsCache.get(resizedKey) ||
      !anchor.prose.isConnected ||
      !anchor.row.contains(anchor.prose)
    ) {
      return 0;
    }
    if (!atCapturedScrollTop && !atAboveAdjustedScrollTop && !atProgrammaticResizeScrollTop) {
      return 0;
    }
    anchor.scrollTop = scroll.scrollTop;
    const zoom = cssZoomFactor();
    const inset = (anchor.prose.getBoundingClientRect().top - anchor.row.getBoundingClientRect().top) / zoom;
    const delta = inset - anchor.inset;
    anchor.inset = inset;
    if (Math.abs(delta) <= 0.5) return 0;
    const releaseHold = viewport?.holdProgrammaticScroll('resize');
    try {
      scroll.scrollTop = Math.max(0, scroll.scrollTop + delta);
      viewport?.recordProgrammaticWrite('resize');
      instance.scrollOffset = scroll.scrollTop;
      anchor.scrollTop = scroll.scrollTop;
    } finally {
      releaseHold?.();
    }
    return delta;
  };

  return {
    captureProseAnchor,
    compensateProseAnchor,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      cancelAnchorRaf();
      cancelTextRangeTimer();
      cancelScrollSettleTimer();
      cancelWidthReflowFreeze();
      if (liveRo) {
        scroll?.removeEventListener('scrollend', handleScrollEnd);
      }
      ownerWindow?.removeEventListener('resize', handleWindowResize);
      unsubNav?.();
      unsubFollowReleased?.();
      unsubResize?.();
      if (ownsViewport) viewport?.dispose();
      instance.shouldAdjustScrollPositionOnItemSizeChange = previousShouldAdjust;
      anchor = undefined;
      pendingProseResizeKey = undefined;
    },
  };
}

/**
 * Reconcile asynchronously hydrated content at the DOM mutation boundary before
 * the next ResizeObserver frame so neighbors never overlap transiently.
 */
export function observeRowMutations(
  scroll: HTMLElement | null,
  instance: TranscriptVirtualizer,
): () => void {
  if (scroll === null) return () => undefined;
  // In real browsers TanStack's native ResizeObserver observes every mounted
  // row and delivers borderBoxSize before paint on any DOM height change;
  // watching the entire transcript subtree with MutationObserver + forced
  // getBoundingClientRect() causes redundant full-transcript reflows.
  if (hasLiveResizeObserver(instance, scroll)) return () => undefined;
  let queued = false;
  let active = true;
  let lastReconcileMs = 0;
  let scrollingUntil = 0;
  let rafId: number | undefined;
  let timerId: ReturnType<typeof setTimeout> | undefined;
  const dirtyRows = new Set<HTMLDivElement>();
  const flush = () => {
    queued = false;
    rafId = undefined;
    timerId = undefined;
    if (!active || !scroll.isConnected) {
      dirtyRows.clear();
      return;
    }
    const now = performance.now();
    if (now < scrollingUntil) {
      if (hasLiveResizeObserver(instance)) {
        dirtyRows.clear();
        return;
      }
      queued = true;
      timerId = setTimeout(flush, Math.max(16, Math.ceil(scrollingUntil - now)));
      return;
    }
    if (dirtyRows.size === 0) return;
    const startedAt = performance.now();
    const rows = [...dirtyRows];
    dirtyRows.clear();
    reconcileMountedRows(instance, rows);
    lastReconcileMs = performance.now() - startedAt;
  };
  const markScrolling = () => {
    scrollingUntil = performance.now() + 140;
    markTranscriptScrolling(scroll);
  };
  scroll.addEventListener('scroll', markScrolling, { passive: true });
  scroll.addEventListener('touchmove', markScrolling, { passive: true });
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      const target = record.target instanceof HTMLElement ? record.target : record.target.parentElement;
      const row = target?.closest<HTMLDivElement>('[data-row-key], [data-index]') ?? null;
      if (row instanceof HTMLDivElement && scroll.contains(row)) {
        dirtyRows.add(row);
      }
    }
    if (queued || dirtyRows.size === 0) return;
    queued = true;
    const now = performance.now();
    if (now < scrollingUntil) {
      if (hasLiveResizeObserver(instance)) {
        queued = false;
        dirtyRows.clear();
        return;
      }
      timerId = setTimeout(flush, Math.max(16, Math.ceil(scrollingUntil - now)));
    } else if ((hasLiveResizeObserver(instance) || lastReconcileMs >= 4) && typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(flush);
    } else {
      queueMicrotask(flush);
    }
  });
  observer.observe(scroll, {
    childList: true,
    characterData: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['class', 'hidden', 'open'],
  });
  return () => {
    active = false;
    scroll.removeEventListener('scroll', markScrolling);
    scroll.removeEventListener('touchmove', markScrolling);
    if (rafId !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
    if (timerId !== undefined) clearTimeout(timerId);
    dirtyRows.clear();
    observer.disconnect();
  };
}

export interface ReconcileMountedRowsOptions {
  /**
   * When true and a native `ResizeObserver` is active, skip forced synchronous
   * measurement during active scrolling so TanStack's native post-layout
   * pre-paint `ResizeObserver` batch owns newly mounted rows without mid-frame
   * layout thrashing.
   */
  readonly deferWhileScrolling?: boolean;
}

/**
 * Re-read connected mounted rows (or a mutated subset) in a single read pass
 * before applying batched virtualizer resizes so DOM writes never interleave
 * with `offsetHeight` layout reads.
 */
export function reconcileMountedRows(
  instance: TranscriptVirtualizer,
  subset?: readonly HTMLDivElement[],
  options?: ReconcileMountedRowsOptions,
): boolean {
  const scroll = instance.scrollElement;
  if (scroll instanceof HTMLElement && !scroll.isConnected) return false;
  const liveRo = hasLiveResizeObserver(instance, scroll);
  if (
    options?.deferWhileScrolling === true &&
    liveRo &&
    subset === undefined &&
    (instance.isScrolling || isTranscriptScrolling(scroll))
  ) {
    return false;
  }
  const provisional = provisionalRowKeys.get(instance);
  const candidates: {
    element: HTMLDivElement;
    index: number;
    key: VirtualItem['key'];
    cached: number | undefined;
  }[] = [];
  if (subset !== undefined) {
    for (const element of subset) {
      if (!element.isConnected) continue;
      const index = instance.indexFromElement(element);
      if (index < 0 || index >= instance.options.count) continue;
      const key = instance.options.getItemKey(index);
      const domKey = element.dataset['rowKey'];
      if (domKey !== undefined && domKey !== String(key)) continue;
      candidates.push({ element, index, key, cached: instance.itemSizeCache.get(key) });
    }
  } else {
    for (const [key, element] of instance.elementsCache) {
      if (!element.isConnected) continue;
      const index = instance.indexFromElement(element);
      if (index < 0 || index >= instance.options.count || instance.options.getItemKey(index) !== key) continue;
      const domKey = element.dataset['rowKey'];
      if (domKey !== undefined && domKey !== String(key)) continue;
      const cached = instance.itemSizeCache.get(key);
      // In real browsers TanStack's native ResizeObserver already watches every
      // measured row; skip already-measured rows so only newly mounted unmeasured
      // or provisional rows are measured in a single batched pre-paint read pass.
      if (liveRo && cached !== undefined && !(provisional?.has(key) ?? false)) continue;
      candidates.push({ element, index, key, cached });
    }
  }
  if (candidates.length === 0) return false;
  if (scroll instanceof HTMLElement && scroll.clientHeight === 0) return false;
  const updates: { index: number; key: VirtualItem['key']; size: number }[] = [];
  for (const { element, index, key, cached } of candidates) {
    const size = readRowHeight(element);
    if (size <= 0) continue;
    const baseline = cached ?? instance.measurementsCache?.[index]?.size ?? instance.options.estimateSize(index);
    if (Math.abs(baseline - size) > 0.5) {
      updates.push({ index, key, size });
      continue;
    }
    // TanStack's `resizeItem` skips `itemSizeCache.set` when `delta === 0`;
    // record exact-estimate measurements directly so steady-state commits never
    // re-read layout or misclassify later expansions as `firstMeasure: true`.
    if (cached === undefined) {
      instance.itemSizeCache.set(key, size);
    }
    provisional?.delete(key);
  }
  if (updates.length > 0) {
    if (updates.length > 1) {
      updates.sort((left, right) => left.index - right.index);
      // Suppress intermediate `onChange` notifications and coalesce multiple
      // `scrollToFn` adjustments across newly mounted rows into at most ONE
      // merged scrollTop write + ONE height sync before paint.
      const savedOnChange = instance.options.onChange;
      const savedScrollToFn = instance.options.scrollToFn;
      let initialScrollOffset: number | undefined;
      let totalScrollAdjustments = 0;
      let lastScrollBehavior: ScrollBehavior | undefined;
      instance.options.onChange = () => {};
      instance.options.scrollToFn = (offset, scrollOptions) => {
        if (initialScrollOffset === undefined) {
          initialScrollOffset = offset;
        }
        totalScrollAdjustments += scrollOptions.adjustments ?? 0;
        if (scrollOptions.behavior !== undefined) {
          lastScrollBehavior = scrollOptions.behavior;
        }
      };
      try {
        for (const update of updates) {
          const prevOffset = instance.scrollOffset ?? 0;
          instance.resizeItem(update.index, update.size);
          if (!instance.itemSizeCache.has(update.key)) {
            instance.itemSizeCache.set(update.key, update.size);
          }
          provisional?.delete(update.key);
          if ((instance.scrollOffset ?? 0) !== prevOffset) {
            // Rebuild cached measurement starts so subsequent rows compare
            // against the adjusted scrollOffset.
            instance.getTotalSize();
          }
        }
      } finally {
        if (savedOnChange !== undefined) {
          instance.options.onChange = savedOnChange;
        } else {
          delete (instance.options as { onChange?: unknown }).onChange;
        }
        if (savedScrollToFn !== undefined) {
          instance.options.scrollToFn = savedScrollToFn;
        } else {
          delete (instance.options as { scrollToFn?: unknown }).scrollToFn;
        }
      }
      if (initialScrollOffset !== undefined && Math.abs(totalScrollAdjustments) > 0.5) {
        savedScrollToFn?.(
          initialScrollOffset,
          { adjustments: totalScrollAdjustments, behavior: lastScrollBehavior },
          instance,
        );
      }
      savedOnChange?.(instance, false);
    } else {
      const only = updates[0]!;
      instance.resizeItem(only.index, only.size);
      if (!instance.itemSizeCache.has(only.key)) {
        instance.itemSizeCache.set(only.key, only.size);
      }
      provisional?.delete(only.key);
    }
  }
  return updates.length > 0;
}
