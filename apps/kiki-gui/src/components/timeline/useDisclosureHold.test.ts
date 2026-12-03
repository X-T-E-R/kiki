// @vitest-environment jsdom

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { attachTimelineViewport, type TimelineViewport } from './timelineViewport';
import {
  DISCLOSURE_HOLD_MAX_MS,
  findDisclosureTrigger,
  useDisclosureHold,
  type DisclosureHoldHandle,
} from './useDisclosureHold';
import type { TranscriptVirtualizer } from '../transcriptVirtualizer';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface HarnessState {
  scroll: HTMLDivElement;
  viewport: TimelineViewport;
  row: HTMLDivElement;
  trigger: HTMLButtonElement;
  handle: DisclosureHoldHandle;
  setScopeKey: (nextScope: string) => void;
  setScrollHeight: (next: number) => void;
  setTriggerLayoutTop: (next: number) => void;
  getTriggerScreenY: () => number;
  getScrollTop: () => number;
  setRawScrollTop: (next: number) => void;
  onSettled: ReturnType<typeof vi.fn>;
  syncContentHeight: ReturnType<typeof vi.fn>;
  unmount: () => void;
}

function createHarness(initial?: {
  scrollHeight?: number;
  clientHeight?: number;
  scrollTop?: number;
  triggerLayoutTop?: number;
  rowKey?: string;
  zoom?: number;
}): HarnessState {
  let scrollHeight = initial?.scrollHeight ?? 3000;
  const clientHeight = initial?.clientHeight ?? 600;
  let scrollTop = initial?.scrollTop ?? 800;
  let triggerLayoutTop = initial?.triggerLayoutTop ?? 1050;
  const zoom = initial?.zoom ?? 1;

  if (zoom !== 1) {
    document.documentElement.style.zoom = String(zoom);
  }

  const host = document.createElement('div');
  document.body.append(host);

  const scroll = document.createElement('div');
  scroll.dataset['transcriptScroll'] = '';
  const row = document.createElement('div');
  row.dataset['rowKey'] = initial?.rowKey ?? 'fold-1';
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.dataset['activityToggle'] = '';
  trigger.setAttribute('aria-expanded', 'false');
  row.append(trigger);
  scroll.append(row);
  document.body.append(scroll);

  Object.defineProperties(scroll, {
    scrollHeight: { get: () => scrollHeight, configurable: true },
    clientHeight: { get: () => clientHeight, configurable: true },
    clientWidth: { get: () => 760, configurable: true },
    scrollTop: {
      get: () => scrollTop,
      set: (value: number) => {
        const max = Math.max(0, scrollHeight - clientHeight);
        scrollTop = Math.max(0, Math.min(value, max));
      },
      configurable: true,
    },
  });

  const getTriggerScreenY = () => (triggerLayoutTop - scrollTop) * zoom;
  vi.spyOn(trigger, 'getBoundingClientRect').mockImplementation(() => {
    const top = getTriggerScreenY();
    return {
      x: 0,
      y: top,
      top,
      bottom: top + 28 * zoom,
      left: 0,
      right: 760 * zoom,
      width: 760 * zoom,
      height: 28 * zoom,
      toJSON: () => ({}),
    };
  });

  const viewport = attachTimelineViewport(scroll);
  const scrollRef = { current: scroll };
  const viewportRef = { current: viewport };
  const virtualizerRef = { current: null as TranscriptVirtualizer | null };
  const onSettled = vi.fn();
  const syncContentHeight = vi.fn(() => scrollHeight);

  let latestHandle: DisclosureHoldHandle | null = null;
  let root: Root | null = createRoot(host);

  function Probe({ scopeKey }: { scopeKey: string }) {
    latestHandle = useDisclosureHold({
      scrollElement: scroll,
      scrollRef,
      viewportRef,
      virtualizerRef,
      syncContentHeight,
      onSettled,
      scopeKey,
    });
    return null;
  }

  const renderProbe = (scopeKey: string) => {
    act(() => {
      root?.render(createElement(Probe, { scopeKey }));
    });
  };
  renderProbe('session-1\0main');

  return {
    scroll,
    viewport,
    row,
    trigger,
    get handle() {
      if (latestHandle === null) throw new Error('DisclosureHold not mounted');
      return latestHandle;
    },
    setScopeKey: renderProbe,
    setScrollHeight: (next) => { scrollHeight = next; },
    setTriggerLayoutTop: (next) => { triggerLayoutTop = next; },
    getTriggerScreenY,
    getScrollTop: () => scrollTop,
    setRawScrollTop: (next) => { scrollTop = next; },
    onSettled,
    syncContentHeight,
    unmount: () => {
      act(() => {
        root?.unmount();
        root = null;
      });
      viewport.dispose();
      scroll.remove();
      host.remove();
      document.documentElement.style.zoom = '';
    },
  };
}

describe('findDisclosureTrigger', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('matches inline transcript disclosure triggers and ignores floating menus / row actions', () => {
    const scroll = document.createElement('div');
    const activity = document.createElement('button');
    activity.dataset['activityToggle'] = '';
    const activityLabel = document.createElement('span');
    activity.append(activityLabel);

    const expandedBtn = document.createElement('button');
    expandedBtn.setAttribute('aria-expanded', 'false');

    const collapsibleBtn = document.createElement('button');
    collapsibleBtn.dataset['collapsibleToggle'] = '';

    const diffExpandBtn = document.createElement('button');
    diffExpandBtn.dataset['diffExpand'] = '';

    const details = document.createElement('details');
    const summary = document.createElement('summary');
    details.append(summary);

    const menuBtn = document.createElement('button');
    menuBtn.setAttribute('aria-expanded', 'false');
    menuBtn.setAttribute('aria-haspopup', 'menu');

    const actions = document.createElement('div');
    actions.dataset['rowActions'] = '';
    const actionBtn = document.createElement('button');
    actionBtn.setAttribute('aria-expanded', 'false');
    actions.append(actionBtn);

    const outside = document.createElement('button');
    outside.setAttribute('aria-expanded', 'false');

    scroll.append(activity, expandedBtn, collapsibleBtn, diffExpandBtn, details, menuBtn, actions);
    document.body.append(scroll, outside);

    expect(findDisclosureTrigger(activityLabel, scroll)).toBe(activity);
    expect(findDisclosureTrigger(expandedBtn, scroll)).toBe(expandedBtn);
    expect(findDisclosureTrigger(collapsibleBtn, scroll)).toBe(collapsibleBtn);
    expect(findDisclosureTrigger(diffExpandBtn, scroll)).toBe(diffExpandBtn);
    expect(findDisclosureTrigger(summary, scroll)).toBe(summary);
    expect(findDisclosureTrigger(menuBtn, scroll)).toBeNull();
    expect(findDisclosureTrigger(actionBtn, scroll)).toBeNull();
    expect(findDisclosureTrigger(outside, scroll)).toBeNull();
  });
});

describe('useDisclosureHold', () => {
  const harnesses: HarnessState[] = [];

  afterEach(() => {
    for (const h of harnesses.splice(0)) h.unmount();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('locks clicked trigger screen Y within <= 1px across both expand and collapse, then settles cleanly', () => {
    vi.useFakeTimers();
    const h = createHarness({ scrollHeight: 3000, clientHeight: 600, scrollTop: 800, triggerLayoutTop: 1050 });
    harnesses.push(h);

    const preExpandY = h.getTriggerScreenY();
    expect(preExpandY).toBe(250);

    // Expand shifts trigger layout top down by +320px (e.g., content growing above trigger or bottom-edge trigger).
    h.handle.begin(h.trigger);
    expect(h.handle.isActive()).toBe(true);
    h.setScrollHeight(3320);
    h.setTriggerLayoutTop(1370);

    // First settle rAF compensates scrollTop by +320px.
    vi.advanceTimersByTime(16);
    expect(h.getScrollTop()).toBe(1120);
    expect(Math.abs(h.getTriggerScreenY() - preExpandY)).toBeLessThanOrEqual(1);
    expect(h.syncContentHeight).toHaveBeenCalled();

    // Two consecutive clean settle rAFs complete and release the hold.
    vi.advanceTimersByTime(16);
    expect(h.handle.isActive()).toBe(true);
    vi.advanceTimersByTime(16);
    expect(h.handle.isActive()).toBe(false);
    expect(h.onSettled).toHaveBeenCalledTimes(1);

    // Now collapse: trigger shifts up by -320px -> scrollTop decreases to preserve exact screen Y.
    const preCollapseY = h.getTriggerScreenY();
    h.handle.begin(h.trigger);
    h.setScrollHeight(3000);
    h.setTriggerLayoutTop(1050);

    // Synchronous reconcile (called from handleVirtualizerChange before paint) compensates immediately.
    const delta = h.handle.reconcile();
    expect(delta).toBe(-320);
    expect(h.getScrollTop()).toBe(800);
    expect(Math.abs(h.getTriggerScreenY() - preCollapseY)).toBeLessThanOrEqual(1);

    // Two settle rAFs release the hold cleanly.
    vi.advanceTimersByTime(32);
    expect(h.handle.isActive()).toBe(false);
    expect(h.onSettled).toHaveBeenCalledTimes(2);
  });

  it('normalizes screen-Y delta under CSS zoom', () => {
    vi.useFakeTimers();
    const h = createHarness({ scrollHeight: 3000, clientHeight: 600, scrollTop: 800, triggerLayoutTop: 1000, zoom: 1.25 });
    harnesses.push(h);

    const preScreenY = h.getTriggerScreenY();
    expect(preScreenY).toBe(250);

    h.handle.begin(h.trigger);
    h.setScrollHeight(3200);
    h.setTriggerLayoutTop(1200); // +200 layout px => +250 zoomed screen px
    expect(h.getTriggerScreenY()).toBe(500);

    h.handle.reconcile();
    expect(h.getScrollTop()).toBe(1000);
    expect(Math.abs(h.getTriggerScreenY() - preScreenY)).toBeLessThanOrEqual(1);
  });

  it('clamps cleanly at scrollTop = 0 and maxScroll without oscillating', () => {
    vi.useFakeTimers();
    const h = createHarness({ scrollHeight: 1400, clientHeight: 600, scrollTop: 50, triggerLayoutTop: 300 });
    harnesses.push(h);

    // Collapse wants to shift scrollTop by -200, but scrollTop can only go down to 0.
    h.handle.begin(h.trigger);
    h.setTriggerLayoutTop(100);
    vi.advanceTimersByTime(16);
    expect(h.getScrollTop()).toBe(0);

    // Subsequent frames recognize the clamp bound and settle cleanly instead of spinning until deadline.
    vi.advanceTimersByTime(32);
    expect(h.handle.isActive()).toBe(false);
    expect(h.getScrollTop()).toBe(0);
  });

  it('cancels immediately on upward/downward wheel, key, scrollbar pointer, command, scope switch, or row rekey', () => {
    vi.useFakeTimers();
    const h = createHarness({ scrollHeight: 3000, clientHeight: 600, scrollTop: 800, triggerLayoutTop: 1050 });
    harnesses.push(h);

    // 1. Upward wheel immediately aborts and subsequent frames do NOT fight user scroll.
    h.handle.begin(h.trigger);
    expect(h.handle.isActive()).toBe(true);
    h.scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
    expect(h.handle.isActive()).toBe(false);
    h.setTriggerLayoutTop(1350);
    vi.advanceTimersByTime(64);
    expect(h.getScrollTop()).toBe(800);

    // 2. Downward wheel also immediately aborts.
    h.handle.begin(h.trigger);
    h.scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true }));
    expect(h.handle.isActive()).toBe(false);

    // 3. Keyboard scroll (including Shift+Space upward scroll) immediately aborts.
    h.handle.begin(h.trigger);
    h.scroll.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageDown', bubbles: true }));
    expect(h.handle.isActive()).toBe(false);

    h.handle.begin(h.trigger);
    h.scroll.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', shiftKey: true, bubbles: true }));
    expect(h.handle.isActive()).toBe(false);

    // 4. Explicit viewport command (e.g. Jump to Latest / Floor jump) immediately aborts.
    h.handle.begin(h.trigger);
    h.viewport.navigate({ releasesFollow: false });
    expect(h.handle.isActive()).toBe(false);

    // 5. Session/agent scope switch immediately aborts.
    h.handle.begin(h.trigger);
    expect(h.handle.isActive()).toBe(true);
    h.setScopeKey('session-2\0main');
    expect(h.handle.isActive()).toBe(false);

    // 6. Row key mismatch (recycled virtual row) immediately aborts on reconcile.
    h.handle.begin(h.trigger);
    h.row.dataset['rowKey'] = 'fold-other';
    h.setTriggerLayoutTop(1500);
    expect(h.handle.reconcile()).toBe(0);
    expect(h.handle.isActive()).toBe(false);
  });

  it('enforces strict 250ms deadline before any write and releases even without rAF delivery', () => {
    vi.useFakeTimers();
    const h = createHarness({ scrollHeight: 8000, clientHeight: 600, scrollTop: 800, triggerLayoutTop: 1050 });
    harnesses.push(h);

    // Pause rAF delivery to simulate a stalled frame past the 250ms deadline.
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 1);
    try {
      h.handle.begin(h.trigger);
      expect(h.handle.isActive()).toBe(true);
      h.setTriggerLayoutTop(1400);

      // Advance time past deadline: independent timer settles without writing scrollTop.
      vi.advanceTimersByTime(DISCLOSURE_HOLD_MAX_MS);
      expect(h.handle.isActive()).toBe(false);
      expect(h.getScrollTop()).toBe(800);
      expect(h.onSettled).toHaveBeenCalledTimes(1);

      // Even if a synchronous reconcile() fires at/after deadline before the timer runs,
      // it must check expiry first and refuse to write stale scrollTop.
      h.handle.begin(h.trigger);
      const expiredNow = Date.now() + DISCLOSURE_HOLD_MAX_MS + 10;
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(expiredNow);
      try {
        h.setTriggerLayoutTop(1800);
        expect(h.handle.reconcile()).toBe(0);
        expect(h.handle.isActive()).toBe(false);
        expect(h.getScrollTop()).toBe(800);
      } finally {
        nowSpy.mockRestore();
      }
    } finally {
      rafSpy.mockRestore();
    }
  });

  it('cancels instead of fighting when scrollTop moved externally before scroll listeners run', () => {
    vi.useFakeTimers();
    const h = createHarness({ scrollHeight: 3000, clientHeight: 600, scrollTop: 0, triggerLayoutTop: 140 });
    harnesses.push(h);

    h.handle.begin(h.trigger);
    expect(h.handle.isActive()).toBe(true);

    // Simulate external scroll move (e.g. TanStack scroll listener firing before viewport bus).
    h.setRawScrollTop(145);
    expect(h.handle.reconcile()).toBe(0);
    expect(h.handle.isActive()).toBe(false);
    expect(h.getScrollTop()).toBe(145);
  });

  it('tracks replaced collapsible triggers on collapse and anchors row top when one-way expand buttons unmount', () => {
    vi.useFakeTimers();
    const h = createHarness({ scrollHeight: 4000, clientHeight: 600, scrollTop: 900, triggerLayoutTop: 1200 });
    harnesses.push(h);

    let rowLayoutTop = 1000;
    vi.spyOn(h.row, 'getBoundingClientRect').mockImplementation(() => {
      const top = rowLayoutTop - h.getScrollTop();
      return { x: 0, y: top, top, bottom: top + 240, left: 0, right: 760, width: 760, height: 240, toJSON: () => ({}) };
    });

    // Case 1: Collapse swap ("Show less" unmounts and is replaced by "……" [data-collapsible-toggle]).
    const showLess = document.createElement('button');
    showLess.dataset['collapsibleToggle'] = '';
    showLess.setAttribute('aria-expanded', 'true');
    let showLessLayoutTop = 1350;
    vi.spyOn(showLess, 'getBoundingClientRect').mockImplementation(() => {
      const top = showLessLayoutTop - h.getScrollTop();
      return { x: 0, y: top, top, bottom: top + 24, left: 0, right: 760, width: 760, height: 24, toJSON: () => ({}) };
    });
    h.row.append(showLess);

    const preCollapseY = showLess.getBoundingClientRect().top;
    h.handle.begin(showLess);
    showLess.remove();

    const ellipsis = document.createElement('button');
    ellipsis.dataset['collapsibleToggle'] = '';
    const ellipsisLayoutTop = 1120; // Collapsed bubble moved toggle up by -230px
    vi.spyOn(ellipsis, 'getBoundingClientRect').mockImplementation(() => {
      const top = ellipsisLayoutTop - h.getScrollTop();
      return { x: 0, y: top, top, bottom: top + 24, left: 0, right: 760, width: 760, height: 24, toJSON: () => ({}) };
    });
    h.row.append(ellipsis);

    h.handle.reconcile();
    expect(Math.abs(ellipsis.getBoundingClientRect().top - preCollapseY)).toBeLessThanOrEqual(1);
    expect(h.getScrollTop()).toBe(670);
    h.handle.cancel();

    // Case 2: One-way [data-diff-expand] unmounts after revealing all lines -> anchors enclosing row top.
    const diffExpand = document.createElement('button');
    diffExpand.dataset['diffExpand'] = '';
    vi.spyOn(diffExpand, 'getBoundingClientRect').mockImplementation(() => {
      const top = rowLayoutTop + 180 - h.getScrollTop();
      return { x: 0, y: top, top, bottom: top + 36, left: 0, right: 760, width: 760, height: 36, toJSON: () => ({}) };
    });
    h.row.append(diffExpand);

    const preRowTop = h.row.getBoundingClientRect().top;
    h.handle.begin(diffExpand);
    diffExpand.remove();
    rowLayoutTop = 1150; // Simulate shift above row during expand commit
    h.handle.reconcile();
    expect(Math.abs(h.row.getBoundingClientRect().top - preRowTop)).toBeLessThanOrEqual(1);
  });

  it('recognizes [data-table-view-toggle] as a disclosure trigger for screen-Y anchoring', () => {
    const h = createHarness();
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.dataset['tableViewToggle'] = '';
    h.row.append(toggle);
    expect(findDisclosureTrigger(toggle, h.scroll)).toBe(toggle);
  });
});
