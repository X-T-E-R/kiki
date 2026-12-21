// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Virtualizer, type VirtualItem } from '@tanstack/react-virtual';

import { attachTimelineViewport } from './timeline/timelineViewport';
import {
  installTranscriptAnchoring,
  measureTranscriptRow,
  observeRowMutations,
  reconcileMountedRows,
  shouldCompensateRowResize,
  type RowResize,
  type TranscriptStickController,
} from './transcriptVirtualizer';

const base: RowResize = {
  itemStart: 0,
  itemSize: 120,
  firstMeasure: false,
  scrollOffset: 1000,
  distanceFromEnd: 500,
  endThreshold: 80,
};

describe('shouldCompensateRowResize', () => {
  it('keeps the bottom pinned while following the end, wherever the row is', () => {
    expect(shouldCompensateRowResize({ ...base, itemStart: 1200, distanceFromEnd: 40 })).toBe(true);
  });

  it('compensates a re-measured row that sits entirely above the viewport', () => {
    expect(shouldCompensateRowResize({ ...base, itemStart: 700, itemSize: 300 })).toBe(true);
  });

  it('does not drag the view for a row spanning the viewport top', () => {
    // A long answer streaming, or a block the reader just expanded.
    expect(shouldCompensateRowResize({ ...base, itemStart: 900, itemSize: 400 })).toBe(false);
  });

  it('does not move the view for rows below the viewport top', () => {
    expect(shouldCompensateRowResize({ ...base, itemStart: 1100 })).toBe(false);
  });

  it('corrects a first measurement whose estimated top was above the viewport', () => {
    expect(shouldCompensateRowResize({ ...base, itemStart: 950, firstMeasure: true })).toBe(true);
    expect(shouldCompensateRowResize({ ...base, itemStart: 1000, firstMeasure: true })).toBe(false);
  });
});

describe('stick-to-bottom + shouldAdjustScrollPositionOnItemSizeChange integration', () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); vi.restoreAllMocks(); });

  function setup({ sizer, scrollTop, following = true }: { sizer: number; scrollTop: number; following?: boolean }) {
    const scroll = document.createElement('div');
    document.body.append(scroll);
    let top = scrollTop;
    let isFollowing = following;
    const changes: number[] = [];
    Object.defineProperty(scroll, 'clientHeight', { get: () => 500, configurable: true });
    Object.defineProperty(scroll, 'scrollHeight', { get: () => sizer, configurable: true });
    Object.defineProperty(scroll, 'scrollTop', {
      get: () => top,
      set: (value: number) => {
        const next = Math.max(0, Math.min(value, sizer - 500));
        if (next === top) return;
        top = next;
        changes.push(next);
        scroll.dispatchEvent(new Event('scroll'));
      },
      configurable: true,
    });
    const instance = new Virtualizer<HTMLDivElement, HTMLDivElement>({
      count: 4,
      getScrollElement: () => scroll,
      estimateSize: () => 300,
      getItemKey: (index) => `k${index}`,
      scrollEndThreshold: 80,
      scrollToFn: (offset, options) => { scroll.scrollTop = offset + (options.adjustments ?? 0); },
      observeElementRect: () => {},
      observeElementOffset: () => {},
    });
    instance.scrollElement = scroll;
    instance.scrollOffset = top;
    for (let i = 0; i < 4; i += 1) {
      instance.itemSizeCache.set(`k${i}`, 300);
      const row = document.createElement('div');
      row.dataset['transcriptVirtualItem'] = '';
      row.dataset['index'] = String(i);
      row.dataset['rowKey'] = `k${i}`;
      scroll.append(row);
      instance.elementsCache.set(`k${i}`, row);
    }
    instance.getTotalSize();

    const landAtEnd = vi.fn(() => {
      isFollowing = true;
      scroll.scrollTop = sizer - 500;
      instance.scrollOffset = scroll.scrollTop;
    });
    const stop = vi.fn(() => {
      isFollowing = false;
    });
    const stick: TranscriptStickController = {
      isFollowing: () => isFollowing,
      stop,
      landAtEnd,
    };

    const anchoring = installTranscriptAnchoring(instance, stick);
    cleanups.push(() => { anchoring.dispose(); scroll.remove(); });
    return { scroll, instance, changes, stick, stop, landAtEnd, anchoring };
  }

  it('keeps the bottom pinned on row growth while following bottom', () => {
    const test = setup({ sizer: 1400, scrollTop: 860, following: true });
    test.instance.resizeItem(3, 500);
    expect(test.scroll.scrollTop).toBe(900);
    expect(test.changes).toEqual([900]);
  });

  it('never yanks scrollTop downward after upward wheel, touch, scrollbar drag, or PageUp', () => {
    // 4 rows × 300px = 1200px virtual content; scrollTop 660 puts row 3 at [900..1200] (in/below viewport).
    const test = setup({ sizer: 1200, scrollTop: 660, following: true });
    test.scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -12 }));
    expect(test.stop).toHaveBeenCalledTimes(1);
    expect(test.stick.isFollowing()).toBe(false);
    // Streaming row at bottom expands by +400px: must NOT move scrollTop.
    test.instance.resizeItem(3, 700);
    expect(test.scroll.scrollTop).toBe(660);
    expect(test.changes).toEqual([]);
  });

  it('disengages immediately on keyboard PageUp/ArrowUp/Home when not typing in an input', () => {
    const test = setup({ sizer: 1200, scrollTop: 660, following: true });
    test.scroll.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true }));
    expect(test.stick.isFollowing()).toBe(false);
    test.instance.resizeItem(3, 700);
    expect(test.scroll.scrollTop).toBe(660);
  });

  it('compensates above-viewport row resizes with 0px jump while scrolled away from bottom', () => {
    const test = setup({ sizer: 2000, scrollTop: 650, following: false });
    // Row 0 sits at [0..300], entirely above scrollTop 650. Growing it by +150px
    // shifts scrollTop by +150px so the visible reading line stays at 0px jump.
    test.instance.resizeItem(0, 450);
    expect(test.scroll.scrollTop).toBe(800);
    // Row 3 sits below scrollTop: growing it must NOT move scrollTop.
    test.instance.resizeItem(3, 900);
    expect(test.scroll.scrollTop).toBe(800);
  });

  it('does not yank when a disclosure click disengages stick-to-bottom right before expansion', () => {
    const test = setup({ sizer: 1400, scrollTop: 860, following: true });
    test.stick.stop();
    // Clicked row 3 (visible in viewport, not above scrollTop) expands from 300 -> 700.
    test.instance.resizeItem(3, 700);
    expect(test.scroll.scrollTop).toBe(860);
    expect(test.changes).toEqual([]);
  });
});

describe('in-row prose anchoring', () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); vi.restoreAllMocks(); });

  function setup() {
    const scroll = document.createElement('div');
    const row = document.createElement('div');
    row.dataset['index'] = '0';
    row.innerHTML = '<div class="kiki-md"><p>Reading paragraph</p></div>';
    scroll.append(row);
    document.body.append(scroll);
    scroll.scrollTop = 1000;
    Object.defineProperties(scroll, { clientHeight: { value: 500, configurable: true }, scrollHeight: { value: 4000, configurable: true } });
    const rect = (top: number, height: number) => ({ x: 0, y: top, top, bottom: top + height, left: 0, right: 760, width: 760, height, toJSON: () => ({}) });
    let inset = 130;
    let following = false;
    vi.spyOn(scroll, 'getBoundingClientRect').mockImplementation(() => rect(0, scroll.clientHeight));
    vi.spyOn(row, 'getBoundingClientRect').mockImplementation(() => rect(900 - scroll.scrollTop, 2000));
    vi.spyOn(row.querySelector('p')!, 'getBoundingClientRect').mockImplementation(() => rect(900 + inset - scroll.scrollTop, 70));
    const instance = new Virtualizer<HTMLDivElement, HTMLDivElement>({
      count: 1, getScrollElement: () => scroll, estimateSize: () => 2000, getItemKey: () => 'answer',
      scrollToFn: () => {}, observeElementRect: () => {}, observeElementOffset: () => {},
      onChange: () => { anchoring.compensateProseAnchor(); },
    });
    instance.scrollElement = scroll;
    instance.scrollOffset = scroll.scrollTop;
    instance.elementsCache.set('answer', row);
    instance.itemSizeCache.set('answer', 2000);
    const move = vi.spyOn(instance, 'scrollToOffset');
    const stick: TranscriptStickController = {
      isFollowing: () => following,
      stop: () => { following = false; },
      landAtEnd: () => { following = true; },
    };
    const anchoring = installTranscriptAnchoring(instance, stick);
    cleanups.push(() => { anchoring.dispose(); scroll.remove(); });
    const item: VirtualItem = { index: 0, key: 'answer', start: 900, size: 2000, end: 2900, lane: 0 };
    const resize = (delta = 440, changed = item) => {
      const adjusted = instance.shouldAdjustScrollPositionOnItemSizeChange?.(changed, delta, instance) ?? false;
      if (!adjusted) anchoring.compensateProseAnchor();
      return adjusted;
    };
    return { scroll, row, instance, item, move, resize, anchoring, setInset: (value: number) => { inset = value; }, setFollowing: (value: boolean) => { following = value; }, cleanup: () => { anchoring.dispose(); } };
  }

  it('compensates only the prose inset, not the entire row growth, without nested scrollToOffset or replay', () => {
    const test = setup();
    test.setInset(250);
    expect(test.resize()).toBe(false);
    // Never calls nested instance.scrollToOffset inside shouldAdjustScrollPositionOnItemSizeChange.
    expect(test.move).not.toHaveBeenCalled();
    expect(test.scroll.scrollTop).toBe(1120);
    expect(test.instance.scrollOffset).toBe(1120);
    expect(test.resize()).toBe(false);
    expect(test.scroll.scrollTop).toBe(1120);
  });

  it('leaves growth below the visible prose to the original non-compensating row model', () => {
    const test = setup();
    expect(test.resize()).toBe(false);
    expect(test.scroll.scrollTop).toBe(1000);
    expect(test.move).not.toHaveBeenCalled();
  });

  it('retains the original entire-row-above and near-bottom compensation without a second command', () => {
    const test = setup();
    test.setInset(250);
    expect(test.resize(440, { ...test.item, start: 0, size: 500, end: 500 })).toBe(true);
    expect(test.scroll.scrollTop).toBe(1000);
    test.scroll.scrollTop = 3450;
    test.instance.scrollOffset = 3450;
    test.setFollowing(true);
    expect(test.resize()).toBe(true);
    expect(test.move).not.toHaveBeenCalled();
  });

  it('keeps TA-F01 prose anchoring active when released inside the 80px end band and under CSS zoom', () => {
    const previousZoom = document.documentElement.style.zoom;
    document.documentElement.style.zoom = '1.25';
    try {
      const scroll = document.createElement('div');
      const row = document.createElement('div');
      row.dataset['index'] = '0';
      row.innerHTML = '<div class="kiki-md"><p>Near-end detached paragraph</p></div>';
      scroll.append(row);
      document.body.append(scroll);
      // distanceFromEnd = 4000 - 500 - 3460 = 40px (inside 80px end band, but released!)
      scroll.scrollTop = 3460;
      Object.defineProperties(scroll, {
        clientHeight: { value: 500, configurable: true },
        scrollHeight: { value: 4000, configurable: true },
      });
      const zoom = 1.25;
      const rect = (top: number, height: number) => ({
        x: 0, y: top, top, bottom: top + height, left: 0, right: 760, width: 760, height, toJSON: () => ({}),
      });
      let layoutInset = 130;
      vi.spyOn(scroll, 'getBoundingClientRect').mockImplementation(() => rect(0, scroll.clientHeight * zoom));
      vi.spyOn(row, 'getBoundingClientRect').mockImplementation(() => rect((3360 - scroll.scrollTop) * zoom, 2000 * zoom));
      vi.spyOn(row.querySelector('p')!, 'getBoundingClientRect').mockImplementation(() => rect((3360 + layoutInset - scroll.scrollTop) * zoom, 70 * zoom));
      const instance = new Virtualizer<HTMLDivElement, HTMLDivElement>({
        count: 1, getScrollElement: () => scroll, estimateSize: () => 2000, getItemKey: () => 'answer',
        scrollToFn: () => {}, observeElementRect: () => {}, observeElementOffset: () => {},
      });
      instance.scrollElement = scroll;
      instance.scrollOffset = scroll.scrollTop;
      instance.elementsCache.set('answer', row);
      instance.itemSizeCache.set('answer', 2000);
      const stick: TranscriptStickController = {
        isFollowing: () => false,
        stop: () => {},
        landAtEnd: () => {},
      };
      const anchoring = installTranscriptAnchoring(instance, stick);
      cleanups.push(() => { anchoring.dispose(); scroll.remove(); });
      // Simulate scroll input immediately followed by a late-loading 440px image (no 120ms wait).
      scroll.scrollTop = 3455;
      scroll.dispatchEvent(new Event('scroll'));
      layoutInset = 570; // +440 layout px (+550 zoomed px)
      const item: VirtualItem = { index: 0, key: 'answer', start: 3360, size: 2000, end: 5360, lane: 0 };
      expect(instance.shouldAdjustScrollPositionOnItemSizeChange!(item, 440, instance)).toBe(false);
      const delta = anchoring.compensateProseAnchor();
      expect(delta).toBeCloseTo(440, 2);
      expect(scroll.scrollTop).toBeCloseTo(3895, 2);
      expect(instance.scrollOffset).toBeCloseTo(3895, 2);
    } finally {
      document.documentElement.style.zoom = previousZoom;
    }
  });

  it('does not reuse stale prose after user movement, replacement, hidden layout or disposal', () => {
    const moved = setup();
    moved.scroll.scrollTop += 100;
    moved.setInset(250);
    expect(moved.resize()).toBe(false);
    expect(moved.scroll.scrollTop).toBe(1100);
    const replaced = setup();
    replaced.instance.elementsCache.set('answer', document.createElement('div'));
    replaced.setInset(250);
    expect(replaced.resize()).toBe(false);
    expect(replaced.scroll.scrollTop).toBe(1000);
    const hidden = setup();
    Object.defineProperty(hidden.scroll, 'clientHeight', { value: 0 });
    hidden.setInset(250);
    expect(hidden.resize()).toBe(false);
    expect(hidden.scroll.scrollTop).toBe(1000);
    const disposed = setup();
    disposed.cleanup();
    disposed.setInset(250);
    expect(disposed.resize()).toBe(false);
    expect(disposed.scroll.scrollTop).toBe(1000);
  });
});

describe('a shrinking viewport', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  function setup(scrollTop: number, initialFollowing: boolean) {
    const observers: (() => void)[] = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { observers.push(callback); }
      observe() {}
      disconnect() {}
    });
    const scroll = document.createElement('div');
    document.body.append(scroll);
    let height = 800;
    let following = initialFollowing;
    scroll.scrollTop = scrollTop;
    Object.defineProperties(scroll, {
      clientHeight: { get: () => height, configurable: true },
      scrollHeight: { value: 4000, configurable: true },
    });
    const instance = new Virtualizer<HTMLDivElement, HTMLDivElement>({
      count: 0, getScrollElement: () => scroll, estimateSize: () => 100,
      scrollToFn: () => {}, observeElementRect: () => {}, observeElementOffset: () => {},
    });
    instance.scrollElement = scroll;
    const landAtEnd = vi.fn(() => { scroll.scrollTop = 4000 - height; following = true; });
    const stick: TranscriptStickController = {
      isFollowing: () => following,
      stop: () => { following = false; },
      landAtEnd,
    };
    const anchoring = installTranscriptAnchoring(instance, stick);
    const shrink = (next: number) => { height = next; for (const observer of observers) observer(); };
    return { scroll, landAtEnd, shrink, cleanup: () => { anchoring.dispose(); } };
  }

  it('keeps a reader following the end at the end when the keyboard opens', () => {
    const test = setup(3200, true);
    test.shrink(450);
    expect(test.landAtEnd).toHaveBeenCalledOnce();
    expect(test.scroll.scrollTop).toBe(3550);
    test.cleanup();
  });

  it('does not pull an explicit history jump back to the end before its scroll event arrives', () => {
    const test = setup(3200, true);
    test.scroll.scrollTop = 1200;
    test.shrink(700);
    expect(test.landAtEnd).not.toHaveBeenCalled();
    expect(test.scroll.scrollTop).toBe(1200);
    test.shrink(450);
    expect(test.landAtEnd).not.toHaveBeenCalled();
    expect(test.scroll.scrollTop).toBe(1200);
    test.cleanup();
  });

  it('leaves a reader scrolled into history where they were', () => {
    const test = setup(1200, false);
    test.shrink(450);
    expect(test.landAtEnd).not.toHaveBeenCalled();
    expect(test.scroll.scrollTop).toBe(1200);
    test.cleanup();
  });

  it('never drags a reader back down when wheel-up is followed by a viewport shrink', () => {
    const test = setup(3200, true);
    test.scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
    test.scroll.scrollTop = 2600;
    test.shrink(450);
    expect(test.landAtEnd).not.toHaveBeenCalled();
    expect(test.scroll.scrollTop).toBe(2600);
    test.cleanup();
  });
});

describe('hydrated row measurement', () => {
  it('reconciles text/disclosure mutations before the next paint and ignores disposed work', async () => {
    const scroll = document.createElement('div');
    const row = document.createElement('div');
    row.dataset['index'] = '0';
    scroll.append(row);
    document.body.append(scroll);
    let height = 120;
    Object.defineProperty(row, 'offsetHeight', { get: () => height });
    const instance = new Virtualizer<HTMLDivElement, HTMLDivElement>({
      count: 1, getScrollElement: () => scroll, estimateSize: () => 120, getItemKey: () => 'row',
      scrollToFn: () => {}, observeElementRect: () => {}, observeElementOffset: () => {},
    });
    instance.elementsCache.set('row', row);
    instance.itemSizeCache.set('row', 120);
    const resize = vi.spyOn(instance, 'resizeItem');
    const dispose = observeRowMutations(scroll, instance);
    const text = document.createTextNode('preview');
    row.append(text);
    height = 640;
    await new Promise<void>((resolve) => queueMicrotask(() => queueMicrotask(resolve)));
    expect(resize).toHaveBeenLastCalledWith(0, 640);
    resize.mockClear();
    height = 880;
    text.data = 'the complete asynchronous body';
    await new Promise<void>((resolve) => queueMicrotask(() => queueMicrotask(resolve)));
    expect(resize).toHaveBeenLastCalledWith(0, 880);
    resize.mockClear();
    row.className = 'expanded';
    dispose();
    height = 1000;
    await new Promise<void>((resolve) => queueMicrotask(() => queueMicrotask(resolve)));
    expect(resize).not.toHaveBeenCalled();
    scroll.remove();
  });

  it('normalizes fractional getBoundingClientRect heights by root CSS zoom so reconciliation matches ResizeObserver', () => {
    const scroll = document.createElement('div');
    const row = document.createElement('div');
    row.dataset['index'] = '0';
    row.dataset['rowKey'] = 'row';
    scroll.append(row);
    document.body.append(scroll);
    Object.defineProperty(scroll, 'clientHeight', { value: 600, configurable: true });
    const previousZoom = document.documentElement.style.zoom;
    document.documentElement.style.zoom = '1.25';
    try {
      vi.spyOn(row, 'getBoundingClientRect').mockReturnValue({
        x: 0, y: 0, top: 0, bottom: 100.625, left: 0, right: 760, width: 760, height: 100.625, toJSON: () => ({}),
      });
      const instance = new Virtualizer<HTMLDivElement, HTMLDivElement>({
        count: 1, getScrollElement: () => scroll, estimateSize: () => 120, getItemKey: () => 'row',
        scrollToFn: () => {}, observeElementRect: () => {}, observeElementOffset: () => {},
      });
      instance.scrollElement = scroll;
      instance.elementsCache.set('row', row);

      const resizeEntry = { borderBoxSize: [{ blockSize: 80.5, inlineSize: 760 }] } as unknown as ResizeObserverEntry;
      const measuredFromRo = measureTranscriptRow(row, resizeEntry, instance);
      const measuredFromRect = measureTranscriptRow(row, undefined, instance);
      expect(measuredFromRo).toBe(80.5);
      expect(measuredFromRect).toBe(80.5);

      instance.itemSizeCache.set('row', 80.5);
      const resize = vi.spyOn(instance, 'resizeItem');
      expect(reconcileMountedRows(instance, [row])).toBe(false);
      expect(resize).not.toHaveBeenCalled();
    } finally {
      document.documentElement.style.zoom = previousZoom;
      scroll.remove();
      vi.restoreAllMocks();
    }
  });

  it('resamples TA-F01 prose anchor after a programmatic reading restore lands on a new row', () => {
    const scroll = document.createElement('div');
    const rowA = document.createElement('div');
    rowA.dataset['index'] = '0';
    rowA.innerHTML = '<div class="kiki-md"><p>Earlier reply</p></div>';
    const rowB = document.createElement('div');
    rowB.dataset['index'] = '1';
    rowB.innerHTML = '<div class="kiki-md"><p>Restored target paragraph</p></div>';
    scroll.append(rowA, rowB);
    document.body.append(scroll);

    let scrollTop = 0;
    const scrollHeight = 5000;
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
    let rowBInset = 120;
    vi.spyOn(scroll, 'getBoundingClientRect').mockImplementation(() => rect(0, 500));
    vi.spyOn(rowA, 'getBoundingClientRect').mockImplementation(() => rect(0 - scrollTop, 1000));
    vi.spyOn(rowA.querySelector('p')!, 'getBoundingClientRect').mockImplementation(() => rect(80 - scrollTop, 40));
    vi.spyOn(rowB, 'getBoundingClientRect').mockImplementation(() => rect(1000 - scrollTop, 1600));
    vi.spyOn(rowB.querySelector('p')!, 'getBoundingClientRect').mockImplementation(() => rect(1000 + rowBInset - scrollTop, 40));

    let following = false;
    const stick = {
      isFollowing: () => following,
      stop: () => { following = false; },
      landAtEnd: () => { following = true; },
    };
    let handle: ReturnType<typeof installTranscriptAnchoring> | null = null;
    const instance = new Virtualizer<HTMLDivElement, HTMLDivElement>({
      count: 2,
      getScrollElement: () => scroll,
      estimateSize: (index) => (index === 0 ? 1000 : 1600),
      getItemKey: (index) => (index === 0 ? 'row-a' : 'row-b'),
      scrollToFn: () => {},
      observeElementRect: () => {},
      observeElementOffset: () => {},
      onChange: () => { handle?.compensateProseAnchor(); },
    });
    instance.scrollElement = scroll;
    instance._willUpdate();
    instance.getVirtualItems();
    instance.elementsCache.set('row-a', rowA);
    instance.elementsCache.set('row-b', rowB);
    instance.itemSizeCache.set('row-a', 1000);
    instance.itemSizeCache.set('row-b', 1600);
    instance.scrollOffset = scrollTop;

    const viewport = attachTimelineViewport(scroll);
    handle = installTranscriptAnchoring(instance, stick, { viewport });

    try {
      // Programmatic reading restore lands mid-way inside row-b with ZERO manual scroll.
      const release = viewport.holdProgrammaticScroll();
      scroll.scrollTop = 1050;
      viewport.recordProgrammaticWrite();
      instance.scrollOffset = scroll.scrollTop;
      scroll.dispatchEvent(new Event('scroll'));
      release();

      const beforeTop = rowB.querySelector('p')!.getBoundingClientRect().top;
      // Late-loading image grows +160px above the visible paragraph inside row-b.
      rowBInset = 280;
      instance.resizeItem(1, 1760);

      const afterTop = rowB.querySelector('p')!.getBoundingClientRect().top;
      expect(scrollTop).toBe(1210);
      expect(Math.abs(afterTop - beforeTop)).toBeLessThanOrEqual(1);
    } finally {
      handle.dispose();
      viewport.dispose();
      scroll.remove();
      vi.restoreAllMocks();
    }
  });

  it('TA-F01: resamples prose anchor on same-row programmatic Find jump while preserving anchor on preceding-row resize compensation', () => {
    const rect = (top: number, height: number): DOMRect => ({
      top,
      bottom: top + height,
      height,
      left: 0,
      right: 600,
      width: 600,
      x: 0,
      y: top,
      toJSON: () => ({}),
    } as DOMRect);
    const scroll = document.createElement('div');
    document.body.append(scroll);
    let scrollTop = 1020;
    Object.defineProperty(scroll, 'scrollTop', {
      get: () => scrollTop,
      set: (value: number) => { scrollTop = value; },
      configurable: true,
    });
    Object.defineProperty(scroll, 'clientHeight', { value: 600, configurable: true });
    Object.defineProperty(scroll, 'scrollHeight', { value: 3600, configurable: true });
    vi.spyOn(scroll, 'getBoundingClientRect').mockImplementation(() => rect(0, 600));

    const row = document.createElement('div');
    row.dataset['index'] = '0';
    const md = document.createElement('div');
    md.className = 'kiki-md';
    const firstParagraph = document.createElement('p');
    firstParagraph.textContent = 'First paragraph near top of long prose row.';
    const targetParagraph = document.createElement('p');
    targetParagraph.textContent = 'Target Find match further down inside the same row.';
    md.append(firstParagraph, targetParagraph);
    row.append(md);
    scroll.append(row);

    const firstInset = 80;
    let targetInset = 920;
    let rowHeight = 2400;
    vi.spyOn(row, 'getBoundingClientRect').mockImplementation(() => rect(1000 - scrollTop, rowHeight));
    vi.spyOn(firstParagraph, 'getBoundingClientRect').mockImplementation(() => rect(1000 + firstInset - scrollTop, 40));
    vi.spyOn(targetParagraph, 'getBoundingClientRect').mockImplementation(() => rect(1000 + targetInset - scrollTop, 40));

    let following = false;
    const stick = {
      isFollowing: () => following,
      stop: () => { following = false; },
      landAtEnd: () => { following = true; },
    };
    let handle: ReturnType<typeof installTranscriptAnchoring> | null = null;
    const instance = new Virtualizer<HTMLDivElement, HTMLDivElement>({
      count: 1,
      getScrollElement: () => scroll,
      estimateSize: () => rowHeight,
      getItemKey: () => 'long-prose-row',
      scrollToFn: () => {},
      observeElementRect: () => {},
      observeElementOffset: () => {},
      onChange: () => { handle?.compensateProseAnchor(); },
    });
    instance.scrollElement = scroll;
    instance._willUpdate();
    instance.getVirtualItems();
    instance.elementsCache.set('long-prose-row', row);
    instance.itemSizeCache.set('long-prose-row', rowHeight);
    instance.scrollOffset = scrollTop;

    const viewport = attachTimelineViewport(scroll);
    handle = installTranscriptAnchoring(instance, stick, { viewport });

    try {
      // Initial user scroll anchors on firstParagraph near top of row.
      scroll.dispatchEvent(new Event('scroll'));

      // Preceding-row resize compensation keeps existing anchor synced without clobbering it.
      const releaseResize = viewport.holdProgrammaticScroll('resize');
      scroll.scrollTop = 1040;
      viewport.recordProgrammaticWrite('resize');
      instance.scrollOffset = scroll.scrollTop;
      scroll.dispatchEvent(new Event('scroll'));
      releaseResize();

      // Same-row programmatic Find jump scrolls down to targetParagraph (still inside long-prose-row).
      const releaseFind = viewport.holdProgrammaticScroll('navigation');
      scroll.scrollTop = 1880;
      viewport.recordProgrammaticWrite('navigation');
      instance.scrollOffset = scroll.scrollTop;
      scroll.dispatchEvent(new Event('scroll'));
      releaseFind();

      // Late-loading image between firstParagraph and targetParagraph grows +160px.
      const beforeTop = targetParagraph.getBoundingClientRect().top;
      targetInset = 1080;
      rowHeight = 2560;
      instance.resizeItem(0, rowHeight);

      const afterTop = targetParagraph.getBoundingClientRect().top;
      expect(scrollTop).toBe(2040);
      expect(Math.abs(afterTop - beforeTop)).toBeLessThanOrEqual(1);
    } finally {
      handle.dispose();
      viewport.dispose();
      scroll.remove();
      vi.restoreAllMocks();
    }
  });

  it('applies intra-row prose anchor compensation after TanStack adjusts scrollTop for an above-viewport row during width resize, while still bailing out on genuine manual scroll', () => {
    const scroll = document.createElement('div');
    document.body.append(scroll);
    let scrollTop = 1000;
    const scrollHeight = 4000;
    const clientHeight = 600;
    Object.defineProperty(scroll, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => { scrollTop = value; },
    });
    Object.defineProperty(scroll, 'scrollHeight', { configurable: true, get: () => scrollHeight });
    Object.defineProperty(scroll, 'clientHeight', { configurable: true, get: () => clientHeight });
    Object.defineProperty(scroll, 'clientWidth', { configurable: true, get: () => 760 });
    const rect = (top: number, height: number): DOMRect =>
      ({ top, bottom: top + height, height, left: 0, right: 760, width: 760, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
    vi.spyOn(scroll, 'getBoundingClientRect').mockImplementation(() => rect(0, clientHeight));

    const aboveRow = document.createElement('div');
    aboveRow.dataset['index'] = '0';
    aboveRow.dataset['rowKey'] = 'row-above';
    const spanningRow = document.createElement('div');
    spanningRow.dataset['index'] = '1';
    spanningRow.dataset['rowKey'] = 'row-spanning';
    const md = document.createElement('div');
    md.className = 'kiki-md';
    const p1 = document.createElement('p');
    p1.textContent = 'Leading paragraph that wraps taller when narrowed.';
    const p2 = document.createElement('p');
    p2.textContent = 'Target paragraph anchored at viewport top.';
    md.append(p1, p2);
    spanningRow.append(md);
    scroll.append(aboveRow, spanningRow);

    let aboveHeight = 900;
    let spanningHeight = 800;
    let p2Inset = 180;
    vi.spyOn(aboveRow, 'getBoundingClientRect').mockImplementation(() => rect(0 - scrollTop, aboveHeight));
    vi.spyOn(spanningRow, 'getBoundingClientRect').mockImplementation(() => rect(aboveHeight - scrollTop, spanningHeight));
    // p1 sits completely above the viewport top (900 - 1000 = -100, height 80 -> bottom -20)
    // so captureProseAnchor picks p2 (top = +80) as the visible prose anchor.
    vi.spyOn(p1, 'getBoundingClientRect').mockImplementation(() => rect(aboveHeight - scrollTop, 80));
    vi.spyOn(p2, 'getBoundingClientRect').mockImplementation(() => rect(aboveHeight + p2Inset - scrollTop, 40));

    let following = false;
    const stick = {
      isFollowing: () => following,
      stop: () => { following = false; },
      landAtEnd: () => { following = true; },
    };
    const viewport = attachTimelineViewport(scroll);
    let handle: ReturnType<typeof installTranscriptAnchoring> | null = null;
    const instance = new Virtualizer<HTMLDivElement, HTMLDivElement>({
      count: 2,
      getScrollElement: () => scroll,
      estimateSize: (index) => (index === 0 ? aboveHeight : spanningHeight),
      getItemKey: (index) => (index === 0 ? 'row-above' : 'row-spanning'),
      scrollToFn: (offset, options) => {
        const adjustments = options?.adjustments ?? 0;
        const cause = adjustments !== 0 ? 'resize' : 'navigation';
        const release = viewport.holdProgrammaticScroll(cause);
        try {
          scroll.scrollTop = offset + adjustments;
          viewport.recordProgrammaticWrite(cause);
        } finally {
          release();
        }
      },
      observeElementRect: (_inst, cb) => { cb({ width: 760, height: 600 }); },
      observeElementOffset: (_inst, cb) => { cb(scrollTop, false); },
      onChange: () => { handle?.compensateProseAnchor(); },
    });
    const cleanupMount = instance._didMount();
    instance._willUpdate();
    instance.getVirtualItems();
    instance.elementsCache.set('row-above', aboveRow);
    instance.elementsCache.set('row-spanning', spanningRow);
    instance.itemSizeCache.set('row-above', aboveHeight);
    instance.itemSizeCache.set('row-spanning', spanningHeight);
    instance.scrollOffset = scrollTop;

    handle = installTranscriptAnchoring(instance, stick, { viewport });

    try {
      // Capture initial prose anchor at scrollTop=1000 (p2 is at screen top = 80).
      scroll.dispatchEvent(new Event('scroll'));
      const p2TopBefore = p2.getBoundingClientRect().top;

      // Narrowing viewport grows row-above (+70px) and p1 inside row-spanning (+55px)
      // in one synchronous ResizeObserver batch BEFORE any async scroll event arrives.
      aboveHeight = 970;
      p2Inset = 235;
      spanningHeight = 855;
      instance.resizeItem(0, aboveHeight);
      instance.resizeItem(1, spanningHeight);

      // Both above-row (+70) and intra-row prose (+55) adjustments apply cleanly!
      expect(scrollTop).toBe(1125);
      expect(Math.abs(p2.getBoundingClientRect().top - p2TopBefore)).toBeLessThanOrEqual(1);

      // Genuine manual scroll without resize adjustment still causes compensateProseAnchor to bail out.
      scrollTop = 1400; // User scrolled away before async scroll event fires.
      p2Inset = 290;
      spanningHeight = 910;
      instance.resizeItem(1, spanningHeight);
      expect(scrollTop).toBe(1400);
    } finally {
      cleanupMount();
      handle.dispose();
      viewport.dispose();
      scroll.remove();
      vi.restoreAllMocks();
    }
  });

  it('freezes and reconciles the prose reading anchor across width-reflow resizes and cancels immediately on user wheel', () => {
    const observers: ((entries?: readonly { contentRect: { width: number; height: number } }[]) => void)[] = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: (entries?: readonly { contentRect: { width: number; height: number } }[]) => void) {
        observers.push(cb);
      }
      observe() {}
      disconnect() {}
    });

    const scroll = document.createElement('div');
    document.body.append(scroll);
    let scrollTop = 1000;
    let clientWidth = 900;
    const scrollHeight = 4000;
    const clientHeight = 600;
    Object.defineProperty(scroll, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => { scrollTop = value; },
    });
    Object.defineProperty(scroll, 'scrollHeight', { configurable: true, get: () => scrollHeight });
    Object.defineProperty(scroll, 'clientHeight', { configurable: true, get: () => clientHeight });
    Object.defineProperty(scroll, 'clientWidth', { configurable: true, get: () => clientWidth });
    const rect = (top: number, height: number): DOMRect =>
      ({ top, bottom: top + height, height, left: 0, right: clientWidth, width: clientWidth, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
    vi.spyOn(scroll, 'getBoundingClientRect').mockImplementation(() => rect(0, clientHeight));

    const row = document.createElement('div');
    row.dataset['index'] = '0';
    row.dataset['rowKey'] = 'row-prose';
    const md = document.createElement('div');
    md.className = 'kiki-md';
    const para = document.createElement('p');
    para.textContent = 'Paragraph read across sidebar toggle width reflow.';
    md.append(para);
    row.append(md);
    scroll.append(row);

    let paraAbsTop = 1060;
    let rowHeight = 2000;
    vi.spyOn(row, 'getBoundingClientRect').mockImplementation(() => rect(800 - scrollTop, rowHeight));
    vi.spyOn(para, 'getBoundingClientRect').mockImplementation(() => rect(paraAbsTop - scrollTop, 80));

    const stick = { isFollowing: () => false, stop: () => {}, landAtEnd: () => {} };
    const viewport = attachTimelineViewport(scroll);
    let handle: ReturnType<typeof installTranscriptAnchoring> | null = null;
    const instance = new Virtualizer<HTMLDivElement, HTMLDivElement>({
      count: 1,
      getScrollElement: () => scroll,
      estimateSize: () => rowHeight,
      getItemKey: () => 'row-prose',
      scrollToFn: () => {},
      observeElementRect: (_inst, cb) => { cb({ width: clientWidth, height: clientHeight }); },
      observeElementOffset: (_inst, cb) => { cb(scrollTop, false); },
      onChange: () => { handle?.compensateProseAnchor(); },
    });
    const cleanupMount = instance._didMount();
    instance._willUpdate();
    instance.getVirtualItems();
    instance.elementsCache.set('row-prose', row);
    instance.itemSizeCache.set('row-prose', rowHeight);
    instance.scrollOffset = scrollTop;
    handle = installTranscriptAnchoring(instance, stick, { viewport });

    try {
      handle.captureProseAnchor();
      const beforeTop = para.getBoundingClientRect().top;

      // Sidebar opens: width narrows 900 -> 620 and preceding wrapped text pushes para down +140px.
      clientWidth = 620;
      paraAbsTop = 1200;
      rowHeight = 2140;
      for (const cb of observers) cb([{ contentRect: { width: clientWidth, height: clientHeight } }]);
      expect(scrollTop).toBe(1140);
      expect(Math.abs(para.getBoundingClientRect().top - beforeTop)).toBeLessThanOrEqual(0.5);

      // User wheels immediately: width-reflow freeze must cancel and stop rewriting scrollTop.
      scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
      scrollTop = 900;
      paraAbsTop = 1260;
      instance.resizeItem(0, 2200);
      expect(scrollTop).toBe(900);
    } finally {
      cleanupMount();
      handle.dispose();
      viewport.dispose();
      scroll.remove();
      vi.restoreAllMocks();
    }
  });

  it('reconciles newly mounted unmeasured/provisional rows before paint even under live ResizeObserver and preserves firstMeasure until predicate runs', () => {
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    const uaSpy = vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/130.0.0.0');

    const scroll = document.createElement('div');
    document.body.append(scroll);
    let scrollTop = 950;
    let scrollHeight = 3000;
    Object.defineProperties(scroll, {
      clientHeight: { value: 500, configurable: true },
      clientWidth: { value: 760, configurable: true },
      scrollHeight: { get: () => scrollHeight, configurable: true },
      scrollTop: {
        get: () => scrollTop,
        set: (value: number) => { scrollTop = Math.max(0, value); },
        configurable: true,
      },
    });

    // Row 0 (provisional estimate 900 -> actual 350, delta -550) starts at 0 and
    // spans past initial scrollTop=950 if judged with firstMeasure=false, OR sits
    // above scrollTop with firstMeasure=true. Row 1 (unmeasured estimate 800 -> actual 300,
    // delta -500) starts at 900 before row 0 shrinks, then at 350 after row 0 shrinks!
    // Row 2 is already measured (400) and must be skipped without reading its DOM height.
    const row0 = document.createElement('div');
    row0.dataset['index'] = '0';
    row0.dataset['rowKey'] = 'k0';
    const row1 = document.createElement('div');
    row1.dataset['index'] = '1';
    row1.dataset['rowKey'] = 'k1';
    const row2 = document.createElement('div');
    row2.dataset['index'] = '2';
    row2.dataset['rowKey'] = 'k2';
    scroll.append(row0, row1, row2);

    const rect = (height: number): DOMRect =>
      ({ x: 0, y: 0, top: 0, bottom: height, left: 0, right: 760, width: 760, height, toJSON: () => ({}) }) as DOMRect;
    vi.spyOn(row0, 'getBoundingClientRect').mockReturnValue(rect(350));
    vi.spyOn(row1, 'getBoundingClientRect').mockReturnValue(rect(300));
    const row2RectSpy = vi.spyOn(row2, 'getBoundingClientRect').mockReturnValue(rect(400));

    const stick = { isFollowing: () => false, stop: () => {}, landAtEnd: () => {} };
    const scrollToSpy = vi.fn((offset: number, options: { adjustments?: number }) => {
      scroll.scrollTop = offset + (options.adjustments ?? 0);
    });
    const instance = new Virtualizer<HTMLDivElement, HTMLDivElement>({
      count: 3,
      getScrollElement: () => scroll,
      estimateSize: (index) => (index === 0 ? 900 : index === 1 ? 800 : 400),
      getItemKey: (index) => `k${index}`,
      measureElement: measureTranscriptRow,
      scrollToFn: scrollToSpy,
      observeElementRect: (_inst, cb) => { cb({ width: 760, height: 500 }); },
      observeElementOffset: (_inst, cb) => { cb(scrollTop, false); },
    });
    const cleanupMount = instance._didMount();
    instance.scrollElement = scroll;
    instance.scrollOffset = scrollTop;
    instance.elementsCache.set('k0', row0);
    instance.elementsCache.set('k1', row1);
    instance.elementsCache.set('k2', row2);
    instance.itemSizeCache.set('k2', 400);
    // Simulate provisional initial mount of row0 while live ResizeObserver is active.
    const provisionalHeight = measureTranscriptRow(row0, undefined, instance);
    expect(provisionalHeight).toBe(900);
    instance.itemSizeCache.set('k0', provisionalHeight);
    instance.getTotalSize();

    const anchoring = installTranscriptAnchoring(instance, stick);
    try {
      // Simulate scrollTop=950 sitting inside provisional row0's neighbor (row1 at [900..1700]).
      // Reconciling both row0 (provisional: 900->350) and row1 (unmeasured: 800->300) in one
      // pre-paint batch must adjust scrollTop by -550 for row0, refresh row1's start to 350
      // (which is still < adjusted scrollOffset 400!), and adjust scrollTop by -500 -> clamped 0.
      // Let's start scrollTop at 1200 so neither step clamps:
      scrollTop = 1200;
      instance.scrollOffset = 1200;
      scrollHeight = 4000;
      // Put row0 estimate 900 -> 350 (-550), row1 estimate 800 -> 600 (-200).
      vi.spyOn(row1, 'getBoundingClientRect').mockReturnValue(rect(600));

      const changed = reconcileMountedRows(instance);
      expect(changed).toBe(true);
      // Already-measured non-provisional row2 was NOT re-read.
      expect(row2RectSpy).not.toHaveBeenCalled();
      // Both provisional row0 (-550) and unmeasured row1 (-200) compensated in ONE merged scrollTo!
      expect(instance.itemSizeCache.get('k0')).toBe(350);
      expect(instance.itemSizeCache.get('k1')).toBe(600);
      expect(scrollTop).toBe(1200 - 550 - 200);
      expect(scrollToSpy).toHaveBeenCalledTimes(1);

      // Subpixel ResizeObserver jitter within 0.5px of cached size returns exact cached size (zero delta).
      const subpixelEntry = { borderBoxSize: [{ blockSize: 350.4, inlineSize: 760 }] } as unknown as ResizeObserverEntry;
      expect(measureTranscriptRow(row0, subpixelEntry, instance)).toBe(350);

      // A second reconcileMountedRows call after all rows are measured must be a 0-read no-op.
      expect(reconcileMountedRows(instance)).toBe(false);
    } finally {
      cleanupMount();
      anchoring.dispose();
      scroll.remove();
      uaSpy.mockRestore();
      vi.restoreAllMocks();
    }
  });

  it('compensates large streaming row growth (>80px) synchronously while follow FSM is following', () => {
    const scroll = document.createElement('div');
    document.body.append(scroll);
    let scrollTop = 600;
    const scrollHeight = 2000;
    Object.defineProperties(scroll, {
      clientHeight: { value: 500, configurable: true },
      scrollHeight: { get: () => scrollHeight, configurable: true },
      scrollTop: {
        get: () => scrollTop,
        set: (value: number) => { scrollTop = Math.max(0, Math.min(value, scrollHeight - 500)); },
        configurable: true,
      },
    });
    const instance = new Virtualizer<HTMLDivElement, HTMLDivElement>({
      count: 2,
      getScrollElement: () => scroll,
      estimateSize: () => 500,
      getItemKey: (index) => `k${index}`,
      scrollEndThreshold: 80,
      scrollToFn: (offset, options) => { scroll.scrollTop = offset + (options.adjustments ?? 0); },
      observeElementRect: () => {},
      observeElementOffset: () => {},
    });
    instance.scrollElement = scroll;
    instance.scrollOffset = scrollTop;
    instance.itemSizeCache.set('k0', 500);
    instance.itemSizeCache.set('k1', 500);
    instance.getTotalSize();

    // Distance from end is 900px (> 80px threshold) due to a sudden burst, yet FSM is still following.
    const stick = { isFollowing: () => true, stop: () => {}, landAtEnd: () => {} };
    const anchoring = installTranscriptAnchoring(instance, stick);
    try {
      instance.resizeItem(1, 920);
      expect(scrollTop).toBe(1020);
    } finally {
      anchoring.dispose();
      scroll.remove();
    }
  });

  it('reconciles width-reflow prose anchor synchronously on window resize before ResizeObserver fires', () => {
    const scroll = document.createElement('div');
    document.body.append(scroll);
    let scrollTop = 1000;
    let clientWidth = 900;
    Object.defineProperties(scroll, {
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => { scrollTop = value; },
      },
      scrollHeight: { configurable: true, get: () => 4000 },
      clientHeight: { configurable: true, get: () => 600 },
      clientWidth: { configurable: true, get: () => clientWidth },
    });
    const rect = (top: number, height: number): DOMRect =>
      ({ top, bottom: top + height, height, left: 0, right: clientWidth, width: clientWidth, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
    vi.spyOn(scroll, 'getBoundingClientRect').mockImplementation(() => rect(0, 600));

    const row = document.createElement('div');
    row.dataset['index'] = '0';
    row.dataset['rowKey'] = 'row-prose';
    const md = document.createElement('div');
    md.className = 'kiki-md';
    const para = document.createElement('p');
    para.textContent = 'Paragraph read across window resize width reflow.';
    md.append(para);
    row.append(md);
    scroll.append(row);

    let paraAbsTop = 1060;
    vi.spyOn(row, 'getBoundingClientRect').mockImplementation(() => rect(800 - scrollTop, 2000));
    vi.spyOn(para, 'getBoundingClientRect').mockImplementation(() => rect(paraAbsTop - scrollTop, 80));

    const stick = { isFollowing: () => false, stop: () => {}, landAtEnd: () => {} };
    const viewport = attachTimelineViewport(scroll);
    const instance = new Virtualizer<HTMLDivElement, HTMLDivElement>({
      count: 1,
      getScrollElement: () => scroll,
      estimateSize: () => 2000,
      getItemKey: () => 'row-prose',
      scrollToFn: () => {},
      observeElementRect: (_inst, cb) => { cb({ width: clientWidth, height: 600 }); },
      observeElementOffset: (_inst, cb) => { cb(scrollTop, false); },
    });
    const cleanupMount = instance._didMount();
    instance._willUpdate();
    instance.getVirtualItems();
    instance.elementsCache.set('row-prose', row);
    instance.itemSizeCache.set('row-prose', 2000);
    instance.scrollOffset = scrollTop;
    const handle = installTranscriptAnchoring(instance, stick, { viewport });

    try {
      handle.captureProseAnchor();
      const beforeTop = para.getBoundingClientRect().top;

      // Narrow viewport and fire window resize without triggering ResizeObserver yet.
      clientWidth = 520;
      paraAbsTop = 1280;
      window.dispatchEvent(new Event('resize'));
      expect(scrollTop).toBe(1220);
      expect(Math.abs(para.getBoundingClientRect().top - beforeTop)).toBeLessThanOrEqual(0.5);
    } finally {
      cleanupMount();
      handle.dispose();
      viewport.dispose();
      scroll.remove();
      vi.restoreAllMocks();
    }
  });

  it('commits exact-estimate measurements to itemSizeCache and clears provisional marks so steady-state commits do zero reflow and avoid false firstMeasure', () => {
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    const uaSpy = vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/130.0.0.0');

    const scroll = document.createElement('div');
    document.body.append(scroll);
    let scrollTop = 40;
    Object.defineProperties(scroll, {
      clientHeight: { value: 500, configurable: true },
      clientWidth: { value: 760, configurable: true },
      scrollHeight: { value: 2000, configurable: true },
      scrollTop: {
        get: () => scrollTop,
        set: (value: number) => { scrollTop = Math.max(0, value); },
        configurable: true,
      },
    });

    const rect = (height: number): DOMRect =>
      ({ x: 0, y: 0, top: 0, bottom: height, left: 0, right: 760, width: 760, height, toJSON: () => ({}) }) as DOMRect;

    // Row 0 (history-fold 28px) and Row 1 (tool 34px) both render at their EXACT estimates.
    const row0 = document.createElement('div');
    row0.dataset['index'] = '0';
    row0.dataset['rowKey'] = 'fold-exact';
    const row1 = document.createElement('div');
    row1.dataset['index'] = '1';
    row1.dataset['rowKey'] = 'tool-exact';
    scroll.append(row0, row1);

    const row0RectSpy = vi.spyOn(row0, 'getBoundingClientRect').mockReturnValue(rect(28));
    const row1RectSpy = vi.spyOn(row1, 'getBoundingClientRect').mockReturnValue(rect(34));

    const stick = { isFollowing: () => false, stop: () => {}, landAtEnd: () => {} };
    const instance = new Virtualizer<HTMLDivElement, HTMLDivElement>({
      count: 2,
      getScrollElement: () => scroll,
      estimateSize: (index) => (index === 0 ? 28 : 34),
      getItemKey: (index) => (index === 0 ? 'fold-exact' : 'tool-exact'),
      measureElement: measureTranscriptRow,
      scrollToFn: (offset, options) => {
        scroll.scrollTop = offset + (options.adjustments ?? 0);
      },
      observeElementRect: (_inst, cb) => { cb({ width: 760, height: 500 }); },
      observeElementOffset: (_inst, cb) => { cb(scrollTop, false); },
    });
    const cleanupMount = instance._didMount();
    instance.scrollElement = scroll;
    instance.scrollOffset = scrollTop;
    instance.elementsCache.set('fold-exact', row0);
    instance.elementsCache.set('tool-exact', row1);
    instance.getTotalSize();

    const anchoring = installTranscriptAnchoring(instance, stick);
    const resizeSpy = vi.spyOn(instance, 'resizeItem');

    try {
      // Simulate initial live-RO provisional mount for both rows: TanStack resizeItem sees delta===0
      // and leaves itemSizeCache unset while provisionalRowKeys contains both keys.
      expect(measureTranscriptRow(row0, undefined, instance)).toBe(28);
      expect(measureTranscriptRow(row1, undefined, instance)).toBe(34);
      expect(instance.itemSizeCache.has('fold-exact')).toBe(false);
      expect(instance.itemSizeCache.has('tool-exact')).toBe(false);

      // 1. reconcileMountedRows settles exact-estimate row0 into itemSizeCache without calling resizeItem.
      // Remove row1 temporarily so we can verify row1 via measureTranscriptRow(entry !== undefined) next.
      instance.elementsCache.delete('tool-exact');
      expect(reconcileMountedRows(instance)).toBe(false);
      expect(instance.itemSizeCache.get('fold-exact')).toBe(28);
      expect(resizeSpy).not.toHaveBeenCalled();
      expect(row0RectSpy).toHaveBeenCalledTimes(1);

      // Second reconcileMountedRows must perform 0 getBoundingClientRect calls on row0 and return false.
      row0RectSpy.mockClear();
      expect(reconcileMountedRows(instance)).toBe(false);
      expect(row0RectSpy).not.toHaveBeenCalled();

      // 2. ResizeObserver delivery (`entry !== undefined`) for exact-estimate row1 also commits
      // itemSizeCache and clears provisionalRowKeys so later reconcileMountedRows does 0 reads.
      instance.elementsCache.set('tool-exact', row1);
      const roEntry = { borderBoxSize: [{ blockSize: 34, inlineSize: 760 }] } as unknown as ResizeObserverEntry;
      expect(measureTranscriptRow(row1, roEntry, instance)).toBe(34);
      expect(instance.itemSizeCache.get('tool-exact')).toBe(34);
      row1RectSpy.mockClear();
      expect(reconcileMountedRows(instance)).toBe(false);
      expect(row1RectSpy).not.toHaveBeenCalled();

      // 3. Expanding a spanning row whose initial measurement matched estimate must NOT be misclassified
      // as `firstMeasure: true` (row1 spans scrollTop=40: start=28, size=34 -> [28..62]).
      scrollTop = 40;
      instance.scrollOffset = 40;
      instance.resizeItem(1, 234);
      expect(scrollTop).toBe(40);
    } finally {
      cleanupMount();
      anchoring.dispose();
      scroll.remove();
      uaSpy.mockRestore();
      vi.restoreAllMocks();
    }
  });

  it('performs zero clientHeight/rect reads when settled, and defers forced layout during active scrolling under live ResizeObserver', () => {
    const uaSpy = vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/135.0.0.0');
    const scroll = document.createElement('div');
    let scrollTop = 0;
    let clientHeightReads = 0;
    Object.defineProperty(scroll, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (v: number) => { scrollTop = v; },
    });
    Object.defineProperty(scroll, 'clientHeight', {
      configurable: true,
      get: () => {
        clientHeightReads += 1;
        return 500;
      },
    });
    document.body.append(scroll);

    const row = document.createElement('div');
    row.setAttribute('data-index', '0');
    scroll.append(row);
    const rectSpy = vi.spyOn(row, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 84,
      left: 0,
      right: 760,
      width: 760,
      height: 84,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);

    const stick = { isFollowing: () => false, stop: () => {}, landAtEnd: () => {} };
    const instance = new Virtualizer<HTMLDivElement, HTMLDivElement>({
      count: 1,
      getScrollElement: () => scroll,
      estimateSize: () => 40,
      getItemKey: () => 'row-defer',
      measureElement: measureTranscriptRow,
      scrollToFn: (offset, options) => {
        scroll.scrollTop = offset + (options.adjustments ?? 0);
      },
      observeElementRect: (_inst, cb) => { cb({ width: 760, height: 500 }); },
      observeElementOffset: (_inst, cb) => { cb(scrollTop, false); },
    });
    const cleanupMount = instance._didMount();
    instance.scrollElement = scroll;
    instance.scrollOffset = scrollTop;
    instance.elementsCache.set('row-defer', row);
    instance.getTotalSize();

    const anchoring = installTranscriptAnchoring(instance, stick);
    try {
      // Simulate active user scroll: ResizeObserver owns mounted-row measurements,
      // so deferWhileScrolling must skip synchronous clientHeight & getBoundingClientRect reads.
      scroll.dispatchEvent(new Event('scroll'));
      clientHeightReads = 0;
      rectSpy.mockClear();
      expect(reconcileMountedRows(instance, undefined, { deferWhileScrolling: true })).toBe(false);
      expect(clientHeightReads).toBe(0);
      expect(rectSpy).not.toHaveBeenCalled();

      // Explicit non-deferred reconcile still measures provisional/unmeasured rows once.
      expect(reconcileMountedRows(instance)).toBe(true);
      expect(rectSpy).toHaveBeenCalledTimes(1);
      expect(instance.itemSizeCache.get('row-defer')).toBe(84);

      // Once settled into itemSizeCache, repeated reconciles must perform 0 clientHeight & 0 rect reads.
      clientHeightReads = 0;
      rectSpy.mockClear();
      expect(reconcileMountedRows(instance)).toBe(false);
      expect(clientHeightReads).toBe(0);
      expect(rectSpy).not.toHaveBeenCalled();

      // compensateProseAnchor must also perform 0 clientHeight reads when no resize occurred.
      expect(anchoring.compensateProseAnchor()).toBe(0);
      expect(clientHeightReads).toBe(0);
    } finally {
      cleanupMount();
      anchoring.dispose();
      scroll.remove();
      uaSpy.mockRestore();
      vi.restoreAllMocks();
    }
  });

  it('performs zero clientHeight/clientWidth/getBoundingClientRect reads during live scroll event dispatch and restores TA-F01 anchor on scrollend', () => {
    const roCallbacks: ((entries: ResizeObserverEntry[]) => void)[] = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: (entries: ResizeObserverEntry[]) => void) {
        roCallbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    const uaSpy = vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/135.0.0.0');

    const scroll = document.createElement('div');
    let scrollTop = 1020;
    let clientHeightReads = 0;
    let clientWidthReads = 0;
    Object.defineProperties(scroll, {
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => { scrollTop = Math.max(0, value); },
      },
      scrollHeight: { configurable: true, get: () => 4000 },
      clientHeight: {
        configurable: true,
        get: () => {
          clientHeightReads += 1;
          return 600;
        },
      },
      clientWidth: {
        configurable: true,
        get: () => {
          clientWidthReads += 1;
          return 760;
        },
      },
    });
    document.body.append(scroll);

    const rect = (top: number, height: number): DOMRect => ({
      top,
      bottom: top + height,
      height,
      left: 0,
      right: 760,
      width: 760,
      x: 0,
      y: top,
      toJSON: () => ({}),
    } as DOMRect);
    const scrollRectSpy = vi.spyOn(scroll, 'getBoundingClientRect').mockImplementation(() => rect(0, 600));

    const row = document.createElement('div');
    row.dataset['index'] = '0';
    row.dataset['rowKey'] = 'row-scroll-hotpath';
    const md = document.createElement('div');
    md.className = 'kiki-md';
    const para = document.createElement('p');
    para.textContent = 'Scroll hot-path paragraph that must stay anchored after settle.';
    md.append(para);
    row.append(md);
    scroll.append(row);

    let paraInset = 120;
    const rowRectSpy = vi.spyOn(row, 'getBoundingClientRect').mockImplementation(() => rect(1000 - scrollTop, 2000));
    const paraRectSpy = vi.spyOn(para, 'getBoundingClientRect').mockImplementation(() => rect(1000 + paraInset - scrollTop, 40));

    const viewport = attachTimelineViewport(scroll);
    // Deliver initial viewport size via ResizeObserver (as Chromium does on mount).
    for (const cb of roCallbacks) {
      cb([{ contentRect: { width: 760, height: 600 } } as unknown as ResizeObserverEntry]);
    }

    const stick = { isFollowing: () => false, stop: () => {}, landAtEnd: () => {} };
    const instance = new Virtualizer<HTMLDivElement, HTMLDivElement>({
      count: 1,
      getScrollElement: () => scroll,
      estimateSize: () => 2000,
      getItemKey: () => 'row-scroll-hotpath',
      measureElement: measureTranscriptRow,
      scrollToFn: (offset, options) => { scroll.scrollTop = offset + (options.adjustments ?? 0); },
      observeElementRect: (_inst, cb) => { cb({ width: 760, height: 600 }); },
      observeElementOffset: (_inst, cb) => { cb(scrollTop, false); },
    });
    const cleanupMount = instance._didMount();
    instance.scrollElement = scroll;
    instance.scrollOffset = scrollTop;
    instance.elementsCache.set('row-scroll-hotpath', row);
    instance.itemSizeCache.set('row-scroll-hotpath', 2000);
    instance.getTotalSize();

    const anchoring = installTranscriptAnchoring(instance, stick, { viewport });
    try {
      // Zero out counters BEFORE dispatching real scroll events — never after!
      clientHeightReads = 0;
      clientWidthReads = 0;
      scrollRectSpy.mockClear();
      rowRectSpy.mockClear();
      paraRectSpy.mockClear();

      for (const nextTop of [1000, 960, 920, 880, 1040]) {
        scrollTop = nextTop;
        instance.scrollOffset = nextTop;
        scroll.dispatchEvent(new Event('scroll'));
      }

      // Entire 5-event scroll burst must execute with ZERO layout/DOMRect reads.
      expect(clientHeightReads).toBe(0);
      expect(clientWidthReads).toBe(0);
      expect(scrollRectSpy).not.toHaveBeenCalled();
      expect(rowRectSpy).not.toHaveBeenCalled();
      expect(paraRectSpy).not.toHaveBeenCalled();

      // Once scroll settles (scrollend), prose anchor captures and preserves TA-F01.
      scroll.dispatchEvent(new Event('scrollend'));
      paraInset = 320; // +200px late-loading image above visible paragraph
      instance.resizeItem(0, 2200);
      const delta = anchoring.compensateProseAnchor();
      expect(delta).toBeCloseTo(200, 1);
      expect(scrollTop).toBeCloseTo(1240, 1);
    } finally {
      cleanupMount();
      anchoring.dispose();
      viewport.dispose();
      scroll.remove();
      uaSpy.mockRestore();
      vi.restoreAllMocks();
    }
  });
});
