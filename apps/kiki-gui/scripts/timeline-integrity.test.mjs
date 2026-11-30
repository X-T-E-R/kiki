import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  assertExpandCollapseReflow,
  assertTimelineIntegrity,
  collectExpandCollapseReflow,
  collectTimelineIntegrity,
  evaluateTimelineGeometry,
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
      viewport: makeRect(0, 505),
      rows: [{ index: 0, rect: makeRect(400, 100.8), text: 'Exact seam' }],
      composer: makeRect(500, 96),
      atBottom: true,
    });
    assert.equal(boundaryWithin1Px.ok, true);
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
});
