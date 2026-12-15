// @vitest-environment jsdom

import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { translate } from '@kiki/session-core/i18n';
import {
  createViewState,
  MAIN_AGENT_ID,
  type AssistantBlock,
  type SessionController,
  type SessionViewState,
  type UserBlock,
} from '@kiki/session-core/session';
import { ApiError } from '@kiki/session-core/transport';

import { browserHost, HostProvider } from '../../host';
import { I18nProvider } from '../../i18n';
import { clearToasts, getToasts } from '../../lib/toasts';
import { ConnectionScope, type ConnectionValue } from '../../state/connection';
import { composerInput, setComposerInputValue } from '../composerInputTestUtils';
import { EditUserRow } from '../message/EditUserRow';
import { clearAllMessageEditDraftsForTests } from '../message/editDraftStore';
import { Transcript } from '../Transcript';
import { TranscriptEditingProvider } from '../timeline/useTimelineRows';
import { TranscriptDetailProvider } from '../transcriptDetail';
import { useMessageRewritesWithClient } from './useMessageRewrites';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const STUB_CONNECTION = {
  connectionId: null,
  connectionSource: 'local',
  scopeId: 'local',
  localSpaceKey: 'local',
  localScopeId: 'local',
  spaceKey: 'local',
  client: {
    baseUrl: 'http://127.0.0.1:0',
    readingOptions: () => ({}),
    listSkills: async () => ({ items: [] }),
    listPlugins: async () => ({ plugins: [] }),
    listSessions: async () => ({ items: [] }),
  },
  localClient: null,
  meta: null,
} as unknown as ConnectionValue;

const USER_BLOCK: UserBlock = {
  kind: 'user',
  id: 'user-m1',
  userMessageId: 'msg-user-1',
  turnId: 't0',
  text: 'original question',
  createdAt: '2026-01-01T00:00:00.000Z',
};

const ASSISTANT_BLOCK: AssistantBlock = {
  kind: 'assistant',
  id: 'asst-m1',
  messageId: 'msg-asst-1',
  turnId: 't0',
  text: 'original answer',
  streaming: false,
  createdAt: '2026-01-01T00:00:01.000Z',
};

interface HarnessProps {
  readonly controller: SessionController;
  readonly state: SessionViewState;
  readonly initialEditing?: boolean;
  readonly sessionBusy?: boolean;
}

function BusyRewriteHarness({ controller, state, initialEditing = false, sessionBusy }: HarnessProps) {
  const [editing, setEditing] = useState(initialEditing);
  const { rowActions, rewriteConfirmDialog } = useMessageRewritesWithClient(
    controller,
    state.sessionId,
    MAIN_AGENT_ID,
    state,
    undefined,
    true,
    sessionBusy === undefined ? undefined : { sessionBusy },
  );
  return (
    <TranscriptDetailProvider sessionId={state.sessionId} agentId={MAIN_AGENT_ID} loads={{}}>
      <TranscriptEditingProvider
        register={() => () => {}}
        scopeKey={`${state.sessionId}\0${MAIN_AGENT_ID}`}
        tailSignature="u:user-m1:17|a:asst-m1"
        sessionCursor={state.cursor}
      >
        <div data-harness>
          <button
            type="button"
            data-trigger-edit
            disabled={rowActions?.disabled}
            onClick={() => { setEditing(true); }}
          >
            edit
          </button>
          <button
            type="button"
            data-trigger-regenerate
            disabled={rowActions?.disabled}
            onClick={() => { rowActions?.onRegenerate(ASSISTANT_BLOCK); }}
          >
            regenerate
          </button>
          {editing && rowActions !== undefined ? (
            <EditUserRow
              block={USER_BLOCK}
              rowActions={rowActions}
              onClose={() => { setEditing(false); }}
            />
          ) : null}
          {rewriteConfirmDialog}
        </div>
      </TranscriptEditingProvider>
    </TranscriptDetailProvider>
  );
}

describe('useMessageRewrites busy confirmation, draft preservation, and goal_paused notices', () => {
  let container: HTMLDivElement | undefined;
  let root: Root | undefined;
  let queryClient: QueryClient | undefined;

  afterEach(async () => {
    if (root !== undefined) {
      await act(async () => { root!.unmount(); });
      root = undefined;
    }
    queryClient?.clear();
    queryClient = undefined;
    container?.remove();
    container = undefined;
    clearToasts();
    clearAllMessageEditDraftsForTests();
  });

  async function renderHarness(props: HarnessProps) {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const currentRoot = root;
    const currentQueryClient = queryClient;
    await act(async () => {
      currentRoot.render(
        <MemoryRouter>
          <QueryClientProvider client={currentQueryClient}>
            <HostProvider host={browserHost}>
              <ConnectionScope value={STUB_CONNECTION}>
                <I18nProvider>
                  <BusyRewriteHarness {...props} />
                </I18nProvider>
              </ConnectionScope>
            </HostProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      );
    });
    return container;
  }

  function makeController(overrides?: Partial<Pick<SessionController, 'editMessage' | 'regenerateMessage'>>) {
    const editMessage = vi.fn().mockResolvedValue({
      prompt_id: 'p-edit',
      user_message_id: USER_BLOCK.userMessageId,
      status: 'running',
      content: [{ type: 'text', text: 'edited' }],
      created_at: '2026-01-01T00:00:02.000Z',
    });
    const regenerateMessage = vi.fn().mockResolvedValue({
      prompt_id: 'p-regen',
      user_message_id: USER_BLOCK.userMessageId,
      status: 'running',
      content: [{ type: 'text', text: USER_BLOCK.text }],
      created_at: '2026-01-01T00:00:02.000Z',
    });
    const controller = {
      editMessage,
      regenerateMessage,
      getPendingSteers: () => [],
      ...overrides,
    } as unknown as SessionController;
    return { controller, editMessage, regenerateMessage };
  }

  function makeState(overrides?: Partial<SessionViewState>): SessionViewState {
    return {
      ...createViewState('session-busy-test'),
      loaded: true,
      busy: true,
      cursor: { seq: 10, epoch: 'epoch-1' },
      blocks: [USER_BLOCK, ASSISTANT_BLOCK],
      ...overrides,
    };
  }

  it('keeps edit and regenerate enabled when busy, confirms before dispatching stop_active_work, and preserves draft on cancel', async () => {
    const { controller, editMessage } = makeController();
    const host = await renderHarness({ controller, state: makeState({ busy: true }) });

    const editTrigger = host.querySelector<HTMLButtonElement>('[data-trigger-edit]')!;
    const regenTrigger = host.querySelector<HTMLButtonElement>('[data-trigger-regenerate]')!;
    expect(editTrigger.disabled).toBe(false);
    expect(regenTrigger.disabled).toBe(false);

    await act(async () => { editTrigger.click(); });
    const editor = () => host.querySelector<HTMLElement>('[data-edit-editor]');
    expect(editor()).not.toBeNull();
    await act(async () => {
      setComposerInputValue(composerInput(editor()!), 'updated while busy');
    });

    const submit = () => host.querySelector<HTMLButtonElement>('[data-edit-submit]')!;
    await act(async () => { submit().click(); });

    const dialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain(translate('en', 'transcript.busyRewrite.consequenceTurn'));
    expect(dialog!.textContent).toContain(translate('en', 'transcript.busyRewrite.consequenceBackground'));
    expect(editMessage).not.toHaveBeenCalled();

    const cancelBtn = [...dialog!.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent === translate('en', 'common.cancel'),
    )!;
    await act(async () => { cancelBtn.click(); });

    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
    expect(editMessage).not.toHaveBeenCalled();
    expect(editor()).not.toBeNull();
    expect(composerInput(editor()!).value).toBe('updated while busy');
    expect(host.querySelector('[data-edit-error]')).toBeNull();

    await act(async () => { submit().click(); });
    const confirmBtn = document.body.querySelector<HTMLButtonElement>('[data-busy-rewrite-confirm="edit"]')!;
    expect(confirmBtn).not.toBeNull();
    await act(async () => { confirmBtn.click(); });

    expect(editMessage).toHaveBeenCalledTimes(1);
    expect(editMessage).toHaveBeenCalledWith(
      'msg-user-1',
      expect.objectContaining({
        agentId: MAIN_AGENT_ID,
        text: 'updated while busy',
        stopActiveWork: true,
      }),
    );
    expect(editor()).toBeNull();
  });

  it('sends idle edits directly without confirmation dialog or stopActiveWork', async () => {
    const { controller, editMessage } = makeController();
    const host = await renderHarness({
      controller,
      state: makeState({ busy: false }),
      initialEditing: true,
    });

    await act(async () => {
      setComposerInputValue(composerInput(host.querySelector('[data-edit-editor]')!), 'idle edit');
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-edit-submit]')!.click();
    });

    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
    expect(editMessage).toHaveBeenCalledTimes(1);
    expect(editMessage.mock.calls[0]![1]).not.toHaveProperty('stopActiveWork');
  });

  it('preserves the edit draft and displays the cleanup retry prompt on 40901 cleanup timeout', async () => {
    const editMessage = vi.fn().mockRejectedValue(
      new ApiError({
        code: 40901,
        msg: 'Session cleanup did not finish before deadline',
        data: null,
        details: {
          reason: 'active_turn',
          cleanup: true,
        },
      }),
    );
    const { controller } = makeController({ editMessage });
    const host = await renderHarness({
      controller,
      state: makeState({ busy: true }),
      initialEditing: true,
    });

    await act(async () => {
      setComposerInputValue(composerInput(host.querySelector('[data-edit-editor]')!), 'precious draft text');
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-edit-submit]')!.click();
    });
    const confirmBtn = document.body.querySelector<HTMLButtonElement>('[data-busy-rewrite-confirm="edit"]')!;
    await act(async () => { confirmBtn.click(); });

    const editor = host.querySelector<HTMLElement>('[data-edit-editor]');
    expect(editor).not.toBeNull();
    expect(composerInput(editor!).value).toBe('precious draft text');
    const errorBanner = host.querySelector<HTMLElement>('[data-edit-error]');
    expect(errorBanner).not.toBeNull();
    expect(errorBanner!.textContent).toContain(translate('en', 'error.sessionBusyCleanup'));
  });

  it('confirms busy regenerate with stopActiveWork true and displays a non-destructive notice when goal_paused is true', async () => {
    const regenerateMessage = vi.fn().mockResolvedValue({
      prompt_id: 'p-regen',
      user_message_id: USER_BLOCK.userMessageId,
      status: 'running',
      content: [{ type: 'text', text: USER_BLOCK.text }],
      created_at: '2026-01-01T00:00:02.000Z',
      goal_paused: true,
    });
    const { controller } = makeController({ regenerateMessage });
    const host = await renderHarness({ controller, state: makeState({ busy: true }) });

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-trigger-regenerate]')!.click();
    });
    const dialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    expect(regenerateMessage).not.toHaveBeenCalled();

    const confirmBtn = document.body.querySelector<HTMLButtonElement>('[data-busy-rewrite-confirm="regenerate"]')!;
    await act(async () => { confirmBtn.click(); });

    expect(regenerateMessage).toHaveBeenCalledWith('msg-asst-1', { stopActiveWork: true });
    expect(getToasts()).toContainEqual(expect.objectContaining({
      tone: 'info',
      text: translate('en', 'transcript.goalRemainsPausedNotice'),
    }));
  });

  it('triggers busy confirmation and dispatches stopActiveWork true for background-only, pending-interaction, and sessionBusy sessions while keeping idle direct', async () => {
    const { controller: bgController, editMessage: bgEdit } = makeController();
    const bgState = makeState({
      busy: false,
      pendingInteraction: 'none',
      session: {
        id: 'session-busy-test',
        workspace_id: 'ws-1',
        title: 'Background job',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        busy: true,
        executing: true,
        main_turn_active: false,
        pending_interaction: 'none',
        archived: false,
        metadata: { cwd: '/tmp/ws' },
        agent_config: { model: '' },
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          total_cost_usd: 0,
          context_tokens: 0,
          context_limit: 0,
          turn_count: 1,
        },
        permission_rules: [],
        last_seq: 10,
        message_count: 2,
        cleanup_pending: false,
      },
    });
    const bgHost = await renderHarness({ controller: bgController, state: bgState, initialEditing: true });
    await act(async () => {
      setComposerInputValue(composerInput(bgHost.querySelector('[data-edit-editor]')!), 'background-only edit');
    });
    await act(async () => {
      bgHost.querySelector<HTMLButtonElement>('[data-edit-submit]')!.click();
    });
    expect(document.body.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(bgEdit).not.toHaveBeenCalled();
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-busy-rewrite-confirm="edit"]')!.click();
    });
    expect(bgEdit).toHaveBeenCalledWith(
      'msg-user-1',
      expect.objectContaining({ text: 'background-only edit', stopActiveWork: true }),
    );

    const { controller: pendingController, regenerateMessage: pendingRegen } = makeController();
    const pendingHost = await renderHarness({
      controller: pendingController,
      state: makeState({ busy: false, pendingInteraction: 'approval' }),
    });
    await act(async () => {
      pendingHost.querySelector<HTMLButtonElement>('[data-trigger-regenerate]')!.click();
    });
    expect(document.body.querySelector('[role="alertdialog"]')).not.toBeNull();
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-busy-rewrite-confirm="regenerate"]')!.click();
    });
    expect(pendingRegen).toHaveBeenCalledWith('msg-asst-1', { stopActiveWork: true });

    const { controller: explicitController, regenerateMessage: explicitRegen } = makeController();
    const explicitHost = await renderHarness({
      controller: explicitController,
      state: makeState({ busy: false, pendingInteraction: 'none' }),
      sessionBusy: true,
    });
    await act(async () => {
      explicitHost.querySelector<HTMLButtonElement>('[data-trigger-regenerate]')!.click();
    });
    expect(document.body.querySelector('[role="alertdialog"]')).not.toBeNull();
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-busy-rewrite-confirm="regenerate"]')!.click();
    });
    expect(explicitRegen).toHaveBeenCalledWith('msg-asst-1', { stopActiveWork: true });
  });

  it('surfaces both cleanup retry error and manual-resume goal notice when edit or regenerate fails with goal_paused true', async () => {
    const cleanupGoalPausedError = new ApiError({
      code: 40901,
      msg: 'Session cleanup did not finish before deadline',
      data: null,
      details: {
        reason: 'active_turn',
        cleanup: true,
        goal_paused: true,
      },
    });
    const editMessage = vi.fn().mockRejectedValue(cleanupGoalPausedError);
    const regenerateMessage = vi.fn().mockRejectedValue(cleanupGoalPausedError);
    const { controller } = makeController({ editMessage, regenerateMessage });
    const host = await renderHarness({
      controller,
      state: makeState({ busy: true }),
      initialEditing: true,
    });

    await act(async () => {
      setComposerInputValue(composerInput(host.querySelector('[data-edit-editor]')!), 'keep this draft safe');
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-edit-submit]')!.click();
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-busy-rewrite-confirm="edit"]')!.click();
    });

    const editor = host.querySelector<HTMLElement>('[data-edit-editor]');
    expect(editor).not.toBeNull();
    expect(composerInput(editor!).value).toBe('keep this draft safe');
    const errorBanner = host.querySelector<HTMLElement>('[data-edit-error]');
    expect(errorBanner).not.toBeNull();
    expect(errorBanner!.textContent).toContain(translate('en', 'error.sessionBusyCleanup'));
    expect(errorBanner!.textContent).toContain(translate('en', 'transcript.goalRemainsPausedOnErrorNotice'));
    expect(errorBanner!.textContent).not.toContain('Message rewritten');
    expect(errorBanner!.textContent).not.toContain(translate('en', 'transcript.goalRemainsPausedNotice'));
    expect(host.querySelector('[data-edit-goal-paused]')?.textContent).toBe(
      translate('en', 'transcript.goalRemainsPausedOnErrorNotice'),
    );
    expect(getToasts()).toContainEqual(expect.objectContaining({
      tone: 'info',
      text: translate('en', 'transcript.goalRemainsPausedOnErrorNotice'),
    }));
    expect(getToasts().every((toast) => !toast.text.includes('Message rewritten'))).toBe(true);

    clearToasts();
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-trigger-regenerate]')!.click();
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-busy-rewrite-confirm="regenerate"]')!.click();
    });

    expect(getToasts()).toContainEqual(expect.objectContaining({
      tone: 'info',
      text: translate('en', 'transcript.goalRemainsPausedOnErrorNotice'),
    }));
    expect(getToasts().every((toast) => !toast.text.includes('Message rewritten'))).toBe(true);
    expect(getToasts()).toContainEqual(expect.objectContaining({
      tone: 'error',
      text: translate('en', 'action.regenerateFailed', {
        detail: translate('en', 'error.sessionBusyCleanup'),
      }),
    }));
  });

  it('renders a reachable Regenerate action on a live streaming assistant row in Transcript without offering Fork', async () => {
    const liveUser: UserBlock = {
      kind: 'user',
      id: 'user-live-1',
      userMessageId: 'msg-user-live-1',
      turnId: 't1',
      text: 'streaming question',
      sourceOrigin: { kind: 'user' },
      createdAt: '2026-01-01T00:00:05.000Z',
    };
    const liveAssistant: AssistantBlock = {
      kind: 'assistant',
      id: 'asst-live-1',
      turnId: 't1',
      text: 'partial streaming answer...',
      streaming: true,
      createdAt: '2026-01-01T00:00:06.000Z',
    };
    const streamingState = makeState({
      loaded: true,
      transcriptReady: true,
      busy: true,
      blocks: [liveUser, liveAssistant],
    });
    const { controller, regenerateMessage } = makeController();

    function StreamingTranscriptHarness() {
      const { rowActions, rewriteConfirmDialog } = useMessageRewritesWithClient(
        controller,
        streamingState.sessionId,
        MAIN_AGENT_ID,
        streamingState,
        undefined,
        true,
      );
      return (
        <>
          <Transcript
            state={streamingState}
            rowActions={rowActions}
            onLoadOlder={() => Promise.resolve(false)}
            onResolveApproval={() => Promise.resolve()}
            onAnswerQuestion={() => Promise.resolve()}
            onDismissQuestion={() => Promise.resolve()}
          />
          {rewriteConfirmDialog}
        </>
      );
    }

    const originalOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
    const originalOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
    const originalClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    const originalResizeObserver = globalThis.ResizeObserver;
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get(this: HTMLElement) {
        return this.hasAttribute('data-transcript-scroll') ? 400 : 80;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      get(this: HTMLElement) {
        return this.hasAttribute('data-transcript-scroll') ? 760 : 760;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get(this: HTMLElement) {
        return this.hasAttribute('data-transcript-scroll') ? 400 : 80;
      },
    });
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });

    try {
      container = document.createElement('div');
      document.body.append(container);
      queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      root = createRoot(container);
      await act(async () => {
        root!.render(
          <HostProvider host={browserHost}>
            <QueryClientProvider client={queryClient!}>
              <MemoryRouter>
                <ConnectionScope value={STUB_CONNECTION}>
                  <I18nProvider>
                    <StreamingTranscriptHarness />
                  </I18nProvider>
                </ConnectionScope>
              </MemoryRouter>
            </QueryClientProvider>
          </HostProvider>,
        );
      });

      const liveRow = container.querySelector<HTMLElement>('[data-block-id="asst-live-1"]');
      expect(liveRow).not.toBeNull();
      const regenButton = liveRow!.querySelector<HTMLButtonElement>('[data-row-action="regenerate"]');
      expect(regenButton).not.toBeNull();
      expect(regenButton!.disabled).toBe(false);
      expect(liveRow!.querySelector('[data-row-action="fork"]')).toBeNull();

      await act(async () => { regenButton!.click(); });
      const confirmBtn = document.body.querySelector<HTMLButtonElement>('[data-busy-rewrite-confirm="regenerate"]');
      expect(confirmBtn).not.toBeNull();
      await act(async () => { confirmBtn!.click(); });

      expect(regenerateMessage).toHaveBeenCalledWith('msg-user-live-1', { stopActiveWork: true });
    } finally {
      if (originalOffsetHeight !== undefined) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', originalOffsetHeight);
      else delete (HTMLElement.prototype as { offsetHeight?: unknown }).offsetHeight;
      if (originalOffsetWidth !== undefined) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', originalOffsetWidth);
      else delete (HTMLElement.prototype as { offsetWidth?: unknown }).offsetWidth;
      if (originalClientHeight !== undefined) Object.defineProperty(HTMLElement.prototype, 'clientHeight', originalClientHeight);
      else delete (HTMLElement.prototype as { clientHeight?: unknown }).clientHeight;
      vi.stubGlobal('ResizeObserver', originalResizeObserver);
    }
  });
});
