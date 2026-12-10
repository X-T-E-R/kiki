// @vitest-environment jsdom

import { act } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TurnTailInfo, UserBlock } from '@kiki/session-core/session';
import { I18nProvider } from '../../i18n';
import { sanitizeDisplayTitle } from '../../lib/threadTitles';

import {
  buildDiagnosticClipboardText,
  classifyDiagnosticCategory,
  decodeFullDiagnostic,
} from '../agent-panel/failureText';

import { SubagentEndedRow } from './FoldRows';
import { ModelDisplayProvider } from './ModelDisplayContext';
import { PromptOutcomeLine } from './PromptOutcome';
import { TimelineErrorCallout } from './TimelineErrorCallout';
import { TurnFootnote } from './TurnFootnote';
import { canFaithfullyRetryUserBlock, TurnTailSurface } from './TurnTailSurface';

const roots: Root[] = [];

function mount(node: React.ReactNode): HTMLDivElement {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    flushSync(() => {
      root.render(<I18nProvider>{node}</I18nProvider>);
    });
  });
  return container;
}

beforeEach(() => {
  localStorage.setItem('kiki.locale', 'zh');
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop()!;
    act(() => {
      flushSync(() => {
        root.unmount();
      });
    });
  }
  document.body.innerHTML = '';
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('0.6.1 failureText & TimelineErrorCallout (Release Gate 2)', () => {
  it('decodes gateway capacity error, double-encoded JSON, validation arrays, and never misclassifies Request ID digits', () => {
    const gatewayRaw = 'Upstream error: gateway_stream_terminal_error: No capacity available for model model-pro-20260401';
    const decoded = decodeFullDiagnostic(gatewayRaw);
    expect(decoded.category).toBe('capacity');
    expect(decoded.decodedMessage).toContain('No capacity available for model model-pro-20260401');

    const reqIdOnly = 'Unknown failure (request_id: req_401_403_429_503_abc)';
    expect(classifyDiagnosticCategory({ message: reqIdOnly })).toBe('unknown');

    const doubleEncoded = JSON.stringify(JSON.stringify({
      error: {
        code: 'validation_error',
        request_id: 'req_9876543210_verylongunbrokenidentifier',
        details: [
          { path: 'messages[0]', message: 'First issue detail' },
          { path: 'tools[2]', message: 'Second issue detail' },
        ],
      },
    }));
    const parsedDouble = decodeFullDiagnostic(doubleEncoded);
    expect(parsedDouble.decodedMessage).toContain('First issue detail');
    expect(parsedDouble.decodedMessage).toContain('Second issue detail');
    expect(parsedDouble.requestId).toBe('req_9876543210_verylongunbrokenidentifier');
    expect(parsedDouble.hasDistinctRaw).toBe(true);
  });

  it('copies the complete diagnostic identically when Details are closed vs open and when superseded', async () => {
    const writes: string[] = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn(async (text: string) => {
          writes.push(text);
        }),
      },
    });

    const rawMessage = 'Upstream error: gateway_stream_terminal_error: No capacity available for model model-pro';
    const rawDetails = JSON.stringify({
      error: {
        type: 'gateway_stream_terminal_error',
        message: 'No capacity available for model model-pro',
        request_id: 'req_cap_001',
        status: 503,
      },
    });
    const expectedClipboard = buildDiagnosticClipboardText(decodeFullDiagnostic(rawMessage, rawDetails));

    const onSwitch = vi.fn();
    const container = mount(
      <TimelineErrorCallout
        incidentId="inc-cap-1"
        message={rawMessage}
        errorDetails={rawDetails}
        createdAt="2026-11-25T00:00:00Z"
        actions={[{ id: 'switch', label: '切换模型', onClick: onSwitch, primary: true }]}
      />,
    );

    expect(container.querySelector('[data-error-title]')?.textContent).toBe('模型容量暂时不足');
    const msgEl = container.querySelector('[data-error-message]')!;
    expect(msgEl.textContent).toContain('No capacity available for model model-pro');
    expect(msgEl.className).not.toContain('truncate');
    expect(msgEl.className).not.toContain('line-clamp');

    const copyBtn = container.querySelector<HTMLButtonElement>('[data-copy-state]')!;
    expect(copyBtn.textContent).toContain('复制');
    await act(async () => {
      copyBtn.click();
    });
    expect(writes[0]).toBe(expectedClipboard);
    expect(writes[0]).toContain('req_cap_001');

    const rawToggle = container.querySelector<HTMLButtonElement>('[data-error-raw-toggle]')!;
    expect(rawToggle.getAttribute('aria-expanded')).toBe('false');
    await act(async () => {
      rawToggle.click();
    });
    expect(container.querySelector('[data-error-raw-details]')?.textContent).toContain('req_cap_001');
    await act(async () => {
      copyBtn.click();
    });
    expect(writes[1]).toBe(writes[0]);

    const supContainer = mount(
      <TimelineErrorCallout
        incidentId="inc-cap-sup"
        message={rawMessage}
        errorDetails={rawDetails}
        superseded
        actions={[{ id: 'switch', label: '切换模型', onClick: onSwitch, primary: true }]}
      />,
    );
    expect(supContainer.querySelector('[data-error-superseded="true"]')).not.toBeNull();
    expect(supContainer.querySelector('[data-error-action="switch"]')).toBeNull();
    const supCopy = supContainer.querySelector<HTMLButtonElement>('[data-copy-state]')!;
    await act(async () => {
      supCopy.click();
    });
    expect(writes[2]).toBe(expectedClipboard);
    const expandBtn = supContainer.querySelector<HTMLButtonElement>('[data-error-expand]')!;
    await act(async () => {
      expandBtn.click();
    });
    expect(supContainer.querySelector('[data-error-message]')?.textContent).toContain('No capacity available');
  });

  it('handles clipboard denial without falsely showing copied state', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn(async () => {
          throw new Error('Permission denied');
        }),
      },
    });
    const container = mount(
      <TimelineErrorCallout incidentId="inc-deny" message="Connection reset by peer" />,
    );
    const copyBtn = container.querySelector<HTMLButtonElement>('[data-copy-state]')!;
    await act(async () => {
      copyBtn.click();
    });
    expect(copyBtn.dataset['copyState']).not.toBe('copied');
    expect(container.querySelector('[data-error-message]')?.className).toContain('select-text');
  });

  it('humanizes thinking-only APIEmptyResponseError and Turn ended steer outcomes while hiding generic internal codes from main view', async () => {
    const rawThinkingMsg = 'The API returned a response containing only thinking content without any text or tool calls. This usually indicates the stream was interrupted or the output token budget was exhausted during reasoning. Provider stop details: finishReason=truncated, rawFinishReason=max_tokens. Provider: anthropic, model: gemini-4-carbon';
    const rawThinkingDetails = JSON.stringify({
      code: 'provider.api_error',
      name: 'APIEmptyResponseError',
      message: rawThinkingMsg,
    });
    const container = mount(
      <TimelineErrorCallout
        incidentId="inc-thinking-trunc"
        message={rawThinkingMsg}
        errorDetails={rawThinkingDetails}
        actions={[{ id: 'continue', label: '继续', onClick: () => undefined, primary: true }]}
      />,
    );
    expect(container.querySelector('[data-timeline-error-callout]')?.className).not.toContain('border-l-2');
    expect(container.querySelector('[data-error-title]')?.textContent).toBe('思考阶段未完成正文输出');
    expect(container.querySelector('[data-error-message]')?.textContent).toContain('模型在思考阶段耗尽了单次输出上限');
    expect(container.querySelector('[data-error-meta]')).toBeNull();
    const rawToggle = container.querySelector<HTMLButtonElement>('[data-error-raw-toggle]')!;
    await act(async () => {
      rawToggle.click();
    });
    expect(container.querySelector('[data-error-raw-details]')?.textContent).toContain('rawFinishReason=max_tokens');

    const steerEnded = mount(
      <TimelineErrorCallout
        incidentId="inc-steer-ended"
        title="发送失败"
        message="Turn ended"
        errorDetails={JSON.stringify({ code: 'internal', message: 'Turn ended', name: 'AbortError' })}
      />,
    );
    expect(steerEnded.querySelector('[data-error-message]')?.textContent).toContain('上一轮在插入前刚好结束');
    expect(steerEnded.querySelector('[data-error-meta]')).toBeNull();
  });

  it('suppresses title/body synonym stutter, omits useless Copy on bare failures, keeps body-less active callout single-row, and renders superseded rows borderless', () => {
    const onOpenProcess = vi.fn();
    const bareActive = mount(
      <TimelineErrorCallout
        incidentId="inc-bare-active"
        message="轮次失败"
        actions={[{ id: 'open-process', label: '查看过程', onClick: onOpenProcess, navigation: true }]}
      />,
    );
    expect(bareActive.querySelector('[data-error-title]')?.textContent).toBe('本轮失败');
    expect(bareActive.querySelector('[data-error-message]')).toBeNull();
    expect(bareActive.querySelector('[data-copy-state]')).toBeNull();
    expect(bareActive.querySelector('[data-error-action="open-process"]')?.textContent).toBe('查看过程');

    const bareSuperseded = mount(
      <TimelineErrorCallout
        incidentId="inc-bare-sup"
        message="轮次失败"
        superseded
        actions={[{ id: 'open-process', label: '查看过程', onClick: onOpenProcess, navigation: true }]}
      />,
    );
    const bareSupRoot = bareSuperseded.querySelector<HTMLElement>('[data-timeline-error-callout="inc-bare-sup"]')!;
    expect(bareSupRoot.dataset['errorSuperseded']).toBe('true');
    expect(bareSupRoot.className).not.toContain('border');
    expect(bareSupRoot.className).not.toContain('bg-surface-subtle');
    expect(bareSuperseded.querySelector('[data-copy-state]')).toBeNull();
    expect(bareSuperseded.querySelector('[data-error-expand]')).toBeNull();
    expect(bareSuperseded.querySelector('[data-error-action="open-process"]')?.textContent).toBe('查看过程');

    const detailedSuperseded = mount(
      <TimelineErrorCallout
        incidentId="inc-detail-sup"
        message="轮次失败: Upstream 502 Bad Gateway (request_id: req_502_clean)"
        superseded
        actions={[{ id: 'open-process', label: '查看过程', onClick: onOpenProcess, navigation: true }]}
      />,
    );
    const detailRoot = detailedSuperseded.querySelector<HTMLElement>('[data-timeline-error-callout="inc-detail-sup"]')!;
    expect(detailRoot.className).not.toContain('border');
    expect(detailedSuperseded.querySelector('[data-error-summary]')?.textContent).toContain('Upstream 502 Bad Gateway');
    expect(detailedSuperseded.querySelector('[data-error-summary]')?.textContent).not.toContain('轮次失败:');
    expect(detailedSuperseded.querySelector('[data-copy-state]')).not.toBeNull();
    const expandBtn = detailedSuperseded.querySelector<HTMLButtonElement>('[data-error-expand]')!;
    act(() => { expandBtn.click(); });
    expect(detailedSuperseded.querySelector('[data-error-message]')?.textContent).toContain('Upstream 502 Bad Gateway');
    expect(detailedSuperseded.querySelector('[data-error-meta]')?.textContent).toContain('req_502_clean');
  });
});

describe('0.6.1 TurnFootnote & TurnTailSurface (Release Gate 3)', () => {
  it('renders all 4 timing facts inside centered horizontal hairline rules', () => {
    const tail: TurnTailInfo = {
      turnId: 't1',
      state: 'completed',
      endedAt: new Date(Date.now() - 60_000).toISOString(),
      durationMs: 136_000,
      ttftMs: 29_000,
      usage: undefined,
      tokensPerSecond: 10.2,
    };
    const container = mount(<TurnFootnote tail={tail} />);
    const text = container.querySelector('[data-turn-footnote]')?.textContent ?? '';
    expect(text).toContain('用时 2分16秒');
    expect(text).toContain('首 token 29 秒');
    expect(text).toContain('10 token/秒');
    expect(container.querySelector('[data-turn-tail-rule="left"]')).not.toBeNull();
    expect(container.querySelector('[data-turn-tail-rule="right"]')).not.toBeNull();
  });

  it('does not extract bare integer exit codes as API error codes', () => {
    const diag = decodeFullDiagnostic(
      'Restore @nb-corp/nb-im package and run full nb-hub pnpm check suite · 退出码 1',
      'Command: pnpm check\nExit code: 1.',
    );
    expect(diag.code).toBeUndefined();
  });

  it('shows ONE recovery callout for completed + 6 recoverable tasks, and footnote ONLY for stale zero counts', () => {
    const tail: TurnTailInfo = {
      turnId: 't1',
      state: 'completed',
      endedAt: '2026-11-25T00:00:00Z',
      durationMs: 136_000,
      ttftMs: 29_000,
      usage: undefined,
      tokensPerSecond: 10,
    };
    const onRecover = vi.fn();
    const withRealLoss = mount(
      <TurnTailSurface
        agentId="main"
        tail={tail}
        footnoteAttachedInline
        interruptedWork={{
          interrupted_at: '2026-11-25T00:00:00Z',
          lost_tasks: 6,
          targets: [{ agent_id: 'w1', kind: 'subagent', reason: 'lost_task', label: 'worker', lost_tasks: 6 }],
        }}
        onRecoverInterruption={onRecover}
      />,
    );
    expect(withRealLoss.querySelectorAll('[data-timeline-error-callout]')).toHaveLength(1);
    expect(withRealLoss.querySelector('[data-timeline-divider]')).toBeNull();
    expect(withRealLoss.querySelector('[data-interruption-recover]')?.textContent).toBe('继续执行');

    const withStaleEmpty = mount(
      <TurnTailSurface
        agentId="main"
        tail={tail}
        footnoteAttachedInline
        interruptedWork={{
          interrupted_at: '2026-11-25T00:00:00Z',
          lost_tasks: 0,
          interrupted_branches: 0,
        }}
        onRecoverInterruption={onRecover}
      />,
    );
    expect(withStaleEmpty.querySelector('[data-timeline-error-callout]')).toBeNull();
    expect(withStaleEmpty.textContent).toBe('');
  });
});

describe('0.6.1 shared timeline interactions', () => {
  it('F1: refuses attachment-stripping retry without userMessageId and falls back to draft restore', () => {
    const withMediaNoId: UserBlock = {
      kind: 'user',
      id: 'u-media',
      text: 'Inspect attached screenshot',
      createdAt: '2026-11-25T07:00:00.000Z',
      media: [{ kind: 'image', url: 'blob:1' } as NonNullable<UserBlock['media']>[number]],
    };
    expect(canFaithfullyRetryUserBlock(withMediaNoId, true)).toBe(false);
    expect(canFaithfullyRetryUserBlock({ ...withMediaNoId, userMessageId: 'msg-1' }, true)).toBe(true);
    expect(canFaithfullyRetryUserBlock({ ...withMediaNoId, userMessageId: 'msg-1' }, false)).toBe(false);

    const onRetryFailed = vi.fn();
    const onRestoreDraft = vi.fn();
    const container = mount(
      <TurnTailSurface
        agentId="main"
        tail={{
          turnId: 't-fail-media',
          state: 'failed',
          error: '503 service unavailable',
          endedAt: '2026-11-25T07:01:00.000Z',
          durationMs: undefined,
          ttftMs: undefined,
          usage: undefined,
          tokensPerSecond: undefined,
        }}
        failedTurnUserBlock={withMediaNoId}
        hasOriginalRetry
        hasDraftRestore
        onRetryFailed={onRetryFailed}
        onRestoreDraft={onRestoreDraft}
      />,
    );
    expect(container.querySelector('[data-turn-tail-retry-now]')).toBeNull();
    const restoreBtn = container.querySelector<HTMLButtonElement>('[data-turn-tail-retry]');
    expect(restoreBtn).not.toBeNull();
    act(() => {
      restoreBtn?.click();
    });
    expect(onRestoreDraft).toHaveBeenCalledTimes(1);
    expect(onRetryFailed).not.toHaveBeenCalled();
  });


  it('F5: SubagentEndedRow exposes keyboard/touch expandable exact qualified model ID with Copy', () => {
    const container = mount(
      <ModelDisplayProvider catalog={[]}>
        <SubagentEndedRow
          ending={{
            kind: 'subagent-ended',
            id: 'end-1',
            turnId: 't1',
            agentId: 'agent-child-1',
            outcome: 'completed',
            taskId: 'task-1',
            note: {
              kind: 'system',
              id: 'n-end-1',
              variant: 'task',
              text: '',
              createdAt: '2026-11-25T07:00:00.000Z',
            },
            dispatchOnPage: false,
          }}
          name="audit_worker"
          model="Model Fast"
          modelRawId="gateway/model-fast"
          summary={undefined}
          elapsed="12s"
          renderReceipt={(text) => <span>{text}</span>}
        />
      </ModelDisplayProvider>,
    );
    const toggle = container.querySelector<HTMLButtonElement>('[data-subagent-ended="agent-child-1"] button');
    expect(toggle).not.toBeNull();
    act(() => { toggle?.click(); });
    expect(container.querySelector('[data-subagent-model-raw]')?.textContent).toBe('gateway/model-fast');
    expect(container.querySelector('[data-subagent-model-details] [data-copy-state]')).not.toBeNull();
  });

  it('keeps restore-draft reachable on superseded undelivered PromptOutcome, clamps multi-line error traces, enforces <=1 primary button, and preserves human <Component> titles', () => {
    expect(sanitizeDisplayTitle('<Composer> layout fix')).toBe('<Composer> layout fix');
    expect(sanitizeDisplayTitle('<user_request>fix bug</user_request>')).toBeUndefined();
    expect(sanitizeDisplayTitle('<task-notification>done</task-notification>')).toBeUndefined();

    const onRetryUndelivered = vi.fn();
    const supersededOutcome = mount(
      <PromptOutcomeLine
        outcome={{ status: 'failed', delivered: false, error: 'WebSocket closed', at: '2026-11-25T07:00:00Z' }}
        superseded
        onRetry={onRetryUndelivered}
      />,
    );
    const retryBtn = supersededOutcome.querySelector<HTMLButtonElement>('[data-prompt-outcome-retry]');
    expect(retryBtn).not.toBeNull();
    act(() => { retryBtn?.click(); });
    expect(onRetryUndelivered).toHaveBeenCalledTimes(1);

    const multilineError = mount(
      <TimelineErrorCallout
        incidentId="inc-multiline"
        message={'Upstream failed\n  at Router.dispatch (router.ts:42)\n  at Server.handle (server.ts:91)\n  at Socket.onData (net.ts:12)'}
      />,
    );
    expect(multilineError.querySelector('[data-error-message]')?.className).toContain('line-clamp-2');
    const rawToggle = multilineError.querySelector<HTMLButtonElement>('[data-error-raw-toggle]');
    expect(rawToggle).not.toBeNull();
    act(() => { rawToggle?.click(); });
    expect(multilineError.querySelector('[data-error-raw-details]')?.textContent).toContain('Router.dispatch');

    const singlePrimaryTail = mount(
      <TurnTailSurface
        agentId="main"
        tail={{
          turnId: 't-cap',
          state: 'failed',
          error: 'No capacity available for model model-pro (503)',
          endedAt: '2026-11-25T07:05:00Z',
          durationMs: undefined,
          ttftMs: undefined,
          usage: undefined,
          tokensPerSecond: undefined,
        }}
        failedHasWork
        hasOriginalRetry
        onContinueFailed={() => undefined}
        onRetryFailed={() => undefined}
        onOpenModelPicker={() => undefined}
      />,
    );
    const actionBtns = [...singlePrimaryTail.querySelectorAll<HTMLButtonElement>('[data-error-actions] [data-error-action]')];
    const primaryBtns = actionBtns.filter((btn) => btn.className.includes('bg-ink/[0.06]'));
    expect(primaryBtns).toHaveLength(1);
    expect(primaryBtns[0]!.dataset['errorAction']).toBe('switch-model');
  });
});
