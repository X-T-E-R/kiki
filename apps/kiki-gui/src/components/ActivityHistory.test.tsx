// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ApprovalBlock, Block, NoticeBlock, QuestionBlock } from '@kiki/session-core/session';
import { HistoryLine, isMarkerNotice, revealSubagentCard } from './ActivityHistory';
import { ResyncStatusBanner } from './agent-workspace';
import { I18nProvider } from '../i18n';
import { MemoryRouter } from 'react-router-dom';
import { ToolCard } from './ToolCard';

vi.mock('./TerminalPanel', () => ({ TerminalPanel: () => null }));

const resolvedApproval: ApprovalBlock = {
  kind: 'approval',
  id: 'approval-done',
  request: {
    approval_id: 'a1',
    session_id: 'session-fixture',
    tool_call_id: 'call-1',
    tool_name: 'Bash',
    action: 'Running: pnpm test',
    tool_input_display: undefined,
    created_at: '2026-09-06T00:00:00Z',
    expires_at: '2026-09-07T00:00:00Z',
  },
  resolution: { decision: 'approved', resolvedAt: '2026-09-06T00:10:00Z' },
};

const answeredQuestion: QuestionBlock = {
  kind: 'question',
  id: 'question-done',
  request: {
    question_id: 'q1',
    session_id: 'session-fixture',
    created_at: '2026-09-06T00:00:00Z',
    questions: [
      {
        id: 'qi-1',
        question: 'Go one level deeper?',
        options: [
          { id: 'yes', label: 'Yes' },
          { id: 'no', label: 'No' },
        ],
      },
    ],
  },
  outcome: { kind: 'answered', at: '2026-09-06T00:05:00Z' },
};

const markerNotice: Block = {
  kind: 'notice',
  id: 'agent-marker-goal',
  text: 'goal set',
  tone: 'neutral',
};

describe('settled history stays inline', () => {
  it('marks only transcript-owned neutral markers, so notices are not mistaken for events', () => {
    expect(isMarkerNotice(markerNotice as NoticeBlock)).toBe(true);
    const danger: Block = { kind: 'notice', id: 'error', text: 'A real error', tone: 'danger' };
    expect(isMarkerNotice(danger as NoticeBlock)).toBe(false);
  });

  it('reveals a mounted subagent card without needing a fold to be expanded first', () => {
    const host = document.createElement('div');
    const card = document.createElement('div');
    card.setAttribute('data-subagent-id', 'agent-7');
    card.scrollIntoView = vi.fn();
    host.append(card);
    document.body.append(host);
    try {
      expect(revealSubagentCard('agent-7')).toBe(true);
      expect(card.scrollIntoView).toHaveBeenCalled();
      // Not mounted (outside the virtual window) reports false so the caller
      // keeps retrying; it never silently claims success.
      expect(revealSubagentCard('agent-missing')).toBe(false);
    } finally {
      host.remove();
    }
  });
});

describe('HistoryLine', () => {
  it('renders a resolved approval as one compact line with origin and decision', () => {
    const html = renderToStaticMarkup(
      <I18nProvider>
        <HistoryLine node={resolvedApproval} originName="Writer" />
      </I18nProvider>,
    );
    expect(html).toContain('data-history-line');
    expect(html).toContain('Writer');
    expect(html).toContain('Bash');
    expect(html).toContain('Running: pnpm test');
    expect(html).toContain('Approved');
  });

  it('renders an answered question line and stays empty while pending', () => {
    const html = renderToStaticMarkup(
      <I18nProvider>
        <HistoryLine node={answeredQuestion} />
      </I18nProvider>,
    );
    expect(html).toContain('Go one level deeper?');
    expect(html).toContain('Question answered');
    const pending = renderToStaticMarkup(
      <I18nProvider>
        <HistoryLine node={{ ...answeredQuestion, outcome: undefined }} />
      </I18nProvider>,
    );
    expect(pending).toBe('');
  });
});

it('renders a settled decision as a plain line with no fold to open', async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <I18nProvider>
        <HistoryLine node={resolvedApproval} />
      </I18nProvider>,
    ),
  );
  // No disclosure control and no counter: the fact is already on screen.
  expect(container.querySelector('button')).toBeNull();
  expect(container.querySelector('[aria-expanded]')).toBeNull();
  expect(container.textContent).toContain('Running: pnpm test');
  expect(container.textContent).not.toMatch(/completed actions/);
  await act(async () => root.unmount());
});

it('shows the actual resync error and runs manual retry without a false retrying indicator', async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.setItem('kiki.locale', 'zh');
  const retry = vi.fn();
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () => root.render(<I18nProvider><ResyncStatusBanner resyncing={false} resyncFailed error={{ message: 'Saved transcript unavailable', code: 50301, requestId: 'request-fixture', retryable: false }} onRetry={retry} /></I18nProvider>));
  expect(container.textContent).toContain('Saved transcript unavailable');
  expect(container.textContent).toContain('request-fixture');
  expect(container.textContent).not.toContain('正在重试');
  expect(container.querySelector('.status-dot-busy')).toBeNull();
  await act(async () => container.querySelector('button')!.click());
  expect(retry).toHaveBeenCalledTimes(1);
  await act(async () => root.unmount());
});

it('shows localized session-locked guidance and explicit manual retry on 40933 without auto-retrying', async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.setItem('kiki.locale', 'zh');
  const retry = vi.fn();
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <I18nProvider>
        <ResyncStatusBanner
          resyncing={false}
          resyncFailed
          error={{ message: 'Storage is locked by another process (code 40933)', code: 40933, retryable: false }}
          onRetry={retry}
        />
      </I18nProvider>,
    ),
  );
  expect(container.querySelector('[data-session-locked]')).not.toBeNull();
  expect(container.textContent).toContain('会话正被另一个窗口使用');
  expect(container.querySelector('.status-dot-busy')).toBeNull();
  await act(async () => container.querySelector('button')!.click());
  expect(retry).toHaveBeenCalledTimes(1);
  await act(async () => root.unmount());
});


describe('question history disclosure', () => {
  it.each(['en', 'zh'])('shares the tool row grid and truncation in %s', (locale) => {
    localStorage.setItem('kiki.locale', locale);
    const host = document.createElement('div');
    const args = { questions: answeredQuestion.request.questions };
    host.innerHTML = renderToStaticMarkup(<MemoryRouter><I18nProvider>
      <ToolCard block={{ kind: 'tool', id: 'ask', toolCallId: 'ask', name: 'AskUserQuestion',
        args, argsText: JSON.stringify(args), display: undefined, description: undefined,
        status: 'done', output: { answers: { 'Go one level deeper?': 'Yes' } }, isError: false,
        durationMs: undefined, progressText: undefined }} />
      <HistoryLine node={answeredQuestion} />
    </I18nProvider></MemoryRouter>);
    const rows = [...host.querySelectorAll('[data-activity-layout="question"]')];
    expect(rows).toHaveLength(2);
    const classes = (selector: string) => rows.map((row) => row.querySelector(selector)?.getAttribute('class'));
    expect(classes('[data-activity-toggle]')[0]).toBe(classes('[data-activity-toggle]')[1]);
    expect(classes('[data-activity-detail]')[0]).toBe(classes('[data-activity-detail]')[1]);
    expect(classes('[data-activity-meta]')[0]).toBe(classes('[data-activity-meta]')[1]);
    expect(classes('[data-activity-detail]')[0]).toContain('min-w-0 flex-1 truncate');
    expect(rows[0]?.querySelector('[data-activity-detail]')?.parentElement?.className).toContain('md:grid-cols-[8rem_minmax(0,1fr)]');
    expect(host.querySelector('[data-tool-jump-slot]')).toBeNull();
    localStorage.removeItem('kiki.locale');
  });

  it.each(['answered', 'dismissed', 'expired'] as const)('expands and collapses %s questions without a card', async (kind) => {
    localStorage.setItem('kiki.locale', 'en');
    const node: QuestionBlock = { ...answeredQuestion,
      request: { ...answeredQuestion.request, questions: [{ ...answeredQuestion.request.questions[0]!, body: 'Read the supporting examples first.' }] },
      outcome: kind === 'expired' ? { kind } : kind === 'dismissed' ? { kind, at: '2026-09-06T00:05:00Z' }
        : { kind, at: '2026-09-06T00:05:00Z', answers: { 'qi-1': 'Yes\nInclude the appendix.' } } };
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => root.render(<I18nProvider><HistoryLine node={node} originName="Writer" /></I18nProvider>));
      const toggle = container.querySelector<HTMLButtonElement>('[data-activity-toggle]')!;
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(container.querySelector('[data-question-details]')).toBeNull();
      expect(toggle.textContent).toContain('Writer');
      await act(async () => toggle.click());
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      const details = container.querySelector('[data-question-details]')!;
      expect(details.textContent).toContain('Go one level deeper?');
      expect(details.textContent).toContain('Read the supporting examples first.');
      expect(details.className).not.toMatch(/border|shadow|bg-/);
      if (kind === 'answered') {
        expect(details.querySelector('[data-question-answer]')?.textContent).toBe('Yes\nInclude the appendix.');
        expect(details.textContent).not.toContain('No');
      } else {
        expect(details.textContent).toContain('YesNo');
        expect(details.querySelector('[data-question-answer]')).toBeNull();
      }
      await act(async () => toggle.click());
      expect(container.querySelector('[data-question-details]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      localStorage.removeItem('kiki.locale');
    }
  });

  it('does not mistake every offered option for the answer in an older record', async () => {
    localStorage.setItem('kiki.locale', 'en');
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => root.render(<I18nProvider><HistoryLine node={answeredQuestion} /></I18nProvider>));
      await act(async () => container.querySelector<HTMLButtonElement>('[data-activity-toggle]')!.click());
      expect(container.querySelector('[data-question-answer]')?.textContent).toBe('The answer is not available in this record.');
      expect(container.querySelector('[data-question-details]')?.textContent).not.toContain('Yes');
    } finally {
      await act(async () => root.unmount());
      localStorage.removeItem('kiki.locale');
    }
  });
});

describe('approval history disclosure', () => {
  it('expands a resolved command approval with feedback and reviewer note without card chrome', async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.setItem('kiki.locale', 'en');
    const node: ApprovalBlock = {
      ...resolvedApproval,
      request: {
        ...resolvedApproval.request,
        tool_input_display: { kind: 'command', command: 'pnpm --filter @kiki/gui test' },
        approval_rule: 'Bash(pnpm --filter @kiki/gui test)',
      },
      resolution: {
        decision: 'rejected',
        resolvedAt: '2026-09-06T00:10:00Z',
        feedback: 'Run targeted vitest file instead of the full suite.',
        reviewer: { backend: 'model', reason: 'Full suite is too slow during iteration.', confidence: 0.92 },
      },
    };
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => root.render(<I18nProvider><HistoryLine node={node} originName="Worker" /></I18nProvider>));
      const toggle = container.querySelector<HTMLButtonElement>('[data-activity-toggle]')!;
      expect(toggle).not.toBeNull();
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(container.querySelector('[data-approval-details]')).toBeNull();

      await act(async () => toggle.click());
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      const details = container.querySelector('[data-approval-details]')!;
      expect(details).not.toBeNull();
      expect(details.className).not.toMatch(/border|shadow|bg-/);
      expect(details.textContent).toContain('$ pnpm --filter @kiki/gui test');
      expect(details.querySelector('[data-approval-feedback]')?.textContent).toBe(
        'Run targeted vitest file instead of the full suite.',
      );
      expect(details.querySelector('[data-approval-reviewer]')?.textContent).toContain('92%');
      expect(details.querySelector('[data-approval-reviewer]')?.textContent).toContain(
        'Full suite is too slow during iteration.',
      );
      expect(details.querySelector('[data-approval-rule]')?.textContent).toBe('Bash(pnpm --filter @kiki/gui test)');

      await act(async () => toggle.click());
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(container.querySelector('[data-approval-details]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      localStorage.removeItem('kiki.locale');
    }
  });

  it('expands diff, plan_review, and ssh approvals using shared formatters and keeps bare plan_enter non-expandable', async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.setItem('kiki.locale', 'en');
    const diffApproval: ApprovalBlock = {
      ...resolvedApproval,
      id: 'approval-diff',
      request: {
        ...resolvedApproval.request,
        approval_id: 'a-diff',
        tool_name: 'Edit',
        action: 'Edit src/app.ts',
        tool_input_display: {
          kind: 'file_io',
          operation: 'edit',
          path: 'src/app.ts',
          before: 'const count = 1;\n',
          after: 'const count = 2;\n',
        },
      },
    };
    const planApproval: ApprovalBlock = {
      ...resolvedApproval,
      id: 'approval-plan',
      request: {
        ...resolvedApproval.request,
        approval_id: 'a-plan',
        tool_name: 'ExitPlanMode',
        action: 'Review plan',
        tool_input_display: { kind: 'plan_review', plan: '1. Land slice 8 cleanly.', path: 'plan.md' },
      },
      resolution: { decision: 'approved', resolvedAt: '2026-09-06T00:10:00Z', selectedLabel: 'Option A' },
    };
    const barePlanEnter: ApprovalBlock = {
      ...resolvedApproval,
      id: 'approval-enter',
      request: {
        ...resolvedApproval.request,
        approval_id: 'a-enter',
        tool_name: 'EnterPlanMode',
        action: 'Enter plan mode',
        tool_input_display: { kind: 'plan_enter' },
      },
    };

    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <I18nProvider>
            <HistoryLine node={diffApproval} />
            <HistoryLine node={planApproval} />
            <HistoryLine node={barePlanEnter} />
          </I18nProvider>,
        ),
      );
      const rows = [...container.querySelectorAll('[data-history-line]')];
      expect(rows).toHaveLength(3);
      expect(rows[2]!.querySelector('[data-activity-toggle]')).toBeNull();

      await act(async () => rows[0]!.querySelector<HTMLButtonElement>('[data-activity-toggle]')!.click());
      expect(rows[0]!.querySelector('[data-approval-path]')?.textContent).toBe('src/app.ts');
      expect(rows[0]!.querySelector('[data-approval-change="diff"]')).not.toBeNull();

      await act(async () => rows[1]!.querySelector<HTMLButtonElement>('[data-activity-toggle]')!.click());
      expect(rows[1]!.querySelector('[data-approval-selected-label]')?.textContent).toContain('Option A');
      expect(rows[1]!.querySelector('[data-approval-plan]')?.textContent).toContain('Land slice 8 cleanly.');
    } finally {
      await act(async () => root.unmount());
      localStorage.removeItem('kiki.locale');
    }
  });
});
