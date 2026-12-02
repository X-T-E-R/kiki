// @vitest-environment jsdom

/**
 * The message view (Bot mode): only delivered speech is shown, the draft
 * grows from the SendMessage argument stream, a cancelled call leaves one
 * line, activity summaries count what the process view shows, "查看过程"
 * flips the session to the process view, and a handoff reads the same on
 * both sides.
 */

import { act, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createViewState, projectAgentTranscriptView, projectSendMessage, type AssistantBlock, type Block, type SessionViewState, type ToolBlock, type UserBlock } from '@kiki/session-core/session';
import { writeSettings } from '@kiki/session-core/settings';

type TranscriptTurn = Parameters<typeof projectAgentTranscriptView>[2]['items'][number];

import { I18nProvider } from '../i18n';
import { createConnectedTranscriptFixture } from '../test/connectedTranscriptFixture';
import { TranscriptDetailProvider } from './transcriptDetail';
import { MessageViewContext, type MessageViewContextValue } from './message/messageViewContext';
import { readTimelineView, type TimelineView } from './message/messageViewMode';
import { Transcript, type TranscriptRowActions } from './Transcript';
import { outputLayerStore } from './output-layer';
import { OutputLayerClient } from '../lib/outputLayerClient';
import { setActiveOutputLayerClient } from './output-layer/useOutputLayerClient';

vi.mock('./markdown/streamdown-plugins', async (importOriginal) => {
  const original = await importOriginal<typeof import('./markdown/streamdown-plugins')>();
  return { ...original, useStreamdownPlugins: () => ({}) };
});

// The gallery order seam wraps each row's original block in a context provider
// and renders no DOM of its own, so its props are what the seam is observed by.
const galleryOrderProbe = vi.hoisted(() => ({ calls: [] as { agentId: string; order: number; blockId: string }[] }));

vi.mock('./mediaPreviewContext', async (importOriginal) => {
  const original = await importOriginal<typeof import('./mediaPreviewContext')>();
  return {
    ...original,
    MediaGalleryOrder: ({ agentId, order, blockId, children }: { agentId: string; order: number; blockId: string; children: ReactNode }) => {
      galleryOrderProbe.calls.push({ agentId, order, blockId });
      return children;
    },
  };
});

const roots: Root[] = [];
const originals = new Map<PropertyKey, PropertyDescriptor | undefined>();

function install(key: PropertyKey, descriptor: PropertyDescriptor): void {
  originals.set(key, Object.getOwnPropertyDescriptor(HTMLElement.prototype, key));
  Object.defineProperty(HTMLElement.prototype, key, { configurable: true, ...descriptor });
}

class StillResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

beforeAll(() => {
  localStorage.setItem('kiki.locale', 'zh');
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // A tall viewport so the virtualizer renders every row of these short timelines.
  install('offsetHeight', { get(this: HTMLElement) { return Object.hasOwn(this.dataset, "transcriptScroll") ? 4000 : 40; } });
  install('offsetWidth', { get(this: HTMLElement) { return Object.hasOwn(this.dataset, "transcriptScroll") ? 760 : 0; } });
  install('clientHeight', { get(this: HTMLElement) { return Object.hasOwn(this.dataset, "transcriptScroll") ? 4000 : 0; } });
  install('scrollHeight', { get(this: HTMLElement) { return Object.hasOwn(this.dataset, "transcriptScroll") ? 4000 : 0; } });
  install('scrollTo', { value() {} });
  vi.stubGlobal('ResizeObserver', StillResizeObserver);
  vi.stubGlobal('__KIKI_PROXY_TARGET__', 'http://127.0.0.1:58627');
});

const editFixture = createConnectedTranscriptFixture();
beforeAll(editFixture.start, 30_000);

afterAll(async () => {
  for (const root of roots) await act(async () => { flushSync(() => { root.unmount(); }); });
  await editFixture.close();
  for (const [key, descriptor] of originals) {
    if (descriptor === undefined) delete (HTMLElement.prototype as unknown as Record<PropertyKey, unknown>)[key];
    else Object.defineProperty(HTMLElement.prototype, key, descriptor);
  }
  vi.unstubAllGlobals();
  localStorage.clear();
});

const LIN = { id: 'xiao-you', name: '小柚' };
const BOT_CONTEXT: MessageViewContextValue = { persona: LIN, sessionId: 'session_bot', internalProse: true };

function state(blocks: Block[], overrides: Partial<SessionViewState> = {}): SessionViewState {
  // Transcript gates on `loaded && transcriptReady`; the shell flips `loaded`
  // alone, so an established transcript must also mark `transcriptReady`.
  return { ...createViewState('session_bot'), loaded: true, transcriptReady: true, blocks, ...overrides };
}

async function render(node: ReactNode, connected = false): Promise<{ container: HTMLDivElement; rerender: (next: ReactNode) => Promise<void> }> {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const paint = async (next: ReactNode) => {
    await act(async () => {
      flushSync(() => {
        root.render(<QueryClientProvider client={queryClient}><MemoryRouter><I18nProvider>{next}</I18nProvider></MemoryRouter></QueryClientProvider>);
      });
    });
  };
  const rerender = (next: ReactNode) => connected ? editFixture.render(next, paint) : paint(next);
  await rerender(node);
  return { container, rerender };
}

function timeline(blocks: Block[], view: TimelineView, overrides: Partial<SessionViewState> = {}, context = BOT_CONTEXT, rowActions?: TranscriptRowActions): ReactNode {
  return (
    <MessageViewContext.Provider value={context}>
      <Transcript
        state={state(blocks, overrides)}
        view={view}
        rowActions={rowActions}
        onLoadOlder={() => Promise.resolve(false)}
        onResolveApproval={() => Promise.resolve()}
        onAnswerQuestion={() => Promise.resolve()}
        onDismissQuestion={() => Promise.resolve()}
      />
    </MessageViewContext.Provider>
  );
}

function user(id: string, text: string, turnId: string, extra: Partial<UserBlock> = {}): UserBlock {
  return { kind: 'user', id, text, turnId, createdAt: '2026-10-01T09:00:00.000Z', ...extra };
}

function assistant(id: string, text: string, turnId: string, extra: Partial<AssistantBlock> = {}): AssistantBlock {
  return { kind: 'assistant', id, text, streaming: false, turnId, createdAt: '2026-10-01T09:00:01.000Z', ...extra };
}

function tool(id: string, name: string, turnId: string, extra: Partial<ToolBlock> = {}): ToolBlock {
  return {
    kind: 'tool', id, toolCallId: `call_${id}`, name, argsText: '{}', args: {}, display: undefined,
    description: undefined, status: 'done', output: 'ok', isError: false, durationMs: 1200,
    durationSource: 'frame', progressText: undefined, turnId, startedAt: 1_790_000_000_000,
    ...extra,
  } as ToolBlock;
}

function sendMessage(id: string, turnId: string, text: string, extra: Partial<ToolBlock> = {}, output: Record<string, unknown> = {}): ToolBlock {
  const args = { text };
  return tool(id, 'SendMessage', turnId, {
    argsText: JSON.stringify(args),
    args,
    output: JSON.stringify({
      message_id: `msg_${id}`,
      delivered_to: ['user'],
      sender: { persona_id: LIN.id, name: LIN.name, session_id: 'session_bot' },
      ...output,
    }),
    ...extra,
  });
}

describe('message view (Bot mode)', () => {
  it('speaks the reply a finished turn ended on when it sent nothing (acceptance 1)', async () => {
    const blocks: Block[] = [
      user('u1', '这周能发 0.31 吗？', 't1'),
      assistant('a1', '我先想一想，内部笔记', 't1'),
      tool('r1', 'Read', 't1'),
    ];
    const { container } = await render(timeline(blocks, 'message'));
    expect(container.textContent).toContain('这周能发 0.31 吗？');
    const row = container.querySelector('[data-message-origin="ordinary_final"]');
    expect(row?.querySelector('[data-message-text]')?.textContent).toContain('我先想一想，内部笔记');
    // The reply is the speech now: the work summary above it counts the read
    // and does not repeat the reply line as internal prose.
    expect(container.querySelector('[data-activity-summary]')?.textContent).not.toContain('内部笔记');
    expect(container.querySelector('[data-message-outcome="no-reply"]')).toBeNull();
  });

  it('passes the committed reply to Regenerate and Fork in Message View', async () => {
    const reply = assistant('assistant-reply', 'Done.', 't1', { messageId: 'committed-step' });
    const onRegenerate = vi.fn();
    const onFork = vi.fn();
    const { container } = await render(timeline([user('u1', 'Question', 't1'), reply], 'message', {}, BOT_CONTEXT, {
      disabled: false, onEditMessage: vi.fn(), onRegenerate, onFork,
    }));
    const row = container.querySelector('[data-message-view-row="message"]')!;
    await act(async () => {
      row.querySelector<HTMLButtonElement>('[data-row-action="regenerate"]')!.click();
      row.querySelector<HTMLButtonElement>('[data-row-action="fork"]')!.click();
    });
    expect(onRegenerate).toHaveBeenCalledWith(reply);
    expect(onFork).toHaveBeenCalledWith(reply, undefined);
  });

  it('keeps both turns when two turns end on the same short line', async () => {
    // Two turns may legitimately repeat a line; each keeps its own bubble.
    const blocks: Block[] = [
      user('u1', '第一问', 't1'), assistant('a1', '好的。', 't1'),
      user('u2', '第二问', 't2'), assistant('a2', '好的。', 't2'),
    ];
    const { container } = await render(timeline(blocks, 'message'));
    const rows = [...container.querySelectorAll<HTMLElement>('[data-message-view-row="message"]')]
      .filter((row) => row.querySelector('[data-message-origin="ordinary_final"]') !== null)
      .map((row) => row.dataset['blockId']);
    expect(rows).toEqual(['ordinary-final-a1', 'ordinary-final-a2']);
    expect(container.textContent?.match(/好的。/gu)).toHaveLength(2);
  });

  it('leaves a failed turn’s partial text in the process and keeps its failure line', async () => {
    // A turn that failed after writing text did not reply: the bubble says why,
    // the text stays process-only, and no promoted message appears.
    const blocks: Block[] = [
      user('u1', '看看构建', 't1', { promptOutcome: { status: 'failed', delivered: true, error: 'provider filtered the response' } }),
      assistant('a1', '构建看起来是绿的，但', 't1'),
    ];
    const message = await render(timeline(blocks, 'message'));
    expect(message.container.querySelector('[data-message-origin="ordinary_final"]')).toBeNull();
    expect(message.container.querySelector('[data-prompt-outcome="failed"]')).not.toBeNull();
    expect(message.container.querySelector('[data-message-outcome="no-reply"]')).toBeNull();
    // The bubble already carries the failure, so the view adds no second line.
    expect(message.container.querySelector('[data-message-outcome="danger"]')).toBeNull();
    const process = await render(timeline(blocks, 'process'));
    expect(process.container.textContent).toContain('构建看起来是绿的，但');
    expect(process.container.querySelector('[data-assistant-internal]')).not.toBeNull();
  });

  it('ends a turn that left nothing to read with one quiet status instead of silence', async () => {
    // The turn completed legally with no content and no text: the page must
    // not stop at the work summary and say nothing.
    const blocks: Block[] = [user('u1', '看看后台进度', 't1'), tool('r1', 'Read', 't1')];
    const { container } = await render(timeline(blocks, 'message', {
      turnTail: {
        turnId: 't1', state: 'completed', endedAt: '2026-10-01T09:00:05.000Z',
        durationMs: 4_000, ttftMs: undefined, usage: undefined, tokensPerSecond: undefined,
      },
    }));
    expect(container.querySelectorAll('[data-turn-tail-gap]')).toHaveLength(1);
    expect(container.querySelector<HTMLElement>('[data-turn-tail] [data-turn-tail-gap]')!.dataset['turnTailGap']).toBe('unknown');
    // The message view's own no-reply line belongs to a turn that wrote text
    // and stopped; an empty completion is not doubled up here.
    expect(container.querySelector('[data-message-outcome="no-reply"]')).toBeNull();
  });

  it('keeps a turn that answered free of the empty-turn status', async () => {
    const blocks: Block[] = [
      user('u1', '看看后台进度', 't1'), tool('r1', 'Read', 't1'), assistant('a1', '还在跑。', 't1'),
    ];
    const { container } = await render(timeline(blocks, 'message', {
      turnTail: {
        turnId: 't1', state: 'completed', endedAt: '2026-10-01T09:00:05.000Z',
        durationMs: 4_000, ttftMs: undefined, usage: undefined, tokensPerSecond: undefined,
      },
    }));
    expect(container.querySelector('[data-turn-tail-gap]')).toBeNull();
    expect(container.textContent).toContain('还在跑。');
  });

  it('leaves a turn the transcript reports as failed unsaid, and says once that it failed', async () => {
    // The fact comes from the loaded turn state, so it holds for an older turn
    // whose prompt record is not on the page: no speech, one readable failure
    // line that opens the process holding the text — without repeating synonym
    // body text or rendering an empty Copy button when no diagnostic reason exists.
    const blocks: Block[] = [user('u1', '再试一次', 't1'), assistant('a1', '这次也差一点', 't1')];
    const { container } = await render(timeline(blocks, 'message', { failedTurnIds: ['t1'] }));
    expect(container.querySelector('[data-message-origin="ordinary_final"]')).toBeNull();
    expect(container.querySelector('[data-message-outcome="no-reply"]')).toBeNull();
    const outcome = [...container.querySelectorAll('[data-message-outcome="danger"]')];
    expect(outcome).toHaveLength(1);
    expect(outcome[0]?.querySelector('[data-timeline-error-callout]')).not.toBeNull();
    expect(outcome[0]?.querySelector('[data-error-superseded="true"]')).toBeNull();
    expect(outcome[0]?.querySelector('[data-error-message]')).toBeNull();
    expect(outcome[0]?.querySelector('[data-copy-state]')).toBeNull();
    expect(outcome[0]?.querySelector('[data-message-outcome-action]')?.textContent).toBe('查看过程');
    expect(outcome[0]?.querySelector('[data-error-title]')?.textContent).toBe('本轮失败');
  });

  it('keeps an older failed turn readable as a calm superseded row after a later turn answers, from the production projection', async () => {
    // Two loaded turns and no prompt records at all: the shape of a cold window
    // of an old session. The turn states are the only failure evidence, so this
    // walks the real projection the way the GUI receives it.
    const turn = (ordinal: number, state: 'failed' | 'completed', text: string): TranscriptTurn => ({
      kind: 'turn',
      turnId: `t${ordinal}`,
      ordinal,
      state,
      error: state === 'failed' ? 'provider filtered the response' : undefined,
      origin: { kind: 'user', payload: { promptId: `p${ordinal}`, userMessageId: `p${ordinal}` } },
      prompt: `第 ${ordinal} 问`,
      startedAt: '2026-10-01T09:00:00.000Z',
      endedAt: '2026-10-01T09:00:01.000Z',
      steps: [{
        kind: 'step', stepId: `t${ordinal}.1`, turnId: `t${ordinal}`, ordinal: 1, state,
        startedAt: '2026-10-01T09:00:00.000Z', endedAt: '2026-10-01T09:00:01.000Z',
        frames: [{ kind: 'text', frameId: `f${ordinal}`, role: 'assistant', text }],
      }],
    });
    const projected = projectAgentTranscriptView(createViewState('session_bot'), 'main', {
      items: [turn(7, 'failed', '这次也只写了一半'), turn(8, 'completed', '发布清单在这里。')],
      tasks: [], interactions: [], attachments: [], todos: [], prompts: [], meta: {}, hasMoreOlder: false,
    });
    expect(projected.failedTurnIds).toEqual(['t7']);
    const blocks = [...projected.blocks];

    const message = await render(timeline(blocks, 'message', {
      failedTurnIds: projected.failedTurnIds,
      turnTerminals: projected.turnTerminals,
    }));
    const spoken = [...message.container.querySelectorAll('[data-message-origin="ordinary_final"]')];
    expect(spoken.map((row) => row.textContent)).toEqual([expect.stringContaining('发布清单在这里。')]);
    expect(message.container.querySelector('[data-message-outcome="no-reply"]')).toBeNull();
    expect(message.container.querySelector('[data-prompt-outcome]')).toBeNull();
    // Demoted to a calm borderless superseded row with real diagnostic preview, Copy, and View process still reachable.
    const outcomes = [...message.container.querySelectorAll('[data-message-outcome="danger"]')];
    expect(outcomes).toHaveLength(1);
    const callout = outcomes[0]?.querySelector<HTMLElement>('[data-timeline-error-callout]');
    expect(callout).not.toBeNull();
    expect(callout?.dataset['errorSuperseded']).toBe('true');
    expect(callout?.className).not.toContain('border');
    expect(outcomes[0]?.querySelector('[data-copy-state]')).not.toBeNull();
    expect(outcomes[0]?.querySelector('[data-message-outcome-action]')?.textContent).toBe('查看过程');
    expect(outcomes[0]?.textContent).toContain('provider filtered the response');

    // The cut-off text is readable where it belongs, still marked as not the reply.
    const process = await render(timeline(blocks, 'process', {
      failedTurnIds: projected.failedTurnIds,
      turnTerminals: projected.turnTerminals,
    }));
    expect(process.container.textContent).toContain('这次也只写了一半');
    expect(process.container.textContent).toContain('发布清单在这里。');
    expect(process.container.querySelector('[data-assistant-internal]')?.textContent).toContain('内部');
    expect(process.container.querySelector('[data-assistant-prose]')?.textContent).toContain('这次也只写了一半');
  });

  it('demotes consecutive failed turns in Message View to calm borderless rows while keeping only the unresolved tail prominent', async () => {
    const failedTurn = (ordinal: number, error?: string): TranscriptTurn => ({
      kind: 'turn',
      turnId: `t${ordinal}`,
      ordinal,
      state: 'failed',
      error,
      origin: { kind: 'user', payload: { promptId: `p${ordinal}`, userMessageId: `p${ordinal}` } },
      prompt: `尝试 ${ordinal}`,
      startedAt: `2026-10-01T09:0${ordinal}:00.000Z`,
      endedAt: `2026-10-01T09:0${ordinal}:05.000Z`,
      steps: [{
        kind: 'step', stepId: `t${ordinal}.1`, turnId: `t${ordinal}`, ordinal: 1, state: 'failed',
        startedAt: `2026-10-01T09:0${ordinal}:00.000Z`, endedAt: `2026-10-01T09:0${ordinal}:05.000Z`,
        frames: [{ kind: 'thinking', frameId: `th-${ordinal}`, text: `思考 ${ordinal}` }],
      }],
    });
    const projected = projectAgentTranscriptView(createViewState('session_bot'), 'main', {
      items: [
        failedTurn(1),
        failedTurn(2, 'Upstream 502 Bad Gateway (request_id: req_502_mv)'),
        failedTurn(3),
        { kind: 'marker', markerId: 'mk-c', marker: 'compaction', at: '2026-10-01T09:04:00.000Z', payload: { phase: 'completed', strategy: 'fresh' } },
        failedTurn(4, 'No capacity available for model model-pro (503)'),
      ],
      tasks: [], interactions: [], attachments: [], todos: [], prompts: [], meta: {}, hasMoreOlder: false,
    });
    const { container } = await render(timeline([...projected.blocks], 'message', {
      failedTurnIds: projected.failedTurnIds,
      turnTerminals: projected.turnTerminals,
      turnTail: projected.turnTail,
    }));
    const activeCallouts = [...container.querySelectorAll('[data-timeline-error-callout]:not([data-error-superseded="true"])')];
    const supersededCallouts = [...container.querySelectorAll('[data-timeline-error-callout][data-error-superseded="true"]')];
    expect(activeCallouts).toHaveLength(1);
    expect(supersededCallouts).toHaveLength(3);
    expect(activeCallouts[0]?.textContent).toContain('No capacity available');
    expect(activeCallouts[0]?.querySelector('[data-message-outcome-action]')?.textContent).toBe('查看过程');
    for (const row of supersededCallouts) {
      expect(row.className).not.toContain('border');
    }
    // Bare historical failures omit useless Copy; real HTTP 502 failure retains Copy.
    expect(supersededCallouts[0]?.querySelector('[data-copy-state]')).toBeNull();
    expect(supersededCallouts[1]?.querySelector('[data-copy-state]')).not.toBeNull();
    expect(supersededCallouts[2]?.querySelector('[data-copy-state]')).toBeNull();
  });

  it('keeps the running turn’s text out of the message view until that turn ends', async () => {
    // The session says turn t2 is the running one; its settled text may still
    // grow or be superseded, so it is not speech yet. The turn before it is.
    const blocks: Block[] = [
      user('u1', '在吗', 't1'),
      assistant('a1', '在，先说结论。', 't1'),
      user('u2', '那再查一下', 't2'),
      assistant('a2', '正在查的中途结论', 't2'),
    ];
    const { container } = await render(timeline(blocks, 'message', { busy: true, abortableTurnId: 2 }));
    const rows = [...container.querySelectorAll('[data-message-origin="ordinary_final"]')];
    expect(rows.map((row) => row.querySelector('[data-message-text]')?.textContent)).toEqual(['在，先说结论。']);
  });

  it('marks mid-turn prose "内部" in the process view, but not the reply it speaks', async () => {
    // The same text is speech in the message view and prose in the process;
    // only the text the message view already says loses the internal label.
    const blocks: Block[] = [
      user('u1', '在吗', 't1'),
      assistant('a1', '先看一眼再答。', 't1'),
      tool('r1', 'Read', 't1'),
      assistant('a2', '在，先说结论。', 't1'),
    ];
    const { container } = await render(timeline(blocks, 'process'));
    expect(container.textContent).toContain('先看一眼再答。');
    const marked = (id: string) => container.querySelector(`[data-block-id="${id}"] [data-assistant-internal]`) !== null;
    expect(marked('a1')).toBe(true);
    expect(marked('a2')).toBe(false);
  });

  it('hangs one-line status rows off the message above and draws no row for a silent stretch', async () => {
    const blocks: Block[] = [
      user('u1', '这周能发吗？', 't1'),
      tool('r1', 'Read', 't1'),
      sendMessage('s1', 't1', '能。'),
      user('u2', '在吗', 't2'),
      assistant('a2', '只是内部笔记', 't2'),
      // Stopped mid-answer: the turn leaves the reader a reason, not speech.
      assistant('a3', '说到一半', 't3', { stopped: true }),
      user('u3', '还在吗', 't4'),
    ];
    const { container } = await render(timeline(blocks, 'message'));
    const wrapperOf = (selector: string) => container.querySelector(selector)?.closest('[data-transcript-virtual-item]')?.firstElementChild;
    expect(wrapperOf('[data-message-view-row="activity-summary"]')?.className).toContain('-mt-2');
    expect(wrapperOf('[data-message-outcome="no-reply"]')?.className).toContain('-mt-2');
    // t2 has only internal prose: its summary counts nothing and is not a row.
    expect(container.querySelectorAll('[data-message-view-row="activity-summary"]')).toHaveLength(1);
    expect([...container.querySelectorAll('[data-transcript-virtual-item]')].every((item) => item.textContent?.trim() !== '')).toBe(true);
  });

  it('offers the rest of a long body the window could only preview', async () => {
    // A 20 000-character message reaches the page as a ~433-character preview
    // plus a ref (the wire's own bounded-content contract). The row must read
    // the rest of its own field instead of stopping at the preview.
    const ref = { source: { kind: 'frame' as const, id: 'frame_s1', turnId: 't1', stepId: 't1.1' }, path: ['input', 'text'], kind: 'text' as const, offset: 433, total: 20_000, revision: 'rev-1' };
    const loadContent = vi.fn(() => Promise.resolve(true));
    const blocks: Block[] = [
      user('u1', '把清单发我', 't1'),
      sendMessage('s1', 't1', '清单开头', { frameId: 'frame_s1', stepId: 't1.1' }),
    ];
    const { container } = await render(
      <TranscriptDetailProvider load={() => Promise.resolve(false)} loads={{}} contentRefs={[ref]} sessionId="session_bot" agentId="main" loadContent={loadContent}>
        {timeline(blocks, 'message')}
      </TranscriptDetailProvider>,
    );
    const row = container.querySelector('[data-message-status="sent"]')!;
    const progress = row.querySelector('[data-content-continuation-progress]');
    expect(progress?.textContent).toContain('消息正文');
    expect(progress?.textContent).toContain('2%');
    await act(async () => (row.querySelector('[data-content-continuation-action]') as HTMLElement).click());
    expect(loadContent).toHaveBeenCalledWith(ref);
  });

  it('grows the draft from the argument stream, then settles (acceptance 2)', async () => {
    const running = (argsText: string) => sendMessage('s1', 't1', '', { status: 'running', argsText, args: undefined, output: undefined });
    const base: Block[] = [user('u1', '发个消息', 't1')];
    const { container, rerender } = await render(timeline([...base, running('{"text":"能，差')], 'message', { busy: true }));
    const draft = () => container.querySelector('[data-message-status="sending"] [data-message-text]')?.textContent ?? '';
    expect(draft()).toContain('能，差');
    await rerender(timeline([...base, running('{"text":"能，差两件事。\\n@豆豆')], 'message', { busy: true }));
    expect(draft()).toContain('能，差两件事。');
    expect(draft()).toContain('@豆豆');
    await rerender(timeline([...base, sendMessage('s1', 't1', '能，差两件事。')], 'message'));
    expect(container.querySelector('[data-message-status="sending"]')).toBeNull();
    expect(container.querySelector('[data-message-status="sent"]')?.textContent).toContain('能，差两件事。');
  });

  it('streams independent ordered batch drafts, keeps their rows, and settles per-item delivery', async () => {
    const base: Block[] = [user('batch-user', '分两条发给我', 'batch-turn')];
    const running = (argsText: string) => tool('batch-send', 'SendMessage', 'batch-turn', { status: 'running', args: undefined, argsText, output: undefined });
    const stream = '{"messages":[{"text":"第一条"},{"text":"第二条 \\u00';
    const { container, rerender } = await render(timeline([...base, running(stream)], 'message', { busy: true }));
    const rows = () => [...container.querySelectorAll<HTMLElement>('[data-message-row]')];
    const drafts = () => rows().map(row => row.querySelector('[data-message-text]')?.textContent?.replace('▍', ''));
    expect(drafts()).toEqual(['第一条', '第二条 ']);
    const originalRows = rows();
    await rerender(timeline([...base, running(`${stream}e9"}]}`)], 'message', { busy: true }));
    expect(drafts()).toEqual(['第一条', '第二条 é']);
    expect(rows()[0]).toBe(originalRows[0]);
    expect(rows()[1]).toBe(originalRows[1]);
    const args = { messages: [{ text: '第一条' }, { text: '第二条 é' }] };
    await rerender(timeline([...base, tool('batch-send', 'SendMessage', 'batch-turn', { args, argsText: JSON.stringify(args), output: JSON.stringify({ messages: [
      { index: 0, message_id: 'batch-0', delivered_to: ['user'], channels: [{ channel_id: 'internal', status: 'delivered' }] },
      { index: 1, delivery: 'not_sent', detail: 'Delivery refused' },
    ] }) })], 'message'));
    expect(container.querySelector('[data-message-status="sending"]')).toBeNull();
    expect(rows().map(row => row.dataset['messageStatus'])).toEqual(['sent', 'failed']);
    expect(rows()[0]?.querySelector('[data-message-text]')?.textContent).toBe('第一条');
    expect(rows()[1]?.textContent).toContain('Delivery refused');
    expect(rows()[1]?.textContent).not.toContain('第二条');
  });

  it('leaves one line and no bubble when the send is cancelled', async () => {
    const blocks: Block[] = [
      user('u1', '发个消息', 't1'),
      sendMessage('s1', 't1', '写到一半', { status: 'stopped', output: undefined }),
    ];
    const { container } = await render(timeline(blocks, 'message'));
    const row = container.querySelector('[data-message-status="cancelled"]');
    expect(row?.textContent).toBe('消息已取消 · 查看过程');
    expect(container.textContent).not.toContain('写到一半');
  });

  it('counts the same work the process view shows and opens it at the turn (acceptance 3)', async () => {
    const blocks: Block[] = [
      user('u1', '查一下', 't1'),
      tool('r1', 'Read', 't1'),
      tool('r2', 'Read', 't1'),
      tool('b1', 'Bash', 't1'),
      tool('g1', 'Grep', 't1'),
      sendMessage('s1', 't1', '查好了'),
    ];
    const { container } = await render(timeline(blocks, 'message'));
    const summary = container.querySelector('[data-activity-summary]');
    expect(summary?.textContent).toContain('读 2 个文件');
    expect(summary?.textContent).toContain('跑 1 条命令');
    expect(summary?.textContent).toContain('另 1 步');
    await act(async () => {
      summary?.querySelector<HTMLButtonElement>('[data-activity-summary-toggle]')?.click();
    });
    expect(container.querySelectorAll('[data-activity-summary-members] [data-block-id]')).toHaveLength(4);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-activity-summary-process]')?.click();
    });
    expect(readTimelineView('session_bot', { delivery: 'message' })).toBe('process');
  });

  it('reads the full steps of an opened activity summary and releases them on collapse', async () => {
    const releases: ReturnType<typeof vi.fn>[] = [];
    const beginContentRead = vi.fn((_agentId: string, _source: unknown, _roots: readonly string[]) => { const release = vi.fn(); releases.push(release); return { release, retry() {} }; });
    const controller = { contentRefsFor: () => [], isContentRange: () => false, beginContentRead, turnStructurePending: () => false,
      retainHistoryPreview: () => () => {} };
    const blocks: Block[] = [user('u1', '查一下', 't1'), tool('r1', 'Read', 't1'), tool('b1', 'Bash', 't1'), sendMessage('s1', 't1', '查好了')];
    const { container } = await render(
      <TranscriptDetailProvider controller={controller as unknown as import('@kiki/session-core/session').SessionController}
        load={() => Promise.resolve(false)} loads={{}} sessionId="session_bot" agentId="main">
        {timeline(blocks, 'message')}
      </TranscriptDetailProvider>,
    );
    const steps = () => beginContentRead.mock.calls.filter(([, , roots]) => JSON.stringify(roots) === '["steps"]');
    expect(steps()).toHaveLength(0);
    const toggle = () => container.querySelector<HTMLButtonElement>('[data-activity-summary-toggle]')!;
    await act(async () => { toggle().click(); });
    expect(steps()).toEqual([['main', { kind: 'turn', id: 't1' }, ['steps']]]);
    const read = releases[beginContentRead.mock.calls.findIndex(([, , roots]) => JSON.stringify(roots) === '["steps"]')]!;
    expect(read).not.toHaveBeenCalled();
    await act(async () => { toggle().click(); });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('shows a handoff line on the sending side and on the receiving side (acceptance 4)', async () => {
    const outbound: Block[] = [
      user('u1', '让豆豆起草 changelog', 't1'),
      sendMessage('s1', 't1', 'changelog 还差三条，你来起草', { argsText: '{"to":"@豆豆","text":"changelog 还差三条，你来起草"}' }, {
        delivered_to: ['dou-dou'],
        handoff: { target_persona_id: 'dou-dou', target_session_id: 'session_dou_dou', target_name: '豆豆', message_id: 'h1' },
      }),
    ];
    const sender = await render(timeline(outbound, 'message'));
    const sent = sender.container.querySelector('[data-message-handoff]');
    expect(sent?.textContent).toContain('小柚 → 豆豆');
    expect(sent?.textContent).toContain('changelog 还差三条');

    const inbound: Block[] = [
      user('u9', '来自 小柚：changelog 还差三条，你来起草', 't1', {
        peerThread: { sessionId: 'session_bot', personaId: LIN.id, senderName: LIN.name, messageId: 'h1' },
      }),
    ];
    const receiver = await render(timeline(inbound, 'message', {}, { persona: { id: 'dou-dou', name: '豆豆' }, sessionId: 'session_dou_dou', internalProse: true }));
    const received = receiver.container.querySelector('[data-message-handoff]');
    expect(received?.textContent).toContain('小柚 → 豆豆');
    expect(received?.textContent).toContain('changelog 还差三条，你来起草');
    expect(received?.textContent).not.toContain('来自');
  });

  it('keeps the incoming handoff and source link until Edit opens the shared editor', { timeout: 20_000 }, async () => {
    const onOpenSession = vi.fn();
    const onFork = vi.fn();
    const handoff = user('incoming', '来自 小柚：请检查改动', 't1', {
      userMessageId: 'inbound-id', sourceOrigin: { kind: 'peer_thread' },
      peerThread: { sessionId: 'source-session', personaId: LIN.id, senderName: LIN.name, messageId: 'inbound-id' },
    });
    const { container } = await render(timeline([handoff], 'message', {}, { ...BOT_CONTEXT, onOpenSession }, {
      disabled: false, onEditMessage: vi.fn(), onRegenerate: vi.fn(), onFork,
    }), true);
    const row = container.querySelector('[data-message-view-row="user"]')!;
    expect(row.querySelector('[data-message-handoff]')?.textContent).toContain('请检查改动');
    expect(row.querySelector('[data-edit-editor]')).toBeNull();
    await act(async () => {
      row.querySelector<HTMLButtonElement>('[data-message-handoff] [data-comm-open]')!.click();
      row.querySelector<HTMLButtonElement>('[data-row-action="fork"]')!.click();
      row.querySelector<HTMLButtonElement>('[data-row-action="edit"]')!.click();
    });
    expect(onOpenSession).toHaveBeenCalledWith('source-session');
    expect(onFork).toHaveBeenCalledWith(handoff, undefined);
    expect(row.querySelector('[data-message-handoff]')).toBeNull();
    expect(row.querySelector('[data-edit-editor]')?.children).toHaveLength(1);
    await act(async () => { row.querySelector<HTMLButtonElement>('[data-edit-cancel]')!.click(); });
    expect(row.querySelector('[data-message-handoff]')).not.toBeNull();
  });

  it('renders a peer-thread colleague message as a distinct dialog box by default and as a calm expandable row in line mode', async () => {
    const blocks: Block[] = [
      user('u9', 'Message from thread "Design review" (sess-source):\n\nping', 't1', {
        peerThread: { sessionId: 'sess-source', messageId: 'm9' },
      }),
    ];
    try {
      const { container } = await render(timeline(blocks, 'message'));
      expect(container.querySelector('.bg-bubble-user')).toBeNull();
      expect(container.querySelector('[data-peer-dialog="thread"]')).not.toBeNull();
      expect(container.textContent).not.toContain('Message from thread');
      expect(container.textContent).toContain('来自线程 sess-sou');
      expect(container.querySelector('[data-source-block-id="u9"]')?.textContent?.trim()).toBe('ping');

      await act(async () => { writeSettings({ timelineCrossThread: 'line' }); });
      expect(container.querySelector('[data-peer-dialog]')).toBeNull();
      expect(container.querySelector('[data-message-handoff]')?.textContent).toContain('ping');
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-comm-toggle]')!.click();
      });
      expect(container.querySelector('[data-source-block-id="u9"]')?.textContent?.trim()).toBe('ping');
    } finally {
      writeSettings({ timelineCrossThread: 'bubble' });
    }
  });

  it('says who is working while the turn runs, without the process spinner', async () => {
    const blocks: Block[] = [user('u1', '查一下', 't1'), tool('r1', 'Read', 't1', { status: 'running', output: undefined })];
    const { container } = await render(timeline(blocks, 'message', { busy: true, turnStartedAt: Date.now() }));
    expect(container.querySelector('[data-message-presence]')?.textContent).toContain('小柚 正在处理');
  });

  it('hands each bot-mode row its original block’s place in the session blocks', async () => {
    galleryOrderProbe.calls.length = 0;
    const blocks: Block[] = [
      // A received handoff: a real user block, so it owns its own place.
      user('u9', '来自 小柚：changelog 还差三条，你来起草', 't1', {
        peerThread: { sessionId: 'session_bot', personaId: LIN.id, senderName: LIN.name, messageId: 'h1' },
      }),
      user('u1', '发个消息', 't1'),
      // A delivered message is projected from its SendMessage call: the call is
      // the block that lives in the session's blocks, so it owns the place.
      sendMessage('s1', 't1', '能。'),
    ];
    await render(timeline(blocks, 'message'));
    expect(galleryOrderProbe.calls).toEqual([
      { agentId: 'main', order: 0, blockId: 'u9' },
      { agentId: 'main', order: 1, blockId: 'u1' },
      { agentId: 'main', order: 2, blockId: 's1' },
    ]);
  });

  it('keeps native Assistant prose and row copy original with a selected blank-model preset and zero generation', async () => {
    const sessionId = 'session_bot';
    const preset = { id: 'native-empty', label: '未选模型预设', instruction: '翻译', modelId: '   ', contextWindow: 32768 };
    outputLayerStore.setConfiguration({ enabled: true, presets: [preset], settings: { groupChars: 600, preloadBefore: 1, preloadAfter: 1, historyTokens: 16384 } }, `local::${sessionId}`);
    outputLayerStore.setActivePreset(sessionId, preset.id);
    const stream = vi.fn();
    const client = new OutputLayerClient({ configuration: vi.fn(), configure: vi.fn(), stream });
    const process = vi.spyOn(client, 'process');
    setActiveOutputLayerClient(client);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    const original = 'Native Assistant original';
    const { container } = await render(timeline([assistant('native-empty-answer', original, 't1')], 'process'));
    expect(container.querySelector('[data-output-layer-unconfigured]')).not.toBeNull();
    expect(container.querySelector('[data-assistant-prose]')?.textContent).toContain(original);
    await act(async () => (container.querySelector('[data-row-action="copy"]') as HTMLElement).click());
    expect(writeText).toHaveBeenCalledWith(original);
    expect(process).not.toHaveBeenCalled(); expect(stream).not.toHaveBeenCalled();
    setActiveOutputLayerClient(null);
    outputLayerStore.setActivePreset(sessionId, null);
    outputLayerStore.setConfiguration(null, `local::${sessionId}`);
  });

  it('copies the current streamed reading version after the source stops and isolates preset/source changes', async () => {
    const sessionId = 'reading-copy-session';
    const context = { ...BOT_CONTEXT, sessionId };
    const preset = { id: 'reading-first', label: '翻译', instruction: 'Translate', modelId: 'explicit', contextWindow: 32768 };
    const secondPreset = { ...preset, id: 'reading-second', instruction: 'Rewrite' };
    const emptyPreset = { ...preset, id: 'reading-empty', modelId: '' };
    const configuration = { enabled: true, presets: [preset, secondPreset, emptyPreset], settings: { groupChars: 600, preloadBefore: 1, preloadAfter: 1, historyTokens: 16384 } };
    const requests: { emit: Parameters<ConstructorParameters<typeof OutputLayerClient>[0]['stream']>[1]; finish: () => void; signal?: AbortSignal }[] = [];
    const stream = vi.fn<ConstructorParameters<typeof OutputLayerClient>[0]['stream']>(async (_input, emit, options) => {
      emit({ type: 'started', cycleId: 'reading-cycle', historyReset: false, contextWindow: 32768, inputTokensEstimate: 10 });
      await new Promise<void>(finish => requests.push({ emit, finish, signal: options?.signal }));
    });
    const client = new OutputLayerClient({ configuration: vi.fn().mockResolvedValue(configuration), configure: vi.fn(), stream });
    const process = vi.spyOn(client, 'process');
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    outputLayerStore.setConfiguration(configuration, `local::${sessionId}`);
    outputLayerStore.setActivePreset(sessionId, preset.id);
    setActiveOutputLayerClient(client);
    const original = 'Stopped source original';
    const blockId = 'reading-copy-answer';
    const { container, rerender } = await render(timeline([assistant(blockId, original, 't1')], 'process', {}, context));
    const copy = async (expected: string) => {
      await act(async () => (container.querySelector('[data-row-action="copy"]') as HTMLElement).click());
      expect(writeText).toHaveBeenLastCalledWith(expected);
    };
    const switchView = async (label: string) => {
      const button = Array.from(container.querySelectorAll('button')).find(item => item.textContent === label)!;
      await act(async () => button.click());
    };
    try {
      expect(requests).toHaveLength(1);
      await act(async () => requests[0]!.emit({ type: 'delta', text: '译文一半' }));
      expect(container.querySelector('[data-assistant-prose]')?.textContent).toContain('译文一半');
      await copy('译文一半');
      await act(async () => { requests[0]!.emit({ type: 'completed', text: '译文完成' }); requests[0]!.finish(); });
      await copy('译文完成');
      await switchView('查看原文'); await copy(original);
      await switchView('查看处理版'); await copy('译文完成');
      const copyOriginal = Array.from(container.querySelectorAll('button')).find(item => item.textContent === '复制原文')!;
      await act(async () => copyOriginal.click());
      expect(writeText).toHaveBeenLastCalledWith(original);
      await copy('译文完成');

      await act(async () => outputLayerStore.setActivePreset(sessionId, secondPreset.id));
      await copy(original);
      expect(requests).toHaveLength(2);
      await act(async () => requests[1]!.emit({ type: 'delta', text: '改写一半' }));
      await copy('改写一半');
      const replacement = 'Replacement source';
      await rerender(timeline([assistant(blockId, replacement, 't1')], 'process', {}, context));
      await copy(replacement);
      expect(requests[1]!.signal?.aborted).toBe(true);
      await act(async () => { requests[1]!.emit({ type: 'completed', text: '旧源迟到文本' }); requests[1]!.finish(); });
      expect(requests).toHaveLength(3);
      await copy(replacement);
      await act(async () => requests[2]!.emit({ type: 'delta', text: '新源处理一半' }));
      await copy('新源处理一半');
      await act(async () => outputLayerStore.setActivePreset(sessionId, preset.id));
      await copy(replacement);
      expect(requests[2]!.signal?.aborted).toBe(true);
      await act(async () => { requests[2]!.emit({ type: 'completed', text: '旧预设迟到文本' }); requests[2]!.finish(); });
      expect(requests).toHaveLength(4);
      await copy(replacement);
      await act(async () => { requests[3]!.emit({ type: 'completed', text: '新预设完成' }); requests[3]!.finish(); });
      await copy('新预设完成');
      await act(async () => outputLayerStore.setActivePreset(sessionId, null));
      await copy(replacement);
      const processingCount = process.mock.calls.length;
      await act(async () => outputLayerStore.setActivePreset(sessionId, emptyPreset.id));
      await copy(replacement);
      expect(process).toHaveBeenCalledTimes(processingCount);
      expect(stream).toHaveBeenCalledTimes(4);
    } finally {
      await act(async () => { outputLayerStore.setActivePreset(sessionId, null); client.cancel(sessionId); for (const request of requests) request.finish(); });
      setActiveOutputLayerClient(null);
      outputLayerStore.setConfiguration(null, `local::${sessionId}`);
    }
  });

  it('immediately restores original block.text for prose and copyText when output layer is turned off', async () => {
    const sessionId = 'session_bot';
    const contextKey = `local::${sessionId}`;
    outputLayerStore.setConfiguration(
      {
        enabled: true,
        presets: [{ id: 'translate', label: '翻译', instruction: '翻译', contextWindow: 32768, maxOutputTokens: 2048 }],
        settings: { groupChars: 600, preloadBefore: 1, preloadAfter: 1, historyTokens: 16384 },
      },
      contextKey,
    );

    const originalText = '这是原始的回复，不应被处理版覆盖。';
    const blocks: Block[] = [assistant('a-out-1', originalText, 't1')];

    // 1. Initial state: Output layer enabled and preset active
    outputLayerStore.setActivePreset(sessionId, 'translate');

    const { container, rerender } = await render(timeline(blocks, 'process'));
    // AssistantOutputContent is mounted
    expect(container.querySelector('[data-assistant-prose]')?.textContent).toContain('复制原文');

    // 2. User turns off output layer preset
    await act(async () => {
      outputLayerStore.setActivePreset(sessionId, null);
    });

    await rerender(timeline(blocks, 'process'));

    // Output layer specific controls unmount
    expect(container.querySelector('[data-assistant-prose]')?.textContent).not.toContain('复制原文');
    // Original block.text is rendered directly
    const prose = container.querySelector('[data-assistant-prose]');
    expect(prose?.textContent).toContain(originalText);

    // Row action copy button is present
    const copyButton = container.querySelector('[data-row-action="copy"]');
    expect(copyButton).not.toBeNull();

    // Reset store
    outputLayerStore.setActivePreset(sessionId, null);
    outputLayerStore.setConfiguration(null);
  });

  it('keeps OutcomeLine full danger text unwrapped with visible Copy and cleans duplicate Error: prefixes', async () => {
    const longNotice: Block = {
      kind: 'notice',
      id: 'notice-long-err',
      turnId: 't1',
      tone: 'danger',
      text: 'Provider pipeline failed — Error: Error: Media script exited 1 with a very long diagnostic payload that would overflow a single line',
    };
    const { container } = await render(timeline([user('u1', '试试', 't1'), longNotice], 'message'));
    const outcome = container.querySelector<HTMLElement>('[data-message-outcome="danger"]');
    expect(outcome).not.toBeNull();
    const messageEl = outcome?.querySelector<HTMLElement>('[data-error-message]');
    const actionEl = outcome?.querySelector<HTMLElement>('[data-message-outcome-action]');
    expect(messageEl?.className).not.toContain('truncate');
    expect(messageEl?.className).toContain('select-text');
    expect(messageEl?.textContent).not.toContain('Error: Error:');
    expect(messageEl?.textContent).toContain('overflow a single line');
    expect(outcome?.querySelector('[data-copy-state]')).not.toBeNull();
    expect(actionEl?.textContent).toBe('查看过程');
  });

  it('renders no leading orphan dot on ActivitySummary and deduplicates 3 spawned subagents into 3 rows instead of 9', async () => {
    const names = ['devin_cue_mobile', 'devin_ammo_nav', 'devin_chronicle_manor'];
    const blocks: Block[] = [user('u1', '并行审计三个模块', 't1')];
    for (const [idx, name] of names.entries()) {
      const callId = `call-run-${idx}`;
      const agentId = `agent-${idx}`;
      const taskId = `task-${idx}`;
      blocks.push(
        tool(`run-${idx}`, 'AgentRun', 't1', {
          toolCallId: callId,
          args: { name, description: `Devin Opus audit ${name}` },
          durationMs: 4000,
          durationSource: 'frame',
          agentRefs: [{ agentId, role: 'child' }],
        }),
        {
          kind: 'subagent',
          id: `subagent-${agentId}-${taskId}`,
          subagentId: agentId,
          taskId,
          parentAgentId: 'main',
          parentToolCallId: callId,
          parentTurnId: 't1',
          name,
          description: `Devin Opus audit ${name}`,
          model: undefined,
          thinkingEffort: undefined,
          status: 'running',
          summary: undefined,
          error: undefined,
          startedAt: '2026-10-01T09:00:00.000Z',
          endedAt: undefined,
          toolCallCount: 0,
          transcript: [],
        },
        {
          kind: 'subagent-event',
          id: `subagent-event-${agentId}-spawned-${taskId}`,
          subagentId: agentId,
          parentAgentId: 'main',
          name,
          event: 'spawned',
          status: 'running',
          at: '2026-10-01T09:00:00.000Z',
          turnId: 't1',
        },
      );
    }
    const { container } = await render(timeline(blocks, 'message', { busy: true, abortableTurnId: 1 }));
    const toggle = container.querySelector<HTMLButtonElement>('[data-activity-summary-toggle]')!;
    expect(toggle).not.toBeNull();
    // No leading orphan middle dot, and no redundant "另 3 步" for the absorbed AgentRun calls.
    expect(toggle.textContent?.trim().startsWith('·')).toBe(false);
    expect(toggle.textContent).toContain('3 个子智能体');
    expect(toggle.textContent).not.toContain('另 3 步');

    await act(async () => { toggle.click(); });
    const memberRows = container.querySelectorAll('[data-activity-summary-members] [data-block-id]');
    expect(memberRows).toHaveLength(3);
    expect(container.querySelectorAll('[data-message-subagent-row]')).toHaveLength(3);
    expect(container.querySelectorAll('[data-subagent-event]')).toHaveLength(0);
    expect(container.textContent).toContain('devin_cue_mobile');
    expect(container.textContent).toContain('Devin Opus audit devin_cue_mobile');
  });

  it('keeps a standalone failed detached taskref after SendMessage visible as an expandable failure summary row', async () => {
    const failedTaskRef: Block = {
      kind: 'notice',
      id: 'agent-taskref-ref-media-post-send',
      turnId: 't1',
      tone: 'danger',
      text: 'Media generation media-post-1 — Error: Media script exited 1',
      taskRef: { taskId: 'media-post-1', kind: 'other', state: 'failed' },
    };
    const { container } = await render(
      timeline(
        [
          user('u1', '发图给我', 't1'),
          sendMessage('sm1', 't1', '已经在后台生成封面图了。'),
          failedTaskRef,
        ],
        'message',
      ),
    );
    expect(container.querySelectorAll('[data-message-outcome="danger"]')).toHaveLength(0);
    const toggles = [...container.querySelectorAll<HTMLButtonElement>('[data-activity-summary-toggle]')];
    expect(toggles).toHaveLength(1);
    const toggle = toggles[0]!;
    expect(toggle.textContent?.trim().startsWith('·')).toBe(false);
    expect(toggle.textContent).toContain('1 个失败');

    await act(async () => { toggle.click(); });
    const members = container.querySelector('[data-activity-summary-members]');
    expect(members?.textContent).toContain('Media generation media-post-1');
  });

  it('coalesces silent continuation turns into one activity row and avoids duplicating read counts in live presence', async () => {
    const blocks: Block[] = [
      user('u1', '开始巡检', 't1'),
      tool('r1', 'Read', 't1', { status: 'done', durationMs: 1200 }),
      tool('b1', 'Bash', 't1', { status: 'done', durationMs: 800 }),
      { kind: 'system', id: 'task-note-2', text: 'Background task completed', variant: 'task', createdAt: '2026-01-01T00:01:00Z', turnId: 't2' },
      tool('r2', 'Read', 't2', { status: 'running', output: undefined }),
    ];
    const { container } = await render(timeline(blocks, 'message', { busy: true, abortableTurnId: 2 }));
    const summaries = container.querySelectorAll('[data-activity-summary]');
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.textContent).toContain('读 2 个文件');
    expect(summaries[0]?.textContent).toContain('跑 1 条命令');
    const presence = container.querySelector('[data-message-presence]');
    expect(presence?.textContent).toContain('小柚 正在处理');
    expect(presence?.textContent).not.toContain('读了');
  });

  it('renders unified persona SendMessage speech (never compressed or folded) and calm communication rows across Process and Message views', async () => {
    const settledSend = projectSendMessage(sendMessage('sm-ok', 't1', '0.7.0 签名与侧栏已同步至飞书研发群。', {
      args: { text: '0.7.0 签名与侧栏已同步至飞书研发群。', reply_to: 'u-human' },
    }, {
      channels: [
        { channel_id: 'internal', status: 'delivered' },
        { channel_id: 'im:feishu-dev', status: 'delivered' },
      ],
      sender: { persona_id: 'bot-1', name: '小柚' },
    }))!;
    const followupSend = projectSendMessage(sendMessage('sm-ok-2', 't1', '紧接着补发一条冒烟通知。', {}, {
      channels: [{ channel_id: 'internal', status: 'delivered' }],
      sender: { persona_id: 'bot-1', name: '小柚' },
    }))!;
    const failedSend = projectSendMessage(sendMessage('sm-err', 't1', '备用群同步', { status: 'error', isError: true }, {
      delivery: 'undeliverable',
      delivered_to: [],
      error: 'Webhook 502 Bad Gateway',
    }))!;
    const blocks: Block[] = [
      user('u-human', '帮我核对签名并同步进展', 't1', { userMessageId: 'u-human' }),
      tool('r1', 'Read', 't1', { args: { file_path: '/w/electron-builder.yml' } }),
      tool('b1', 'Bash', 't1', { args: { command: 'pnpm test' } }),
      tool('ts-peer', 'ThreadSend', 't1', {
        args: { thread: { session_id: 'sess-mac' }, content: '请核验 **Kiki.app** 公证状态' },
        output: JSON.stringify({ ok: true, data: { messageId: 'm-peer', delivery: 'delivered' } }),
      }),
      user('u-peer', 'Message from thread "Studio MacBook Air" (sess-mac):\n\nHelper 已补齐 `entitlementsInherit`', 't1', {
        sourceOrigin: { kind: 'peer_thread' },
        peerThread: { sessionId: 'sess-mac', messageId: 'm-peer-reply' },
      }),
      user('u-room', '群聊 #release-070：\n\n@运营专列 冒烟通过', 't1', {
        sourceOrigin: { kind: 'room_message', roomId: 'release-070' },
        roomMessage: { roomId: 'release-070', messageId: 'rm-1', targeted: true },
      }),
      tool('ts-room', 'ThreadSend', 't1', {
        args: { room: 'release-070', content: '@运营专列 可进正式构建' },
        output: JSON.stringify({ ok: true, data: { messageId: 'm-room', delivery: 'logged' } }),
      }),
      settledSend,
      followupSend,
      failedSend,
      assistant('a-final', '全部核验与群内同步已完成。', 't1'),
    ];

    // 1. Process View: human bubble only on u-human; inbound peerThread renders as distinct right-aligned colleague dialog box (zero .bg-bubble-user, integrated header, stripped envelope); room & outbound ThreadSend stay calm 1-line; SendMessage renders as full persona speech.
    const processView = await render(timeline(blocks, 'process'));
    const humanBubbles = processView.container.querySelectorAll('.bg-bubble-user');
    expect(humanBubbles).toHaveLength(1);
    expect(humanBubbles[0]?.textContent).toContain('帮我核对签名并同步进展');

    const peerInbound = processView.container.querySelector('[data-block-id="u-peer"]')!;
    const peerBubble = peerInbound.querySelector('[data-peer-dialog="thread"]')!;
    expect(peerBubble).not.toBeNull();
    expect(peerBubble.className).toContain('bg-bubble-peer');
    expect(peerInbound.querySelector('.bg-bubble-user')).toBeNull();
    expect(peerInbound.querySelector('[data-peer-dialog-header]')).toBeNull();
    expect(peerInbound.querySelector('[data-peer-meta] [data-peer-thread="sess-mac"]')).not.toBeNull();
    expect(peerInbound.querySelector('[data-peer-meta]')?.textContent).toContain('来自线程 sess-mac');
    const peerBody = peerInbound.querySelector('[data-source-block-id="u-peer"]')?.textContent ?? '';
    expect(peerBody).toContain('entitlementsInherit');
    expect(peerBody).not.toContain('Message from thread');

    const roomInbound = processView.container.querySelector('[data-block-id="u-room"]')!;
    expect(roomInbound.querySelector('[data-inbound-comm="room"] [data-icon="room"]')).not.toBeNull();
    expect(roomInbound.querySelector('.h-4.w-\\[18px\\] [data-icon="chevron"]')).toBeNull();

    const peerOutbound = processView.container.querySelector('[data-block-id="ts-peer"]')!;
    expect(peerOutbound.querySelector('[data-icon="arrowUpRight"]')).not.toBeNull();
    expect(peerOutbound.querySelector('.h-4.w-\\[18px\\] [data-icon="chevron"]')).toBeNull();

    const roomOutbound = processView.container.querySelector('[data-block-id="ts-room"]')!;
    expect(roomOutbound.querySelector('[data-icon="room"]')).not.toBeNull();

    // SendMessage renders via unified MessageRow in Process View (never folded, never ProcessSendMessageRow).
    expect(processView.container.querySelector('[data-process-send-message]')).toBeNull();
    const procMsg1 = processView.container.querySelector('[data-message-row="sm-ok"]');
    const procMsg2 = processView.container.querySelector('[data-message-row="sm-ok-2"]');
    const procMsgFail = processView.container.querySelector<HTMLElement>('[data-message-row="sm-err"]');
    expect(procMsg1).not.toBeNull();
    expect(procMsg1?.closest('[data-history-fold]')).toBeNull();
    expect(procMsg1?.querySelector('[data-message-sender]')?.textContent).toBe('小柚');
    expect(procMsg1?.querySelector('[data-message-reply]')?.textContent).toContain('帮我核对签名并同步进展');
    expect(procMsg1?.textContent).toContain('0.7.0 签名与侧栏已同步至飞书研发群。');
    expect(procMsg2).not.toBeNull();
    expect(procMsg2?.querySelector('[data-message-sender]')).toBeNull();
    expect(procMsgFail!.dataset['messageStatus']).toBe('failed');
    expect(procMsgFail?.querySelector('button[disabled]')).not.toBeNull();

    // Expanding peer outbound ThreadSend renders Markdown body along hairline spine.
    await act(async () => {
      peerOutbound.querySelector<HTMLButtonElement>('[data-activity-toggle]')!.click();
    });
    expect(peerOutbound.querySelector('[data-streamdown="strong"]')?.textContent).toBe('Kiki.app');

    // 2. Message View: SendMessage is pure Bot speech matching Process View; inbound peerThread renders as distinct colleague dialog box (zero .bg-bubble-user); room & outbound ThreadSend rows sit on 32px axis with 14px semantic icons.
    const msgView = await render(timeline(blocks, 'message'));
    expect(msgView.container.querySelectorAll('.bg-bubble-user')).toHaveLength(1);
    expect(msgView.container.querySelector('[data-peer-dialog="thread"]')).not.toBeNull();
    expect(msgView.container.querySelector('[data-process-send-message]')).toBeNull();
    expect(msgView.container.textContent).not.toContain('已发往');
    expect(msgView.container.textContent).toContain('0.7.0 签名与侧栏已同步至飞书研发群。');
    expect(msgView.container.querySelector('[data-message-row="sm-ok"] [data-message-sender]')?.textContent).toBe('小柚');
    expect(msgView.container.querySelector('[data-message-row="sm-ok-2"] [data-message-sender]')).toBeNull();

    const msgOutboundRows = msgView.container.querySelectorAll('[data-message-outbound-comm]');
    expect(msgOutboundRows).toHaveLength(2);
    expect(msgOutboundRows[0]?.querySelector('[data-icon="arrowUpRight"]')).not.toBeNull();
    expect(msgOutboundRows[1]?.querySelector('[data-icon="room"]')).not.toBeNull();

    const msgHandoffRows = msgView.container.querySelectorAll('[data-message-view-row="user"] [data-message-handoff]');
    expect(msgHandoffRows).toHaveLength(1);
    expect(msgHandoffRows[0]?.querySelector('[data-icon="room"]')).not.toBeNull();
  });

  it('reacts immediately to timeline customization settings (crossThread bubble/line/fold, roomMessage fold, midTurnProse fold, settledErrors quiet)', async () => {
    const blocks: Block[] = [
      user('u-human', '查一下签名和报错', 't1'),
      assistant('a-mid', '我先查配置文件并联系测试机。', 't1'),
      tool('r1', 'Read', 't1', { args: { file_path: '/w/electron-builder.yml' } }),
      tool('b-err', 'Bash', 't1', { status: 'error', isError: true, args: { command: 'codesign --verify' }, output: 'missing entitlement' }),
      tool('ts-peer', 'ThreadSend', 't1', {
        args: { thread: { session_id: 'sess-mac' }, content: '请复测 **Kiki.app**' },
        output: JSON.stringify({ ok: true, data: { messageId: 'm-peer', delivery: 'delivered' } }),
      }),
      user('u-peer', 'Message from thread "Mac Air" (sess-mac):\n\n已补齐签名并验证通过。', 't1', {
        sourceOrigin: { kind: 'peer_thread' },
        peerThread: { sessionId: 'sess-mac', messageId: 'm-peer-reply' },
      }),
      tool('ts-room', 'ThreadSend', 't1', {
        args: { room: 'release-070', content: '@运营 冒烟绿灯' },
        output: JSON.stringify({ ok: true, data: { messageId: 'm-room', delivery: 'logged' } }),
      }),
      user('u-room', '群聊 #release-070：\n\n收到，准备发版。', 't1', {
        sourceOrigin: { kind: 'room_message', roomId: 'release-070' },
        roomMessage: { roomId: 'release-070', messageId: 'rm-1', targeted: true },
      }),
      assistant('a-final', '全部问题已定位并修妥。', 't1'),
    ];

    try {
      const view = await render(timeline(blocks, 'process'));
      // Defaults: mid-turn prose exposed, failed badge red, cross-thread inbound renders as distinct colleague dialog box without .bg-bubble-user, outbound ThreadSend stays 1-line.
      expect(view.container.querySelector('[data-block-id="a-mid"]')).not.toBeNull();
      expect(view.container.querySelector('[data-history-fold-failed]')?.className).toContain('text-danger');
      expect(view.container.querySelector('[data-block-id="u-peer"] [data-peer-dialog="thread"]')).not.toBeNull();
      expect(view.container.querySelector('[data-block-id="u-peer"] [data-source-block-id="u-peer"]')?.textContent).toContain('已补齐签名并验证通过。');
      expect(view.container.querySelectorAll('.bg-bubble-user')).toHaveLength(1);
      expect(view.container.querySelector('[data-block-id="ts-peer"] [data-tool-semantic-body]')).toBeNull();

      // Switch cross-thread to calm 1-line mode: inbound peerThread collapses to InboundCommRow.
      await act(async () => { writeSettings({ timelineCrossThread: 'line' }); });
      expect(view.container.querySelector('[data-block-id="u-peer"] [data-peer-dialog]')).toBeNull();
      expect(view.container.querySelector('[data-block-id="u-peer"] [data-inbound-comm="thread"]')).not.toBeNull();
      expect(view.container.querySelector('[data-block-id="u-peer"] [data-source-block-id="u-peer"]')).toBeNull();

      // Switch cross-thread, room, mid-turn prose to fold and settled errors to quiet:
      await act(async () => {
        writeSettings({
          timelineCrossThread: 'fold',
          timelineRoomMessage: 'fold',
          timelineMidTurnProse: 'fold',
          timelineSettledErrors: 'quiet',
        });
      });
      expect(view.container.querySelector('[data-block-id="a-mid"]')).toBeNull();
      expect(view.container.querySelector('[data-block-id="ts-peer"]')).toBeNull();
      expect(view.container.querySelector('[data-block-id="u-peer"]')).toBeNull();
      expect(view.container.querySelector('[data-block-id="ts-room"]')).toBeNull();
      expect(view.container.querySelector('[data-block-id="u-room"]')).toBeNull();
      expect(view.container.querySelector('[data-block-id="a-final"]')).not.toBeNull();
      expect(view.container.querySelector('[data-history-fold-failed]')).toBeNull();

      // Expanding the fold reveals mid-turn prose, folded comm rows, and the failed bash step cleanly.
      await act(async () => {
        view.container.querySelector<HTMLButtonElement>('[data-history-fold] [data-activity-toggle]')!.click();
      });
      expect(view.container.querySelector('[data-fold-mid-turn-prose="a-mid"]')?.textContent).toContain('我先查配置文件并联系测试机。');
      expect(view.container.querySelector('[data-fold-member][data-block-id="u-peer"]')).not.toBeNull();
      expect(view.container.querySelector('[data-fold-member][data-block-id="b-err"]')).not.toBeNull();

      // Message View also respects quietSettledErrors and folded cross-thread/room rows.
      const msgView = await render(timeline(blocks, 'message'));
      expect(msgView.container.querySelector('[data-activity-failed-badge]')).toBeNull();
      expect(msgView.container.querySelectorAll('[data-message-handoff]')).toHaveLength(0);
      expect(msgView.container.querySelector('[data-activity-summary]')).not.toBeNull();
    } finally {
      writeSettings({
        timelineCrossThread: 'bubble',
        timelineRoomMessage: 'line',
        timelineMidTurnProse: 'expose',
        timelineSettledErrors: 'badge',
        foldSteps: false,
      });
    }
  });

  it('renders inbound AgentNotify as a borderless collapsible bg-bubble-peer bubble and keeps outbound AgentNotify as a calm comm row', async () => {
    const longNotifyLines = Array.from(
      { length: 16 },
      (_, idx) => `${idx + 1}. 子智能体巡检条目 ${idx + 1}：签名与回归校验日志摘要。`,
    ).join('\n');
    const blocks: Block[] = [
      {
        kind: 'user',
        id: 'u-notify-in',
        text: `Message from agent "ci-watcher" (agent-42):\n\n${longNotifyLines}`,
        createdAt: '2026-01-01T00:00:05Z',
        turnId: 't1',
        agentMessage: { senderAgentId: 'agent-42', senderTaskName: 'ci-watcher' },
      },
      tool('an-out', 'AgentNotify', 't1', {
        args: { message: '已发现构建签名差异，建议暂停合并。' },
        argsText: JSON.stringify({ message: '已发现构建签名差异，建议暂停合并。' }),
        output: JSON.stringify({ status: 'delivered', message_id: 'an-1' }),
      }),
      assistant('a-done', '收到，已调整发布顺序。', 't1'),
    ];

    const view = await render(timeline(blocks, 'process'));
    const notifyRow = view.container.querySelector('[data-block-id="u-notify-in"]')!;
    const bubble = notifyRow.querySelector('[data-peer-dialog="agent"]')!;
    expect(bubble).not.toBeNull();
    expect(bubble.className).toContain('bg-bubble-peer');
    expect(notifyRow.querySelector('.bg-bubble-user')).toBeNull();
    expect(notifyRow.querySelector('[data-peer-dialog-header]')).toBeNull();
    expect(notifyRow.querySelector('[data-peer-meta]')?.textContent).toContain('ci-watcher');

    const content = notifyRow.querySelector<HTMLElement>('[data-source-block-id="u-notify-in"]')!;
    expect(content.className).toContain('max-h-36');
    expect(content.textContent).not.toContain('Message from agent');

    // Outbound AgentNotify stays visible as a calm standalone comm tool row.
    expect(view.container.querySelector('[data-block-id="an-out"]')).not.toBeNull();
  });

  it('displays cross-turn subagent completion timelines in Message View even without tools in the wakeup turn', async () => {
    const dispatchCard: Block = {
      kind: 'subagent',
      id: 'sub-card-msg-1',
      subagentId: 'agent-storefront',
      taskId: 'task-storefront',
      parentAgentId: 'main',
      parentToolCallId: 'tc-dispatch-msg-1',
      parentTurnId: 't1',
      name: 'storefront_cleanup_owner',
      description: 'Polish README & social preview',
      model: 'gemini-4-neon',
      thinkingEffort: 'xhigh',
      status: 'completed',
      summary: undefined,
      error: undefined,
      endedAt: undefined,
      toolCallCount: 0,
      transcript: [],
    };
    const completionNote: Block = {
      kind: 'system',
      id: 'sys-complete-storefront',
      variant: 'task',
      taskId: 'task-storefront',
      text: 'Background agent completed\nStorefront polish approved and committed.',
      createdAt: '2026-01-01T00:02:00Z',
      turnId: 't2',
      taskNotification: {
        type: 'task.completed',
        sourceId: 'task-storefront',
        agentId: 'agent-storefront',
        status: 'completed',
        outputPreview: 'Storefront polish approved and committed.',
      },
    };
    const blocks: Block[] = [
      user('u1', '顺手整顿一下门面', 't1'),
      dispatchCard,
      assistant('a1', '已派发后台子智能体处理。', 't1'),
      completionNote,
      assistant('a2', '门面已经整顿并合入主线。', 't2'),
    ];
    const { container } = await render(
      timeline(blocks, 'message', {
        tasks: [
          {
            id: 'task-storefront',
            session_id: 's1',
            kind: 'subagent',
            agent_id: 'agent-storefront',
            description: 'Polish README & social preview',
            status: 'completed',
            created_at: '2026-01-01T00:00:01Z',
            started_at: '2026-01-01T00:00:01Z',
            completed_at: '2026-01-01T00:02:00Z',
            output_preview: 'Storefront polish approved and committed.',
          },
        ],
      }),
    );

    const toggles = [...container.querySelectorAll<HTMLButtonElement>('[data-activity-summary-toggle]')];
    expect(toggles).toHaveLength(2);
    expect(toggles[0]?.textContent).toContain('1 个子智能体');
    expect(toggles[1]?.textContent).toContain('1 个子智能体完成');

    await act(async () => { toggles[1]!.click(); });
    const members = container.querySelector('[data-activity-summary-members]');
    const endedRow = members?.querySelector<HTMLElement>('[data-subagent-ended="agent-storefront"]');
    expect(endedRow).not.toBeNull();
    expect(endedRow?.dataset['subagentOutcome']).toBe('completed');
    expect(members?.textContent).toContain('storefront_cleanup_owner');
    expect(members?.textContent).toContain('Storefront polish approved and committed.');
  });
});
