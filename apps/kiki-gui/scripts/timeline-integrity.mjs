/**
 * Timeline integrity monitor for Playwright proofs. Installs an in-page
 * sampler that runs once per painted frame and checks every visible
 * transcript list:
 *   - overlap: consecutive virtual rows whose boxes have positive-area intersection;
 *   - tail-overlap: last virtual row intersecting `[data-transcript-tail-slot]`;
 *   - composer-overlap: `[data-transcript-scroll]`, last visible row, or
 *     `[data-transcript-tail-slot]` extending into the owning pane's
 *     `[data-composer-seat]` (`bottom > composer.top + 1`) at any scroll position;
 *   - blank-gap: unexpected unrendered blank void (`> 120px`) between adjacent
 *     visible rendered rows, at the top of a scrolled viewport, at the bottom of
 *     a viewport with content continuing below, or across an empty scrolled viewport;
 *   - escape: visible row content (respecting legitimate scroll clips) painting
 *     below its own row box;
 *   - hole: a gap between consecutive rows larger than the list's row gap (diagnostic).
 * Every painted frame is gated: zero multi-frame pardons and zero multi-pixel
 * tolerances (only a 0.5px float-rounding subpixel epsilon, 1px for composer seam).
 * Missing monitor installation or zero sampled frames is a hard failure.
 */

const COMPOSER_OVERLAP_TOLERANCE_PX = 1;
const VIEWPORT_BLANK_GAP_PX = 120;
const DEFAULT_COLLAPSIBLE_SELECTOR = [
  '[data-collapsible-toggle]',
  '[data-history-fold] button',
  '[data-activity-toggle]',
  'button[aria-expanded]',
].join(', ');

const MONITOR = () => {
  const GAP = 16;
  const EPSILON = 0.5;
  const COMPOSER_EPSILON = 1;
  const BLANK_GAP_PX = 120;
  const INTERSECTION_EPSILON = 0.01;
  const round2 = (value) => Number(value.toFixed(2));
  const getZoom = () => {
    const inline = Number.parseFloat(document.documentElement.style.zoom);
    if (Number.isFinite(inline) && inline > 0) return inline;
    const computed = Number.parseFloat(getComputedStyle(document.documentElement).zoom);
    return Number.isFinite(computed) && computed > 0 ? computed : 1;
  };
  const state = {
    installed: true,
    label: 'boot',
    frames: 0,
    windowFrames: 0,
    rowPairSamples: 0,
    tailPairSamples: 0,
    composerPairSamples: 0,
    observedHeightChanges: 0,
    counts: {},
    samples: [],
    runs: new Map(),
    longest: {},
    firstOffendingFrame: null,
    lastHeights: new Map(),
  };
  window.__kikiTimeline = state;
  const record = (kind, detail, signature, run) => {
    const persistent = run > 1;
    const bucket = `${state.label}|${kind}|${persistent ? 'persistent' : 'transient'}`;
    state.counts[bucket] = (state.counts[bucket] ?? 0) + 1;
    const worst = state.longest[kind];
    if (worst === undefined || run > worst.frames || (run === worst.frames && detail.px > (worst.px ?? 0))) {
      state.longest[kind] = { frames: run, label: state.label, ...detail };
    }
    if (kind !== 'hole' && state.firstOffendingFrame === null) {
      state.firstOffendingFrame = { frame: state.frames, label: state.label, kind, ...detail };
    }
    if (state.samples.length < 400) {
      state.samples.push({ label: state.label, kind, persistent, frame: state.frames, ...detail });
    }
  };
  const describe = (element) =>
    element.querySelector('[data-block-id]')?.getAttribute('data-block-id')
    ?? `#${element.getAttribute('data-index')}`;
  const isVerticalClip = (el) => {
    const oy = getComputedStyle(el).overflowY;
    return oy === 'hidden' || oy === 'clip' || oy === 'auto' || oy === 'scroll';
  };
  const visibleBottomRespectingClips = (rowElement, rowRect) => {
    let maxBottom = rowRect.bottom;
    const inner = rowElement.firstElementChild;
    if (inner === null) return maxBottom;
    const innerRect = inner.getBoundingClientRect();
    if (innerRect.width > EPSILON && innerRect.height > EPSILON) {
      maxBottom = Math.max(maxBottom, innerRect.bottom);
    }
    const stack = [{ node: inner, clipBottom: isVerticalClip(inner) ? innerRect.bottom : Infinity }];
    let visited = 0;
    while (stack.length > 0 && visited < 48) {
      const { node, clipBottom } = stack.pop();
      visited += 1;
      for (let child = node.firstElementChild; child !== null; child = child.nextElementSibling) {
        if (child.hasAttribute('data-row-actions')) continue;
        const st = getComputedStyle(child);
        if (
          st.display === 'none' ||
          st.visibility === 'hidden' ||
          Number.parseFloat(st.opacity) === 0 ||
          st.position === 'absolute' ||
          st.position === 'fixed'
        ) {
          continue;
        }
        const rect = child.getBoundingClientRect();
        if (rect.width <= EPSILON || rect.height <= EPSILON) continue;
        const effectiveBottom = Math.min(rect.bottom, clipBottom);
        if (effectiveBottom > maxBottom) maxBottom = effectiveBottom;
        const nextClip = isVerticalClip(child) ? Math.min(clipBottom, rect.bottom) : clipBottom;
        if (child.firstElementChild !== null) {
          stack.push({ node: child, clipBottom: nextClip });
        }
      }
    }
    return maxBottom;
  };
  const rectIntersection2D = (a, b) => {
    const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
    const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    return { overlapX, overlapY, positiveArea: overlapX > INTERSECTION_EPSILON && overlapY > INTERSECTION_EPSILON };
  };
  const isElementVisible = (el) => {
    if (el === null) return false;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number.parseFloat(st.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    return rect.height > EPSILON && rect.width > EPSILON;
  };
  const findOwningComposerSeat = (scroll) => {
    const middle = scroll.closest('.conversation-middle');
    if (middle !== null) {
      const seat = middle.querySelector(':scope > [data-composer-seat]');
      return seat !== null && !scroll.contains(seat) && isElementVisible(seat) ? seat : null;
    }
    const pane = scroll.closest('[data-agent-tab-workspace], [data-preview-tabpanel]');
    if (pane !== null) {
      for (const candidate of pane.querySelectorAll('[data-composer-seat], [data-mobile-composer-dock]')) {
        if (!scroll.contains(candidate) && candidate.closest('[data-edit-editor]') === null && isElementVisible(candidate)) {
          return candidate;
        }
      }
      return null;
    }
    let parent = scroll.parentElement;
    for (let depth = 0; parent !== null && depth < 4; depth += 1, parent = parent.parentElement) {
      if (
        parent === document.body
        || parent.matches('.conversation-row, [data-preview-workspace], [data-session-rail]')
      ) {
        break;
      }
      const seat = parent.querySelector(':scope > [data-composer-seat], :scope > [data-mobile-composer-dock]');
      if (seat !== null && !scroll.contains(seat) && seat.closest('[data-edit-editor]') === null && isElementVisible(seat)) {
        return seat;
      }
    }
    return null;
  };
  const packRect = (r) => ({
    top: round2(r.top),
    bottom: round2(r.bottom),
    left: round2(r.left),
    right: round2(r.right),
    width: round2(r.width),
    height: round2(r.height),
  });
  const scan = (countSamples = false) => {
    const found = [];
    const zoom = getZoom();
    for (const scroll of document.querySelectorAll('[data-transcript-scroll]')) {
      const viewport = scroll.getBoundingClientRect();
      if (viewport.height === 0 || viewport.width === 0) continue;
      const host = scroll.closest('[data-agent-workspace-target]')?.getAttribute('data-agent-workspace-target') ?? '?';
      const items = [...scroll.querySelectorAll('[data-transcript-virtual-item]')]
        .map((element) => ({ element, index: Number(element.getAttribute('data-index')), rect: element.getBoundingClientRect() }))
        .sort((left, right) => left.index - right.index);
      for (let i = 0; i < items.length; i += 1) {
        const current = items[i];
        const heightKey = `${host}|${current.index}`;
        const prevHeight = state.lastHeights.get(heightKey);
        if (prevHeight !== undefined && Math.abs(current.rect.height - prevHeight) > 1) {
          if (countSamples) state.observedHeightChanges += 1;
        }
        state.lastHeights.set(heightKey, current.rect.height);

        const inView = current.rect.bottom > viewport.top && current.rect.top < viewport.bottom;
        if (inView && current.rect.width > EPSILON && current.rect.height > EPSILON) {
          const contentBottom = visibleBottomRespectingClips(current.element, current.rect);
          const escape = contentBottom - current.rect.bottom;
          if (escape > EPSILON) {
            found.push({
              kind: 'escape',
              signature: `${host}|escape|${current.index}`,
              detail: {
                host,
                index: current.index,
                row: describe(current.element),
                px: round2(escape),
                zoom,
                rowRect: packRect(current.rect),
                contentBottom: round2(contentBottom),
              },
            });
          }
        }
        const next = items[i + 1];
        if (next === undefined || next.index !== current.index + 1) continue;
        const pairInView = Math.max(current.rect.bottom, next.rect.bottom) > viewport.top
          && Math.min(current.rect.top, next.rect.top) < viewport.bottom;
        if (!pairInView) continue;
        if (countSamples) state.rowPairSamples += 1;
        const inter = rectIntersection2D(current.rect, next.rect);
        const gap = next.rect.top - current.rect.bottom;
        const kind = inter.positiveArea ? 'overlap' : gap > GAP + EPSILON ? 'hole' : null;
        if (kind === null) continue;
        found.push({
          kind,
          signature: `${host}|${kind}|${current.index}`,
          detail: {
            host,
            index: current.index,
            row: describe(current.element),
            nextRow: describe(next.element),
            px: round2(kind === 'overlap' ? inter.overlapY : gap - GAP),
            zoom,
            rowRect: packRect(current.rect),
            nextRect: packRect(next.rect),
          },
        });
      }
      const tailSlot = scroll.querySelector('[data-transcript-tail-slot]');
      let tailRect = null;
      if (tailSlot !== null && items.length > 0) {
        tailRect = tailSlot.getBoundingClientRect();
        const last = items[items.length - 1];
        if (tailRect.height > EPSILON && tailRect.width > EPSILON) {
          const pairInView = Math.max(last.rect.bottom, tailRect.bottom) > viewport.top
            && Math.min(last.rect.top, tailRect.top) < viewport.bottom;
          if (pairInView) {
            if (countSamples) state.tailPairSamples += 1;
            const tailInter = rectIntersection2D(last.rect, tailRect);
            if (tailInter.positiveArea) {
              found.push({
                kind: 'tail-overlap',
                signature: `${host}|tail-overlap|${last.index}`,
                detail: {
                  host,
                  index: last.index,
                  row: describe(last.element),
                  nextRow: '[data-transcript-tail-slot]',
                  px: round2(tailInter.overlapY),
                  zoom,
                  rowRect: packRect(last.rect),
                  tailRect: packRect(tailRect),
                },
              });
            }
          }
        }
      }
      const visibleItems = items.filter(
        (item) => item.rect.height > EPSILON && item.rect.width > EPSILON
          && item.rect.bottom > viewport.top + EPSILON && item.rect.top < viewport.bottom - EPSILON,
      );
      const hasVisibleTail = tailRect !== null && tailRect.height > EPSILON && tailRect.width > EPSILON
        && tailRect.bottom > viewport.top + EPSILON && tailRect.top < viewport.bottom - EPSILON;
      const scrollTop = scroll.scrollTop;
      const remainingBelow = Math.max(0, scroll.scrollHeight - (scrollTop + scroll.clientHeight));

      if (viewport.height > BLANK_GAP_PX) {
        if (visibleItems.length === 0) {
          if (!hasVisibleTail && (items.length > 0 || scroll.scrollHeight > scroll.clientHeight + BLANK_GAP_PX)) {
            found.push({
              kind: 'blank-gap',
              signature: `${host}|blank-gap|full`,
              detail: {
                host,
                edge: 'full',
                px: round2(viewport.height),
                zoom,
                scrollTop: round2(scrollTop),
                scrollHeight: round2(scroll.scrollHeight),
                viewportRect: packRect(viewport),
              },
            });
          }
        } else {
          const firstVisible = visibleItems[0];
          const topVoid = firstVisible.rect.top - viewport.top;
          if (topVoid > BLANK_GAP_PX && (scrollTop > EPSILON || firstVisible.index > 0)) {
            found.push({
              kind: 'blank-gap',
              signature: `${host}|blank-gap|top|${firstVisible.index}`,
              detail: {
                host,
                edge: 'top',
                index: firstVisible.index,
                row: describe(firstVisible.element),
                px: round2(topVoid),
                zoom,
                scrollTop: round2(scrollTop),
                viewportRect: packRect(viewport),
                rowRect: packRect(firstVisible.rect),
              },
            });
          }
          for (let vi = 0; vi < visibleItems.length - 1; vi += 1) {
            const cur = visibleItems[vi];
            const next = visibleItems[vi + 1];
            const gap = next.rect.top - cur.rect.bottom;
            if (gap > BLANK_GAP_PX) {
              found.push({
                kind: 'blank-gap',
                signature: `${host}|blank-gap|between|${cur.index}|${next.index}`,
                detail: {
                  host,
                  edge: 'between',
                  index: cur.index,
                  nextIndex: next.index,
                  row: describe(cur.element),
                  nextRow: describe(next.element),
                  px: round2(gap),
                  zoom,
                  rowRect: packRect(cur.rect),
                  nextRect: packRect(next.rect),
                },
              });
            }
          }
          if (remainingBelow > BLANK_GAP_PX) {
            const lastVisible = visibleItems[visibleItems.length - 1];
            const coveredBottom = hasVisibleTail
              ? Math.max(lastVisible.rect.bottom, tailRect.bottom)
              : lastVisible.rect.bottom;
            const bottomVoid = viewport.bottom - coveredBottom;
            if (bottomVoid > BLANK_GAP_PX) {
              found.push({
                kind: 'blank-gap',
                signature: `${host}|blank-gap|bottom|${lastVisible.index}`,
                detail: {
                  host,
                  edge: 'bottom',
                  index: lastVisible.index,
                  row: describe(lastVisible.element),
                  px: round2(bottomVoid),
                  zoom,
                  remainingBelow: round2(remainingBelow),
                  viewportRect: packRect(viewport),
                  rowRect: packRect(lastVisible.rect),
                },
              });
            }
          }
        }
      }

      const seat = findOwningComposerSeat(scroll);
      if (seat !== null) {
        const seatRect = seat.getBoundingClientRect();
        const composerCard = seat.querySelector('[data-composer-card], [data-composer-variant]');
        const cardRect = composerCard !== null && isElementVisible(composerCard)
          ? composerCard.getBoundingClientRect()
          : null;
        const composerTop = cardRect !== null ? Math.min(seatRect.top, cardRect.top) : seatRect.top;
        const composerRect = cardRect !== null && cardRect.top < seatRect.top ? cardRect : seatRect;
        const composerHorizWithViewport = Math.min(viewport.right, composerRect.right) - Math.max(viewport.left, composerRect.left);
        if (composerRect.height > EPSILON && composerRect.width > EPSILON && composerHorizWithViewport > INTERSECTION_EPSILON) {
          const scrollClipsY = isVerticalClip(scroll);
          const atBottom = scroll.scrollHeight <= 0 || scroll.scrollHeight - (scroll.scrollTop + scroll.clientHeight) <= 2;
          if (countSamples) state.composerPairSamples += 1;
          const viewportComposerPx = viewport.bottom - composerTop;
          if (viewportComposerPx > COMPOSER_EPSILON) {
            found.push({
              kind: 'composer-overlap',
              signature: `${host}|composer-overlap|viewport`,
              detail: {
                host,
                index: -1,
                row: '[data-transcript-scroll]',
                nextRow: '[data-composer-seat]',
                px: round2(viewportComposerPx),
                zoom,
                atBottom,
                viewportRect: packRect(viewport),
                composerRect: packRect(composerRect),
              },
            });
          }
          const lastVisible = visibleItems.length > 0
            ? visibleItems[visibleItems.length - 1]
            : (atBottom && items.length > 0 ? items[items.length - 1] : null);
          if (lastVisible !== null) {
            const horiz = Math.min(lastVisible.rect.right, composerRect.right) - Math.max(lastVisible.rect.left, composerRect.left);
            if (horiz > INTERSECTION_EPSILON) {
              const paintedBottom = scrollClipsY ? Math.min(lastVisible.rect.bottom, viewport.bottom) : lastVisible.rect.bottom;
              const effectiveBottom = (atBottom && lastVisible === items[items.length - 1])
                ? Math.max(paintedBottom, lastVisible.rect.bottom)
                : paintedBottom;
              const overlapPx = effectiveBottom - composerTop;
              if (overlapPx > COMPOSER_EPSILON) {
                found.push({
                  kind: 'composer-overlap',
                  signature: `${host}|composer-overlap|${lastVisible.index}`,
                  detail: {
                    host,
                    index: lastVisible.index,
                    row: describe(lastVisible.element),
                    nextRow: '[data-composer-seat]',
                    px: round2(overlapPx),
                    zoom,
                    atBottom,
                    rowRect: packRect(lastVisible.rect),
                    composerRect: packRect(composerRect),
                  },
                });
              }
            }
          }
          if (tailRect !== null && tailRect.height > EPSILON && tailRect.width > EPSILON) {
            const tailHoriz = Math.min(tailRect.right, composerRect.right) - Math.max(tailRect.left, composerRect.left);
            const tailInView = tailRect.bottom > viewport.top + EPSILON && tailRect.top < viewport.bottom - EPSILON;
            if (tailHoriz > INTERSECTION_EPSILON && (tailInView || atBottom)) {
              const paintedTailBottom = scrollClipsY ? Math.min(tailRect.bottom, viewport.bottom) : tailRect.bottom;
              const effectiveTailBottom = atBottom ? Math.max(paintedTailBottom, tailRect.bottom) : paintedTailBottom;
              const tailComposerPx = effectiveTailBottom - composerTop;
              if (tailComposerPx > COMPOSER_EPSILON) {
                found.push({
                  kind: 'composer-overlap',
                  signature: `${host}|composer-overlap|tail-slot`,
                  detail: {
                    host,
                    index: items.length > 0 ? items[items.length - 1].index : -1,
                    row: '[data-transcript-tail-slot]',
                    nextRow: '[data-composer-seat]',
                    px: round2(tailComposerPx),
                    zoom,
                    atBottom,
                    tailRect: packRect(tailRect),
                    composerRect: packRect(composerRect),
                  },
                });
              }
            }
          }
        }
      }
    }
    return found;
  };
  state.scan = () => scan(false).map(({ kind, detail }) => ({ kind, ...detail }));
  const check = () => {
    state.frames += 1;
    state.windowFrames += 1;
    const runs = new Map();
    for (const { kind, signature, detail } of scan(true)) {
      const run = (state.runs.get(signature) ?? 0) + 1;
      runs.set(signature, run);
      record(kind, detail, signature, run);
    }
    state.runs = runs;
  };
  // Sample after layout of each frame: rAF queues a message that runs after
  // the frame's style/layout/ResizeObserver work has been delivered.
  const channel = new MessageChannel();
  channel.port1.onmessage = check;
  const loop = () => {
    channel.port2.postMessage(0);
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
};

/** Install before the first navigation; re-applied on every reload. */
export async function installTimelineMonitor(page) {
  await page.addInitScript(MONITOR);
}

/** Tag subsequent samples with the step being exercised. */
export async function labelTimeline(page, label) {
  await page.evaluate((next) => {
    if (window.__kikiTimeline !== undefined) window.__kikiTimeline.label = next;
  }, label);
}

/** Read and clear the collected violations. */
export async function drainTimeline(page) {
  return page.evaluate(() => {
    const state = window.__kikiTimeline;
    if (state === undefined) {
      return {
        installed: false,
        frames: 0,
        windowFrames: 0,
        rowPairSamples: 0,
        tailPairSamples: 0,
        composerPairSamples: 0,
        observedHeightChanges: 0,
        counts: {},
        samples: [],
        longest: {},
        firstOffendingFrame: null,
      };
    }
    const out = {
      installed: true,
      frames: state.frames,
      windowFrames: state.windowFrames,
      rowPairSamples: state.rowPairSamples,
      tailPairSamples: state.tailPairSamples,
      composerPairSamples: state.composerPairSamples,
      observedHeightChanges: state.observedHeightChanges,
      counts: state.counts,
      samples: state.samples,
      longest: state.longest,
      firstOffendingFrame: state.firstOffendingFrame,
    };
    state.windowFrames = 0;
    state.rowPairSamples = 0;
    state.tailPairSamples = 0;
    state.composerPairSamples = 0;
    state.observedHeightChanges = 0;
    state.counts = {};
    state.samples = [];
    state.longest = {};
    state.firstOffendingFrame = null;
    return out;
  });
}

/**
 * Settled-state check: wait until the list geometry is unchanged for
 * `frames` consecutive frames (or `timeoutMs`), then scan once.
 */
export async function timelineAtRest(page, { frames = 6, timeoutMs = 3000 } = {}) {
  return page.evaluate(async ({ frames: need, timeoutMs: budget }) => {
    const state = window.__kikiTimeline;
    if (state === undefined) return { installed: false, violations: [] };
    const shape = () => [...document.querySelectorAll('[data-transcript-virtual-item]')]
      .map((el) => { const r = el.getBoundingClientRect(); return `${el.dataset.index}:${r.top.toFixed(1)}:${r.height.toFixed(1)}`; }).join(',');
    const started = performance.now();
    let last = shape();
    let stable = 0;
    while (stable < need && performance.now() - started < budget) {
      await new Promise((resolve) => requestAnimationFrame(() => resolve()));
      const next = shape();
      stable = next === last ? stable + 1 : 0;
      last = next;
    }
    return { installed: true, violations: state.scan() };
  }, { frames, timeoutMs });
}

/**
 * Zero multi-frame pardon: even a single painted frame with an overlap,
 * tail-overlap, or content escape is a visible geometry defect and fails.
 */
export const TIMELINE_MAX_TRANSIENT_FRAMES = 0;

/**
 * Pure geometry & content snapshot evaluator matching the in-page monitor's
 * invariants (row monotonicity/overlap, tail-slot overlap, sticky composer
 * overlap `lastRow.bottom <= composer.top + 1`, and expected content markers).
 */
export function evaluateTimelineGeometry({
  viewport,
  rows = [],
  tailSlot = null,
  composer = null,
  scrollClipsY = true,
  atBottom = true,
  scrollTop = 0,
  scrollHeight = null,
  requireNonEmpty = false,
  minVisibleRows = 0,
  expectedMarkers = [],
} = {}) {
  const EPSILON = 0.5;
  const INTERSECTION_EPSILON = 0.01;
  const round2 = (v) => Number(v.toFixed(2));
  const sorted = [...rows].sort((a, b) => a.index - b.index);
  const violations = [];
  const vp = viewport ?? { top: 0, bottom: Number.POSITIVE_INFINITY, left: 0, right: Number.POSITIVE_INFINITY, height: Number.POSITIVE_INFINITY };
  const vpHeight = typeof vp.height === 'number' ? vp.height : vp.bottom - vp.top;

  for (let i = 0; i < sorted.length - 1; i += 1) {
    const cur = sorted[i];
    const next = sorted[i + 1];
    if (next.rect.top + EPSILON < cur.rect.top) {
      violations.push({
        kind: 'non-monotonic',
        index: cur.index,
        nextIndex: next.index,
        px: round2(cur.rect.top - next.rect.top),
      });
    }
    if (next.index === cur.index + 1) {
      const overlapX = Math.min(cur.rect.right, next.rect.right) - Math.max(cur.rect.left, next.rect.left);
      const overlapY = Math.min(cur.rect.bottom, next.rect.bottom) - Math.max(cur.rect.top, next.rect.top);
      if (overlapX > INTERSECTION_EPSILON && overlapY > INTERSECTION_EPSILON) {
        violations.push({
          kind: 'overlap',
          index: cur.index,
          nextIndex: next.index,
          px: round2(overlapY),
        });
      }
    }
  }

  if (tailSlot && sorted.length > 0) {
    const last = sorted[sorted.length - 1];
    const overlapX = Math.min(last.rect.right, tailSlot.right) - Math.max(last.rect.left, tailSlot.left);
    const overlapY = Math.min(last.rect.bottom, tailSlot.bottom) - Math.max(last.rect.top, tailSlot.top);
    if (overlapX > INTERSECTION_EPSILON && overlapY > INTERSECTION_EPSILON) {
      violations.push({
        kind: 'tail-overlap',
        index: last.index,
        px: round2(overlapY),
      });
    }
  }

  const visibleRows = sorted.filter(
    (item) => item.rect.height > EPSILON && item.rect.width > EPSILON
      && item.rect.bottom > vp.top + EPSILON && item.rect.top < vp.bottom - EPSILON,
  );
  const hasVisibleTail = tailSlot !== null && tailSlot.height > EPSILON && tailSlot.width > EPSILON
    && tailSlot.bottom > vp.top + EPSILON && tailSlot.top < vp.bottom - EPSILON;
  const remainingBelow = scrollHeight !== null && Number.isFinite(vpHeight)
    ? Math.max(0, scrollHeight - (scrollTop + vpHeight))
    : 0;

  if (Number.isFinite(vpHeight) && vpHeight > VIEWPORT_BLANK_GAP_PX) {
    if (visibleRows.length === 0) {
      if (!hasVisibleTail && (sorted.length > 0 || (scrollHeight !== null && scrollHeight > vpHeight + VIEWPORT_BLANK_GAP_PX))) {
        violations.push({
          kind: 'blank-gap',
          edge: 'full',
          px: round2(vpHeight),
        });
      }
    } else {
      const firstVisible = visibleRows[0];
      const topVoid = firstVisible.rect.top - vp.top;
      if (topVoid > VIEWPORT_BLANK_GAP_PX && (scrollTop > EPSILON || firstVisible.index > 0)) {
        violations.push({
          kind: 'blank-gap',
          edge: 'top',
          index: firstVisible.index,
          px: round2(topVoid),
        });
      }
      for (let i = 0; i < visibleRows.length - 1; i += 1) {
        const cur = visibleRows[i];
        const next = visibleRows[i + 1];
        const gap = next.rect.top - cur.rect.bottom;
        if (gap > VIEWPORT_BLANK_GAP_PX) {
          violations.push({
            kind: 'blank-gap',
            edge: 'between',
            index: cur.index,
            nextIndex: next.index,
            px: round2(gap),
          });
        }
      }
      if (remainingBelow > VIEWPORT_BLANK_GAP_PX) {
        const lastVisible = visibleRows[visibleRows.length - 1];
        const coveredBottom = hasVisibleTail
          ? Math.max(lastVisible.rect.bottom, tailSlot.bottom)
          : lastVisible.rect.bottom;
        const bottomVoid = vp.bottom - coveredBottom;
        if (bottomVoid > VIEWPORT_BLANK_GAP_PX) {
          violations.push({
            kind: 'blank-gap',
            edge: 'bottom',
            index: lastVisible.index,
            px: round2(bottomVoid),
          });
        }
      }
    }
  }

  if (composer && composer.height > EPSILON && composer.width > EPSILON) {
    const composerHorizWithViewport = Math.min(vp.right, composer.right) - Math.max(vp.left, composer.left);
    if (composerHorizWithViewport > INTERSECTION_EPSILON && Number.isFinite(vp.bottom)) {
      const viewportOverlapPx = vp.bottom - composer.top;
      if (viewportOverlapPx > COMPOSER_OVERLAP_TOLERANCE_PX) {
        violations.push({
          kind: 'composer-overlap',
          row: '[data-transcript-scroll]',
          px: round2(viewportOverlapPx),
          atBottom,
        });
      }
    }
    const lastVisible = visibleRows.length > 0
      ? visibleRows[visibleRows.length - 1]
      : (atBottom && sorted.length > 0 ? sorted[sorted.length - 1] : null);
    if (lastVisible) {
      const horiz = Math.min(lastVisible.rect.right, composer.right) - Math.max(lastVisible.rect.left, composer.left);
      if (horiz > INTERSECTION_EPSILON) {
        const paintedBottom = scrollClipsY ? Math.min(lastVisible.rect.bottom, vp.bottom) : lastVisible.rect.bottom;
        const effectiveBottom = (atBottom && lastVisible === sorted[sorted.length - 1])
          ? Math.max(paintedBottom, lastVisible.rect.bottom)
          : paintedBottom;
        const overlapPx = effectiveBottom - composer.top;
        if (overlapPx > COMPOSER_OVERLAP_TOLERANCE_PX) {
          violations.push({
            kind: 'composer-overlap',
            index: lastVisible.index,
            px: round2(overlapPx),
            atBottom,
          });
        }
      }
    }
    if (tailSlot && tailSlot.height > EPSILON && tailSlot.width > EPSILON) {
      const tailHoriz = Math.min(tailSlot.right, composer.right) - Math.max(tailSlot.left, composer.left);
      if (tailHoriz > INTERSECTION_EPSILON) {
        const paintedTailBottom = scrollClipsY ? Math.min(tailSlot.bottom, vp.bottom) : tailSlot.bottom;
        const effectiveTailBottom = atBottom ? Math.max(paintedTailBottom, tailSlot.bottom) : paintedTailBottom;
        const tailOverlapPx = effectiveTailBottom - composer.top;
        if (tailOverlapPx > COMPOSER_OVERLAP_TOLERANCE_PX) {
          violations.push({
            kind: 'composer-overlap',
            row: '[data-transcript-tail-slot]',
            px: round2(tailOverlapPx),
            atBottom,
          });
        }
      }
    }
  }

  const effectiveMinRows = Math.max(minVisibleRows, requireNonEmpty || expectedMarkers.length > 0 ? 1 : 0);
  if (effectiveMinRows > 0 && visibleRows.length < effectiveMinRows) {
    violations.push({
      kind: 'empty-viewport',
      expectedMinRows: effectiveMinRows,
      actualVisibleRows: visibleRows.length,
    });
  }

  const missingMarkers = [];
  if (expectedMarkers.length > 0) {
    const corpus = visibleRows.map((r) => `${r.text ?? ''} ${(r.blockIds ?? []).join(' ')}`).join('\n');
    for (const marker of expectedMarkers) {
      const matched = marker instanceof RegExp ? marker.test(corpus) : corpus.includes(String(marker));
      if (!matched) {
        missingMarkers.push(String(marker));
        violations.push({
          kind: 'missing-content',
          marker: String(marker),
        });
      }
    }
  }

  return {
    ok: violations.length === 0,
    visibleRowCount: visibleRows.length,
    missingMarkers,
    violations,
  };
}

/**
 * Inspect visible transcript rows for non-empty content and required message markers
 * so an empty or swallowed viewport can never pass geometry checks vacuous-green.
 */
export async function inspectTimelineContent(
  page,
  { targetAgentId = null, requireNonEmpty = false, minVisibleRows = 0, expectedMarkers = [] } = {},
) {
  const serializedMarkers = expectedMarkers.map((m) => (
    m instanceof RegExp ? { kind: 'regex', source: m.source, flags: m.flags } : { kind: 'string', value: String(m) }
  ));
  return page.evaluate(({ aid, needNonEmpty, minRows, markers }) => {
    const EPSILON = 0.5;
    const host = aid ? document.querySelector(`[data-agent-workspace-target="${aid}"]`) : null;
    const scroller = host?.querySelector('[data-transcript-scroll]') ?? document.querySelector('[data-transcript-scroll]');
    if (!scroller) {
      return {
        ok: false,
        visibleRows: 0,
        totalRows: 0,
        matchedMarkers: [],
        missingMarkers: markers.map((m) => (m.kind === 'regex' ? `/${m.source}/${m.flags}` : m.value)),
        failures: [{ at: 'content', kind: 'no-scroller', reason: 'no [data-transcript-scroll] container found' }],
      };
    }
    const viewport = scroller.getBoundingClientRect();
    const allRows = [...scroller.querySelectorAll('[data-transcript-virtual-item]')]
      .map((el) => ({
        el,
        index: Number(el.getAttribute('data-index') ?? 0),
        rect: el.getBoundingClientRect(),
      }))
      .sort((a, b) => a.index - b.index);
    const visible = allRows.filter(
      (r) => r.rect.height > EPSILON && r.rect.width > EPSILON
        && r.rect.bottom > viewport.top + EPSILON && r.rect.top < viewport.bottom - EPSILON,
    );
    const failures = [];
    const effectiveMinRows = Math.max(minRows, needNonEmpty || markers.length > 0 ? 1 : 0);
    if (effectiveMinRows > 0 && visible.length < effectiveMinRows) {
      failures.push({
        at: 'content',
        kind: 'empty-viewport',
        expectedMinRows: effectiveMinRows,
        actualVisibleRows: visible.length,
        totalRows: allRows.length,
      });
    }
    const visibleText = visible.map((r) => (r.el.textContent ?? '').trim()).join('\n');
    const visibleBlockIds = visible.flatMap((r) => [...r.el.querySelectorAll('[data-block-id]')].map((b) => b.getAttribute('data-block-id') ?? ''));
    const searchable = `${visibleText}\n${visibleBlockIds.join('\n')}`;
    const matchedMarkers = [];
    const missingMarkers = [];
    for (const marker of markers) {
      const label = marker.kind === 'regex' ? `/${marker.source}/${marker.flags}` : marker.value;
      const hit = marker.kind === 'regex'
        ? new RegExp(marker.source, marker.flags).test(searchable)
        : searchable.includes(marker.value);
      if (hit) matchedMarkers.push(label);
      else {
        missingMarkers.push(label);
        failures.push({ at: 'content', kind: 'missing-content', marker: label });
      }
    }
    return {
      ok: failures.length === 0,
      visibleRows: visible.length,
      totalRows: allRows.length,
      matchedMarkers,
      missingMarkers,
      failures,
    };
  }, { aid: targetAgentId, needNonEmpty: requireNonEmpty, minRows: minVisibleRows, markers: serializedMarkers });
}

/**
 * Collect both settled-state (at-rest) and live painted-frame
 * timeline overlap/tail-overlap/composer-overlap/escape violations without throwing.
 * Fails closed if the monitor is missing or sampled zero frames, and optionally
 * verifies non-empty expected content markers/counts.
 */
export async function collectTimelineIntegrity(page, options = {}) {
  const restResult = await timelineAtRest(page, options);
  const report = await drainTimeline(page);
  const rest = Array.isArray(restResult) ? restResult : (restResult?.violations ?? []);
  const installed = Boolean(report.installed && (Array.isArray(restResult) || restResult?.installed !== false));
  const failures = [];
  if (!installed) {
    failures.push({ at: 'monitor', kind: 'monitor-missing', reason: 'window.__kikiTimeline was not installed' });
  } else if (report.frames === 0) {
    failures.push({ at: 'monitor', kind: 'zero-frames', reason: 'timeline monitor sampled 0 frames' });
  }
  for (const violation of rest) {
    if (violation.kind !== 'hole') {
      failures.push({ at: 'rest', ...violation });
    }
  }
  for (const kind of ['overlap', 'escape', 'tail-overlap', 'composer-overlap', 'blank-gap']) {
    const worst = report.longest[kind];
    if (worst !== undefined && worst.frames > TIMELINE_MAX_TRANSIENT_FRAMES) {
      failures.push({ at: 'live', kind, ...worst });
    }
  }
  const checkContent = Boolean(
    options.requireNonEmpty
    || (typeof options.minVisibleRows === 'number' && options.minVisibleRows > 0)
    || (Array.isArray(options.expectedMarkers) && options.expectedMarkers.length > 0),
  );
  let content = null;
  if (checkContent) {
    content = await inspectTimelineContent(page, {
      targetAgentId: options.targetAgentId ?? null,
      requireNonEmpty: Boolean(options.requireNonEmpty),
      minVisibleRows: options.minVisibleRows ?? 0,
      expectedMarkers: options.expectedMarkers ?? [],
    });
    for (const failure of content.failures) {
      failures.push(failure);
    }
  }
  const totals = summarizeTimeline(report);
  return {
    installed,
    frames: report.frames,
    windowFrames: report.windowFrames ?? report.frames,
    rowPairSamples: report.rowPairSamples ?? 0,
    tailPairSamples: report.tailPairSamples ?? 0,
    composerPairSamples: report.composerPairSamples ?? 0,
    observedHeightChanges: report.observedHeightChanges ?? 0,
    firstOffendingFrame: report.firstOffendingFrame ?? null,
    content,
    totals,
    failures,
  };
}

/**
 * Proof gate: fail when rows overlap / escape / hide behind composer at rest,
 * or when an overlap/escape/composer-overlap stayed on screen longer than the
 * transient budget, or when requested expected content is missing.
 */
export async function assertTimelineIntegrity(page, context, options = {}) {
  const { frames, totals, content, failures } = await collectTimelineIntegrity(page, options);
  if (failures.length > 0) {
    throw new Error(`${context}: timeline integrity failed — ${JSON.stringify(failures.slice(0, 4))} totals=${JSON.stringify(totals)}`);
  }
  return { frames, totals, content };
}

async function inspectRowMonotonicity(page, targetAgentId = null) {
  return page.evaluate((aid) => {
    const EPSILON = 0.5;
    const host = aid ? document.querySelector(`[data-agent-workspace-target="${aid}"]`) : null;
    const scroller = host?.querySelector('[data-transcript-scroll]') ?? document.querySelector('[data-transcript-scroll]');
    if (!scroller) return { ok: false, rowCount: 0, violations: [{ kind: 'no-scroller' }] };
    const rows = [...scroller.querySelectorAll('[data-transcript-virtual-item]')]
      .map((el) => ({ index: Number(el.getAttribute('data-index') ?? 0), rect: el.getBoundingClientRect() }))
      .filter((r) => r.rect.height > EPSILON && r.rect.width > EPSILON)
      .sort((a, b) => a.index - b.index);
    const violations = [];
    for (let i = 0; i < rows.length - 1; i += 1) {
      const cur = rows[i];
      const next = rows[i + 1];
      if (next.rect.top + EPSILON < cur.rect.top) {
        violations.push({
          kind: 'non-monotonic',
          index: cur.index,
          nextIndex: next.index,
          px: Number((cur.rect.top - next.rect.top).toFixed(2)),
        });
      }
      if (next.index === cur.index + 1 && cur.rect.bottom - next.rect.top > EPSILON) {
        violations.push({
          kind: 'overlap',
          index: cur.index,
          nextIndex: next.index,
          px: Number((cur.rect.bottom - next.rect.top).toFixed(2)),
        });
      }
    }
    return { ok: violations.length === 0, rowCount: rows.length, violations };
  }, targetAgentId);
}

/**
 * Verify row monotonicity and zero overlap both before and after toggling
 * collapsible tool/thinking/fold blocks (expand + restore round-trip).
 */
export async function collectExpandCollapseReflow(
  page,
  {
    selector = DEFAULT_COLLAPSIBLE_SELECTOR,
    targetAgentId = null,
    maxToggles = 4,
    requireToggles = 0,
    settleFrames = 4,
    timeoutMs = 3000,
    expectedMarkers = [],
    minVisibleRows = 0,
    requireNonEmpty = false,
  } = {},
) {
  const failures = [];
  const integrityOpts = { frames: settleFrames, timeoutMs, targetAgentId, expectedMarkers, minVisibleRows, requireNonEmpty };
  const beforeMono = await inspectRowMonotonicity(page, targetAgentId);
  const beforeIntegrity = await collectTimelineIntegrity(page, integrityOpts);
  for (const v of beforeMono.violations) failures.push({ phase: 'before', ...v });
  for (const f of beforeIntegrity.failures) failures.push({ phase: 'before', ...f });

  const toggleCount = await page.evaluate(({ sel, aid }) => {
    const host = aid ? document.querySelector(`[data-agent-workspace-target="${aid}"]`) : null;
    const scroller = host?.querySelector('[data-transcript-scroll]') ?? document.querySelector('[data-transcript-scroll]');
    if (!scroller) return 0;
    return scroller.querySelectorAll(sel).length;
  }, { sel: selector, aid: targetAgentId });

  if (requireToggles > 0 && toggleCount < requireToggles) {
    failures.push({
      phase: 'discover',
      kind: 'insufficient-collapsible-toggles',
      expected: requireToggles,
      actual: toggleCount,
    });
  }

  const limit = Math.min(toggleCount, maxToggles);
  const transitions = [];
  for (let i = 0; i < limit; i += 1) {
    const toggleAndCheck = async (stepLabel) => {
      const clicked = await page.evaluate(({ sel, aid, idx }) => {
        const host = aid ? document.querySelector(`[data-agent-workspace-target="${aid}"]`) : null;
        const scroller = host?.querySelector('[data-transcript-scroll]') ?? document.querySelector('[data-transcript-scroll]');
        const buttons = scroller ? [...scroller.querySelectorAll(sel)] : [];
        const btn = buttons[idx];
        if (!btn) return null;
        const beforeExpanded = btn.getAttribute('aria-expanded');
        btn.click();
        return { beforeExpanded, afterExpanded: btn.getAttribute('aria-expanded') };
      }, { sel: selector, aid: targetAgentId, idx: i });
      const mono = await inspectRowMonotonicity(page, targetAgentId);
      const integrity = await collectTimelineIntegrity(page, integrityOpts);
      for (const v of mono.violations) failures.push({ phase: stepLabel, toggleIndex: i, ...v });
      for (const f of integrity.failures) failures.push({ phase: stepLabel, toggleIndex: i, ...f });
      return { toggleIndex: i, stepLabel, clicked, ok: mono.ok && integrity.failures.length === 0 };
    };
    transitions.push(await toggleAndCheck('toggled'));
    transitions.push(await toggleAndCheck('restored'));
  }

  return {
    ok: failures.length === 0,
    discoveredToggles: toggleCount,
    togglesTested: limit,
    before: { ok: beforeMono.ok && beforeIntegrity.failures.length === 0, rowCount: beforeMono.rowCount },
    transitions,
    failures,
  };
}

/**
 * Proof gate wrapper around `collectExpandCollapseReflow` that throws on any
 * monotonicity, overlap, composer-overlap, escape, or content failure before
 * or after toggling collapsible blocks.
 */
export async function assertExpandCollapseReflow(page, context, options = {}) {
  const result = await collectExpandCollapseReflow(page, options);
  if (!result.ok) {
    throw new Error(`${context}: expand/collapse reflow failed — ${JSON.stringify(result.failures.slice(0, 4))}`);
  }
  return result;
}

/**
 * Verify that rendered non-system turns display visible user message content
 * outside collapsed `[data-history-fold]` groups without requiring manual
 * fold expansion.
 */
export async function inspectTranscriptVisibility(page, targetAgentId = 'main') {
  return page.evaluate((aid) => {
    const host = document.querySelector(`[data-agent-workspace-target="${aid}"]`);
    const scroller = host?.querySelector('[data-transcript-scroll]') ?? document.querySelector('[data-transcript-scroll]');
    if (!scroller) {
      return { ok: false, reason: 'no_scroller', turnsChecked: 0, totalVisibleUserBlocks: 0, hiddenUserTurns: [] };
    }
    const rows = [...scroller.querySelectorAll('[data-transcript-virtual-item]')].sort(
      (a, b) => Number(a.getAttribute('data-index') ?? 0) - Number(b.getAttribute('data-index') ?? 0),
    );
    const byTurn = new Map();
    for (let rIdx = 0; rIdx < rows.length; rIdx += 1) {
      const row = rows[rIdx];
      const turnNode = row.querySelector('[data-turn-id]');
      let turnId = turnNode?.getAttribute('data-turn-id');
      if (!turnId && row.querySelector('[data-block-id^="user-"]') !== null) {
        for (let nextIdx = rIdx + 1; nextIdx < rows.length; nextIdx += 1) {
          const nextTurn = rows[nextIdx].querySelector('[data-turn-id]')?.getAttribute('data-turn-id');
          if (nextTurn) {
            turnId = nextTurn;
            break;
          }
        }
      }
      if (!turnId) continue;
      if (!byTurn.has(turnId)) {
        byTurn.set(turnId, { rows: [], visibleUserBlocks: 0, foldedBlocks: 0, assistantBlocks: 0 });
      }
      const entry = byTurn.get(turnId);
      entry.rows.push(row);
      for (const el of row.querySelectorAll('[data-block-id^="user-"]')) {
        const insideCollapsedFold = el.closest('[data-history-fold]:not([data-history-fold-open])') !== null;
        const text = (el.textContent ?? '').trim();
        const hasMedia = el.querySelector('[data-user-media]') !== null;
        if (!insideCollapsedFold && (text.length > 0 || hasMedia)) {
          entry.visibleUserBlocks += 1;
        }
      }
      if (row.querySelector('[data-history-fold]') !== null) entry.foldedBlocks += 1;
      if (row.querySelector('[data-block-id^="assistant-"], [data-block-id^="agent-frame-"], [data-assistant-prose]') !== null) {
        entry.assistantBlocks += 1;
      }
    }
    const turnIds = [...byTurn.keys()];
    const hiddenUserTurns = [];
    const systemSelector = [
      '[data-subagent-ended]',
      '[data-subagent-event]',
      '[data-agent-message-id]',
      '[data-agent-message-sender]',
      '[data-model-switch-notice]',
      '[data-compaction-history]',
      '[data-compaction-summary]',
      '[data-notice-key]',
      '[data-history-fold-origin="system"]',
      '[data-history-fold-incomplete]',
      '[data-turn-gap="start"]',
      '[data-turn-gap="turn"]',
      '[data-block-id^="system-"]',
      '[data-block-id^="reminder-"]',
      '[data-block-id^="skill-"]',
      '[data-block-id^="shell-"]',
      '[data-block-id^="fold-system-"]',
      '[data-block-id^="fold-reminder-"]',
      '[data-block-id^="fold-skill-"]',
      '[data-block-id^="fold-shell-"]',
      '[data-turn-origin="non-user"]',
    ].join(', ');
    let nonSystemTurnsChecked = 0;
    for (let i = 1; i < turnIds.length; i += 1) {
      const tid = turnIds[i];
      const info = byTurn.get(tid);
      const hasSystemOrigin = info.rows.some((r) => r.querySelector(systemSelector) !== null);
      if (hasSystemOrigin) continue;
      nonSystemTurnsChecked += 1;
      if (info.visibleUserBlocks === 0 && (info.foldedBlocks > 0 || info.assistantBlocks > 0)) {
        hiddenUserTurns.push(tid);
      }
    }
    const totalVisibleUserBlocks = [...byTurn.values()].reduce((acc, v) => acc + v.visibleUserBlocks, 0);
    const ok = hiddenUserTurns.length === 0 && (nonSystemTurnsChecked === 0 || totalVisibleUserBlocks > 0);
    return {
      ok,
      reason: ok ? null : hiddenUserTurns.length > 0 ? 'hidden_user_turns' : 'no_visible_user_blocks',
      turnsChecked: nonSystemTurnsChecked,
      totalVisibleUserBlocks,
      hiddenUserTurns,
    };
  }, targetAgentId);
}

/** Totals per `kind:persistence` across labels. */
export function summarizeTimeline(report) {
  const totals = {};
  for (const [bucket, count] of Object.entries(report.counts)) {
    const [, kind, persistence] = bucket.split('|');
    const key = `${kind}:${persistence}`;
    totals[key] = (totals[key] ?? 0) + count;
  }
  return totals;
}
