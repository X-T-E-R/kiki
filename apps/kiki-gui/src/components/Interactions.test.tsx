// @vitest-environment jsdom

/**
 * ApprovalCard — external permission (ACP harness) slice.
 *
 * Covers the design-§9 contract: every option the agent offered is rendered
 * (open kind set, not a fixed three-button mapping), clicking one sends the
 * exact option id as `selectedOptionId`, cancel stays available, and a
 * payload that claims `external_permission` but fails validation fails closed
 * (cancel only, no approve path).
 */

import { act, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import type { PermissionMode, QuestionAnswer, QuestionItem } from '@kiki/protocol';
import { createViewState, projectAgentTranscriptView, type ApprovalBlock, type QuestionBlock, type SessionController } from '@kiki/session-core/session';
import { AgentTranscript, type ContentRef, type InteractionState } from '@kiki/transcript';
import { I18nProvider } from '../i18n';
import { ApprovalCard, externalPermissionFromDisplay, InteractionRecord, QuestionCard, type PlanReviewResponse } from './Interactions';
import { extractExternalSubagentSnapshot } from './externalSubagentInfo';
import { TranscriptDetailProvider } from './transcriptDetail';
import { getToasts } from '../lib/toasts';

const configApi = vi.hoisted(() => ({
  getConfig: vi.fn(),
  patchConfig: vi.fn(),
}));
vi.mock('../state/connection', () => ({
  useOptionalConnection: () => ({ client: configApi }),
}));

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];

afterAll(() => {
  for (const root of roots) root.unmount();
  for (const container of containers) container.remove();
});

/**
 * The controller side a transcript-detail provider reads for one card: the
 * interaction's still-unread content refs (none = its display is whole).
 */
function detailController(
  refs: readonly ContentRef[] = [],
  overrides: { contentRefsFor?: (...args: unknown[]) => readonly ContentRef[]; isContentRange?: () => boolean } = {},
): SessionController {
  return {
    contentRefsFor: () => refs,
    isContentRange: () => false,
    beginContentRead: () => ({ release: () => {}, retry: () => {} }),
    getAgentState: () => ({ detailLoads: {} }),
    ...overrides,
  } as unknown as SessionController;
}

async function renderCard(
  block: ApprovalBlock,
  onResolve: (
    decision: 'approved' | 'rejected' | 'cancelled',
    scope?: 'session',
    selectedOptionId?: string,
    review?: PlanReviewResponse,
  ) => Promise<void>,
  extra: { controller?: SessionController; permissionMode?: PermissionMode; onAskEveryStep?: () => void } = {},
): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  containers.push(container);
  const card = <ApprovalCard block={block} onResolve={onResolve} permissionMode={extra.permissionMode} onAskEveryStep={extra.onAskEveryStep} />;
  const node: ReactNode = extra.controller === undefined ? card : (
    <TranscriptDetailProvider controller={extra.controller} load={async () => false} loads={{}} sessionId="session_test" agentId="main">
      {card}
    </TranscriptDetailProvider>
  );
  await act(async () => {
    flushSync(() => {
      root.render(
        <MemoryRouter>
          <I18nProvider>{node}</I18nProvider>
        </MemoryRouter>,
      );
    });
  });
  return container;
}

function approvalBlock(display: unknown): ApprovalBlock {
  return {
    kind: 'approval',
    id: 'approval-ext-1',
    request: {
      approval_id: 'approval-ext-1',
      session_id: 'session_test',
      tool_call_id: 'call-ext-1',
      tool_name: 'grok__bash',
      action: 'Run shell command',
      tool_input_display: display,
      created_at: '2026-01-01T00:00:00.000Z',
      expires_at: '2026-01-02T00:00:00.000Z',
    },
    resolution: undefined,
  };
}

const EXTERNAL_DISPLAY = {
  kind: 'external_permission',
  summary: 'Grok wants to run: pnpm test',
  options: [
    { id: 'opt-once', label: 'Allow once', kind: 'allow_once' },
    {
      id: 'opt-always',
      label: 'Always allow pnpm',
      kind: 'allow_always',
      changes: [{ type: 'command_rule', command: 'pnpm test' }],
    },
    { id: 'opt-reject', label: 'Reject', kind: 'reject_once' },
    // Open set: kinds beyond the common four must still render and round-trip.
    { id: 'opt-plan', label: 'Approve plan review', kind: 'plan_review_accept' },
  ],
};

function click(element: Element): void {
  element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
}

function optionButtons(container: HTMLDivElement): HTMLButtonElement[] {
  return [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
}

describe('externalPermissionFromDisplay', () => {
  it('accepts a well-formed payload including unknown option kinds', () => {
    const parsed = externalPermissionFromDisplay(EXTERNAL_DISPLAY);
    expect(parsed).toMatchObject({ ok: true });
    if (parsed?.ok !== true) throw new Error('expected ok');
    expect(parsed.display.options.map((option) => option.id)).toEqual([
      'opt-once',
      'opt-always',
      'opt-reject',
      'opt-plan',
    ]);
  });

  it('returns undefined for other display kinds', () => {
    expect(externalPermissionFromDisplay({ kind: 'command', command: 'ls' })).toBeUndefined();
    expect(externalPermissionFromDisplay(undefined)).toBeUndefined();
    expect(externalPermissionFromDisplay('external_permission')).toBeUndefined();
  });

  it('fails closed on malformed payloads', () => {
    expect(externalPermissionFromDisplay({ kind: 'external_permission', summary: '' , options: [] })).toEqual({ ok: false });
    expect(
      externalPermissionFromDisplay({ kind: 'external_permission', summary: 'x', options: [] }),
    ).toEqual({ ok: false });
    expect(
      externalPermissionFromDisplay({
        kind: 'external_permission',
        summary: 'x',
        options: [{ id: 'a', label: 'A' }],
      }),
    ).toEqual({ ok: false });
    expect(
      externalPermissionFromDisplay({
        kind: 'external_permission',
        summary: 'x',
        options: [{ id: 'a', label: 'A', kind: 'allow_once', changes: 'nope' }],
      }),
    ).toEqual({ ok: false });
  });
});

describe('ApprovalCard external permission', () => {
  it('renders every agent-supplied option with kind chips and a changes disclosure', async () => {
    const onResolve = vi.fn(() => Promise.resolve());
    const container = await renderCard(approvalBlock(EXTERNAL_DISPLAY), onResolve);

    expect(container.textContent).toContain('External agent permission');
    expect(container.textContent).toContain('Grok wants to run: pnpm test');
    const options = optionButtons(container);
    expect(options.map((button) => button.textContent)).toEqual([
      expect.stringContaining('Allow once'),
      expect.stringContaining('Always allow pnpm'),
      expect.stringContaining('Reject'),
      expect.stringContaining('Approve plan review'),
    ]);
    // The unknown kind shows the raw kind string, not an invented label.
    expect(container.textContent).toContain('plan_review_accept');
    expect(container.textContent).toContain('1 granted change');
    // No native approve/reject/remember controls on the external card.
    expect(container.textContent).not.toContain('Remember for this session');
  });

  it('submits the exact option id with the mapped decision', async () => {
    const calls: unknown[][] = [];
    const container = await renderCard(
      approvalBlock(EXTERNAL_DISPLAY),
      (...args: unknown[]) => {
        calls.push(args);
        return Promise.resolve();
      },
    );

    const options = optionButtons(container);
    await act(async () => {
      flushSync(() => { click(options[1]!); });
    });
    expect(calls).toEqual([['approved', undefined, 'opt-always']]);
  });

  it('maps reject-ish kinds to a rejected decision with the exact id', async () => {
    const calls: unknown[][] = [];
    const container = await renderCard(
      approvalBlock(EXTERNAL_DISPLAY),
      (...args: unknown[]) => {
        calls.push(args);
        return Promise.resolve();
      },
    );

    await act(async () => {
      flushSync(() => { click(optionButtons(container)[2]!); });
    });
    expect(calls).toEqual([['rejected', undefined, 'opt-reject']]);
  });

  it('keeps cancel available and sends no option id', async () => {
    const calls: unknown[][] = [];
    const container = await renderCard(
      approvalBlock(EXTERNAL_DISPLAY),
      (...args: unknown[]) => {
        calls.push(args);
        return Promise.resolve();
      },
    );

    const cancel = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Cancel',
    );
    expect(cancel).toBeDefined();
    await act(async () => {
      flushSync(() => { click(cancel!); });
    });
    expect(calls).toEqual([['cancelled', undefined, undefined]]);
  });

  it('expands the changes disclosure to show what an option grants', async () => {
    const onResolve = vi.fn(() => Promise.resolve());
    const container = await renderCard(approvalBlock(EXTERNAL_DISPLAY), onResolve);

    const toggle = [...container.querySelectorAll('button')].find(
      (button) => button.textContent?.includes('granted change') === true,
    );
    expect(toggle).toBeDefined();
    expect(container.textContent).not.toContain('command_rule');
    await act(async () => {
      flushSync(() => { click(toggle!); });
    });
    expect(container.textContent).toContain('command_rule');
    expect(onResolve).not.toHaveBeenCalled();
  });

  it('fails closed on an unrecognizable payload: cancel only, no options', async () => {
    const onResolve = vi.fn(() => Promise.resolve());
    const container = await renderCard(
      approvalBlock({ kind: 'external_permission', summary: 'broken', options: 'nope' }),
      onResolve,
    );

    expect(optionButtons(container)).toEqual([]);
    expect(container.textContent).toContain('could not be recognized');
    const buttons = [...container.querySelectorAll('button')];
    expect(buttons.map((button) => button.textContent)).toEqual(['Cancel']);

    await act(async () => {
      flushSync(() => { click(buttons[0]!); });
    });
    expect(onResolve).toHaveBeenCalledWith('cancelled', undefined, undefined);
  });
});

describe('ApprovalCard plan_enter', () => {
  const PLAN_ENTER_BLOCK: ApprovalBlock = {
    kind: 'approval',
    id: 'approval-plan-1',
    request: {
      approval_id: 'approval-plan-1',
      session_id: 'session_test',
      tool_call_id: 'call-plan-1',
      tool_name: 'EnterPlanMode',
      action: 'Enter plan mode',
      tool_input_display: { kind: 'plan_enter' },
      created_at: '2026-01-01T00:00:00.000Z',
      expires_at: '2026-01-02T00:00:00.000Z',
    },
    resolution: undefined,
  };

  it('renders the plan-enter title and body, not a raw JSON detail', async () => {
    const onResolve = vi.fn(() => Promise.resolve());
    const container = await renderCard(PLAN_ENTER_BLOCK, onResolve);

    expect(container.textContent).toContain('Enter plan mode?');
    expect(container.textContent).toContain('research and propose a plan');
    // No JSON dump of the payload, and the ordinary approve/reject row stays.
    expect(container.textContent).not.toContain('"kind"');
    expect(container.textContent).toContain('Approve');
    expect(container.textContent).toContain('Reject');
  });

  it('approves through the ordinary decision path', async () => {
    const calls: unknown[][] = [];
    const container = await renderCard(PLAN_ENTER_BLOCK, (...args: unknown[]) => {
      calls.push(args);
      return Promise.resolve();
    });

    const approve = [...container.querySelectorAll('button')].find(
      (button) => button.textContent?.startsWith('Approve') === true,
    );
    await act(async () => {
      flushSync(() => { click(approve!); });
    });
    expect(calls).toEqual([['approved', undefined, undefined]]);
  });

  it('offers no "always allow" for a plan-mode switch', async () => {
    const container = await renderCard({ ...PLAN_ENTER_BLOCK, request: { ...PLAN_ENTER_BLOCK.request, approval_rule: 'EnterPlanMode' } },
      () => Promise.resolve());
    expect(container.querySelector('[data-approval-always-allow]')).toBeNull();
  });
});

describe('ApprovalCard always allow', () => {
  const COMMAND_BLOCK: ApprovalBlock = {
    kind: 'approval',
    id: 'approval-cmd-1',
    request: {
      approval_id: 'approval-cmd-1',
      session_id: 'session_test',
      tool_call_id: 'call-cmd-1',
      tool_name: 'Bash',
      action: 'Run git status',
      tool_input_display: { kind: 'command', command: 'git status' },
      approval_rule: 'Bash(git status)',
      created_at: '2026-01-01T00:00:00.000Z',
      expires_at: '2026-01-02T00:00:00.000Z',
    },
    resolution: undefined,
  };
  const existing = { decision: 'deny' as const, scope: 'user' as const, pattern: 'Bash(rm -rf*)' };

  it('saves a persistent allow rule, then approves this call once', async () => {
    configApi.getConfig.mockResolvedValue({ permission: { rules: [existing] } });
    configApi.patchConfig.mockImplementation((patch: unknown) => Promise.resolve(patch));
    const calls: unknown[][] = [];
    const container = await renderCard(COMMAND_BLOCK, (...args: unknown[]) => {
      calls.push(args);
      return Promise.resolve();
    });
    const button = container.querySelector<HTMLButtonElement>('[data-approval-always-allow]')!;
    expect(button.textContent).toBe('Always allow');
    await act(async () => { click(button); });
    expect(configApi.patchConfig).toHaveBeenCalledWith({ permission: { rules: [
      existing, { decision: 'allow', scope: 'user', pattern: 'Bash(git status)' },
    ] } });
    expect(calls).toEqual([['approved']]);
    const note = container.querySelector('[data-approval-rule-saved]');
    expect(note?.textContent).toContain('Bash(git status)');
    expect(note?.querySelector('a')?.getAttribute('href')).toBe('/settings/permissions');
    expect(getToasts().at(-1)).toMatchObject({ tone: 'success', retry: { label: 'Manage rules' } });
  });

  it('approves nothing when the rule cannot be saved', async () => {
    configApi.getConfig.mockResolvedValue({ permission: { rules: [] } });
    configApi.patchConfig.mockRejectedValue(new Error('write failed'));
    const onResolve = vi.fn(() => Promise.resolve());
    const container = await renderCard({ ...COMMAND_BLOCK, id: 'approval-cmd-2',
      request: { ...COMMAND_BLOCK.request, approval_id: 'approval-cmd-2' } }, onResolve);
    await act(async () => { click(container.querySelector('[data-approval-always-allow]')!); });
    expect(onResolve).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('The rule didn’t save');
    expect(container.querySelector('[data-approval-always-allow]')?.hasAttribute('disabled')).toBe(false);
  });

  it('does not approve a command while its exact text still has a continuation', async () => {
    const prefix = 'printf first\n';
    const command = `${prefix}printf last`;
    const cut: ContentRef = {
      source: { kind: 'interaction', id: COMMAND_BLOCK.request.approval_id },
      revision: 'r1', path: ['request', 'display', 'command'], kind: 'text',
      offset: prefix.length, total: command.length,
    };
    const onResolve = vi.fn(async () => {});
    const partial = await renderCard({ ...COMMAND_BLOCK, request: {
      ...COMMAND_BLOCK.request, tool_input_display: { kind: 'command', command: prefix },
    } }, onResolve, { controller: detailController([cut]) });
    const button = (container: HTMLDivElement, label: string) =>
      [...container.querySelectorAll('button')].find((element) => element.textContent?.trim() === label)!;
    expect(button(partial, 'Approve').disabled).toBe(true);
    expect(partial.querySelector('[data-approval-always-allow]')).toBeNull();
    await act(async () => { button(partial, 'Approve').click(); });
    expect(onResolve).not.toHaveBeenCalled();
    await act(async () => { button(partial, 'Reject').click(); });
    expect(onResolve).toHaveBeenCalledWith('rejected', undefined, undefined);

    const whole = await renderCard({ ...COMMAND_BLOCK, request: {
      ...COMMAND_BLOCK.request, tool_input_display: { kind: 'command', command },
    } }, onResolve, { controller: detailController() });
    expect(whole.querySelector('pre')?.textContent).toContain(command);
    await act(async () => { button(whole, 'Approve').click(); });
    expect(onResolve).toHaveBeenLastCalledWith('approved', undefined, undefined);
  });

  it('hides the action when the request carries no rule', async () => {
    const { approval_rule: _rule, ...request } = COMMAND_BLOCK.request;
    void _rule;
    const container = await renderCard({ ...COMMAND_BLOCK, request }, () => Promise.resolve());
    expect(container.querySelector('[data-approval-always-allow]')).toBeNull();
  });
});

function editBlock(id: string, before: string, after: string): ApprovalBlock {
  return {
    kind: 'approval',
    id,
    request: {
      approval_id: id,
      session_id: 'session_test',
      tool_call_id: `call-${id}`,
      tool_name: 'Edit',
      action: 'Editing C:/fixture/workshop/bench.md',
      tool_input_display: { kind: 'file_io', operation: 'edit', path: 'C:/fixture/workshop/bench.md', before, after },
      created_at: '2026-01-01T00:00:00.000Z',
      expires_at: '2026-01-02T00:00:00.000Z',
    },
    resolution: undefined,
  };
}

const diffRows = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>('[data-diff-tag]')]
  .map((row) => `${row.dataset['diffTag'] ?? ''}:${row.lastElementChild?.textContent ?? ''}`);

describe('ApprovalCard edit preview', () => {
  const before = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join('\n');
  const after = before.replace('line 5\n', 'LINE 5\n').replace('line 15\n', 'LINE 15\n');

  it('shows the removed and added lines of the edit, folded past 12 lines until expanded', async () => {
    const container = await renderCard(editBlock('approval-edit-1', before, after), () => Promise.resolve(),
      { controller: detailController() });
    expect(diffRows(container)).toHaveLength(12);
    expect(diffRows(container)).toEqual(expect.arrayContaining(['delete:line 5', 'insert:LINE 5']));
    expect(diffRows(container)).not.toContain('insert:LINE 15');
    // The title names the file; no second well repeats the path.
    expect(container.querySelector('[data-approval-path]')?.textContent).toBe('C:/fixture/workshop/bench.md');
    expect(container.querySelector('pre[aria-label="File"]')).toBeNull();

    const expand = container.querySelector<HTMLButtonElement>('[data-approval-change-expand]')!;
    expect(expand.textContent).toBe('Show all 16 lines');
    await act(async () => { click(expand); });
    expect(diffRows(container)).toHaveLength(16);
    expect(diffRows(container)).toEqual(expect.arrayContaining(['delete:line 15', 'insert:LINE 15']));
    expect(container.querySelector('[data-approval-change-expand]')).toBeNull();
  });

  it('shows no diff while the transport still holds part of the edit back', async () => {
    const cut: ContentRef = {
      source: { kind: 'interaction', id: 'approval-edit-2' },
      revision: 'r1',
      path: ['request', 'display', 'before'],
      kind: 'text',
      offset: 40,
      total: 2000,
    };
    const container = await renderCard(editBlock('approval-edit-2', before, after), () => Promise.resolve(),
      { controller: detailController([cut]) });
    expect(diffRows(container)).toEqual([]);
    expect(container.querySelector('[data-content-continuation]')).not.toBeNull();
  });

  it('shows "New file · N lines" above a new-file write preview, folded past 8 lines until expanded', async () => {
    const writeLines = Array.from({ length: 12 }, (_, index) => `export const v${index + 1} = ${index + 1};`).join('\n');
    const writeBlock: ApprovalBlock = {
      kind: 'approval',
      id: 'approval-write-1',
      request: {
        approval_id: 'approval-write-1',
        session_id: 'session_test',
        tool_call_id: 'call-write-1',
        tool_name: 'Write',
        action: 'Writing C:/fixture/workshop/newFile.ts',
        tool_input_display: { kind: 'file_io', operation: 'write', path: 'C:/fixture/workshop/newFile.ts', content: `${writeLines}\n` },
        created_at: '2026-01-01T00:00:00.000Z',
        expires_at: '2026-01-02T00:00:00.000Z',
      },
      resolution: undefined,
    };
    const container = await renderCard(writeBlock, () => Promise.resolve(), { controller: detailController() });
    expect(container.querySelector('[data-approval-new-file]')?.textContent).toBe('New file · 12 lines');
    const pre = container.querySelector('[data-approval-change="content"] pre')!;
    expect(pre.textContent?.split('\n')).toHaveLength(8);
    const expand = container.querySelector<HTMLButtonElement>('[data-approval-change-expand]')!;
    expect(expand.textContent).toBe('Show all 12 lines');
    await act(async () => { click(expand); });
    expect(pre.textContent?.split('\n')).toHaveLength(12);
    expect(container.querySelector('[data-approval-change-expand]')).toBeNull();
  });
});

function typeInto(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('ApprovalCard reject with a note', () => {
  const block = (id: string): ApprovalBlock => ({
    kind: 'approval',
    id,
    request: {
      approval_id: id,
      session_id: 'session_test',
      tool_call_id: `call-${id}`,
      tool_name: 'Bash',
      action: 'Run: npm install',
      tool_input_display: { kind: 'command', command: 'npm install' },
      created_at: '2026-01-01T00:00:00.000Z',
      expires_at: '2026-01-02T00:00:00.000Z',
    },
    resolution: undefined,
  });

  it('sends the rejection with the note as feedback', async () => {
    const calls: unknown[][] = [];
    const container = await renderCard(block('approval-note-1'), (...args: unknown[]) => {
      calls.push(args);
      return Promise.resolve();
    });
    expect(container.querySelector('[data-approval-note]')).toBeNull();
    await act(async () => { click(container.querySelector('[data-approval-reject-note]')!); });
    await act(async () => { typeInto(container.querySelector<HTMLInputElement>('[data-approval-note]')!, '  use pnpm instead  '); });
    await act(async () => { click(container.querySelector('[data-approval-reject-send]')!); });
    expect(calls).toEqual([['rejected', undefined, undefined, { feedback: 'use pnpm instead' }]]);
  });

  it('sends a plain rejection when the note is left empty', async () => {
    const calls: unknown[][] = [];
    const container = await renderCard(block('approval-note-2'), (...args: unknown[]) => {
      calls.push(args);
      return Promise.resolve();
    });
    await act(async () => { click(container.querySelector('[data-approval-reject-note]')!); });
    await act(async () => { typeInto(container.querySelector<HTMLInputElement>('[data-approval-note]')!, '   '); });
    await act(async () => { click(container.querySelector('[data-approval-reject-send]')!); });
    expect(calls).toEqual([['rejected', undefined, undefined]]);
  });
});

describe('ApprovalCard Auto mode explanation', () => {
  afterEach(() => { localStorage.clear(); });

  it('explains Auto mode on the first approval, then never again on this device', async () => {
    const first = await renderCard(editBlock('approval-auto-1', 'a', 'b'), () => Promise.resolve(), { permissionMode: 'auto' });
    expect(first.querySelector('[data-auto-explain]')?.textContent).toContain('This is Auto mode');
    await act(async () => { click(first.querySelector('[data-auto-explain-ok]')!); });
    expect(first.querySelector('[data-auto-explain]')).toBeNull();

    const next = await renderCard(editBlock('approval-auto-2', 'a', 'b'), () => Promise.resolve(), { permissionMode: 'auto' });
    expect(next.querySelector('[data-auto-explain]')).toBeNull();
  });

  it('switches this session to asking at every step and offers the Settings follow-up once', async () => {
    const onAskEveryStep = vi.fn();
    const container = await renderCard(editBlock('approval-auto-3', 'a', 'b'), () => Promise.resolve(),
      { permissionMode: 'auto', onAskEveryStep });
    await act(async () => { click(container.querySelector('[data-auto-explain-manual]')!); });
    expect(onAskEveryStep).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-auto-explain]')).toBeNull();
    const followUp = container.querySelector('[data-auto-explain-future]');
    expect(followUp?.textContent).toContain('Use this for new conversations too');
    const link = followUp?.querySelector('a');
    expect(link?.textContent).toBe('Settings');
    expect(link?.getAttribute('href')).toBe('/settings/permissions#st-card-permission-defaults');

    const next = await renderCard(editBlock('approval-auto-4', 'a', 'b'), () => Promise.resolve(),
      { permissionMode: 'auto', onAskEveryStep });
    expect(next.querySelector('[data-auto-explain]')).toBeNull();
    expect(next.querySelector('[data-auto-explain-future]')).toBeNull();
  });

  it('says nothing about Auto mode in the other modes', async () => {
    for (const mode of ['manual', 'review', 'yolo'] as const) {
      const container = await renderCard(editBlock(`approval-mode-${mode}`, 'a', 'b'), () => Promise.resolve(), { permissionMode: mode });
      expect(container.querySelector('[data-auto-explain]')).toBeNull();
    }
  });
});

describe('QuestionCard', () => {
  function questionBlock(items: QuestionItem[]): QuestionBlock {
    return {
      kind: 'question',
      id: 'question-1',
      request: {
        question_id: 'question-1',
        session_id: 'session_test',
        questions: items,
        created_at: '2026-01-01T00:00:00.000Z',
      },
      outcome: undefined,
    };
  }

  const TWO_OPTIONS = [
    { id: 'opt-a', label: 'Option A' },
    { id: 'opt-b', label: 'Option B' },
  ];

  async function renderQuestion(
    block: QuestionBlock,
    onAnswer: (answers: Record<string, QuestionAnswer>) => Promise<void>,
  ): Promise<HTMLDivElement> {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    containers.push(container);
    await act(async () => {
      flushSync(() => {
        root.render(
          <MemoryRouter>
            <I18nProvider>
              <QuestionCard block={block} onAnswer={onAnswer} onDismiss={() => Promise.resolve()} />
            </I18nProvider>
          </MemoryRouter>,
        );
      });
    });
    return container;
  }

  function optionButton(container: HTMLDivElement, label: string): HTMLButtonElement {
    return [...container.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')].find(
      (button) => button.textContent?.includes(label),
    )!;
  }

  function submitButton(container: HTMLDivElement): HTMLButtonElement {
    return [...container.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent === 'Submit',
    )!;
  }

  function otherInput(container: HTMLDivElement): HTMLInputElement {
    return container.querySelector<HTMLInputElement>('input[aria-label="Other"]')!;
  }

  function typeInto(input: HTMLInputElement, value: string): void {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  describe('before the whole question is loaded', () => {
    const cutRef = (id: string): ContentRef => ({
      source: { kind: 'interaction', id },
      revision: 'r1',
      path: ['request', 'questions', 0, 'body'],
      kind: 'text',
      offset: 100,
      total: 20_000,
    });
    async function mountQuestion(
      block: QuestionBlock,
      controller: SessionController | undefined,
      withProvider = true,
    ): Promise<{ container: HTMLDivElement; rerender: (next: SessionController | undefined) => Promise<void>; onAnswer: ReturnType<typeof vi.fn> }> {
      const container = document.createElement('div');
      document.body.append(container);
      const root = createRoot(container);
      roots.push(root);
      containers.push(container);
      const onAnswer = vi.fn(async () => {});
      const rerender = async (next: SessionController | undefined) => {
        const card = <QuestionCard block={block} onAnswer={onAnswer} onDismiss={async () => {}} />;
        await act(async () => {
          root.render(
            <I18nProvider>
              {withProvider
                ? <TranscriptDetailProvider controller={next} load={async () => false} loads={{}} sessionId="session_test" agentId="main">{card}</TranscriptDetailProvider>
                : card}
            </I18nProvider>,
          );
        });
      };
      await rerender(controller);
      return { container, rerender, onAnswer };
    }
    const items: QuestionItem[] = [{ id: 'q1', question: 'Pick an option', options: TWO_OPTIONS }];

    it('hides the choices and keeps Submit off until the full question is read, then answers', async () => {
      const block = questionBlock(items);
      const { container, rerender, onAnswer } = await mountQuestion(block, detailController([cutRef(block.request.question_id)]));
      expect(container.querySelector('[data-content-continuation]')).not.toBeNull();
      expect(container.querySelector('button[aria-pressed]')).toBeNull();
      expect(submitButton(container).disabled).toBe(true);
      expect(container.querySelector<HTMLButtonElement>('[data-question-dismiss]')?.disabled).toBe(false);

      await rerender(detailController([]));
      expect(container.querySelector('[data-content-continuation]')).toBeNull();
      expect(submitButton(container).disabled).toBe(true);
      await act(async () => { optionButton(container, 'Option A').click(); });
      expect(submitButton(container).disabled).toBe(false);
      await act(async () => { submitButton(container).click(); });
      expect(onAnswer).toHaveBeenCalledWith({ q1: { kind: 'single', option_id: 'opt-a' } });
    });

    it('reads the refs from the agent that asked when a child owns the question', async () => {
      const block = { ...questionBlock(items), originAgentId: 'agent_child' } as QuestionBlock;
      const contentRefsFor = vi.fn((..._args: unknown[]) => [] as readonly ContentRef[]);
      const controller = detailController([], { contentRefsFor });
      const { container } = await mountQuestion(block, controller);
      expect(contentRefsFor).toHaveBeenCalledWith('agent_child', expect.objectContaining({ kind: 'interaction', id: block.request.question_id }));
      expect(container.querySelector('button[aria-pressed]')).not.toBeNull();
    });

    it('shows a plain load failure with Dismiss still available when the question arrives with no items', async () => {
      const { container } = await mountQuestion(questionBlock([]), detailController([]));
      expect(container.querySelector('[role="alert"]')?.textContent).toBe('The question could not be loaded.');
      expect(container.querySelector('button[aria-pressed]')).toBeNull();
      expect(submitButton(container).disabled).toBe(true);
      expect(container.querySelector<HTMLButtonElement>('[data-question-dismiss]')?.disabled).toBe(false);
    });

    it('says a question beyond the read limit cannot be answered here and offers Dismiss', async () => {
      const block = questionBlock(items);
      const controller = detailController([cutRef(block.request.question_id)], { isContentRange: () => true });
      const { container } = await mountQuestion(block, controller);
      expect(container.querySelector('[role="alert"]')?.textContent).toContain('too long to load');
      expect(container.querySelector('[data-content-continuation]')).toBeNull();
      expect(submitButton(container).disabled).toBe(true);
      expect(container.querySelector<HTMLButtonElement>('[data-question-dismiss]')?.disabled).toBe(false);
    });
  });

  it('sends once on rapid clicks and retains the selection after a recoverable failure', async () => {
    let reject!: (error: Error) => void;
    const onAnswer = vi.fn().mockImplementationOnce(() => new Promise<void>((_resolve, fail) => { reject = fail; })).mockResolvedValueOnce(undefined);
    const container = await renderQuestion(questionBlock([{ id: 'q1', question: 'Pick one', options: TWO_OPTIONS }]), onAnswer);
    await act(async () => { optionButton(container, 'Option A').click(); });
    const submit = submitButton(container);
    await act(async () => {
      submit.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      submit.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onAnswer).toHaveBeenCalledOnce();
    expect(onAnswer).toHaveBeenCalledWith({ q1: { kind: 'single', option_id: 'opt-a' } });
    await act(async () => { reject(new Error('Connection lost')); });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Connection lost');
    expect(optionButton(container, 'Option A').getAttribute('aria-pressed')).toBe('true');
    await act(async () => { submitButton(container).click(); });
    expect(onAnswer).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('Sent to Kiki');
  });

  it('resets selection and ignores a late response when the tray moves to another question', async () => {
    let resolve!: () => void;
    const onAnswer = vi.fn(() => new Promise<void>((done) => { resolve = done; }));
    const first = questionBlock([{ id: 'q1', question: 'Pick one', options: TWO_OPTIONS }]);
    const container = await renderQuestion(first, onAnswer);
    const root = roots.at(-1)!;
    await act(async () => { optionButton(container, 'Option A').click(); });
    await act(async () => { submitButton(container).click(); });
    const second = { ...first, id: 'question-2', request: { ...first.request, question_id: 'question-2' } };
    await act(async () => { root.render(<MemoryRouter><I18nProvider><QuestionCard block={second} onAnswer={onAnswer} onDismiss={async () => {}} /></I18nProvider></MemoryRouter>); });
    expect(optionButton(container, 'Option A').getAttribute('aria-pressed')).toBe('false');
    expect(submitButton(container).disabled).toBe(true);
    await act(async () => { resolve(); });
    expect(container.textContent).not.toContain('Sent to Kiki');
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('renders a system cancellation with its actual reason instead of answer controls', async () => {
    const block = questionBlock([{ id: 'q1', question: 'Pick one', options: TWO_OPTIONS }]);
    const container = await renderQuestion({ ...block, outcome: { kind: 'cancelled', at: '', reason: 'no_consumer' } }, vi.fn());
    expect(container.textContent).toContain('Question cancelled');
    expect(container.querySelector('button[aria-pressed]')).toBeNull();
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-activity-toggle]')!.click(); });
    expect(container.textContent).toContain('client disconnected');
    expect(container.textContent).not.toContain('Question dismissed');
  });

  it('shows expiry only from terminal lifecycle state, never from 30 seconds of pending time', async () => {
    const transcript = new AgentTranscript('main');
    const createdAt = '2026-01-01T00:00:00.000Z';
    const onAnswer = vi.fn(() => Promise.resolve());
    const onDismiss = vi.fn(() => Promise.resolve());
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(createdAt));
    let view = createViewState('session_test');
    const project = (state: InteractionState): QuestionBlock => {
      transcript.apply([{ op: 'interaction.upsert', interaction: {
        interactionId: 'question-lifecycle', interactionKind: 'question', state,
        request: { created_at: createdAt, questions: [{ id: 'q1', question: 'Pick one', options: TWO_OPTIONS }] },
      } }]);
      view = projectAgentTranscriptView(view, 'main', transcript.snapshot());
      const block = view.blocks.find((entry): entry is QuestionBlock => entry.kind === 'question');
      if (block === undefined) throw new Error('Expected a projected question card');
      return block;
    };
    try {
      const container = await renderQuestion(project('pending'), onAnswer);
      const root = roots.at(-1)!;
      const render = async (block: QuestionBlock) => {
        await act(async () => {
          flushSync(() => { root.render(<I18nProvider><QuestionCard block={block} onAnswer={onAnswer} onDismiss={onDismiss} /></I18nProvider>); });
        });
      };
      for (const elapsed of [29_999, 30_001, 120_000]) {
        clock.mockReturnValue(Date.parse(createdAt) + elapsed);
        await render(project('pending'));
        expect(container.querySelector('[data-question-history]')).toBeNull();
        expect(optionButton(container, 'Option A')).toBeDefined();
        expect(container.textContent).not.toContain('Question expired');
      }
      await render(project('answered'));
      expect(container.textContent).toContain('Question answered');
      expect(container.textContent).not.toContain('Question expired');
      await render(project('dismissed'));
      expect(container.textContent).toContain('Question dismissed');
      expect(container.textContent).not.toContain('Question expired');
      await render(project('cancelled'));
      expect(container.querySelector('[data-question-history] [data-activity-toggle]')?.textContent).toContain('Question expired');
      expect(container.querySelector('[data-question-history] [aria-expanded="false"]')).not.toBeNull();
      expect(container.querySelector('button[aria-pressed]')).toBeNull();
      expect(onAnswer).not.toHaveBeenCalled();
      expect(onDismiss).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it('always renders the Other input, even without allow_other', async () => {
    const container = await renderQuestion(
      questionBlock([{ id: 'q1', question: 'Pick one', options: TWO_OPTIONS }]),
      () => Promise.resolve(),
    );
    expect(otherInput(container)).not.toBeNull();
  });

  it('multi-selects options on a single-choice item and submits kind multi', async () => {
    const answered: Record<string, QuestionAnswer>[] = [];
    const container = await renderQuestion(
      questionBlock([{ id: 'q1', question: 'Pick one', options: TWO_OPTIONS }]),
      (answers) => { answered.push(answers); return Promise.resolve(); },
    );
    await act(async () => {
      flushSync(() => { click(optionButton(container, 'Option A')); });
    });
    await act(async () => {
      flushSync(() => { click(optionButton(container, 'Option B')); });
    });
    expect(optionButton(container, 'Option A').getAttribute('aria-pressed')).toBe('true');
    expect(optionButton(container, 'Option B').getAttribute('aria-pressed')).toBe('true');
    await act(async () => {
      flushSync(() => { click(submitButton(container)); });
    });
    expect(answered).toEqual([{ q1: { kind: 'multi', option_ids: ['opt-a', 'opt-b'] } }]);
  });

  it('combines checked options with a note into multi_with_other', async () => {
    const answered: Record<string, QuestionAnswer>[] = [];
    const container = await renderQuestion(
      questionBlock([{ id: 'q1', question: 'Pick', options: TWO_OPTIONS, multi_select: true }]),
      (answers) => { answered.push(answers); return Promise.resolve(); },
    );
    await act(async () => {
      flushSync(() => { click(optionButton(container, 'Option A')); });
    });
    await act(async () => {
      flushSync(() => { typeInto(otherInput(container), '  with a twist  '); });
    });
    await act(async () => {
      flushSync(() => { click(submitButton(container)); });
    });
    expect(answered).toEqual([
      { q1: { kind: 'multi_with_other', option_ids: ['opt-a'], other_text: 'with a twist' } },
    ]);
  });

  it('submits an other-only answer with zero options selected', async () => {
    const answered: Record<string, QuestionAnswer>[] = [];
    const container = await renderQuestion(
      questionBlock([{ id: 'q1', question: 'Pick', options: TWO_OPTIONS }]),
      (answers) => { answered.push(answers); return Promise.resolve(); },
    );
    await act(async () => {
      flushSync(() => { typeInto(otherInput(container), 'none of these'); });
    });
    expect(submitButton(container).disabled).toBe(false);
    await act(async () => {
      flushSync(() => { click(submitButton(container)); });
    });
    expect(answered).toEqual([{ q1: { kind: 'other', text: 'none of these' } }]);
  });

  it('keeps submit disabled while every item is unanswered', async () => {
    const onAnswer = vi.fn(() => Promise.resolve());
    const container = await renderQuestion(
      questionBlock([{ id: 'q1', question: 'Pick', options: TWO_OPTIONS }]),
      onAnswer,
    );
    const submit = submitButton(container);
    expect(submit.disabled).toBe(true);
    expect(container.textContent).toContain('still unanswered');
    await act(async () => {
      flushSync(() => { click(submit); });
    });
    expect(onAnswer).not.toHaveBeenCalled();
  });
});

describe('InteractionRecord (tray placement)', () => {
  it('renders one line with the subject and a Review action that reports the wire id', async () => {
    const onReview = vi.fn();
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    containers.push(container);
    await act(async () => {
      flushSync(() => {
        root.render(
          <I18nProvider>
            <InteractionRecord block={approvalBlock(undefined)} originName="helper" onReview={onReview} />
          </I18nProvider>,
        );
      });
    });
    const record = container.querySelector('[data-interaction-record="approval-ext-1"]');
    expect(record?.textContent).toContain('helper · grok__bash · Run shell command');
    expect(record?.textContent).toContain('Awaiting approval');
    // No decision controls in the timeline — the tray owns them.
    expect(container.textContent).not.toContain('Approve');
    const review = container.querySelector<HTMLButtonElement>('button[aria-label="Review this request above the composer"]');
    expect(review).not.toBeNull();
    await act(async () => { flushSync(() => { click(review!); }); });
    expect(onReview).toHaveBeenCalledTimes(1);
  });
});

describe('Antigravity security warning & external subagent polish', () => {
  it('extracts and renders per-option security warning from _meta["agy.security.warning"] and changes without raw JSON clutter', async () => {
    const parsed = externalPermissionFromDisplay({
      kind: 'external_permission',
      summary: 'Antigravity wants to run a shell command',
      options: [
        {
          id: 'allow-always',
          label: 'Allow always',
          kind: 'allow_always',
          _meta: { 'agy.security.warning': 'Grants persistent command execution in this workspace.' },
          changes: [{ kind: 'security_warning', message: 'Duplicate warning filtered from raw changes' }],
        },
        {
          id: 'allow-once',
          label: 'Allow once',
          kind: 'allow_once',
        },
      ],
    });
    if (parsed?.ok !== true) throw new Error('expected ok');
    expect(parsed.display.options[0]?.securityWarning).toBe('Grants persistent command execution in this workspace.');
    expect(parsed.display.options[0]?.changes).toEqual([]);

    const onResolve = vi.fn(() => Promise.resolve());
    const container = await renderCard(
      approvalBlock({
        kind: 'external_permission',
        summary: 'Antigravity wants to run a shell command',
        options: [
          {
            id: 'allow-always',
            label: 'Allow always',
            kind: 'allow_always',
            _meta: { 'agy.security.warning': 'Grants persistent command execution in this workspace.' },
          },
          { id: 'allow-once', label: 'Allow once', kind: 'allow_once' },
        ],
      }),
      onResolve,
    );
    const warning = container.querySelector('[data-external-option-warning="allow-always"]');
    expect(warning?.textContent).toContain('Grants persistent command execution in this workspace.');
    expect(container.querySelector('[data-external-option-warning="allow-once"]')).toBeNull();
  });

  it('extracts Antigravity invoke_subagent role, prompt, and latest step', () => {
    const info = extractExternalSubagentSnapshot({
      kind: 'tool',
      id: 'tool-1',
      toolCallId: 'external:agy:sub-1',
      name: 'invoke_subagent',
      status: 'running',
      args: { role: 'researcher', prompt: 'Inspect ACP quota schema' },
      argsText: '',
      description: undefined,
      isError: false,
      durationMs: undefined,
      progressText: undefined,
      output: { kind: 'external_tool_output', rawOutput: { status: 'running', latestStep: 'Reading antigravityQuota.ts' } },
      display: undefined,
    });
    expect(info).toEqual({
      role: 'researcher',
      prompt: 'Inspect ACP quota schema',
      latestStep: 'Reading antigravityQuota.ts',
      status: 'running',
      children: [],
      incomplete: undefined,
    });
    expect(extractExternalSubagentSnapshot({
      kind: 'tool',
      id: 'tool-2',
      toolCallId: 'native:1',
      name: 'Read',
      status: 'done',
      args: { path: 'a.ts' },
      argsText: '',
      description: undefined,
      isError: false,
      durationMs: undefined,
      progressText: undefined,
      output: undefined,
      display: undefined,
    })).toBeUndefined();
  });
});
