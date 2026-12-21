// @vitest-environment jsdom

import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createViewState, type SessionViewState } from '@kiki/session-core/session';

import type { TranscriptVirtualizer } from '../transcriptVirtualizer';
import { attachTimelineViewport, type TimelineViewport } from './timelineViewport';
import {
  useOlderHistoryPagination,
  type OlderHistoryPaginationHandle,
} from './useOlderHistoryPagination';

const roots: Root[] = [];

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});

afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop()!;
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('useOlderHistoryPagination event-driven anchor capture', () => {
  it('does not schedule perpetual rAF loops while an older page is pending, coalesces scroll/layout updates per frame, and settles anchor on commit', async () => {
    const rafQueue = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    });
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      rafQueue.delete(id);
    });
    const flushAnimationFrames = () => {
      const batch = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of batch) {
        cb(performance.now());
      }
    };

    const resizeCallbacks: ResizeObserverCallback[] = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(private readonly cb: ResizeObserverCallback) {
        resizeCallbacks.push(cb);
      }
      observe(target: Element) {
        this.cb(
          [{
            target,
            contentRect: new DOMRectReadOnly(0, 0, 800, 1200),
            borderBoxSize: [{ blockSize: 1200, inlineSize: 800 }],
            contentBoxSize: [{ blockSize: 1200, inlineSize: 800 }],
            devicePixelContentBoxSize: [{ blockSize: 1200, inlineSize: 800 }],
          } as unknown as ResizeObserverEntry],
          this as unknown as ResizeObserver,
        );
      }
      unobserve() {}
      disconnect() {}
    });

    const scrollEl = document.createElement('div');
    scrollEl.setAttribute('data-transcript-scroll', '');
    const contentEl = document.createElement('div');
    contentEl.setAttribute('data-transcript-virtual-content', '');
    scrollEl.append(contentEl);
    document.body.append(scrollEl);

    const viewport: TimelineViewport = attachTimelineViewport(scrollEl);
    const virtualizer = {
      options: {
        getItemKey: (index: number) => `row-${index}`,
      },
    } as unknown as TranscriptVirtualizer;

    let currentAnchorKey = 'row-5';
    let currentAnchorOffset = 42;
    const captureMeasuredAnchor = vi.fn(() => ({
      atEnd: false,
      key: currentAnchorKey,
      offset: currentAnchorOffset,
    }));
    const resolveSettledRow = vi.fn((key: string) => ({ index: 25, blockId: key }));
    const settleAnchor = vi.fn(
      async (
        _scroll: HTMLDivElement | null,
        resolveAnchor: () => { index: number; blockId?: string } | undefined,
        _offset: number,
      ) => {
        resolveAnchor();
      },
    );

    let resolveOlderPage!: (loaded: boolean) => void;
    const onLoadOlder = vi.fn(() => new Promise<boolean>((resolve) => {
      resolveOlderPage = resolve;
    }));

    const state: SessionViewState = {
      ...createViewState('sess-older-raf'),
      loaded: true,
      hasMoreHistory: true,
      blocks: [
        { kind: 'user', id: 'u-1', turnId: 't1', text: 'hello', createdAt: '2026-01-01T00:00:00.000Z' },
        { kind: 'assistant', id: 'a-1', turnId: 't1', text: 'world', streaming: false, createdAt: '2026-01-01T00:00:01.000Z' },
      ],
    };

    let handle!: OlderHistoryPaginationHandle;
    function Harness() {
      const viewportRef = useRef<TimelineViewport | null>(viewport);
      const scrollRef = useRef<HTMLDivElement | null>(scrollEl);
      const virtualizerRef = useRef<TranscriptVirtualizer | null>(virtualizer);
      const stateRef = useRef(state);
      const visibleRef = useRef(true);
      const readingIntentRef = useRef(0);
      handle = useOlderHistoryPagination({
        viewportRef,
        scrollElement: scrollEl,
        scrollRef,
        virtualizerRef,
        controller: undefined,
        agentId: 'main',
        state,
        stateRef,
        visible: true,
        visibleRef,
        loaded: true,
        loadError: undefined,
        virtualNodesLength: 20,
        readingIntentRef,
        onLoadOlder,
        captureMeasuredAnchor,
        resolveFoldMemberId: () => undefined,
        resolveSettledRow,
        settleAnchor,
        holdProgrammaticScroll: () => () => undefined,
        onUserDirection: () => undefined,
      });
      return null;
    }

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });

    // Settle any mount-time viewport rAFs before measuring the pending older-page read.
    while (rafQueue.size > 0) flushAnimationFrames();
    rafSpy.mockClear();
    captureMeasuredAnchor.mockClear();

    // Start an older-page load; it captures the initial anchor once synchronously.
    let pendingPromise!: Promise<boolean>;
    await act(async () => {
      pendingPromise = handle.requestOlderAtReadingAnchor();
      await Promise.resolve();
    });
    expect(captureMeasuredAnchor).toHaveBeenCalledTimes(1);
    expect(rafSpy).toHaveBeenCalledTimes(0);

    // While sitting idle awaiting the older page, flushing frames triggers 0 extra rAFs and 0 captures.
    for (let tick = 0; tick < 10; tick += 1) {
      flushAnimationFrames();
    }
    expect(rafSpy).toHaveBeenCalledTimes(0);
    expect(captureMeasuredAnchor).toHaveBeenCalledTimes(1);

    // Multiple scroll + virtual-layout notifications in the same frame coalesce to a single rAF & capture.
    currentAnchorKey = 'row-3';
    currentAnchorOffset = 18;
    scrollEl.dispatchEvent(new Event('scroll'));
    handle.notifyVirtualLayoutChange();
    handle.notifyVirtualLayoutChange();
    expect(rafSpy).toHaveBeenCalledTimes(1);
    expect(captureMeasuredAnchor).toHaveBeenCalledTimes(1);

    flushAnimationFrames();
    expect(captureMeasuredAnchor).toHaveBeenCalledTimes(2);
    // And after that single frame runs, it does NOT reschedule itself while idle.
    expect(rafSpy).toHaveBeenCalledTimes(1);
    expect(rafQueue.size).toBe(0);

    // A genuine ResizeObserver content-height change schedules exactly one frame.
    currentAnchorKey = 'row-2';
    currentAnchorOffset = 12;
    const contentCb = resizeCallbacks.at(-1)!;
    contentCb(
      [{
        target: contentEl,
        contentRect: new DOMRectReadOnly(0, 0, 800, 1400),
      } as unknown as ResizeObserverEntry],
      {} as ResizeObserver,
    );
    expect(rafSpy).toHaveBeenCalledTimes(2);
    flushAnimationFrames();
    expect(captureMeasuredAnchor).toHaveBeenCalledTimes(3);
    expect(rafQueue.size).toBe(0);

    // Trigger a pending rAF right before the older page resolves so we verify cancellation + final capture.
    currentAnchorKey = 'row-1';
    currentAnchorOffset = 9;
    handle.notifyVirtualLayoutChange();
    expect(rafQueue.size).toBe(1);

    await act(async () => {
      resolveOlderPage(true);
      await pendingPromise;
    });

    expect(cancelRafSpy).toHaveBeenCalled();
    expect(captureMeasuredAnchor).toHaveBeenCalledTimes(4);
    expect(settleAnchor).toHaveBeenCalledTimes(1);
    expect(settleAnchor).toHaveBeenCalledWith(
      scrollEl,
      expect.any(Function),
      9,
      expect.any(Function),
      virtualizer,
      4,
    );
    expect(resolveSettledRow).toHaveBeenCalledWith('row-1', undefined, virtualizer);

    viewport.dispose();
  });

  it('reads zero clientHeight across continuous live scroll subscriptions while still triggering near-top pagination', async () => {
    const uaSpy = vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/135.0.0.0');
    vi.stubGlobal('ResizeObserver', class {
      constructor(private readonly cb: ResizeObserverCallback) {}
      observe(target: Element) {
        this.cb(
          [{
            target,
            contentRect: new DOMRectReadOnly(0, 0, 800, 600),
            borderBoxSize: [{ blockSize: 600, inlineSize: 800 }],
            contentBoxSize: [{ blockSize: 600, inlineSize: 800 }],
            devicePixelContentBoxSize: [{ blockSize: 600, inlineSize: 800 }],
          } as unknown as ResizeObserverEntry],
          this as unknown as ResizeObserver,
        );
      }
      unobserve() {}
      disconnect() {}
    });

    const scrollEl = document.createElement('div');
    scrollEl.setAttribute('data-transcript-scroll', '');
    let scrollTop = 2400;
    let clientHeightReads = 0;
    Object.defineProperties(scrollEl, {
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => { scrollTop = value; },
      },
      scrollHeight: { configurable: true, get: () => 5000 },
      clientHeight: {
        configurable: true,
        get: () => {
          clientHeightReads += 1;
          return 600;
        },
      },
      clientWidth: { configurable: true, get: () => 800 },
    });
    document.body.append(scrollEl);

    const viewport: TimelineViewport = attachTimelineViewport(scrollEl);
    const virtualizer = {
      options: { getItemKey: (index: number) => `row-${index}` },
    } as unknown as TranscriptVirtualizer;
    const onLoadOlder = vi.fn(async () => false);
    const state: SessionViewState = {
      ...createViewState('sess-older-zero-read'),
      loaded: true,
      hasMoreHistory: true,
      blocks: [
        { kind: 'user', id: 'u-1', turnId: 't1', text: 'hello', createdAt: '2026-01-01T00:00:00.000Z' },
        { kind: 'assistant', id: 'a-1', turnId: 't1', text: 'world', streaming: false, createdAt: '2026-01-01T00:00:01.000Z' },
      ],
    };

    function Harness() {
      const viewportRef = useRef<TimelineViewport | null>(viewport);
      const scrollRef = useRef<HTMLDivElement | null>(scrollEl);
      const virtualizerRef = useRef<TranscriptVirtualizer | null>(virtualizer);
      const stateRef = useRef(state);
      const visibleRef = useRef(true);
      const readingIntentRef = useRef(0);
      useOlderHistoryPagination({
        viewportRef,
        scrollElement: scrollEl,
        scrollRef,
        virtualizerRef,
        controller: undefined,
        agentId: 'main',
        state,
        stateRef,
        visible: true,
        visibleRef,
        loaded: true,
        loadError: undefined,
        virtualNodesLength: 20,
        readingIntentRef,
        onLoadOlder,
        captureMeasuredAnchor: () => ({ atEnd: false, key: 'row-5', offset: 0 }),
        resolveFoldMemberId: () => undefined,
        resolveSettledRow: () => undefined,
        settleAnchor: async () => undefined,
        holdProgrammaticScroll: () => () => undefined,
        onUserDirection: () => undefined,
      });
      return null;
    }

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    try {
      await act(async () => {
        root.render(<Harness />);
        await Promise.resolve();
      });

      // Zero counter BEFORE dispatching real upward wheel + scroll burst.
      clientHeightReads = 0;

      // Record upward intent via wheel, then scroll down from 2400 toward 1000 (not near top yet).
      scrollEl.dispatchEvent(new WheelEvent('wheel', { deltaY: -300, bubbles: true }));
      for (const nextTop of [2100, 1800, 1500, 1200]) {
        scrollTop = nextTop;
        scrollEl.dispatchEvent(new Event('scroll'));
      }
      expect(clientHeightReads).toBe(0);
      expect(onLoadOlder).not.toHaveBeenCalled();

      // Continue scrolling upward into the near-top prefetch band: still 0 clientHeight reads, and pagination fires!
      await act(async () => {
        scrollTop = 120;
        scrollEl.dispatchEvent(new Event('scroll'));
        await Promise.resolve();
      });
      expect(clientHeightReads).toBe(0);
      expect(onLoadOlder).toHaveBeenCalledTimes(1);
    } finally {
      viewport.dispose();
      uaSpy.mockRestore();
    }
  });
});
