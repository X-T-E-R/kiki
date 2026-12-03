// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildAgentForest,
  createViewState,
  foldHistory,
  type Block,
  type HistoryFold,
  type SessionViewState,
  type SubagentBlock,
  type ToolBlock,
  type UserBlock,
} from '@kiki/session-core/session';
import { writeSettings } from '@kiki/session-core/settings';

import { I18nProvider } from '../../i18n';
import { locateInTimeline, resetTimelineLocatorsForTests } from '../../lib/timelineLocate';
import { Transcript } from '../Transcript';
import {
  advanceRoundFoldEpoch,
  flattenExpandedFolds,
  locateIndexFor,
  type RoundFoldEpochState,
} from './useTimelineRows';

const roots: Root[] = [];
const restores: (() => void)[] = [];

function installElementProperty(
  name: string,
  descriptor: PropertyDescriptor,
): void {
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

function virtualItemStart(item: HTMLElement): number {
  const match = /translateY\((-?\d+(?:\.\d+)?)px\)/.exec(item.style.transform);
  return match === null ? 0 : Number.parseFloat(match[1]!);
}

let metricsInstalled = false;

function installVirtualizerDomMetrics(viewportHeight = 480, rowHeight = 36): void {
  if (metricsInstalled) {
    while (restores.length > 0) restores.pop()!();
    vi.restoreAllMocks();
  }
  metricsInstalled = true;
  installElementProperty('offsetHeight', {
    get(this: HTMLElement) {
      if (this.hasAttribute('data-transcript-scroll')) return viewportHeight;
      if (this.hasAttribute('data-transcript-virtual-item')) return rowHeight;
      return 0;
    },
  });
  installElementProperty('offsetWidth', {
    get(this: HTMLElement) {
      return this.hasAttribute('data-transcript-scroll') ? 900 : 0;
    },
  });
  installElementProperty('clientHeight', {
    get(this: HTMLElement) {
      return this.hasAttribute('data-transcript-scroll') ? viewportHeight : 0;
    },
  });
  installElementProperty('scrollHeight', {
    get(this: HTMLElement) {
      if (!this.hasAttribute('data-transcript-scroll')) return 0;
      const content = this.querySelector<HTMLElement>('[data-transcript-virtual-content]');
      let height = Math.max(viewportHeight, Number.parseFloat(content?.style.height ?? '0'));
      for (const item of this.querySelectorAll<HTMLElement>('[data-transcript-virtual-item]')) {
        height = Math.max(height, virtualItemStart(item) + item.offsetHeight + 60);
      }
      return height;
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
    if (this.hasAttribute('data-transcript-scroll')) {
      return new DOMRect(0, 0, 900, viewportHeight);
    }
    const item = this.closest<HTMLElement>('[data-transcript-virtual-item]');
    if (item !== null) {
      const scroll = item.closest<HTMLElement>('[data-transcript-scroll]');
      const top = virtualItemStart(item) - (scroll?.scrollTop ?? 0);
      return new DOMRect(0, top, 900, item.offsetHeight || rowHeight);
    }
    return origRect.call(this);
  });
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly cb: ResizeObserverCallback) {}
    observe(target: Element) {
      const el = target as HTMLElement;
      const width = el.offsetWidth || 900;
      const height = el.offsetHeight || viewportHeight;
      this.cb(
        [{
          target,
          contentRect: new DOMRectReadOnly(0, 0, width, height),
          borderBoxSize: [{ blockSize: height, inlineSize: width }],
          contentBoxSize: [{ blockSize: height, inlineSize: width }],
          devicePixelContentBoxSize: [{ blockSize: height, inlineSize: width }],
        } as unknown as ResizeObserverEntry],
        this as unknown as ResizeObserver,
      );
    }
    unobserve() {}
    disconnect() {}
  });
}

function userBlock(id: string, text: string, turnId: string): UserBlock {
  return { kind: 'user', id, turnId, text, createdAt: '2026-01-01T00:00:00.000Z' };
}

function assistantBlock(id: string, text: string, turnId: string): Block {
  return { kind: 'assistant', id, turnId, text, streaming: false, createdAt: '2026-01-01T00:00:01.000Z' };
}

function toolBlock(
  id: string,
  name: string,
  turnId: string,
  args?: Record<string, unknown>,
  extra: Partial<ToolBlock> = {},
): ToolBlock {
  return {
    kind: 'tool',
    id,
    turnId,
    toolCallId: `call-${id}`,
    name,
    argsText: args === undefined ? '' : JSON.stringify(args),
    args,
    display: undefined,
    description: undefined,
    status: 'done',
    output: 'ok',
    isError: undefined,
    durationMs: undefined,
    progressText: undefined,
    ...extra,
  };
}

function subagentBlock(
  id: string,
  subagentId: string,
  name: string,
  turnId: string,
  status: SubagentBlock['status'] = 'completed',
): SubagentBlock {
  return {
    kind: 'subagent',
    id,
    parentAgentId: 'main',
    parentToolCallId: `call-${id}`,
    parentTurnId: turnId,
    subagentId,
    name,
    description: `${name} task`,
    model: undefined,
    thinkingEffort: undefined,
    status,
    summary: undefined,
    error: undefined,
    endedAt: undefined,
    toolCallCount: 1,
    transcript: [],
  };
}

function makeState(
  blocks: readonly Block[],
  opts: { sessionId?: string; busy?: boolean; abortableTurnId?: number } = {},
): SessionViewState {
  const base = createViewState(opts.sessionId ?? 'sess-slice6');
  return {
    ...base,
    loaded: true,
    transcriptReady: true,
    blocks: [...blocks],
    busy: opts.busy ?? false,
    abortableTurnId: opts.abortableTurnId,
  };
}

const TRANSCRIPT_CALLBACKS = {
  onLoadOlder: async () => false,
  onResolveApproval: async () => undefined,
  onAnswerQuestion: async () => undefined,
  onDismissQuestion: async () => undefined,
};

async function mountTranscript(
  node: React.ReactNode,
  opts: { viewportHeight?: number; rowHeight?: number } = {},
): Promise<{ root: Root; container: HTMLDivElement }> {
  installVirtualizerDomMetrics(opts.viewportHeight ?? 900, opts.rowHeight ?? 36);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<MemoryRouter><I18nProvider>{node}</I18nProvider></MemoryRouter>);
    await Promise.resolve();
  });
  return { root, container };
}

beforeEach(() => {
  localStorage.setItem('kiki.locale', 'en');
  writeSettings({ timelineExpandActiveSteps: false });
  resetTimelineLocatorsForTests();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop()!;
    await act(async () => {
      root.unmount();
    });
  }
  while (restores.length > 0) {
    restores.pop()!();
  }
  metricsInstalled = false;
  document.body.innerHTML = '';
  localStorage.clear();
  writeSettings({ timelineExpandActiveSteps: false });
  resetTimelineLocatorsForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Slice 6 Part A: advanceRoundFoldEpoch FSM', () => {
  const initial = (scopeKey = 's1\0main'): RoundFoldEpochState => ({
    scopeKey,
    armed: false,
    openRoundTurnId: undefined,
    wasBusy: false,
  });

  it('keeps cold-opened idle sessions unarmed, arms on live turn, preserves open round on settle, and advances on next turn', () => {
    const cold = advanceRoundFoldEpoch(initial(), {
      scopeKey: 's1\0main',
      turnBusy: false,
      runningTurnId: undefined,
      latestTurnId: 't3',
      hasPendingNewUserTail: false,
    });
    expect(cold.armed).toBe(false);
    expect(cold.openRoundTurnId).toBeUndefined();

    const liveT4 = advanceRoundFoldEpoch(cold, {
      scopeKey: 's1\0main',
      turnBusy: true,
      runningTurnId: 't4',
      latestTurnId: 't4',
      hasPendingNewUserTail: false,
    });
    expect(liveT4.armed).toBe(true);
    expect(liveT4.openRoundTurnId).toBe('t4');

    const settledT4 = advanceRoundFoldEpoch(liveT4, {
      scopeKey: 's1\0main',
      turnBusy: false,
      runningTurnId: undefined,
      latestTurnId: 't4',
      hasPendingNewUserTail: false,
    });
    expect(settledT4.armed).toBe(true);
    expect(settledT4.openRoundTurnId).toBe('t4');

    // Prepending older history leaves latestTurnId='t4' unchanged: stays open.
    const afterOlderPrepend = advanceRoundFoldEpoch(settledT4, {
      scopeKey: 's1\0main',
      turnBusy: false,
      runningTurnId: undefined,
      latestTurnId: 't4',
      hasPendingNewUserTail: false,
    });
    expect(afterOlderPrepend.openRoundTurnId).toBe('t4');

    // Optimistic new user prompt tail folds t4 immediately before server assigns t5.
    const optimisticTail = advanceRoundFoldEpoch(afterOlderPrepend, {
      scopeKey: 's1\0main',
      turnBusy: true,
      runningTurnId: undefined,
      latestTurnId: 't4',
      hasPendingNewUserTail: true,
    });
    expect(optimisticTail.armed).toBe(true);
    expect(optimisticTail.openRoundTurnId).toBeUndefined();

    // Server assigns t5: epoch advances to t5.
    const liveT5 = advanceRoundFoldEpoch(optimisticTail, {
      scopeKey: 's1\0main',
      turnBusy: true,
      runningTurnId: 't5',
      latestTurnId: 't5',
      hasPendingNewUserTail: false,
    });
    expect(liveT5.openRoundTurnId).toBe('t5');
  });

  it('disarms when latestTurnId moves backward (undo) and resets cleanly across scope switches', () => {
    const settledT5: RoundFoldEpochState = {
      scopeKey: 's1\0main',
      armed: true,
      openRoundTurnId: 't5',
      wasBusy: false,
    };
    const afterUndo = advanceRoundFoldEpoch(settledT5, {
      scopeKey: 's1\0main',
      turnBusy: false,
      runningTurnId: undefined,
      latestTurnId: 't4',
      hasPendingNewUserTail: false,
    });
    expect(afterUndo.armed).toBe(false);
    expect(afterUndo.openRoundTurnId).toBeUndefined();

    const switchedIdle = advanceRoundFoldEpoch(settledT5, {
      scopeKey: 's2\0main',
      turnBusy: false,
      runningTurnId: undefined,
      latestTurnId: 't9',
      hasPendingNewUserTail: false,
    });
    expect(switchedIdle.armed).toBe(false);
    expect(switchedIdle.openRoundTurnId).toBeUndefined();

    const switchedLive = advanceRoundFoldEpoch(switchedIdle, {
      scopeKey: 's3\0main',
      turnBusy: true,
      runningTurnId: 't2',
      latestTurnId: 't2',
      hasPendingNewUserTail: false,
    });
    expect(switchedLive.armed).toBe(true);
    expect(switchedLive.openRoundTurnId).toBe('t2');

    // Scope switch directly into an optimistic pending user tail is 1-step idempotent.
    const switchedPendingTail = advanceRoundFoldEpoch(switchedLive, {
      scopeKey: 's4\0main',
      turnBusy: true,
      runningTurnId: undefined,
      latestTurnId: 't1',
      hasPendingNewUserTail: true,
    });
    expect(switchedPendingTail.armed).toBe(true);
    expect(switchedPendingTail.openRoundTurnId).toBeUndefined();
    expect(advanceRoundFoldEpoch(switchedPendingTail, {
      scopeKey: 's4\0main',
      turnBusy: true,
      runningTurnId: undefined,
      latestTurnId: 't1',
      hasPendingNewUserTail: true,
    })).toBe(switchedPendingTail);
  });
});

describe('Slice 6 Part C: flattenExpandedFolds & locateIndexFor', () => {
  it('flattens a 120-step expanded fold into top-level virtual items with exact locate indices', () => {
    const blocks: Block[] = [
      userBlock('u1', 'Run massive audit', 't1'),
      ...Array.from({ length: 120 }, (_, i) => toolBlock(`s-${i + 1}`, 'Edit', 't1', { path: `src/f-${i + 1}.ts` })),
      assistantBlock('a1', 'Finished all 120 edits.', 't1'),
    ];
    const folded = foldHistory(blocks, undefined);
    const fold = folded.find((n): n is HistoryFold => n.kind === 'history-fold')!;
    expect(fold).toBeDefined();
    expect(fold.members).toHaveLength(120);

    // Closed: fold stays 1 row, members map to the fold header with foldId set.
    const closedRows = flattenExpandedFolds(folded, new Set());
    expect(closedRows).toHaveLength(3);
    const closedLocate = locateIndexFor(closedRows);
    expect(closedLocate.blocks.get('s-95')).toEqual({ index: 1, foldId: fold.id });

    // Expanded: fold header + 120 flattened member rows with stable member.id keys.
    const openRows = flattenExpandedFolds(folded, new Set([fold.id]));
    expect(openRows).toHaveLength(3 + 120);
    const openLocate = locateIndexFor(openRows);
    expect(openLocate.blocks.get('s-95')).toEqual({ index: 1 + 95, foldId: undefined });
    const member95 = openRows[1 + 95];
    expect(member95?.kind).toBe('history-fold-member');
    expect(member95?.id).toBe('s-95');
  });
});

describe('Slice 6 mounted Transcript behavior (Parts A, B, C, D)', () => {
  it('folds completed steps immediately by default (timelineExpandActiveSteps = false), while toggling it ON keeps the active & just-settled round open and toggling OFF folds live without remounting', async () => {
    const turn1Blocks: Block[] = [
      userBlock('u1', 'Turn 1 request', 't1'),
      toolBlock('e1', 'Edit', 't1', { path: 'a.ts' }),
      toolBlock('e2', 'Edit', 't1', { path: 'b.ts' }),
      toolBlock('mem-read', 'MemoryRead', 't1', { id: 'm1' }),
      toolBlock('cron-list', 'Cron', 't1', { action: 'list' }),
      toolBlock('goal-get', 'Goal', 't1', { action: 'get' }),
      toolBlock('mem-write', 'MemoryWrite', 't1', { title: 'Saved pref' }),
      toolBlock('cron-create', 'Cron', 't1', { action: 'create' }),
      toolBlock('goal-create', 'Goal', 't1', { action: 'create' }),
      subagentBlock('sub-1', 'agent-1', 'explore', 't1', 'completed'),
      subagentBlock('sub-2', 'agent-2', 'reviewer', 't1', 'completed'),
      {
        kind: 'approval',
        id: 'app-1',
        request: {
          approval_id: 'req-1',
          session_id: 'sess-slice6',
          turn_id: 1,
          tool_call_id: 'call-app-1',
          tool_name: 'Bash',
          action: 'Run migration',
          tool_input_display: { command: 'pnpm migrate' },
          created_at: '2026-01-01T00:00:00.000Z',
          expires_at: '2026-01-01T00:05:00.000Z',
        },
        resolution: { decision: 'approved', resolvedAt: '2026-01-01T00:00:05.000Z' },
      },
      assistantBlock('a1', 'Turn 1 complete.', 't1'),
    ];
    const forest = buildAgentForest([], [
      { agentId: 'main', name: 'Main' },
      { agentId: 'agent-1', parentAgentId: 'main', status: 'completed' },
      { agentId: 'agent-2', parentAgentId: 'main', status: 'completed' },
    ]);

    // 1. Default OFF (timelineExpandActiveSteps = false):
    //    Cold-open idle session folds mechanical steps while milestones stay inline.
    const coldView = await mountTranscript(
      <Transcript {...TRANSCRIPT_CALLBACKS} state={makeState(turn1Blocks, { sessionId: 'cold-sess', busy: false })} forest={forest} />,
      { viewportHeight: 3000 },
    );
    expect(coldView.container.querySelectorAll('[data-history-fold]').length).toBeGreaterThan(0);
    expect(coldView.container.querySelector('[data-block-id="mem-write"]')).not.toBeNull();
    expect(coldView.container.querySelector('[data-block-id="cron-create"]')).not.toBeNull();
    expect(coldView.container.querySelector('[data-block-id="goal-create"]')).not.toBeNull();
    expect(coldView.container.querySelector('[data-subagent-group="2"]')).not.toBeNull();
    expect(coldView.container.querySelector('[data-subagent-group="2"]')?.hasAttribute('data-subagent-group-settled')).toBe(true);
    expect(coldView.container.querySelector('[data-block-id="app-1"]')).not.toBeNull();
    expect(coldView.container.querySelector('[data-block-id="e1"]')).toBeNull();
    expect(coldView.container.querySelector('[data-block-id="mem-read"]')).toBeNull();
    expect(coldView.container.querySelector('[data-block-id="cron-list"]')).toBeNull();
    expect(coldView.container.querySelector('[data-block-id="goal-get"]')).toBeNull();

    //    Live turn while OFF: completed earlier steps fold cleanly (keepOpenTurnId inactive), newest step stays out.
    const defaultLiveView = await mountTranscript(
      <Transcript
        {...TRANSCRIPT_CALLBACKS}
        state={makeState(turn1Blocks.slice(0, 4), { sessionId: 'default-live-sess', busy: true, abortableTurnId: 1 })}
        forest={forest}
      />,
      { viewportHeight: 3000 },
    );
    expect(defaultLiveView.container.querySelectorAll('[data-history-fold]').length).toBeGreaterThan(0);
    expect(defaultLiveView.container.querySelector('[data-block-id="e1"]')).toBeNull();
    expect(defaultLiveView.container.querySelector('[data-block-id="mem-read"]')).not.toBeNull();

    //    Settling while OFF: all mechanical steps fold immediately.
    await act(async () => {
      defaultLiveView.root.render(
        <MemoryRouter>
          <I18nProvider>
            <Transcript
              {...TRANSCRIPT_CALLBACKS}
              state={makeState(turn1Blocks, { sessionId: 'default-live-sess', busy: false })}
              forest={forest}
            />
          </I18nProvider>
        </MemoryRouter>,
      );
      await Promise.resolve();
    });
    expect(defaultLiveView.container.querySelectorAll('[data-history-fold]').length).toBeGreaterThan(0);
    expect(defaultLiveView.container.querySelector('[data-block-id="e1"]')).toBeNull();
    expect(defaultLiveView.container.querySelector('[data-block-id="mem-read"]')).toBeNull();

    // 2. Toggle ON (timelineExpandActiveSteps = true):
    //    Live -> settled -> next-turn epoch transition, plus live toggle OFF without remounting.
    await act(async () => {
      writeSettings({ timelineExpandActiveSteps: true });
      await Promise.resolve();
    });
    const liveView = await mountTranscript(
      <Transcript
        {...TRANSCRIPT_CALLBACKS}
        state={makeState(turn1Blocks.slice(0, 4), { sessionId: 'live-sess', busy: true, abortableTurnId: 1 })}
        forest={forest}
      />,
      { viewportHeight: 3000 },
    );
    expect(liveView.container.querySelector('[data-history-fold]')).toBeNull();
    expect(liveView.container.querySelector('[data-block-id="e1"]')).not.toBeNull();

    // Settle turn 1 while ON: stays completely open (zero collapse).
    await act(async () => {
      liveView.root.render(
        <MemoryRouter>
          <I18nProvider>
            <Transcript
              {...TRANSCRIPT_CALLBACKS}
              state={makeState(turn1Blocks, { sessionId: 'live-sess', busy: false })}
              forest={forest}
            />
          </I18nProvider>
        </MemoryRouter>,
      );
      await Promise.resolve();
    });
    expect(liveView.container.querySelector('[data-history-fold]')).toBeNull();
    expect(liveView.container.querySelector('[data-block-id="e1"]')).not.toBeNull();

    // Start turn 2 while ON: turn 1 mechanical steps fold, milestones remain inline, turn 2 stays open.
    const turn2Blocks: Block[] = [
      ...turn1Blocks,
      userBlock('u2', 'Turn 2 follow-up', 't2'),
      toolBlock('e3', 'Edit', 't2', { path: 'c.ts' }),
      toolBlock('e4', 'Edit', 't2', { path: 'd.ts' }),
      toolBlock('e5', 'Edit', 't2', { path: 'e.ts' }),
    ];
    await act(async () => {
      liveView.root.render(
        <MemoryRouter>
          <I18nProvider>
            <Transcript
              {...TRANSCRIPT_CALLBACKS}
              state={makeState(turn2Blocks, { sessionId: 'live-sess', busy: true, abortableTurnId: 2 })}
              forest={forest}
            />
          </I18nProvider>
        </MemoryRouter>,
      );
      await Promise.resolve();
    });
    const liveScroller = liveView.container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await act(async () => {
      liveScroller.scrollTo({ top: 0 });
      await Promise.resolve();
    });
    expect(liveView.container.querySelectorAll('[data-history-fold]').length).toBeGreaterThan(0);
    expect(liveView.container.querySelector('[data-block-id="e1"]')).toBeNull();
    expect(liveView.container.querySelector('[data-block-id="e3"]')).not.toBeNull();
    expect(liveView.container.querySelector('[data-block-id="e4"]')).not.toBeNull();
    expect(liveView.container.querySelector('[data-block-id="mem-write"]')).not.toBeNull();
    expect(liveView.container.querySelector('[data-subagent-group="2"]')).not.toBeNull();
    expect(liveView.container.querySelector('[data-block-id="app-1"]')).not.toBeNull();

    // Toggling the setting OFF live immediately folds turn 2's completed steps without remounting.
    await act(async () => {
      writeSettings({ timelineExpandActiveSteps: false });
      await Promise.resolve();
    });
    expect(liveView.container.querySelector('[data-block-id="e3"]')).toBeNull();
    expect(liveView.container.querySelector('[data-block-id="e4"]')).toBeNull();
    expect(liveView.container.querySelector('[data-block-id="e5"]')).not.toBeNull();

    // Toggling back ON during a live turn re-arms cleanly on turn 2.
    await act(async () => {
      writeSettings({ timelineExpandActiveSteps: true });
      await Promise.resolve();
    });
    expect(liveView.container.querySelector('[data-block-id="e3"]')).not.toBeNull();
    expect(liveView.container.querySelector('[data-block-id="e4"]')).not.toBeNull();
  });

  it('virtualizes a 120-step expanded fold directly in the outer virtualizer with zero inner scrollbox and locates member #95', async () => {
    const blocks: Block[] = [
      userBlock('u1', 'Run 120 edits', 't1'),
      ...Array.from({ length: 120 }, (_, i) => toolBlock(`s-${i + 1}`, 'Edit', 't1', { path: `src/file-${i + 1}.ts` })),
      assistantBlock('a1', 'All 120 edits complete.', 't1'),
    ];
    const view = await mountTranscript(
      <Transcript {...TRANSCRIPT_CALLBACKS} state={makeState(blocks, { sessionId: 'flat-120', busy: false })} />,
      { viewportHeight: 360, rowHeight: 34 },
    );

    const toggle = view.container.querySelector<HTMLButtonElement>('[data-history-fold] [data-activity-toggle]')!;
    expect(toggle).not.toBeNull();
    await act(async () => {
      toggle.click();
      await Promise.resolve();
    });

    expect(view.container.querySelector('[data-history-fold-open]')).not.toBeNull();
    // Bounded virtualized DOM: far fewer than 120 rows mounted simultaneously.
    const mountedMembers = view.container.querySelectorAll('[data-fold-member]').length;
    expect(mountedMembers).toBeGreaterThan(0);
    expect(mountedMembers).toBeLessThan(60);
    // Kill-list: no "Show more" wall and no legacy nested [data-history-fold-members] container.
    expect(view.container.querySelector('[data-history-fold-members]')).toBeNull();
    expect(view.container.textContent).not.toContain('Show more');

    // Locate deep offscreen member #95 directly via outer virtualizer.
    let result: unknown;
    await act(async () => {
      result = await locateInTimeline({ kind: 'block', blockId: 's-95' }, { sessionId: 'flat-120', agentId: 'main', notify: false });
    });
    expect(result).toEqual({ status: 'found' });
    expect(view.container.querySelector('[data-fold-member][data-block-id="s-95"]')).not.toBeNull();
  });

  it('folds pre-steer work as borderless "Worked before steer" / "插话前已处理" even during an active open turn', async () => {
    writeSettings({ timelineExpandActiveSteps: true });
    const blocks: Block[] = [
      userBlock('u1', 'Investigate bug', 't1'),
      toolBlock('pre-1', 'Edit', 't1', { path: 'a.ts' }),
      toolBlock('pre-2', 'Edit', 't1', { path: 'b.ts' }),
      userBlock('u-steer', 'Actually focus on auth.ts instead', 't1'),
      toolBlock('post-1', 'Edit', 't1', { path: 'auth.ts' }),
    ];

    const enView = await mountTranscript(
      <Transcript {...TRANSCRIPT_CALLBACKS} state={makeState(blocks, { sessionId: 'steer-en', busy: true, abortableTurnId: 1 })} />,
      { viewportHeight: 900 },
    );
    const steerFold = enView.container.querySelector<HTMLElement>('[data-history-fold-reason="steer"]');
    expect(steerFold).not.toBeNull();
    expect(steerFold?.textContent).toContain('Worked before steer');
    expect(steerFold?.textContent).toContain('2 steps');
    // Post-steer step stays open inline while active.
    expect(enView.container.querySelector('[data-block-id="post-1"]')).not.toBeNull();
    // Pre-steer steps are folded until expanded.
    expect(enView.container.querySelector('[data-block-id="pre-1"]')).toBeNull();

    localStorage.setItem('kiki.locale', 'zh');
    const zhView = await mountTranscript(
      <Transcript {...TRANSCRIPT_CALLBACKS} state={makeState(blocks, { sessionId: 'steer-zh', busy: true, abortableTurnId: 1 })} />,
      { viewportHeight: 900 },
    );
    const zhSteerFold = zhView.container.querySelector<HTMLElement>('[data-history-fold-reason="steer"]');
    expect(zhSteerFold).not.toBeNull();
    expect(zhSteerFold?.textContent).toContain('插话前已处理');
  });

  it('renders a settled SubagentGroupRow as a calm toggleable milestone with quiet failure count and no running spinner', async () => {
    const blocks: Block[] = [
      userBlock('u1', 'Run parallel review', 't1'),
      subagentBlock('sub-a', 'ag-a', 'explore', 't1', 'completed'),
      { ...subagentBlock('sub-b', 'ag-b', 'reviewer', 't1', 'failed'), error: 'timed out' },
      assistantBlock('a1', 'Summary ready.', 't1'),
    ];
    const forest = buildAgentForest([], [
      { agentId: 'main', name: 'Main' },
      { agentId: 'ag-a', parentAgentId: 'main', status: 'completed' },
      { agentId: 'ag-b', parentAgentId: 'main', status: 'failed', error: 'timed out' },
    ]);

    const view = await mountTranscript(
      <Transcript {...TRANSCRIPT_CALLBACKS} state={makeState(blocks, { sessionId: 'sub-settled', busy: false })} forest={forest} />,
      { viewportHeight: 1600 },
    );
    const group = view.container.querySelector<HTMLElement>('[data-subagent-group="2"]');
    expect(group).not.toBeNull();
    expect(group?.hasAttribute('data-subagent-group-settled')).toBe(true);
    expect(group?.querySelector('[data-subagent-group-status] [role="img"]')).toBeNull();
    expect(group?.textContent).toContain('2/2 done');
    expect(group?.querySelector('[data-subagent-group-failed]')?.textContent).toContain('1 failed');
    expect(group?.querySelectorAll('[data-subagent-group-member]')).toHaveLength(2);

    const toggle = group!.querySelector<HTMLButtonElement>('[data-activity-toggle]')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    await act(async () => {
      toggle.click();
      await Promise.resolve();
    });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(group?.querySelectorAll('[data-subagent-group-member]')).toHaveLength(0);

    await act(async () => {
      toggle.click();
      await Promise.resolve();
    });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(group?.querySelectorAll('[data-subagent-group-member]')).toHaveLength(2);
  });
});
