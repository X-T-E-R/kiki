// @vitest-environment jsdom

import { act } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SessionViewFacade, SessionViewSignal } from '@kiki/klient/session-view';
import type { SessionSnapshotResponse } from '@kiki/protocol';
import { appendToDraft, clearComposerState, readComposerState, readDraft, restorePromptToDraft, writeDraft } from '@kiki/session-core/composer';
import { SessionController } from '@kiki/session-core/session';
import { ApiError, API_CODES } from '@kiki/session-core/transport';

import { I18nProvider } from '../../i18n';
import type { KikiClient } from '../../lib/client';
import { ControllerRegistryProvider, LiveControllerRegistry } from '../../state/connection';
import { MobileChatScreen } from './MobileChatScreen';

import './MobileChatWorkspace';

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];

afterEach(() => {
  while (roots.length > 0) roots.pop()?.unmount();
  while (containers.length > 0) containers.pop()?.remove();
});

function createStubClient(options: {
  readonly getSnapshot: () => Promise<SessionSnapshotResponse>;
  readonly onSubscribe?: (onSignal: (signal: SessionViewSignal) => void) => void;
  readonly getConfig?: () => Promise<Record<string, unknown>>;
}): KikiClient {
  const emptyTranscriptPage: Awaited<ReturnType<SessionViewFacade['transcript']['page']>> = {
    session_id: 'session_test',
    agent_id: 'main',
    items: [],
    has_more: false,
    coverage: { kind: 'full', hasMoreOlder: false },
    tasks: [],
    attachments: [],
    interactions: [],
    todos: [],
    prompts: [],
    meta: {},
    agents: [],
    pending_interactions: [],
  };
  let session = idleSnapshot().session;
  const sessions = {
    getSession: () => Promise.resolve(session),
  };
  const sessionView = (): SessionViewFacade => ({
    snapshot: async () => {
      const snapshot = await options.getSnapshot();
      session = snapshot.session;
      return snapshot;
    },
    transcript: {
      page: () => Promise.resolve(emptyTranscriptPage),
      catchUp: () =>
        Promise.resolve({
          session_id: 'session_test',
          agent_id: 'main',
          epoch: 'epoch-1',
          batches: [],
          through_seq: 0,
          complete: true,
        }),
    },
    subscribe: (_input, onSignal) => {
      options.onSubscribe?.(onSignal);
      return {
        close: () => {},
        nudge: () => {},
        restart: () => {},
        updateSessionCursor: () => {},
        setTranscriptGrades: () => {},
        updateTranscriptCursor: () => {},
      };
    },
  });
  return {
    baseUrl: 'http://127.0.0.1:0',
    sessions,
    sessionView,
    ...(options.getConfig !== undefined ? { getConfig: options.getConfig } : {}),
    getModels: () => Promise.resolve({ models: [] }),
    getGitDiff: () => Promise.resolve({ files: [] }),
  } as unknown as KikiClient;
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function mountMobileChat(client: KikiClient): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  containers.push(container);
  const registry = new LiveControllerRegistry({ maxParked: 0 });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    flushSync(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <I18nProvider>
            <ControllerRegistryProvider value={registry}>
              <MobileChatScreen
                spaceKey="local"
                spaceName="Main space"
                sessionId="session_test"
                client={client}
                onOpenWorkbench={() => {}}
                onOpenVoiceForChat={() => {}}
              />
            </ControllerRegistryProvider>
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
  });
  await flushMicrotasks();
  return container;
}

function idleSnapshot(): SessionSnapshotResponse {
  return {
    as_of_seq: 1,
    epoch: 'epoch-1',
    session: {
      id: 'session_test',
      workspace_id: 'wd_test_000000000000',
      title: 'Recovered Session',
      created_at: '2026-11-23T00:00:00Z',
      updated_at: '2026-11-23T00:00:00Z',
      busy: false,
      metadata: { cwd: '/repo' },
      agent_config: { model: '' },
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        total_cost_usd: 0,
        context_tokens: 0,
        context_limit: 0,
        turn_count: 0,
      },
      permission_rules: [],
      message_count: 0,
      last_seq: 0,
    },
    messages: { items: [], has_more: false },
    in_flight_turn: null,
    pending_approvals: [],
    pending_questions: [],
  };
}

describe('MobileChatScreen drafts', () => {
  it.each(['failed', 'cancelled', 'admitted'] as const)('clears a submitted draft only on admission: %s', async (admission) => {
    const content = [
      { type: 'text' as const, text: 'retain this' },
      { type: 'file' as const, file_id: 'file-1', name: 'notes.txt', media_type: 'text/plain', size: 8 },
    ];
    const receipt = {
      admission, prompt_id: 'p1', user_message_id: 'u1', status: 'queued' as const,
      content, created_at: '2026-11-23T00:00:00Z',
    };
    const send = vi.spyOn(SessionController.prototype, 'sendPrompt').mockResolvedValue(receipt);
    const ingress = vi.spyOn(SessionController.prototype, 'getDurableIngress').mockReturnValue([receipt]);
    try {
      const container = await mountMobileChat(createStubClient({ getSnapshot: async () => idleSnapshot() }));
      await vi.waitFor(() => expect(container.querySelector('[data-composer-card]'), container.textContent ?? '').not.toBeNull());
      await act(async () => { restorePromptToDraft('session_test', content); });
      await act(async () => { container.querySelector<HTMLButtonElement>('[data-send-ready]')!.click(); });
      expect(send).toHaveBeenCalledOnce();
      expect(readDraft('session_test')).toBe(admission === 'admitted' ? '' : 'retain this');
      expect(readComposerState('session_test').attachments?.map((a) => a.kind)).toEqual(
        admission === 'admitted' ? [] : ['retained'],
      );
    } finally {
      ingress.mockRestore();
      send.mockRestore();
      writeDraft('session_test', '');
      clearComposerState('session_test');
    }
  });

  it('keeps edits and new attachments made while a successful send is pending', async () => {
    const file = { type: 'file' as const, file_id: 'file-1', name: 'sent.txt', media_type: 'text/plain', size: 8 };
    const content = [{ type: 'text' as const, text: 'first' }, file];
    const response = Promise.withResolvers<Awaited<ReturnType<SessionController['sendPrompt']>>>();
    const send = vi.spyOn(SessionController.prototype, 'sendPrompt').mockReturnValue(response.promise);
    try {
      const container = await mountMobileChat(createStubClient({ getSnapshot: async () => idleSnapshot() }));
      await vi.waitFor(() => expect(container.querySelector('[data-composer-card]'), container.textContent ?? '').not.toBeNull());
      await act(async () => { restorePromptToDraft('session_test', content); });
      await act(async () => { container.querySelector<HTMLButtonElement>('[data-send-ready]')!.click(); });
      expect(send).toHaveBeenCalledOnce();
      await act(async () => {
        restorePromptToDraft('session_test', [
          { type: 'text', text: 'next' }, { ...file, file_id: 'file-2', name: 'new.txt' },
        ]);
        response.resolve({
          admission: 'admitted', prompt_id: 'p1', user_message_id: 'u1', status: 'queued',
          content, created_at: '2026-11-23T00:00:00Z',
        });
      });
      expect(readDraft('session_test')).toBe('first\n\nnext');
      expect(readComposerState('session_test').attachments).toMatchObject([{ name: 'new.txt' }]);
    } finally {
      send.mockRestore();
      writeDraft('session_test', '');
      clearComposerState('session_test');
    }
  });

  it('recovers old mobile text and consumes appends to the same session draft as the workbench', async () => {
    writeDraft('local::session_test', 'unsent');
    const client = createStubClient({ getSnapshot: async () => idleSnapshot() });
    const container = await mountMobileChat(client);
    try {
      await vi.waitFor(() => expect(container.querySelector('[data-composer-card]'), container.textContent ?? '').not.toBeNull());
      await act(async () => { appendToDraft('session_test', 'recovered'); });
      const input = container.querySelector('[data-composer-input]');
      expect(input instanceof HTMLTextAreaElement ? input.value : input?.textContent).toBe('unsent recovered');
      expect(readDraft('local::session_test')).toBe('');
    } finally {
      writeDraft('session_test', '');
      writeDraft('local::session_test', '');
    }
  });
});

describe('MobileChatScreen inline approvals', () => {
  it('retries a rejection with its session scope and note, and submits the chosen external option ID', async () => {
    let receive!: (signal: SessionViewSignal) => void;
    const client = createStubClient({
      getSnapshot: async () => idleSnapshot(),
      onSubscribe: (listener) => { receive = listener; },
    });
    const resolve = vi.fn(async () => {}).mockRejectedValueOnce(new Error('connection lost'));
    Object.assign(client.sessions, { resolveApproval: resolve });
    const container = await mountMobileChat(client);
    await act(async () => {
      receive({ type: 'transcript', generation: 1, event: {
        type: 'transcript.reset', session_id: 'session_test', agent_id: 'main', grade: 'delta',
        cursor: { seq: 1, epoch: 'epoch-1' }, coverage: { kind: 'full', hasMoreOlder: false },
        snapshot: {
          items: [], tasks: [], attachments: [], todos: [], prompts: [], meta: {},
          interactions: [
            { interactionId: 'write', interactionKind: 'approval', state: 'pending',
              request: { toolName: 'Write', action: 'Write file' } },
            { interactionId: 'external', interactionKind: 'approval', state: 'pending',
              request: { toolName: 'Shell', display: { kind: 'external_permission', summary: 'Run tests',
                options: [{ id: 'deny', label: 'Decline', kind: 'reject_once' },
                  { id: 'run-once', label: 'Run once', kind: 'allow_once' }] } } },
          ],
        },
      } });
    });
    const card = await vi.waitFor(() => {
      const el = container.querySelector<HTMLElement>('[data-approval-id="write"]');
      expect(el).not.toBeNull();
      return el!;
    });
    await act(async () => {
      card.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
      card.querySelector<HTMLButtonElement>('[data-approval-reject-note]')!.click();
    });
    const note = card.querySelector<HTMLInputElement>('[data-approval-note]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(note, 'Keep the file');
      note.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const reject = card.querySelector<HTMLButtonElement>('[data-approval-reject-send]')!;
    const expected = { decision: 'rejected', scope: 'session', feedback: 'Keep the file' };
    await act(async () => { reject.click(); });
    expect(resolve).toHaveBeenNthCalledWith(1, 'session_test', 'write', expected);
    expect(card.querySelector('[role="alert"]')).not.toBeNull();
    expect(reject.disabled).toBe(false);
    await act(async () => { reject.click(); });
    expect(resolve).toHaveBeenNthCalledWith(2, 'session_test', 'write', expected);
    const options = container.querySelectorAll<HTMLButtonElement>('[data-approval-id="external"] [role="radio"]');
    const choice = [...options].find((button) => button.textContent?.includes('Run once'));
    expect(choice).toBeDefined();
    await act(async () => { choice!.click(); });
    expect(resolve).toHaveBeenNthCalledWith(3, 'session_test', 'external', {
      decision: 'approved', selected_option_id: 'run-once',
    });
  });
});

describe('MobileChatScreen transcript recovery', () => {
  it.each(['reply', 'message'] as const)('restores a failed %s prompt into the visible composer', async (delivery) => {
    const snapshot = idleSnapshot();
    let receive!: (signal: SessionViewSignal) => void;
    const container = await mountMobileChat(createStubClient({
      getSnapshot: async () => ({ ...snapshot, session: { ...snapshot.session, delivery } }),
      onSubscribe: (listener) => { receive = listener; },
    }));
    const text = 'Recover the unsent prompt';
    try {
      await act(async () => {
        receive({ type: 'transcript', generation: 1, event: {
          type: 'transcript.reset', session_id: 'session_test', agent_id: 'main', grade: 'delta',
          cursor: { seq: 1, epoch: 'epoch-1' }, coverage: { kind: 'full', hasMoreOlder: false },
          snapshot: {
            items: [{ kind: 'marker', markerId: 'model', marker: 'model.switch',
              payload: { from: 'example/a', to: 'example/b' } }],
            tasks: [], interactions: [], attachments: [], todos: [], meta: {},
            prompts: [{ promptId: 'p1', userMessageId: 'u1', status: 'failed',
              content: [{ type: 'text', text }], createdAt: snapshot.session.created_at }],
          },
        } });
      });
      const retry = await vi.waitFor(() => {
        const button = container.querySelector<HTMLButtonElement>('[data-prompt-outcome-retry]');
        expect(button).not.toBeNull();
        return button!;
      });
      expect(container.querySelector('[data-message-view-row="notice"]') !== null, container.textContent ?? '').toBe(delivery === 'message');
      expect(retry.closest('[data-mobile-msg="user"]')).not.toBeNull();
      await act(async () => { retry.click(); });
      const input = container.querySelector('[data-composer-input]');
      expect(input instanceof HTMLTextAreaElement ? input.value : input?.textContent).toBe(text);
      expect(readDraft('session_test')).toBe(text);
    } finally {
      writeDraft('session_test', '');
    }
  });
});

describe('MobileChatScreen initial load failures', () => {
  it('replaces loading with an alert and retries transient initial read failures', async () => {
    let attempts = 0;
    const getSnapshot = vi.fn(async (): Promise<SessionSnapshotResponse> => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error('temporary snapshot read failure');
      }
      return idleSnapshot();
    });
    const container = await mountMobileChat(createStubClient({ getSnapshot }));

    const alert = container.querySelector('[data-mobile-load-error]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain('temporary snapshot read failure');
    const retryButton = container.querySelector<HTMLButtonElement>('[data-mobile-retry-load]');
    expect(retryButton).not.toBeNull();

    await act(async () => {
      retryButton?.click();
    });
    await flushMicrotasks();

    expect(getSnapshot).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-mobile-load-error]')).toBeNull();
  });

  it('hides retry when the session was deleted', async () => {
    const getSnapshot = vi.fn(async (): Promise<SessionSnapshotResponse> => {
      throw new ApiError({
        code: API_CODES.SESSION_NOT_FOUND,
        msg: 'session session_test does not exist',
        data: null,
      });
    });
    const container = await mountMobileChat(createStubClient({ getSnapshot }));

    const alert = container.querySelector('[data-mobile-load-error]');
    expect(container.querySelector('[data-mobile-load-error]')).not.toBeNull();
    expect(alert?.textContent).toContain('session session_test does not exist');
    expect(container.querySelector('[data-mobile-retry-load]')).toBeNull();
  });

  it('keeps an already-loaded mobile session visible and shows an explicit retry banner on 40933 lock during resync', async () => {
    let emitSignal: ((signal: SessionViewSignal) => void) | undefined;
    const okSnapshot: SessionSnapshotResponse = {
      as_of_seq: 2,
      epoch: 'epoch-1',
      session: {
        id: 'session_test',
        workspace_id: 'wd_test_000000000000',
        title: 'Loaded Mobile Session',
        created_at: '2026-11-23T00:00:00Z',
        updated_at: '2026-11-23T00:00:00Z',
        busy: false,
        metadata: { cwd: '/repo' },
        agent_config: { model: '' },
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          total_cost_usd: 0,
          context_tokens: 0,
          context_limit: 0,
          turn_count: 0,
        },
        permission_rules: [],
        message_count: 1,
        last_seq: 2,
      },
      messages: { items: [], has_more: false },
      in_flight_turn: null,
      pending_approvals: [],
      pending_questions: [],
    };
    const getSnapshot = vi.fn(async (): Promise<SessionSnapshotResponse> => okSnapshot);
    const container = await mountMobileChat(
      createStubClient({
        getSnapshot,
        onSubscribe: (handler) => {
          emitSignal = handler;
        },
      }),
    );
    expect(getSnapshot).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-mobile-session-locked]')).toBeNull();

    await act(async () => {
      emitSignal?.({
        type: 'protocolError',
        generation: 1,
        recoverable: false,
        detail: 'Session "session_test" is active in another process (pid 4242)',
      });
    });
    await flushMicrotasks();

    const banner = container.querySelector('[data-mobile-session-locked]');
    expect(banner).not.toBeNull();
    const retryButton = banner?.querySelector<HTMLButtonElement>('[data-mobile-retry-load]') ?? null;
    expect(retryButton).not.toBeNull();

    await act(async () => {
      retryButton?.click();
    });
    await flushMicrotasks();

    expect(getSnapshot).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-mobile-session-locked]')).toBeNull();
  });

  it('converges onto canonical Transcript + Composer with active Persona working line and zero inline changes card (t1095)', async () => {
    const getSnapshot = vi.fn(async (): Promise<SessionSnapshotResponse> => ({
      as_of_seq: 5,
      epoch: 'epoch-1',
      session: {
        id: 'session_test',
        workspace_id: 'wd_test_000000000000',
        title: 'Nia Persona Session',
        created_at: '2026-11-27T00:00:00Z',
        updated_at: '2026-11-27T00:00:05Z',
        busy: true,
        main_turn_active: true,
        delivery: 'message',
        metadata: { cwd: '/repo' },
        agent_config: {
          model: 'axon-message/gemini-4-neon',
          persona: { id: 'nia-fast', name: '妮娅' },
        },
        usage: {
          input_tokens: 1200,
          output_tokens: 340,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          total_cost_usd: 0,
          context_tokens: 1540,
          context_limit: 200000,
          turn_count: 1,
        },
        permission_rules: [],
        message_count: 2,
        last_seq: 5,
      },
      messages: { items: [], has_more: false },
      in_flight_turn: null,
      pending_approvals: [],
      pending_questions: [],
    }));
    const container = await mountMobileChat(createStubClient({ getSnapshot }));
    await vi.waitFor(
      () => {
        expect(container.querySelector('[data-composer-card]'), container.textContent ?? '').not.toBeNull();
      },
      { timeout: 5_000 },
    );
    await flushMicrotasks();

    expect(container.querySelector('[data-composer-working]')).not.toBeNull();
    expect(container.querySelector('[data-mobile-changes-card]')).toBeNull();
  });

  it('displays server default permission mode on a cold session without sending it back until the user explicitly switches', async () => {
    const admitted = (text: string, id: string) => ({
      admission: 'admitted' as const,
      prompt_id: id,
      user_message_id: `u-${id}`,
      status: 'queued' as const,
      content: [{ type: 'text' as const, text }],
      created_at: '2026-11-23T00:00:00Z',
    });
    const send = vi.spyOn(SessionController.prototype, 'sendPrompt')
      .mockResolvedValueOnce(admitted('hello cold session', 'p1'))
      .mockResolvedValueOnce(admitted('explicit switch', 'p2'));
    try {
      const container = await mountMobileChat(createStubClient({
        getSnapshot: async () => idleSnapshot(),
        getConfig: async () => ({ default_permission_mode: 'yolo' }),
      }));
      const trigger = await vi.waitFor(() => {
        const el = container.querySelector<HTMLButtonElement>('[data-permission-tone="danger"]');
        expect(el).not.toBeNull();
        return el!;
      });
      await act(async () => { trigger.click(); });
      expect(document.querySelector('[data-permission-panel] [data-permission-mode="yolo"]')?.getAttribute('aria-selected')).toBe('true');
      await act(async () => { trigger.click(); });

      await act(async () => { restorePromptToDraft('session_test', [{ type: 'text', text: 'hello cold session' }]); });
      await act(async () => { container.querySelector<HTMLButtonElement>('[data-send-ready]')!.click(); });
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]?.[0]).not.toHaveProperty('permissionMode');

      await act(async () => { trigger.click(); });
      const manualOption = document.querySelector<HTMLButtonElement>('[data-permission-panel] [data-permission-mode="manual"]');
      expect(manualOption).not.toBeNull();
      await act(async () => { manualOption!.click(); });
      expect(container.querySelector('[data-permission-tone="plain"]')).not.toBeNull();

      await act(async () => { restorePromptToDraft('session_test', [{ type: 'text', text: 'explicit switch' }]); });
      await act(async () => { container.querySelector<HTMLButtonElement>('[data-send-ready]')!.click(); });
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[1]?.[0]).toMatchObject({ permissionMode: 'manual' });
    } finally {
      send.mockRestore();
      writeDraft('session_test', '');
      clearComposerState('session_test');
    }
  });
});

describe('MobileChatScreen rewrite parity (E04, E16, E17)', () => {
  it('regenerates by the clicked assistant message id instead of scanning back to a user message id', async () => {
    const snapshot = idleSnapshot();
    let receive!: (signal: SessionViewSignal) => void;
    const client = createStubClient({
      getSnapshot: async () => snapshot,
      onSubscribe: (listener) => { receive = listener; },
    });
    const regenerateSpy = vi.spyOn(SessionController.prototype, 'regenerateMessage').mockResolvedValue({
      prompt_id: 'p-regen-1',
      user_message_id: 'user-msg-1',
      status: 'running',
      content: [{ type: 'text', text: 'Explain the bug' }],
      created_at: '2026-01-01T00:00:00.000Z',
    });
    try {
      const container = await mountMobileChat(client);
      await act(async () => {
        receive({ type: 'transcript', generation: 1, event: {
          type: 'transcript.reset', session_id: 'session_test', agent_id: 'main', grade: 'delta',
          cursor: { seq: 1, epoch: 'epoch-1' }, coverage: { kind: 'full', hasMoreOlder: false },
          snapshot: {
            items: [{
              kind: 'turn', ordinal: 0, turnId: 't0', origin: { kind: 'user' }, state: 'completed',
              prompt: 'Explain the bug',
              message: { messageId: 'user-msg-1', revision: 1, role: 'user', provenance: { source: 'engine' } },
              steps: [{
                kind: 'step', turnId: 't0', stepId: 's0', ordinal: 1, state: 'completed',
                frames: [{
                  kind: 'text', role: 'assistant', text: 'Here is the explanation.', frameId: 'f0',
                  part: { messageId: 'assistant-msg-1', partId: 'p0', revision: 1, provenance: { source: 'engine' } },
                }],
              }],
            }],
            tasks: [], interactions: [], attachments: [], todos: [], prompts: [], meta: {},
          },
        } });
      });
      const regenBtn = await vi.waitFor(() => {
        const el = container.querySelector<HTMLButtonElement>('[data-row-action="regenerate"]');
        expect(el).not.toBeNull();
        return el!;
      });
      await act(async () => { regenBtn.click(); });
      expect(regenerateSpy).toHaveBeenCalledExactlyOnceWith('assistant-msg-1');
    } finally {
      regenerateSpy.mockRestore();
    }
  });
});
