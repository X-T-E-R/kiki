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
}

function BusyRewriteHarness({ controller, state, initialEditing = false }: HarnessProps) {
  const [editing, setEditing] = useState(initialEditing);
  const { rowActions, rewriteConfirmDialog } = useMessageRewritesWithClient(
    controller,
    state.sessionId,
    MAIN_AGENT_ID,
    state,
    undefined,
    true,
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
});
