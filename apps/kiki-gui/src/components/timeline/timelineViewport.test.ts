// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Virtualizer } from '@tanstack/react-virtual';

import {
  applyNavigationToFollow,
  attachTimelineViewport,
  FOLLOWING,
  initialTimelineFollow,
  isTimelineScrollTarget,
  TIMELINE_BOTTOM_LANDING_PX,
  TIMELINE_END_BAND_PX,
  transitionTimelineFollow,
  type TimelineFollow,
  type TimelineNavigation,
} from './timelineViewport';
import { installTranscriptAnchoring, type TranscriptStickController } from '../transcriptVirtualizer';

describe('TimelineFollow 2-state FSM reducer', () => {
  it('starts in following or released { atEnd: false }', () => {
    expect(initialTimelineFollow(true)).toEqual({ mode: 'following' });
    expect(initialTimelineFollow(false)).toEqual({ mode: 'released', atEnd: false });
  });

  it('never drops following on leftEnd or re-arms from released { atEnd: true } before leaving end band', () => {
    // Transient leftEnd during streaming while following is a no-op.
    expect(transitionTimelineFollow(FOLLOWING, { type: 'leftEnd' })).toBe(FOLLOWING);

    // Upward intent releases while still inside end band (`atEnd: true`).
    const releasedNearEnd = transitionTimelineFollow(FOLLOWING, { type: 'navigated' });
    expect(releasedNearEnd).toEqual({ mode: 'released', atEnd: true });

    // Staying in the end band MUST NOT re-arm follow on `reachedEnd`.
    expect(transitionTimelineFollow(releasedNearEnd, { type: 'reachedEnd' })).toBe(releasedNearEnd);

    // Leaving the end band transitions to `{ mode: 'released', atEnd: false }`.
    const releasedAway = transitionTimelineFollow(releasedNearEnd, { type: 'leftEnd' });
    expect(releasedAway).toEqual({ mode: 'released', atEnd: false });

    // Genuine return to bottom after leaving end band re-arms `following`.
    expect(transitionTimelineFollow(releasedAway, { type: 'reachedEnd' })).toBe(FOLLOWING);

    // Explicit Latest (`followEnd`) always re-arms regardless of `atEnd`.
    expect(transitionTimelineFollow(releasedNearEnd, { type: 'followEnd' })).toBe(FOLLOWING);
    expect(transitionTimelineFollow(releasedAway, { type: 'followEnd' })).toBe(FOLLOWING);
  });

  it('distinguishes 80px end band from <=2px bottom landing and ignores growth/clamp/resize/programmatic scroll', () => {
    const canScroll = () => true;
    const baseScroll = {
      source: 'scroll' as const,
      direction: 'none' as const,
      top: 1000,
      prevTop: 1000,
      scrollHeight: 1600,
      clientHeight: 600,
      distanceFromEnd: 0,
      programmatic: false,
      clamped: false,
      contentGrew: false,
      viewportResized: false,
    };

    // Content growth pushing distanceFromEnd > 80px while following never releases.
    expect(
      applyNavigationToFollow(
        FOLLOWING,
        { ...baseScroll, distanceFromEnd: 240, scrollHeight: 1840, contentGrew: true },
        canScroll,
      ),
    ).toBe(FOLLOWING);

    // Layout clamp decreasing scrollTop while following never releases.
    expect(
      applyNavigationToFollow(
        FOLLOWING,
        { ...baseScroll, direction: 'up', top: 800, prevTop: 1000, scrollHeight: 1400, distanceFromEnd: 0, clamped: true },
        canScroll,
      ),
    ).toBe(FOLLOWING);

    // Viewport resize while following never releases.
    expect(
      applyNavigationToFollow(
        FOLLOWING,
        { ...baseScroll, distanceFromEnd: 120, clientHeight: 480, viewportResized: true },
        canScroll,
      ),
    ).toBe(FOLLOWING);

    // Programmatic restore landing at distanceFromEnd = 0 while released never re-arms.
    const releasedAway: TimelineFollow = { mode: 'released', atEnd: false };
    expect(
      applyNavigationToFollow(
        releasedAway,
        { ...baseScroll, direction: 'down', top: 1000, prevTop: 400, distanceFromEnd: 0, programmatic: true },
        canScroll,
      ),
    ).toBe(releasedAway);

    // Scrolling down into the 80px end band (e.g. 40px from end) does NOT re-arm;
    // landing within <=2px does.
    expect(
      applyNavigationToFollow(
        releasedAway,
        { ...baseScroll, direction: 'down', top: 960, prevTop: 400, distanceFromEnd: 40 },
        canScroll,
      ),
    ).toBe(releasedAway);
    expect(
      applyNavigationToFollow(
        releasedAway,
        { ...baseScroll, direction: 'down', top: 998.5, prevTop: 960, distanceFromEnd: 1.5 },
        canScroll,
      ),
    ).toBe(FOLLOWING);
    expect(TIMELINE_END_BAND_PX).toBe(80);
    expect(TIMELINE_BOTTOM_LANDING_PX).toBe(2);
  });
});

describe('attachTimelineViewport single DOM input bus', () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function makeScroller(initial: { scrollHeight: number; clientHeight: number; scrollTop: number; clientWidth?: number }) {
    const scroll = document.createElement('div');
    document.body.append(scroll);
    let height = initial.scrollHeight;
    let clientH = initial.clientHeight;
    let clientW = initial.clientWidth ?? 760;
    let top = initial.scrollTop;
    let dprOffset = 0;

    Object.defineProperties(scroll, {
      scrollHeight: { get: () => height, configurable: true },
      clientHeight: { get: () => clientH, configurable: true },
      clientWidth: { get: () => clientW, configurable: true },
      scrollTop: {
        get: () => top,
        set: (value: number) => {
          const max = Math.max(0, height - clientH);
          top = Math.max(0, Math.min(value + dprOffset, max));
        },
        configurable: true,
      },
    });

    const viewport = attachTimelineViewport(scroll);
    const events: TimelineNavigation[] = [];
    viewport.subscribe((nav) => events.push(nav));
    cleanups.push(() => { viewport.dispose(); scroll.remove(); });

    return {
      scroll,
      viewport,
      events,
      setScrollHeight: (next: number) => { height = next; },
      setClientHeight: (next: number) => { clientH = next; },
      setClientWidth: (next: number) => { clientW = next; },
      setRawScrollTop: (next: number) => { top = next; },
      setDprOffset: (offset: number) => { dprOffset = offset; },
    };
  }

  it('captures actual post-write scrollTop for fractional-DPR safety without false follow escape', () => {
    const t = makeScroller({ scrollHeight: 1441, clientHeight: 600, scrollTop: 841 });
    let follow: TimelineFollow = FOLLOWING;
    t.viewport.subscribe((nav) => {
      follow = applyNavigationToFollow(follow, nav, t.viewport.contentScrollsUp);
    });

    // Simulate fractional DPR rounding: ask for 841, browser lands at 840.909.
    t.setDprOffset(-0.091);
    const release = t.viewport.holdProgrammaticScroll();
    t.scroll.scrollTop = 841;
    t.viewport.recordProgrammaticWrite();
    release();
    expect(t.scroll.scrollTop).toBeCloseTo(840.909, 3);

    // Subsequent async native scroll event arrives at actual reached 840.909.
    t.scroll.dispatchEvent(new Event('scroll'));
    expect(t.events.at(-1)).toMatchObject({ source: 'scroll', programmatic: true });
    expect(follow).toBe(FOLLOWING);
  });

  it('ref-counts holdProgrammaticScroll idempotently across overlapping holds', () => {
    const t = makeScroller({ scrollHeight: 2000, clientHeight: 600, scrollTop: 1400 });
    const releaseA = t.viewport.holdProgrammaticScroll();
    const releaseB = t.viewport.holdProgrammaticScroll();
    expect(t.viewport.isProgrammaticScrollActive()).toBe(true);

    // Double-releasing A must not release B's hold.
    releaseA();
    releaseA();
    expect(t.viewport.isProgrammaticScrollActive()).toBe(true);

    t.scroll.scrollTop = 500;
    t.scroll.dispatchEvent(new Event('scroll'));
    expect(t.events.at(-1)).toMatchObject({ source: 'scroll', programmatic: true });

    releaseB();
    expect(t.viewport.isProgrammaticScrollActive()).toBe(false);
  });

  it('ignores horizontal wheel, zoom wheel, editable/consumed keys, and nested scrollers', () => {
    const t = makeScroller({ scrollHeight: 2000, clientHeight: 600, scrollTop: 1400 });

    // Horizontal wheel, Shift+wheel, horizontal-dominant swipe, & pinch-zoom wheel.
    t.scroll.dispatchEvent(new WheelEvent('wheel', { deltaX: 120, deltaY: 0, bubbles: true }));
    t.scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, shiftKey: true, bubbles: true }));
    t.scroll.dispatchEvent(new WheelEvent('wheel', { deltaX: 80, deltaY: -10, bubbles: true }));
    t.scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, ctrlKey: true, bubbles: true }));
    t.scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, metaKey: true, bubbles: true }));
    expect(t.events).toEqual([]);

    // Editable input & defaultPrevented key.
    const input = document.createElement('textarea');
    t.scroll.append(input);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true }));
    const prevented = new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true, cancelable: true });
    prevented.preventDefault();
    t.scroll.dispatchEvent(prevented);
    expect(t.events).toEqual([]);

    // Nested scroller with room to scroll up consumes wheel & key gestures.
    const nested = document.createElement('div');
    nested.style.overflowY = 'auto';
    Object.defineProperties(nested, {
      scrollHeight: { value: 400, configurable: true },
      clientHeight: { value: 100, configurable: true },
      scrollTop: { value: 50, configurable: true, writable: true },
    });
    const inner = document.createElement('pre');
    nested.append(inner);
    t.scroll.append(nested);

    expect(isTimelineScrollTarget(inner, t.scroll, -120)).toBe(false);
    inner.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
    inner.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    expect(t.events).toEqual([]);

    // Once nested scroller reaches its top boundary (and lacks overscroll-behavior: contain),
    // upward wheel chains to the timeline.
    nested.scrollTop = 0;
    expect(isTimelineScrollTarget(inner, t.scroll, -120)).toBe(true);
    inner.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
    expect(t.events).toEqual([{ source: 'wheel', direction: 'up' }]);

    // overscroll-behavior-y: contain still keeps the gesture inside the nested scroller.
    nested.style.overscrollBehaviorY = 'contain';
    expect(isTimelineScrollTarget(inner, t.scroll, -120)).toBe(false);
  });

  it('never samples hidden zero-height pane geometry into scroll baselines or releases follow', () => {
    const t = makeScroller({ scrollHeight: 2000, clientHeight: 600, scrollTop: 1400 });
    let follow: TimelineFollow = FOLLOWING;
    t.viewport.subscribe((nav) => {
      follow = applyNavigationToFollow(follow, nav, t.viewport.contentScrollsUp);
    });

    // Hide pane: browser reports clientHeight 0 and scrollTop 0.
    t.setClientHeight(0);
    t.setRawScrollTop(0);
    t.scroll.dispatchEvent(new Event('scroll'));
    expect(t.events).toEqual([]);
    expect(follow).toBe(FOLLOWING);
  });

  it('preserves follow across viewport growth clamp (closing keyboard or shrinking composer)', () => {
    const observers: (() => void)[] = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: () => void) { observers.push(cb); }
      observe() {}
      disconnect() {}
    });

    const t = makeScroller({ scrollHeight: 4000, clientHeight: 450, scrollTop: 3550 });
    let follow: TimelineFollow = FOLLOWING;
    const resizes: { movedManually: boolean; clamped: boolean }[] = [];
    t.viewport.subscribe((nav) => {
      follow = applyNavigationToFollow(follow, nav, t.viewport.contentScrollsUp);
    });
    t.viewport.subscribeResize((r) => {
      resizes.push({ movedManually: r.movedManually, clamped: r.clamped });
      if (r.movedManually) follow = transitionTimelineFollow(follow, { type: 'navigated' });
    });

    // Viewport grows 450 -> 800; browser clamps scrollTop 3550 -> 3200.
    t.setClientHeight(800);
    t.setRawScrollTop(3200);
    for (const cb of observers) cb();
    t.scroll.dispatchEvent(new Event('scroll'));

    expect(resizes).toEqual([{ movedManually: false, clamped: true }]);
    expect(follow).toBe(FOLLOWING);
  });

  it('preserves follow when scroll fires before ResizeObserver across >80px composer grow and shrink', () => {
    const observers: (() => void)[] = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: () => void) { observers.push(cb); }
      observe() {}
      disconnect() {}
    });

    const t = makeScroller({ scrollHeight: 4000, clientHeight: 800, scrollTop: 3200 });
    let follow: TimelineFollow = FOLLOWING;
    const resizes: { movedManually: boolean; clamped: boolean; nextHeight: number }[] = [];
    t.viewport.subscribe((nav) => {
      follow = applyNavigationToFollow(follow, nav, t.viewport.contentScrollsUp);
    });
    t.viewport.subscribeResize((r) => {
      resizes.push({ movedManually: r.movedManually, clamped: r.clamped, nextHeight: r.nextHeight });
      if (r.movedManually) {
        follow = transitionTimelineFollow(follow, { type: 'navigated' });
        return;
      }
      if (follow.mode === 'following' && r.nextHeight < r.prevHeight && r.scrollHeight - r.nextHeight - r.scrollTop > 0.5) {
        const release = t.viewport.holdProgrammaticScroll('resize');
        t.scroll.scrollTop = r.scrollHeight - r.nextHeight;
        t.viewport.recordProgrammaticWrite('resize');
        release();
      }
    });

    // Composer expands by 200px (viewport shrinks 800 -> 600); scroll fires before RO.
    t.setClientHeight(600);
    t.scroll.dispatchEvent(new Event('scroll'));
    for (const cb of observers) cb();
    expect(follow).toBe(FOLLOWING);
    expect(t.scroll.scrollTop).toBe(3400);

    // Composer shrinks back by 200px (viewport grows 600 -> 800); browser clamps 3400 -> 3200
    // and fires scroll BEFORE ResizeObserver.
    t.setClientHeight(800);
    t.setRawScrollTop(3200);
    t.scroll.dispatchEvent(new Event('scroll'));
    for (const cb of observers) cb();
    expect(resizes).toEqual([
      { movedManually: false, clamped: false, nextHeight: 600 },
      { movedManually: false, clamped: true, nextHeight: 800 },
    ]);
    expect(follow).toBe(FOLLOWING);
  });

  it('preserves follow across same-frame viewport grow-then-shrink bounce and simultaneous content-shrink clamp', () => {
    const observers: (() => void)[] = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: () => void) { observers.push(cb); }
      observe() {}
      disconnect() {}
    });

    // Simulate mobile composer focus: viewport grows 636 -> 670 (clamping 829 -> 795)
    // and send pill swaps +6px (670 -> 664, nextMax = 801) before RO/scroll deliver.
    const t = makeScroller({ scrollHeight: 1465, clientHeight: 636, scrollTop: 829 });
    let follow: TimelineFollow = FOLLOWING;
    t.viewport.subscribe((nav) => {
      follow = applyNavigationToFollow(follow, nav, t.viewport.contentScrollsUp);
    });
    t.viewport.subscribeResize((r) => {
      if (r.movedManually) follow = transitionTimelineFollow(follow, { type: 'navigated' });
    });

    t.setClientHeight(664);
    t.setRawScrollTop(795);
    t.scroll.dispatchEvent(new Event('scroll'));
    for (const cb of observers) cb();
    expect(follow).toBe(FOLLOWING);

    // Simultaneous content shrink (1668 -> 1299, clamping 967 -> 598) + viewport shrink (701 -> 636).
    const t2 = makeScroller({ scrollHeight: 1668, clientHeight: 701, scrollTop: 967 });
    let follow2: TimelineFollow = FOLLOWING;
    const resizes2: { movedManually: boolean; clamped: boolean }[] = [];
    t2.viewport.subscribeResize((r) => {
      resizes2.push({ movedManually: r.movedManually, clamped: r.clamped });
      if (r.movedManually) follow2 = transitionTimelineFollow(follow2, { type: 'navigated' });
    });
    t2.setScrollHeight(1299);
    t2.setClientHeight(636);
    t2.setRawScrollTop(598);
    for (const cb of observers) cb();
    expect(resizes2).toEqual([{ movedManually: false, clamped: true }]);
    expect(follow2).toBe(FOLLOWING);

    // Gesture-less upward scroll (-40px, simulating native OS scrollbar click/drag
    // with unchanged scrollHeight/clientHeight) 40ms after a resize/streaming pin
    // MUST NOT be treated as clamped and MUST release follow immediately.
    const t3 = makeScroller({ scrollHeight: 5834, clientHeight: 696, scrollTop: 5138 });
    let follow3: TimelineFollow = FOLLOWING;
    t3.viewport.subscribe((nav) => {
      follow3 = applyNavigationToFollow(follow3, nav, t3.viewport.contentScrollsUp);
    });
    t3.viewport.recordProgrammaticWrite('resize');
    t3.setRawScrollTop(5098);
    t3.scroll.dispatchEvent(new Event('scroll'));
    expect(t3.events.at(-1)).toMatchObject({ source: 'scroll', clamped: false, direction: 'up', distanceFromEnd: 40 });
    expect(follow3).toEqual({ mode: 'released', atEnd: true });
    expect(t3.scroll.scrollTop).toBe(5098);

    // Clicking the scrollbar hit zone while at bottom records scrollbar intent and
    // releases follow immediately without waiting for pointermove.
    const t4 = makeScroller({ scrollHeight: 4000, clientHeight: 600, scrollTop: 3400, clientWidth: 760 });
    let follow4: TimelineFollow = FOLLOWING;
    t4.viewport.subscribe((nav) => {
      follow4 = applyNavigationToFollow(follow4, nav, t4.viewport.contentScrollsUp);
    });
    const down = new MouseEvent('pointerdown', { bubbles: true, clientY: 500 });
    Object.defineProperty(down, 'offsetX', { value: 755 });
    t4.scroll.dispatchEvent(down);
    expect(follow4).toEqual({ mode: 'released', atEnd: true });
    t4.scroll.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));

    // Downward scrollTop movement observed during ResizeObserver MUST NOT set
    // movedManually: true or detach follow.
    const t5 = makeScroller({ scrollHeight: 4000, clientHeight: 600, scrollTop: 3300 });
    let follow5: TimelineFollow = FOLLOWING;
    const resizes5: { movedManually: boolean; clamped: boolean }[] = [];
    t5.viewport.subscribeResize((r) => {
      resizes5.push({ movedManually: r.movedManually, clamped: r.clamped });
      if (r.movedManually) follow5 = transitionTimelineFollow(follow5, { type: 'navigated' });
    });
    t5.setClientHeight(500);
    t5.setRawScrollTop(3450);
    for (const cb of observers) cb();
    expect(resizes5).toEqual([{ movedManually: false, clamped: false }]);
    expect(follow5).toBe(FOLLOWING);
  });

  it('keeps detached near-end TA-F01 prose anchor intact when image arrives right after wheel-up', () => {
    const scroll = document.createElement('div');
    const row = document.createElement('div');
    row.dataset['index'] = '0';
    row.innerHTML = '<div class="kiki-md"><p>Detached near-end prose</p></div>';
    scroll.append(row);
    document.body.append(scroll);

    // At bottom initially: scrollHeight 4000, clientHeight 500 -> max 3500.
    let scrollHeight = 4000;
    let scrollTop = 3500;
    Object.defineProperties(scroll, {
      clientHeight: { value: 500, configurable: true },
      scrollHeight: { get: () => scrollHeight, configurable: true },
      scrollTop: {
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = Math.max(0, Math.min(value, scrollHeight - 500));
        },
        configurable: true,
      },
    });
    const rect = (top: number, height: number) => ({
      x: 0, y: top, top, bottom: top + height, left: 0, right: 760, width: 760, height, toJSON: () => ({}),
    });
    let inset = 150;
    vi.spyOn(scroll, 'getBoundingClientRect').mockImplementation(() => rect(0, 500));
    vi.spyOn(row, 'getBoundingClientRect').mockImplementation(() => rect(3360 - scrollTop, 2000));
    vi.spyOn(row.querySelector('p')!, 'getBoundingClientRect').mockImplementation(() => rect(3360 + inset - scrollTop, 60));

    const viewport = attachTimelineViewport(scroll);
    let follow: TimelineFollow = FOLLOWING;
    viewport.subscribe((nav) => {
      const next = applyNavigationToFollow(follow, nav, viewport.contentScrollsUp);
      const wasFollowing = follow.mode === 'following';
      follow = next;
      if (wasFollowing && follow.mode === 'released') viewport.followReleased();
    });

    const instance = new Virtualizer<HTMLDivElement, HTMLDivElement>({
      count: 1,
      paddingStart: 3360,
      getScrollElement: () => scroll,
      estimateSize: () => 2000,
      getItemKey: () => 'r0',
      scrollToFn: () => {},
      observeElementRect: () => {},
      observeElementOffset: () => {},
      onChange: () => { anchoring.compensateProseAnchor(); },
    });
    instance.scrollElement = scroll;
    instance.scrollOffset = scrollTop;
    instance.elementsCache.set('r0', row);
    instance.itemSizeCache.set('r0', 2000);
    instance.getTotalSize();

    const stick: TranscriptStickController = {
      isFollowing: () => follow.mode === 'following',
      stop: () => { follow = transitionTimelineFollow(follow, { type: 'navigated' }); },
      landAtEnd: () => { follow = FOLLOWING; },
    };
    const anchoring = installTranscriptAnchoring(instance, stick, { viewport });
    cleanups.push(() => { anchoring.dispose(); viewport.dispose(); scroll.remove(); });

    // User wheels up 30px (still inside 80px end band -> released { atEnd: true }).
    scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -30, bubbles: true }));
    expect(follow).toEqual({ mode: 'released', atEnd: true });
    scrollTop = 3470;
    instance.scrollOffset = 3470;
    scroll.dispatchEvent(new Event('scroll'));

    const beforeParagraphTop = row.querySelector('p')!.getBoundingClientRect().top;

    // Image loads immediately (0ms after scroll input!) adding +440px above paragraph.
    scrollHeight = 4440;
    inset = 590;
    instance.resizeItem(0, 2440);

    const afterParagraphTop = row.querySelector('p')!.getBoundingClientRect().top;
    expect(Math.abs(afterParagraphTop - beforeParagraphTop)).toBeLessThanOrEqual(2);
    expect(scrollTop).toBe(3910);
    // Must stay released (never re-arm follow from programmatic TA-F01 compensation).
    expect(follow).toEqual({ mode: 'released', atEnd: true });
  });

  it('clears scrollbarPointerActive on window pointerup/pointercancel outside scrollNode and removes listeners on dispose', () => {
    const observers: (() => void)[] = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: () => void) { observers.push(cb); }
      observe() {}
      disconnect() {}
    });

    const runReleaseCase = (releaseEventType: 'pointerup' | 'pointercancel') => {
      const t = makeScroller({ scrollHeight: 4000, clientHeight: 600, scrollTop: 3400, clientWidth: 760 });
      const resizes: { movedManually: boolean; clamped: boolean }[] = [];
      t.viewport.subscribeResize((r) => {
        resizes.push({ movedManually: r.movedManually, clamped: r.clamped });
      });

      // Start dragging the scrollbar hit zone inside scrollNode.
      const down = new MouseEvent('pointerdown', { bubbles: true, clientY: 500 });
      Object.defineProperty(down, 'offsetX', { value: 755 });
      t.scroll.dispatchEvent(down);

      // Release outside scrollNode (dispatched directly on window, not scrollNode).
      window.dispatchEvent(new MouseEvent(releaseEventType));

      // Subsequent viewport growth clamp MUST recognize `clamped: true` (not suppressed by stale scrollbarPointerActive),
      // both on the scroll event and on the ResizeObserver callback.
      t.setClientHeight(800);
      t.setRawScrollTop(3200);
      t.scroll.dispatchEvent(new Event('scroll'));
      for (const cb of observers) cb();

      expect(t.events.at(-1)).toMatchObject({ source: 'scroll', clamped: true });
      expect(resizes).toEqual([{ movedManually: false, clamped: true }]);
      t.viewport.dispose();
    };

    runReleaseCase('pointerup');
    runReleaseCase('pointercancel');

    // Verify dispose() unregisters both window listeners cleanly.
    const removeSpy = vi.spyOn(window, 'removeEventListener');
    const tCleanup = makeScroller({ scrollHeight: 2000, clientHeight: 600, scrollTop: 1400 });
    tCleanup.viewport.dispose();
    expect(removeSpy).toHaveBeenCalledWith('pointerup', expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith('pointercancel', expect.any(Function));
    removeSpy.mockRestore();
  });

  it('reports prevWidth/nextWidth changes on the single ResizeObserver without firing on sub-pixel noise', () => {
    const observers: ((entries?: readonly { contentRect: { width: number; height: number } }[]) => void)[] = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: (entries?: readonly { contentRect: { width: number; height: number } }[]) => void) {
        observers.push(cb);
      }
      observe() {}
      disconnect() {}
    });

    const t = makeScroller({ scrollHeight: 2400, clientHeight: 600, clientWidth: 760, scrollTop: 1800 });
    expect(observers).toHaveLength(1);

    const resizes: { prevWidth: number; nextWidth: number; prevHeight: number; nextHeight: number }[] = [];
    const rects: { width: number; height: number }[] = [];
    t.viewport.subscribeResize((r) => {
      resizes.push({
        prevWidth: r.prevWidth,
        nextWidth: r.nextWidth,
        prevHeight: r.prevHeight,
        nextHeight: r.nextHeight,
      });
    });
    t.viewport.subscribeRect((rect) => { rects.push(rect); });

    // Sub-0.5px width jitter must not fire.
    t.setClientWidth(760.3);
    observers[0]!([{ contentRect: { width: 760.3, height: 600 } }]);
    expect(resizes).toEqual([]);
    expect(rects).toEqual([]);

    // Opening inspector rail narrows viewport 760 -> 500 with unchanged height.
    t.setClientWidth(500);
    observers[0]!([{ contentRect: { width: 500, height: 600 } }]);
    expect(resizes).toEqual([
      { prevWidth: 760, nextWidth: 500, prevHeight: 600, nextHeight: 600 },
    ]);
    expect(rects).toEqual([{ width: 500, height: 600 }]);

    // Closing inspector rail widens viewport 500 -> 760 and simultaneously changes height 600 -> 640.
    t.setClientWidth(760);
    t.setClientHeight(640);
    observers[0]!([{ contentRect: { width: 760, height: 640 } }]);
    expect(resizes).toEqual([
      { prevWidth: 760, nextWidth: 500, prevHeight: 600, nextHeight: 600 },
      { prevWidth: 500, nextWidth: 760, prevHeight: 600, nextHeight: 640 },
    ]);
    expect(rects).toEqual([
      { width: 500, height: 600 },
      { width: 760, height: 640 },
    ]);
  });

  it('emits upward key navigation on Shift+Space while still ignoring Shift+ArrowUp', () => {
    const t = makeScroller({ scrollHeight: 2000, clientHeight: 600, scrollTop: 1400 });
    let follow: TimelineFollow = FOLLOWING;
    t.viewport.subscribe((nav) => {
      follow = applyNavigationToFollow(follow, nav, t.viewport.contentScrollsUp);
    });

    t.scroll.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', shiftKey: true, bubbles: true }));
    expect(t.events).toEqual([]);
    expect(follow).toBe(FOLLOWING);

    t.scroll.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', shiftKey: true, bubbles: true }));
    expect(t.events).toEqual([{ source: 'key', key: ' ', direction: 'up' }]);
    expect(follow).toEqual({ mode: 'released', atEnd: true });
  });

  it('tracks programmatic resize offsets for same-frame scroll-compensation tolerance', () => {
    const t = makeScroller({ scrollHeight: 2400, clientHeight: 600, scrollTop: 900 });
    expect(t.viewport.isAtProgrammaticResizeOffset(900)).toBe(false);

    const release = t.viewport.holdProgrammaticScroll('resize');
    t.scroll.scrollTop = 980;
    t.viewport.recordProgrammaticWrite('resize');
    release();

    expect(t.viewport.isAtProgrammaticResizeOffset(980)).toBe(true);
    expect(t.viewport.isAtProgrammaticResizeOffset(980.8)).toBe(true);
    expect(t.viewport.isAtProgrammaticResizeOffset(900)).toBe(false);

    // Consuming a matching scroll event clears the pending programmatic write marker.
    t.scroll.dispatchEvent(new Event('scroll'));
    expect(t.viewport.isAtProgrammaticResizeOffset(980)).toBe(false);
  });

  it('keeps follow pinned across width-only reflow scroll clamps without user input and only advances intentId on user gestures', () => {
    const observers: ((entries?: readonly { contentRect: { width: number; height: number } }[]) => void)[] = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: (entries?: readonly { contentRect: { width: number; height: number } }[]) => void) {
        observers.push(cb);
      }
      observe() {}
      disconnect() {}
    });

    const t = makeScroller({ scrollHeight: 3000, clientHeight: 600, clientWidth: 900, scrollTop: 2400 });
    let follow: TimelineFollow = FOLLOWING;
    const resizes: { prevWidth: number; nextWidth: number; movedManually: boolean }[] = [];
    t.viewport.subscribe((nav) => {
      follow = applyNavigationToFollow(follow, nav, t.viewport.contentScrollsUp);
    });
    t.viewport.subscribeResize((r) => {
      resizes.push({ prevWidth: r.prevWidth, nextWidth: r.nextWidth, movedManually: r.movedManually });
    });
    // Establish initial observed viewport rect at width 900.
    observers[0]!([{ contentRect: { width: 900, height: 600 } }]);
    resizes.length = 0;

    const intentBefore = t.viewport.getIntentId();
    // Simulate sidebar/subagent split narrowing width 900 -> 520 and browser lowering scrollTop with no user input.
    t.setClientWidth(520);
    t.setRawScrollTop(2100);
    t.scroll.dispatchEvent(new Event('scroll'));
    observers[0]!([{ contentRect: { width: 520, height: 600 } }]);

    expect(t.viewport.getIntentId()).toBe(intentBefore);
    expect(t.events.at(-1)).toMatchObject({ source: 'scroll', clamped: true });
    expect(resizes).toEqual([{ prevWidth: 900, nextWidth: 520, movedManually: false }]);
    expect(follow).toBe(FOLLOWING);

    // Real user wheel input advances intentId and releases follow.
    t.scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -80, bubbles: true }));
    expect(t.viewport.getIntentId()).toBeGreaterThan(intentBefore);
    expect(follow).toEqual({ mode: 'released', atEnd: true });
    t.viewport.dispose();
  });
});
