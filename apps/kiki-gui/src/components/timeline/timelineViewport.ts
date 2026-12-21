/**
 * Single DOM viewport input bus and 2-state follow FSM for the transcript.
 *
 * Adapted from T3 Code's `timelineViewport.ts` (MIT) and Pi Desktop's
 * `useTranscriptScroll.ts` post-write `scrollTop` capture (MIT).
 *
 * Invariants:
 * - One set of DOM listeners + one viewport ResizeObserver per scroll node.
 * - Real upward user input releases follow synchronously; horizontal/zoom wheel,
 *   editable/consumed keys, and gestures consumed by nested scrollers are ignored.
 * - Programmatic writes, content growth, viewport resizes, and layout clamps
 *   NEVER release or re-arm follow.
 * - Follow re-arms ONLY via explicit `followEnd` (Latest command) or a genuine
 *   downward reader scroll landing within `TIMELINE_BOTTOM_LANDING_PX` after
 *   first leaving the `TIMELINE_END_BAND_PX` end band.
 * - Hidden/unlaid-out boxes (`clientHeight === 0`) are never sampled into
 *   observed geometry or saved scroll baselines.
 */

export const TIMELINE_END_BAND_PX = 80;
export const TIMELINE_BOTTOM_LANDING_PX = 2;

export type TimelineScrollDirection = 'up' | 'down';

export type ProgrammaticScrollCause = 'navigation' | 'resize';

export interface TimelineScrollNavigation {
  readonly source: 'scroll';
  readonly direction: TimelineScrollDirection | 'none';
  readonly top: number;
  readonly prevTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly distanceFromEnd: number;
  readonly programmatic: boolean;
  readonly programmaticCause?: ProgrammaticScrollCause;
  readonly clamped: boolean;
  readonly contentGrew: boolean;
  readonly viewportResized: boolean;
}

export type TimelineNavigation =
  | { readonly source: 'wheel'; readonly direction: TimelineScrollDirection }
  | { readonly source: 'touch'; readonly direction: TimelineScrollDirection }
  | { readonly source: 'pointer'; readonly direction: TimelineScrollDirection; readonly onScrollbar: boolean }
  | { readonly source: 'key'; readonly key: string; readonly direction: TimelineScrollDirection }
  | TimelineScrollNavigation
  | { readonly source: 'command'; readonly releasesFollow: boolean };

export interface TimelineViewportResize {
  readonly prevHeight: number;
  readonly nextHeight: number;
  readonly prevWidth: number;
  readonly nextWidth: number;
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly movedManually: boolean;
  readonly clamped: boolean;
}

export interface TimelineViewportRect {
  readonly width: number;
  readonly height: number;
}

export interface TimelineViewport {
  readonly scrollNode: HTMLElement;
  /** Subscribe to every normalized navigation event on this scroll container. */
  subscribe(listener: (navigation: TimelineNavigation) => void): () => void;
  /** Subscribe to viewport height or width changes observed on this scroll container. */
  subscribeResize(listener: (resize: TimelineViewportResize) => void): () => void;
  /** Subscribe to viewport box dimensions from this container's single ResizeObserver. */
  subscribeRect(listener: (rect: TimelineViewportRect) => void): () => void;
  /** Emit a programmatic UI command (locate, disclosure, Latest jump). */
  navigate(options: { readonly releasesFollow: boolean }): void;
  /**
   * Ref-counted idempotent hold marking our own programmatic scrolling so
   * resulting `scroll` events are never misclassified as user movement.
   */
  holdProgrammaticScroll(cause?: ProgrammaticScrollCause): () => void;
  /**
   * Capture actual post-write `scrollNode.scrollTop` and geometry.
   * Under fractional DPR, browsers may land a fraction of a pixel away from
   * the requested offset; recording the actual reached value ensures the
   * subsequent async `scroll` event matches it.
   */
  recordProgrammaticWrite(cause?: ProgrammaticScrollCause): void;
  /** True while one or more programmatic scroll holds are active. */
  isProgrammaticScrollActive(): boolean;
  /** True when `scrollTop` matches the latest programmatic resize-adjustment write. */
  isAtProgrammaticResizeOffset(scrollTop: number): boolean;
  /** Pure-JS check (zero layout read) for whether a programmatic resize offset is pending. */
  hasPendingProgrammaticResize?(): boolean;
  /** Latest ResizeObserver-cached viewport clientHeight (0 when unmeasured/hidden, zero DOM read). */
  getCachedClientHeight?(): number;
  /** Monotonic generation counter incremented only by real user scroll/navigation intent. */
  getIntentId(): number;
  /** True when the scroll box currently has scrollable content overflowing the viewport. */
  readonly contentScrollsUp: () => boolean;
  /** Broadcast that follow mode just transitioned from `following` to `released`. */
  followReleased(): void;
  onFollowReleased(listener: () => void): () => void;
  dispose(): void;
}

/**
 * Pure 2-state follow machine.
 * - `following`: viewport tracks the live end.
 * - `released`: reader owns the viewport; `atEnd` remembers whether the reader
 *   released while still inside the 80px end band so staying there never
 *   accidentally re-arms follow before genuinely leaving and returning.
 */
export type TimelineFollow =
  | { readonly mode: 'following' }
  | { readonly mode: 'released'; readonly atEnd: boolean };

export type TimelineFollowEvent =
  | { readonly type: 'navigated' }
  | { readonly type: 'followEnd' }
  | { readonly type: 'reachedEnd' }
  | { readonly type: 'leftEnd' };

export const FOLLOWING: TimelineFollow = { mode: 'following' };

export function initialTimelineFollow(followEnd: boolean): TimelineFollow {
  return followEnd ? FOLLOWING : { mode: 'released', atEnd: false };
}

export function transitionTimelineFollow(
  state: TimelineFollow,
  event: TimelineFollowEvent,
): TimelineFollow {
  switch (event.type) {
    case 'navigated':
      return state.mode === 'released' ? state : { mode: 'released', atEnd: true };
    case 'followEnd':
      return FOLLOWING;
    case 'reachedEnd':
      return state.mode === 'released' && !state.atEnd ? FOLLOWING : state;
    case 'leftEnd':
      return state.mode === 'released' && state.atEnd ? { mode: 'released', atEnd: false } : state;
  }
}

/**
 * Pure reducer step mapping a normalized `TimelineNavigation` event onto the
 * 2-state `TimelineFollow` machine.
 */
export function applyNavigationToFollow(
  state: TimelineFollow,
  navigation: TimelineNavigation,
  contentScrollsUp: () => boolean,
): TimelineFollow {
  switch (navigation.source) {
    case 'wheel':
    case 'touch':
    case 'key':
      return navigation.direction === 'up' && contentScrollsUp()
        ? transitionTimelineFollow(state, { type: 'navigated' })
        : state;
    case 'pointer':
      return navigation.onScrollbar && navigation.direction === 'up' && contentScrollsUp()
        ? transitionTimelineFollow(state, { type: 'navigated' })
        : state;
    case 'command':
      return navigation.releasesFollow
        ? transitionTimelineFollow(state, { type: 'navigated' })
        : state;
    case 'scroll': {
      if (
        navigation.programmatic ||
        navigation.clamped ||
        navigation.contentGrew ||
        navigation.viewportResized
      ) {
        return state;
      }
      if (navigation.direction === 'up' && navigation.distanceFromEnd > TIMELINE_BOTTOM_LANDING_PX) {
        let next = transitionTimelineFollow(state, { type: 'navigated' });
        if (navigation.distanceFromEnd > TIMELINE_END_BAND_PX) {
          next = transitionTimelineFollow(next, { type: 'leftEnd' });
        }
        return next;
      }
      if (navigation.distanceFromEnd > TIMELINE_END_BAND_PX) {
        return transitionTimelineFollow(state, { type: 'leftEnd' });
      }
      if (navigation.direction === 'down' && navigation.distanceFromEnd <= TIMELINE_BOTTOM_LANDING_PX) {
        return transitionTimelineFollow(state, { type: 'reachedEnd' });
      }
      return state;
    }
  }
}

const UP_KEYS: ReadonlySet<string> = new Set(['ArrowUp', 'PageUp', 'Home']);
const DOWN_KEYS: ReadonlySet<string> = new Set(['ArrowDown', 'PageDown', 'End']);
const EDITABLE_SELECTOR = 'input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="textbox"]';
const INTERACTIVE_SPACE_SELECTOR = 'button, a, summary, [role="button"], [role="checkbox"], [role="switch"], [role="menuitem"]';

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || target.closest(EDITABLE_SELECTOR) !== null;
}

/**
 * Returns true when a vertical gesture targeting `target` belongs to `timeline`
 * rather than a nested scrollable descendant (code block, table, expanded dock).
 */
export function isTimelineScrollTarget(
  target: EventTarget | null,
  timeline: HTMLElement,
  deltaY: number,
): boolean {
  if (!(target instanceof Element) || !timeline.contains(target) || deltaY === 0) return false;
  const view = timeline.ownerDocument.defaultView;
  if (view === null || typeof view.getComputedStyle !== 'function') return true;
  for (
    let element: Element | null = target;
    element !== null && element !== timeline;
    element = element.parentElement
  ) {
    const style = view.getComputedStyle(element);
    if (style.overflowY !== 'auto' && style.overflowY !== 'scroll') continue;
    const maxScroll = element.scrollHeight - element.clientHeight;
    if (maxScroll <= 1) {
      if (style.overscrollBehaviorY === 'contain' || style.overscrollBehaviorY === 'none') {
        return false;
      }
      continue;
    }
    const canScroll = deltaY < 0
      ? element.scrollTop > 0.5
      : element.scrollTop < maxScroll - 0.5;
    if (
      canScroll ||
      style.overscrollBehaviorY === 'contain' ||
      style.overscrollBehaviorY === 'none'
    ) {
      return false;
    }
  }
  return true;
}

function isJsdomEnvironment(scrollNode: HTMLElement): boolean {
  const ua = scrollNode.ownerDocument.defaultView?.navigator?.userAgent
    ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
  return /jsdom/i.test(ua);
}

/**
 * Attach the single viewport input bus and viewport ResizeObserver to a
 * mounted transcript scroll container.
 */
export function attachTimelineViewport(scrollNode: HTMLElement): TimelineViewport {
  const listeners = new Set<(navigation: TimelineNavigation) => void>();
  const resizeListeners = new Set<(resize: TimelineViewportResize) => void>();
  const rectListeners = new Set<(rect: TimelineViewportRect) => void>();
  const followReleasedListeners = new Set<() => void>();

  const hasNativeRo =
    typeof ResizeObserver === 'function' && !isJsdomEnvironment(scrollNode);

  let disposed = false;
  let programmaticHolds = 0;
  let lastProgrammaticTop: number | null = null;
  let lastProgrammaticCause: ProgrammaticScrollCause = 'navigation';
  let lastObservedTop = hasNativeRo ? 0 : scrollNode.scrollTop;
  let lastObservedHeight = hasNativeRo ? 0 : scrollNode.scrollHeight;
  let lastObservedClientHeight = hasNativeRo ? 0 : scrollNode.clientHeight;
  let lastObservedClientWidth = hasNativeRo ? 0 : scrollNode.clientWidth;
  let hasObservedGeometry = !hasNativeRo && scrollNode.clientHeight > 0;
  let viewportHeight = hasNativeRo ? 0 : scrollNode.clientHeight;
  let viewportWidth = hasNativeRo ? 0 : scrollNode.clientWidth;
  let intentId = 0;
  let recentUserInput = false;

  let lastTouchY: number | undefined;
  let lastPointerY: number | undefined;
  let scrollbarPointerActive = false;

  const markUserIntent = () => {
    intentId += 1;
    recentUserInput = true;
  };

  const emit = (navigation: TimelineNavigation) => {
    if (disposed) return;
    for (const listener of listeners) listener(navigation);
  };

  const sampleActualGeometry = (markProgrammatic: boolean) => {
    if (!scrollNode.isConnected) return;
    const clientHeight = scrollNode.clientHeight;
    if (clientHeight <= 0) return;
    const actualTop = scrollNode.scrollTop;
    const scrollHeight = scrollNode.scrollHeight;
    const clientWidth = scrollNode.clientWidth;
    if (markProgrammatic) {
      lastProgrammaticTop = actualTop;
      recentUserInput = false;
    }
    lastObservedTop = actualTop;
    lastObservedHeight = scrollHeight;
    lastObservedClientHeight = clientHeight;
    if (clientWidth > 0) lastObservedClientWidth = clientWidth;
    hasObservedGeometry = true;
    if (viewportHeight === 0) viewportHeight = clientHeight;
    if (viewportWidth === 0 && clientWidth > 0) viewportWidth = clientWidth;
  };

  const contentScrollsUp = (): boolean => {
    if (!scrollNode.isConnected || scrollNode.clientHeight <= 0) return false;
    return scrollNode.scrollHeight - scrollNode.clientHeight > 1;
  };

  const handleWheel = (event: WheelEvent) => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.deltaY === 0) return;
    if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
    if (!isTimelineScrollTarget(event.target, scrollNode, event.deltaY)) return;
    markUserIntent();
    emit({ source: 'wheel', direction: event.deltaY < 0 ? 'up' : 'down' });
  };

  const handleTouchStart = (event: TouchEvent) => {
    lastTouchY = event.touches[0]?.clientY;
  };

  const handleTouchMove = (event: TouchEvent) => {
    const nextY = event.touches[0]?.clientY;
    if (lastTouchY !== undefined && nextY !== undefined && nextY !== lastTouchY) {
      const direction: TimelineScrollDirection = nextY > lastTouchY ? 'up' : 'down';
      const deltaY = direction === 'up' ? -1 : 1;
      if (isTimelineScrollTarget(event.target, scrollNode, deltaY)) {
        markUserIntent();
        emit({ source: 'touch', direction });
      }
    }
    lastTouchY = nextY;
  };

  const handleTouchEnd = () => {
    lastTouchY = undefined;
  };

  const handlePointerDown = (event: PointerEvent) => {
    const clientWidth = scrollNode.clientWidth;
    const onScrollbar = clientWidth > 0
      ? event.offsetX >= clientWidth - 20
      : event.target === scrollNode;
    scrollbarPointerActive = onScrollbar;
    lastPointerY = onScrollbar ? event.clientY : undefined;
    if (onScrollbar) {
      markUserIntent();
      if (contentScrollsUp()) {
        const distanceFromEnd = Math.max(
          0,
          scrollNode.scrollHeight - scrollNode.clientHeight - scrollNode.scrollTop,
        );
        if (distanceFromEnd <= TIMELINE_BOTTOM_LANDING_PX) {
          emit({ source: 'pointer', direction: 'up', onScrollbar: true });
        }
      }
    }
  };

  const handlePointerMove = (event: PointerEvent) => {
    if (lastPointerY === undefined || event.buttons === 0 || event.clientY === lastPointerY) return;
    const direction: TimelineScrollDirection = event.clientY < lastPointerY ? 'up' : 'down';
    lastPointerY = event.clientY;
    markUserIntent();
    emit({ source: 'pointer', direction, onScrollbar: true });
  };

  const handlePointerUp = () => {
    scrollbarPointerActive = false;
    lastPointerY = undefined;
  };

  const handleKeyDown = (event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      isEditableTarget(event.target)
    ) {
      return;
    }
    let direction: TimelineScrollDirection | null = null;
    if (
      event.key === ' ' &&
      !(event.target instanceof Element && event.target.closest(INTERACTIVE_SPACE_SELECTOR) !== null)
    ) {
      direction = event.shiftKey ? 'up' : 'down';
    } else if (!event.shiftKey && UP_KEYS.has(event.key)) {
      direction = 'up';
    } else if (!event.shiftKey && DOWN_KEYS.has(event.key)) {
      direction = 'down';
    }
    if (direction === null) return;
    if (!isTimelineScrollTarget(event.target, scrollNode, direction === 'up' ? -1 : 1)) return;
    markUserIntent();
    emit({ source: 'key', key: event.key, direction });
  };

  const handleScroll = () => {
    if (!scrollNode.isConnected) return;
    const clientHeight = hasNativeRo && viewportHeight > 0 ? viewportHeight : scrollNode.clientHeight;
    // Never sample a hidden/collapsed scroll box (content-visibility/display:none reports 0).
    if (clientHeight <= 0) return;
    const clientWidth = hasNativeRo && viewportWidth > 0 ? viewportWidth : scrollNode.clientWidth;
    const top = scrollNode.scrollTop;
    const scrollHeight = scrollNode.scrollHeight;
    const maxScroll = Math.max(0, scrollHeight - clientHeight);
    const distanceFromEnd = Math.max(0, maxScroll - top);

    const prevTop = hasObservedGeometry ? lastObservedTop : top;
    const prevHeight = hasObservedGeometry ? lastObservedHeight : scrollHeight;
    const prevClientHeight = hasObservedGeometry ? lastObservedClientHeight : clientHeight;
    const prevClientWidth = hasObservedGeometry && lastObservedClientWidth > 0 ? lastObservedClientWidth : clientWidth;
    const prevMax = Math.max(0, prevHeight - prevClientHeight);

    const matchedProgrammaticWrite =
      lastProgrammaticTop !== null && Math.abs(top - lastProgrammaticTop) <= 1;
    const programmatic = programmaticHolds > 0 || matchedProgrammaticWrite;
    const programmaticCause = programmatic ? lastProgrammaticCause : undefined;
    if (programmaticHolds === 0 && lastProgrammaticTop !== null) {
      lastProgrammaticTop = null;
    }

    const viewportGrew = hasObservedGeometry && clientHeight > prevClientHeight + 0.5;
    const widthShifted =
      hasObservedGeometry &&
      clientWidth > 0 &&
      prevClientWidth > 0 &&
      Math.abs(clientWidth - prevClientWidth) > 0.5;
    const clampedByBounds =
      !scrollbarPointerActive &&
      hasObservedGeometry &&
      maxScroll < prevMax - 0.5 &&
      top < prevTop - 0.5 &&
      top >= maxScroll - (viewportGrew ? TIMELINE_END_BAND_PX : TIMELINE_BOTTOM_LANDING_PX);
    const clampedByWidthReflow =
      !scrollbarPointerActive &&
      !recentUserInput &&
      widthShifted &&
      top < prevTop - 0.5;
    const clamped = clampedByBounds || clampedByWidthReflow;

    const contentGrew =
      hasObservedGeometry &&
      scrollHeight > prevHeight + 0.5 &&
      Math.abs(top - prevTop) <= 1;

    const viewportResized =
      hasObservedGeometry &&
      (Math.abs(clientHeight - prevClientHeight) > 0.5 || widthShifted) &&
      Math.abs(top - prevTop) <= 1;

    const direction: TimelineScrollDirection | 'none' =
      top < prevTop - 1
        ? 'up'
        : top > prevTop + 0.5
          ? 'down'
          : 'none';

    if (!programmatic && !clamped && direction !== 'none') {
      intentId += 1;
    }
    if (!scrollbarPointerActive) {
      recentUserInput = false;
    }

    lastObservedTop = top;
    lastObservedHeight = scrollHeight;
    lastObservedClientHeight = clientHeight;
    if (clientWidth > 0) lastObservedClientWidth = clientWidth;
    hasObservedGeometry = true;
    if (viewportHeight === 0) viewportHeight = clientHeight;
    if (viewportWidth === 0 && clientWidth > 0) viewportWidth = clientWidth;

    emit({
      source: 'scroll',
      direction,
      top,
      prevTop,
      scrollHeight,
      clientHeight,
      distanceFromEnd,
      programmatic,
      programmaticCause,
      clamped,
      contentGrew,
      viewportResized,
    });
  };

  const viewportObserver = typeof ResizeObserver === 'undefined'
    ? undefined
    : new ResizeObserver((entries) => {
      if (disposed || !scrollNode.isConnected) return;
      const entryRect = Array.isArray(entries) ? entries[0]?.contentRect : undefined;
      const entryHeight = entryRect?.height;
      const entryWidth = entryRect?.width;
      const nextHeight = (entryHeight !== undefined && entryHeight > 0 ? entryHeight : undefined)
        ?? scrollNode.clientHeight;
      const nextWidth = (entryWidth !== undefined && entryWidth > 0 ? entryWidth : undefined)
        ?? scrollNode.clientWidth;
      if (nextHeight <= 0) {
        viewportHeight = 0;
        viewportWidth = 0;
        return;
      }
      if (viewportHeight === 0) {
        viewportHeight = nextHeight;
        if (nextWidth > 0) viewportWidth = nextWidth;
        const initialRect: TimelineViewportRect = { width: nextWidth, height: nextHeight };
        for (const listener of rectListeners) listener(initialRect);
        const currentTop = scrollNode.scrollTop;
        const currentScrollHeight = scrollNode.scrollHeight;
        lastObservedClientHeight = nextHeight;
        lastObservedTop = currentTop;
        lastObservedHeight = currentScrollHeight;
        hasObservedGeometry = true;
        if (currentScrollHeight - nextHeight - currentTop > 0.5) {
          const initialPayload: TimelineViewportResize = {
            prevHeight: nextHeight,
            nextHeight,
            prevWidth: nextWidth,
            nextWidth,
            scrollTop: currentTop,
            scrollHeight: currentScrollHeight,
            movedManually: false,
            clamped: false,
          };
          for (const listener of resizeListeners) listener(initialPayload);
          if (scrollNode.isConnected && scrollNode.clientHeight > 0) {
            lastObservedTop = scrollNode.scrollTop;
            lastObservedHeight = scrollNode.scrollHeight;
            lastObservedClientHeight = scrollNode.clientHeight;
          }
        }
        return;
      }
      const heightChanged = Math.abs(nextHeight - viewportHeight) > 0.5;
      const widthChanged =
        nextWidth > 0 &&
        viewportWidth > 0 &&
        Math.abs(nextWidth - viewportWidth) > 0.5;
      if (!heightChanged && !widthChanged) {
        if (viewportWidth === 0 && nextWidth > 0) {
          viewportWidth = nextWidth;
          for (const listener of rectListeners) listener({ width: nextWidth, height: nextHeight });
        }
        return;
      }
      const prevHeight = viewportHeight;
      const prevWidth = viewportWidth > 0 ? viewportWidth : nextWidth;
      viewportHeight = nextHeight;
      if (nextWidth > 0) viewportWidth = nextWidth;
      const updatedRect: TimelineViewportRect = { width: nextWidth, height: nextHeight };
      for (const listener of rectListeners) listener(updatedRect);

      const currentTop = scrollNode.scrollTop;
      const currentScrollHeight = scrollNode.scrollHeight;
      const prevMax = Math.max(0, (hasObservedGeometry ? lastObservedHeight : currentScrollHeight) - prevHeight);
      const nextMax = Math.max(0, currentScrollHeight - nextHeight);
      const isProg =
        programmaticHolds > 0 ||
        (lastProgrammaticTop !== null && Math.abs(currentTop - lastProgrammaticTop) <= 1);
      const scrollAlreadyObservedResize =
        hasObservedGeometry && Math.abs(lastObservedClientHeight - nextHeight) <= 0.5;
      const clampedByViewportGrow =
        !scrollbarPointerActive &&
        nextMax < prevMax - 0.5 &&
        currentTop >= nextMax - (nextHeight > prevHeight + 0.5 ? TIMELINE_END_BAND_PX : TIMELINE_BOTTOM_LANDING_PX) &&
        (currentTop < lastObservedTop - 0.5 || scrollAlreadyObservedResize);
      const clampedByContentShrink =
        !scrollbarPointerActive &&
        hasObservedGeometry &&
        currentScrollHeight < lastObservedHeight - 0.5 &&
        currentTop < lastObservedTop - 0.5 &&
        currentTop >= Math.max(0, currentScrollHeight - prevHeight) - TIMELINE_BOTTOM_LANDING_PX;
      const clampedByWidthReflow =
        !scrollbarPointerActive &&
        !recentUserInput &&
        widthChanged &&
        hasObservedGeometry &&
        currentTop < lastObservedTop - 0.5;
      const clamped = clampedByViewportGrow || clampedByContentShrink || clampedByWidthReflow;
      const movedManually =
        !isProg &&
        !clamped &&
        hasObservedGeometry &&
        currentTop < lastObservedTop - 1 &&
        (!widthChanged || scrollbarPointerActive || recentUserInput);

      const payload: TimelineViewportResize = {
        prevHeight,
        nextHeight,
        prevWidth,
        nextWidth,
        scrollTop: currentTop,
        scrollHeight: currentScrollHeight,
        movedManually,
        clamped,
      };
      for (const listener of resizeListeners) listener(payload);

      // Re-sample actual geometry after resize listeners (e.g. shrink re-pin) settle.
      if (scrollNode.isConnected && scrollNode.clientHeight > 0) {
        lastObservedTop = scrollNode.scrollTop;
        lastObservedHeight = scrollNode.scrollHeight;
        lastObservedClientHeight = scrollNode.clientHeight;
        if (scrollNode.clientWidth > 0) lastObservedClientWidth = scrollNode.clientWidth;
        hasObservedGeometry = true;
      }
    });

  const ownerWindow = scrollNode.ownerDocument.defaultView;

  scrollNode.addEventListener('wheel', handleWheel, { passive: true });
  scrollNode.addEventListener('touchstart', handleTouchStart, { passive: true });
  scrollNode.addEventListener('touchmove', handleTouchMove, { passive: true });
  scrollNode.addEventListener('touchend', handleTouchEnd, { passive: true });
  scrollNode.addEventListener('touchcancel', handleTouchEnd, { passive: true });
  scrollNode.addEventListener('pointerdown', handlePointerDown);
  scrollNode.addEventListener('pointermove', handlePointerMove);
  scrollNode.addEventListener('pointerup', handlePointerUp);
  scrollNode.addEventListener('pointercancel', handlePointerUp);
  ownerWindow?.addEventListener('pointerup', handlePointerUp);
  ownerWindow?.addEventListener('pointercancel', handlePointerUp);
  scrollNode.addEventListener('keydown', handleKeyDown);
  scrollNode.addEventListener('scroll', handleScroll, { passive: true });
  viewportObserver?.observe(scrollNode);

  return {
    scrollNode,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    subscribeResize: (listener) => {
      resizeListeners.add(listener);
      return () => { resizeListeners.delete(listener); };
    },
    subscribeRect: (listener) => {
      rectListeners.add(listener);
      return () => { rectListeners.delete(listener); };
    },
    navigate: ({ releasesFollow }) => {
      intentId += 1;
      emit({ source: 'command', releasesFollow });
    },
    holdProgrammaticScroll: (cause: ProgrammaticScrollCause = 'navigation') => {
      programmaticHolds += 1;
      lastProgrammaticCause = cause;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        programmaticHolds = Math.max(0, programmaticHolds - 1);
        sampleActualGeometry(true);
      };
    },
    recordProgrammaticWrite: (cause?: ProgrammaticScrollCause) => {
      if (cause !== undefined) lastProgrammaticCause = cause;
      sampleActualGeometry(true);
    },
    isProgrammaticScrollActive: () => programmaticHolds > 0,
    isAtProgrammaticResizeOffset: (scrollTop: number) =>
      lastProgrammaticCause === 'resize' &&
      lastProgrammaticTop !== null &&
      Math.abs(scrollTop - lastProgrammaticTop) <= 1,
    hasPendingProgrammaticResize: () =>
      lastProgrammaticCause === 'resize' && lastProgrammaticTop !== null,
    getCachedClientHeight: () => (hasNativeRo && viewportHeight > 0 ? viewportHeight : 0),
    getIntentId: () => intentId,
    contentScrollsUp,
    followReleased: () => {
      if (disposed) return;
      for (const listener of followReleasedListeners) listener();
    },
    onFollowReleased: (listener) => {
      followReleasedListeners.add(listener);
      return () => { followReleasedListeners.delete(listener); };
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      listeners.clear();
      resizeListeners.clear();
      rectListeners.clear();
      followReleasedListeners.clear();
      viewportObserver?.disconnect();
      scrollNode.removeEventListener('wheel', handleWheel);
      scrollNode.removeEventListener('touchstart', handleTouchStart);
      scrollNode.removeEventListener('touchmove', handleTouchMove);
      scrollNode.removeEventListener('touchend', handleTouchEnd);
      scrollNode.removeEventListener('touchcancel', handleTouchEnd);
      scrollNode.removeEventListener('pointerdown', handlePointerDown);
      scrollNode.removeEventListener('pointermove', handlePointerMove);
      scrollNode.removeEventListener('pointerup', handlePointerUp);
      scrollNode.removeEventListener('pointercancel', handlePointerUp);
      ownerWindow?.removeEventListener('pointerup', handlePointerUp);
      ownerWindow?.removeEventListener('pointercancel', handlePointerUp);
      scrollNode.removeEventListener('keydown', handleKeyDown);
      scrollNode.removeEventListener('scroll', handleScroll);
    },
  };
}
