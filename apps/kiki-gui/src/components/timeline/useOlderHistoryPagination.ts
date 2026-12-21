/**
 * Older-history pull and directional-intent pagination controller wired onto
 * the single `TimelineViewport` input bus (zero duplicate DOM listeners).
 *
 * Directional invariants:
 * - Repeated upward input while an older read is already in flight NEVER
 *   cancels the in-flight read or its anchor settle.
 * - Opposite (downward) vertical input, explicit Cancel, a new locate/restore,
 *   or leaving the visit cancels any in-flight older read and underfill pass.
 * - Horizontal wheel / zoom wheel / editable keys / nested scroller gestures
 *   are already filtered out by `TimelineViewport` before reaching this hook.
 * - `isOwningPrepend()` stays true across both the older-page fetch and its
 *   measured anchor settle so generic prepend anchoring never double-corrects
 *   the same commit.
 */

import {
  useCallback,
  useEffect,
  useInsertionEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject,
} from 'react';
import type { SessionController, SessionViewState } from '@kiki/session-core';

import type { TranscriptVirtualizer } from '../transcriptVirtualizer';
import type { TimelineNavigation, TimelineViewport } from './timelineViewport';

export const TRANSCRIPT_OLDER_INTENT_MS = 1000;
export const olderPrefetchDistance = (height: number): number => Math.min(1600, height * 1.5);

/**
 * Pages one older-history run goes on to load by itself after the page the
 * reader's gesture asked for, while the reader is still near the top. The run
 * after that needs the reader to scroll again.
 */
export const OLDER_CONTINUATION_PAGES = 4;

/** Pause before asking again for an older page the server is still preparing. */
export const OLDER_PREPARING_RETRY_MS = 80;

export interface OlderPaginationAnchor {
  readonly atEnd: boolean;
  readonly key: string | undefined;
  readonly offset: number;
}

export interface UseOlderHistoryPaginationOptions {
  readonly viewportRef: RefObject<TimelineViewport | null>;
  readonly scrollElement: HTMLDivElement | null;
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly virtualizerRef: RefObject<TranscriptVirtualizer | null>;
  readonly controller: SessionController | undefined;
  readonly agentId: string;
  readonly state: SessionViewState;
  readonly stateRef: RefObject<SessionViewState>;
  readonly visible: boolean;
  readonly visibleRef: RefObject<boolean>;
  readonly loaded: boolean;
  readonly loadError: string | undefined;
  readonly virtualNodesLength: number;
  readonly readingIntentRef: MutableRefObject<number>;
  readonly onLoadOlder: (signal?: AbortSignal) => Promise<boolean>;
  readonly captureMeasuredAnchor: (instance: TranscriptVirtualizer) => OlderPaginationAnchor;
  readonly resolveFoldMemberId: (key: string) => string | undefined;
  readonly resolveSettledRow: (
    key: string,
    memberId: string | undefined,
    instance: TranscriptVirtualizer,
  ) => { index: number; blockId?: string } | undefined;
  readonly settleAnchor: (
    scroll: HTMLDivElement | null,
    resolveAnchor: () => { index: number; blockId?: string } | undefined,
    offset: number,
    cancelled: () => boolean,
    instance: TranscriptVirtualizer,
    settledFrames: number,
  ) => Promise<void>;
  readonly holdProgrammaticScroll: () => () => void;
  readonly onUserDirection: (direction: 'up' | 'down') => void;
}

export interface OlderHistoryPaginationHandle {
  readonly olderBatchActive: boolean;
  readonly requestOlderAtReadingAnchor: (underfill?: boolean) => Promise<boolean>;
  readonly cancelOlderRun: () => void;
  readonly clearOlderIntent: () => void;
  readonly abortOlderRequest: () => void;
  /** True while an older-page read itself is in flight. */
  readonly isOlderInflight: () => boolean;
  /** True while an older-page read or its measured anchor settle owns prepend correction. */
  readonly isOwningPrepend: () => boolean;
  /** Notify an in-flight older-page read that virtual item layout/positions changed. */
  readonly notifyVirtualLayoutChange: () => void;
}

export function useOlderHistoryPagination(
  options: UseOlderHistoryPaginationOptions,
): OlderHistoryPaginationHandle {
  const {
    viewportRef,
    scrollElement,
    scrollRef,
    virtualizerRef,
    controller,
    agentId,
    state,
    stateRef,
    visible,
    visibleRef,
    loaded,
    loadError,
    virtualNodesLength,
    readingIntentRef,
    onLoadOlder,
  } = options;

  const callbacksRef = useRef(options);
  callbacksRef.current = options;

  const olderIntentRef = useRef(false);
  const olderIntentAtRef = useRef(0);
  const olderInflightRef = useRef(false);
  const olderSettlingRef = useRef(false);
  const underfillStartedRef = useRef(false);
  const olderRequestRef = useRef<AbortController | null>(null);
  const pendingAnchorCaptureRef = useRef<(() => void) | null>(null);
  const loadOlderRef = useRef(onLoadOlder);
  loadOlderRef.current = onLoadOlder;
  const olderSourceRef = useRef({ controller, agentId });
  olderSourceRef.current = { controller, agentId };

  const [olderBatchActive, setOlderBatchActive] = useState(false);

  useInsertionEffect(() => {
    underfillStartedRef.current = false;
  }, [agentId, state.transcriptResetVersion]);

  const priorHistoryShapeRef = useRef({
    resetVersion: state.transcriptResetVersion,
    length: virtualNodesLength,
  });
  useInsertionEffect(() => {
    const prior = priorHistoryShapeRef.current;
    if (prior.resetVersion !== state.transcriptResetVersion || virtualNodesLength < prior.length) {
      olderIntentRef.current = false;
    }
    priorHistoryShapeRef.current = {
      resetVersion: state.transcriptResetVersion,
      length: virtualNodesLength,
    };
  }, [state.transcriptResetVersion, virtualNodesLength]);

  const readOlderPage = useCallback(async (signal: AbortSignal): Promise<boolean> => {
    const { controller: source, agentId: target } = olderSourceRef.current;
    if (source === undefined) return loadOlderRef.current(signal);
    for (;;) {
      const result = await source.loadOlderHistory(target, signal);
      if (result.changed || result.kind !== 'preparing' || signal.aborted) return result.changed;
      await new Promise<void>((resolve) => { setTimeout(resolve, OLDER_PREPARING_RETRY_MS); });
      if (signal.aborted) return false;
    }
  }, []);

  const loadOlderAtReadingAnchor = useCallback(async (signal: AbortSignal): Promise<boolean> => {
    const instance = virtualizerRef.current;
    const intent = readingIntentRef.current;
    const firstKey = instance?.options.getItemKey(0);
    const beforeBlocks = stateRef.current.blocks;
    let anchor = instance === null ? undefined : callbacksRef.current.captureMeasuredAnchor(instance);
    let member = anchor?.key === undefined ? undefined : callbacksRef.current.resolveFoldMemberId(anchor.key);
    const scroll = scrollRef.current;
    const capture = () => {
      if (
        instance !== null &&
        readingIntentRef.current === intent &&
        stateRef.current.blocks === beforeBlocks &&
        instance.options.getItemKey(0) === firstKey
      ) {
        const next = callbacksRef.current.captureMeasuredAnchor(instance);
        if (next.key !== anchor?.key) {
          member = next.key === undefined ? undefined : callbacksRef.current.resolveFoldMemberId(next.key);
        }
        anchor = next;
      }
    };
    let frame: number | undefined;
    const cancelScheduledCapture = () => {
      if (frame !== undefined && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frame);
      }
      frame = undefined;
    };
    const scheduleCapture = () => {
      if (signal.aborted || frame !== undefined) return;
      if (typeof requestAnimationFrame !== 'function') {
        capture();
        return;
      }
      frame = requestAnimationFrame(() => {
        frame = undefined;
        if (!signal.aborted) capture();
      });
    };
    // Subscribe through the single viewport bus when available so we avoid
    // stacking another scroll listener directly on the DOM node, and coalesce
    // DOM anchor measurements to at most once per animation frame only when
    // scroll, resize, or virtual item layout actually changes.
    const activeViewport = viewportRef.current;
    const unsubCapture = activeViewport !== null
      ? (() => {
        const unsubNav = activeViewport.subscribe((nav) => {
          if (nav.source === 'scroll') scheduleCapture();
        });
        const unsubResize = activeViewport.subscribeResize(() => {
          scheduleCapture();
        });
        return () => {
          unsubNav();
          unsubResize();
        };
      })()
      : (() => {
        scroll?.addEventListener('scroll', scheduleCapture, { passive: true });
        return () => { scroll?.removeEventListener('scroll', scheduleCapture); };
      })();
    const content = scroll?.querySelector('[data-transcript-virtual-content]') ?? null;
    let lastContentWidth: number | undefined;
    let lastContentHeight: number | undefined;
    const contentObserver =
      content !== null && typeof ResizeObserver === 'function'
        ? new ResizeObserver((entries) => {
            const entry = entries.at(-1);
            const nextWidth = entry?.contentRect.width ?? (content as HTMLElement).clientWidth;
            const nextHeight = entry?.contentRect.height ?? (content as HTMLElement).clientHeight;
            if (lastContentWidth === undefined || lastContentHeight === undefined) {
              lastContentWidth = nextWidth;
              lastContentHeight = nextHeight;
              return;
            }
            if (nextWidth !== lastContentWidth || nextHeight !== lastContentHeight) {
              lastContentWidth = nextWidth;
              lastContentHeight = nextHeight;
              scheduleCapture();
            }
          })
        : null;
    if (content !== null) contentObserver?.observe(content);
    pendingAnchorCaptureRef.current = scheduleCapture;
    let loadedPage = false;
    try {
      loadedPage = await readOlderPage(signal);
      cancelScheduledCapture();
      capture();
    } catch {
      loadedPage = false;
    } finally {
      if (pendingAnchorCaptureRef.current === scheduleCapture) {
        pendingAnchorCaptureRef.current = null;
      }
      unsubCapture();
      contentObserver?.disconnect();
      cancelScheduledCapture();
    }
    const stillActiveRequest = olderRequestRef.current === null || olderRequestRef.current.signal === signal;
    const shouldSettle =
      !signal.aborted &&
      stillActiveRequest &&
      readingIntentRef.current === intent &&
      loadedPage &&
      instance !== null &&
      anchor?.key !== undefined &&
      !anchor.atEnd;
    if (shouldSettle) olderSettlingRef.current = true;
    if (olderRequestRef.current?.signal === signal) olderInflightRef.current = false;
    if (shouldSettle && anchor?.key !== undefined && instance !== null) {
      const key = anchor.key;
      const releaseHold = callbacksRef.current.holdProgrammaticScroll();
      try {
        await callbacksRef.current.settleAnchor(
          scrollRef.current,
          () => callbacksRef.current.resolveSettledRow(key, member, instance),
          anchor.offset,
          () =>
            signal.aborted ||
            (olderRequestRef.current !== null && olderRequestRef.current.signal !== signal) ||
            readingIntentRef.current !== intent ||
            !visibleRef.current,
          instance,
          4,
        );
      } catch {
        return loadedPage;
      } finally {
        releaseHold();
        olderSettlingRef.current = false;
      }
    }
    return loadedPage;
  }, [readOlderPage, readingIntentRef, scrollRef, stateRef, viewportRef, virtualizerRef, visibleRef]);

  const requestOlderAtReadingAnchor = useCallback(async (underfill = false): Promise<boolean> => {
    if (olderInflightRef.current) return false;
    if (!stateRef.current.hasMoreHistory && stateRef.current.olderError === undefined) return false;
    if (underfill) underfillStartedRef.current = true;
    olderIntentRef.current = false;
    olderInflightRef.current = true;
    setOlderBatchActive(true);
    const request = new AbortController();
    olderRequestRef.current = request;
    const intent = readingIntentRef.current;
    try {
      const loadedPage = await loadOlderAtReadingAnchor(request.signal);
      let continued = loadedPage;
      const continuationPages = underfill ? OLDER_CONTINUATION_PAGES - 1 : OLDER_CONTINUATION_PAGES;
      for (
        let page = 0;
        page < continuationPages &&
        continued &&
        !request.signal.aborted &&
        readingIntentRef.current === intent &&
        visibleRef.current;
        page += 1
      ) {
        if (underfill) {
          await new Promise<void>((resolve) => {
            requestAnimationFrame(() => { requestAnimationFrame(() => { resolve(); }); });
          });
        }
        const scroll = scrollRef.current;
        const current = stateRef.current;
        if (
          request.signal.aborted ||
          readingIntentRef.current !== intent ||
          !visibleRef.current ||
          scroll === null ||
          !current.hasMoreHistory ||
          current.olderError !== undefined ||
          (underfill
            ? scroll.clientHeight <= 0 || scroll.scrollHeight > scroll.clientHeight
            : scroll.scrollTop >= olderPrefetchDistance(scroll.clientHeight))
        ) {
          break;
        }
        olderInflightRef.current = true;
        continued = await loadOlderAtReadingAnchor(request.signal);
      }
      return loadedPage;
    } finally {
      if (olderRequestRef.current === request) {
        olderRequestRef.current = null;
        olderInflightRef.current = false;
        setOlderBatchActive(false);
      }
    }
  }, [loadOlderAtReadingAnchor, readingIntentRef, scrollRef, stateRef, visibleRef]);

  const cancelOlderRun = useCallback(() => {
    underfillStartedRef.current = true;
    readingIntentRef.current += 1;
    olderRequestRef.current?.abort();
    olderInflightRef.current = false;
    olderSettlingRef.current = false;
    olderIntentRef.current = false;
  }, [readingIntentRef]);

  const clearOlderIntent = useCallback(() => {
    olderIntentRef.current = false;
  }, []);

  const abortOlderRequest = useCallback(() => {
    olderRequestRef.current?.abort();
  }, []);

  const isOlderInflight = useCallback(
    (): boolean => olderInflightRef.current,
    [],
  );

  const isOwningPrepend = useCallback(
    (): boolean => olderInflightRef.current || olderSettlingRef.current,
    [],
  );

  const notifyVirtualLayoutChange = useCallback(() => {
    pendingAnchorCaptureRef.current?.();
  }, []);

  // Subscribe to the single TimelineViewport bus for directional older-history intent.
  useEffect(() => {
    const element = scrollRef.current;
    const viewport = viewportRef.current;
    if (viewport === null || element === null) return;

    const loadAtTop = (knownClientHeight?: number, knownScrollTop?: number) => {
      if (!visibleRef.current || !olderIntentRef.current) return;
      const cachedHeight = knownClientHeight ?? viewport.getCachedClientHeight?.() ?? 0;
      const clientHeight = cachedHeight > 0 ? cachedHeight : element.clientHeight;
      if (clientHeight <= 0) return;
      if (Date.now() - olderIntentAtRef.current > TRANSCRIPT_OLDER_INTENT_MS) {
        olderIntentRef.current = false;
        return;
      }
      const current = stateRef.current;
      const scrollTop = knownScrollTop ?? element.scrollTop;
      if (
        olderInflightRef.current ||
        current.loadingOlder ||
        (!current.hasMoreHistory && current.olderError === undefined) ||
        scrollTop > olderPrefetchDistance(clientHeight)
      ) {
        return;
      }
      void requestOlderAtReadingAnchor();
    };

    const recordIntent = (upward: boolean) => {
      callbacksRef.current.onUserDirection(upward ? 'up' : 'down');
      if (!upward) {
        underfillStartedRef.current = true;
        readingIntentRef.current += 1;
        olderRequestRef.current?.abort();
        olderInflightRef.current = false;
        olderSettlingRef.current = false;
        olderIntentRef.current = false;
        return;
      }
      // Repeated upward input during an in-flight older read never cancels it.
      if (olderInflightRef.current || stateRef.current.loadingOlder) {
        olderIntentRef.current = false;
        return;
      }
      readingIntentRef.current += 1;
      olderIntentRef.current = true;
      olderIntentAtRef.current = Date.now();
    };

    const unsub = viewport.subscribe((nav: TimelineNavigation) => {
      switch (nav.source) {
        case 'wheel':
        case 'touch':
        case 'key':
          recordIntent(nav.direction === 'up');
          if (nav.direction === 'up') loadAtTop();
          break;
        case 'pointer':
          if (nav.onScrollbar) {
            recordIntent(nav.direction === 'up');
            if (nav.direction === 'up') loadAtTop();
          }
          break;
        case 'scroll':
          if (!nav.programmatic) loadAtTop(nav.clientHeight, nav.top);
          break;
        case 'command':
          break;
      }
    });

    const frame = requestAnimationFrame(() => { loadAtTop(); });
    return () => {
      cancelAnimationFrame(frame);
      unsub();
    };
  }, [
    viewportRef,
    scrollElement,
    scrollRef,
    stateRef,
    visibleRef,
    state.loadingOlder,
    state.hasMoreHistory,
    state.olderError,
    loaded,
    loadError,
    visible,
    readingIntentRef,
    requestOlderAtReadingAnchor,
  ]);

  // Automatically fill a measured underfilled viewport with older pages until scrollable.
  const underfillCheckRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    const scroll = scrollRef.current;
    if (!loaded || !visible || scroll === null || underfillStartedRef.current) {
      underfillCheckRef.current = null;
      return;
    }
    let frame = 0;
    const check = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          const current = stateRef.current;
          if (
            underfillStartedRef.current ||
            !visibleRef.current ||
            !current.hasMoreHistory ||
            current.olderError !== undefined ||
            current.loadingOlder ||
            olderInflightRef.current ||
            scroll.clientHeight <= 0 ||
            scroll.scrollHeight > scroll.clientHeight
          ) {
            return;
          }
          void requestOlderAtReadingAnchor(true);
        });
      });
    };
    underfillCheckRef.current = check;
    const unsubViewportResize = viewportRef.current?.subscribeResize(check);
    const content = scroll.querySelector('[data-transcript-virtual-content]');
    const observer = content !== null && typeof ResizeObserver === 'function' ? new ResizeObserver(check) : null;
    if (content !== null) observer?.observe(content);
    check();
    return () => {
      cancelAnimationFrame(frame);
      if (underfillCheckRef.current === check) underfillCheckRef.current = null;
      unsubViewportResize?.();
      observer?.disconnect();
    };
  }, [
    scrollElement,
    scrollRef,
    viewportRef,
    stateRef,
    visibleRef,
    loaded,
    visible,
    state.hasMoreHistory,
    state.loadingOlder,
    state.olderError,
    state.transcriptResetVersion,
    requestOlderAtReadingAnchor,
  ]);
  useEffect(() => {
    const scroll = scrollRef.current;
    if (
      underfillStartedRef.current ||
      underfillCheckRef.current === null ||
      scroll === null ||
      scroll.clientHeight <= 0 ||
      scroll.scrollHeight > scroll.clientHeight
    ) {
      return;
    }
    underfillCheckRef.current();
  }, [scrollRef, state.blocks]);

  return useMemo(() => ({
    olderBatchActive,
    requestOlderAtReadingAnchor,
    cancelOlderRun,
    clearOlderIntent,
    abortOlderRequest,
    isOlderInflight,
    isOwningPrepend,
    notifyVirtualLayoutChange,
  }), [
    olderBatchActive,
    requestOlderAtReadingAnchor,
    cancelOlderRun,
    clearOlderIntent,
    abortOlderRequest,
    isOlderInflight,
    isOwningPrepend,
    notifyVirtualLayoutChange,
  ]);
}
