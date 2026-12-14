// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { composerInput, setComposerInputValue } from './composerInputTestUtils';
import { ConversationShell } from './ConversationShell';
import { QUEUE_EDIT_HOLD_RENEW_MS, SessionRouteView } from './SessionView';
import { SubmissionRecovery } from './SubmissionRecovery';
import { contentSegmentKey } from './transcriptDetail';
import { AdmissionLine, AdmissionScope, RESTORE_NOTICE_MS, RESTORE_POLL_MS, useAdmissionScope, useAdmissionView, withAdmissionUserBlocks, withOptimisticUserBlock } from './timeline/AdmissionLine';
import { qualifyPlaceDraftKey, preserveSubmission, readUnconfirmedSubmissions, readDraft, writeDraft, resetDraftMemoryForTests, resetComposerMemoryForTests, readComposerState, writeComposerState, createQuote, selectionCarryoverPresentation } from '@kiki/session-core/composer';
import { createViewState, projectAgentTranscriptView, type DurableIngressItem, type UserBlock } from '@kiki/session-core/session';
import { emptySessionUsage, type PromptItem, type SessionPendingInteraction } from '@kiki/protocol';
import { ApiError } from '@kiki/session-core/transport';

const contentRead = {
  beginContentRead() { return { release() {}, retry() {} }; },
  isContentRange() { return false; },
};
const fixture = vi.hoisted(() => ({ scopeId: undefined as string | undefined, controller: undefined as object | undefined, autoCompact: true, dependencies: undefined as Promise<void> | undefined, queued: true, partialPrompts: false, structureUnread: false, structureError: false, durableIngress: undefined as readonly DurableIngressItem[] | undefined, acquires: 0, releases: 0, persistenceHints: [] as unknown[], loadEntities: vi.fn(async () => true), loadContent: vi.fn(async () => true), beginRead: vi.fn(), releaseRead: vi.fn(), retryRead: vi.fn(), readMedia: vi.fn(), readPreview: vi.fn(), pushToast: vi.fn(), updateSessionProfile: vi.fn(), live: false }));
vi.mock('../lib/toasts', () => ({ pushToast: fixture.pushToast }));
/** A snapshot field the header shows, cut in the window — the composer's remainder. */
const STRUCTURE_REF = { source: { kind: 'snapshot' as const, id: '' }, revision: 'rev-1', path: ['session', 'title'], kind: 'text' as const, offset: 12, total: 40 };
vi.mock('../host', () => ({ useHost: () => ({ kind: 'browser' }) }));
vi.mock('../state/connection', () => {
  const client = {
    sessionView: () => ({}), getConfig: async () => ({}),
    updateSessionProfile: fixture.updateSessionProfile,
    listNamedAgentProfiles: async () => { await fixture.dependencies; return { items: [{ name: 'agent', source: 'builtin', main: true, disabled: false, routes: [] }] }; },
    getSessionGoal: async () => null,
    getAgentCapabilities: async () => ({ context: 'live', available: false, targets: [] }),
    listModels: async () => { await fixture.dependencies; return { items: [{ id: 'example/model', provider_id: 'example', remote_id: 'model', support_efforts: ['high'], default_effort: 'high' }] }; },
    getAutoCompact: async () => {
      await fixture.dependencies;
      if (!fixture.autoCompact) throw new Error('unavailable');
      return { tokens: 80000, source: 'global', effectiveMaxContextTokens: 100000, reservedContextTokens: 20000 };
    },
    getContextStrategy: async () => ({ strategy: 'summarize', source: 'global' }),
    readSessionMediaBytes: fixture.readMedia,
    readSessionMediaPreviewBytes: fixture.readPreview,
    readingOptions: () => ({ timeoutMs: 5000 }),
    listAgentModelSwitches: async () => [],
    subscribeAgentModelSwitches: () => ({ ready: Promise.resolve(), dispose: () => {} }),
    klient: { session: () => ({ agent: () => ({ isCompacting: async () => false, getLoopStatus: async () => ({ state: 'idle' }), events: { on: () => ({ ready: Promise.resolve(), dispose: () => {} }), onError: () => ({ dispose: () => {} }) } }) }) },
  };
  const registry = { acquire: (_id: string, _scope: object, create: () => { open(): Promise<void>; close(): void }) => {
    fixture.acquires += 1;
    const controller = create(); return { controller, ready: controller.open(), release: () => { fixture.releases += 1; controller.close(); } };
  } };
  return { useConnection: () => ({ client, scopeId: fixture.scopeId, meta: { capabilities: {} }, wsStatus: 'closed' }),
    useOptionalConnection: () => null, useControllerRegistry: () => registry };
});
vi.mock('@kiki/session-core/session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kiki/session-core/session')>();
  class Controller {
    readonly subscribe = () => () => {};
    readonly subscribeInterruptedPrompt = () => () => {};
    readonly subscribeAgent = () => () => {};
    readonly state = {
      ...actual.createViewState('session-example'), loaded: true, transcriptReady: true,
      busy: fixture.live, permissionMode: 'manual' as const, planMode: false,
      session: { id: 'session-example', title: 'Queue recovery example', workspace_id: 'workspace-example', metadata: { cwd: '/example' }, agent_config: { profile: 'agent' }, profile: 'agent', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' },
      blocks: fixture.queued ? [{ kind: 'user' as const, id: 'queued-example', promptId: 'queued-example', promptStatus: 'queued' as const, text: 'retain this queued message', createdAt: '2026-01-01T00:00:00Z' }] : [],
      queuedPromptIds: fixture.queued ? ['queued-example'] : [],
      durableIngress: fixture.durableIngress,
      contentRefs: fixture.structureUnread ? [STRUCTURE_REF] : undefined,
      detailLoads: fixture.structureError
        ? { [contentSegmentKey(STRUCTURE_REF)]: { status: 'error' as const, message: 'read failed' } }
        : {},
      globalCoverage: fixture.partialPrompts ? { version: 1 as const,
        tasks: { returned: 0, total: 0, hasMore: false }, attachments: { returned: 0, total: 0, hasMore: false },
        prompts: { returned: 8, total: 12, hasMore: true },
      } : undefined,
    };
    loadTranscriptEntities = fixture.loadEntities;
    loadContentSegment = fixture.loadContent;
    beginContentRead = fixture.beginRead;
    contentRefsFor = () => [] as const;
    getState = () => this.state;
    getAgentState = () => this.state;
    setFocusedAgent() {}
    setPersistenceHint(value: unknown) { fixture.persistenceHints.push(value); }
    refreshSession() { return Promise.resolve(); }
    open() { return Promise.resolve(); }
    close() {}
    getForest() { return actual.buildAgentForest([], []); }
    retainHistoryRead() { return () => {}; }
    handleSessionRecord() {}
  }
  return {
    ...actual,
    SessionController: function SessionControllerFixture(_transport: unknown, _view: unknown, sessionId?: string) {
      const instance = (fixture.controller ?? new Controller()) as { sessionId?: string };
      instance.sessionId ??= sessionId;
      return instance;
    },
  };
});
vi.mock('./TerminalPanel', () => ({ TerminalPanel: () => null }));
vi.mock('./Transcript', async (original) => ({
  ...(await original<typeof import('./Transcript')>()),
  Transcript: ({
    state, onRetryPending,
  }: {
    state: import('@kiki/session-core/session').SessionViewState;
    onRetryPending?: (promptId: string) => void;
  }) => {
    const users = state.blocks.filter((block): block is UserBlock => block.kind === 'user');
    return <div data-transcript>
      {users.filter(block => block.promptStatus !== 'queued').map(block => <div key={block.id} data-user-message={block.id}>{block.text}</div>)}
      {users.filter(block => block.optimisticStatus !== undefined).map(block => <span key={`status-${block.id}`} data-optimistic-status={block.optimisticStatus} />)}
      {users.filter(block => block.optimisticRetryable && block.promptId !== undefined).map(block => <button key={`retry-${block.id}`} type="button" data-pending-retry onClick={() => onRetryPending?.(block.promptId!)}>Retry</button>)}
      {(state.durableIngress ?? []).filter(item => item.admission === 'held').map(item => <button key={`held-${item.prompt_id}`} type="button" data-pending-retry onClick={() => onRetryPending?.(item.prompt_id)}>Retry held</button>)}
    </div>;
  },
}));
vi.mock('./SelectionQuoteButton', () => ({ SelectionQuoteButton: ({ onAnnotate }: { onAnnotate: (quote: string, comment: string) => string }) => <><button data-fixture-quote onClick={() => onAnnotate('new passage', '')}>Annotate without comment</button><button data-fixture-annotation onClick={() => onAnnotate('new annotated passage', 'keep this note')}>Annotate new passage</button></> }));
vi.mock('./mediaPreview', () => ({ PreviewToggleButton: () => null, useMediaPreview: () => undefined, MediaPreviewProvider: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('./RightRail', () => ({ RightRail: () => null }));
let root: Root | undefined;
let container: HTMLDivElement;
beforeEach(() => {
  fixture.scopeId = undefined;
  fixture.controller = undefined;
  fixture.dependencies = undefined;
  fixture.queued = true;
  fixture.partialPrompts = false;
  fixture.structureUnread = false;
  fixture.structureError = false;
  fixture.durableIngress = undefined;
  fixture.acquires = 0;
  fixture.releases = 0;
  fixture.persistenceHints = [];
  fixture.loadEntities.mockClear();
  fixture.loadContent.mockClear();
  fixture.releaseRead.mockClear();
  fixture.retryRead.mockClear();
  fixture.beginRead.mockReset().mockImplementation(() => ({ release: fixture.releaseRead, retry: fixture.retryRead }));
  fixture.readMedia.mockReset();
  fixture.readPreview.mockReset();
  fixture.pushToast.mockClear();
  fixture.updateSessionProfile.mockReset().mockResolvedValue({});
  fixture.live = false;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  resetDraftMemoryForTests();
  resetComposerMemoryForTests();
  localStorage.setItem('kiki.locale', 'en');
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  container = document.createElement('div'); document.body.append(container);
});
afterEach(async () => {
  await act(async () => root?.unmount()); root = undefined; container.remove(); vi.unstubAllGlobals();
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
});
it('keeps a queued composer seat mounted when real auto-compaction status is available', async () => {
  root = createRoot(container);
  await act(async () => root!.render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider><MemoryRouter initialEntries={['/s/session-example']}><Routes>
        <Route element={<ConversationShell />}><Route path="/s/:id" element={<SessionRouteView sessionId="session-example" sessions={[]} onToggleSidebar={() => {}} />} /></Route>
      </Routes></MemoryRouter></I18nProvider>
    </QueryClientProvider>));
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  expect(container.querySelector('[data-composer-input][contenteditable]')).not.toBeNull();
  expect(container.querySelector('[data-queue-count]')?.textContent).toContain('1');
});

it('does not render historical durable receipts as footer message notices', async () => {
  fixture.queued = false;
  fixture.durableIngress = [
    {
      admission: 'admitted', prompt_id: 'already-admitted', user_message_id: 'message-admitted', status: 'queued',
      content: [{ type: 'text', text: 'already on the server' }], created_at: '2026-01-01T00:00:00Z',
    },
    {
      admission: 'held', prompt_id: 'waiting-recovery', user_message_id: 'message-held', status: 'queued',
      content: [{ type: 'text', text: 'waiting for recovery' }], created_at: '2026-01-01T00:00:01Z',
    },
  ];
  root = createRoot(container);
  await act(async () => root!.render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider><MemoryRouter initialEntries={['/s/session-example']}><Routes>
        <Route element={<ConversationShell />}><Route path="/s/:id" element={<SessionRouteView sessionId="session-example" sessions={[]} onToggleSidebar={() => {}} />} /></Route>
      </Routes></MemoryRouter></I18nProvider>
    </QueryClientProvider>));
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  expect(container.querySelector('[data-durable-ingress]')).toBeNull();
  expect(container.querySelector('[data-submission-status]')).toBeNull();
});

it('does not leak subagent or branch restoring/held ingress bubbles onto the main timeline', async () => {
  fixture.queued = false;
  fixture.durableIngress = [
    {
      admission: 'restoring', prompt_id: 'main-restoring', user_message_id: 'msg-main', status: 'queued',
      content: [{ type: 'text', text: 'main restoring message' }], created_at: '2026-01-01T00:00:00Z',
    },
    {
      admission: 'restoring', prompt_id: 'subagent-restoring', agent_id: 'agent-7', user_message_id: 'msg-sub', status: 'queued',
      content: [{ type: 'text', text: 'subagent restoring message' }], created_at: '2026-01-01T00:00:01Z',
    },
    {
      admission: 'held', prompt_id: 'branch-held', agent_id: 'branch-1', user_message_id: 'msg-branch', status: 'queued',
      content: [{ type: 'text', text: 'branch held message' }], created_at: '2026-01-01T00:00:02Z',
    },
  ];
  root = createRoot(container);
  await act(async () => root!.render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider><MemoryRouter initialEntries={['/s/session-example']}><Routes>
        <Route element={<ConversationShell />}><Route path="/s/:id" element={<SessionRouteView sessionId="session-example" sessions={[]} onToggleSidebar={() => {}} />} /></Route>
      </Routes></MemoryRouter></I18nProvider>
    </QueryClientProvider>));
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  const renderedMessages = [...container.querySelectorAll('[data-user-message]')].map((el) => el.textContent);
  expect(renderedMessages).toEqual(['main restoring message']);
  expect(container.querySelector('[data-pending-retry]')).toBeNull();
});

it('clicking a held message retries the same durable prompt exactly once', async () => {
  const promptId = 'held-prompt';
  const held = {
    admission: 'held' as const, prompt_id: promptId, user_message_id: 'held-message', status: 'queued' as const,
    content: [{ type: 'text' as const, text: 'held body' }], created_at: '2026-01-01T00:00:00Z',
  };
  const resumed = { ...held, admission: 'admitted' as const, status: 'running' as const };
  let sentPromptId = promptId;
  const listeners = new Set<() => void>();
  let state = {
    ...createViewState('session-example'), loaded: true, transcriptReady: true,
    session: { id: 'session-example', title: 'Held prompt', workspace_id: 'workspace-example', ephemeral: false,
      metadata: { cwd: '/example' }, agent_config: { profile: 'agent' }, profile: 'agent', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' },
  };
  const publish = (durableIngress: readonly PromptItem[]) => {
    state = { ...state, durableIngress };
    for (const listener of listeners) listener();
  };
  const sendPrompt = vi.fn(async (input: { promptId?: string; onPreservation?: (persisted: boolean) => void }) => {
    sentPromptId = input.promptId ?? promptId;
    const sent = { ...held, prompt_id: sentPromptId, user_message_id: `${sentPromptId}-message` };
    input.onPreservation?.(true);
    await Promise.resolve();
    publish([sent]);
    await Promise.resolve();
    publish([sent]);
    return sent;
  });
  const resumeDurableIngress = vi.fn(async (id: string, _body: unknown) => {
    const sent = { ...resumed, prompt_id: id, user_message_id: `${id}-message` };
    publish([sent]);
    return sent;
  });
  const controller = {
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    subscribeInterruptedPrompt: () => () => {},
    subscribeAgent: (agentId: string, listener: () => void) => {
      if (agentId !== 'main') return () => {};
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getState: () => state,
    getAgentState: () => state,
    getForest: () => ({ roots: [], byId: {} }),
    getDurableIngress: () => state.durableIngress ?? [],
    sendPrompt,
    resumeDurableIngress,
    open: async () => {}, close() {}, setFocusedAgent() {}, refreshSession: async () => {}, retainHistoryRead: () => () => {},
    contentRefsFor: () => [],
    ...contentRead,
  };
  fixture.controller = controller;
  root = createRoot(container);
  await act(async () => root!.render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider><MemoryRouter initialEntries={['/s/session-example']}><Routes>
        <Route element={<ConversationShell />}><Route path="/s/:id" element={<SessionRouteView sessionId="session-example" sessions={[]} onToggleSidebar={() => {}} />} /></Route>
      </Routes></MemoryRouter></I18nProvider>
    </QueryClientProvider>));
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  const input = composerInput(container);
  await act(async () => {
    setComposerInputValue(input, 'held body');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')!.click(); });
  await act(async () => { await Promise.resolve(); await new Promise(resolve => setTimeout(resolve, 20)); });
  expect(sendPrompt).toHaveBeenCalledTimes(1);
  expect(controller.getState().durableIngress).toHaveLength(1);
  expect(container.querySelector('[data-transcript]')).not.toBeNull();
  const retry = container.querySelector<HTMLButtonElement>('[data-pending-retry]');
  expect(retry).not.toBeNull();
  await act(async () => { retry!.click(); });
  expect(resumeDurableIngress).toHaveBeenCalledTimes(1);
  expect(resumeDurableIngress.mock.calls[0]?.[0]).toBe(sentPromptId);
  expect(resumeDurableIngress.mock.calls[0]?.[1]).toMatchObject({ admission: 'durable', prompt_id: sentPromptId });
  expect(sendPrompt).toHaveBeenCalledTimes(1);
});

it('keeps the admitted body pending until a canonical projection takes over', async () => {
  const promptId = 'delayed-projection';
  const admitted = {
    admission: 'admitted' as const, prompt_id: promptId, user_message_id: 'delayed-message', status: 'running' as const,
    content: [{ type: 'text' as const, text: 'delayed body' }], created_at: '2026-01-01T00:00:00Z',
  };
  let sentPromptId = promptId;
  const listeners = new Set<() => void>();
  let state = {
    ...createViewState('session-example'), loaded: true, transcriptReady: true,
    session: { id: 'session-example', title: 'Delayed projection', workspace_id: 'workspace-example', ephemeral: false,
      metadata: { cwd: '/example' }, agent_config: { profile: 'agent' }, profile: 'agent', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' },
  };
  const publish = (patch: Partial<typeof state>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };
  let finish!: () => void;
  const sendPrompt = vi.fn((input: { promptId?: string; onPreservation?: (persisted: boolean) => void }) => {
    sentPromptId = input.promptId ?? promptId;
    const sent = { ...admitted, prompt_id: sentPromptId, user_message_id: `${sentPromptId}-message` };
    input.onPreservation?.(true);
    return new Promise<PromptItem>(resolve => {
      finish = () => { publish({ durableIngress: [sent] }); resolve(sent); };
    });
  });
  const controller = {
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    subscribeInterruptedPrompt: () => () => {},
    subscribeAgent: (agentId: string, listener: () => void) => {
      if (agentId !== 'main') return () => {};
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getState: () => state,
    getAgentState: () => state,
    getForest: () => ({ roots: [], byId: {} }),
    getDurableIngress: () => state.durableIngress ?? [],
    sendPrompt,
    open: async () => {}, close() {}, setFocusedAgent() {}, refreshSession: async () => {}, retainHistoryRead: () => () => {},
    contentRefsFor: () => [],
    ...contentRead,
  };
  fixture.controller = controller;
  root = createRoot(container);
  await act(async () => root!.render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider><MemoryRouter initialEntries={['/s/session-example']}><Routes>
        <Route element={<ConversationShell />}><Route path="/s/:id" element={<SessionRouteView sessionId="session-example" sessions={[]} onToggleSidebar={() => {}} />} /></Route>
      </Routes></MemoryRouter></I18nProvider>
    </QueryClientProvider>));
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  const input = composerInput(container);
  await act(async () => {
    setComposerInputValue(input, 'delayed body');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')!.click(); });
  const request = sendPrompt.mock.results[0]!.value as Promise<PromptItem>;
  await act(async () => { finish(); await request; await Promise.resolve(); });
  expect(container.querySelector('[data-optimistic-status]')).not.toBeNull();
  await act(async () => {
    publish({
      blocks: [{ kind: 'user', id: 'canonical-delayed', promptId: sentPromptId, text: 'delayed body', promptStatus: 'running', createdAt: '2026-01-01T00:00:01Z' }],
    });
    await new Promise(resolve => setTimeout(resolve, 20));
  });
  expect(container.querySelector('[data-optimistic-status]')).toBeNull();
  expect(container.querySelector('[data-user-message="canonical-delayed"]')?.textContent).toContain('delayed body');
});

it('updates a late saved-session classification without reacquiring the controller or dropping the draft', async () => {
  writeDraft('session-example', 'late classification draft');
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const render = (sessions: readonly import('@kiki/protocol').Session[]) => root!.render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider><MemoryRouter initialEntries={['/s/session-example']}><Routes>
        <Route element={<ConversationShell />}><Route path="/s/:id" element={<SessionRouteView sessionId="session-example" sessions={sessions} onToggleSidebar={() => {}} />} /></Route>
      </Routes></MemoryRouter></I18nProvider>
    </QueryClientProvider>,
  );
  root = createRoot(container);
  await act(async () => render([]));
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  expect(fixture.acquires).toBe(1);
  expect(fixture.persistenceHints).toContain('unknown');
  const saved = {
    id: 'session-example', title: 'Late saved classification', workspace_id: 'workspace-example', ephemeral: false,
    metadata: { cwd: '/example' }, agent_config: { profile: 'agent' }, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:01Z',
  } as unknown as import('@kiki/protocol').Session;
  await act(async () => render([saved]));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  expect(fixture.acquires).toBe(1);
  expect(fixture.releases).toBe(0);
  expect(fixture.persistenceHints.at(-1)).toBe('saved');
  expect(readDraft('session-example')).toBe('late classification draft');
});

it('keeps unknown sends recoverable through an empty snapshot, restores only by user action, and retires authoritative ack', async () => {
  preserveSubmission({ sessionId: 'session-example', agentId: 'main', promptId: 'one', createdAt: '2026-01-01T00:00:00Z',
    content: [{ type: 'text', text: 'saved with an image' }, { type: 'image', source: { kind: 'base64', media_type: 'image/png', data: 'AAAA' } }] });
  root = createRoot(container);
  const state = createViewState('session-example');
  await act(async () => root!.render(<I18nProvider><SubmissionRecovery sessionId="session-example" state={state} /></I18nProvider>));
  expect(container.textContent).toContain('not confirmed as sent');
  expect(readDraft('session-example')).toBe('');
  expect(readUnconfirmedSubmissions('session-example')).toHaveLength(1);
  await act(async () => root!.render(<I18nProvider><SubmissionRecovery sessionId="session-example" state={{ ...state, queuedPromptIds: ['one'] }} /></I18nProvider>));
  expect(container.querySelector('[data-submission-recovery]')).toBeNull();
  expect(readUnconfirmedSubmissions('session-example')).toEqual([]);
  expect(readDraft('session-example')).toBe('');
});

it('moves an unconfirmed send into the composer in one click, or drops it once the user says it arrived', async () => {
  preserveSubmission({ sessionId: 'session-example', agentId: 'main', promptId: 'one', createdAt: '2026-01-01T00:00:00Z',
    content: [{ type: 'text', text: 'saved with an image' }, { type: 'image', source: { kind: 'base64', media_type: 'image/png', data: 'AAAA' } }] });
  preserveSubmission({ sessionId: 'session-example', agentId: 'main', promptId: 'two', createdAt: '2026-01-01T00:00:01Z',
    content: [{ type: 'text', text: 'already delivered' }] });
  root = createRoot(container);
  const state = createViewState('session-example');
  await act(async () => root!.render(<I18nProvider><SubmissionRecovery sessionId="session-example" state={state} /></I18nProvider>));
  expect(container.textContent).toContain('2 messages were not confirmed as sent');
  const rows = () => [...container.querySelectorAll('[data-submission-recovery-item]')];
  const action = (row: Element, label: string) => [...row.querySelectorAll('button')].find(button => button.textContent === label)!;
  await act(async () => action(rows()[0]!, 'Put back in composer').click());
  expect(readDraft('session-example')).toBe('saved with an image');
  expect(readComposerState('session-example').attachments).toHaveLength(1);
  expect(readUnconfirmedSubmissions('session-example').map(item => item.promptId)).toEqual(['two']);
  expect(rows()).toHaveLength(1);
  await act(async () => action(rows()[0]!, 'It arrived').click());
  expect(readDraft('session-example')).toBe('saved with an image');
  expect(readUnconfirmedSubmissions('session-example')).toEqual([]);
  expect(container.querySelector('[data-submission-recovery]')).toBeNull();
});

it('isolates main SubmissionRecovery from subagent unconfirmed sends and restores subagent items into the child draftKey', async () => {
  const childDraftKey = JSON.stringify(['local', 'session-example', 'sub-1']);
  preserveSubmission({
    sessionId: 'session-example',
    agentId: 'sub-1',
    promptId: 'child-unconfirmed',
    createdAt: '2026-01-01T00:00:00Z',
    content: [{ type: 'text', text: 'subagent only payload' }],
  });
  root = createRoot(container);
  const state = createViewState('session-example');

  // Main dock must NOT display or restore the subagent's unconfirmed submission.
  await act(async () => root!.render(
    <I18nProvider><SubmissionRecovery sessionId="session-example" agentId="main" draftKey="session-example" state={state} /></I18nProvider>,
  ));
  expect(container.querySelector('[data-submission-recovery]')).toBeNull();
  expect(readUnconfirmedSubmissions('session-example', 'sub-1')).toHaveLength(1);

  // Child dock displays the subagent's item and restores it strictly into the child's draftKey.
  await act(async () => root!.render(
    <I18nProvider><SubmissionRecovery sessionId="session-example" agentId="sub-1" draftKey={childDraftKey} state={state} /></I18nProvider>,
  ));
  const row = container.querySelector('[data-submission-recovery-item]')!;
  expect(row).not.toBeNull();
  const restoreBtn = [...row.querySelectorAll('button')].find(button => button.textContent === 'Put back in composer')!;
  await act(async () => restoreBtn.click());
  expect(readDraft('session-example')).toBe('');
  expect(readDraft(childDraftKey)).toBe('subagent only payload');
  expect(readUnconfirmedSubmissions('session-example', 'sub-1')).toEqual([]);

  // A new unconfirmed backup arriving while the child dock is ALREADY mounted stays hidden while in flight,
  // then appears immediately once steerStatus flips to unconfirmed without requiring a remount.
  const sendingState = {
    ...state,
    blocks: [{ kind: 'user' as const, id: 'user-child-live', promptId: 'child-live', text: 'live unconfirmed', createdAt: '2026-01-01T00:00:01Z', steerStatus: 'sending' as const }],
  };
  await act(async () => {
    preserveSubmission({
      sessionId: 'session-example',
      agentId: 'sub-1',
      promptId: 'child-live',
      createdAt: '2026-01-01T00:00:01Z',
      content: [{ type: 'text', text: 'live unconfirmed' }],
    });
    root!.render(
      <I18nProvider><SubmissionRecovery sessionId="session-example" agentId="sub-1" draftKey={childDraftKey} state={sendingState} /></I18nProvider>,
    );
  });
  expect(container.querySelector('[data-submission-recovery]')).toBeNull();

  const unconfirmedState = {
    ...state,
    blocks: [{ kind: 'user' as const, id: 'user-child-live', promptId: 'child-live', text: 'live unconfirmed', createdAt: '2026-01-01T00:00:01Z', steerStatus: 'unconfirmed' as const }],
  };
  await act(async () => root!.render(
    <I18nProvider><SubmissionRecovery sessionId="session-example" agentId="sub-1" draftKey={childDraftKey} state={unconfirmedState} /></I18nProvider>,
  ));
  expect(container.querySelector('[data-submission-recovery-item]')?.textContent).toContain('live unconfirmed');
});

it('hides in-flight preserved submissions and retires backups matched by durableIngress or userMessageId', async () => {
  const inFlight = preserveSubmission(
    {
      sessionId: 'session-example',
      agentId: 'main',
      promptId: 'main-in-flight',
      content: [{ type: 'text', text: 'normal in-flight prompt' }],
      createdAt: '2026-01-01T00:00:01Z',
    },
    { inFlight: true },
  );
  const state = createViewState('session-example');
  root = createRoot(container);
  await act(async () => root!.render(
    <I18nProvider><SubmissionRecovery sessionId="session-example" agentId="main" draftKey="session-example" state={state} /></I18nProvider>,
  ));
  expect(container.querySelector('[data-submission-recovery]')).toBeNull();

  await act(async () => { inFlight.releaseFlight(); });
  expect(container.querySelector('[data-submission-recovery-item]')?.textContent).toContain('normal in-flight prompt');

  const withDurableIngress = {
    ...state,
    durableIngress: [{
      prompt_id: 'main-in-flight',
      user_message_id: 'um-in-flight',
      agent_id: 'main',
      status: 'queued' as const,
      admission: 'held' as const,
      content: [{ type: 'text' as const, text: 'normal in-flight prompt' }],
      created_at: '2026-01-01T00:00:01Z',
    }],
  };
  await act(async () => root!.render(
    <I18nProvider><SubmissionRecovery sessionId="session-example" agentId="main" draftKey="session-example" state={withDurableIngress} /></I18nProvider>,
  ));
  expect(container.querySelector('[data-submission-recovery]')).toBeNull();
  inFlight.acknowledge();
});


it('hides idle partial prompt records from the composer footer and ordinary 1-item queue, and surfaces inline header continuation during held ingress', async () => {
  fixture.queued = false;
  fixture.partialPrompts = true;
  fixture.durableIngress = undefined;
  root = createRoot(container);
  await act(async () => root!.render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider><MemoryRouter initialEntries={['/s/session-example']}><Routes>
        <Route element={<ConversationShell />}><Route path="/s/:id" element={<SessionRouteView sessionId="session-example" sessions={[]} onToggleSidebar={() => {}} />} /></Route>
      </Routes></MemoryRouter></I18nProvider>
    </QueryClientProvider>));
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  expect(container.querySelector('[data-composer-status-line] [data-prompt-records-remainder]')).toBeNull();
  expect(container.querySelector('[data-header-toggle="queue"]')).toBeNull();
  expect(container.querySelector('[data-queue-count]')).toBeNull();
  expect(fixture.loadEntities).not.toHaveBeenCalled();

  // Ordinary 1-item queue in a long session (`prompts: { returned: 8, total: 12, hasMore: true }`
  // from completed history) must NOT show the continuation refresh button.
  await act(async () => { root!.unmount(); root = undefined; });
  fixture.queued = true;
  root = createRoot(container);
  await act(async () => root!.render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider><MemoryRouter initialEntries={['/s/session-example']}><Routes>
        <Route element={<ConversationShell />}><Route path="/s/:id" element={<SessionRouteView sessionId="session-example" sessions={[]} onToggleSidebar={() => {}} />} /></Route>
      </Routes></MemoryRouter></I18nProvider>
    </QueryClientProvider>));
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  expect(container.querySelector('[data-composer-status-line] [data-prompt-records-remainder]')).toBeNull();
  const quietQueueToggle = container.querySelector<HTMLButtonElement>('[data-header-toggle="queue"]');
  expect(quietQueueToggle).not.toBeNull();
  await act(async () => quietQueueToggle!.click());
  expect(container.querySelector('[data-content-continuation-action]')).toBeNull();
  expect(container.querySelector('[data-continuation-row="prompt"]')).toBeNull();

  // When durableIngress has a held item (or queue saturates the returned window),
  // continuation renders inline inside QueueStrip's header (never in a separate row below ol).
  await act(async () => { root!.unmount(); root = undefined; });
  fixture.durableIngress = [{
    admission: 'held',
    prompt_id: 'held-1',
    user_message_id: 'msg-held-1',
    status: 'queued',
    content: [{ type: 'text', text: 'held prompt' }],
    created_at: '2026-01-01T00:00:00Z',
  }];
  root = createRoot(container);
  await act(async () => root!.render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider><MemoryRouter initialEntries={['/s/session-example']}><Routes>
        <Route element={<ConversationShell />}><Route path="/s/:id" element={<SessionRouteView sessionId="session-example" sessions={[]} onToggleSidebar={() => {}} />} /></Route>
      </Routes></MemoryRouter></I18nProvider>
    </QueryClientProvider>));
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  const queueToggle = container.querySelector<HTMLButtonElement>('[data-header-toggle="queue"]');
  expect(queueToggle).not.toBeNull();
  await act(async () => queueToggle!.click());
  const action = container.querySelector<HTMLButtonElement>('[data-queue-strip] header [data-content-continuation-action]');
  expect(action).not.toBeNull();
  expect(container.querySelector('[data-continuation-row="prompt"]')).toBeNull();
  expect(action?.getAttribute('title')).toContain('8 / 12 message records loaded');
  expect(container.textContent).not.toContain('8 / 12 message records loaded');
  await act(async () => action!.click());
  expect(fixture.loadEntities).toHaveBeenCalledExactlyOnceWith('main', 'prompt');
  expect(container.querySelector('[data-composer-input][contenteditable]')).not.toBeNull();
});

it('reads session structure silently without showing a pending disclosure until a read errors', async () => {
  fixture.queued = false;
  fixture.structureUnread = true;
  root = createRoot(container);
  await act(async () => root!.render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider><MemoryRouter initialEntries={['/s/session-example']}><Routes>
        <Route element={<ConversationShell />}><Route path="/s/:id" element={<SessionRouteView sessionId="session-example" sessions={[]} onToggleSidebar={() => {}} />} /></Route>
      </Routes></MemoryRouter></I18nProvider>
    </QueryClientProvider>));
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  expect(fixture.beginRead).toHaveBeenCalledExactlyOnceWith('main', { kind: 'snapshot', id: '' }, ['session'], true, expect.arrayContaining([['session', 'title'], ['session', 'metadata', 'cwd']]));
  expect(fixture.loadContent).not.toHaveBeenCalled();
  expect(container.querySelector('[data-session-remainder]')).toBeNull();

  await act(async () => { root!.unmount(); root = undefined; });
  fixture.structureError = true;
  root = createRoot(container);
  await act(async () => root!.render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider><MemoryRouter initialEntries={['/s/session-example']}><Routes>
        <Route element={<ConversationShell />}><Route path="/s/:id" element={<SessionRouteView sessionId="session-example" sessions={[]} onToggleSidebar={() => {}} />} /></Route>
      </Routes></MemoryRouter></I18nProvider>
    </QueryClientProvider>));
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  await act(async () => { container.querySelector<HTMLButtonElement>('[data-session-remainder-toggle]')!.click(); });
  const action = container.querySelector<HTMLButtonElement>('[data-continuation-kind="session"] [data-content-continuation-action]');
  expect(action).not.toBeNull();
  expect(action?.disabled).toBe(false);
});

it('releases the visible snapshot demand when the session view leaves', async () => {
  fixture.queued = false;
  fixture.structureUnread = true;
  root = createRoot(container);
  await act(async () => root!.render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider><MemoryRouter initialEntries={['/s/session-example']}><Routes>
        <Route element={<ConversationShell />}><Route path="/s/:id" element={<SessionRouteView sessionId="session-example" sessions={[]} onToggleSidebar={() => {}} />} /></Route>
      </Routes></MemoryRouter></I18nProvider>
    </QueryClientProvider>));
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  expect(fixture.beginRead).toHaveBeenCalledTimes(1);
  expect(fixture.releaseRead).not.toHaveBeenCalled();
  await act(async () => { root!.unmount(); root = undefined; });
  expect(fixture.releaseRead).toHaveBeenCalledTimes(1);
  expect(fixture.loadContent).not.toHaveBeenCalled();
});


it('renders the canonical queue again after a fresh controller mount without resubmitting messages', async () => {
  const actual = await vi.importActual<typeof import('@kiki/session-core/session')>('@kiki/session-core/session');
  const submit = vi.fn();
  let receive: Parameters<import('@kiki/klient/session-view').SessionViewFacade['subscribe']>[1] | undefined;
  const createController = () => {
    const view: import('@kiki/klient/session-view').SessionViewFacade = {
      snapshot: vi.fn(async () => ({
        as_of_seq: 10, epoch: 'session-epoch',
        session: { id: 'session-example', title: 'Queue recovery example', workspace_id: 'workspace-example',
          metadata: { cwd: '/example' }, agent_config: { model: 'example/model', profile: 'agent' },
          created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
          busy: false, usage: emptySessionUsage(), permission_rules: [], message_count: 0, last_seq: 10 },
        messages: { items: [], has_more: false }, in_flight_turn: null, pending_approvals: [], pending_questions: [],
      } satisfies import('@kiki/protocol').SessionSnapshotResponse)),
      transcript: { page: vi.fn(), catchUp: vi.fn() },
      subscribe: (_input, listener) => {
        receive = listener;
        return { updateSessionCursor() {}, setTranscriptGrades() {}, updateTranscriptCursor() {}, restart() {}, nudge() {}, close() {} };
      },
    };
    return new actual.SessionController({ submitPrompt: submit } as unknown as import('@kiki/session-core/transport').SessionTransport,
      view, 'session-example');
  };
  const render = async () => {
    root = createRoot(container);
    await act(async () => root!.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <I18nProvider><MemoryRouter initialEntries={['/s/session-example']}><Routes>
          <Route element={<ConversationShell />}><Route path="/s/:id" element={<SessionRouteView sessionId="session-example" sessions={[]} onToggleSidebar={() => {}} />} /></Route>
        </Routes></MemoryRouter></I18nProvider>
      </QueryClientProvider>));
    for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  };
  const baseline = async () => {
    await act(async () => {
      receive!({ type: 'transcript', generation: 1, event: {
        type: 'transcript.reset', session_id: 'session-example', agent_id: 'main', grade: 'delta',
        cursor: { seq: 1, epoch: 'transcript-epoch' }, coverage: { kind: 'full', hasMoreOlder: false },
        snapshot: { items: [], tasks: [], interactions: [], attachments: [], todos: [], meta: {}, prompts: [
          { promptId: 'saved-one', userMessageId: 'saved-one', status: 'queued', queuePosition: 1,
            content: [{ type: 'text', text: 'First saved message' }], createdAt: '2026-01-01T00:00:00Z' },
          { promptId: 'saved-two', userMessageId: 'saved-two', status: 'queued', queuePosition: 0,
            content: [{ type: 'text', text: 'Second saved message' }], createdAt: '2026-01-01T00:00:01Z' },
        ] },
      } });
      await new Promise(resolve => setTimeout(resolve, 40));
    });
  };
  for (let mount = 0; mount < 2; mount++) {
    fixture.controller = createController();
    await render();
    expect(composerInput(container).disabled).toBe(false);
    await baseline();
    expect(container.querySelector('[data-queue-count]')?.textContent).toContain('2');
    const toggle = container.querySelector<HTMLButtonElement>('[data-header-toggle="queue"]');
    if (container.querySelector('[data-queue-item]') === null) await act(async () => toggle!.click());
    expect([...container.querySelectorAll('[data-queue-item]')].map(row => row.getAttribute('data-queue-item'))).toEqual(['saved-two', 'saved-one']);
    expect(container.textContent).toContain('First saved message');
    expect(container.textContent).toContain('Second saved message');
    expect(submit).not.toHaveBeenCalled();
    await act(async () => root!.unmount());
    root = undefined;
  }
});


it('updates an appended queue from the transcript event before REST finishes, without repeating the pending message in the timeline', async () => {
  const actual = await vi.importActual<typeof import('@kiki/session-core/session')>('@kiki/session-core/session');
  let acknowledge!: (result: import('@kiki/protocol').PromptSubmitResult) => void;
  const submit = vi.fn((_sessionId: string, _input: import('@kiki/protocol').PromptSubmission) => new Promise<import('@kiki/protocol').PromptSubmitResult>(resolve => { acknowledge = resolve; }));
  let receive!: Parameters<import('@kiki/klient/session-view').SessionViewFacade['subscribe']>[1];
  const view: import('@kiki/klient/session-view').SessionViewFacade = {
    snapshot: vi.fn(async () => ({ as_of_seq: 10, epoch: 'session-epoch',
      session: { id: 'session-example', title: 'Temporary append example', workspace_id: 'workspace-example',
        metadata: { cwd: '/example', ephemeral: true }, agent_config: { model: 'example/model', profile: 'agent' },
        created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
        busy: true, usage: emptySessionUsage(), permission_rules: [], message_count: 0, last_seq: 10 },
      messages: { items: [], has_more: false }, in_flight_turn: null, pending_approvals: [], pending_questions: [],
    } satisfies import('@kiki/protocol').SessionSnapshotResponse)),
    transcript: { page: vi.fn(), catchUp: vi.fn() },
    subscribe: (_input, listener) => {
      receive = listener;
      return { updateSessionCursor() {}, setTranscriptGrades() {}, updateTranscriptCursor() {}, restart() {}, nudge() {}, close() {} };
    },
  };
  fixture.controller = new actual.SessionController({ submitPrompt: submit } as unknown as import('@kiki/session-core/transport').SessionTransport, view, 'session-example');
  root = createRoot(container);
  await act(async () => root!.render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider><MemoryRouter initialEntries={['/s/session-example']}><Routes>
        <Route element={<ConversationShell />}><Route path="/s/:id" element={<SessionRouteView sessionId="session-example" sessions={[]} onToggleSidebar={() => {}} />} /></Route>
      </Routes></MemoryRouter></I18nProvider>
    </QueryClientProvider>));
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  await act(async () => {
    receive({ type: 'transcript', generation: 1, event: {
      type: 'transcript.reset', session_id: 'session-example', agent_id: 'main', grade: 'delta',
      cursor: { seq: 1, epoch: 'transcript-epoch' }, coverage: { kind: 'full', hasMoreOlder: false },
      snapshot: { items: [{ kind: 'turn', turnId: 'active-turn', ordinal: 1, state: 'running', origin: { kind: 'user' }, prompt: 'Earlier message', steps: [] }],
        tasks: [], interactions: [], attachments: [], todos: [], meta: {}, prompts: [] },
    } });
    await new Promise(resolve => setTimeout(resolve, 40));
  });
  await act(async () => {
    const input = composerInput(container);
    setComposerInputValue(input, 'Append this ordinary message');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(readDraft('session-example')).toBe('Append this ordinary message');
  expect(composerInput(container).disabled).toBe(false);
  const send = container.querySelector<HTMLButtonElement>('button[aria-label="Queue prompt"], button[aria-label="Send message"]');
  expect(send).not.toBeNull();
  expect(send?.disabled, send?.title).toBe(false);
  await act(async () => { send!.click(); });
  expect(submit).toHaveBeenCalledTimes(1);
  const submission = submit.mock.calls[0]![1] as import('@kiki/protocol').PromptSubmission;
  expect(submission.model).toBeUndefined();
  expect(submission.thinking).toBeUndefined();
  expect(container.querySelector('[data-transcript]')?.textContent).toContain('Append this ordinary message');
  const prompt = { promptId: submission.prompt_id!, userMessageId: 'message-appended', status: 'queued' as const,
    content: submission.content, createdAt: '2026-01-01T00:00:02Z', queuePosition: 0 };
  await act(async () => {
    receive({ type: 'transcript', generation: 1, event: {
      type: 'transcript.reset', session_id: 'session-example', agent_id: 'main', grade: 'delta',
      cursor: { seq: 2, epoch: 'transcript-epoch' }, coverage: { kind: 'full', hasMoreOlder: false },
      snapshot: { items: [], tasks: [], interactions: [], attachments: [], todos: [], meta: {}, prompts: [prompt] },
    } });
    await new Promise(resolve => setTimeout(resolve, 40));
  });
  expect(container.querySelector('[data-queue-count]')?.textContent).toContain('1');
  const toggle = container.querySelector<HTMLButtonElement>('[data-header-toggle="queue"]')!;
  await act(async () => { toggle.click(); });
  expect(container.querySelector('[data-queue-item]')?.textContent).toContain('Append this ordinary message');
  expect(container.querySelector('[data-queue-runtime-controls]')).toBeNull();
  expect(container.querySelector('[data-transcript]')?.textContent).not.toContain('Append this ordinary message');
  await act(async () => { acknowledge({ prompt_id: prompt.promptId, user_message_id: prompt.userMessageId,
    status: 'queued', content: prompt.content, created_at: prompt.createdAt, append_timing: 'agent_idle' }); });
  expect(container.querySelectorAll('[data-queue-item]')).toHaveLength(1);
  expect(container.querySelector('[data-transcript]')?.textContent).not.toContain('Append this ordinary message');
});


it.each([false, true])('accepts a send before delayed presentation dependencies settle (baseline=%s)', async (hasBaseline) => {
  const actual = await vi.importActual<typeof import('@kiki/session-core/session')>('@kiki/session-core/session');
  let releaseDependencies!: () => void;
  fixture.dependencies = new Promise<void>(resolve => { releaseDependencies = resolve; });
  let acknowledge!: (result: import('@kiki/protocol').PromptSubmitResult) => void;
  const submit = vi.fn((_sessionId: string, _input: import('@kiki/protocol').PromptSubmission) => new Promise<import('@kiki/protocol').PromptSubmitResult>(resolve => { acknowledge = resolve; }));
  let receive!: Parameters<import('@kiki/klient/session-view').SessionViewFacade['subscribe']>[1];
  let releaseHistory!: (page: Awaited<ReturnType<import('@kiki/klient/session-view').SessionViewFacade['transcript']['page']>>) => void;
  const page = vi.fn(() => new Promise<Awaited<ReturnType<import('@kiki/klient/session-view').SessionViewFacade['transcript']['page']>>>(resolve => { releaseHistory = resolve; }));
  const view: import('@kiki/klient/session-view').SessionViewFacade = {
    snapshot: vi.fn(async () => ({ as_of_seq: 10, epoch: 'session-epoch',
      session: { id: 'session-example', title: 'Early send example', workspace_id: 'workspace-example', metadata: { cwd: '/example' },
        agent_config: { model: 'example/model', profile: 'agent' }, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
        busy: false, usage: emptySessionUsage(), permission_rules: [], message_count: 0, last_seq: 10 },
      messages: { items: [], has_more: false }, in_flight_turn: null, pending_approvals: [], pending_questions: [],
    } satisfies import('@kiki/protocol').SessionSnapshotResponse)),
    transcript: { page, catchUp: vi.fn() },
    subscribe: (_input, listener) => { receive = listener; return { updateSessionCursor() {}, setTranscriptGrades() {}, updateTranscriptCursor() {}, restart() {}, nudge() {}, close() {} }; },
  };
  const controller = new actual.SessionController({ submitPrompt: submit } as unknown as import('@kiki/session-core/transport').SessionTransport, view, 'session-example');
  fixture.controller = controller;
  const turn = (ordinal: number, text: string) => ({ kind: 'turn' as const, turnId: `t${ordinal}`, ordinal, state: 'completed' as const, origin: { kind: 'user' as const }, prompt: text, steps: [] });
  const baseline = async () => act(async () => {
    receive({ type: 'transcript', generation: 1, event: { type: 'transcript.reset', session_id: 'session-example', agent_id: 'main', grade: 'delta',
      cursor: { seq: 1, epoch: 'transcript-epoch' }, coverage: { kind: 'unknown', hasMoreOlder: true }, read: { source: 'cold', readiness: 'partial', reason: 'source_unverified' },
      snapshot: { items: [turn(2, 'Latest retained message')], hasMoreOlder: true, tasks: [], interactions: [], attachments: [], todos: [], meta: {}, prompts: [] } } });
    await new Promise(resolve => setTimeout(resolve, 40));
  });
  root = createRoot(container);
  await act(async () => root!.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <I18nProvider><MemoryRouter initialEntries={['/s/session-example']}><Routes><Route element={<ConversationShell />}><Route path="/s/:id" element={<SessionRouteView sessionId="session-example" sessions={[]} onToggleSidebar={() => {}} />} /></Route></Routes></MemoryRouter></I18nProvider>
  </QueryClientProvider>));
  for (let index = 0; index < 4; index += 1) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  let loading: Promise<boolean> | undefined;
  if (hasBaseline) { await baseline(); await act(async () => { loading = controller.loadOlderMessages(); }); }
  await act(async () => {
    const input = composerInput(container);
    expect(input.disabled).toBe(false);
    setComposerInputValue(input, 'Send without waiting for history');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const send = container.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')!;
  expect(send?.disabled, send?.title).toBe(false);
  await act(async () => { send.click(); });
  expect(submit).toHaveBeenCalledTimes(1);
  expect(container.querySelector('[data-transcript]')?.textContent).toContain('Send without waiting for history');
  if (!hasBaseline) await baseline();
  const submission = submit.mock.calls[0]![1];
  await act(async () => {
    receive({ type: 'transcript', generation: 1, event: { type: 'transcript.ops', session_id: 'session-example', agent_id: 'main', cursor: { seq: 2, epoch: 'transcript-epoch' }, through_seq: 2,
      ops: [{ op: 'turn.upsert', turn: { ...turn(3, 'Send without waiting for history'), promptId: submission.prompt_id, message: { messageId: submission.prompt_id!, role: 'user', revision: 0, provenance: { source: 'engine' } }, state: 'running' } }] } });
    acknowledge({ prompt_id: submission.prompt_id!, user_message_id: submission.prompt_id!, status: 'running', content: submission.content, created_at: '2026-01-01T00:00:02Z' });
    await new Promise(resolve => setTimeout(resolve, 40));
  });
  expect([...container.querySelectorAll('[data-user-message]')].filter(row => row.textContent === 'Send without waiting for history')).toHaveLength(1);
  expect(container.querySelector('[data-submission-pending]')).toBeNull();
  await act(async () => {
    if (hasBaseline) { releaseHistory({ session_id: 'session-example', agent_id: 'main', items: [turn(1, 'Older message')], tasks: [], interactions: [], attachments: [], todos: [], prompts: [], meta: {}, agents: [], pending_interactions: [], has_more: false, coverage: { kind: 'unknown', hasMoreOlder: true }, read: { source: 'cold', readiness: 'partial' } }); await loading; }
    releaseDependencies();
    await new Promise(resolve => setTimeout(resolve, 40));
  });
  expect([...container.querySelectorAll('[data-user-message]')].map(row => row.textContent)).toEqual(hasBaseline
    ? ['Older message', 'Latest retained message', 'Send without waiting for history']
    : ['Latest retained message', 'Send without waiting for history']);
});


it.each(['session_media', 'blobref'] as const)('restores serialized queued %s originals for preview, cancel and replacement', async source => {
  const hash = 'a'.repeat(64);
  const fileId = source === 'blobref' ? `blobref:main:${hash}` : 'saved-image';
  const content: import('@kiki/protocol').MessageContent[] = JSON.parse(JSON.stringify([
    { type: 'text', text: 'saved with image' },
    { type: 'image', name: 'saved.png', source: source === 'blobref' ? { kind: 'url', url: `blobref:image/png;${hash}` } : { kind: 'session_media', file_id: fileId } },
    { type: 'image', name: 'inline.png', source: { kind: 'base64', media_type: 'image/png', data: 'AAAA' } },
  ]));
  const holdQueued = vi.fn(async () => {});
  const replaceQueued = vi.fn(async () => {});
  const controller = {
    state: { ...createViewState('session-example'), loaded: true, transcriptReady: true,
      session: { id: 'session-example', title: 'Queue edit', workspace_id: 'workspace-example', metadata: { cwd: '/example' }, agent_config: { model: 'example/model', profile: 'agent' }, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' },
      blocks: [{ kind: 'user', id: 'queued-example', promptId: 'queued-example', promptStatus: 'queued', text: 'saved with image', queuedContent: content, media: [{ kind: 'image', fileId, name: 'saved.png' }], createdAt: '2026-01-01T00:00:00Z' }], queuedPromptIds: ['queued-example'] },
    subscribe: () => () => {}, subscribeInterruptedPrompt: () => () => {}, subscribeAgent: () => () => {},
    getState: () => controller.state, getAgentState: () => controller.state, getForest: () => ({ roots: [], byId: {} }),
    open: async () => {}, close() {}, setFocusedAgent() {}, refreshSession: async () => {}, retainHistoryRead: () => () => {},
    contentRefsFor: () => [], ...contentRead, holdQueued, replaceQueued,
  };
  fixture.controller = controller;
  const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII='), c => c.codePointAt(0) ?? 0);
  fixture.readPreview.mockResolvedValue({ bytes: png, mime: 'image/png', name: 'saved.png' });
  root = createRoot(container);
  await act(async () => root!.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><I18nProvider><MemoryRouter initialEntries={['/s/session-example']}><Routes><Route element={<ConversationShell />}><Route path="/s/:id" element={<SessionRouteView sessionId="session-example" sessions={[]} onToggleSidebar={() => {}} />} /></Route></Routes></MemoryRouter></I18nProvider></QueryClientProvider>));
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  await act(async () => container.querySelector<HTMLButtonElement>('[data-header-toggle="queue"]')!.click());
  const edit = () => container.querySelector<HTMLButtonElement>('[aria-label="Edit queued prompt"]')!;
  await act(async () => edit().click());
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  expect(fixture.readPreview).toHaveBeenCalledWith('session-example', fileId, { timeoutMs: 5000, signal: expect.any(AbortSignal), mediaType: source === 'blobref' ? 'image/png' : undefined });
  expect(fixture.readMedia).not.toHaveBeenCalled();
  expect(container.querySelector('[data-context-tray] img')?.getAttribute('src')).toMatch(/^data:image\/png;base64,/);
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Cancel editing"]')!.click());
  expect(replaceQueued).not.toHaveBeenCalled();
  expect(controller.state.blocks[0]?.queuedContent).toEqual(content);
  await act(async () => edit().click());
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Confirm edit"]')!.click());
  expect(replaceQueued).toHaveBeenCalledWith('queued-example', 'saved with image', content.slice(1), undefined, 'main', undefined);
  fixture.readPreview.mockRejectedValue(new ApiError({ code: 40407, msg: "Original unavailable", data: null }));
  await act(async () => edit().click());
  for (let i = 0; i < 3; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  expect(container.querySelector<HTMLButtonElement>('[aria-label="Confirm edit"]')!.disabled).toBe(false);
  expect(container.querySelector('[data-attachment-chips]')?.textContent).toContain("saved.png");
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Confirm edit"]')!.click());
  expect(replaceQueued).toHaveBeenLastCalledWith("queued-example", "saved with image", content.slice(1), undefined, "main", undefined);
  expect(holdQueued).toHaveBeenCalledWith("queued-example", false, "main", expect.any(String));
  fixture.readPreview.mockRejectedValue(new ApiError({ code: 40001, msg: 'No image preview', data: null }));
  await act(async () => edit().click());
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  expect(container.querySelector<HTMLButtonElement>('[aria-label="Confirm edit"]')!.disabled).toBe(false);
  expect(fixture.readMedia).not.toHaveBeenCalled();
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Confirm edit"]')!.click());
  expect(replaceQueued).toHaveBeenLastCalledWith('queued-example', 'saved with image', content.slice(1), undefined, 'main', undefined);
});


it.each([
  ['ordinary', false, false], ['ordinary', true, false], ['now', false, false], ['now', true, false],
  ['ordinary', false, true], ['ordinary', true, true], ['now', false, true], ['now', true, true],
] as const)('snapshots multiple selections for %s send and preserves new entries after rejection=%s, detached=%s', async (mode, rejected, detached) => {
  const first = createQuote('first passage');
  const second = createQuote('second passage');
  fixture.scopeId = detached ? 'remote:lab' : undefined;
  const key = qualifyPlaceDraftKey(fixture.scopeId, 'session-example');
  if (detached) {
    writeDraft('session-example', 'root draft');
    writeDraft(key, 'remote draft');
  }
  writeComposerState(key, { attachments: [], annotations: [], quotes: [first, second], permissionMode: undefined, planMode: undefined, planGate: undefined, goalObjective: undefined, modelOverride: undefined, effortOverride: undefined });
  let accept!: (value: unknown) => void;
  let reject!: (reason: Error) => void;
  let callbacks!: { onPreservation: (persisted: boolean) => void; onAcknowledged: () => void; content: import('@kiki/protocol').MessageContent[] };
  const send = vi.fn((input: typeof callbacks) => { callbacks = input; return new Promise((resolve, fail) => { accept = resolve; reject = fail; }); });
  const controller = {
    state: { ...createViewState('session-example'), loaded: true, transcriptReady: true, busy: mode === 'now',
      session: { id: 'session-example', title: 'Selection send', workspace_id: 'workspace-example', metadata: { cwd: '/example' }, agent_config: { model: 'example/model', profile: 'agent' }, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' } },
    subscribe: () => () => {}, subscribeInterruptedPrompt: () => () => {}, subscribeAgent: () => () => {},
    getState: () => controller.state, getAgentState: () => controller.state, getForest: () => ({ roots: [], byId: {} }),
    open: async () => {}, close() {}, setFocusedAgent() {}, refreshSession: async () => {}, retainHistoryRead: () => () => {},
    sendPrompt: send, sendPromptNow: send, ...contentRead,
  };
  fixture.controller = controller;
  root = createRoot(container);
  await act(async () => root!.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><I18nProvider><MemoryRouter initialEntries={['/s/session-example']}><Routes><Route element={<ConversationShell />}><Route path="/s/:id" element={<SessionRouteView sessionId="session-example" sessions={[]} onToggleSidebar={() => {}} />} /></Route></Routes></MemoryRouter></I18nProvider></QueryClientProvider>));
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  expect(container.querySelectorAll('[data-composer-notes-pill]')).toHaveLength(1);
  const input = composerInput(container);
  await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: mode === 'now', bubbles: true, cancelable: true })));
  expect(send).toHaveBeenCalledTimes(1);
  const text = callbacks.content.find(part => part.type === 'text')!;
  expect(text).toMatchObject({ type: 'text', text: expect.stringContaining('first passage') });
  expect(text).toMatchObject({ type: 'text', text: expect.stringContaining('second passage'), presentation: { spans: [expect.objectContaining({ quote: 'first passage' }), expect.objectContaining({ quote: 'second passage' })] } });
  await act(async () => callbacks.onPreservation(true));
  expect(container.querySelectorAll('[data-composer-notes-pill]')).toHaveLength(0);
  await act(async () => container.querySelector<HTMLButtonElement>('[data-fixture-quote]')!.click());
  const newer = readComposerState(key).annotations![0]!;
  if (detached) { await act(async () => root!.unmount()); root = undefined; }
  await act(async () => {
    if (rejected) reject(new Error('Submit refused'));
    else { callbacks.onAcknowledged(); accept(mode === 'now' ? { outcome: 'delivered' } : { status: 'queued', prompt_id: 'submitted-example' }); }
  });
  if (detached) {
    expect(readDraft('session-example')).toBe('root draft');
    expect(readDraft(key)).toBe(rejected ? 'remote draft' : '');
  }
  const retained = readComposerState(key).annotations!;
  expect(retained.map(item => item.id)).toEqual(rejected ? [first.id, second.id, newer.id] : [newer.id]);
  expect(new Set(retained.map(item => item.id)).size).toBe(retained.length);
});

it.each(['failed', 'cancelled'] as const)('restores draft and selection after a durable send-now %s admission', async admission => {
  const first = createQuote('retained before admission');
  writeDraft('session-example', 'retry this message');
  writeComposerState('session-example', { attachments: [], annotations: [], quotes: [first], permissionMode: undefined, planMode: undefined, planGate: undefined, goalObjective: undefined, modelOverride: undefined, effortOverride: undefined });
  let callbacks!: { onPreservation?: (persisted: boolean) => void; content: import('@kiki/protocol').MessageContent[] };
  let resolveResult!: (result: { outcome: typeof admission }) => void;
  const send = vi.fn((input: typeof callbacks) => {
    callbacks = input;
    return new Promise<{ outcome: typeof admission }>(resolve => { resolveResult = resolve; });
  });
  const controller = {
    state: { ...createViewState('session-example'), loaded: true, transcriptReady: true, busy: true, abortableTurnId: 'turn-example',
      session: { id: 'session-example', title: 'Admission recovery', workspace_id: 'workspace-example', metadata: { cwd: '/example' }, agent_config: { model: 'example/model', profile: 'agent' }, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' } },
    subscribe: () => () => {}, subscribeInterruptedPrompt: () => () => {}, subscribeAgent: () => () => {},
    getState: () => controller.state, getAgentState: () => controller.state, getForest: () => ({ roots: [], byId: {} }),
    open: async () => {}, close() {}, setFocusedAgent() {}, refreshSession: async () => {}, retainHistoryRead: () => () => {},
    sendPrompt: send, sendPromptNow: send, ...contentRead,
  };
  fixture.controller = controller;
  root = createRoot(container);
  await act(async () => root!.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><I18nProvider><MemoryRouter initialEntries={['/s/session-example']}><Routes><Route element={<ConversationShell />}><Route path="/s/:id" element={<SessionRouteView sessionId="session-example" sessions={[]} onToggleSidebar={() => {}} />} /></Route></Routes></MemoryRouter></I18nProvider></QueryClientProvider>));
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  const input = composerInput(container);
  await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })));
  expect(send).toHaveBeenCalledTimes(1);
  expect(callbacks.content.find(part => part.type === 'text')).toMatchObject({ text: expect.stringContaining('retry this message') });
  await act(async () => callbacks.onPreservation?.(true));
  expect(readDraft('session-example')).toBe('');
  expect(container.querySelectorAll('[data-composer-notes-pill]')).toHaveLength(0);
  await act(async () => container.querySelector<HTMLButtonElement>('[data-fixture-quote]')!.click());
  const pending = send.mock.results[0]!.value as Promise<{ outcome: typeof admission }>;
  await act(async () => {
    resolveResult({ outcome: admission });
    await pending;
    await Promise.resolve();
  });
  expect(readDraft('session-example')).toContain('retry this message');
  expect(composerInput(container).value).toContain('retry this message');
  const retained = readComposerState('session-example').annotations!;
  expect(retained.map(item => item.id)).toEqual([first.id, retained[1]!.id]);
  expect(retained[1]!.quote).toBe('new passage');
});

it('keeps a saved-but-failed durable send on its bubble, out of the composer and without a toast', async () => {
  writeDraft('session-example', 'keep off the composer');
  const failed: PromptItem = {
    admission: 'failed', prompt_id: 'saved-failed', user_message_id: 'saved-failed-message', status: 'failed' as never,
    content: [{ type: 'text', text: 'keep off the composer' }], created_at: '2026-01-01T00:00:00Z',
  };
  let resolveResult!: (result: PromptItem) => void;
  const send = vi.fn((input: { promptId?: string; onPreservation?: (persisted: boolean) => void }) => {
    input.onPreservation?.(true);
    return new Promise<PromptItem>(resolve => { resolveResult = resolve; });
  });
  const controller = {
    state: { ...createViewState('session-example'), loaded: true, transcriptReady: true, durableIngress: [failed],
      session: { id: 'session-example', title: 'Saved failure', workspace_id: 'workspace-example', metadata: { cwd: '/example' }, agent_config: { model: 'example/model', profile: 'agent' }, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' } },
    subscribe: () => () => {}, subscribeInterruptedPrompt: () => () => {}, subscribeAgent: () => () => {},
    getState: () => controller.state, getAgentState: () => controller.state, getForest: () => ({ roots: [], byId: {} }),
    getDurableIngress: () => controller.state.durableIngress ?? [],
    open: async () => {}, close() {}, setFocusedAgent() {}, refreshSession: async () => {}, retainHistoryRead: () => () => {},
    contentRefsFor: () => [], sendPrompt: send, ...contentRead,
  };
  fixture.controller = controller;
  root = createRoot(container);
  await act(async () => root!.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><I18nProvider><MemoryRouter initialEntries={['/s/session-example']}><Routes><Route element={<ConversationShell />}><Route path="/s/:id" element={<SessionRouteView sessionId="session-example" sessions={[]} onToggleSidebar={() => {}} />} /></Route></Routes></MemoryRouter></I18nProvider></QueryClientProvider>));
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  const input = composerInput(container);
  await act(async () => {
    setComposerInputValue(input, 'keep off the composer');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')!.click(); });
  expect(send).toHaveBeenCalledTimes(1);
  expect(readDraft('session-example')).toBe('');
  const request = send.mock.results[0]!.value as Promise<PromptItem>;
  await act(async () => { resolveResult(failed); await request; await Promise.resolve(); });
  // The server kept the message, so the composer, the unconfirmed-send record
  // and a toast all stay out of it: recovery lives on the "not sent" bubble
  // (the durable record stays, so the timeline keeps a row for the retry).
  expect(readDraft('session-example')).toBe('');
  expect(fixture.pushToast).not.toHaveBeenCalled();
  expect(readUnconfirmedSubmissions('session-example')).toEqual([]);
  expect(container.querySelector('[data-optimistic-status]')).toBeNull();
  expect(container.querySelector('[data-user-message="admission-saved-failed"]')?.textContent).toContain('keep off the composer');
});

it('migrates a legacy draft quote and restores all serialized queued quotes through cancel and replacement', async () => {
  writeComposerState('session-example', { attachments: [], annotations: [], quote: 'legacy passage', permissionMode: undefined, planMode: undefined, planGate: undefined, goalObjective: undefined, modelOverride: undefined, effortOverride: undefined });
  const carry = selectionCarryoverPresentation([], [createQuote('queued first'), createQuote('queued second')]);
  const content = JSON.parse(JSON.stringify([{ type: 'text', text: `${carry.prefix}queued body`, presentation: carry.presentation }]));
  const replaceQueued = vi.fn(async () => {});
  const controller = {
    state: { ...createViewState('session-example'), loaded: true, transcriptReady: true,
      session: { id: 'session-example', title: 'Selection queue', workspace_id: 'workspace-example', metadata: { cwd: '/example' }, agent_config: { model: 'example/model', profile: 'agent' }, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' },
      blocks: [{ kind: 'user', id: 'queued-example', promptId: 'queued-example', promptStatus: 'queued', text: content[0].text, presentation: carry.presentation, queuedContent: content, createdAt: '2026-01-01T00:00:00Z' }], queuedPromptIds: ['queued-example'] },
    subscribe: () => () => {}, subscribeInterruptedPrompt: () => () => {}, subscribeAgent: () => () => {},
    getState: () => controller.state, getAgentState: () => controller.state, getForest: () => ({ roots: [], byId: {} }),
    open: async () => {}, close() {}, setFocusedAgent() {}, refreshSession: async () => {}, retainHistoryRead: () => () => {},
    contentRefsFor: () => [], ...contentRead, holdQueued: vi.fn(async () => {}), replaceQueued,
  };
  fixture.controller = controller;
  root = createRoot(container);
  await act(async () => root!.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><I18nProvider><MemoryRouter initialEntries={['/s/session-example']}><Routes><Route element={<ConversationShell />}><Route path="/s/:id" element={<SessionRouteView sessionId="session-example" sessions={[]} onToggleSidebar={() => {}} />} /></Route></Routes></MemoryRouter></I18nProvider></QueryClientProvider>));
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  expect(readComposerState('session-example').annotations?.map(item => [item.quote, item.comment])).toEqual([['legacy passage', '']]);
  await act(async () => container.querySelector<HTMLButtonElement>('[data-header-toggle="queue"]')!.click());
  const edit = async () => { await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Edit queued prompt"]')!.click()); await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); }); };
  await edit();
  const quoteTitles = (selector: string) => [...container.querySelectorAll(selector)].map(item => item.getAttribute('title'));
  const noteTitles = () => [...document.querySelectorAll('[data-composer-note] > span[title]:first-child')].map(item => item.getAttribute('title'));
  if (document.querySelector('[data-composer-notes-panel]') === null) await act(async () => container.querySelector<HTMLButtonElement>('[data-composer-notes-pill]')!.click());
  expect(noteTitles()).toEqual(['queued first', 'queued second']);
  expect(quoteTitles('[data-queue-item="queued-example"] [data-quote-chip]')).toEqual(['queued first', 'queued second']);
  expect(composerInput(container).value).toBe('queued body');
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Cancel editing"]')!.click());
  if (document.querySelector('[data-composer-notes-panel]') === null) await act(async () => container.querySelector<HTMLButtonElement>('[data-composer-notes-pill]')!.click());
  expect(noteTitles()).toEqual(['legacy passage']);
  expect(replaceQueued).not.toHaveBeenCalled();
  await edit();
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Confirm edit"]')!.click());
  if (document.querySelector('[data-composer-notes-panel]') === null) await act(async () => container.querySelector<HTMLButtonElement>('[data-composer-notes-pill]')!.click());
  expect(replaceQueued).toHaveBeenCalledWith('queued-example', content[0].text, [], carry.presentation, 'main', undefined);
  expect(noteTitles()).toEqual(['legacy passage']);
});


it('cancels pending queued previews, restores the parked draft and rejects late results across reopen and unmount', async () => {
  const savedQuote = createQuote('parked passage');
  writeDraft('session-example', 'parked draft');
  writeComposerState('session-example', { attachments: [], annotations: [], quotes: [savedQuote], permissionMode: undefined, planMode: undefined, planGate: undefined, goalObjective: undefined, modelOverride: undefined, effortOverride: undefined });
  const content: import('@kiki/protocol').MessageContent[] = [
    { type: 'text', text: 'queued image body' },
    { type: 'image', name: 'saved.png', source: { kind: 'session_media', file_id: 'saved-image' } },
  ];
  const holdQueued = vi.fn(async () => {});
  const replaceQueued = vi.fn(async () => {});
  const controller = {
    state: { ...createViewState('session-example'), loaded: true, transcriptReady: true,
      session: { id: 'session-example', title: 'Loading queue image', workspace_id: 'workspace-example', metadata: { cwd: '/example' }, agent_config: { model: 'example/model', profile: 'agent' }, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' },
      blocks: [{ kind: 'user', id: 'queued-example', promptId: 'queued-example', promptStatus: 'queued', text: 'queued image body', queuedContent: content, media: [{ kind: 'image', fileId: 'saved-image', name: 'saved.png' }], createdAt: '2026-01-01T00:00:00Z' }], queuedPromptIds: ['queued-example'] },
    subscribe: () => () => {}, subscribeInterruptedPrompt: () => () => {}, subscribeAgent: () => () => {},
    getState: () => controller.state, getAgentState: () => controller.state, getForest: () => ({ roots: [], byId: {} }),
    open: async () => {}, close() {}, setFocusedAgent() {}, refreshSession: async () => {}, retainHistoryRead: () => () => {},
    contentRefsFor: () => [], ...contentRead, holdQueued, replaceQueued,
  };
  fixture.controller = controller;
  type Preview = { bytes: Uint8Array; mime: string; name: string };
  const pending: { resolve: (result: Preview) => void; signal: AbortSignal }[] = [];
  fixture.readPreview.mockImplementation((_session, _file, options: { signal: AbortSignal }) => new Promise<Preview>((resolve) => { pending.push({ resolve, signal: options.signal }); }));
  root = createRoot(container);
  await act(async () => root!.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><I18nProvider><MemoryRouter initialEntries={['/s/session-example']}><Routes><Route element={<ConversationShell />}><Route path="/s/:id" element={<SessionRouteView sessionId="session-example" sessions={[]} onToggleSidebar={() => {}} />} /></Route></Routes></MemoryRouter></I18nProvider></QueryClientProvider>));
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  await act(async () => container.querySelector<HTMLButtonElement>('[data-header-toggle="queue"]')!.click());
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Edit queued prompt"]')!.click());
  expect(pending).toHaveLength(1);
  expect(fixture.readMedia).not.toHaveBeenCalled();
  const input = () => composerInput(container);
  const confirm = () => container.querySelector<HTMLButtonElement>('[aria-label="Confirm edit"]')!;
  const cancel = () => container.querySelector<HTMLButtonElement>('[aria-label="Cancel editing"]')!;
  expect(input().disabled).toBe(false);
  expect(input().value).toBe('queued image body');
  expect(confirm().disabled).toBe(false);
  expect(cancel().disabled).toBe(false);
  expect(holdQueued).toHaveBeenCalledWith('queued-example', true, 'main', expect.any(String));
  await act(async () => cancel().click());
  expect(pending[0]!.signal.aborted).toBe(true);
  expect(input().value).toBe('parked draft');
  expect(readComposerState('session-example').annotations).toEqual([{ ...savedQuote, comment: '' }]);
  expect(replaceQueued).not.toHaveBeenCalled();
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Edit queued prompt"]')!.click());
  expect(pending).toHaveLength(2);
  const preview = { bytes: Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII='), char => char.codePointAt(0) ?? 0), mime: 'image/png', name: 'saved.png' };
  await act(async () => { pending[0]!.resolve(preview); });
  expect(container.querySelector('[data-context-tray] img')).toBeNull();
  expect(pending[1]!.signal.aborted).toBe(false);
  await act(async () => {
    setComposerInputValue(input(), 'typed queued edit');
    input().dispatchEvent(new Event('input', { bubbles: true }));
    pending[1]!.resolve(preview);
  });
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(container.querySelector('[data-context-tray] img')?.getAttribute('src')).toMatch(/^data:image\/png;base64,/);
  });
  expect(input().value).toBe('typed queued edit');
  expect(confirm().disabled).toBe(false);
  await act(async () => confirm().click());
  expect(replaceQueued).toHaveBeenCalledWith('queued-example', 'typed queued edit', content.slice(1), undefined, 'main', undefined);
  expect(input().value).toBe('parked draft');
  expect(readComposerState('session-example').annotations).toEqual([{ ...savedQuote, comment: '' }]);
  expect(controller.state.blocks[0]!.queuedContent).toEqual(content);
  expect(holdQueued).toHaveBeenCalledWith('queued-example', false, 'main', expect.any(String));
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Edit queued prompt"]')!.click());
  expect(pending).toHaveLength(3);
  await act(async () => { root!.unmount(); root = undefined; });
  expect(pending[2]!.signal.aborted).toBe(true);
  await act(async () => { pending[2]!.resolve(preview); });
  expect(readDraft('session-example')).toBe('parked draft');
  expect(readComposerState('session-example').annotations).toEqual([{ ...savedQuote, comment: '' }]);
});

it('keeps truncated queued content non-editable until hydrated while keeping cancel active, seeds hydrated selection carryovers, and releases late hold completions on exit', async () => {
  const savedQuote = createQuote('parked note');
  writeDraft('session-example', 'parked draft');
  writeComposerState('session-example', { attachments: [], annotations: [], quotes: [savedQuote], permissionMode: undefined, planMode: undefined, planGate: undefined, goalObjective: undefined, modelOverride: undefined, effortOverride: undefined });
  const carry = selectionCarryoverPresentation([], [createQuote('hydrated first'), createQuote('hydrated second')]);
  const fullText = carry.prefix + 'complete hydrated queued body';
  const fullContent: import('@kiki/protocol').MessageContent[] = [
    { type: 'text', text: fullText, presentation: carry.presentation },
    { type: 'image', name: 'retained.png', source: { kind: 'session_media', file_id: 'retained-img' } },
  ];
  const holds: [string, boolean][] = [];
  const pendingTrueHolds: { resolve: (held: boolean) => void }[] = [];
  let failHold = true;
  const holdQueued = vi.fn((promptId: string, held: boolean) => {
    holds.push([promptId, held]);
    if (!held) return Promise.resolve(true);
    if (failHold) return Promise.reject(new Error('hold timeout'));
    return new Promise<boolean>((resolve) => { pendingTrueHolds.push({ resolve }); });
  });
  const hydrations: { resolve: (content: import('@kiki/protocol').MessageContent[]) => void; signal: AbortSignal }[] = [];
  const readQueuedPromptContent = vi.fn((_promptId: string, signal: AbortSignal) => new Promise<import('@kiki/protocol').MessageContent[]>((resolve) => { hydrations.push({ resolve, signal }); }));
  const replaceQueued = vi.fn(async () => {});
  let incomplete = true;
  const controller = {
    state: { ...createViewState('session-example'), loaded: true, transcriptReady: true,
      session: { id: 'session-example', title: 'Queue hydration', workspace_id: 'workspace-example', metadata: { cwd: '/example' }, agent_config: { model: 'example/model', profile: 'agent' }, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' },
      blocks: [{ kind: 'user', id: 'queued-example', promptId: 'queued-example', promptStatus: 'queued', text: 'truncated...', queuedContent: [{ type: 'text', text: 'truncated...' }], createdAt: '2026-01-01T00:00:00Z' }], queuedPromptIds: ['queued-example'] },
    subscribe: () => () => {}, subscribeInterruptedPrompt: () => () => {}, subscribeAgent: () => () => {},
    getState: () => controller.state, getAgentState: () => controller.state, getForest: () => ({ roots: [], byId: {} }),
    open: async () => {}, close() {}, setFocusedAgent() {}, refreshSession: async () => {}, retainHistoryRead: () => () => {},
    contentRefsFor: () => incomplete ? [{ source: { kind: 'prompt' as const, id: 'queued-example' }, revision: 'r1', path: ['content', 0, 'text'], kind: 'text' as const, offset: 12, total: fullText.length }] : [],
    ...contentRead, holdQueued, readQueuedPromptContent, replaceQueued,
  };
  fixture.controller = controller;
  fixture.readPreview.mockRejectedValue(new Error('thumbnail 500'));
  root = createRoot(container);
  await act(async () => root!.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><I18nProvider><MemoryRouter initialEntries={['/s/session-example']}><Routes><Route element={<ConversationShell />}><Route path="/s/:id" element={<SessionRouteView sessionId="session-example" sessions={[]} onToggleSidebar={() => {}} />} /></Route></Routes></MemoryRouter></I18nProvider></QueryClientProvider>));
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  await act(async () => container.querySelector<HTMLButtonElement>('[data-header-toggle="queue"]')!.click());
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Edit queued prompt"]')!.click());
  const input = () => composerInput(container);
  const confirm = () => container.querySelector<HTMLButtonElement>('[aria-label="Confirm edit"]')!;
  const cancel = () => container.querySelector<HTMLButtonElement>('[aria-label="Cancel editing"]')!;
  expect(input().disabled).toBe(true);
  expect(input().getAttribute('contenteditable')).toBe('false');
  expect(confirm().disabled).toBe(true);
  expect(cancel().disabled).toBe(false);
  expect(hydrations).toHaveLength(1);
  await act(async () => cancel().click());
  expect(hydrations[0]!.signal.aborted).toBe(true);
  expect(input().disabled).toBe(false);
  expect(input().value).toBe('parked draft');

  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Edit queued prompt"]')!.click());
  expect(hydrations).toHaveLength(2);
  expect(input().disabled).toBe(true);
  await act(async () => {
    setComposerInputValue(input(), 'edited truncated prefix only');
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(readDraft('session-example')).toBe('truncated...');

  await act(async () => { hydrations[1]!.resolve(fullContent); await new Promise(resolve => setTimeout(resolve, 20)); });
  expect(input().disabled).toBe(false);
  expect(input().value).toBe('complete hydrated queued body');
  if (document.querySelector('[data-composer-notes-panel]') === null) await act(async () => container.querySelector<HTMLButtonElement>('[data-composer-notes-pill]')!.click());
  const noteTitles = () => [...document.querySelectorAll('[data-composer-note] > span[title]:first-child')].map(item => item.getAttribute('title'));
  expect(noteTitles()).toEqual(['hydrated first', 'hydrated second']);
  expect(confirm().disabled).toBe(false);
  await act(async () => confirm().click());
  expect(replaceQueued).toHaveBeenCalledWith('queued-example', fullText, fullContent.slice(1), carry.presentation, 'main', undefined);

  failHold = false;
  incomplete = false;
  holds.length = 0;
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Edit queued prompt"]')!.click());
  expect(confirm().disabled).toBe(false);
  expect(pendingTrueHolds.length).toBeGreaterThan(0);
  await act(async () => cancel().click());
  const releasesBeforeLateHold = holds.filter(([, held]) => !held).length;
  await act(async () => {
    for (const entry of pendingTrueHolds) entry.resolve(true);
    await new Promise(resolve => setTimeout(resolve, 20));
  });
  expect(holds.filter(([, held]) => !held).length).toBeGreaterThan(releasesBeforeLateHold);
  expect(holds.at(-1)).toEqual(['queued-example', false]);
});

it('sends expectedRevision on queue edit save and quick attachment delete, and preserves draft on revision conflict (Q1)', async () => {
  const imagePart: import('@kiki/protocol').MessageContent = {
    type: 'image',
    name: 'shot.png',
    source: { kind: 'session_media', file_id: 'img-shot' },
  };
  const content: import('@kiki/protocol').MessageContent[] = [
    { type: 'text', text: 'queued body rev 5' },
    imagePart,
  ];
  let serverRevision = 5;
  const replaceCalls: Array<readonly unknown[]> = [];
  const replaceQueued = vi.fn(async (...args: unknown[]) => {
    replaceCalls.push(args);
    const expectedRevision = args[5] as number | undefined;
    if (expectedRevision !== serverRevision) {
      throw new ApiError({ code: 40001, msg: 'Queued prompt revision mismatch', data: null });
    }
    serverRevision += 1;
  });
  const readQueuedPromptContent = vi.fn(async () => content);
  const holdQueued = vi.fn(async () => true);
  const controller = {
    state: {
      ...createViewState('session-example'),
      loaded: true,
      transcriptReady: true,
      busy: true,
      session: {
        id: 'session-example',
        title: 'Queue revision guard',
        workspace_id: 'workspace-example',
        metadata: { cwd: '/example' },
        agent_config: { model: 'example/model', profile: 'agent' },
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      },
      blocks: [
        {
          kind: 'user' as const,
          id: 'queued-rev',
          promptId: 'queued-rev',
          promptStatus: 'queued' as const,
          text: 'queued body rev 5',
          queuedContent: content,
          media: [{ kind: 'image' as const, fileId: 'img-shot', name: 'shot.png' }],
          createdAt: '2026-01-01T00:00:00Z',
        },
      ],
      queuedPromptIds: ['queued-rev'],
      queuedPromptMeta: {
        'queued-rev': { appendTiming: 'agent_idle' as const, revision: 5, content },
      },
    },
    subscribe: () => () => {},
    subscribeInterruptedPrompt: () => () => {},
    subscribeAgent: () => () => {},
    getState: () => controller.state,
    getAgentState: () => controller.state,
    getForest: () => ({ roots: [], byId: {} }),
    open: async () => {},
    close() {},
    setFocusedAgent() {},
    refreshSession: async () => {},
    retainHistoryRead: () => () => {},
    contentRefsFor: () => [],
    ...contentRead,
    readQueuedPromptContent,
    holdQueued,
    replaceQueued,
  };
  fixture.controller = controller;
  fixture.readPreview.mockRejectedValue(new Error('no preview needed'));
  root = createRoot(container);
  await act(async () => root!.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><I18nProvider><MemoryRouter initialEntries={['/s/session-example']}><Routes><Route element={<ConversationShell />}><Route path="/s/:id" element={<SessionRouteView sessionId="session-example" sessions={[]} onToggleSidebar={() => {}} />} /></Route></Routes></MemoryRouter></I18nProvider></QueryClientProvider>));
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  await act(async () => container.querySelector<HTMLButtonElement>('[data-header-toggle="queue"]')!.click());

  // 1. Quick-delete attachment passes exact expectedRevision=5 (arg 6) and agentId='main' (arg 5).
  await act(async () => container.querySelector<HTMLButtonElement>('[data-queue-item="queued-rev"] [aria-label="Remove shot.png"]')!.click());
  await vi.waitFor(() => {
    expect(replaceQueued).toHaveBeenCalledTimes(1);
  });
  expect(replaceQueued).toHaveBeenNthCalledWith(1, 'queued-rev', 'queued body rev 5', [], undefined, 'main', 5);

  // Sync local revision to 6 after successful quick-delete, then start editing.
  controller.state = {
    ...controller.state,
    queuedPromptMeta: {
      'queued-rev': { appendTiming: 'agent_idle', revision: 6, content },
    },
  };
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Edit queued prompt"]')!.click());
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  const input = composerInput(container);
  await act(async () => {
    setComposerInputValue(input, 'my conflicted draft');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });

  // 2. Another client updates timing/content concurrently -> serverRevision advances to 7.
  serverRevision = 7;
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Confirm edit"]')!.click());
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });

  // Stale edit sent expectedRevision=6, was rejected, and user's unsaved draft stays in the editor!
  expect(replaceQueued).toHaveBeenNthCalledWith(2, 'queued-rev', 'my conflicted draft', content.slice(1), undefined, 'main', 6);
  expect(composerInput(container).value).toBe('my conflicted draft');
  expect(container.querySelector('[aria-label="Confirm edit"]')).not.toBeNull();
});

it('passes consistent per-editor ownerId across hold acquire, renew, reopen, and release so concurrent editors never drop each other (Q2)', async () => {
  const heldOwnersByPrompt = new Map<string, Set<string>>();
  const holdEvents: Array<{ promptId: string; held: boolean; agentId: string | undefined; ownerId: string | undefined }> = [];
  const renewCallbacks: Array<() => void> = [];
  const realSetInterval = globalThis.setInterval;
  const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
    if (timeout === QUEUE_EDIT_HOLD_RENEW_MS && typeof handler === 'function') {
      renewCallbacks.push(() => { handler(); });
    }
    return realSetInterval(handler, timeout, ...args);
  }) as typeof setInterval);
  const holdQueued = vi.fn(async (promptId: string, held: boolean, agentId?: string, ownerId?: string) => {
    holdEvents.push({ promptId, held, agentId, ownerId });
    const key = ownerId ?? '';
    let owners = heldOwnersByPrompt.get(promptId);
    if (held) {
      if (owners === undefined) {
        owners = new Set();
        heldOwnersByPrompt.set(promptId, owners);
      }
      owners.add(key);
    } else if (owners !== undefined) {
      owners.delete(key);
      if (owners.size === 0) heldOwnersByPrompt.delete(promptId);
    }
    return true;
  });
  const makeState = () => ({
    ...createViewState('session-example'),
    loaded: true,
    transcriptReady: true,
    busy: true,
    session: {
      id: 'session-example',
      title: 'Multi-owner holds',
      workspace_id: 'workspace-example',
      metadata: { cwd: '/example' },
      agent_config: { model: 'example/model', profile: 'agent' },
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    },
    blocks: [
      { kind: 'user' as const, id: 'p1', promptId: 'p1', promptStatus: 'queued' as const, text: 'first queued', queuedContent: [{ type: 'text' as const, text: 'first queued' }], createdAt: '2026-01-01T00:00:00Z' },
      { kind: 'user' as const, id: 'p2', promptId: 'p2', promptStatus: 'queued' as const, text: 'second queued', queuedContent: [{ type: 'text' as const, text: 'second queued' }], createdAt: '2026-01-01T00:00:00Z' },
    ],
    queuedPromptIds: ['p1', 'p2'],
    queuedPromptMeta: {
      p1: { appendTiming: 'agent_idle' as const, revision: 1, content: [{ type: 'text' as const, text: 'first queued' }] },
      p2: { appendTiming: 'agent_idle' as const, revision: 2, content: [{ type: 'text' as const, text: 'second queued' }] },
    },
  });
  const sharedState = makeState();
  const controller = {
    state: sharedState,
    subscribe: () => () => {},
    subscribeInterruptedPrompt: () => () => {},
    subscribeAgent: () => () => {},
    getState: () => controller.state,
    getAgentState: () => controller.state,
    getForest: () => ({ roots: [], byId: {} }),
    open: async () => {},
    close() {},
    setFocusedAgent() {},
    refreshSession: async () => {},
    retainHistoryRead: () => () => {},
    contentRefsFor: () => [],
    ...contentRead,
    holdQueued,
    replaceQueued: vi.fn(async () => {}),
  };
  fixture.controller = controller;
  const container2 = document.createElement('div');
  document.body.append(container2);
  const root2 = createRoot(container2);
  root = createRoot(container);
  const renderView = () => (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider>
        <MemoryRouter initialEntries={['/s/session-example']}>
          <Routes>
            <Route element={<ConversationShell />}>
              <Route path="/s/:id" element={<SessionRouteView sessionId="session-example" sessions={[]} onToggleSidebar={() => {}} />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </I18nProvider>
    </QueryClientProvider>
  );
  try {
    await act(async () => {
      root!.render(renderView());
      root2.render(renderView());
    });
    for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-header-toggle="queue"]')!.click();
      container2.querySelector<HTMLButtonElement>('[data-header-toggle="queue"]')!.click();
    });

    // Window 1 and Window 2 both start editing p1 -> distinct non-empty UUID owners!
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-queue-item="p1"] [aria-label="Edit queued prompt"]')!.click();
      container2.querySelector<HTMLButtonElement>('[data-queue-item="p1"] [aria-label="Edit queued prompt"]')!.click();
    });
    expect(holdEvents).toHaveLength(2);
    const owner1 = holdEvents[0]!.ownerId;
    const owner2 = holdEvents[1]!.ownerId;
    expect(typeof owner1).toBe('string');
    expect(owner1!.length).toBeGreaterThan(0);
    expect(typeof owner2).toBe('string');
    expect(owner2!.length).toBeGreaterThan(0);
    expect(owner1).not.toBe(owner2);
    expect(holdEvents[0]!.agentId).toBe('main');
    expect(holdEvents[1]!.agentId).toBe('main');
    expect(heldOwnersByPrompt.get('p1')).toEqual(new Set([owner1, owner2]));

    // Hold renewal passes the exact same non-empty ownerId for each open editor.
    expect(renewCallbacks.length).toBeGreaterThanOrEqual(2);
    await act(async () => {
      renewCallbacks[0]!();
      renewCallbacks[1]!();
    });
    expect(holdEvents.slice(2, 4)).toEqual([
      { promptId: 'p1', held: true, agentId: 'main', ownerId: owner1 },
      { promptId: 'p1', held: true, agentId: 'main', ownerId: owner2 },
    ]);

    // Window 2 cancels p1 -> releases only owner2; owner1 stays held!
    await act(async () => {
      container2.querySelector<HTMLButtonElement>('[aria-label="Cancel editing"]')!.click();
    });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    expect(heldOwnersByPrompt.get('p1')).toEqual(new Set([owner1]));

    // Window 2 opens p2 -> distinct row p2 gets owner3 without touching owner1 on p1!
    await act(async () => {
      container2.querySelector<HTMLButtonElement>('[data-queue-item="p2"] [aria-label="Edit queued prompt"]')!.click();
    });
    const owner3 = holdEvents.find((event) => event.promptId === 'p2' && event.held)?.ownerId;
    expect(typeof owner3).toBe('string');
    expect(owner3).not.toBe(owner1);
    expect(heldOwnersByPrompt.get('p1')).toEqual(new Set([owner1]));
    expect(heldOwnersByPrompt.get('p2')).toEqual(new Set([owner3]));

    // Window 1 cancels p1 and immediately reopens p1 -> releases owner1 and acquires fresh owner4!
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Cancel editing"]')!.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-queue-item="p1"] [aria-label="Edit queued prompt"]')!.click();
    });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    const owner4 = holdEvents.filter((event) => event.promptId === 'p1' && event.held).at(-1)?.ownerId;
    expect(typeof owner4).toBe('string');
    expect(owner4).not.toBe(owner1);
    expect(heldOwnersByPrompt.get('p1')).toEqual(new Set([owner4]));
    expect(heldOwnersByPrompt.get('p2')).toEqual(new Set([owner3]));

    // Window 1 cancels p1 and Window 2 cancels p2 -> all holds clear cleanly with matching owners.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Cancel editing"]')!.click();
      container2.querySelector<HTMLButtonElement>('[aria-label="Cancel editing"]')!.click();
    });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    expect(heldOwnersByPrompt.size).toBe(0);
  } finally {
    setIntervalSpy.mockRestore();
    await act(async () => { root2.unmount(); });
    container2.remove();
  }
});

describe('the session announcer', () => {
  const announcer = () => container.querySelector<HTMLElement>('[data-session-announcer]');
  const queuedBlock = (id: string) => ({
    kind: 'user' as const, id, promptId: id, promptStatus: 'queued' as const,
    text: `queued ${id}`, createdAt: '2026-01-01T00:00:00Z',
  });

  function stubController(initial: { busy: boolean; queuedIds: readonly string[]; pendingInteraction?: SessionPendingInteraction }) {
    const listeners = new Set<() => void>();
    let state = {
      ...createViewState('session-example'), loaded: true, transcriptReady: true,
      session: { id: 'session-example', title: 'Announcer example', workspace_id: 'workspace-example', ephemeral: false,
        metadata: { cwd: '/example' }, agent_config: { profile: 'agent' }, profile: 'agent', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' },
      busy: initial.busy,
      pendingInteraction: initial.pendingInteraction ?? ('none' as const),
      blocks: initial.queuedIds.map(queuedBlock),
      queuedPromptIds: [...initial.queuedIds],
    };
    const publish = (patch: { busy?: boolean; queuedIds?: readonly string[]; pendingInteraction?: SessionPendingInteraction }) => {
      const queuedIds = patch.queuedIds ?? state.queuedPromptIds;
      state = { ...state,
        busy: patch.busy ?? state.busy,
        pendingInteraction: patch.pendingInteraction ?? state.pendingInteraction,
        blocks: queuedIds.map(queuedBlock),
        queuedPromptIds: [...queuedIds],
      };
      for (const listener of listeners) listener();
    };
    fixture.controller = {
      subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      subscribeInterruptedPrompt: () => () => {},
      subscribeAgent: (agentId: string, listener: () => void) => {
        if (agentId !== 'main') return () => {};
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      getState: () => state,
      getAgentState: () => state,
      getForest: () => ({ roots: [], byId: {} }),
      getDurableIngress: () => [],
      open: async () => {}, close() {}, setFocusedAgent() {}, refreshSession: async () => {}, retainHistoryRead: () => () => {},
      contentRefsFor: () => [],
      ...contentRead,
    };
    return { publish };
  }

  async function mountSession(route = '/s/session-example'): Promise<void> {
    root = createRoot(container);
    await act(async () => root!.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <I18nProvider><MemoryRouter initialEntries={[route]}><Routes>
          <Route element={<ConversationShell />}><Route path="/s/:id/*" element={<SessionRouteView sessionId="session-example" sessions={[]} onToggleSidebar={() => {}} />} /></Route>
        </Routes></MemoryRouter></I18nProvider>
      </QueryClientProvider>));
    for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  }

  it('announces working with the live queue count, and the count tracks the canonical queue', async () => {
    const { publish } = stubController({ busy: true, queuedIds: ['q-1'] });
    await mountSession();
    expect(announcer()?.textContent).toBe('Kiki is working · 1 queued');
    expect(container.querySelector('[data-queue-count]')?.textContent).toContain('1');

    await act(async () => {
      publish({ queuedIds: ['q-1', 'q-2'] });
      await new Promise(resolve => setTimeout(resolve, 20));
    });
    // The enqueue is confirmed in the same breath as the working state, and the
    // number is the session's canonical queue — the same one the strip shows.
    expect(announcer()?.textContent).toBe('Kiki is working · 2 queued');
    expect(container.querySelector('[data-queue-count]')?.textContent).toContain('2');
  });

  it('keeps a pending approval above the queue', async () => {
    stubController({ busy: true, queuedIds: ['q-1'], pendingInteraction: 'approval' });
    await mountSession();
    expect(announcer()?.textContent).toBe('Awaiting approval');
  });

  it('says plain working while busy with an empty queue, and repeats nothing on a same-state render', async () => {
    const { publish } = stubController({ busy: true, queuedIds: [] });
    await mountSession();
    expect(announcer()?.textContent).toBe('Kiki is working');
    // A re-render over unchanged state (a timer tick elsewhere in the view)
    // must not produce a new announcement: the text is a pure state function.
    await act(async () => {
      publish({});
      await new Promise(resolve => setTimeout(resolve, 20));
    });
    expect(announcer()?.textContent).toBe('Kiki is working');
  });

  it('stays silent while idle with an empty queue', async () => {
    stubController({ busy: false, queuedIds: [] });
    await mountSession();
    expect(announcer()?.textContent).toBe('');
  });

  it('mounts exactly one announcer in the main view branch', async () => {
    stubController({ busy: true, queuedIds: ['q-1'] });
    await mountSession();
    expect(container.querySelectorAll('[data-session-announcer]')).toHaveLength(1);
    // The agent-workspace branch mounts the same component from its own early
    // return, so the two can never coexist; mounting that branch needs the full
    // workspace surface and is left to the GUI slot rather than jsdom.
  });
});

describe('live composer mode controls', () => {
  async function mountLiveComposer() {
    fixture.live = true;
    root = createRoot(container);
    await act(async () => root!.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <I18nProvider><MemoryRouter initialEntries={['/s/session-example']}><Routes>
          <Route element={<ConversationShell />}><Route path="/s/:id" element={<SessionRouteView sessionId="session-example" sessions={[]} onToggleSidebar={() => {}} />} /></Route>
        </Routes></MemoryRouter></I18nProvider>
      </QueryClientProvider>));
  }

  async function click(selector: string) {
    const button = container.querySelector<HTMLButtonElement>(selector) ?? document.querySelector<HTMLButtonElement>(selector);
    expect(button, selector).not.toBeNull();
    await act(async () => button!.click());
  }

  it('writes a permission pick immediately while the current turn is busy', async () => {
    await mountLiveComposer();
    await click('[data-mode-select] button[aria-label^="Approvals:"]');
    await click('[data-permission-mode="auto"]');
    expect(fixture.updateSessionProfile).toHaveBeenCalledExactlyOnceWith('session-example', { agent_config: { permission_mode: 'auto' } });
    expect(container.querySelector('[data-mode-select] button[aria-label^="Approvals:"]')?.textContent).toContain('Auto');
    expect(composerInput(container).value).toBe('');
  });

  it('writes plan entry and exit without sending a prompt', async () => {
    await mountLiveComposer();
    await click('[data-add-menu-trigger]');
    await click('[data-add-menu-mode]');
    await click('[data-mode-switch="plan"]');
    expect(fixture.updateSessionProfile).toHaveBeenNthCalledWith(1, 'session-example', { agent_config: { plan_mode: true } });
    expect(document.querySelector('[data-mode-switch="plan"]')?.getAttribute('aria-checked')).toBe('true');
    await click('[data-mode-switch="normal"]');
    expect(fixture.updateSessionProfile).toHaveBeenNthCalledWith(2, 'session-example', { agent_config: { plan_mode: false } });
    expect(document.querySelector('[data-mode-switch="normal"]')?.getAttribute('aria-checked')).toBe('true');
  });

  it('rolls back a failed permission write and reports the failure', async () => {
    fixture.updateSessionProfile.mockRejectedValue(new Error('mode write failed'));
    await mountLiveComposer();
    await click('[data-mode-select] button[aria-label^="Approvals:"]');
    await click('[data-permission-mode="auto"]');
    expect(container.querySelector('[data-mode-select] button[aria-label^="Approvals:"]')?.textContent).toContain('Ask every time');
    expect(fixture.pushToast).toHaveBeenCalledWith(expect.objectContaining({ tone: 'error', text: expect.stringContaining('mode write failed') }));
  });

  it('serializes rapid picks and keeps a later choice when the earlier write fails', async () => {
    let rejectFirst!: (error: Error) => void;
    fixture.updateSessionProfile.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectFirst = reject; }));
    await mountLiveComposer();
    await click('[data-mode-select] button[aria-label^="Approvals:"]');
    await click('[data-permission-mode="auto"]');
    await click('[data-mode-select] button[aria-label^="Approvals:"]');
    await click('[data-permission-mode="yolo"]');
    expect(fixture.updateSessionProfile).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-mode-select] button[aria-label^="Approvals:"]')?.textContent).toContain('Full access');
    await act(async () => { rejectFirst(new Error('first write failed')); });
    expect(fixture.updateSessionProfile).toHaveBeenNthCalledWith(2, 'session-example', { agent_config: { permission_mode: 'yolo' } });
    expect(container.querySelector('[data-mode-select] button[aria-label^="Approvals:"]')?.textContent).toContain('Full access');
  });

  it('saves the plan gate immediately and rolls a failed change back', async () => {
    await mountLiveComposer();
    await click('[data-add-menu-trigger]');
    await click('[data-add-menu-mode]');
    await click('[data-mode-switch="plan"]');
    await click('[data-mode-switch="planGate"]');
    expect(fixture.updateSessionProfile).toHaveBeenLastCalledWith('session-example', { agent_config: { plan_gate: 'gated' } });
    expect(document.querySelector('[data-mode-switch="planGate"]')?.getAttribute('aria-checked')).toBe('false');
    fixture.updateSessionProfile.mockRejectedValueOnce(new Error('gate write failed'));
    await click('[data-mode-switch="planGate"]');
    expect(document.querySelector('[data-mode-switch="planGate"]')?.getAttribute('aria-checked')).toBe('false');
    expect(fixture.pushToast).toHaveBeenCalledWith(expect.objectContaining({ tone: 'error', text: expect.stringContaining('gate write failed') }));
  });

  it('rolls back a failed plan entry', async () => {
    fixture.updateSessionProfile.mockRejectedValue(new Error('plan write failed'));
    await mountLiveComposer();
    await click('[data-add-menu-trigger]');
    await click('[data-add-menu-mode]');
    await click('[data-mode-switch="plan"]');
    expect(document.querySelector('[data-mode-switch="normal"]')?.getAttribute('aria-checked')).toBe('true');
    expect(fixture.pushToast).toHaveBeenCalledWith(expect.objectContaining({ tone: 'error', text: expect.stringContaining('plan write failed') }));
  });
});

describe('admission line on the message', () => {
  const item: PromptItem = { prompt_id: 'saved-request', user_message_id: 'saved-request', status: 'queued', admission: 'restoring',
    content: [{ type: 'text', text: 'A retained message' }], created_at: '2026-01-01T00:00:00Z',
    restore_progress: { phase: 'restore_queue', started_at: '2026-01-01T00:00:00Z', elapsed_ms: 0 } };
  const makeController = () => {
    const calls = {
      refreshDurablePrompt: vi.fn(async () => {}),
      refreshDurableIngress: vi.fn(async () => {}),
      resumeDurableIngress: vi.fn(async () => ({})),
      abortPrompt: vi.fn(async () => {}),
    };
    return { calls, controller: { ...calls, getDurableIngress: () => [] } as unknown as import('@kiki/session-core/session').SessionController };
  };
  function Probe({ ingress, controller }: { ingress: readonly PromptItem[]; controller: import('@kiki/session-core/session').SessionController }) {
    const blocks = withAdmissionUserBlocks([], ingress);
    const scope = useAdmissionScope({ ingress, blocks, controller });
    return <AdmissionScope value={scope}>{blocks.map(block => block.kind === 'user' ? <Line key={block.id} promptId={block.promptId} text={block.text} /> : null)}</AdmissionScope>;
  }
  function Line({ promptId, text }: { promptId?: string; text: string }) {
    const view = useAdmissionView(promptId);
    return <div data-bubble>{text}{view === undefined ? null : <AdmissionLine view={view} />}</div>;
  }
  const mount = async (ingress: readonly PromptItem[], controller: import('@kiki/session-core/session').SessionController) => {
    root ??= createRoot(container);
    await act(async () => root!.render(<I18nProvider><Probe ingress={ingress} controller={controller} /></I18nProvider>));
  };

  it('keeps a short restore an ordinary send: no line, no polling', async () => {
    vi.useFakeTimers();
    const { calls, controller } = makeController();
    try {
      await mount([item], controller);
      expect(container.querySelector('[data-bubble]')?.textContent).toBe('A retained message');
      expect(container.querySelector('[data-admission]')).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(RESTORE_NOTICE_MS - 500); });
      expect(container.querySelector('[data-admission]')).toBeNull();
      expect(calls.refreshDurablePrompt).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('names a slow restore in one line, polls only then, and never shows phase or seconds', async () => {
    vi.useFakeTimers();
    const { calls, controller } = makeController();
    try {
      await mount([item], controller);
      await act(async () => { await vi.advanceTimersByTimeAsync(RESTORE_NOTICE_MS + 10); });
      expect(container.querySelector('[data-admission="loading"]')?.textContent).toContain('Loading session…');
      expect(calls.refreshDurablePrompt).toHaveBeenCalledExactlyOnceWith('saved-request');
      await act(async () => { await vi.advanceTimersByTimeAsync(RESTORE_POLL_MS); });
      expect(calls.refreshDurablePrompt).toHaveBeenCalledTimes(2);
      await mount([{ ...item, restore_progress: { ...item.restore_progress!, elapsed_ms: 9000, queue_position: 2 } }], controller);
      const line = container.querySelector('[data-admission="queued"]')!;
      expect(line.textContent).toContain('In line, #2');
      expect(line.textContent).not.toMatch(/restore_queue|\d+s/);
      expect(line.querySelector('[data-admission-retry]')).toBeNull();
      await act(async () => { line.querySelector<HTMLButtonElement>('[data-admission-cancel]')!.click(); });
      expect(calls.abortPrompt).toHaveBeenCalledExactlyOnceWith('saved-request');
    } finally { vi.useRealTimers(); }
  });

  it('keeps retry and cancel on a failed or held message, and send separately for a duplicate', async () => {
    const { calls, controller } = makeController();
    await mount([{ ...item, admission: 'failed', restore_progress: undefined, admission_error: { code: 40903, message: 'Timed out during materialize_workspace_profiles' } }], controller);
    expect(container.textContent).toContain('Not sent');
    expect(container.textContent).not.toContain('materialize_workspace_profiles');
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-admission-retry]')!.click(); });
    expect(calls.resumeDurableIngress).toHaveBeenCalledExactlyOnceWith('saved-request', { content: item.content });
    calls.resumeDurableIngress.mockClear();
    const held = { ...item, admission: 'held' as const, restore_progress: undefined, admission_duplicate_of: 'original-request' };
    await mount([held], controller);
    expect(container.querySelector('[data-admission="duplicate"]')?.textContent).toContain('Send separately');
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-admission-retry]')!.click(); });
    expect(calls.resumeDurableIngress).toHaveBeenCalledExactlyOnceWith('saved-request', { content: held.content });
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-admission-cancel]')!.click(); });
    expect(calls.abortPrompt).toHaveBeenCalledExactlyOnceWith('saved-request');
  });

  it('shows waiting_switch immediately, polls for switch completion, and supports cancellation', async () => {
    vi.useFakeTimers();
    const { calls, controller } = makeController();
    try {
      await mount([{ ...item, admission: 'waiting_switch', restore_progress: undefined }], controller);
      const line = container.querySelector('[data-admission="switching"]')!;
      expect(line.textContent).toContain('Waiting for server switch…');
      expect(line.querySelector('[data-admission-retry]')).toBeNull();
      expect(calls.refreshDurablePrompt).toHaveBeenCalledExactlyOnceWith('saved-request');
      await act(async () => { await vi.advanceTimersByTimeAsync(RESTORE_POLL_MS); });
      expect(calls.refreshDurablePrompt).toHaveBeenCalledTimes(2);
      await act(async () => { line.querySelector<HTMLButtonElement>('[data-admission-cancel]')!.click(); });
      expect(calls.abortPrompt).toHaveBeenCalledExactlyOnceWith('saved-request');
    } finally { vi.useRealTimers(); }
  });

  it('scopes admission bubbles, optimistic echoes, and retry/cancel actions to the matching agentId', async () => {
    const { calls, controller } = makeController();
    const mixedIngress: readonly DurableIngressItem[] = [
      { ...item, prompt_id: 'main-item', content: [{ type: 'text', text: 'Main bubble' }] },
      {
        ...item,
        prompt_id: 'child-held',
        agent_id: 'agent-7',
        admission: 'held',
        restore_progress: undefined,
        content: [{ type: 'text', text: 'Child held bubble' }],
      },
    ];
    expect(withAdmissionUserBlocks([], mixedIngress).map((b) => b.kind === 'user' ? b.text : '')).toEqual(['Main bubble']);
    expect(withAdmissionUserBlocks([], mixedIngress, 'agent-7').map((b) => b.kind === 'user' ? b.text : '')).toEqual(['Child held bubble']);

    const branchOptimistic = {
      id: 'opt-branch',
      agentId: 'branch-1',
      text: 'Branch optimistic',
      createdAt: '2026-01-01T00:00:00Z',
      slow: false,
      preserved: false,
      retryable: false,
      status: 'sending' as const,
    };
    expect(withOptimisticUserBlock([], branchOptimistic, 'main')).toHaveLength(0);
    expect(withOptimisticUserBlock([], branchOptimistic, 'branch-1')).toHaveLength(1);

    function ScopedProbe() {
      const blocks = withAdmissionUserBlocks([], mixedIngress, 'agent-7');
      const scope = useAdmissionScope({ ingress: mixedIngress, agentId: 'agent-7', blocks, controller });
      return <AdmissionScope value={scope}>{blocks.map(block => block.kind === 'user' ? <Line key={block.id} promptId={block.promptId} text={block.text} /> : null)}</AdmissionScope>;
    }
    root ??= createRoot(container);
    await act(async () => root!.render(<I18nProvider><ScopedProbe /></I18nProvider>));
    expect(container.textContent).toContain('Child held bubble');
    expect(container.textContent).not.toContain('Main bubble');
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-admission-retry]')!.click(); });
    expect(calls.resumeDurableIngress).toHaveBeenCalledExactlyOnceWith('child-held', { content: [{ type: 'text', text: 'Child held bubble' }] }, 'agent-7');
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-admission-cancel]')!.click(); });
    expect(calls.abortPrompt).toHaveBeenCalledExactlyOnceWith('child-held', 'agent-7');
  });
});

describe('an edit approval in the composer card', () => {
  const APPROVAL_ID = 'approval-edit-example';
  const approval = {
    kind: 'approval' as const,
    id: `approval-${APPROVAL_ID}`,
    request: {
      approval_id: APPROVAL_ID, session_id: 'session-example', tool_call_id: 'call-edit-example', tool_name: 'Edit',
      action: 'Editing /example/notes.md',
      tool_input_display: { kind: 'file_io', operation: 'edit', path: '/example/notes.md', before: 'alpha\nbeta\n', after: 'alpha\nBETA\n' },
      created_at: '2026-01-01T00:00:00Z', expires_at: '2099-01-01T00:00:00Z',
    },
    resolution: undefined,
  };
  /** The transport cut the edit's old text; the rest is still unread. */
  const CUT_REF = { source: { kind: 'interaction' as const, id: APPROVAL_ID }, revision: 'rev-1', path: ['request', 'display', 'before'], kind: 'text' as const, offset: 6, total: 400 };

  function stubController() {
    const listeners = new Set<() => void>();
    const contentListeners = new Set<() => void>();
    let refs: readonly (typeof CUT_REF)[] = [CUT_REF];
    let contentRevision = 0;
    let state = {
      ...createViewState('session-example'), loaded: true, transcriptReady: true,
      session: { id: 'session-example', title: 'Approval example', workspace_id: 'workspace-example', ephemeral: false,
        metadata: { cwd: '/example' }, agent_config: { profile: 'agent' }, profile: 'agent', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' },
      busy: true,
      pendingInteraction: 'approval' as const,
      blocks: [approval],
    };
    fixture.controller = {
      subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      subscribeContent: (listener: () => void) => { contentListeners.add(listener); return () => { contentListeners.delete(listener); }; },
      getContentRevision: () => contentRevision,
      subscribeInterruptedPrompt: () => () => {},
      subscribeAgent: (agentId: string, listener: () => void) => {
        if (agentId !== 'main') return () => {};
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      getState: () => state,
      getAgentState: () => state,
      getForest: () => ({ roots: [], byId: {} }),
      getDurableIngress: () => [],
      open: async () => {}, close() {}, setFocusedAgent() {}, refreshSession: async () => {}, retainHistoryRead: () => () => {},
      contentRefsFor: (_agentId: string, source: { kind: string; id: string }) =>
        refs.filter((ref) => ref.source.kind === source.kind && ref.source.id === source.id),
      ...contentRead,
    };
    // What a finished read does: the cut field is whole, the content revision
    // moves, and the view publishes again.
    const readRest = () => {
      refs = [];
      contentRevision += 1;
      state = { ...state };
      for (const listener of contentListeners) listener();
      for (const listener of listeners) listener();
    };
    return { readRest };
  }

  async function mountSession(): Promise<void> {
    root = createRoot(container);
    await act(async () => root!.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <I18nProvider><MemoryRouter initialEntries={['/s/session-example']}><Routes>
          <Route element={<ConversationShell />}><Route path="/s/:id/*" element={<SessionRouteView sessionId="session-example" sessions={[]} onToggleSidebar={() => {}} />} /></Route>
        </Routes></MemoryRouter></I18nProvider>
      </QueryClientProvider>));
    for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  }

  it('keeps the diff back while the edit is cut, then shows it once the rest is read', async () => {
    const { readRest } = stubController();
    await mountSession();
    const card = () => container.querySelector('[data-needs-you-card]');
    expect(card()?.querySelector('[data-approval-id]')).not.toBeNull();
    expect(card()?.querySelector('[data-content-continuation]')).not.toBeNull();
    expect(card()?.querySelector('[data-diff-tag]')).toBeNull();

    await act(async () => {
      readRest();
      await new Promise(resolve => setTimeout(resolve, 20));
    });
    expect(card()?.querySelector('[data-content-continuation]')).toBeNull();
    expect(card()?.querySelector('[data-diff-tag="delete"]')?.textContent).toContain('beta');
    expect(card()?.querySelector('[data-diff-tag="insert"]')?.textContent).toContain('BETA');
  });
});

describe('queue header summary with scheduled tasks and annotations', () => {
  const SESSION = {
    id: 'session-example',
    title: 'Queue preview example',
    workspace_id: 'workspace-example',
    ephemeral: false,
    metadata: { cwd: '/example' },
    agent_config: { profile: 'agent' },
    profile: 'agent',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  };

  function stubProjectedController(prompts: import('@kiki/transcript').TranscriptPrompt[]) {
    const listeners = new Set<() => void>();
    const buildState = (currentPrompts: import('@kiki/transcript').TranscriptPrompt[]) => ({
      ...projectAgentTranscriptView(
        createViewState('session-example'),
        'main',
        { items: [], prompts: currentPrompts, attachments: [], tasks: [], todos: [], interactions: [], meta: {} },
      ),
      loaded: true,
      transcriptReady: true,
      session: SESSION,
      busy: true,
    });
    let state = buildState(prompts);
    fixture.controller = {
      subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      subscribeContent: () => () => {},
      getContentRevision: () => 0,
      subscribeInterruptedPrompt: () => () => {},
      subscribeAgent: (agentId: string, listener: () => void) => {
        if (agentId !== 'main') return () => {};
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      getState: () => state,
      getAgentState: () => state,
      getForest: () => ({ roots: [], byId: {} }),
      getDurableIngress: () => [],
      open: async () => {},
      close() {},
      setFocusedAgent() {},
      refreshSession: async () => {},
      retainHistoryRead: () => () => {},
      contentRefsFor: () => [],
      ...contentRead,
    };
    return {
      updatePrompts(nextPrompts: import('@kiki/transcript').TranscriptPrompt[]) {
        state = buildState(nextPrompts);
        for (const listener of listeners) listener();
      },
    };
  }

  async function mountSession(): Promise<void> {
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <I18nProvider><MemoryRouter initialEntries={['/s/session-example']}><Routes>
            <Route element={<ConversationShell />}><Route path="/s/:id/*" element={<SessionRouteView sessionId="session-example" sessions={[]} onToggleSidebar={() => {}} />} /></Route>
          </Routes></MemoryRouter></I18nProvider>
        </QueryClientProvider>,
      );
    });
    for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  }

  it('keeps the scheduled prompt preview in the collapsed queue bar across accepted and deferred Send now', async () => {
    const cronPrompt: import('@kiki/transcript').TranscriptPrompt = {
      promptId: 'cron-idle-1',
      userMessageId: 'cron-idle-1',
      originKind: 'cron_job',
      originDeliveryMode: 'idle',
      status: 'queued',
      queuePosition: 1,
      content: [{ type: 'text', text: '<cron-fire jobId="job-1"><prompt>Check nightly backup</prompt></cron-fire>' }],
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const { updatePrompts } = stubProjectedController([cronPrompt]);
    await mountSession();

    expect(container.querySelector('[data-queue-count]')).toBeNull();
    expect(container.querySelector('[data-queue-held-count]')?.textContent).toContain('scheduled waiting');
    expect(container.querySelector('[data-queue-first-preview]')?.textContent).toBe('Check nightly backup');

    await act(async () => {
      updatePrompts([
        {
          promptId: 'msg_now_accepted',
          userMessageId: 'msg_now_accepted',
          status: 'queued',
          steerAccepted: true,
          queuePosition: 0,
          content: [{ type: 'text', text: 'Immediate send now text' }],
          createdAt: '2026-01-01T00:00:01.000Z',
        },
        cronPrompt,
      ]);
      await new Promise(resolve => setTimeout(resolve, 20));
    });
    expect(container.querySelector('[data-queue-count]')).toBeNull();
    expect(container.querySelector('[data-queue-first-preview]')?.textContent).toBe('Check nightly backup');
    expect(container.querySelector('[data-queue-first-preview]')?.textContent).not.toContain('Immediate send now text');

    await act(async () => {
      updatePrompts([
        {
          promptId: 'msg_now_deferred',
          userMessageId: 'msg_now_deferred',
          status: 'queued',
          queuePosition: 0,
          content: [{ type: 'text', text: 'Deferred send now text' }],
          createdAt: '2026-01-01T00:00:02.000Z',
        },
        cronPrompt,
      ]);
      await new Promise(resolve => setTimeout(resolve, 20));
    });
    expect(container.querySelector('[data-queue-count]')?.textContent).toContain('1');
    expect(container.querySelector('[data-queue-held-count]')?.textContent).toContain('scheduled waiting');
    expect(container.querySelector('[data-queue-first-preview]')?.textContent).toBe('Check nightly backup');
  });

  it('previews annotation-only queued prompts in the collapsed queue bar without (attachment only)', async () => {
    const selection = selectionCarryoverPresentation(
      [{ quote: 'Highlighted sentence', comment: 'Verify edge condition' }],
      [],
    );
    stubProjectedController([
      {
        promptId: 'p-annot',
        userMessageId: 'um-annot',
        status: 'queued',
        queuePosition: 0,
        content: [{ type: 'text', text: selection.prefix, presentation: selection.presentation }],
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    await mountSession();

    expect(container.querySelector('[data-queue-first-preview]')?.textContent).toBe('Verify edge condition');
    expect(container.textContent).not.toContain('(attachment only)');
  });

  it('keeps an accepted queue-mode cron_job visible in the collapsed queue bar with Insert immediately timing', async () => {
    stubProjectedController([
      {
        promptId: 'cron-queue-accepted',
        userMessageId: 'cron-queue-accepted',
        originKind: 'cron_job',
        originDeliveryMode: 'queue',
        status: 'queued',
        steerAccepted: true,
        queuePosition: 0,
        content: [{ type: 'text', text: '<cron-fire jobId="job-1"><prompt>Hourly health check</prompt></cron-fire>' }],
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    await mountSession();

    expect(container.querySelector('[data-queue-count]')).toBeNull();
    expect(container.querySelector('[data-queue-held-count]')?.textContent).toContain('scheduled waiting');
    expect(container.querySelector('[data-queue-first-preview]')?.textContent).toBe('Hourly health check');
    expect(container.querySelector('[data-queue-first-timing]')?.textContent).toBe('Insert immediately');
  });
});
