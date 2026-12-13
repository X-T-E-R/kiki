// @vitest-environment jsdom

/**
 * The running-turn profile switch, walked as a user: a turn is in flight, the
 * profile chip stays browsable, a pick asks once, and the next message carries
 * the new profile while the running turn keeps the old one.
 *
 * These are whole-SessionView tests on purpose. The unit helpers in
 * SessionView.test.tsx cover the send-time projection; what can break here is
 * the wiring between the chip, the confirm dialog, the pending chip and the
 * submission, and that wiring only exists once the real component is mounted.
 */

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { emptySessionUsage, type NamedAgentProfile, type Session } from '@kiki/protocol';
import { clearComposerState, clearStoredDrafts, resetComposerMemoryForTests, resetDraftMemoryForTests } from '@kiki/session-core/composer';
import { settingsSnapshot } from '@kiki/session-core/settings';
import { I18nProvider } from '../i18n';
import { composerInput as getComposerInput, setComposerInputValue, type ComposerInputElement } from './composerInputTestUtils';
import { clearToasts, getToasts } from '../lib/toasts';
import { ConversationShell } from './ConversationShell';
import { SessionRouteView } from './SessionView';
import { resolveCompiledGuiStylesheet } from '../testSupport/compiledGuiStylesheet';

const { getConfig, listNamedAgentProfiles, listModels, listExecutors, listPersonas, updateSessionProfile, sendPrompt, submitPrompt, steerQueued, sendPromptNow, promptResult, fixture, abort, getExecutorModels, switchAgentModel, recoverAgentModelSwitch } = vi.hoisted(() => ({
  getConfig: vi.fn(),
  listNamedAgentProfiles: vi.fn(),
  listModels: vi.fn(),
  listExecutors: vi.fn(),
  listPersonas: vi.fn(),
  updateSessionProfile: vi.fn(),
  sendPrompt: vi.fn(),
  submitPrompt: vi.fn(),
  steerQueued: vi.fn(),
  sendPromptNow: vi.fn(),
  promptResult: { current: { status: 'started' as 'started' | 'queued', prompt_id: 'prompt-1' } },
  abort: vi.fn(),
  getExecutorModels: vi.fn(),
  switchAgentModel: vi.fn(),
  recoverAgentModelSwitch: vi.fn(),
  fixture: {
    session: undefined as Session | undefined,
    busy: false,
    profile: 'agent',
    model: undefined as string | undefined,
    thinkingEffort: undefined as string | undefined,
    permissionMode: undefined as import('@kiki/protocol').PermissionMode | undefined,
    blocks: undefined as readonly import('@kiki/session-core/session').Block[] | undefined,
    hasMoreHistory: false,
    switches: [] as import('../lib/client').QueuedModelSwitch[],
    switchListeners: new Set<(event: import('../lib/client').AgentModelSwitchEvent) => void>(),
    beginRead: vi.fn(),
    releaseRead: vi.fn(),
    retryRead: vi.fn(),
  },
}));

vi.mock('../host', () => ({ useHost: () => ({ kind: 'browser' }) }));
vi.mock('../state/connection', () => {
  const client = {
    sessionView: () => ({}),
    getConfig,
    listNamedAgentProfiles,
    listPersonas,
    updateSessionProfile,
    getSessionGoal: () => Promise.resolve(null),
    getAgentCapabilities: () => Promise.resolve({ context: 'live', available: false, targets: [] }),
    listModels,
    listExecutors,
    switchAgentModel,
    recoverAgentModelSwitch,
    listAgentModelSwitches: () => Promise.resolve(fixture.switches),
    cancelAgentModelSwitch: async (_sessionId: string, _agentId: string, operationId: string) => {
      fixture.switches = fixture.switches.map(entry => entry.input.operationId === operationId ? { ...entry, queueIndex: -1, receipt: { ...entry.receipt, state: 'cancelled' } } : entry);
    },
    subscribeAgentModelSwitches: (_sessionId: string, _agentId: string, listener: (event: import('../lib/client').AgentModelSwitchEvent) => void) => {
      fixture.switchListeners.add(listener);
      return { ready: Promise.resolve(), dispose: () => { fixture.switchListeners.delete(listener); } };
    },
    klient: {
      session: () => ({
        agent: () => ({
          isCompacting: async () => false,
          getLoopStatus: async () => ({ state: 'idle' }),
          events: { on: () => ({ ready: Promise.resolve(), dispose: () => {} }), onError: () => ({ dispose: () => {} }) },
        }),
      }),
      rest: { executors: { getModels: getExecutorModels } },
    },
  };
  const registry = {
    add: () => {},
    delete: () => {},
    acquire: (_sessionId: string, _scope: object, create: () => { open: () => Promise<void>; close: () => void }) => {
      const controller = create();
      return { controller, ready: controller.open(), release: () => { controller.close(); } };
    },
  };
  return {
    useConnection: () => ({ client, meta: { capabilities: {} }, socket: null, wsStatus: 'closed' }),
    useOptionalConnection: () => null,
    useControllerRegistry: () => registry,
  };
});
vi.mock('@kiki/session-core/session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kiki/session-core/session')>();
  class StubSessionController {
    private readonly sender = new actual.SessionController(
      { submitPrompt } as unknown as ConstructorParameters<typeof actual.SessionController>[0],
      {} as ConstructorParameters<typeof actual.SessionController>[1],
      'session-a',
      { ephemeral: true },
    );
    private readonly listeners = new Set<() => void>();
    readonly sessionId = 'session-a';
    readonly subscribe = (listener: () => void) => {
      this.listeners.add(listener);
      return () => { this.listeners.delete(listener); };
    };
    readonly subscribeInterruptedPrompt = () => () => {};
    readonly subscribeAgent = (_agentId: string, listener: () => void) => {
      this.listeners.add(listener);
      return () => { this.listeners.delete(listener); };
    };
    // One state object identity, refreshed only when the fixture or authoritative record changes:
    // a fresh object per call would re-enter every subscriber on each poll and spin React's update limit.
    state: import('@kiki/session-core/session').SessionViewState = {
      ...actual.createViewState('session-a'),
      loaded: true,
      transcriptReady: true,
      // A started conversation plus a turn in flight: the two facts that make
      // this the mid-run case rather than a blank session.
      blocks: fixture.blocks ?? [{
        kind: 'user' as const,
        id: 'user-1',
        text: 'earlier message',
        createdAt: '2026-10-06T00:00:00.000Z',
      }],
      hasMoreHistory: fixture.hasMoreHistory,
      session: fixture.session,
      busy: fixture.busy,
      abortablePromptId: fixture.busy ? 'prompt-active' : undefined,
      profile: fixture.profile,
      model: fixture.model,
      thinkingEffort: fixture.thinkingEffort,
      permissionMode: fixture.permissionMode,
    };
    readonly getState = () => this.state;
    readonly getAgentState = () => this.state;
    setFocusedAgent() {}
    handleSessionRecord(record: Session, options?: { readonly authoritative?: boolean }) {
      const next = actual.setSessionRecord(this.state, record, options);
      this.state = next;
      fixture.session = next.session;
      fixture.profile = next.profile ?? 'agent';
      fixture.model = next.model;
      for (const listener of this.listeners) listener();
    }
    // A real switch rebinds the agent, so the session record reports the new
    // profile on the next read. Without this the chip would keep naming the old
    // binding forever, which is a stub artefact rather than product behaviour.
    refreshSession() { return Promise.resolve(); }
    open() { return Promise.resolve(); }
    close() { this.sender.close(); }
    getForest() { return actual.buildAgentForest([], []); }
    retainHistoryRead() { return () => {}; }
    beginContentRead = fixture.beginRead;
    async sendPrompt(input: unknown) {
      const result = await sendPrompt(input);
      await this.sender.sendPrompt(input as Parameters<typeof this.sender.sendPrompt>[0]);
      // The engine binds the profile carried by the message it accepts, so the
      // session record reports it from then on. This is the observable end of
      // the switch, and it is what the chip reflects.
      const carried = (input as { execution?: { profile?: string } }).execution?.profile;
      if (carried !== undefined) {
        fixture.profile = carried;
        this.state = {
          ...this.state,
          profile: carried,
          session: this.state.session === undefined
            ? undefined
            : { ...this.state.session, agent_config: { ...this.state.session.agent_config, profile: carried } },
        };
        for (const listener of this.listeners) listener();
      }
      return result;
    }
    async steerQueued(promptId: string) { return steerQueued(promptId); }
    async sendPromptNow(input: unknown) {
      await sendPromptNow(input);
      return this.sender.sendPromptNow(input as Parameters<typeof this.sender.sendPromptNow>[0]);
    }
    async abort() { return abort(); }
  }
  return { ...actual, SessionController: StubSessionController };
});
// The real shell is what mounts the seat's composer, so it is used as-is: a stub
// that dropped the seat would hide the exact control under test.
vi.mock('./TerminalPanel', () => ({ TerminalPanel: () => null }));
vi.mock('./Transcript', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./Transcript')>();
  return { ...actual, Transcript: () => <div data-transcript /> };
});
vi.mock('./SelectionQuoteButton', () => ({ SelectionQuoteButton: () => null }));
vi.mock('./mediaPreview', () => ({
  PreviewToggleButton: () => null,
  useMediaPreview: () => undefined,
  MediaPreviewProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('./RightRail', () => ({ RightRail: () => null }));

const roots: Root[] = [];
const hosts: HTMLElement[] = [];

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.setItem('kiki.locale', 'en');
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
});

afterAll(() => {
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  vi.unstubAllGlobals();
});

afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => { root.unmount(); });
  for (const host of hosts.splice(0)) host.remove();
  clearToasts();
});

function profileCatalog() {
  listNamedAgentProfiles.mockResolvedValue({
    items: [
      { name: 'agent', source: 'builtin', main: true, disabled: false, routes: [] },
      { name: 'reviewer', source: 'workspace', source_file: '/workspace/.kiki/profiles/reviewer.md', main: true, disabled: false, routes: [] },
    ],
  });
}

async function settle(): Promise<void> {
  await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); });
}

async function mount() {
  const container = document.createElement('div');
  document.body.append(container);
  hosts.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <I18nProvider>
          <MemoryRouter initialEntries={['/s/session-a']}>
            <Routes>
              {/* The real shell mounts the seat's composer; only the header
                  actions are stubbed, which nothing here touches. */}
              <Route element={<ConversationShell />}>
                <Route
                  path="/s/:id"
                  element={<SessionRouteView sessionId="session-a" sessions={[]} onToggleSidebar={() => {}} />}
                />
              </Route>
            </Routes>
          </MemoryRouter>
        </I18nProvider>
      </QueryClientProvider>,
    );
  });
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (container.querySelector('#composer-profile-select') !== null) break;
    await settle();
  }
  return { container, root };
}

/** The composer and its portaled popovers are queried through document.body. */
function ui(_container: HTMLElement): HTMLElement {
  return document.body;
}

async function click(element: Element | null | undefined): Promise<void> {
  if (element === null || element === undefined) throw new Error('element to click is missing');
  await act(async () => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

const profileTrigger = (container: HTMLElement) =>
  ui(container).querySelector<HTMLButtonElement>('#composer-profile-select');

const profileRow = (container: HTMLElement, name: string) =>
  [...ui(container).querySelectorAll<HTMLElement>('[data-execution-profile]')]
    .find((row) => row.dataset['executionProfile'] === name);

const dialogButton = (container: HTMLElement, label: string) =>
  [...ui(container).querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')]
    .find((button) => button.textContent?.trim() === label);

const queueModelSwitchCancel = (container: HTMLElement) =>
  [...ui(container).querySelectorAll<HTMLButtonElement>('[data-queue-model-switch-actions] button')]
    .find((button) => button.textContent?.trim() === 'Cancel');

const composerInput = (container: HTMLElement): ComposerInputElement => getComposerInput(ui(container));

async function type(text: string, container: HTMLElement): Promise<void> {
  const input = composerInput(container);
  await act(async () => {
    setComposerInputValue(input, text);
  });
  await settle();
}

async function sendNextMessage(container: HTMLElement): Promise<void> {
  await type('the next message', container);
  // The composer's own send button: a queued send while a turn runs, which is
  // exactly the situation a confirmed switch has to work in.
  const send = [...ui(container).querySelectorAll<HTMLButtonElement>('button')]
    .find((button) => {
      const label = button.getAttribute('aria-label');
      return label !== null && (label.startsWith('Queue') || label === 'Send message');
    });
  await click(send);
  await settle();
  await settle();
}

beforeEach(() => {
  clearComposerState('session-a');
  clearStoredDrafts();
  resetComposerMemoryForTests();
  resetDraftMemoryForTests();
  clearToasts();
  sendPrompt.mockReset().mockImplementation(async () => promptResult.current);
  submitPrompt.mockReset().mockImplementation(async (_sessionId, request) => ({
    ...promptResult.current, prompt_id: request.prompt_id, user_message_id: 'user-next',
    content: request.content, created_at: '2026-10-20T00:00:00.000Z',
  }));
  steerQueued.mockReset().mockResolvedValue(undefined);
  sendPromptNow.mockReset().mockResolvedValue({ outcome: 'sent' });
  abort.mockReset().mockResolvedValue(undefined);
  fixture.beginRead.mockReset().mockImplementation(() => ({ release: fixture.releaseRead, retry: fixture.retryRead }));
  fixture.releaseRead.mockClear();
  fixture.retryRead.mockClear();
  fixture.switches = [];
  fixture.switchListeners.clear();
  fixture.blocks = undefined;
  fixture.hasMoreHistory = false;
  fixture.thinkingEffort = undefined;
  recoverAgentModelSwitch.mockReset().mockImplementation(async (_sessionId: string, _agentId: string, operationId: string) => (
    fixture.switches.find((entry) => entry.input.operationId === operationId)?.receipt
      ?? { operationId, agentId: 'main', state: 'failed' as const, fromModel: fixture.model ?? '', toModel: fixture.model ?? '', mode: 'direct' as const }
  ));
  switchAgentModel.mockReset().mockImplementation(async (_sessionId: string, _agentId: string, input: import('../lib/client').ModelSwitchInput) => {
    const receipt = { operationId: input.operationId, agentId: 'main', state: 'pending' as const,
      fromModel: fixture.model ?? '', toModel: input.model, mode: input.mode };
    fixture.switches.push({ input, receipt, revision: 0, originalBinding: { model: fixture.model ?? '', thinking: 'medium' }, queueIndex: fixture.switches.length });
    return receipt;
  });
  getConfig.mockReset().mockResolvedValue({});
  listModels.mockReset().mockResolvedValue({ items: [] });
  listExecutors.mockReset().mockResolvedValue({
    items: [{ id: 'native', label: 'Kiki', status: 'ready', capabilities: {} }],
  });
  listPersonas.mockReset().mockResolvedValue([
    { id: 'nia', name: '妮娅', title: '个人管家', job: '协助日常事务', pinned: false, hidden: false, archived: false },
    { id: 'xiao-you', name: '小柚', title: '研发搭档', job: '代码与架构', pinned: false, hidden: false, archived: false },
  ]);
  updateSessionProfile.mockReset().mockImplementation(async (_sessionId: string, body: { agent_config?: { persona?: string | null; profile?: string; model?: string } }) => {
    const current = fixture.session!;
    const personasById: Record<string, { id: string; name: string; model: string }> = {
      nia: { id: 'nia', name: '妮娅', model: 'fixture/nia-model' },
      'xiao-you': { id: 'xiao-you', name: '小柚', model: 'fixture/xiao-you-model' },
    };
    const nextAgentConfig: Session['agent_config'] = { ...current.agent_config };
    if (body.agent_config?.persona === null) {
      delete nextAgentConfig.persona;
      nextAgentConfig.profile = body.agent_config.profile ?? 'agent';
      nextAgentConfig.model = body.agent_config.profile === 'reviewer' ? 'fixture/reviewer-model' : 'fixture/default-model';
    } else if (typeof body.agent_config?.persona === 'string') {
      const target = personasById[body.agent_config.persona];
      nextAgentConfig.persona = target ? { id: target.id, name: target.name } : { id: body.agent_config.persona, name: body.agent_config.persona };
      nextAgentConfig.profile = body.agent_config.profile ?? 'agent';
      nextAgentConfig.model = target?.model ?? 'fixture/default-model';
    }
    return {
      ...current,
      id: 'session-a',
      updated_at: '2026-10-20T00:00:01.000Z',
      last_seq: 1,
      agent_config: nextAgentConfig,
    };
  });
  getExecutorModels.mockReset().mockResolvedValue({
    executor_id: 'claude-acp', source: 'negotiated', provenance: 'acp_negotiation', revision: '1', apply_state: 'ready', observed_at: Date.now(),
    effective: {
      models: { state: 'ready', values: ['vendor/sonnet'] },
      thinking_levels: { state: 'ready', values: ['low', 'medium', 'high'] },
      context: { state: 'unknown' },
      controls: {
        model_switch: { applicability: 'fresh_binding', apply_state: 'applied' },
        thinking_switch: { applicability: 'fresh_binding', apply_state: 'applied' },
        manual_compact: { applicability: 'unsupported', apply_state: 'unsupported' },
      },
    },
  });
  profileCatalog();
  fixture.busy = true;
  fixture.profile = 'agent';
  fixture.model = undefined;
  // A workspace_id is what puts the profile catalog in scope; without it the
  // picker is deliberately empty.
  fixture.session = {
    id: 'session-a',
    workspace_id: 'wd_alpha',
    title: 'Release prep',
    created_at: '2026-10-20T00:00:00.000Z',
    updated_at: '2026-10-20T00:00:00.000Z',
    busy: false,
    last_seq: 1,
    agent_config: { profile: 'agent', model: '' },
    metadata: { cwd: '/workspace' },
    usage: emptySessionUsage(),
    permission_rules: [],
    message_count: 0,
  };
  promptResult.current = { status: 'started', prompt_id: 'prompt-1' };
});

describe('switching profile while a turn is running', () => {
  it('keeps the chip browsable mid-run, applies the pick at once, and the undo toast restores the prior controls', async () => {
    const { container, root } = await mount();
    expect(fixture.beginRead).toHaveBeenCalledExactlyOnceWith('main', { kind: 'snapshot', id: '' }, ['session'], true, expect.arrayContaining([['session', 'title'], ['session', 'metadata', 'cwd']]));
    await click(profileTrigger(container));
    await settle();
    expect(profileRow(container, 'reviewer')).toBeDefined();
    await click(profileRow(container, 'reviewer'));

    // No confirmation: the switch is reversible, so it applies immediately and
    // the running turn is untouched.
    expect(ui(container).querySelector('[role="alertdialog"]')).toBeNull();
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(abort).not.toHaveBeenCalled();
    // Pending is shown as pending, in words, not as already-applied.
    expect(profileTrigger(container)?.textContent).toContain('next message');

    // The undo toast restores the live binding's controls.
    const toast = getToasts().find((entry) => entry.undo !== undefined);
    expect(toast?.text).toContain('Switched to');
    await act(async () => { await toast!.undo!.run(); });
    await settle();
    expect(profileTrigger(container)?.textContent).not.toContain('next message');

    await act(async () => { root.unmount(); });
    roots.splice(roots.indexOf(root), 1);
    expect(fixture.releaseRead).toHaveBeenCalledTimes(1);
  });

  it('re-picking the live profile after an applied switch drops the pending controls', async () => {
    const { container } = await mount();
    await click(profileTrigger(container));
    await settle();
    await click(profileRow(container, 'reviewer'));
    // Applied at once, no dialog, toast shown.
    expect(ui(container).querySelector('[role="alertdialog"]')).toBeNull();
    expect(profileTrigger(container)?.textContent).toContain('next message');

    await click(profileTrigger(container));
    await settle();
    await click(ui(container).querySelector('[data-execution-bare="native"]'));
    expect(profileTrigger(container)?.textContent).toContain('Kiki');
    expect(profileTrigger(container)?.textContent).not.toContain('next message');

    await sendNextMessage(container);
    expect(sendPrompt).toHaveBeenCalledTimes(1);
  });

  it('sends the applied profile on the next user message and never into the running turn', async () => {
    const { container } = await mount();
    await click(profileTrigger(container));
    await settle();
    await click(profileRow(container, 'reviewer'));

    await sendNextMessage(container);

    // The next user message carries the new profile, with model/thinking
    // withheld so the new profile's own pins apply.
    expect(sendPrompt).toHaveBeenCalledTimes(1);
    const submission = sendPrompt.mock.calls[0]?.[0] as { execution?: { executor: string; profile?: string }; model?: string; thinking?: string };
    expect(submission.execution).toEqual({ executor: 'native', profile: 'reviewer' });
    expect(submission.model).toBeUndefined();
    expect(submission.thinking).toBeUndefined();
    // It opened its own turn instead of steering into the live one, and the
    // live one was never interrupted.
    expect(steerQueued).not.toHaveBeenCalled();
    expect(abort).not.toHaveBeenCalled();
    // Pending is settled: the chip names the new profile with no pending mark.
    expect(profileTrigger(container)?.textContent).toContain('reviewer');
    expect(profileTrigger(container)?.textContent).not.toContain('next message');
  });

  it('carries confirmed profile controls onto a Send now submission without steering or aborting', async () => {
    const { container } = await mount();
    await click(profileTrigger(container));
    await settle();
    await click(profileRow(container, 'reviewer'));
    await type('continue with the chosen profile', container);
    await act(async () => {
      composerInput(container)?.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Enter', ctrlKey: true, shiftKey: settingsSnapshot().sendShortcut !== 'enter', bubbles: true,
      }));
    });
    await settle();
    await settle();
    expect(sendPromptNow).toHaveBeenCalledTimes(1);
    expect(sendPromptNow.mock.calls[0]?.[0]).toMatchObject({ execution: { executor: 'native', profile: 'reviewer' } });
    expect(submitPrompt).toHaveBeenCalledWith('session-a', expect.objectContaining({
      delivery_mode: 'steer',
      execution: { executor: 'native', profile: 'reviewer' },
    }));
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(steerQueued).not.toHaveBeenCalled();
    expect(abort).not.toHaveBeenCalled();
  });

  it('does not steer a queued switch message into the running turn', async () => {
    // The engine refuses to steer a prompt whose profile differs from the live
    // binding, so the GUI must not ask: the message stays queued and runs next.
    promptResult.current = { status: 'queued', prompt_id: 'prompt-queued' };
    const { container } = await mount();
    await click(profileTrigger(container));
    await settle();
    await click(profileRow(container, 'reviewer'));

    await sendNextMessage(container);

    expect(sendPrompt).toHaveBeenCalledTimes(1);
    expect(steerQueued).not.toHaveBeenCalled();
    expect(abort).not.toHaveBeenCalled();
    expect(getToasts().some((toast) => toast.tone === 'error')).toBe(false);
  });

  it('explains a Send now that stays queued for its own turn instead of queueing silently', async () => {
    promptResult.current = { status: 'queued', prompt_id: 'prompt-queued' };
    submitPrompt.mockImplementationOnce(async (_sessionId, request) => ({
      status: 'queued' as const,
      delivery_state: 'queued' as const,
      delivery_reason: 'steer_rejected' as const,
      prompt_id: request.prompt_id,
      user_message_id: 'user-next',
      content: request.content,
      created_at: '2026-10-20T00:00:00.000Z',
    }));
    const { container } = await mount();
    await click(profileTrigger(container));
    await settle();
    await click(profileRow(container, 'reviewer'));
    await type('continue with the chosen profile', container);
    await act(async () => {
      composerInput(container)?.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Enter', ctrlKey: true, shiftKey: settingsSnapshot().sendShortcut !== 'enter', bubbles: true,
      }));
    });
    await settle();
    await settle();
    expect(sendPromptNow).toHaveBeenCalledTimes(1);
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(steerQueued).not.toHaveBeenCalled();
    const texts = getToasts().map((toast) => toast.text);
    expect(texts.some((text) => text.includes('starts on its own turn'))).toBe(true);
    // The binding change — not a turn that happened to end — is the reason.
    expect(texts.some((text) => text.includes('The turn ended first'))).toBe(false);
  });

  it('keeps the pick for a retry when the send fails on the network', async () => {
    sendPrompt.mockRejectedValueOnce(new Error('offline'));
    const { container } = await mount();
    await click(profileTrigger(container));
    await settle();
    await click(profileRow(container, 'reviewer'));

    await sendNextMessage(container);

    // The selection survives so the user can retry deliberately; nothing was
    // resent on its own.
    expect(sendPrompt).toHaveBeenCalledTimes(1);
    expect(profileTrigger(container)?.textContent).toContain('next message');
  });

  it('re-picking the current profile drops the pending switch', async () => {
    const { container } = await mount();
    await click(profileTrigger(container));
    await settle();
    await click(profileRow(container, 'reviewer'));
    expect(profileTrigger(container)?.textContent).toContain('next message');

    await click(profileTrigger(container));
    await settle();
    await click(ui(container).querySelector('[data-execution-bare="native"]'));

    // No confirmation for a revert, and no pending state left behind.
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(profileTrigger(container)?.textContent).toContain('Kiki');
    expect(profileTrigger(container)?.textContent).not.toContain('next message');

    await sendNextMessage(container);
    expect((sendPrompt.mock.calls[0]?.[0] as { profile?: string }).profile).toBeUndefined();
  });

  it('names the real queue-with-switch result on the send affordances while the switch waits', async () => {
    const { container } = await mount();
    await type('carry the switch', container);

    const sendButton = () => [...ui(container).querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.getAttribute('aria-label') === 'Queue prompt');
    const openTimingMenu = async () => {
      await act(async () => {
        ui(container).querySelector('[data-send-timing-root]')!
          .dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      });
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 300); }); });
    };
    const closeTimingMenu = async () => {
      await act(async () => { document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })); });
    };

    // Ordinary busy baseline: the plain queue name, a real send-now row, and
    // the key-teaching hint on the working line.
    expect(sendButton()?.getAttribute('title')).toBe('Queue this prompt (Enter)');
    expect(ui(container).querySelector('[data-composer-send-now-hint]')?.textContent)
      .toContain('sends now');
    await openTimingMenu();
    expect(ui(container).querySelector('[data-send-timing="now"]')).not.toBeNull();
    await closeTimingMenu();

    await click(profileTrigger(container));
    await settle();
    await click(profileRow(container, 'reviewer'));
    await settle();

    // Pending switch: the button title names the consequence and the timing
    // menu lists only the choices that exist (no send-now row). The visible
    // hint leaves the working line rather than promise "sends now". The key
    // itself still works — into the queue, carrying the switch.
    expect(sendButton()?.getAttribute('title')).toBe('Queue this prompt (Enter) — the pending switch applies with this message');
    expect(ui(container).querySelector('[data-composer-send-now-hint]')).toBeNull();
    await openTimingMenu();
    expect(ui(container).querySelector('[data-send-timing="now"]')).toBeNull();
    await closeTimingMenu();

    await act(async () => {
      composerInput(container)?.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Enter', ctrlKey: true, shiftKey: settingsSnapshot().sendShortcut !== 'enter', bubbles: true,
      }));
    });
    await settle();
    await settle();
    expect(sendPromptNow).toHaveBeenCalledTimes(1);
    expect(sendPromptNow.mock.calls[0]?.[0]).toMatchObject({ execution: { executor: 'native', profile: 'reviewer' } });
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(steerQueued).not.toHaveBeenCalled();
  });

  it('restores the plain send names when the pending pick is reverted', async () => {
    const { container } = await mount();
    await type('carry the switch', container);
    const sendButton = () => [...ui(container).querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.getAttribute('aria-label') === 'Queue prompt');

    await click(profileTrigger(container));
    await settle();
    await click(profileRow(container, 'reviewer'));
    await settle();
    expect(sendButton()?.getAttribute('title')).toBe('Queue this prompt (Enter) — the pending switch applies with this message');
    expect(ui(container).querySelector('[data-composer-send-now-hint]')).toBeNull();

    await click(profileTrigger(container));
    await settle();
    await click(ui(container).querySelector('[data-execution-bare="native"]'));
    await settle();
    expect(sendButton()?.getAttribute('title')).toBe('Queue this prompt (Enter)');
    expect(ui(container).querySelector('[data-composer-send-now-hint]')?.textContent)
      .toContain('sends now');
  });
});

function catalogModel(id: string, displayName: string) {
  return { id, provider_id: 'fixture', remote_id: id, display_name: displayName, max_context_size: 128000,
    support_efforts: ['low', 'medium', 'high'], default_effort: 'medium' };
}

function workspaceProfile(name: string, extras: Pick<NamedAgentProfile, 'pinned_model_alias' | 'thinking_effort' | 'model_profiles'> = {}) {
  return {
    name,
    source: 'workspace' as const,
    source_file: `/workspace/.kiki/profiles/${name}.md`,
    main: true,
    disabled: false,
    routes: [],
    ...extras,
  };
}

async function waitForElement(container: HTMLElement, selector: string): Promise<Element> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const found = container.querySelector(selector) ?? document.querySelector(selector);
    if (found !== null) return found;
    await settle();
  }
  throw new Error(`missing ${selector}`);
}

describe('standalone model switches and dependent messages', () => {
  beforeEach(() => {
    fixture.model = 'fixture/live-model';
    listModels.mockResolvedValue({
      items: [catalogModel('fixture/live-model', 'Live'), catalogModel('fixture/other-model', 'Other')],
    });
  });

  async function pickModel(container: HTMLElement, model = 'fixture/other-model') {
    await click(await waitForElement(container, '#composer-execution-select'));
    await click(await waitForElement(container, `[data-execution-model="${model}"]`));
    await settle();
  }

  it('asks only about the model, confirms once and sends that target without rebinding the engine', async () => {
    const { container } = await mount();
    await pickModel(container);
    expect(container.querySelectorAll('[role="alertdialog"]')).toHaveLength(1);
    expect(dialogButton(container, 'Switch engine')).toBeUndefined();
    expect(container.querySelector('[data-model-switch-mode]')).not.toBeNull();
    expect(profileTrigger(container)?.textContent).not.toContain('next message');
    expect(container.querySelector('[data-runtime-controls-pending]')).toBeNull();
    expect(sendPrompt).not.toHaveBeenCalled();

    await click(dialogButton(container, 'Switch at next step'));
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(switchAgentModel).toHaveBeenCalledWith('session-a', 'main', expect.objectContaining({ model: 'fixture/other-model', mode: 'fresh' }));
    expect(profileTrigger(container)?.textContent).not.toContain('next message');
    expect(container.querySelector('[data-model-switch-pending="fresh"]')?.textContent).toContain('Other');
    await click(await waitForElement(container, '[data-header-toggle="queue"]'));
    expect((await waitForElement(container, '[data-queue-model-switch]')).textContent).toContain('fixture/other-model');
    expect(container.querySelector('[data-runtime-controls-pending]')).toBeNull();
    expect(sendPrompt).not.toHaveBeenCalled();

    await sendNextMessage(container);
    expect(sendPrompt).toHaveBeenCalledTimes(1);
    expect(sendPrompt.mock.calls[0]?.[0]).toMatchObject({ afterModelSwitch: fixture.switches[0]!.input.operationId });
    expect(submissionOf(sendPrompt.mock.calls[0]?.[0]).model).toBeUndefined();
    expect(submissionOf(sendPrompt.mock.calls[0]?.[0]).thinking).toBeUndefined();
    expect(submitPrompt).toHaveBeenCalledTimes(1);
    expect(submitPrompt.mock.calls[0]?.[1]).toMatchObject({ after_model_switch: fixture.switches[0]!.input.operationId });
    expect(submitPrompt.mock.calls[0]?.[1].model).toBeUndefined();
    expect(submitPrompt.mock.calls[0]?.[1].model_switch_mode).toBeUndefined();
    expect(submitPrompt.mock.calls[0]?.[1].execution).toBeUndefined();
    expect(submitPrompt.mock.calls[0]?.[1].thinking).toBeUndefined();
    expect(abort).not.toHaveBeenCalled();
  });

  it('cancels before confirmation without creating any pending controls or changing the next request', async () => {
    const { container } = await mount();
    await pickModel(container);
    await click(dialogButton(container, 'Cancel'));
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(profileTrigger(container)?.textContent).not.toContain('next message');
    expect(container.querySelector('[data-queue-model-switch]')).toBeNull();
    expect(container.querySelector('#composer-execution-select')?.textContent).not.toContain('Other');
    await sendNextMessage(container);
    const submission = submissionOf(sendPrompt.mock.calls[0]?.[0]);
    expect(submission.model).toBeUndefined();
    expect(submission.thinking).toBeUndefined();
    expect(submission.execution).toBeUndefined();
    expect(submitPrompt).toHaveBeenCalledTimes(1);
    expect(submitPrompt.mock.calls[0]?.[1].model).toBeUndefined();
    expect(submitPrompt.mock.calls[0]?.[1].thinking).toBeUndefined();
    expect(submitPrompt.mock.calls[0]?.[1].execution).toBeUndefined();
  });

  it('cancels the confirmed transaction and renders reselection without retaining a target or a second dialog', async () => {
    const { container } = await mount();
    await pickModel(container);
    const confirmFrame = container.innerHTML;
    await click(dialogButton(container, 'Switch at next step'));
    expect(container.querySelector('[data-header-toggle="queue"]')?.getAttribute('aria-expanded')).toBe('false');
    await click(await waitForElement(container, '[data-header-toggle="queue"]'));
    await waitForElement(container, '[data-queue-model-switch]');
    const pendingFrame = container.innerHTML;
    await click(queueModelSwitchCancel(container));
    await settle();
    await settle();
    expect(profileTrigger(container)?.textContent).not.toContain('next message');
    expect(container.querySelector('[data-queue-model-switch]')).toBeNull();
    expect(container.querySelector('#composer-execution-select')?.textContent).not.toContain('Other');
    const cancelledFrame = container.innerHTML;
    await pickModel(container);
    expect(container.querySelectorAll('[role="alertdialog"]')).toHaveLength(1);
    const reselectedFrame = container.innerHTML;
    await click(dialogButton(container, 'Cancel'));
    await sendNextMessage(container);
    expect(submissionOf(sendPrompt.mock.calls[0]?.[0]).model).toBeUndefined();
    expect(submissionOf(sendPrompt.mock.calls[0]?.[0]).execution).toBeUndefined();
    expect(submissionOf(sendPrompt.mock.calls[0]?.[0]).thinking).toBeUndefined();

    for (const root of roots.splice(0)) await act(async () => { root.unmount(); });
    const directory = join(EFFORT_SHOT_DIR, '..', 'switch-transaction');
    const { cssPath } = resolveCompiledGuiStylesheet();
    await mkdir(directory, { recursive: true });
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ args: ['--no-proxy-server'] });
    try {
      const page = await browser.newPage({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 1 });
      for (const [name, frame] of Object.entries({ confirm: confirmFrame, pending: pendingFrame, cancelled: cancelledFrame, reselected: reselectedFrame })) {
        await page.setContent('<!doctype html><html data-theme="light"><head><meta charset="utf-8"></head><body class="bg-canvas text-ink">' + frame + '</body></html>');
        await page.addStyleTag({ path: cssPath });
        await page.evaluate(() => {
          for (const animation of document.getAnimations()) {
            if (animation.effect?.getComputedTiming().iterations === Infinity) animation.pause();
            else animation.finish();
          }
        });
        expect(await page.locator('[role="alertdialog"]').count()).toBe(name === 'confirm' || name === 'reselected' ? 1 : 0);
        expect(await page.locator('[data-queue-model-switch-actions]').count()).toBe(name === 'pending' ? 1 : 0);
        await page.screenshot({ path: join(directory, `${name}.png`) });
        await writeFile(join(directory, `${name}.html`), frame);
      }
      await writeFile(join(directory, 'calltrace.json'), JSON.stringify({ sendPrompt: sendPrompt.mock.calls, submitPrompt: submitPrompt.mock.calls, sendPromptNow: sendPromptNow.mock.calls, abort: abort.mock.calls }, null, 2));
    } finally {
      await browser.close();
    }
  }, 60_000);

  it('carries afterModelSwitch onto a Send now submission for a confirmed compact model switch', async () => {
    promptResult.current = { status: 'queued', prompt_id: 'prompt-queued' };
    const { container } = await mount();
    await pickModel(container);
    await click(container.querySelector('[data-model-switch-mode="compact"]'));
    await click(dialogButton(container, 'Switch at next step'));
    await waitForElement(container, '[data-model-switch-pending="compact"]');
    await type('continue on the new model', container);
    await act(async () => {
      composerInput(container)?.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Enter', ctrlKey: true, shiftKey: settingsSnapshot().sendShortcut !== 'enter', bubbles: true,
      }));
    });
    await settle();
    expect(sendPromptNow).toHaveBeenCalledTimes(1);
    expect(sendPromptNow.mock.calls[0]?.[0]).toMatchObject({ afterModelSwitch: fixture.switches[0]!.input.operationId });
    expect(submissionOf(sendPromptNow.mock.calls[0]?.[0]).model).toBeUndefined();
    expect(submissionOf(sendPromptNow.mock.calls[0]?.[0]).thinking).toBeUndefined();
    expect(submitPrompt).toHaveBeenCalledTimes(1);
    expect(submitPrompt.mock.calls[0]?.[1]).toMatchObject({
      delivery_mode: 'steer',
      after_model_switch: fixture.switches[0]!.input.operationId,
    });
    expect(submitPrompt.mock.calls[0]?.[1].model).toBeUndefined();
    expect(submitPrompt.mock.calls[0]?.[1].thinking).toBeUndefined();
    expect(submitPrompt.mock.calls[0]?.[1].model_switch_mode).toBeUndefined();
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(steerQueued).not.toHaveBeenCalled();
  });

  it('keeps an earlier confirmed model when a replacement is cancelled', async () => {
    listModels.mockResolvedValue({ items: [catalogModel('fixture/live-model', 'Live'), catalogModel('fixture/other-model', 'Other'), catalogModel('fixture/third-model', 'Third')] });
    const { container } = await mount();
    await pickModel(container);
    await click(dialogButton(container, 'Switch at next step'));
    await pickModel(container, 'fixture/third-model');
    await click(dialogButton(container, 'Cancel'));
    expect(container.querySelector('#composer-execution-select')?.textContent).toContain('Live');
    expect(container.querySelector('#composer-execution-select')?.textContent).not.toContain('Other');
    expect(fixture.switches).toHaveLength(1);
    await sendNextMessage(container);
    expect(sendPrompt.mock.calls[0]?.[0]).toMatchObject({ afterModelSwitch: fixture.switches[0]!.input.operationId });
    expect(submissionOf(sendPrompt.mock.calls[0]?.[0]).model).toBeUndefined();
    expect(submissionOf(sendPrompt.mock.calls[0]?.[0]).thinking).toBeUndefined();
    expect(submissionOf(sendPrompt.mock.calls[0]?.[0]).execution).toBeUndefined();
    expect(submitPrompt.mock.calls[0]?.[1]).toMatchObject({ after_model_switch: fixture.switches[0]!.input.operationId });
    expect(submitPrompt.mock.calls[0]?.[1].model).toBeUndefined();
    expect(submitPrompt.mock.calls[0]?.[1].thinking).toBeUndefined();
  });

  it('sends the confirmed model even when the live native binding contains an older model override', async () => {
    fixture.session = { ...fixture.session!, agent_config: { ...fixture.session!.agent_config, execution: {
      version: 1, selection: { executor: 'native', profile: 'agent', overrides: { model: 'fixture/live-model' } },
      effective: { model: 'fixture/live-model', kiki_context: [], allow_kiki_subagents: false }, sources: {}, generation: 1,
    } } } as Session;
    const { container } = await mount();
    await pickModel(container);
    await click(dialogButton(container, 'Switch at next step'));
    await sendNextMessage(container);
    expect(sendPrompt.mock.calls[0]?.[0]).toMatchObject({ afterModelSwitch: fixture.switches[0]!.input.operationId });
    expect(submissionOf(sendPrompt.mock.calls[0]?.[0]).model).toBeUndefined();
    expect(submissionOf(sendPrompt.mock.calls[0]?.[0]).thinking).toBeUndefined();
    expect(submissionOf(sendPrompt.mock.calls[0]?.[0]).execution).toBeUndefined();
    expect(submitPrompt.mock.calls[0]?.[1]).toMatchObject({ after_model_switch: fixture.switches[0]!.input.operationId });
    expect(submitPrompt.mock.calls[0]?.[1].model).toBeUndefined();
    expect(submitPrompt.mock.calls[0]?.[1].thinking).toBeUndefined();
    expect(submitPrompt.mock.calls[0]?.[1].execution).toBeUndefined();
  });

  it('closes the dialog immediately on a preparing compact receipt and tracks live completion', async () => {
    fixture.busy = false;
    switchAgentModel.mockImplementationOnce(async (_sessionId: string, _agentId: string, input: import('../lib/client').ModelSwitchInput) => {
      const receipt = {
        operationId: input.operationId,
        agentId: 'main',
        state: 'preparing' as const,
        fromModel: fixture.model ?? '',
        toModel: input.model,
        mode: input.mode,
      };
      const entry = {
        input,
        receipt,
        revision: 0,
        originalBinding: { model: fixture.model ?? '', thinking: 'medium' },
        queueIndex: 0,
      };
      fixture.switches = [entry];
      return receipt;
    });
    const { container } = await mount();
    await pickModel(container);
    await click(container.querySelector('[data-model-switch-mode="compact"]'));
    await click(dialogButton(container, 'Switch model'));
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(getToasts()).toEqual([]);
    expect((await waitForElement(container, '[data-model-switch-pending="compact"]')).textContent).toContain('Other');
    const operationId = fixture.switches[0]!.input.operationId;
    await type('question during background compaction', container);
    await click(container.querySelector('[aria-label="Send message"]'));
    await settle();
    expect(sendPrompt).toHaveBeenCalledTimes(1);
    expect(sendPrompt.mock.calls[0]?.[0]).toMatchObject({ afterModelSwitch: operationId });
    const completedReceipt = {
      operationId,
      agentId: 'main',
      state: 'completed' as const,
      fromModel: 'fixture/live-model',
      toModel: 'fixture/other-model',
      mode: 'compact' as const,
      binding: { model: 'fixture/other-model', thinking: 'medium' },
      summaryGenerated: true,
    };
    fixture.switches = [{ ...fixture.switches[0]!, receipt: completedReceipt, queueIndex: -1 }];
    await act(async () => {
      for (const listener of fixture.switchListeners) {
        listener({ kind: 'status', operationId, receipt: completedReceipt });
      }
    });
    await settle();
    expect(container.querySelector('[data-model-switch-pending]')).toBeNull();
  });
});

describe('live manual effort provenance across model switches', () => {
  async function pickModel(container: HTMLElement) {
    await click(await waitForElement(container, '#composer-execution-select'));
    await click(await waitForElement(container, '[data-execution-model="fixture/other-model"]'));
  }

  beforeEach(() => {
    fixture.model = 'fixture/live-model';
    listModels.mockResolvedValue({ items: [catalogModel('fixture/live-model', 'Live'), catalogModel('fixture/other-model', 'Other')] });
  });

  it.each([false, true])('carries a hand-picked effort explicitly into a model switch; Ctrl-Send=%s', async now => {
    const { container } = await mount();
    await click(await waitForElement(container, '#composer-execution-select'));
    await click(await waitForElement(container, '[data-execution-effort="high"]'));
    await click(await waitForElement(container, '#composer-execution-select'));
    await pickModel(container);
    await click(dialogButton(container, 'Switch at next step'));
    expect(switchAgentModel).toHaveBeenLastCalledWith('session-a', 'main', expect.objectContaining({ model: 'fixture/other-model', thinking: 'high' }));
    const selected = fixture.switches.at(-1)!;
    if (now) {
      await type('Use the selected model and effort.', container);
      await act(async () => { composerInput(container)?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })); });
      await settle();
      expect(sendPromptNow.mock.calls[0]?.[0]).toMatchObject({ afterModelSwitch: selected.input.operationId });
      expect(sendPrompt).not.toHaveBeenCalled();
    } else {
      await sendNextMessage(container);
      expect(sendPrompt.mock.calls[0]?.[0]).toMatchObject({ afterModelSwitch: selected.input.operationId });
      expect(sendPromptNow).not.toHaveBeenCalled();
    }
    expect(submitPrompt.mock.calls[0]?.[1]).toMatchObject({ after_model_switch: selected.input.operationId });
    expect(submitPrompt.mock.calls[0]?.[1].thinking).toBeUndefined();
  });

  it('carries a completed legacy manual switch before the binding echo arrives', async () => {
    fixture.switches = [{
      input: { operationId: 'completed-manual', model: fixture.model!, thinking: 'high', mode: 'direct' },
      receipt: { operationId: 'completed-manual', agentId: 'main', fromModel: fixture.model!, toModel: fixture.model!, mode: 'direct', state: 'completed', binding: { model: fixture.model!, thinking: 'high' } },
      originalBinding: { model: fixture.model!, thinking: 'medium' }, queueIndex: -1, revision: 0,
    }];
    const { container } = await mount();
    await pickModel(container);
    await click(dialogButton(container, 'Switch at next step'));
    expect(switchAgentModel.mock.calls.at(-1)?.[2].thinking).toBe('high');
  });

  it.each(['session', 'profile'] as const)('carries only manual effort from the persisted %s binding source', async source => {
    fixture.session = { ...fixture.session!, agent_config: { ...fixture.session!.agent_config, execution: {
      version: 1, selection: { executor: 'native', profile: 'agent', overrides: { model: fixture.model, thinking: 'high' } },
      effective: { model: fixture.model, thinking: 'high', kiki_context: [], allow_kiki_subagents: false }, sources: { thinking: source }, generation: 1,
    } } } as Session;
    const { container } = await mount();
    await pickModel(container);
    await click(dialogButton(container, 'Switch at next step'));
    expect(switchAgentModel.mock.calls.at(-1)?.[2].thinking).toBe(source === 'session' ? 'high' : undefined);
  });

  it.each([undefined, ''])('omits automatic or cleared effort from a model switch; selection=%s', async effort => {
    const { container } = await mount();
    if (effort !== undefined) {
      await click(await waitForElement(container, '#composer-execution-select'));
      await click(await waitForElement(container, '[data-execution-effort="high"]'));
      await click(await waitForElement(container, '[data-execution-effort=""]'));
      await click(await waitForElement(container, '#composer-execution-select'));
    }
    await pickModel(container);
    await click(dialogButton(container, 'Switch at next step'));
    expect(switchAgentModel.mock.calls.at(-1)?.[2].thinking).toBeUndefined();
  });

  it('adjusts an unsupported manual effort in the switch dialog and submits a chosen target effort', async () => {
    fixture.session = { ...fixture.session!, agent_config: { ...fixture.session!.agent_config, execution: {
      version: 1, selection: { executor: 'native', profile: 'agent', overrides: { model: fixture.model, thinking: 'xhigh' } },
      effective: { model: fixture.model, thinking: 'xhigh', kiki_context: [], allow_kiki_subagents: false }, sources: { thinking: 'session' }, generation: 1,
    } } } as Session;
    listModels.mockResolvedValue({
      items: [
        { ...catalogModel('fixture/live-model', 'Live'), support_efforts: ['low', 'medium', 'high', 'xhigh'], default_effort: 'high' },
        { ...catalogModel('fixture/other-model', 'Other'), support_efforts: ['low', 'medium'], default_effort: 'medium' },
      ],
    });
    const { container } = await mount();
    await pickModel(container);
    const note = await waitForElement(container, '[data-model-switch-effort-adjusted]');
    expect(note.textContent).toBe('Very high isn’t available; preselected Medium.');
    expect(container.querySelector('[data-model-switch-effort="medium"]')?.getAttribute('aria-checked')).toBe('true');
    await click(container.querySelector('[data-model-switch-effort="low"]'));
    await click(dialogButton(container, 'Switch at next step'));
    expect(switchAgentModel).toHaveBeenLastCalledWith('session-a', 'main', expect.objectContaining({
      model: 'fixture/other-model',
      thinking: 'low',
    }));
  });
});

describe('same-executor model selection across a profile switch', () => {
  const liveModel = 'fixture/live-model';

  beforeEach(() => {
    fixture.model = liveModel;
    listModels.mockResolvedValue({
      items: [catalogModel(liveModel, 'Live'), catalogModel('fixture/pinned-model', 'Pinned')],
    });
    listNamedAgentProfiles.mockResolvedValue({
      items: [
        { name: 'agent', source: 'builtin', main: true, disabled: false, routes: [] },
        workspaceProfile('open'),
        workspaceProfile('pinned', { pinned_model_alias: 'fixture/pinned-model' }),
      ],
    });
  });

  async function chooseLiveModel(container: HTMLElement): Promise<void> {
    await click(await waitForElement(container, '#composer-execution-select'));
    await click(await waitForElement(container, `[data-execution-model="${liveModel}"]`));
    await settle();
  }

  async function chooseEffort(container: HTMLElement, effort: string): Promise<void> {
    await click(await waitForElement(container, '#composer-execution-select'));
    await click(await waitForElement(container, `[data-execution-effort="${effort}"]`));
    await click(await waitForElement(container, '#composer-execution-select'));
    await settle();
  }

  async function chooseProfile(container: HTMLElement, name: string): Promise<void> {
    await click(profileTrigger(container));
    await settle();
    await click(profileRow(container, name));
    await settle();
  }

  it.each([false, true])('follows model-profile effort defaults while retaining manual effort across profile selection and restore (manual=%s)', async (manual) => {
    listModels.mockResolvedValue({ items: [liveModel, 'fixture/pinned-model'].map((id) => ({
      ...catalogModel(id, id === liveModel ? 'Live' : 'Pinned'),
      support_efforts: ['low', 'medium', 'high'], default_effort: 'medium',
    })) });
    listNamedAgentProfiles.mockResolvedValue({ items: [workspaceProfile('agent'), workspaceProfile('pinned', {
      pinned_model_alias: 'fixture/pinned-model', thinking_effort: 'high',
      model_profiles: [{ alias: liveModel, thinking_effort: 'low' }],
    })] });
    let { container } = await mount();
    await chooseProfile(container, 'pinned');
    if (manual) await chooseEffort(container, 'medium');
    expect(container.querySelector('#composer-execution-select')?.textContent).toContain(manual ? 'Medium' : 'High');
    await chooseLiveModel(container);
    expect(container.querySelector('#composer-execution-select')?.textContent).toContain(manual ? 'Medium' : 'Low');
    for (const root of roots.splice(0)) await act(async () => { root.unmount(); });
    ({ container } = await mount());
    expect(container.querySelector('#composer-execution-select')?.textContent).toContain(manual ? 'Medium' : 'Low');
    for (const root of roots.splice(0)) await act(async () => { root.unmount(); });
    resetComposerMemoryForTests();
    ({ container } = await mount());
    await chooseProfile(container, 'pinned');
    if (manual) await chooseEffort(container, 'medium');
    expect(container.querySelector('#composer-execution-select')?.textContent).toContain(manual ? 'Medium' : 'High');
    await chooseLiveModel(container);
    expect(container.querySelector('#composer-execution-select')?.textContent).toContain(manual ? 'Medium' : 'Low');
    await sendNextMessage(container);
    const submission = submissionOf(sendPrompt.mock.calls[0]?.[0]);
    expect(submission.model).toBe(liveModel);
    expect(submission.thinking).toBe(manual ? 'medium' : undefined);
    expect(submission.execution).toMatchObject({ executor: 'native', profile: 'pinned' });
  });

  it('sends the model the user selected on this executor when the next profile has no pin', async () => {
    const { container } = await mount();
    await chooseLiveModel(container);
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    await chooseProfile(container, 'open');

    const modelTrigger = container.querySelector('#composer-execution-select');
    expect(modelTrigger?.textContent).toContain('Live');
    await sendNextMessage(container);

    expect(sendPrompt).toHaveBeenCalledTimes(1);
    const submission = sendPrompt.mock.calls[0]?.[0] as {
      execution?: { executor?: string; profile?: string; overrides?: { model?: string | null } };
      model?: string;
      thinking?: string;
    };
    expect(submission.execution).toMatchObject({ executor: 'native', profile: 'open' });
    expect(submission.execution?.overrides).toBeUndefined();
    expect(submission.model).toBe(liveModel);
    expect(submission.thinking).toBeUndefined();
  });

  it('adopts a profile pin instead of sending the previously selected model', async () => {
    const { container } = await mount();
    await chooseLiveModel(container);
    await chooseProfile(container, 'pinned');

    const modelTrigger = container.querySelector('#composer-execution-select');
    expect(modelTrigger?.textContent).toContain('Pinned');
    expect(modelTrigger?.textContent).not.toContain('Live');
    await sendNextMessage(container);

    expect(sendPrompt).toHaveBeenCalledTimes(1);
    const submission = sendPrompt.mock.calls[0]?.[0] as {
      execution?: { executor?: string; profile?: string; overrides?: { model?: string | null } };
      model?: string;
      thinking?: string;
    };
    expect(submission.execution).toMatchObject({ executor: 'native', profile: 'pinned' });
    expect(submission.execution?.overrides?.model).toBeUndefined();
    expect(submission.model).toBeUndefined();
    expect(submission.thinking).toBeUndefined();
  });

  it('cancels a pinned profile and restores the live display and request', async () => {
    const { container } = await mount();
    await chooseProfile(container, 'pinned');
    expect(container.querySelector('#composer-execution-select')?.textContent).toContain('Pinned');
    await click(container.querySelector('[data-execution-cancel-pending]'));
    expect(profileTrigger(container)?.textContent).not.toContain('next message');
    expect(container.querySelector('#composer-execution-select')?.textContent).not.toContain('Pinned');
    await sendNextMessage(container);
    expect(submissionOf(sendPrompt.mock.calls[0]?.[0]).execution).toBeUndefined();
    expect(submissionOf(sendPrompt.mock.calls[0]?.[0]).model).toBeUndefined();
  });

  it('replaces a pinned pending profile with an unpinned one without leaking the previous pin', async () => {
    const { container } = await mount();
    await chooseProfile(container, 'pinned');
    await chooseProfile(container, 'open');
    expect(container.querySelector('#composer-execution-select')?.textContent).not.toContain('Pinned');
    await sendNextMessage(container);
    const submission = submissionOf(sendPrompt.mock.calls[0]?.[0]);
    expect(submission.execution).toMatchObject({ executor: 'native', profile: 'open' });
    expect(submission.execution?.overrides?.model).toBeUndefined();
    expect(submission.model).toBeUndefined();
  });
});

const EFFORT_SHOT_DIR = join(import.meta.dirname, '..', '..', '..', '..', '.tmp', 'effort-switch-185');

function submissionOf(call: unknown): {
  execution?: { executor?: string; profile?: string; overrides?: { model?: string | null; thinking?: string | null } };
  model?: string;
  thinking?: string | null;
  profile?: string;
} {
  return call as {
    execution?: { executor?: string; profile?: string; overrides?: { model?: string | null; thinking?: string | null } };
    model?: string;
    thinking?: string | null;
    profile?: string;
  };
}

describe('returning from an external engine to native Kiki', () => {
  it('uses the native profile contract, cancels without a rebind and confirms on the next pick', async () => {
    fixture.session = { ...fixture.session!, executor_id: 'claude-acp', agent_config: { ...fixture.session!.agent_config, execution: {
      version: 1, selection: { executor: 'claude-acp', overrides: { model: 'vendor/sonnet' } },
      effective: { model: 'vendor/sonnet', kiki_context: [], allow_kiki_subagents: false }, sources: {}, generation: 1,
    } } } as Session;
    const { container } = await mount();
    const pickNative = async () => {
      await click(profileTrigger(container));
      await click(await waitForElement(container, '[data-execution-bare="native"]'));
    };
    await pickNative();
    expect(container.querySelectorAll('[role="alertdialog"]')).toHaveLength(1);
    const dialog = container.querySelector('[role="alertdialog"]');
    expect(dialog?.textContent).toContain('The agent profile supplies Kiki’s prompt, tools and context');
    expect(dialog?.textContent).toContain('Kiki continues with this conversation’s context');
    expect(dialog?.textContent).not.toContain('no Kiki profile');
    expect(dialog?.textContent).not.toContain('does not hand it the old conversation');
    await click(dialogButton(container, 'Cancel'));
    expect(profileTrigger(container)?.textContent).not.toContain('next message');
    expect(container.querySelector('#composer-execution-select')?.textContent).toContain('vendor/sonnet');
    expect(sendPrompt).not.toHaveBeenCalled();
    await pickNative();
    await click(dialogButton(container, 'Switch engine'));
    await sendNextMessage(container);
    expect(sendPrompt).toHaveBeenCalledTimes(1);
    expect(submissionOf(sendPrompt.mock.calls[0]?.[0]).execution).toEqual({ executor: 'native', profile: 'agent' });
    expect(submissionOf(sendPrompt.mock.calls[0]?.[0]).model).toBeUndefined();
    expect(abort).not.toHaveBeenCalled();
  });
});

describe('effort-only changes stay on the current engine', () => {
  const liveModel = 'fixture/live-model';

  function liveCatalog() {
    listModels.mockResolvedValue({
      items: [{
        id: liveModel,
        provider_id: 'fixture',
        remote_id: liveModel,
        display_name: 'Live',
        max_context_size: 128000,
        support_efforts: ['low', 'medium', 'high'],
        default_effort: 'medium',
      }],
    });
  }

  it('changes native effort without an engine confirmation and keeps executor and model off the payload', async () => {
    fixture.model = liveModel;
    liveCatalog();
    const { container } = await mount();
    await click(await waitForElement(container, '#composer-execution-select'));
    const high = await waitForElement(container, '[data-execution-effort="high"]');
    await click(high);
    await settle();

    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(container.textContent).not.toContain('Switch to Kiki?');
    expect(container.textContent).not.toContain('This engine did not report its models.');
    expect(container.textContent).not.toContain('Could not validate choices');
    expect(switchAgentModel).toHaveBeenCalledWith('session-a', 'main', expect.objectContaining({ model: liveModel, thinking: 'high', mode: 'direct' }));
    const trigger = container.querySelector('#composer-execution-select');
    expect(trigger?.textContent).toContain('Live');
    expect(trigger?.textContent).toContain('Medium');
    expect(trigger?.textContent).not.toContain('High');
    expect(container.querySelector('[data-model-switch-pending="direct"]')?.textContent).toContain('high');
    expect(high.getAttribute('aria-checked')).toBe('false');
    const live = ui(container).querySelector<HTMLButtonElement>('[data-execution-effort="medium"]')!;
    expect(live.getAttribute('aria-checked')).toBe('true');
    expect(live.className).toContain('bg-panel');
    expect(live.className).not.toContain('text-paper');

    await sendNextMessage(container);
    expect(sendPrompt).toHaveBeenCalledTimes(1);
    expect(sendPrompt.mock.calls[0]?.[0]).toMatchObject({ afterModelSwitch: fixture.switches[0]!.input.operationId });
    const submission = submissionOf(sendPrompt.mock.calls[0]?.[0]);
    expect(submission.thinking).toBeUndefined();
    expect(submission.execution).toBeUndefined();
    expect(submission.model).toBeUndefined();
    expect(submission.profile).toBeUndefined();
    expect(submitPrompt.mock.calls[0]?.[1]).toMatchObject({ after_model_switch: fixture.switches[0]!.input.operationId });
    expect(submitPrompt.mock.calls[0]?.[1].thinking).toBeUndefined();
    expect(submitPrompt.mock.calls[0]?.[1].model).toBeUndefined();
  }, 60_000);

  it('renders the selected native effort capsule in the historical panel color', async () => {
    fixture.model = liveModel;
    liveCatalog();
    const { container } = await mount();
    await click(await waitForElement(container, '#composer-execution-select'));
    await click(await waitForElement(container, '[data-execution-effort="high"]'));
    await settle();
    const selectedButton = ui(container).querySelector<HTMLButtonElement>('[data-execution-effort="medium"]');
    expect(selectedButton?.getAttribute('aria-checked')).toBe('true');
    expect(selectedButton?.className ?? '').toContain('bg-panel');
    const track = selectedButton?.parentElement;
    if (track === null || track === undefined) throw new Error('effort track is missing');

    // The painted colour below is resolved from the compiled tokens, so the
    // proof needs the build: a missing stylesheet fails here instead of passing
    // the class checks without the colour they stand for.
    const { cssPath } = resolveCompiledGuiStylesheet();

    await mkdir(EFFORT_SHOT_DIR, { recursive: true });
    await writeFile(join(EFFORT_SHOT_DIR, 'selected-effort.html'), track.outerHTML);
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ args: ['--no-proxy-server'] });
    try {
      const page = await browser.newPage({ viewport: { width: 520, height: 160 }, deviceScaleFactor: 2 });
      await page.setContent(
        '<!doctype html><html data-theme="light"><head><meta charset="utf-8"></head>'
        + '<body class="bg-canvas text-ink"><div class="bg-panel p-6">' + track.outerHTML + '</div></body></html>',
      );
      await page.addStyleTag({ path: cssPath });
      // The capsules exist before the stylesheet, so transition-colors starts
      // on the unstyled button face. Settle on the token the class actually sets.
      await page.evaluate(() => { for (const animation of document.getAnimations()) animation.finish(); });
      const selected = page.locator('[data-execution-effort="medium"]');
      const idle = page.locator('[data-execution-effort="high"]');
      const color = await selected.evaluate((el) => {
        const style = getComputedStyle(el);
        return { backgroundColor: style.backgroundColor, color: style.color, className: el.className };
      });
      const idleColor = await idle.evaluate((el) => getComputedStyle(el).backgroundColor);
      expect(color.backgroundColor).toBe('rgb(255, 253, 250)');
      expect(color.color).toBe('rgb(27, 26, 23)');
      expect(color.backgroundColor).not.toBe('rgb(27, 26, 23)');
      expect(color.className).toContain('bg-panel');
      expect(color.className).not.toContain('text-paper');
      expect(idleColor).not.toBe('rgb(27, 26, 23)');
      const shot = join(EFFORT_SHOT_DIR, 'selected-effort.png');
      await page.locator('body > div').screenshot({ path: shot });
      await writeFile(join(EFFORT_SHOT_DIR, 'selected-effort-color.json'), JSON.stringify({
        selected: color,
        idleBackground: idleColor,
        stylesheet: cssPath,
        shot,
      }, null, 2));
    } finally {
      await browser.close();
    }
  }, 60_000);

  it('changes external effort without an engine confirmation and keeps the bound model', async () => {
    fixture.model = undefined;
    listModels.mockResolvedValue({
      items: [{
        id: 'fixture/kiki-pro',
        provider_id: 'fixture',
        remote_id: 'kiki-pro',
        display_name: 'Kiki Pro',
        max_context_size: 128000,
        support_efforts: ['low', 'medium', 'high'],
        default_effort: 'medium',
      }],
    });
    fixture.session = {
      ...fixture.session!,
      executor_id: 'claude-acp',
      agent_config: {
        ...fixture.session!.agent_config,
        execution: {
          version: 1,
          selection: { executor: 'claude-acp', overrides: { model: 'vendor/sonnet', thinking: 'medium' } },
          effective: { model: 'vendor/sonnet', thinking: 'medium', kiki_context: [], allow_kiki_subagents: false },
          sources: {},
          generation: 1,
        },
      },
    };

    const { container } = await mount();
    const trigger = await waitForElement(container, '#composer-execution-select');
    expect(trigger.textContent).toContain('vendor/sonnet');
    await click(trigger);
    const high = await waitForElement(container, '[data-execution-effort="high"]');
    await click(high);
    await settle();

    expect(getExecutorModels).toHaveBeenCalled();
    expect(listModels).toHaveBeenCalled();
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(container.textContent).not.toContain('Switch to');
    expect(container.textContent).not.toContain('This engine did not report its models.');
    expect(container.textContent).not.toContain('Could not validate choices');
    const titles = [...container.querySelectorAll<HTMLElement>('[title]')].map((el) => el.title).join('\n');
    expect(titles).not.toContain('This engine did not report its models.');
    expect(trigger.textContent).toContain('vendor/sonnet');
    expect(trigger.textContent).toContain('High');
    expect(trigger.textContent).not.toContain('Medium');

    await sendNextMessage(container);
    expect(sendPrompt).toHaveBeenCalledTimes(1);
    const submission = submissionOf(sendPrompt.mock.calls[0]?.[0]);
    expect(submission.thinking).toBe('high');
    expect(submission.execution).toBeUndefined();
    expect(submission.model).toBeUndefined();
    expect(submission.profile).toBeUndefined();
  }, 60_000);

  it('sends null when Default clears an external thinking override', async () => {
    fixture.model = undefined;
    listModels.mockResolvedValue({ items: [] });
    fixture.session = {
      ...fixture.session!,
      executor_id: 'claude-acp',
      agent_config: {
        ...fixture.session!.agent_config,
        execution: {
          version: 1,
          selection: { executor: 'claude-acp', overrides: { model: 'vendor/sonnet', thinking: 'medium' } },
          effective: { model: 'vendor/sonnet', thinking: 'medium', kiki_context: [], allow_kiki_subagents: false },
          sources: {},
          generation: 1,
        },
      },
    };

    const { container } = await mount();
    await click(await waitForElement(container, '#composer-execution-select'));
    await click(await waitForElement(container, '[data-execution-effort=""]'));
    await settle();

    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(container.textContent).not.toContain('Switch to');
    await sendNextMessage(container);
    expect(sendPrompt).toHaveBeenCalledTimes(1);
    const submission = submissionOf(sendPrompt.mock.calls[0]?.[0]);
    expect(submission.thinking).toBeNull();
    expect(submission.execution).toBeUndefined();
    expect(submission.model).toBeUndefined();
    expect(submission.profile).toBeUndefined();
  }, 60_000);
});

describe('live model and effort controls', () => {
  beforeEach(() => {
    fixture.model = 'fixture/live-model';
    listModels.mockResolvedValue({ items: [catalogModel('fixture/live-model', 'Live'), catalogModel('fixture/other-model', 'Other')] });
    switchAgentModel.mockReset().mockResolvedValue({ state: 'pending' });
  });

  it('submits a confirmed model switch without sending the draft', async () => {
    const { container } = await mount();
    await type('keep this draft', container);
    await click(await waitForElement(container, '#composer-execution-select'));
    await click(await waitForElement(container, '[data-execution-model="fixture/other-model"]'));
    await click(dialogButton(container, 'Switch at next step'));
    expect(switchAgentModel).toHaveBeenCalledWith('session-a', 'main', expect.objectContaining({ model: 'fixture/other-model', mode: 'fresh' }));
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(composerInput(container)?.value).toBe('keep this draft');
  });

  it('clears native effort through the explicit null switch contract', async () => {
    const { container } = await mount();
    await click(await waitForElement(container, '#composer-execution-select'));
    await click(await waitForElement(container, '[data-execution-effort=""]'));
    expect(switchAgentModel).toHaveBeenCalledWith('session-a', 'main', expect.objectContaining({ model: 'fixture/live-model', thinking: null, mode: 'direct' }));
    expect(sendPrompt).not.toHaveBeenCalled();
  });

  it('submits an effort-only change and leaves the live value after failure', async () => {
    switchAgentModel.mockRejectedValueOnce(new Error('effort binding failed'));
    const { container } = await mount();
    await click(await waitForElement(container, '#composer-execution-select'));
    await click(await waitForElement(container, '[data-effort="high"]'));
    expect(switchAgentModel).toHaveBeenCalledWith('session-a', 'main', expect.objectContaining({ model: 'fixture/live-model', thinking: 'high', mode: 'direct' }));
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(getToasts().some(toast => toast.text.includes('effort binding failed'))).toBe(true);
    expect(container.querySelector('#composer-execution-select')?.textContent).toContain('Medium');
    expect(container.querySelector('#composer-execution-select')?.textContent).not.toContain('High');
  });

  it('opens ModelSwitchDialog on a long tail-paginated session with no user block in window when picking step-5', async () => {
    fixture.busy = false;
    fixture.blocks = [
      { kind: 'notice', id: 'notice-tail', text: 'cron tick', tone: 'neutral' },
    ];
    fixture.hasMoreHistory = true;
    fixture.model = 'axon-message/gemini-4-hydrogen';
    fixture.thinkingEffort = 'high';
    listModels.mockResolvedValue({
      items: [
        {
          id: 'axon-message/gemini-4-hydrogen',
          provider_id: 'axon-message',
          remote_id: 'gemini-4-hydrogen',
          display_name: 'Gemini 4 Hydrogen',
          max_context_size: 128000,
          support_efforts: ['low', 'medium', 'high', 'xhigh'],
          default_effort: 'high',
        },
        {
          id: 'axon-message/step-5',
          provider_id: 'axon-message',
          remote_id: 'step-5',
          display_name: 'Step 5',
          max_context_size: 128000,
          support_efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
          default_effort: 'high',
        },
      ],
    });
    const { container } = await mount();
    await click(await waitForElement(container, '#composer-execution-select'));
    await click(await waitForElement(container, '[data-execution-model="axon-message/step-5"]'));
    await settle();

    // Must open ModelSwitchDialog instead of taking the pre-first-message shortcut, with fresh first as default.
    expect(
      [...ui(container).querySelectorAll<HTMLElement>('[data-model-switch-mode]')].map((el) => el.dataset['modelSwitchMode']),
    ).toEqual(['fresh', 'direct', 'compact']);
    const maxOption = await waitForElement(container, '[data-model-switch-effort="max"]');
    await click(maxOption);
    await click(dialogButton(container, 'Switch model'));
    await settle();
    expect(switchAgentModel).toHaveBeenCalledWith(
      'session-a',
      'main',
      expect.objectContaining({
        model: 'axon-message/step-5',
        thinking: 'max',
        mode: 'fresh',
        selectedFromModel: 'axon-message/gemini-4-hydrogen',
      }),
    );
  });

  it('keeps effort local on a pre-first-message session after picking a different model instead of posting against the old bound model', async () => {
    fixture.busy = false;
    fixture.blocks = [];
    fixture.hasMoreHistory = false;
    fixture.model = 'axon-message/gemini-4-hydrogen';
    fixture.thinkingEffort = 'high';
    listModels.mockResolvedValue({
      items: [
        {
          id: 'axon-message/gemini-4-hydrogen',
          provider_id: 'axon-message',
          remote_id: 'gemini-4-hydrogen',
          display_name: 'Gemini 4 Hydrogen',
          max_context_size: 128000,
          support_efforts: ['low', 'medium', 'high', 'xhigh'],
          default_effort: 'high',
        },
        {
          id: 'axon-message/step-5',
          provider_id: 'axon-message',
          remote_id: 'step-5',
          display_name: 'Step 5',
          max_context_size: 128000,
          support_efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
          default_effort: 'high',
        },
      ],
    });
    const { container } = await mount();
    await click(await waitForElement(container, '#composer-execution-select'));
    await click(await waitForElement(container, '[data-execution-model="axon-message/step-5"]'));
    await settle();
    // Reopen picker and select step-5's max effort.
    await click(await waitForElement(container, '#composer-execution-select'));
    await click(await waitForElement(container, '[data-execution-effort="max"]'));
    await settle();

    // Never sends applyMainEffortSetting against the old bound model (g4h).
    expect(switchAgentModel).not.toHaveBeenCalled();
    expect(ui(container).querySelector('#composer-execution-select')?.textContent).toContain('Step 5');
    expect(ui(container).querySelector('#composer-execution-select')?.textContent).toContain('Max');

    await sendNextMessage(container);
    expect(sendPrompt).toHaveBeenCalledTimes(1);
    const submission = submissionOf(sendPrompt.mock.calls[0]?.[0]);
    expect(submission.model).toBe('axon-message/step-5');
    expect(submission.thinking).toBe('max');
  });

  it('does not let a failed config.invalid setting override the displayed binding and dismisses cleanly without doomed retry', async () => {
    fixture.busy = false;
    fixture.model = 'axon-message/gemini-4-hydrogen';
    fixture.thinkingEffort = 'high';
    fixture.switches = [{
      input: {
        operationId: 'op-bad-effort',
        model: 'axon-message/gemini-4-hydrogen',
        thinking: 'max',
        mode: 'direct',
        intent: 'setting',
      },
      revision: 0,
      placement: 'setting',
      queueIndex: -1,
      originalBinding: { model: 'axon-message/gemini-4-hydrogen', thinking: 'high' },
      receipt: {
        operationId: 'op-bad-effort',
        agentId: 'main',
        state: 'failed',
        mode: 'direct',
        fromModel: 'axon-message/gemini-4-hydrogen',
        toModel: 'axon-message/gemini-4-hydrogen',
        error: {
          code: 'config.invalid',
          message: 'Thinking effort "max" is not supported by the selected model (supported: low, medium, high, xhigh)',
        },
      },
    }];
    listModels.mockResolvedValue({
      items: [{
        id: 'axon-message/gemini-4-hydrogen',
        provider_id: 'axon-message',
        remote_id: 'gemini-4-hydrogen',
        display_name: 'Gemini 4 Hydrogen',
        max_context_size: 128000,
        support_efforts: ['low', 'medium', 'high', 'xhigh'],
        default_effort: 'high',
      }],
    });
    const { container } = await mount();
    const trigger = await waitForElement(container, '#composer-execution-select');
    // Real bound model + effort stay displayed; rejected "Max" must not impersonate active binding.
    expect(trigger.textContent).toContain('Gemini 4 Hydrogen');
    expect(trigger.textContent).toContain('High');
    expect(trigger.textContent).not.toContain('Max');

    const status = await waitForElement(container, '[data-binding-setting="failed"]');
    expect(status.querySelector('[data-binding-setting-retry]')).toBeNull();
    const dismissButton = status.querySelector<HTMLButtonElement>('[data-binding-setting-dismiss]');
    expect(dismissButton).not.toBeNull();

    await click(dismissButton);
    await settle();
    expect(recoverAgentModelSwitch).toHaveBeenCalledWith('session-a', 'main', 'op-bad-effort', 'keep_original');
    expect(ui(container).querySelector('[data-binding-setting="failed"]')).toBeNull();
  });
});

describe('live session bidirectional persona switching through ProfileSelect', () => {
  beforeEach(() => {
    fixture.busy = false;
    fixture.profile = 'agent';
    fixture.model = 'fixture/default-model';
    fixture.session = {
      ...fixture.session!,
      title: 'Polling thread',
      agent_config: { profile: 'agent', model: 'fixture/default-model' },
      usage: { ...emptySessionUsage(), turn_count: 1 },
    };
  });

  it('switches a regular thread to a persona thread via a single profile update and refreshes the chip', async () => {
    const { container } = await mount();
    await click(profileTrigger(container));
    await settle();

    const niaOption = ui(container).querySelector<HTMLButtonElement>('[data-composer-persona-option="nia"] button');
    expect(niaOption).not.toBeNull();
    await click(niaOption);
    await settle();

    expect(updateSessionProfile).toHaveBeenCalledExactlyOnceWith('session-a', {
      agent_config: { persona: 'nia' },
    });
    expect(ui(container).querySelector('[data-composer-persona-chip="nia"]')).not.toBeNull();
    expect(profileTrigger(container)?.textContent).toContain('妮娅');
    expect(getToasts().some((toast) => toast.tone === 'success' && toast.text.includes('妮娅'))).toBe(true);
  });

  it('omits the inline chip clear button on existing persona conversations while allowing menu switch back', async () => {
    fixture.session = {
      ...fixture.session!,
      agent_config: {
        profile: 'agent',
        model: 'fixture/nia-model',
        persona: { id: 'nia', name: '妮娅' },
      },
    };
    const { container } = await mount();
    const chip = ui(container).querySelector('[data-composer-persona-chip="nia"]');
    expect(chip).not.toBeNull();
    expect(ui(container).querySelector('[data-composer-persona-clear]')).toBeNull();
    expect(chip?.className).toContain('pr-1.5');
    expect(chip?.className).not.toContain('pr-6');

    await click(profileTrigger(container));
    await settle();
    await click(ui(container).querySelector<HTMLButtonElement>('[data-execution-bare="native"]'));
    await settle();

    expect(updateSessionProfile).toHaveBeenCalledExactlyOnceWith('session-a', {
      agent_config: { persona: null },
    });
    expect(ui(container).querySelector('[data-composer-persona-chip]')).toBeNull();
    expect(profileTrigger(container)?.textContent).toContain('Kiki');
  });

  it('atomically clears persona and switches to a named profile in a single request without dual-call race', async () => {
    fixture.session = {
      ...fixture.session!,
      agent_config: {
        profile: 'agent',
        model: 'fixture/nia-model',
        persona: { id: 'nia', name: '妮娅' },
      },
    };
    const { container } = await mount();
    await click(profileTrigger(container));
    await settle();

    await click(profileRow(container, 'reviewer'));
    await settle();

    expect(updateSessionProfile).toHaveBeenCalledExactlyOnceWith('session-a', {
      agent_config: { persona: null, profile: 'reviewer' },
    });
    expect(ui(container).querySelector('[data-composer-persona-chip]')).toBeNull();
    expect(profileTrigger(container)?.textContent).toContain('reviewer');
    expect(ui(container).querySelector('[role="alertdialog"]')).toBeNull();
  });

  it('clears a persona back to default Kiki even when its underlying profile is already agent', async () => {
    fixture.session = {
      ...fixture.session!,
      agent_config: {
        profile: 'agent',
        model: 'fixture/nia-model',
        persona: { id: 'nia', name: '妮娅' },
      },
    };
    const { container } = await mount();
    await click(profileTrigger(container));
    await settle();

    const nativeRow = ui(container).querySelector<HTMLButtonElement>('[data-execution-bare="native"]');
    expect(nativeRow?.getAttribute('aria-selected')).toBe('false');
    await click(nativeRow);
    await settle();

    expect(updateSessionProfile).toHaveBeenCalledExactlyOnceWith('session-a', {
      agent_config: { persona: null },
    });
    expect(ui(container).querySelector('[data-composer-persona-chip]')).toBeNull();
  });

  it('switches directly from persona A to persona B in a single request', async () => {
    fixture.session = {
      ...fixture.session!,
      agent_config: {
        profile: 'agent',
        model: 'fixture/nia-model',
        persona: { id: 'nia', name: '妮娅' },
      },
    };
    const { container } = await mount();
    await click(profileTrigger(container));
    await settle();

    const xiaoYouOption = ui(container).querySelector<HTMLButtonElement>('[data-composer-persona-option="xiao-you"] button');
    expect(xiaoYouOption).not.toBeNull();
    await click(xiaoYouOption);
    await settle();

    expect(updateSessionProfile).toHaveBeenCalledExactlyOnceWith('session-a', {
      agent_config: { persona: 'xiao-you' },
    });
    expect(ui(container).querySelector('[data-composer-persona-chip="xiao-you"]')).not.toBeNull();
    expect(profileTrigger(container)?.textContent).toContain('小柚');
  });

  it('does not expose persona switching or clearing controls on room member sessions', async () => {
    fixture.session = {
      ...fixture.session!,
      agent_config: {
        profile: 'agent',
        model: 'fixture/nia-model',
        persona: { id: 'nia', name: '妮娅' },
      },
      metadata: { cwd: '/workspace', room_member_of: 'room-1' },
    };
    const { container } = await mount();
    expect(ui(container).querySelector('[data-composer-persona-clear]')).toBeNull();

    await click(profileTrigger(container));
    await settle();
    expect(ui(container).querySelector('[data-composer-persona-option]')).toBeNull();
    expect(updateSessionProfile).not.toHaveBeenCalled();
  });

  it('surfaces backend busy errors clearly without swallowing errors or discarding the draft', async () => {
    fixture.busy = true;
    updateSessionProfile.mockRejectedValueOnce(new Error('Wait for this conversation to become idle before changing its persona.'));
    const { container } = await mount();
    await type('keep this unfinished message', container);

    await click(profileTrigger(container));
    await settle();
    const niaOption = ui(container).querySelector<HTMLButtonElement>('[data-composer-persona-option="nia"] button');
    await click(niaOption);
    await settle();

    expect(updateSessionProfile).toHaveBeenCalledExactlyOnceWith('session-a', {
      agent_config: { persona: 'nia' },
    });
    expect(getToasts().some((toast) => toast.tone === 'error' && toast.text.includes('Wait for this conversation to become idle'))).toBe(true);
    expect(composerInput(container)?.value).toBe('keep this unfinished message');
    expect(ui(container).querySelector('[data-composer-persona-chip]')).toBeNull();
  });

  it('refuses persona selection with a clear toast instead of sending an invalid combined request when bound to an external executor', async () => {
    fixture.session = {
      ...fixture.session!,
      agent_config: {
        model: 'vendor/sonnet',
        execution: {
          version: 1,
          selection: { executor: 'claude-acp' },
          effective: { model: 'vendor/sonnet', thinking: 'medium', permission_mode: 'manual', kiki_context: [], allow_kiki_subagents: false },
          sources: {},
          generation: 1,
        },
      },
    };
    const { container } = await mount();
    await click(profileTrigger(container));
    await settle();
    const niaOption = ui(container).querySelector<HTMLButtonElement>('[data-composer-persona-option="nia"] button');
    await click(niaOption);
    await settle();

    expect(updateSessionProfile).not.toHaveBeenCalled();
    expect(getToasts().some((toast) => toast.tone === 'error' && toast.text.includes('Switch back to'))).toBe(true);
  });

  it('asks for confirmation before clearing persona when switching a persona thread to an external executor', async () => {
    fixture.session = {
      ...fixture.session!,
      agent_config: {
        profile: 'agent',
        model: 'fixture/nia-model',
        persona: { id: 'nia', name: '妮娅' },
      },
    };
    getConfig.mockResolvedValue({
      raw: { agent_executor_overrides: { 'claude-acp': { show_in_profile_list: true } } },
    });
    listExecutors.mockResolvedValue({
      items: [
        { id: 'native', label: 'Kiki', protocol: 'native', status: 'ready', model_binding: 'mapped', thinking_binding: 'mapped' },
        { id: 'claude-acp', label: 'Claude Code', protocol: 'acp-v1', status: 'ready', version: '2.1.0', model_binding: 'mapped', thinking_binding: 'unavailable', connection: { login_status: 'logged_in', default_args: [] } },
      ],
    });
    const { container } = await mount();
    await click(profileTrigger(container));
    await settle();

    // Picking an external executor opens confirmation first without prematurely clearing persona.
    const externalRow = ui(container).querySelector<HTMLButtonElement>('[data-execution-bare="claude-acp"]');
    expect(externalRow).not.toBeNull();
    await click(externalRow);
    await settle();
    expect(ui(container).querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(updateSessionProfile).not.toHaveBeenCalled();

    // Cancelling preserves the persona intact.
    await click(dialogButton(container, 'Cancel'));
    await settle();
    expect(updateSessionProfile).not.toHaveBeenCalled();
    expect(ui(container).querySelector('[data-composer-persona-chip="nia"]')).not.toBeNull();

    // Confirming clears persona first in a separate request (never combining persona + execution).
    await click(profileTrigger(container));
    await settle();
    await click(ui(container).querySelector<HTMLButtonElement>('[data-execution-bare="claude-acp"]'));
    await settle();
    const confirmBtn = [...ui(container).querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')]
      .find((button) => button.textContent?.trim() !== 'Cancel');
    await click(confirmBtn);
    await settle();

    expect(updateSessionProfile).toHaveBeenCalledExactlyOnceWith('session-a', {
      agent_config: { persona: null },
    });
    expect(ui(container).querySelector('[data-composer-persona-chip]')).toBeNull();
    expect(profileTrigger(container)?.textContent).toContain('next message');
  });

  it('falls back to server default_permission_mode when cold state omits permissionMode and preserves explicit session mode', async () => {
    fixture.permissionMode = undefined;
    getConfig.mockResolvedValue({ default_permission_mode: 'yolo' });
    const cold = await mount();
    await settle();
    const coldTrigger = cold.container.querySelector<HTMLButtonElement>('[data-mode-select] button');
    expect(coldTrigger?.getAttribute('data-permission-tone')).toBe('danger');
    await click(coldTrigger);
    await settle();
    expect(document.querySelector('[data-permission-panel] [data-permission-mode="yolo"]')?.getAttribute('aria-selected')).toBe('true');
    await act(async () => { cold.root.unmount(); });
    cold.container.remove();

    fixture.permissionMode = 'manual';
    const explicit = await mount();
    await settle();
    const explicitTrigger = explicit.container.querySelector<HTMLButtonElement>('[data-mode-select] button');
    expect(explicitTrigger?.getAttribute('data-permission-tone')).toBe('plain');
    await click(explicitTrigger);
    await settle();
    expect(document.querySelector('[data-permission-panel] [data-permission-mode="manual"]')?.getAttribute('aria-selected')).toBe('true');
    fixture.permissionMode = undefined;
  });
});
