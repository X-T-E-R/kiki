/**
 * Single React hook owning the transcript's viewport bus, 2-state follow FSM,
 * `@tanstack/react-virtual` scroll/height synchronization, and `TA-F01`
 * post-resize prose anchor compensation.
 *
 * Consolidates scroll/follow ownership and all viewport DOM listeners into one
 * hook. Adapted from T3 Code's `useTimelineFollow.ts` (MIT), OpenCode's pre-scroll
 * `contentRef.style.height` sync (`message-timeline.tsx:425–429`, MIT), and
 * Pi Desktop's post-write `scrollTop` capture (`useTranscriptScroll.ts`, MIT).
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MutableRefObject,
  type RefObject,
} from 'react';
import { elementScroll } from '@tanstack/react-virtual';

import {
  installTranscriptAnchoring,
  reconcileMountedRows,
  type TranscriptAnchoringHandle,
  type TranscriptStickController,
  type TranscriptVirtualizer,
} from '../transcriptVirtualizer';
import {
  applyNavigationToFollow,
  attachTimelineViewport,
  FOLLOWING,
  TIMELINE_END_BAND_PX,
  transitionTimelineFollow,
  type ProgrammaticScrollCause,
  type TimelineFollow,
  type TimelineFollowEvent,
  type TimelineNavigation,
  type TimelineViewport,
  type TimelineViewportRect,
  type TimelineViewportResize,
} from './timelineViewport';

interface TimelineFollowStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => { readonly key: string; readonly follow: TimelineFollow };
  readonly read: (key: string) => TimelineFollow;
  readonly set: (key: string, next: TimelineFollow) => { readonly before: TimelineFollow; readonly after: TimelineFollow };
  readonly dispatch: (key: string, event: TimelineFollowEvent) => { readonly before: TimelineFollow; readonly after: TimelineFollow };
}

function createTimelineFollowStore(initialKey: string): TimelineFollowStore {
  let snapshot: { readonly key: string; readonly follow: TimelineFollow } = {
    key: initialKey,
    follow: FOLLOWING,
  };
  const listeners = new Set<() => void>();
  const read = (key: string): TimelineFollow =>
    snapshot.key === key ? snapshot.follow : FOLLOWING;
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => snapshot,
    read,
    set: (key, next) => {
      const before = read(key);
      if (snapshot.key !== key || before !== next) {
        snapshot = { key, follow: next };
        for (const listener of listeners) listener();
      }
      return { before, after: next };
    },
    dispatch: (key, event) => {
      const before = read(key);
      const after = transitionTimelineFollow(before, event);
      if (snapshot.key !== key || after !== snapshot.follow) {
        snapshot = { key, follow: after };
        for (const listener of listeners) listener();
      }
      return { before, after };
    },
  };
}

export interface UseTimelineFollowOptions {
  readonly scrollElement: HTMLDivElement | null;
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly contentRef: RefObject<HTMLDivElement | null>;
  readonly virtualizerRef: RefObject<TranscriptVirtualizer | null>;
  readonly visible: boolean;
  readonly visibleRef: RefObject<boolean>;
  readonly visitKey: string;
  readonly tailPaddingEnd: number;
  readonly isResetPending: () => boolean;
  readonly isOlderOwningPrepend: () => boolean;
  readonly isNavRestorePending: () => boolean;
  readonly isRekeyedFoldActive?: () => boolean;
  readonly isDisclosureHoldActive?: () => boolean;
  readonly onDisclosureReconcile?: () => void;
  readonly onViewportWidthResize?: (resize: TimelineViewportResize) => void;
  readonly onAnchorChanged: (instance: TranscriptVirtualizer, following: boolean) => void;
}

export interface TimelineScrollOps {
  readonly syncContentHeight: (instance?: TranscriptVirtualizer | null) => number;
  readonly scrollToOffset: (
    offset: number,
    options?: { align?: 'start' | 'center' | 'end' | 'auto'; behavior?: ScrollBehavior },
  ) => void;
  readonly scrollToIndex: (
    index: number,
    options?: { align?: 'start' | 'center' | 'end' | 'auto'; behavior?: ScrollBehavior },
  ) => void;
}

export interface TimelineFollowHandle extends TimelineScrollOps {
  readonly follow: TimelineFollow;
  readonly isFollowing: () => boolean;
  readonly viewportRef: RefObject<TimelineViewport | null>;
  /** Referentially stable scroll operations safe for effect/callback dependency arrays. */
  readonly scrollOps: TimelineScrollOps;
  readonly holdProgrammaticScroll: (cause?: ProgrammaticScrollCause) => () => void;
  readonly recordProgrammaticWrite: (cause?: ProgrammaticScrollCause) => void;
  /** Feed `@tanstack/react-virtual`'s `observeElementRect` from the single viewport `ResizeObserver`. */
  readonly observeScrollRect: (
    instance: TranscriptVirtualizer,
    cb: (rect: TimelineViewportRect) => void,
  ) => (() => void) | undefined;
  readonly scrollToFn: (
    offset: number,
    options: { adjustments?: number; behavior?: ScrollBehavior },
    instance: TranscriptVirtualizer,
  ) => void;
  readonly handleVirtualizerChange: (instance: TranscriptVirtualizer) => void;
  readonly landAtEnd: () => void;
  readonly releaseFollow: () => void;
  readonly captureProseAnchor: () => void;
  readonly compensateProseAnchor: () => void;
  readonly initialScrollDoneRef: MutableRefObject<boolean>;
  readonly onScrollElementChanged: (node: HTMLDivElement | null, previous: HTMLDivElement | null) => void;
  readonly onContentElementChanged: (node: HTMLDivElement | null) => void;
}

export function useTimelineFollow(options: UseTimelineFollowOptions): TimelineFollowHandle {
  const {
    scrollElement,
    scrollRef,
    contentRef,
    virtualizerRef,
    visible,
    visibleRef,
    visitKey,
    tailPaddingEnd,
  } = options;

  const callbacksRef = useRef(options);
  callbacksRef.current = options;

  const visitKeyRef = useRef(visitKey);
  visitKeyRef.current = visitKey;

  const [followStore] = useState(() => createTimelineFollowStore(visitKey));
  const followSnapshot = useSyncExternalStore(followStore.subscribe, followStore.getSnapshot);
  const follow = followSnapshot.key === visitKey ? followSnapshot.follow : FOLLOWING;

  const isFollowing = useCallback(
    (): boolean => followStore.read(visitKeyRef.current).mode === 'following',
    [followStore],
  );

  const viewportRef = useRef<TimelineViewport | null>(null);
  const anchoringRef = useRef<TranscriptAnchoringHandle | null>(null);
  const rectListenersRef = useRef(new Set<(rect: TimelineViewportRect) => void>());
  const initialScrollDoneRef = useRef(false);
  const lastTotalSizeRef = useRef(0);
  const observedWindowRef = useRef<{
    readonly height: number;
    readonly firstKey: string | number | bigint | undefined;
    readonly count: number;
    readonly width: number;
    readonly hasTail: boolean;
  } | null>(null);
  const windowObserverRef = useRef<ResizeObserver | null>(null);

  const observeScrollRect = useCallback((
    instance: TranscriptVirtualizer,
    cb: (rect: TimelineViewportRect) => void,
  ): (() => void) | undefined => {
    const el = instance.scrollElement;
    if (el === null) return undefined;
    const emitRect = (rect: TimelineViewportRect) => {
      if (rect.width > 0 || rect.height > 0) {
        cb({ width: Math.round(rect.width), height: Math.round(rect.height) });
      }
    };
    emitRect({
      width: el.offsetWidth || el.clientWidth,
      height: el.offsetHeight || el.clientHeight,
    });
    rectListenersRef.current.add(emitRect);
    return () => {
      rectListenersRef.current.delete(emitRect);
    };
  }, []);

  const onScrollElementChanged = useCallback((node: HTMLDivElement | null, previous: HTMLDivElement | null) => {
    if (node !== null && node !== previous) {
      // A freshly mounted scroll container starts at scrollTop 0; re-arm
      // initial bottom landing so it never inherits a stale flag.
      initialScrollDoneRef.current = false;
      lastTotalSizeRef.current = 0;
    }
  }, []);

  const syncContentHeight = useCallback((instance?: TranscriptVirtualizer | null): number => {
    const target = instance ?? virtualizerRef.current;
    if (target === null) return 0;
    let nextTotalSize = target.getTotalSize();
    const content = contentRef.current;
    if (content !== null) {
      // Use the ResizeObserver-reported virtual window height (zero forced
      // synchronous layout) to ensure contentRef covers a growing row before
      // itemSizeCache catches up.
      const observed = observedWindowRef.current;
      if (observed !== null && observed.height > 0) {
        const firstItem = target.getVirtualItems()[0];
        const cachedWidth = Math.round(target.scrollRect?.width ?? 0);
        const currentWidth = cachedWidth > 0 ? cachedWidth : Math.round(target.scrollElement?.clientWidth ?? 0);
        const matchesSnapshot =
          firstItem?.key === observed.firstKey &&
          target.options.count === observed.count &&
          (observed.width <= 0 || currentWidth <= 0 || Math.abs(currentWidth - observed.width) <= 1);
        if (matchesSnapshot) {
          const windowStart = firstItem === undefined ? 0 : firstItem.start - target.options.scrollMargin;
          const windowBottom = windowStart + observed.height + (observed.hasTail ? 28 : 0);
          if (windowBottom > nextTotalSize) nextTotalSize = windowBottom;
        }
      }
      const heightText = `${nextTotalSize}px`;
      if (content.style.height !== heightText) {
        content.style.height = heightText;
      }
    }
    return nextTotalSize;
  }, [contentRef, virtualizerRef]);

  const holdProgrammaticScroll = useCallback((cause?: ProgrammaticScrollCause): () => void => {
    return viewportRef.current?.holdProgrammaticScroll(cause) ?? (() => {});
  }, []);

  const recordProgrammaticWrite = useCallback((cause?: ProgrammaticScrollCause): void => {
    viewportRef.current?.recordProgrammaticWrite(cause);
  }, []);

  const applyFollowTransition = useCallback((next: TimelineFollow) => {
    const { before, after } = followStore.set(visitKeyRef.current, next);
    if (before.mode === 'following' && after.mode === 'released') {
      virtualizerRef.current?.cancelScroll();
      viewportRef.current?.followReleased();
    }
    if (before.mode !== after.mode) {
      const instance = virtualizerRef.current;
      if (instance !== null && visibleRef.current && !callbacksRef.current.isResetPending()) {
        callbacksRef.current.onAnchorChanged?.(instance, after.mode === 'following');
      }
    }
  }, [followStore, virtualizerRef, visibleRef]);

  const releaseFollow = useCallback(() => {
    const current = followStore.read(visitKeyRef.current);
    const next = transitionTimelineFollow(current, { type: 'navigated' });
    applyFollowTransition(next);
    viewportRef.current?.navigate({ releasesFollow: true });
  }, [applyFollowTransition, followStore]);

  const scrollToFn = useCallback((
    offset: number,
    scrollOptions: { adjustments?: number; behavior?: ScrollBehavior },
    instance: TranscriptVirtualizer,
  ) => {
    // Expose the computed total height before writing scrollTop so the browser
    // never clamps an anchor correction or bottom pin to the previous height.
    syncContentHeight(instance);
    const el = instance.scrollElement;
    const isSync = scrollOptions?.behavior !== 'smooth';
    const cause: ProgrammaticScrollCause =
      scrollOptions?.adjustments !== undefined && scrollOptions.adjustments !== 0
        ? 'resize'
        : 'navigation';
    const releaseHold = isSync ? viewportRef.current?.holdProgrammaticScroll(cause) : undefined;
    try {
      elementScroll(offset, scrollOptions, instance);
      if (el !== null && el.isConnected && isSync) {
        viewportRef.current?.recordProgrammaticWrite(cause);
      }
    } finally {
      releaseHold?.();
    }
  }, [syncContentHeight]);

  const captureProseAnchor = useCallback(() => {
    anchoringRef.current?.captureProseAnchor();
  }, []);

  const compensateProseAnchor = useCallback(() => {
    if (callbacksRef.current.isDisclosureHoldActive?.() === true) return;
    anchoringRef.current?.compensateProseAnchor();
  }, []);

  const syncReleasedPositionAfterJump = useCallback((el: HTMLDivElement | null) => {
    if (el === null || !el.isConnected || el.clientHeight <= 0 || isFollowing()) return;
    const distanceFromEnd = Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop);
    if (distanceFromEnd > TIMELINE_END_BAND_PX) {
      followStore.dispatch(visitKeyRef.current, { type: 'leftEnd' });
    }
    anchoringRef.current?.captureProseAnchor();
  }, [followStore, isFollowing]);

  const scrollToOffset = useCallback((
    offset: number,
    scrollOptions?: { align?: 'start' | 'center' | 'end' | 'auto'; behavior?: ScrollBehavior },
  ) => {
    const instance = virtualizerRef.current;
    if (instance === null) return;
    // Sync content height BEFORE getOffsetForAlignment clamps against scrollHeight.
    syncContentHeight(instance);
    const isSync = scrollOptions?.behavior !== 'smooth';
    const releaseHold = isSync ? viewportRef.current?.holdProgrammaticScroll() : undefined;
    try {
      instance.scrollToOffset(offset, scrollOptions);
      const el = scrollRef.current;
      if (el !== null && el.isConnected && isSync) {
        viewportRef.current?.recordProgrammaticWrite();
        instance.scrollOffset = el.scrollTop;
        syncReleasedPositionAfterJump(el);
      }
    } finally {
      releaseHold?.();
    }
  }, [scrollRef, syncContentHeight, syncReleasedPositionAfterJump, virtualizerRef]);

  const scrollToIndex = useCallback((
    index: number,
    scrollOptions?: { align?: 'start' | 'center' | 'end' | 'auto'; behavior?: ScrollBehavior },
  ) => {
    const instance = virtualizerRef.current;
    if (instance === null) return;
    // Sync content height BEFORE getOffsetForIndex clamps against scrollHeight.
    syncContentHeight(instance);
    const isSync = scrollOptions?.behavior !== 'smooth';
    const releaseHold = isSync ? viewportRef.current?.holdProgrammaticScroll() : undefined;
    try {
      instance.scrollToIndex(index, scrollOptions);
      const el = scrollRef.current;
      if (el !== null && el.isConnected && isSync) {
        viewportRef.current?.recordProgrammaticWrite();
        instance.scrollOffset = el.scrollTop;
        syncReleasedPositionAfterJump(el);
      }
    } finally {
      releaseHold?.();
    }
  }, [scrollRef, syncContentHeight, syncReleasedPositionAfterJump, virtualizerRef]);

  const landAtEnd = useCallback(() => {
    const instance = virtualizerRef.current;
    const el = scrollRef.current;
    viewportRef.current?.navigate({ releasesFollow: false });
    followStore.dispatch(visitKeyRef.current, { type: 'followEnd' });
    if (instance === null) return;
    const releaseHold = viewportRef.current?.holdProgrammaticScroll();
    try {
      const lastItem = instance.getVirtualItems().at(-1);
      const endMounted =
        instance.options.count === 0 ||
        (lastItem !== undefined && lastItem.index === instance.options.count - 1);
      syncContentHeight(instance);
      if (!endMounted) {
        instance.scrollToEnd();
        reconcileMountedRows(instance);
        syncContentHeight(instance);
      }
      if (el !== null && el.isConnected && el.clientHeight > 0) {
        const settledTarget = Math.max(0, el.scrollHeight - el.clientHeight);
        if (Math.abs(settledTarget - el.scrollTop) > 0.5) {
          el.scrollTop = settledTarget;
        }
        viewportRef.current?.recordProgrammaticWrite();
        instance.scrollOffset = el.scrollTop;
      }
      lastTotalSizeRef.current = instance.getTotalSize();
    } finally {
      releaseHold?.();
    }
  }, [followStore, scrollRef, syncContentHeight, virtualizerRef]);

  const onContentElementChanged = useCallback((node: HTMLDivElement | null) => {
    windowObserverRef.current?.disconnect();
    windowObserverRef.current = null;
    observedWindowRef.current = null;
    if (node === null || typeof ResizeObserver === 'undefined') return;
    const windowEl = node.firstElementChild;
    if (!(windowEl instanceof HTMLElement) || !windowEl.hasAttribute('data-transcript-virtual-window')) return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries.at(-1);
      if (entry === undefined) return;
      const currentInstance = virtualizerRef.current;
      if (currentInstance === null) return;
      const el = scrollRef.current;
      const firstItem = currentInstance.getVirtualItems()[0];
      const cachedWidth = Math.round(currentInstance.scrollRect?.width ?? 0);
      observedWindowRef.current = {
        height: Math.ceil(entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height),
        firstKey: firstItem?.key,
        count: currentInstance.options.count,
        width: cachedWidth > 0 ? cachedWidth : Math.round(el?.clientWidth ?? 0),
        hasTail: windowEl.lastElementChild?.hasAttribute('data-transcript-tail-slot') === true,
      };
      syncContentHeight(currentInstance);
      if (
        visibleRef.current &&
        !callbacksRef.current.isResetPending() &&
        !(callbacksRef.current.isDisclosureHoldActive?.() === true) &&
        isFollowing() &&
        initialScrollDoneRef.current &&
        !callbacksRef.current.isOlderOwningPrepend() &&
        !callbacksRef.current.isNavRestorePending() &&
        el !== null &&
        el.isConnected &&
        el.clientHeight > 0 &&
        el.scrollHeight - el.clientHeight - el.scrollTop > 0.5
      ) {
        landAtEnd();
      }
    });
    observer.observe(windowEl);
    windowObserverRef.current = observer;
  }, [isFollowing, landAtEnd, scrollRef, syncContentHeight, virtualizerRef, visibleRef]);

  useEffect(() => () => {
    windowObserverRef.current?.disconnect();
    windowObserverRef.current = null;
  }, []);

  const stickController = useMemo<TranscriptStickController>(() => ({
    isFollowing,
    stop: releaseFollow,
    landAtEnd,
  }), [isFollowing, releaseFollow, landAtEnd]);

  // Attach the sole TimelineViewport bus + transcript anchoring once per mounted
  // scroll container. Both follow state transitions and TA-F01 prose anchoring
  // listen to this single bus.
  useLayoutEffect(() => {
    const el = scrollElement;
    const instance = virtualizerRef.current;
    if (el === null || instance === null) {
      viewportRef.current = null;
      anchoringRef.current = null;
      return;
    }
    const nextViewport = attachTimelineViewport(el);
    viewportRef.current = nextViewport;

    const unsubNav = nextViewport.subscribe((navigation: TimelineNavigation) => {
      if (!visibleRef.current || callbacksRef.current.isResetPending()) return;
      const current = followStore.read(visitKeyRef.current);
      const next = applyNavigationToFollow(current, navigation, nextViewport.contentScrollsUp);
      applyFollowTransition(next);
      if (
        navigation.source === 'scroll' &&
        navigation.clamped &&
        next.mode === 'following' &&
        navigation.distanceFromEnd > 0.5 &&
        initialScrollDoneRef.current &&
        !callbacksRef.current.isNavRestorePending()
      ) {
        landAtEnd();
      }
    });

    const unsubResize = nextViewport.subscribeResize((resize) => {
      if (!visibleRef.current || callbacksRef.current.isResetPending()) return;
      const widthChanged = Math.abs(resize.nextWidth - resize.prevWidth) > 0.5;
      const heightChanged = Math.abs(resize.nextHeight - resize.prevHeight) > 0.5;
      if (widthChanged) {
        observedWindowRef.current = null;
        callbacksRef.current.onViewportWidthResize?.(resize);
      }
      if (resize.movedManually) {
        const current = followStore.read(visitKeyRef.current);
        applyFollowTransition(transitionTimelineFollow(current, { type: 'navigated' }));
        return;
      }
      const isInitialObservation = !heightChanged && !widthChanged;
      if (
        (heightChanged || widthChanged || isInitialObservation) &&
        isFollowing() &&
        initialScrollDoneRef.current &&
        !callbacksRef.current.isNavRestorePending() &&
        resize.scrollHeight - resize.nextHeight - resize.scrollTop > 0.5
      ) {
        landAtEnd();
      }
    });

    const unsubRect = nextViewport.subscribeRect((rect) => {
      for (const listener of rectListenersRef.current) listener(rect);
    });

    const anchoring = installTranscriptAnchoring(instance, stickController, {
      viewport: nextViewport,
      isEnabled: () =>
        visibleRef.current &&
        !callbacksRef.current.isResetPending() &&
        !callbacksRef.current.isOlderOwningPrepend() &&
        !(callbacksRef.current.isDisclosureHoldActive?.() === true),
    });
    anchoringRef.current = anchoring;

    return () => {
      anchoring.dispose();
      if (anchoringRef.current === anchoring) anchoringRef.current = null;
      unsubRect();
      unsubResize();
      unsubNav();
      nextViewport.dispose();
      if (viewportRef.current === nextViewport) viewportRef.current = null;
    };
  }, [
    scrollElement,
    virtualizerRef,
    visibleRef,
    followStore,
    applyFollowTransition,
    isFollowing,
    landAtEnd,
    stickController,
  ]);

  const handleVirtualizerChange = useCallback((instance: TranscriptVirtualizer) => {
    const nextTotalSize = syncContentHeight(instance);
    // A hidden (display:none) box reports scrollTop 0, and a pending transcript
    // reset has not restored the pre-reset anchor yet: sync height only.
    if (!visibleRef.current || callbacksRef.current.isResetPending()) {
      return;
    }
    if (callbacksRef.current.isDisclosureHoldActive?.() === true) {
      callbacksRef.current.onDisclosureReconcile?.();
    } else {
      // Apply any pending TA-F01 same-row prose inset shift synchronously now that
      // itemSizeCache and contentRef.style.height are updated (never nested in
      // shouldAdjustScrollPositionOnItemSizeChange).
      anchoringRef.current?.compensateProseAnchor();
    }

    const following = isFollowing();
    const el = scrollRef.current;
    const cachedViewportHeight = instance.scrollRect?.height ?? 0;
    const hasLaidOutViewport =
      el !== null &&
      el.isConnected &&
      (instance.isScrolling && !following && cachedViewportHeight > 0
        ? true
        : el.clientHeight > 0);
    const canTrackTotalSize =
      initialScrollDoneRef.current &&
      !callbacksRef.current.isOlderOwningPrepend() &&
      !callbacksRef.current.isNavRestorePending() &&
      !(callbacksRef.current.isRekeyedFoldActive?.() === true) &&
      hasLaidOutViewport;
    const prevTotalSize = lastTotalSizeRef.current;
    if (canTrackTotalSize) {
      lastTotalSizeRef.current = nextTotalSize;
    }

    if (
      following &&
      canTrackTotalSize &&
      nextTotalSize !== prevTotalSize &&
      el !== null
    ) {
      const target = Math.max(0, el.scrollHeight - el.clientHeight);
      if (target - el.scrollTop > 0.5) {
        const releaseHold = viewportRef.current?.holdProgrammaticScroll('resize');
        try {
          el.scrollTop = target;
          viewportRef.current?.recordProgrammaticWrite('resize');
          instance.scrollOffset = el.scrollTop;
        } finally {
          releaseHold?.();
        }
      } else if (nextTotalSize < prevTotalSize) {
        // Content shrank and the browser clamped scrollTop to the new maxScroll;
        // record the clamped offset so a queued async scroll event arriving after
        // subsequent row measurements cannot look like a user scroll-up.
        viewportRef.current?.recordProgrammaticWrite('resize');
        instance.scrollOffset = el.scrollTop;
      }
    }

    if (hasLaidOutViewport) {
      callbacksRef.current.onAnchorChanged(instance, following);
    }
  }, [isFollowing, scrollRef, syncContentHeight, visibleRef]);

  // Keep bottom pinned synchronously when the independent tail slot grows
  // paddingEnd while following (e.g. active status line or expanded error card).
  // Shrinking paddingEnd is handled safely by the viewport bus's clamp detection
  // without releasing follow; flex-flow composer resizes go through subscribeResize.
  const prevTailPaddingEndRef = useRef(tailPaddingEnd);
  useLayoutEffect(() => {
    const prev = prevTailPaddingEndRef.current;
    prevTailPaddingEndRef.current = tailPaddingEnd;
    if (tailPaddingEnd <= prev) return;
    if (
      !visible ||
      !initialScrollDoneRef.current ||
      callbacksRef.current.isOlderOwningPrepend() ||
      callbacksRef.current.isNavRestorePending() ||
      callbacksRef.current.isRekeyedFoldActive?.() === true ||
      !isFollowing()
    ) {
      return;
    }
    const el = scrollRef.current;
    const instance = virtualizerRef.current;
    if (el === null || instance === null || !el.isConnected || el.clientHeight <= 0) return;
    syncContentHeight(instance);
    const target = Math.max(0, el.scrollHeight - el.clientHeight);
    if (target - el.scrollTop <= 0.5) return;
    const releaseHold = viewportRef.current?.holdProgrammaticScroll('resize');
    try {
      el.scrollTop = target;
      viewportRef.current?.recordProgrammaticWrite('resize');
      instance.scrollOffset = el.scrollTop;
      lastTotalSizeRef.current = instance.getTotalSize();
    } finally {
      releaseHold?.();
    }
  }, [tailPaddingEnd, visible, isFollowing, scrollRef, syncContentHeight, virtualizerRef]);

  const scrollOps = useMemo<TimelineScrollOps>(() => ({
    syncContentHeight,
    scrollToOffset,
    scrollToIndex,
  }), [syncContentHeight, scrollToOffset, scrollToIndex]);

  return useMemo(() => ({
    follow,
    isFollowing,
    viewportRef,
    scrollOps,
    syncContentHeight,
    holdProgrammaticScroll,
    recordProgrammaticWrite,
    observeScrollRect,
    scrollToFn,
    handleVirtualizerChange,
    scrollToOffset,
    scrollToIndex,
    landAtEnd,
    releaseFollow,
    captureProseAnchor,
    compensateProseAnchor,
    initialScrollDoneRef,
    onScrollElementChanged,
    onContentElementChanged,
  }), [
    follow,
    isFollowing,
    scrollOps,
    syncContentHeight,
    holdProgrammaticScroll,
    recordProgrammaticWrite,
    observeScrollRect,
    scrollToFn,
    handleVirtualizerChange,
    scrollToOffset,
    scrollToIndex,
    landAtEnd,
    releaseFollow,
    captureProseAnchor,
    compensateProseAnchor,
    onScrollElementChanged,
    onContentElementChanged,
  ]);
}
