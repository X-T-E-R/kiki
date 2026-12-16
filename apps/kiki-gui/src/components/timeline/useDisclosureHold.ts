/**
 * Screen-Y locking for clicked transcript disclosure triggers (`DisclosureHold`).
 *
 * Adapted from Paseo's `disclosure.tsx` / `strategy-web.tsx` `holdRow` pattern.
 * When a reader toggles any disclosure inside `[data-transcript-scroll]`
 * (Worked fold, tool card, thinking block, diff/output toggle, `<details>/<summary>`),
 * we capture the trigger element's pre-toggle screen Y in `onClickCapture` and
 * compensate `scrollTop` inside `holdProgrammaticScroll('resize')` across the
 * resulting layout commit and settle frames so the clicked control stays pinned
 * within <= 1px of its original viewport Y.
 *
 * Invariants:
 * - Aborts immediately on any real user scroll gesture (`wheel`, `touch`, `key`,
 *   scrollbar `pointer`, user `scroll`, or explicit `command`), AND if `scrollTop`
 *   moved externally before our own scroll listener ran (preventing fights with
 *   gesture-less scrollbar drags or programmatic anchor jumps).
 * - Aborts immediately when another disclosure is clicked, the session/agent scope
 *   switches, or the enclosing `data-row-key` changes.
 * - Handles replaced triggers cleanly: collapsing a long user message (`Show less`
 *   -> `……`) re-resolves the replacement `[data-collapsible-toggle]` in the same
 *   row; one-way expansions (`……` -> full text, `[data-diff-expand]`) pin the
 *   enclosing row's pre-click top so newly revealed content grows downward.
 * - Clamps cleanly at `[0, maxScroll]` without oscillating when scroll bounds do
 *   not allow full compensation.
 * - Enforces a strict `DISCLOSURE_HOLD_MAX_MS` deadline before every write and
 *   via an independent fallback timer, and settles after 2 consecutive clean rAFs.
 */

import { useCallback, useLayoutEffect, useMemo, useRef, type RefObject } from 'react';

import { cssZoomFactor } from '../../lib/uiZoom';
import type { TranscriptVirtualizer } from '../transcriptVirtualizer';
import { TIMELINE_BOTTOM_LANDING_PX, type TimelineNavigation, type TimelineViewport } from './timelineViewport';

export const DISCLOSURE_HOLD_MAX_MS = 250;
export const DISCLOSURE_SETTLE_FRAMES = 2;
export const DISCLOSURE_DRIFT_EPSILON_PX = 0.5;
const DISCLOSURE_CLAMP_EPSILON_PX = 0.25;
const DISCLOSURE_EXTERNAL_SCROLL_EPSILON_PX = 1;

export const DISCLOSURE_TRIGGER_SELECTOR =
  '[data-activity-toggle], button[aria-expanded], [role="button"][aria-expanded], [data-collapsible-toggle], [data-diff-expand], [data-table-view-toggle], summary';

/**
 * Resolve the inline disclosure trigger element for a click inside the
 * transcript scroll container, ignoring floating menu/popover triggers.
 */
export function findDisclosureTrigger(
  target: EventTarget | null,
  scrollRoot: HTMLElement | null,
): HTMLElement | null {
  if (!(target instanceof Element) || scrollRoot === null) return null;
  const trigger = target.closest<HTMLElement>(DISCLOSURE_TRIGGER_SELECTOR);
  if (trigger === null || !scrollRoot.contains(trigger)) return null;
  if (
    trigger.hasAttribute('aria-haspopup') ||
    trigger.hasAttribute('data-agent-open') ||
    trigger.hasAttribute('data-activity-open') ||
    trigger.closest('[data-row-actions]') !== null
  ) {
    return null;
  }
  return trigger;
}

interface ActiveDisclosureHold {
  readonly triggerEl: HTMLElement;
  readonly rowEl: HTMLElement | null;
  readonly rowKey: string | null;
  readonly screenY: number;
  readonly rowScreenY: number | null;
  readonly isCollapseSwap: boolean;
  readonly startedAt: number;
  expectedScrollTop: number;
  lastScrollHeight: number;
  settledFrames: number;
  rafId: number | null;
  deadlineTimer: ReturnType<typeof setTimeout> | null;
}

export interface UseDisclosureHoldOptions {
  readonly scrollElement: HTMLDivElement | null;
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly viewportRef: RefObject<TimelineViewport | null>;
  readonly virtualizerRef: RefObject<TranscriptVirtualizer | null>;
  readonly syncContentHeight: (instance?: TranscriptVirtualizer | null) => number;
  readonly onSettled?: () => void;
  readonly scopeKey: string;
}

export interface DisclosureHoldHandle {
  /** Begin holding `triggerEl`'s pre-toggle screen Y across layout commit & settle frames. */
  readonly begin: (triggerEl: HTMLElement) => void;
  /** Synchronously reconcile `scrollTop` if a hold is active; returns layout delta applied. */
  readonly reconcile: () => number;
  /** Immediately abort any active disclosure hold and cancel its pending rAF/timer. */
  readonly cancel: () => void;
  /** True while a disclosure hold is actively locking a trigger element. */
  readonly isActive: () => boolean;
}

function readTriggerRowKey(element: HTMLElement): string | null {
  return element.closest<HTMLElement>('[data-row-key]')?.dataset['rowKey'] ?? null;
}

function resolveHoldAnchor(
  active: ActiveDisclosureHold,
  scroll: HTMLElement | null,
): { readonly el: HTMLElement; readonly targetScreenY: number } | null {
  if (scroll === null || !scroll.isConnected || scroll.clientHeight <= 0) return null;
  if (active.triggerEl.isConnected && scroll.contains(active.triggerEl)) {
    if (active.rowKey !== null && readTriggerRowKey(active.triggerEl) !== active.rowKey) {
      return null;
    }
    return { el: active.triggerEl, targetScreenY: active.screenY };
  }
  // Original trigger unmounted (e.g. long user message swapping `Show less` <-> `……`,
  // or one-way `[data-diff-expand]` unmounting after revealing all lines).
  if (active.rowEl === null || !active.rowEl.isConnected || !scroll.contains(active.rowEl)) {
    return null;
  }
  if (active.rowKey !== null && active.rowEl.dataset['rowKey'] !== active.rowKey) {
    return null;
  }
  if (active.isCollapseSwap) {
    const replacement = active.rowEl.querySelector<HTMLElement>('[data-collapsible-toggle]');
    if (replacement !== null && replacement.isConnected) {
      return { el: replacement, targetScreenY: active.screenY };
    }
  }
  if (active.rowScreenY !== null) {
    return { el: active.rowEl, targetScreenY: active.rowScreenY };
  }
  return null;
}

function isCancellingNavigation(nav: TimelineNavigation): boolean {
  if (
    nav.source === 'wheel' ||
    nav.source === 'touch' ||
    nav.source === 'key' ||
    nav.source === 'command' ||
    (nav.source === 'pointer' && nav.onScrollbar)
  ) {
    return true;
  }
  return (
    nav.source === 'scroll' &&
    !nav.programmatic &&
    !nav.clamped &&
    !nav.contentGrew &&
    !nav.viewportResized &&
    nav.direction !== 'none'
  );
}

function isShrinkClamped(active: ActiveDisclosureHold, scroll: HTMLElement): boolean {
  const maxScroll = Math.max(0, scroll.scrollHeight - scroll.clientHeight);
  return (
    scroll.scrollHeight < active.lastScrollHeight - 0.5 &&
    scroll.scrollTop < active.expectedScrollTop - 0.5 &&
    scroll.scrollTop >= maxScroll - TIMELINE_BOTTOM_LANDING_PX
  );
}

export function useDisclosureHold(options: UseDisclosureHoldOptions): DisclosureHoldHandle {
  const {
    scrollElement,
    scrollRef,
    viewportRef,
    virtualizerRef,
    syncContentHeight,
    scopeKey,
  } = options;

  const callbacksRef = useRef(options);
  callbacksRef.current = options;

  const activeRef = useRef<ActiveDisclosureHold | null>(null);

  const cancel = useCallback(() => {
    const active = activeRef.current;
    if (active === null) return;
    if (active.rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(active.rafId);
    }
    if (active.deadlineTimer !== null) {
      clearTimeout(active.deadlineTimer);
    }
    activeRef.current = null;
  }, []);

  const finishSettled = useCallback(() => {
    if (activeRef.current === null) return;
    cancel();
    callbacksRef.current.onSettled?.();
  }, [cancel]);

  const isActive = useCallback((): boolean => activeRef.current !== null, []);

  const reconcile = useCallback((): number => {
    const active = activeRef.current;
    if (active === null) return 0;
    // Enforce hard deadline before any DOM write, even on synchronous virtualizer paths.
    if (Date.now() - active.startedAt >= DISCLOSURE_HOLD_MAX_MS) {
      finishSettled();
      return 0;
    }
    const scroll = scrollRef.current;
    const resolved = resolveHoldAnchor(active, scroll);
    if (resolved === null || scroll === null) {
      cancel();
      return 0;
    }
    const viewport = viewportRef.current;
    // Guard against external scroll movement (e.g. gesture-less scrollbar drag or
    // another listener firing before TimelineViewport's scroll listener cancels us).
    if (Math.abs(scroll.scrollTop - active.expectedScrollTop) > DISCLOSURE_EXTERNAL_SCROLL_EPSILON_PX) {
      if (viewport?.isProgrammaticScrollActive() === true || isShrinkClamped(active, scroll)) {
        active.expectedScrollTop = scroll.scrollTop;
        active.lastScrollHeight = scroll.scrollHeight;
      } else {
        cancel();
        return 0;
      }
    }
    const nextTop = resolved.el.getBoundingClientRect().top;
    const deltaScreen = nextTop - resolved.targetScreenY;
    if (Math.abs(deltaScreen) < DISCLOSURE_DRIFT_EPSILON_PX) {
      active.lastScrollHeight = scroll.scrollHeight;
      return 0;
    }
    const zoom = cssZoomFactor();
    const deltaLayout = deltaScreen / zoom;
    const virtualizer = virtualizerRef.current;
    const releaseHold = viewport?.holdProgrammaticScroll('resize');
    try {
      syncContentHeight(virtualizer);
      const maxScroll = Math.max(0, scroll.scrollHeight - scroll.clientHeight);
      const currentTop = scroll.scrollTop;
      const targetTop = Math.max(0, Math.min(maxScroll, currentTop + deltaLayout));
      if (Math.abs(targetTop - currentTop) < DISCLOSURE_CLAMP_EPSILON_PX) {
        active.expectedScrollTop = scroll.scrollTop;
        active.lastScrollHeight = scroll.scrollHeight;
        return 0;
      }
      scroll.scrollTop = targetTop;
      viewport?.recordProgrammaticWrite('resize');
      if (virtualizer !== null) {
        virtualizer.scrollOffset = scroll.scrollTop;
      }
      active.expectedScrollTop = scroll.scrollTop;
      active.lastScrollHeight = scroll.scrollHeight;
      active.settledFrames = 0;
      return scroll.scrollTop - currentTop;
    } finally {
      releaseHold?.();
    }
  }, [cancel, finishSettled, scrollRef, syncContentHeight, viewportRef, virtualizerRef]);

  const scheduleFrame = useCallback((active: ActiveDisclosureHold) => {
    if (typeof requestAnimationFrame !== 'function') return;
    active.rafId = requestAnimationFrame(() => {
      if (activeRef.current !== active) return;
      active.rafId = null;
      // Check expiry BEFORE reconciling so a stalled frame never applies a stale write.
      if (Date.now() - active.startedAt >= DISCLOSURE_HOLD_MAX_MS) {
        finishSettled();
        return;
      }
      const scroll = scrollRef.current;
      if (resolveHoldAnchor(active, scroll) === null) {
        cancel();
        return;
      }
      const applied = reconcile();
      if (activeRef.current !== active) return;
      if (Math.abs(applied) >= DISCLOSURE_CLAMP_EPSILON_PX) {
        active.settledFrames = 0;
      } else {
        // Either drift is already within tolerance (< 0.5px) or scrollTop hit
        // a hard [0, maxScroll] clamp bound and cannot move further.
        active.settledFrames += 1;
      }
      if (active.settledFrames >= DISCLOSURE_SETTLE_FRAMES) {
        finishSettled();
        return;
      }
      scheduleFrame(active);
    });
  }, [cancel, finishSettled, reconcile, scrollRef]);

  const begin = useCallback((triggerEl: HTMLElement) => {
    cancel();
    const scroll = scrollRef.current;
    if (
      scroll === null ||
      !scroll.isConnected ||
      scroll.clientHeight <= 0 ||
      !triggerEl.isConnected ||
      !scroll.contains(triggerEl)
    ) {
      return;
    }
    const rowEl = triggerEl.closest<HTMLElement>('[data-row-key]');
    // Clear any stale virtualizer clamped-adjustment carry-over from prior
    // bottom-pinned measurement before the clicked row expands `scrollHeight`.
    const virtualizer = virtualizerRef.current;
    if (virtualizer !== null) {
      const releaseHold = viewportRef.current?.holdProgrammaticScroll('navigation');
      try {
        virtualizer.scrollToOffset(scroll.scrollTop, { align: 'start', behavior: 'auto' });
      } finally {
        releaseHold?.();
      }
    }
    let active!: ActiveDisclosureHold;
    const deadlineTimer = setTimeout(() => {
      if (activeRef.current === active) {
        finishSettled();
      }
    }, DISCLOSURE_HOLD_MAX_MS);
    active = {
      triggerEl,
      rowEl,
      rowKey: rowEl?.dataset['rowKey'] ?? null,
      screenY: triggerEl.getBoundingClientRect().top,
      rowScreenY: rowEl === null ? null : rowEl.getBoundingClientRect().top,
      isCollapseSwap: triggerEl.matches('[data-collapsible-toggle][aria-expanded="true"]'),
      startedAt: Date.now(),
      expectedScrollTop: scroll.scrollTop,
      lastScrollHeight: scroll.scrollHeight,
      settledFrames: 0,
      rafId: null,
      deadlineTimer,
    };
    activeRef.current = active;
    scheduleFrame(active);
  }, [cancel, finishSettled, scheduleFrame, scrollRef]);

  // Cancel any active hold on session/agent switch, scroll-container remount,
  // unmount, or real user scroll gestures reported by the shared viewport bus.
  useLayoutEffect(() => {
    cancel();
    const viewport = viewportRef.current;
    if (viewport === null) return () => { cancel(); };
    const unsub = viewport.subscribe((nav) => {
      const active = activeRef.current;
      if (active === null) return;
      if (isCancellingNavigation(nav)) {
        cancel();
        return;
      }
      if (nav.source === 'scroll' && (nav.programmatic || nav.clamped)) {
        active.expectedScrollTop = nav.top;
        active.lastScrollHeight = nav.scrollHeight;
      }
    });
    return () => {
      unsub();
      cancel();
    };
  }, [scrollElement, scopeKey, viewportRef, cancel]);

  return useMemo(() => ({
    begin,
    reconcile,
    cancel,
    isActive,
  }), [begin, reconcile, cancel, isActive]);
}
