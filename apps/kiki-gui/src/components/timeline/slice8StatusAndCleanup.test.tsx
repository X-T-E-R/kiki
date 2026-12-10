// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ConnectionScope, type ConnectionValue } from '../../state/connection';
import { KikiClient } from '../../lib/client';

import {
  createViewState,
  projectAgentTranscriptView,
  type ApprovalBlock,
  type Block,
  type QuestionBlock,
  type SessionViewState,
  type UserBlock,
} from '@kiki/session-core/session';
import type { AgentTranscriptSnapshot } from '@kiki/transcript';

import { I18nProvider } from '../../i18n';
import { ComposerWorkingLine } from '../ComposerMenus';
import { InteractionPlacementContext } from '../Interactions';
import { ElapsedClock } from '../RelativeTime';
import { Transcript } from '../Transcript';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<{ root: Root; container: HTMLDivElement }> = [];

function mountHost(): { root: Root; container: HTMLDivElement } {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const entry = { root, container };
  roots.push(entry);
  return entry;
}

afterEach(async () => {
  for (const { root, container } of roots.splice(0)) {
    await act(async () => { root.unmount(); });
    container.remove();
  }
  vi.useRealTimers();
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
});

function makeState(
  blocks: readonly Block[],
  patch: Partial<SessionViewState> = {},
): SessionViewState {
  return {
    ...createViewState('slice8-session'),
    loaded: true,
    transcriptReady: true,
    blocks,
    ...patch,
  };
}

const TRANSCRIPT_CALLBACKS = {
  onLoadOlder: async () => false,
  onResolveApproval: async () => {},
  onAnswerQuestion: async () => {},
  onDismissQuestion: async () => {},
};

function renderWithProviders(root: Root, node: ReactNode): Promise<void> {
  return act(async () => {
    root.render(
      <MemoryRouter>
        <I18nProvider>{node}</I18nProvider>
      </MemoryRouter>,
    );
  });
}

function makeUser(id: string, text: string, patch: Partial<UserBlock> = {}): UserBlock {
  return {
    kind: 'user',
    id,
    text,
    createdAt: '2026-12-02T00:00:00Z',
    ...patch,
  };
}

function makePendingApproval(id: string): ApprovalBlock {
  return {
    kind: 'approval',
    id: `approval-${id}`,
    request: {
      approval_id: id,
      session_id: 'slice8-session',
      tool_call_id: `call-${id}`,
      tool_name: 'Bash',
      action: `Run ${id}`,
      tool_input_display: { kind: 'command', command: `echo ${id}` },
      created_at: '2026-12-02T00:00:00Z',
      expires_at: '2026-12-03T00:00:00Z',
    },
    resolution: undefined,
  };
}

function makePendingQuestion(id: string): QuestionBlock {
  return {
    kind: 'question',
    id: `question-${id}`,
    request: {
      question_id: id,
      session_id: 'slice8-session',
      created_at: '2026-12-02T00:00:00Z',
      questions: [
        {
          id: 'q-item-1',
          question: `Pick option for ${id}?`,
          options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
        },
      ],
    },
    outcome: undefined,
  };
}

describe('Slice 8 — Part A: constant-height min-h-6 active status lane', () => {
  it('reserves [data-runtime-status-lane] with min-h-6 across streaming/working/retrying transitions and releases when !turnBusy', async () => {
    const { root, container } = mountHost();
    const user = makeUser('u-1', 'Run checks', { turnId: 't1' });
    const streamingReply: Block = {
      kind: 'assistant',
      id: 'a-1',
      turnId: 't1',
      text: 'Working through the suite…',
      streaming: true,
      createdAt: '2026-12-02T00:00:01Z',
    };

    // 1. Busy before streaming: lane reserves min-h-6 and renders TurnStatusLine.
    await renderWithProviders(
      root,
      <Transcript {...TRANSCRIPT_CALLBACKS} state={makeState([user], { busy: true, turnStartedAt: Date.now() })} />,
    );
    const laneInitial = container.querySelector('[data-runtime-status-lane]');
    expect(laneInitial).not.toBeNull();
    expect(laneInitial?.className).toContain('min-h-6');
    expect(container.querySelector('[data-transcript-tail-slot]')).not.toBeNull();
    expect(container.querySelector('[data-turn-status]')).not.toBeNull();

    // 2. Streaming starts: TurnStatusLine hides, but the min-h-6 lane & tail slot stay mounted (zero bounce).
    await renderWithProviders(
      root,
      <Transcript {...TRANSCRIPT_CALLBACKS} state={makeState([user, streamingReply], { busy: true, turnStartedAt: Date.now() })} />,
    );
    const laneStreaming = container.querySelector('[data-runtime-status-lane]');
    expect(laneStreaming).not.toBeNull();
    expect(laneStreaming?.className).toContain('min-h-6');
    expect(container.querySelector('[data-transcript-tail-slot]')).not.toBeNull();
    expect(container.querySelector('[data-turn-status]')).toBeNull();

    // 3. Streaming pauses for retry: TurnStatusLine reappears inside the same constant-height lane.
    await renderWithProviders(
      root,
      <Transcript
        {...TRANSCRIPT_CALLBACKS}
        state={makeState(
          [user, { ...streamingReply, streaming: false }],
          {
            busy: true,
            turnStartedAt: Date.now(),
            turnRetry: { failedAttempt: 1, maxAttempts: 3, delayMs: 2_000, statusCode: 429 },
          },
        )}
      />,
    );
    expect(container.querySelector('[data-runtime-status-lane]')?.className).toContain('min-h-6');
    expect(container.querySelector('[data-turn-status]')?.textContent).toContain('429');

    // 4. Turn finishes (!turnBusy): lane and empty tail slot release cleanly.
    await renderWithProviders(
      root,
      <Transcript
        {...TRANSCRIPT_CALLBACKS}
        state={makeState([user, { ...streamingReply, streaming: false }], { busy: false })}
      />,
    );
    expect(container.querySelector('[data-runtime-status-lane]')).toBeNull();
    expect(container.querySelector('[data-transcript-tail-slot]')).toBeNull();
  });
});

describe('Slice 8 — Part B: direct-DOM ElapsedClock with zero 1Hz React re-renders', () => {
  it('ticks DOM textContent directly with 0 React re-renders and pauses while document.hidden', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    const t0 = new Date('2026-12-02T10:00:00.000Z').getTime();
    vi.setSystemTime(t0);

    let parentRenders = 0;
    function Probe({ startedAt }: { readonly startedAt: number }) {
      parentRenders += 1;
      return (
        <div data-probe>
          <ElapsedClock
            startedAt={startedAt}
            format={(ms) => `${Math.floor(ms / 1000)}s`}
            data-elapsed-clock="probe"
          />
        </div>
      );
    }

    const { root, container } = mountHost();
    await act(async () => { root.render(<Probe startedAt={t0} />); });
    const clockEl = () => container.querySelector('[data-elapsed-clock="probe"]')!;
    expect(clockEl().textContent).toBe('0s');
    expect(parentRenders).toBe(1);

    await act(async () => { vi.advanceTimersByTime(5_000); });
    expect(clockEl().textContent).toBe('5s');
    expect(parentRenders).toBe(1);

    // Hide document: ticking pauses cleanly while hidden.
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    await act(async () => { vi.advanceTimersByTime(4_000); });
    expect(clockEl().textContent).toBe('5s');
    expect(parentRenders).toBe(1);

    // Restore visibility: immediately catches up in DOM, still 0 React re-renders.
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(clockEl().textContent).toBe('9s');
    expect(parentRenders).toBe(1);
  });

  it('ticks ComposerWorkingLine directly in DOM with 0 parent re-renders', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    const t0 = new Date('2026-12-02T10:00:00.000Z').getTime();
    vi.setSystemTime(t0);

    let hostRenders = 0;
    function WorkingHost({ startedAt, lastResponseAt }: { readonly startedAt: number; readonly lastResponseAt?: number }) {
      hostRenders += 1;
      return <ComposerWorkingLine startedAt={startedAt} lastResponseAt={lastResponseAt} sendNowHint={undefined} />;
    }

    const { root, container } = mountHost();
    const queryClient = new QueryClient();
    const client = new KikiClient({ baseUrl: 'http://example.test', token: '' });
    const connection = { client, klient: client.klient, scopeId: 'local', spaceKey: 'main' } as ConnectionValue;
    await renderWithProviders(root,
      <QueryClientProvider client={queryClient}><ConnectionScope value={connection}>
        <WorkingHost startedAt={t0} lastResponseAt={t0} />
      </ConnectionScope></QueryClientProvider>);
    const line = () => container.querySelector('[data-composer-working]')!;
    expect(line().textContent).toContain('Working · 0s');
    expect(hostRenders).toBe(1);

    await act(async () => { vi.advanceTimersByTime(15_000); });
    expect(line().textContent).toContain('Working · 15s · last response 15s ago');
    expect(hostRenders).toBe(1);
  });

  it('ticks TurnStatusLine past 15s directly in DOM without re-rendering Transcript', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    const t0 = new Date('2026-12-02T10:00:00.000Z').getTime();
    vi.setSystemTime(t0);

    let hostRenders = 0;
    const state = makeState([], { busy: true, turnStartedAt: t0 });
    function TranscriptHost() {
      hostRenders += 1;
      return <Transcript {...TRANSCRIPT_CALLBACKS} state={state} />;
    }

    const { root, container } = mountHost();
    await renderWithProviders(root, <TranscriptHost />);
    const status = () => container.querySelector('[data-turn-status]')!;
    expect(status().textContent).toContain('Working');
    expect(/\d/.test(status().textContent ?? '')).toBe(false);
    const baselineRenders = hostRenders;

    await act(async () => { vi.advanceTimersByTime(16_000); });
    expect(status().textContent).toContain('16s');
    expect(hostRenders).toBe(baselineRenders);
  });
});

describe('Slice 8 — Part C: parked queue deduplication and inTray/readOnly non-pinning', () => {
  it('hides parked queued prompts when ComposerHeader owns the queue while preserving steer, blocked, admission, and readOnly rows', async () => {
    const parkedQueued = makeUser('u-queued', 'Parked follow-up', { promptId: 'p-queued', promptStatus: 'queued' });
    const parkedByQueueId = makeUser('u-queue-owned', 'Queue-owned without status', { promptId: 'p-owned' });
    const steerInFlight = makeUser('u-steer', 'Steer mid-turn', { promptId: 'p-steer', steerStatus: 'waiting' });
    const blockedPrompt = makeUser('u-blocked', 'Blocked follow-up', { promptId: 'p-blocked', promptStatus: 'blocked' });
    const admissionHeld = makeUser('admission-p-held', 'Held admission prompt', { promptId: 'p-held' });
    const state = makeState(
      [parkedQueued, parkedByQueueId, steerInFlight, blockedPrompt, admissionHeld],
      { queuedPromptIds: ['p-queued', 'p-owned'] },
    );

    // Editable main transcript (showQueuedPrompts=false): parked queue rows never render in Transcript.
    const { root, container } = mountHost();
    await renderWithProviders(root, <Transcript {...TRANSCRIPT_CALLBACKS} state={state} />);
    expect(container.querySelector('[data-block-id="u-queued"]')).toBeNull();
    expect(container.querySelector('[data-block-id="u-queue-owned"]')).toBeNull();
    expect(container.querySelector('[data-block-id="u-steer"]')).not.toBeNull();
    expect(container.querySelector('[data-block-id="u-blocked"]')).not.toBeNull();
    expect(container.querySelector('[data-block-id="admission-p-held"]')).not.toBeNull();

    // Read-only transcript (no editable ComposerHeader): parked queued prompts remain visible.
    await renderWithProviders(root, <Transcript {...TRANSCRIPT_CALLBACKS} state={state} readOnly />);
    expect(container.querySelector('[data-block-id="u-queued"]')).not.toBeNull();
    expect(container.querySelector('[data-block-id="u-queued"] [data-prompt-queued]')).not.toBeNull();
  });

  it('does not pin offscreen unresolved approvals/questions in rangeExtractor when inTray or readOnly is true', async () => {
    const filler: Block[] = Array.from({ length: 60 }, (_, idx) => ({
      kind: 'assistant' as const,
      id: `filler-${idx}`,
      turnId: `t-${idx}`,
      text: `Settled response ${idx}`,
      streaming: false,
      createdAt: '2026-12-02T00:00:00Z',
    }));
    const pendingApproval = makePendingApproval('tray-a1');
    const pendingQuestion = makePendingQuestion('tray-q1');
    const blocks: Block[] = [pendingApproval, pendingQuestion, ...filler];
    const state = makeState(blocks);

    // Set up a bounded viewport height so top rows are genuinely outside the virtual window.
    const { root, container } = mountHost();
    const mountAtBottom = async (node: ReactNode) => {
      await renderWithProviders(root, node);
      const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
      Object.defineProperty(scroll, 'clientHeight', { configurable: true, value: 400 });
      Object.defineProperty(scroll, 'scrollTop', { configurable: true, writable: true, value: 6_000 });
      await act(async () => { scroll.dispatchEvent(new Event('scroll')); });
      await act(async () => { await Promise.resolve(); });
    };

    // 1. inTray=true: offscreen stateless InteractionRecord rows are NOT pinned (no __virtual-gap).
    await mountAtBottom(
      <InteractionPlacementContext.Provider value={{ inTray: true }}>
        <Transcript {...TRANSCRIPT_CALLBACKS} state={state} />
      </InteractionPlacementContext.Provider>,
    );
    expect(container.querySelector('[data-block-id="approval-tray-a1"]')).toBeNull();
    expect(container.querySelector('[data-block-id="question-tray-q1"]')).toBeNull();
    expect(container.querySelector('[data-transcript-virtual-gap]')).toBeNull();

    // 2. readOnly=true (even when inTray=false): offscreen unresolved rows are NOT pinned.
    await mountAtBottom(
      <InteractionPlacementContext.Provider value={{ inTray: false }}>
        <Transcript {...TRANSCRIPT_CALLBACKS} state={state} readOnly />
      </InteractionPlacementContext.Provider>,
    );
    expect(container.querySelector('[data-block-id="approval-tray-a1"]')).toBeNull();
    expect(container.querySelector('[data-block-id="question-tray-q1"]')).toBeNull();

    // 3. Inline interactive mode (!inTray && !readOnly): unresolved cards stay pinned offscreen.
    await mountAtBottom(
      <InteractionPlacementContext.Provider value={{ inTray: false }}>
        <Transcript {...TRANSCRIPT_CALLBACKS} state={state} />
      </InteractionPlacementContext.Provider>,
    );
    expect(container.querySelector('[data-block-id="approval-tray-a1"]')).not.toBeNull();
    expect(container.querySelector('[data-block-id="question-tray-q1"]')).not.toBeNull();
  });
});

describe('Slice 8 — Part D: projected approval feedback and expandable HistoryLine inside Transcript', () => {
  it('projects approval feedback and selected_label from transcript snapshot and expands in-place in Transcript', async () => {
    const snapshot: AgentTranscriptSnapshot = {
      items: [],
      tasks: [],
      interactions: [
        {
          interactionId: 'ap-1',
          interactionKind: 'approval',
          state: 'rejected',
          origin: { turnId: 't1' },
          toolCallId: 'tc-1',
          request: {
            tool_name: 'Bash',
            action: 'Run git push --force',
            tool_input_display: { kind: 'command', command: 'git push --force origin main' },
            created_at: '2026-12-02T00:00:00Z',
            expires_at: '2026-12-03T00:00:00Z',
          },
          response: {
            decision: 'rejected',
            resolved_at: '2026-12-02T00:00:10Z',
            feedback: 'Never force-push main; use a feature branch.',
            selected_label: 'Reject and Exit',
          },
        },
      ],
      attachments: [],
      todos: [],
      prompts: [],
      meta: {},
      hasMoreOlder: false,
    };

    const projected = projectAgentTranscriptView(createViewState('slice8-session'), 'main', snapshot);
    const approval = projected.blocks.find((b): b is ApprovalBlock => b.kind === 'approval');
    expect(approval?.resolution?.feedback).toBe('Never force-push main; use a feature branch.');
    expect(approval?.resolution?.selectedLabel).toBe('Reject and Exit');

    const { root, container } = mountHost();
    await renderWithProviders(
      root,
      <Transcript {...TRANSCRIPT_CALLBACKS} state={makeState(projected.blocks)} />,
    );
    const row = container.querySelector('[data-history-line][data-approval-history="rejected"]')!;
    expect(row).not.toBeNull();
    expect(row.querySelector('[data-approval-details]')).toBeNull();

    await act(async () => {
      row.querySelector<HTMLButtonElement>('[data-activity-toggle]')!.click();
    });
    const details = row.querySelector('[data-approval-details]')!;
    expect(details).not.toBeNull();
    expect(details.textContent).toContain('$ git push --force origin main');
    expect(details.querySelector('[data-approval-feedback]')?.textContent).toBe(
      'Never force-push main; use a feature branch.',
    );
  });
});
