// @vitest-environment jsdom

import { act, useLayoutEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createMemoryRouter, MemoryRouter, RouterProvider, useLocation, useNavigationType } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createViewState,
  type AssistantBlock,
  type Block,
  type SessionViewState,
  type ToolBlock,
  type UserBlock,
} from '@kiki/session-core/session';

import { I18nProvider } from '../../i18n';
import { clearNavHistory, recordNavigation } from '../../lib/navHistory';
import { resetTimelineLocatorsForTests } from '../../lib/timelineLocate';
import { Transcript } from '../Transcript';
import {
  clearTranscriptSessionCache,
  peekTranscriptSessionCache,
  transcriptSessionCacheKey,
} from './transcriptSessionCache';

const roots: Root[] = [];
const restores: (() => void)[] = [];
const customHeightsByKey = new Map<string, number>();

function installElementProperty(name: string, descriptor: PropertyDescriptor): void {
  const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, name);
  Object.defineProperty(HTMLElement.prototype, name, { configurable: true, ...descriptor });
  restores.push(() => {
    if (original !== undefined) {
      Object.defineProperty(HTMLElement.prototype, name, original);
    } else {
      delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
    }
  });
}

let activeViewportWidth = 900;
let activeViewportHeight = 480;
let metricsInstalled = false;

function rowHeightFor(el: HTMLElement): number {
  const key = el.dataset['rowKey'];
  if (key !== undefined && customHeightsByKey.has(key)) {
    return customHeightsByKey.get(key)!;
  }
  return 64;
}

function virtualItemStart(item: HTMLElement): number {
  const windowEl = item.closest<HTMLElement>('[data-transcript-virtual-window]');
  const match = windowEl === null ? null : /translate3d\([^,]+,\s*(-?\d+(?:\.\d+)?)px/.exec(windowEl.style.transform);
  const windowTop = match === null ? 0 : Number.parseFloat(match[1]!);
  let y = windowTop;
  const siblings = windowEl?.querySelectorAll<HTMLElement>(':scope > [data-transcript-virtual-item]') ?? [];
  for (const sib of siblings) {
    if (sib === item) break;
    y += rowHeightFor(sib) + 16;
  }
  return y;
}

function installDomMetrics(viewportWidth = 900, viewportHeight = 480): void {
  activeViewportWidth = viewportWidth;
  activeViewportHeight = viewportHeight;
  if (metricsInstalled) return;
  metricsInstalled = true;

  const isScrollBox = (el: HTMLElement) => Object.hasOwn(el.dataset, 'transcriptScroll');
  const isVirtualItem = (el: HTMLElement) => Object.hasOwn(el.dataset, 'transcriptVirtualItem');

  installElementProperty('offsetHeight', {
    get(this: HTMLElement) {
      if (isScrollBox(this)) return activeViewportHeight;
      if (isVirtualItem(this)) return rowHeightFor(this);
      return 0;
    },
  });
  installElementProperty('offsetWidth', {
    get(this: HTMLElement) {
      return isScrollBox(this) ? activeViewportWidth : 0;
    },
  });
  installElementProperty('clientHeight', {
    get(this: HTMLElement) {
      return isScrollBox(this) ? activeViewportHeight : 0;
    },
  });
  installElementProperty('clientWidth', {
    get(this: HTMLElement) {
      return isScrollBox(this) ? activeViewportWidth : 0;
    },
  });
  installElementProperty('scrollHeight', {
    get(this: HTMLElement) {
      if (!isScrollBox(this)) return 0;
      const content = this.querySelector<HTMLElement>('[data-transcript-virtual-content]');
      const height = Number.parseFloat(content?.style.height ?? '0');
      return Math.max(activeViewportHeight, Number.isFinite(height) ? height : 0);
    },
  });
  installElementProperty('scrollTo', {
    value(this: HTMLElement, options: ScrollToOptions | number, y?: number) {
      const requested = typeof options === 'number' ? (y ?? 0) : (options.top ?? this.scrollTop);
      this.scrollTop = Math.max(0, Math.min(requested, Math.max(0, this.scrollHeight - this.clientHeight)));
      this.dispatchEvent(new Event('scroll'));
    },
  });
  const origRect = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (isScrollBox(this)) {
      return new DOMRect(0, 0, activeViewportWidth, activeViewportHeight);
    }
    const item = this.closest<HTMLElement>('[data-transcript-virtual-item]');
    if (item !== null) {
      const scroll = item.closest<HTMLElement>('[data-transcript-scroll]');
      const top = virtualItemStart(item) - (scroll?.scrollTop ?? 0);
      return new DOMRect(0, top, activeViewportWidth, rowHeightFor(item));
    }
    return origRect.call(this);
  });
}

function userBlock(id: string, text: string, turnId: string): UserBlock {
  return { kind: 'user', id, turnId, text, createdAt: '2026-01-01T00:00:00.000Z' };
}

function assistantBlock(id: string, text: string, turnId: string, streaming = false): AssistantBlock {
  return { kind: 'assistant', id, turnId, text, streaming, createdAt: '2026-01-01T00:00:01.000Z' };
}

function toolBlock(id: string, name: string, turnId: string): ToolBlock {
  return {
    kind: 'tool',
    id,
    turnId,
    toolCallId: `call-${id}`,
    name,
    argsText: '{}',
    args: {},
    display: undefined,
    description: undefined,
    status: 'done',
    output: 'ok',
    isError: undefined,
    durationMs: undefined,
    progressText: undefined,
  };
}

function buildConversation(prefix: string, turns: number): Block[] {
  const blocks: Block[] = [];
  for (let i = 1; i <= turns; i += 1) {
    const turnId = `t${i}`;
    blocks.push(userBlock(`${prefix}-u-${i}`, `Prompt ${i} for ${prefix}`, turnId));
    blocks.push(toolBlock(`${prefix}-tool-${i}-a`, 'Read', turnId));
    blocks.push(toolBlock(`${prefix}-tool-${i}-b`, 'Grep', turnId));
    blocks.push(assistantBlock(`${prefix}-a-${i}`, `Answer ${i} for ${prefix}: details paragraph.`, turnId));
    customHeightsByKey.set(`${prefix}-u-${i}`, 52);
    customHeightsByKey.set(`fold-${prefix}-tool-${i}-a`, 34);
    customHeightsByKey.set(`${prefix}-tool-${i}-a`, 34);
    customHeightsByKey.set(`${prefix}-tool-${i}-b`, 34);
    customHeightsByKey.set(`${prefix}-a-${i}`, 110);
  }
  return blocks;
}

function makeState(
  sessionId: string,
  blocks: readonly Block[],
  extra: Partial<SessionViewState> = {},
): SessionViewState {
  const base = createViewState(sessionId);
  return {
    ...base,
    loaded: true,
    transcriptReady: true,
    blocks: [...blocks],
    ...extra,
  };
}

const CALLBACKS = {
  onLoadOlder: async () => false,
  onResolveApproval: async () => undefined,
  onAnswerQuestion: async () => undefined,
  onDismissQuestion: async () => undefined,
};

async function flushFrames(count = 3): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await act(async () => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 16);
      });
    });
  }
}

beforeEach(() => {
  localStorage.setItem('kiki.locale', 'en');
  clearTranscriptSessionCache();
  resetTimelineLocatorsForTests();
  customHeightsByKey.clear();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop()!;
    await act(async () => {
      root.unmount();
    });
  }
  while (restores.length > 0) restores.pop()!();
  metricsInstalled = false;
  customHeightsByKey.clear();
  clearTranscriptSessionCache();
  resetTimelineLocatorsForTests();
  document.body.innerHTML = '';
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('Slice 7: LRU session cache, width/reset guards, and hidden-tab stream pause', () => {
  it('restores openFolds, scrollAnchor, and key-indexed measurements across Session A -> B -> A switches', async () => {
    installDomMetrics(900, 480);
    const blocksA = buildConversation('sessA', 30);
    const blocksB = buildConversation('sessB', 10);
    const stateA = makeState('session-a', blocksA);
    const stateB = makeState('session-b', blocksB);

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);

    const renderSession = async (state: SessionViewState) => {
      await act(async () => {
        root.render(
          <MemoryRouter>
            <I18nProvider>
              <Transcript key={`${state.sessionId}:main`} {...CALLBACKS} state={state} />
            </I18nProvider>
          </MemoryRouter>,
        );
      });
      await flushFrames(3);
    };

    // 1. Open Session A, scroll up to mid-history, and expand a Worked fold.
    await renderSession(stateA);
    const scrollA1 = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await act(async () => {
      scrollA1.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
      scrollA1.scrollTop = 1800;
      scrollA1.dispatchEvent(new Event('scroll'));
    });
    await flushFrames(3);

    const foldButton = container.querySelector<HTMLButtonElement>('[data-history-fold] button');
    expect(foldButton).not.toBeNull();
    const foldRowKey = foldButton!.closest<HTMLElement>('[data-transcript-virtual-item]')?.dataset['rowKey'];
    expect(foldRowKey).toBeDefined();
    await act(async () => {
      foldButton!.click();
    });
    await flushFrames(3);
    expect(container.querySelector(`[data-block-id="${foldRowKey}"] [data-history-fold-open]`)).not.toBeNull();
    const savedScrollTopBeforeSwitch = scrollA1.scrollTop;
    expect(savedScrollTopBeforeSwitch).toBeGreaterThan(200);

    // 2. Switch to Session B — Session A persists into the 16-session LRU cache.
    await renderSession(stateB);
    const cacheKeyA = transcriptSessionCacheKey('local', 'session-a', 'main', 'process');
    const cachedA = peekTranscriptSessionCache(cacheKeyA);
    expect(cachedA).toBeDefined();
    expect(cachedA!.openFolds.has(foldRowKey!)).toBe(true);
    expect(cachedA!.scrollAnchor.atEnd).toBe(false);
    expect(cachedA!.measurementsByKey.size).toBeGreaterThan(0);
    expect(cachedA!.viewportWidth).toBe(900);

    // 3. Switch back to Session A (even with an appended tail turn!) — openFolds & reading position restore immediately.
    const stateAWithTail = makeState('session-a', [
      ...blocksA,
      userBlock('sessA-u-31', 'New tail prompt', 't31'),
      assistantBlock('sessA-a-31', 'New tail answer', 't31'),
    ]);
    await renderSession(stateAWithTail);

    const scrollA2 = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    // Must stay at mid-history reading position (NOT snap to bottom!) and keep the fold open.
    expect(scrollA2.scrollHeight - scrollA2.clientHeight - scrollA2.scrollTop).toBeGreaterThan(400);
    expect(Math.abs(scrollA2.scrollTop - savedScrollTopBeforeSwitch)).toBeLessThanOrEqual(40);
    expect(container.querySelector(`[data-block-id="${foldRowKey}"] [data-history-fold-open]`)).not.toBeNull();
  });

  it('invalidates cached heights on viewport width change (>8px) while preserving openFolds and scrollAnchor', async () => {
    installDomMetrics(900, 480);
    const blocksA = buildConversation('widthA', 20);
    const stateA = makeState('session-width', blocksA);
    const stateB = makeState('session-other', buildConversation('other', 4));

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);

    const renderSession = async (state: SessionViewState) => {
      await act(async () => {
        root.render(
          <MemoryRouter>
            <I18nProvider>
              <Transcript key={`${state.sessionId}:main`} {...CALLBACKS} state={state} />
            </I18nProvider>
          </MemoryRouter>,
        );
      });
      await flushFrames(3);
    };

    await renderSession(stateA);
    const scroll1 = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await act(async () => {
      scroll1.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
      scroll1.scrollTop = 900;
      scroll1.dispatchEvent(new Event('scroll'));
    });
    await flushFrames(2);
    const foldButton = container.querySelector<HTMLButtonElement>('[data-history-fold] button')!;
    const foldKey = foldButton.closest<HTMLElement>('[data-transcript-virtual-item]')!.dataset['rowKey']!;
    await act(async () => { foldButton.click(); });
    await flushFrames(2);

    await renderSession(stateB);
    const cacheKey = transcriptSessionCacheKey('local', 'session-width', 'main', 'process');
    expect(peekTranscriptSessionCache(cacheKey)!.measurementsByKey.size).toBeGreaterThan(0);

    // Resize viewport width by >8px (900 -> 520) before returning to Session A.
    activeViewportWidth = 520;
    await renderSession(stateA);

    const afterResizeEntry = peekTranscriptSessionCache(cacheKey)!;
    // Measurements were invalidated (width updated to 520), while openFolds & scrollAnchor survived!
    expect(afterResizeEntry.viewportWidth).toBe(520);
    expect(afterResizeEntry.openFolds.has(foldKey)).toBe(true);
    expect(afterResizeEntry.scrollAnchor.atEnd).toBe(false);
    expect(container.querySelector(`[data-block-id="${foldKey}"] [data-history-fold-open]`)).not.toBeNull();
  });

  it('pauses streaming renders with 0 DOM mutations while visible={false} and flushes latest state immediately on visible={true}', async () => {
    installDomMetrics(900, 480);
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);

    const baseTurns = buildConversation('stream', 12);
    const makeStreamState = (deltaIndex: number, streaming = true) =>
      makeState('session-stream', [
        ...baseTurns,
        userBlock('stream-u-live', 'Stream something long', 't13'),
        assistantBlock('stream-a-live', `Delta token payload #${deltaIndex}`, 't13', streaming),
      ], { busy: streaming });

    const renderView = async (state: SessionViewState, visible: boolean) => {
      await act(async () => {
        root.render(
          <MemoryRouter>
            <I18nProvider>
              <Transcript {...CALLBACKS} state={state} visible={visible} />
            </I18nProvider>
          </MemoryRouter>,
        );
      });
    };

    // Mount visible at bottom, then hide the tab.
    await renderView(makeStreamState(0, true), true);
    await flushFrames(2);
    expect(container.textContent).toContain('Delta token payload #0');

    await renderView(makeStreamState(0, true), false);
    await flushFrames(1);

    // Observe every DOM mutation inside the transcript while 50 streaming deltas arrive.
    let mutationsWhileHidden = 0;
    const observer = new MutationObserver((records) => {
      mutationsWhileHidden += records.length;
    });
    observer.observe(container, { childList: true, subtree: true, characterData: true });

    for (let i = 1; i <= 50; i += 1) {
      await renderView(makeStreamState(i, i < 50), false);
    }

    observer.disconnect();
    expect(mutationsWhileHidden).toBe(0);
    // DOM still shows the frozen snapshot (#0), never the intermediate deltas.
    expect(container.textContent).toContain('Delta token payload #0');
    expect(container.textContent).not.toContain('Delta token payload #50');

    // Reveal the tab -> immediately flushes to final delta #50 in one clean pass and lands at bottom!
    await renderView(makeStreamState(50, false), true);
    await flushFrames(2);
    expect(container.textContent).toContain('Delta token payload #50');
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    expect(scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop).toBeLessThanOrEqual(80);
  });

  it('preserves reading anchor and openFolds when revealing a hidden tab after streaming deltas', async () => {
    installDomMetrics(900, 480);
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);

    const baseTurns = buildConversation('readpause', 24);
    const makeStreamState = (deltaIndex: number) =>
      makeState('session-read-pause', [
        ...baseTurns,
        userBlock('rp-u-live', 'Keep streaming in background', 't25'),
        assistantBlock('rp-a-live', `Background update #${deltaIndex}`, 't25', deltaIndex < 20),
      ], { busy: deltaIndex < 20 });

    const renderView = async (state: SessionViewState, visible: boolean) => {
      await act(async () => {
        root.render(
          <MemoryRouter>
            <I18nProvider>
              <Transcript {...CALLBACKS} state={state} visible={visible} />
            </I18nProvider>
          </MemoryRouter>,
        );
      });
    };

    await renderView(makeStreamState(0), true);
    await flushFrames(2);

    // Reader scrolls up into mid-history and opens a fold.
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await act(async () => {
      scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
      scroll.scrollTop = 900;
      scroll.dispatchEvent(new Event('scroll'));
    });
    await flushFrames(2);
    const foldButton = container.querySelector<HTMLButtonElement>('[data-history-fold] button')!;
    const foldKey = foldButton.closest<HTMLElement>('[data-transcript-virtual-item]')!.dataset['rowKey']!;
    await act(async () => { foldButton.click(); });
    await flushFrames(2);
    const readingScrollTop = scroll.scrollTop;

    // Hide tab, stream 20 deltas, then reveal.
    await renderView(makeStreamState(0), false);
    for (let i = 1; i <= 20; i += 1) {
      await renderView(makeStreamState(i), false);
    }
    await renderView(makeStreamState(20), true);
    await flushFrames(2);

    // Reading position & open fold are preserved (does NOT snap to bottom!).
    expect(scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop).toBeGreaterThan(400);
    // The opened fold stays mounted in the reading window and scrollTop stays anchored near it
    // (accounting for jsdom synthetic row heights vs calibrated estimates for newly mounted rows).
    expect(Math.abs(scroll.scrollTop - readingScrollTop)).toBeLessThanOrEqual(160);
    expect(container.querySelector(`[data-block-id="${foldKey}"] [data-history-fold-open]`)).not.toBeNull();
  });

  it('hydrates cached heights and openFolds across a !loaded (resetVersion=0) -> loaded (resetVersion=1) remount', async () => {
    installDomMetrics(900, 480);
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);

    const blocks = buildConversation('preload', 20);
    const loadedState = makeState('session-preload', blocks, { transcriptResetVersion: 1 });
    const unloadedPlaceholder: SessionViewState = {
      ...createViewState('session-preload'),
      loaded: false,
      transcriptReady: false,
      transcriptResetVersion: 0,
      blocks: [],
    };

    const renderView = async (state: SessionViewState) => {
      await act(async () => {
        root.render(
          <MemoryRouter>
            <I18nProvider>
              <Transcript {...CALLBACKS} state={state} visible />
            </I18nProvider>
          </MemoryRouter>,
        );
      });
    };

    // 1. Mount Session, open a fold, scroll to mid-history, then unmount to populate LRU cache at resetVersion=1.
    await renderView(loadedState);
    await flushFrames(2);
    const scroll1 = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await act(async () => {
      scroll1.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
      scroll1.scrollTop = 760;
      scroll1.dispatchEvent(new Event('scroll'));
    });
    await flushFrames(2);
    const foldBtn = container.querySelector<HTMLButtonElement>('[data-history-fold] button')!;
    const foldKey = foldBtn.closest<HTMLElement>('[data-transcript-virtual-item]')!.dataset['rowKey']!;
    await act(async () => { foldBtn.click(); });
    await flushFrames(2);

    await act(async () => { root.render(<div />); });
    const cacheKey = transcriptSessionCacheKey(undefined, 'session-preload', 'main', 'process');
    const cached = peekTranscriptSessionCache(cacheKey);
    expect(cached).toBeDefined();
    expect(cached!.transcriptResetVersion).toBe(1);
    expect(cached!.measurementsByKey.size).toBeGreaterThan(0);
    expect(cached!.openFolds.has(foldKey)).toBe(true);

    // 2. Remount initially with !loaded placeholder (resetVersion=0), then deliver loaded snapshot (resetVersion=1).
    await renderView(unloadedPlaceholder);
    await renderView(loadedState);
    await flushFrames(3);

    expect(container.querySelector(`[data-block-id="${foldKey}"] [data-history-fold-open]`)).not.toBeNull();
    const afterCache = peekTranscriptSessionCache(cacheKey);
    expect(afterCache?.measurementsByKey.size).toBeGreaterThan(0);
    const scroll2 = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    expect(Math.abs(scroll2.scrollTop - 760)).toBeLessThanOrEqual(40);
  });

  it('keeps following bottom when a retained tab hides and reveals on the same nav visitId', async () => {
    installDomMetrics(900, 480);
    clearNavHistory();
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);

    const baseTurns = buildConversation('navtab', 20);
    const beforeState = makeState('session-nav-tab', baseTurns);
    const afterRevealState = makeState('session-nav-tab', [
      ...baseTurns,
      userBlock('navtab-u-21', 'Streamed after reveal', 't21'),
      assistantBlock(
        'navtab-a-21',
        'Post-reveal catch-up paragraph that grows the transcript significantly.\n\n' + 'More details. '.repeat(30),
        't21',
        false,
      ),
    ]);

    let updateHarness!: (next: { state: SessionViewState; visible: boolean }) => void;

    function NavVisitHarness() {
      const loc = useLocation();
      const action = useNavigationType();
      useLayoutEffect(() => {
        recordNavigation({ location: loc, scope: { homeId: 'main', scopeId: 'local' }, action });
      }, [loc, action]);
      const [props, setProps] = useState({ state: beforeState, visible: true });
      updateHarness = setProps;
      return <Transcript {...CALLBACKS} state={props.state} agentId="agent-child" visible={props.visible} />;
    }

    const router = createMemoryRouter(
      [
        {
          path: '*',
          element: (
            <I18nProvider>
              <NavVisitHarness />
            </I18nProvider>
          ),
        },
      ],
      { initialEntries: ['/s/session-nav-tab'] },
    );

    await act(async () => {
      root.render(<RouterProvider router={router} />);
    });
    await flushFrames(2);
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    expect(scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop).toBeLessThanOrEqual(4);

    // Hide tab on the same visitId (nav snapshot captured), then reveal, then deliver post-reveal catch-up rows.
    await act(async () => { updateHarness({ state: beforeState, visible: false }); });
    await flushFrames(1);
    await act(async () => { updateHarness({ state: beforeState, visible: true }); });
    await flushFrames(2);
    await act(async () => { updateHarness({ state: afterRevealState, visible: true }); });
    await flushFrames(3);

    expect(container.textContent).toContain('Post-reveal catch-up paragraph');
    expect(scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop).toBeLessThanOrEqual(4);
    clearNavHistory();
  });

  it('persists the departing view committed anchor without corrupting it with incoming view rows on Process <-> Message toggle', async () => {
    installDomMetrics(900, 480);
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);

    // Build 20 turns with tool steps so Process view (with tool folds) and Message view
    // have completely distinct virtualNodes arrays and row counts.
    const blocks = buildConversation('viewswap', 20);
    const state = makeState('session-view-swap', blocks);

    const renderView = async (view: 'process' | 'message') => {
      await act(async () => {
        root.render(
          <MemoryRouter>
            <I18nProvider>
              <Transcript {...CALLBACKS} state={state} view={view} visible />
            </I18nProvider>
          </MemoryRouter>,
        );
      });
    };

    // 1. Mount in Process view and scroll up to a mid-history row.
    await renderView('process');
    await flushFrames(2);
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await act(async () => {
      scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
      scroll.scrollTop = 900;
      scroll.dispatchEvent(new Event('scroll'));
    });
    await flushFrames(2);

    // Record the committed Process-view row keys -> turnIds BEFORE toggling to Message view.
    const processRows = [...container.querySelectorAll<HTMLElement>('[data-transcript-virtual-item]')];
    const processTurnByKey = new Map<string, string | undefined>();
    for (const row of processRows) {
      const key = row.dataset['rowKey'];
      if (key) {
        processTurnByKey.set(key, row.querySelector<HTMLElement>('[data-turn-id]')?.dataset['turnId']);
      }
    }
    expect(processTurnByKey.size).toBeGreaterThan(0);

    // 2. Toggle Process -> Message in place on the same mounted Transcript.
    await renderView('message');
    await flushFrames(2);
    const messageRowKeys = new Set(
      [...container.querySelectorAll<HTMLElement>('[data-transcript-virtual-item]')]
        .map((el) => el.dataset['rowKey'])
        .filter((key): key is string => Boolean(key)),
    );

    // Process cache entry MUST hold Process's exact committed row key & turnId
    // (never mismatched with Message view's incoming virtualNodes).
    const processCacheKey = transcriptSessionCacheKey(undefined, 'session-view-swap', 'main', 'process');
    const cachedProcess = peekTranscriptSessionCache(processCacheKey);
    expect(cachedProcess).toBeDefined();
    expect(cachedProcess!.scrollAnchor.atEnd).toBe(false);
    expect(cachedProcess!.scrollAnchor.key).toBeDefined();
    expect([...processTurnByKey.keys()]).toContain(cachedProcess!.scrollAnchor.key);
    expect(messageRowKeys.has(cachedProcess!.scrollAnchor.key!)).toBe(false);
    expect(cachedProcess!.scrollAnchor.turnId).toBe(processTurnByKey.get(cachedProcess!.scrollAnchor.key!));
    expect(Math.abs((cachedProcess!.scrollAnchor.scrollTop ?? 0) - 900)).toBeLessThanOrEqual(4);

    // 3. Toggle Message -> Process and verify the reading anchor restores accurately.
    await renderView('process');
    await flushFrames(3);
    const restoredScroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    expect(Math.abs(restoredScroll.scrollTop - 900)).toBeLessThanOrEqual(40);
  });
});
