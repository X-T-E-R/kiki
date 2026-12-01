import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  assertExpandCollapseReflow,
  assertTimelineIntegrity,
  collectExpandCollapseReflow,
  collectTimelineIntegrity,
  evaluateTimelineGeometry,
  installTimelineMonitor,
} from './timeline-integrity.mjs';

function makeRect(top, height, left = 0, width = 800) {
  return { top, bottom: top + height, left, right: left + width, width, height };
}

function createMockTimelinePage({ rows, tailSlot = null, composer = null, toggles = [], viewportHeight = 600, onToggle = null }) {
  const state = {
    rows: rows.map((r) => ({ ...r, rect: { ...r.rect } })),
    tailSlot: tailSlot ? { ...tailSlot } : null,
    composer: composer ? { ...composer } : null,
    toggles: toggles.map((t) => ({ ...t })),
    frames: 4,
  };

  const makeRowElement = (row) => ({
    dataset: { index: String(row.index) },
    textContent: row.text ?? '',
    getAttribute: (attr) => (attr === 'data-index' ? String(row.index) : null),
    getBoundingClientRect: () => ({ ...row.rect }),
    querySelectorAll: (sel) => {
      if (sel === '[data-block-id]') {
        return (row.blockIds ?? []).map((id) => ({ getAttribute: () => id }));
      }
      return [];
    },
  });

  const makeToggleElement = (toggle, idx) => ({
    getAttribute: (attr) => (attr === 'aria-expanded' ? String(Boolean(toggle.expanded)) : null),
    click: () => {
      toggle.expanded = !toggle.expanded;
      if (typeof onToggle === 'function') onToggle(idx, toggle.expanded, state);
    },
  });

  const makeScroller = () => ({
    scrollTop: 0,
    clientHeight: viewportHeight,
    scrollHeight: viewportHeight,
    getBoundingClientRect: () => makeRect(0, viewportHeight, 0, 800),
    querySelectorAll: (sel) => {
      if (sel === '[data-transcript-virtual-item]') return state.rows.map(makeRowElement);
      return state.toggles.map(makeToggleElement);
    },
  });

  const runScan = () => {
    const res = evaluateTimelineGeometry({
      viewport: makeRect(0, viewportHeight, 0, 800),
      rows: state.rows,
      tailSlot: state.tailSlot,
      composer: state.composer,
      scrollClipsY: true,
      atBottom: true,
    });
    return res.violations;
  };

  return {
    state,
    evaluate: async (fn, arg) => {
      const prevWindow = globalThis.window;
      const prevDocument = globalThis.document;
      const prevRaf = globalThis.requestAnimationFrame;
      const scroller = makeScroller();
      const liveLongest = {};
      for (const v of runScan()) {
        if (!liveLongest[v.kind]) liveLongest[v.kind] = { frames: 1, label: 'test', ...v };
      }
      globalThis.window = {
        __kikiTimeline: {
          installed: true,
          frames: state.frames,
          windowFrames: state.frames,
          rowPairSamples: Math.max(0, state.rows.length - 1),
          tailPairSamples: state.tailSlot ? 1 : 0,
          composerPairSamples: state.composer ? 1 : 0,
          observedHeightChanges: 0,
          counts: {},
          samples: [],
          longest: liveLongest,
          firstOffendingFrame: null,
          scan: runScan,
        },
      };
      globalThis.document = {
        querySelector: (sel) => (sel === '[data-transcript-scroll]' ? scroller : null),
        querySelectorAll: (sel) => (sel === '[data-transcript-virtual-item]' ? state.rows.map(makeRowElement) : []),
      };
      globalThis.requestAnimationFrame = (cb) => {
        cb(performance.now());
        return 1;
      };
      try {
        return await fn(arg);
      } finally {
        globalThis.window = prevWindow;
        globalThis.document = prevDocument;
        globalThis.requestAnimationFrame = prevRaf;
      }
    },
  };
}

describe('timeline-integrity RSI-9 hardening', () => {
  it('detects tail-row and tail-slot overlapping behind sticky bottom composer (> composer.top + 1)', () => {
    const clean = evaluateTimelineGeometry({
      viewport: makeRect(0, 500),
      rows: [
        { index: 0, rect: makeRect(0, 120), text: 'First turn' },
        { index: 1, rect: makeRect(136, 140), text: 'Last visible turn' },
      ],
      tailSlot: makeRect(280, 32),
      composer: makeRect(500, 96),
      atBottom: true,
    });
    assert.equal(clean.ok, true);

    const hiddenBehindComposer = evaluateTimelineGeometry({
      viewport: makeRect(0, 560),
      rows: [
        { index: 0, rect: makeRect(0, 200), text: 'First turn' },
        { index: 1, rect: makeRect(216, 310), text: 'Swallowed tail row' },
      ],
      composer: makeRect(500, 96),
      atBottom: true,
    });
    assert.equal(hiddenBehindComposer.ok, false);
    assert.ok(hiddenBehindComposer.violations.some((v) => v.kind === 'composer-overlap' && v.px === 26));

    const boundaryWithin1Px = evaluateTimelineGeometry({
      viewport: makeRect(0, 500.8),
      rows: [{ index: 0, rect: makeRect(400, 100.8), text: 'Exact seam' }],
      composer: makeRect(500, 96),
      atBottom: true,
    });
    assert.equal(boundaryWithin1Px.ok, true);

    // Flex-flow seam invariant: scroll viewport bottom must sit at or above composer.top + 1
    // at ALL scroll positions (atBottom=false AND atBottom=true).
    const viewportBehindComposerWhileScrolledUp = evaluateTimelineGeometry({
      viewport: makeRect(0, 560),
      rows: [
        { index: 10, rect: makeRect(0, 240), text: 'Mid-history row A' },
        { index: 11, rect: makeRect(256, 220), text: 'Mid-history row B' },
      ],
      composer: makeRect(500, 96),
      atBottom: false,
      scrollTop: 1200,
      scrollHeight: 4000,
    });
    assert.equal(viewportBehindComposerWhileScrolledUp.ok, false);
    assert.ok(
      viewportBehindComposerWhileScrolledUp.violations.some(
        (v) => v.kind === 'composer-overlap' && v.row === '[data-transcript-scroll]' && v.px === 60 && v.atBottom === false,
      ),
    );
  });

  it('detects unexpected >120px viewport blank-gap voids without flagging short transcripts or offscreen pins', () => {
    // Short transcript (at top, index 0, no content below) has open paper below last row: valid.
    const shortTranscript = evaluateTimelineGeometry({
      viewport: makeRect(0, 600),
      rows: [
        { index: 0, rect: makeRect(24, 60), text: 'Hello' },
        { index: 1, rect: makeRect(100, 80), text: 'Hi there' },
      ],
      composer: makeRect(600, 96),
      atBottom: true,
      scrollTop: 0,
      scrollHeight: 600,
    });
    assert.equal(shortTranscript.ok, true);

    // Offscreen pinned row #0 above viewport while visible rows #20..#23 fill viewport: valid.
    const pinnedOffscreen = evaluateTimelineGeometry({
      viewport: makeRect(0, 500),
      rows: [
        { index: 0, rect: makeRect(-2400, 120), text: 'Pinned playing audio offscreen' },
        { index: 20, rect: makeRect(-20, 160), text: 'Visible row 20' },
        { index: 21, rect: makeRect(156, 180), text: 'Visible row 21' },
        { index: 22, rect: makeRect(352, 180), text: 'Visible row 22' },
      ],
      composer: makeRect(500, 96),
      atBottom: false,
      scrollTop: 2400,
      scrollHeight: 6000,
    });
    assert.equal(pinnedOffscreen.ok, true);

    // Top blank void (>120px) when scrolled into history: fail.
    const topVoid = evaluateTimelineGeometry({
      viewport: makeRect(0, 500),
      rows: [
        { index: 15, rect: makeRect(180, 160), text: 'Missing top rows' },
        { index: 16, rect: makeRect(356, 160), text: 'Row 16' },
      ],
      composer: makeRect(500, 96),
      atBottom: false,
      scrollTop: 1800,
      scrollHeight: 5000,
    });
    assert.equal(topVoid.ok, false);
    assert.ok(topVoid.violations.some((v) => v.kind === 'blank-gap' && v.edge === 'top' && v.px === 180));

    // Inter-row blank void (>120px) between adjacent visible rows: fail.
    const betweenVoid = evaluateTimelineGeometry({
      viewport: makeRect(0, 500),
      rows: [
        { index: 15, rect: makeRect(0, 120), text: 'Row 15' },
        { index: 17, rect: makeRect(290, 210), text: 'Row 17 after missing row 16' },
      ],
      composer: makeRect(500, 96),
      atBottom: false,
      scrollTop: 1800,
      scrollHeight: 5000,
    });
    assert.equal(betweenVoid.ok, false);
    assert.ok(betweenVoid.violations.some((v) => v.kind === 'blank-gap' && v.edge === 'between' && v.px === 170));

    // Bottom blank void (>120px) while more content continues below viewport: fail.
    const bottomVoid = evaluateTimelineGeometry({
      viewport: makeRect(0, 500),
      rows: [
        { index: 15, rect: makeRect(0, 140), text: 'Row 15' },
        { index: 16, rect: makeRect(156, 140), text: 'Row 16' },
      ],
      composer: makeRect(500, 96),
      atBottom: false,
      scrollTop: 1800,
      scrollHeight: 5000,
    });
    assert.equal(bottomVoid.ok, false);
    assert.ok(bottomVoid.violations.some((v) => v.kind === 'blank-gap' && v.edge === 'bottom' && v.px === 204));

    // Full-viewport blank void when rows exist offscreen: fail.
    const fullVoid = evaluateTimelineGeometry({
      viewport: makeRect(0, 500),
      rows: [{ index: 0, rect: makeRect(-800, 120), text: 'Offscreen only' }],
      composer: makeRect(500, 96),
      atBottom: false,
      scrollTop: 900,
      scrollHeight: 4000,
    });
    assert.equal(fullVoid.ok, false);
    assert.ok(fullVoid.violations.some((v) => v.kind === 'blank-gap' && v.edge === 'full' && v.px === 500));
  });

  it('rejects empty/swallowed viewport and missing expected content markers instead of passing vacuous-green', async () => {
    const emptyPage = createMockTimelinePage({
      rows: [],
      composer: makeRect(520, 80),
      viewportHeight: 520,
    });
    const emptyRes = await collectTimelineIntegrity(emptyPage, {
      requireNonEmpty: true,
      minVisibleRows: 2,
      expectedMarkers: ['expected assistant answer'],
      frames: 1,
    });
    assert.ok(emptyRes.failures.some((f) => f.kind === 'empty-viewport'));
    assert.ok(emptyRes.failures.some((f) => f.kind === 'missing-content' && f.marker === 'expected assistant answer'));
    await assert.rejects(
      () => assertTimelineIntegrity(emptyPage, 'swallowed-viewport', { requireNonEmpty: true, expectedMarkers: ['hello'], frames: 1 }),
      /timeline integrity failed/u,
    );

    const populatedPage = createMockTimelinePage({
      rows: [
        { index: 0, rect: makeRect(0, 80), text: 'User prompt', blockIds: ['user-1'] },
        { index: 1, rect: makeRect(96, 100), text: 'expected assistant answer', blockIds: ['assistant-1'] },
      ],
      composer: makeRect(520, 80),
      viewportHeight: 520,
    });
    const okRes = await assertTimelineIntegrity(populatedPage, 'populated-viewport', {
      requireNonEmpty: true,
      minVisibleRows: 2,
      expectedMarkers: ['expected assistant answer', 'assistant-1'],
      frames: 1,
    });
    assert.equal(okRes.content.ok, true);
    assert.equal(okRes.content.visibleRows, 2);
  });

  it('verifies row monotonicity and zero overlap before & after expand/collapse toggles and catches post-expand overlap', async () => {
    const healthyPage = createMockTimelinePage({
      rows: [
        { index: 0, rect: makeRect(0, 60), text: 'Thinking block', blockIds: ['thinking-1'] },
        { index: 1, rect: makeRect(76, 80), text: 'Final response', blockIds: ['assistant-1'] },
      ],
      composer: makeRect(520, 80),
      viewportHeight: 520,
      toggles: [{ expanded: false }],
      onToggle: (_idx, expanded, st) => {
        st.rows[0].rect = expanded ? makeRect(0, 180) : makeRect(0, 60);
        st.rows[1].rect = expanded ? makeRect(196, 80) : makeRect(76, 80);
      },
    });
    const passReflow = await assertExpandCollapseReflow(healthyPage, 'healthy-reflow', {
      requireToggles: 1,
      settleFrames: 1,
      expectedMarkers: ['Final response'],
    });
    assert.equal(passReflow.ok, true);
    assert.equal(passReflow.togglesTested, 1);
    assert.equal(passReflow.transitions.length, 2);

    const buggyPage = createMockTimelinePage({
      rows: [
        { index: 0, rect: makeRect(0, 60), text: 'Thinking block', blockIds: ['thinking-1'] },
        { index: 1, rect: makeRect(76, 80), text: 'Final response', blockIds: ['assistant-1'] },
      ],
      composer: makeRect(520, 80),
      viewportHeight: 520,
      toggles: [{ expanded: false }],
      onToggle: (_idx, expanded, st) => {
        // Bug: row 0 expands to bottom=200 without shifting row 1 (top=76) -> overlap!
        st.rows[0].rect = expanded ? makeRect(0, 200) : makeRect(0, 60);
      },
    });
    const failReflow = await collectExpandCollapseReflow(buggyPage, { requireToggles: 1, settleFrames: 1 });
    assert.equal(failReflow.ok, false);
    assert.ok(failReflow.failures.some((f) => f.phase === 'toggled' && f.kind === 'overlap'));
  });

  it('scopes in-page monitor composer lookup strictly to the owning pane and ignores side panes and inline editors', async () => {
    let monitorFn = null;
    await installTimelineMonitor({
      addInitScript: async (fn) => { monitorFn = fn; },
    });
    assert.equal(typeof monitorFn, 'function');

    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const prevGetComputedStyle = globalThis.getComputedStyle;
    const prevRaf = globalThis.requestAnimationFrame;
    const prevMC = globalThis.MessageChannel;

    const makeEl = ({ rect, attrs = {}, matchesSet = new Set(), children = [], parent = null, scrollProps = null }) => {
      const el = {
        parentElement: parent,
        firstElementChild: children[0] ?? null,
        nextElementSibling: null,
        scrollTop: scrollProps?.scrollTop ?? 0,
        scrollHeight: scrollProps?.scrollHeight ?? rect.height,
        clientHeight: scrollProps?.clientHeight ?? rect.height,
        getBoundingClientRect: () => ({ ...rect }),
        getAttribute: (name) => attrs[name] ?? null,
        hasAttribute: (name) => name in attrs,
        matches: (sel) => sel.split(',').some((part) => matchesSet.has(part.trim())),
        contains: (other) => {
          let cur = other;
          while (cur) {
            if (cur === el) return true;
            cur = cur.parentElement;
          }
          return false;
        },
        closest: (sel) => {
          let cur = el;
          while (cur) {
            if (cur.matches(sel)) return cur;
            cur = cur.parentElement;
          }
          return null;
        },
        querySelector: (sel) => {
          if (sel.startsWith(':scope > ')) {
            const sub = sel.slice(':scope > '.length);
            return children.find((c) => c.matches(sub)) ?? null;
          }
          const stack = [...children];
          while (stack.length > 0) {
            const node = stack.shift();
            if (node.matches(sel)) return node;
            stack.push(...(node._children ?? []));
          }
          return null;
        },
        querySelectorAll: (sel) => {
          const out = [];
          const stack = [...children];
          while (stack.length > 0) {
            const node = stack.shift();
            if (node.matches(sel)) out.push(node);
            stack.push(...(node._children ?? []));
          }
          return out;
        },
        _children: children,
      };
      for (let i = 0; i < children.length; i += 1) {
        children[i].parentElement = el;
        children[i].nextElementSibling = children[i + 1] ?? null;
      }
      return el;
    };

    // Main pane: flex-flow transcript (0..500) above its owning [data-composer-seat] (500..600),
    // plus an inline [data-edit-editor] [data-composer-card] inside the transcript (120..220).
    const inlineCard = makeEl({ rect: makeRect(120, 100, 0, 760), matchesSet: new Set(['[data-composer-card]', '[data-composer-seat]']) });
    const inlineEditor = makeEl({ rect: makeRect(120, 100, 0, 760), matchesSet: new Set(['[data-edit-editor]']), children: [inlineCard] });
    const mainRow0 = makeEl({ rect: makeRect(0, 240, 0, 760), attrs: { 'data-index': '0' }, matchesSet: new Set(['[data-transcript-virtual-item]']), children: [inlineEditor] });
    const mainRow1 = makeEl({ rect: makeRect(256, 220, 0, 760), attrs: { 'data-index': '1' }, matchesSet: new Set(['[data-transcript-virtual-item]']) });
    const mainScroll = makeEl({
      rect: makeRect(0, 500, 0, 760),
      matchesSet: new Set(['[data-transcript-scroll]']),
      children: [mainRow0, mainRow1],
      scrollProps: { scrollTop: 0, scrollHeight: 500, clientHeight: 500 },
    });
    const mainHost = makeEl({ rect: makeRect(0, 500, 0, 760), attrs: { 'data-agent-workspace-target': 'main' }, matchesSet: new Set(['[data-agent-workspace-target]']), children: [mainScroll] });
    const mainSeat = makeEl({ rect: makeRect(500, 100, 0, 760), matchesSet: new Set(['[data-composer-seat]']) });
    makeEl({ rect: makeRect(0, 600, 0, 760), matchesSet: new Set(['.conversation-middle']), children: [mainHost, mainSeat] });

    // Side pane: [data-agent-tab-workspace] extending 0..600 (below mainSeat.top=500) with NO composer of its own.
    const sideRow0 = makeEl({ rect: makeRect(0, 580, 0, 760), attrs: { 'data-index': '0' }, matchesSet: new Set(['[data-transcript-virtual-item]']) });
    const sideScroll = makeEl({
      rect: makeRect(0, 600, 0, 760),
      matchesSet: new Set(['[data-transcript-scroll]']),
      children: [sideRow0],
      scrollProps: { scrollTop: 0, scrollHeight: 600, clientHeight: 600 },
    });
    const sideHost = makeEl({ rect: makeRect(0, 600, 0, 760), attrs: { 'data-agent-workspace-target': 'child-1' }, matchesSet: new Set(['[data-agent-workspace-target]']), children: [sideScroll] });
    makeEl({ rect: makeRect(0, 600, 0, 760), matchesSet: new Set(['[data-agent-tab-workspace]']), children: [sideHost] });

    try {
      globalThis.window = {};
      globalThis.document = {
        documentElement: { style: { zoom: '1' } },
        body: makeEl({ rect: makeRect(0, 600, 0, 1440) }),
        querySelectorAll: (sel) => (sel === '[data-transcript-scroll]' ? [mainScroll, sideScroll] : []),
      };
      globalThis.getComputedStyle = () => ({
        zoom: '1',
        display: 'block',
        visibility: 'visible',
        opacity: '1',
        position: 'static',
        overflowY: 'auto',
      });
      globalThis.requestAnimationFrame = () => 1;
      globalThis.MessageChannel = class {
        constructor() {
          this.port1 = { onmessage: null };
          this.port2 = { postMessage: () => {} };
        }
      };

      monitorFn();
      const violations = globalThis.window.__kikiTimeline.scan();
      assert.deepEqual(violations, []);

      // Subagent side pane ([data-agent-tab-workspace]) with BOTH an earlier inline
      // [data-edit-editor] card AND a live docked [data-composer-seat] sibling:
      // 1) clean flex seam (viewport 0..480, docked seat 480..600) passes;
      // 2) overlapping viewport/row (viewport 0..540 > seat.top=480) is caught.
      const subInlineCard = makeEl({ rect: makeRect(60, 80, 0, 520), matchesSet: new Set(['[data-composer-seat]']) });
      const subInlineEditor = makeEl({ rect: makeRect(60, 80, 0, 520), matchesSet: new Set(['[data-edit-editor]']), children: [subInlineCard] });
      const subRowRect = makeRect(220, 230, 0, 520);
      const subRow = makeEl({ rect: subRowRect, attrs: { 'data-index': '0' }, matchesSet: new Set(['[data-transcript-virtual-item]']), children: [subInlineEditor] });
      const subScrollRect = makeRect(0, 480, 0, 520);
      const subScroll = makeEl({
        rect: subScrollRect,
        matchesSet: new Set(['[data-transcript-scroll]']),
        children: [subRow],
        scrollProps: { scrollTop: 0, scrollHeight: 480, clientHeight: 480 },
      });
      const subHost = makeEl({ rect: subScrollRect, attrs: { 'data-agent-workspace-target': 'child-docked' }, matchesSet: new Set(['[data-agent-workspace-target]']), children: [subScroll] });
      const subDockedSeat = makeEl({ rect: makeRect(480, 120, 0, 520), matchesSet: new Set(['[data-composer-seat]']) });
      makeEl({ rect: makeRect(0, 600, 0, 520), matchesSet: new Set(['[data-agent-tab-workspace]']), children: [subHost, subDockedSeat] });

      globalThis.document.querySelectorAll = (sel) => (sel === '[data-transcript-scroll]' ? [subScroll] : []);
      assert.deepEqual(globalThis.window.__kikiTimeline.scan(), []);

      // Shift subScroll + subRow past subDockedSeat.top (480) to prove the docked seat is checked.
      subScrollRect.height = 540;
      subScrollRect.bottom = 540;
      subScroll.clientHeight = 540;
      subScroll.scrollHeight = 540;
      subRowRect.height = 300;
      subRowRect.bottom = 520;
      const overlapViolations = globalThis.window.__kikiTimeline.scan();
      assert.ok(
        overlapViolations.some((v) => v.kind === 'composer-overlap' && v.host === 'child-docked'),
        `expected composer-overlap on child-docked subagent pane, got ${JSON.stringify(overlapViolations)}`,
      );
    } finally {
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
      globalThis.getComputedStyle = prevGetComputedStyle;
      globalThis.requestAnimationFrame = prevRaf;
      globalThis.MessageChannel = prevMC;
    }
  });
});
