// @vitest-environment jsdom

import { act, useImperativeHandle, useState, type ReactNode, type Ref } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { Session } from '@kiki/protocol';
import { resetLayoutPreferencesForTests } from '@kiki/session-core/settings';
import { ApiError } from '@kiki/session-core/transport';
import { I18nProvider } from '../i18n';
import * as away from '../lib/awayNotify';
import type { MediaPreviewApi } from './mediaPreviewContext';
import { readTimelineView, writeTimelineView } from './message/messageViewMode';
import { SessionRouteView, SessionTitle } from './SessionView';

// SessionView with its surroundings stubbed down to what an agent open from
// the rail touches: the rail (which calls onOpenSubagent), the preview
// provider (which opens a tab and renders it), and the viewport width.

const { opened, fixture } = vi.hoisted(() => ({
  opened: [] as string[],
  fixture: {
    session: undefined as Session | undefined,
    blocks: [] as import('@kiki/session-core/session').SessionViewState['blocks'],
    notify: () => {},
    pending: 'none' as 'none' | 'approval' | 'question',
    partialPrompts: false,
    readMediaPreview: vi.fn(),
    loadEditAttachments: undefined as import('./Transcript').TranscriptRowActions['loadEditAttachments'],
    seat: undefined as import('./ConversationShell').ConversationSeat | undefined,
    previewPresentation: { open: false, maximized: false } as import('./ConversationShell').ConversationPreviewPresentation,
  },
}));

vi.mock('../host', () => ({ useHost: () => ({ kind: 'browser' }) }));
vi.mock('../state/connection', () => {
  const client = {
    klient: { session: () => ({ agent: () => ({ isCompacting: async () => false, getLoopStatus: async () => ({ state: 'idle' }), events: { on: () => ({ ready: Promise.resolve(), dispose: () => {} }), onError: () => ({ dispose: () => {} }) } }) }) },
    sessionView: () => ({}),
    getConfig: () => Promise.resolve({}),
    readingOptions: () => ({}),
    readSessionMediaPreviewBytes: fixture.readMediaPreview,
    listModels: () => Promise.resolve({ items: [] }),
    listAgentModelSwitches: () => Promise.resolve([]),
    subscribeAgentModelSwitches: () => ({ ready: Promise.resolve(), dispose: () => {} }),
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
  const forest = actual.buildAgentForest([], [
    { agentId: 'main', name: 'Main' },
    { agentId: 'worker', parentAgentId: 'main', name: 'Worker', status: 'running' },
  ]);
  class StubSessionController {
    readonly sessionId: string;
    private readonly listeners = new Set<() => void>();
    readonly subscribe = (listener: () => void) => {
      this.listeners.add(listener);
      return () => { this.listeners.delete(listener); };
    };
    readonly subscribeInterruptedPrompt = () => () => {};
    readonly subscribeAgent = (agentId: string, listener: () => void) => agentId === 'main' ? this.subscribe(listener) : () => {};
    readonly getState: () => ReturnType<typeof actual.createViewState>;
    readonly getAgentState: () => ReturnType<typeof actual.createViewState>;
    private state: ReturnType<typeof actual.createViewState>;
    constructor(_sessions: unknown, _view: unknown, sessionId: string) {
      this.sessionId = sessionId;
      const buildState = () => {
        const next = { ...actual.createViewState(sessionId), session: fixture.session, blocks: fixture.blocks, pendingInteraction: fixture.pending };
        if (fixture.partialPrompts) {
          next.globalCoverage = {
            version: 1,
            tasks: { returned: 0, total: 0, hasMore: false },
            attachments: { returned: 0, total: 0, hasMore: false },
            prompts: { returned: 5, total: 34, hasMore: true },
          };
        }
        return next;
      };
      this.state = buildState();
      fixture.notify = () => {
        this.state = buildState();
        for (const listener of this.listeners) listener();
      };
      this.getState = () => this.state;
      this.getAgentState = () => this.state;
    }
    setFocusedAgent() {}
    refreshSession() { return Promise.resolve(); }
    open() { return Promise.resolve(); }
    close() {}
    getForest() { return forest; }
  }
  return { ...actual, SessionController: StubSessionController };
});
const slots = vi.hoisted(() => ({ header: null, dock: null, heroFooter: null, rail: null, footer: null, preview: null } as Record<string, HTMLElement | null>));
vi.mock('./ConversationShell', () => ({
  EMPTY_SLOTS: { header: null, dock: null, heroFooter: null, rail: null, footer: null, preview: null },
  useConversationShell: () => ({ slots, previewPresentation: fixture.previewPresentation }),
  useOptionalConversationShell: () => ({ slots, previewPresentation: fixture.previewPresentation }),
  useRegisterSeat: (seat: import('./ConversationShell').ConversationSeat) => { fixture.seat = seat; },
}));
vi.mock('./TerminalPanel', () => ({ TerminalPanel: () => null }));
vi.mock('./Transcript', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./Transcript')>();
  return { ...actual, Transcript: (props: { rowActions?: import('./Transcript').TranscriptRowActions }) => {
    fixture.loadEditAttachments = props.rowActions?.loadEditAttachments;
    return <div data-transcript />;
  } };
});
vi.mock('./SelectionQuoteButton', () => ({ SelectionQuoteButton: () => null }));
// The preview: a tab strip that opens (and selects) an agent tab.
let togglePreviewPanelCalls = 0;
vi.mock('./mediaPreview', () => ({
  PreviewToggleButton: () => null,
  useMediaPreview: () => undefined,
  MediaPreviewProvider: ({ children, apiRef }: { children: ReactNode; apiRef: Ref<MediaPreviewApi> }) => {
    const [tabs, setTabs] = useState<string[]>([]);
    useImperativeHandle(apiRef, () => ({
      openAgentPanel: (agentId: string) => {
        opened.push(agentId);
        setTabs((current) => (current.includes(agentId) ? current : [...current, agentId]));
      },
      get previewTabCount() {
        return Math.max(tabs.length, fixture.previewPresentation !== undefined ? 1 : 0);
      },
      get previewPanelOpen() {
        return fixture.previewPresentation?.open === true;
      },
      togglePreviewPanel: () => {
        togglePreviewPanelCalls += 1;
        if (fixture.previewPresentation !== undefined) {
          fixture.previewPresentation = {
            ...fixture.previewPresentation,
            open: !fixture.previewPresentation.open,
          };
        }
      },
    }) as unknown as MediaPreviewApi);
    return (
      <>
        <div role="tablist">
          {tabs.map((id, index) => (
            <div key={id} role="tab" tabIndex={0} data-preview-tab-key={`panel:${id}`}
              aria-selected={index === tabs.length - 1}>{id}</div>
          ))}
        </div>
        {children}
      </>
    );
  },
}));
// The rail: the three ways it opens an agent, all through onOpenSubagent.
function StubRail({ onOpenSubagent }: { onOpenSubagent: (agentId: string) => void }) {
  return (
    <aside data-session-rail>
      <button type="button" data-entry="roster" onClick={() => { onOpenSubagent('worker'); }}>row</button>
      <button type="button" data-entry="needs-you" onClick={() => { onOpenSubagent('worker'); }}>from</button>
      <button type="button" data-entry="relation" onClick={() => { onOpenSubagent('worker'); }}>chip</button>
    </aside>
  );
}
vi.mock('./RightRail', () => ({ RightRail: StubRail }));

let viewportBand: 'narrow' | 'priority' | 'wide' = 'narrow';
type MediaChangeListener = (event: MediaQueryListEvent) => void;
const mediaListeners = new Set<{ query: string; listener: MediaChangeListener }>();

function matchesBandQuery(query: string): boolean {
  if (query.includes('min-width: 1024px') && (query.includes('max-width: 1599px') || query.includes('max-width: 1359px'))) {
    return viewportBand === 'priority';
  }
  if (query.includes('max-width: 1023px') || query.includes('max-width: 639px')) {
    return viewportBand === 'narrow';
  }
  if (query.includes('min-width: 1024px')) {
    return viewportBand !== 'narrow';
  }
  return false;
}

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.setItem('kiki.locale', 'en');
  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() { return matchesBandQuery(query); },
    media: query,
    addEventListener: (event: string, listener: MediaChangeListener) => {
      if (event === 'change') mediaListeners.add({ query, listener });
    },
    removeEventListener: (event: string, listener: MediaChangeListener) => {
      if (event === 'change') {
        for (const entry of mediaListeners) {
          if (entry.query === query && entry.listener === listener) mediaListeners.delete(entry);
        }
      }
    },
  }));
});
afterAll(() => {
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  vi.unstubAllGlobals();
});

async function resizeTo(width: 'narrow' | 'priority' | 'wide'): Promise<void> {
  await act(async () => {
    viewportBand = width;
    for (const { query, listener } of [...mediaListeners]) {
      listener({ matches: matchesBandQuery(query), media: query } as MediaQueryListEvent);
    }
  });
}

async function mountAt(width: 'narrow' | 'priority' | 'wide', railOpenByDefault = true) {
  viewportBand = width;
  fixture.previewPresentation = { open: false, maximized: false };
  localStorage.setItem('kiki.settings', JSON.stringify({ railOpenByDefault }));
  // The docked rail's open/closed choice now persists; each mount here starts
  // from no saved choice, so the Settings default decides.
  localStorage.removeItem('kiki.layout');
  resetLayoutPreferencesForTests();
  opened.length = 0;
  const host = document.createElement('div');
  document.body.append(host);
  for (const name of ['header', 'dock', 'rail', 'footer'] as const) {
    const slot = document.createElement('div');
    slot.dataset['slot'] = name;
    host.append(slot);
    slots[name] = slot;
  }
  const container = document.createElement('div');
  host.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <I18nProvider>
          <MemoryRouter initialEntries={['/s/session-a']}>
            <Routes>
              <Route path="/s/:id" element={<SessionRouteView sessionId="session-a" sessions={[]} onToggleSidebar={() => {}} />} />
            </Routes>
          </MemoryRouter>
        </I18nProvider>
      </QueryClientProvider>,
    );
  });
  const rail = () => host.querySelector('[data-session-rail]') ?? document.body.querySelector('[data-session-rail]');
  const toggle = () => host.querySelector<HTMLButtonElement>('[data-rail-toggle]');
  const rerender = async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <I18nProvider>
            <MemoryRouter initialEntries={['/s/session-a']}>
              <Routes>
                <Route path="/s/:id" element={<SessionRouteView sessionId="session-a" sessions={[]} onToggleSidebar={() => {}} />} />
              </Routes>
            </MemoryRouter>
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
  };
  const unmount = async () => {
    await act(async () => { root.unmount(); });
    host.remove();
    fixture.previewPresentation = { open: false, maximized: false };
    for (const name of Object.keys(slots)) slots[name] = null;
  };
  return { host, rail, toggle, rerender, unmount };
}

it.each(['approval', 'question'] as const)('reports a raw %s request ID to the away deep link', async (kind) => {
  const report = vi.spyOn(away, 'reportAttention').mockImplementation(() => {});
  const view = await mountAt('wide');
  try {
    const raw = `${kind}-42`;
    const originAgentId = 'worker';
    const request = { session_id: 'session-a', created_at: '2026-01-01T00:00:00.000Z' };
    fixture.pending = kind;
    fixture.blocks = [kind === 'question'
      ? { id: `question-${raw}`, kind, originAgentId, request: { ...request, question_id: raw, questions: [] }, outcome: undefined }
      : { id: `approval-${raw}`, kind, originAgentId, request: { ...request, approval_id: raw, tool_call_id: 'call',
        tool_name: 'Read', action: 'Read', tool_input_display: undefined, expires_at: '2026-01-02T00:00:00.000Z' }, resolution: undefined }];
    await act(async () => { fixture.notify(); });
    const event = report.mock.calls.flatMap(([events]) => events).find((item) => item.kind === kind)!;
    expect(away.notificationRoute({ type: 'single', event })).toBe(`/s/session-a/agent/worker?interaction=${raw}`);
  } finally {
    fixture.pending = 'none';
    fixture.blocks = [];
    report.mockRestore();
    await view.unmount();
  }
});

async function mountTitleWithoutRail() {
  const onEditingChange = vi.fn();
  const onRename = vi.fn(async () => {});
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <I18nProvider>
        <SessionTitle
          title="Release prep"
          cwd="C:/fixture/workshop"
          editing={false}
          onEditingChange={onEditingChange}
          onRename={onRename}
        />
      </I18nProvider>,
    );
  });
  return {
    host,
    unmount: async () => {
      await act(async () => { root.unmount(); });
      host.remove();
    },
  };
}

describe('message-view controls and the persona menu', () => {
  // Two independent questions, tested apart: the reply mode decides whether the
  // message view exists at all, and the binding decides whether the conversation
  // has a persona's surfaces to offer. The old single `isBotSession` answered
  // both with "is this a Bot", which gave an ordinary persona session a message
  // view it never asked for.
  const sessions = [
    { label: 'ordinary reply', delivery: 'reply', agent_config: {}, metadata: {}, message: false, persona: false, bound: false },
    { label: 'ordinary message', delivery: 'message', agent_config: {}, metadata: {}, message: true, persona: false, bound: false },
    { label: 'invalid Bot metadata', delivery: 'reply', agent_config: {}, metadata: { bot_persona_id: 123 }, message: false, persona: false, bound: false },
    { label: 'persona in reply mode', delivery: 'reply', agent_config: { persona: { id: 'example-bot', name: 'Example Bot' } }, metadata: {}, message: false, persona: true, bound: true },
    { label: 'message-delivering Bot home', delivery: 'message', agent_config: {}, metadata: { bot_persona_id: 'example-bot' }, message: true, persona: true, bound: false },
  ] as const;

  describe.each(['narrow', 'wide'] as const)('%s header', (width) => {
    it.each(sessions)('follows the reply mode and the persona binding: $label', async (session) => {
      fixture.session = {
        id: 'session-a', title: 'Example session', workspace_id: 'ws_a',
        agent_config: session.agent_config, metadata: session.metadata, delivery: session.delivery,
      } as Session;
      writeTimelineView('session-a', 'process');
      const view = await mountAt(width);
      try {
        expect(view.host.querySelector('[data-timeline-view-switch]') !== null).toBe(session.message);
        expect(view.host.querySelector('[data-session-persona-identity]') !== null).toBe(session.bound);
        await act(async () => { view.host.querySelector<HTMLButtonElement>('[data-session-actions] > button')!.click(); });
        const menu =
          document.body.querySelector<HTMLElement>('[data-session-actions-sheet]') ??
          document.body.querySelector<HTMLElement>('[data-session-actions-menu]') ??
          view.host;
        expect(menu.querySelectorAll('[data-timeline-view-menu]').length).toBe(session.message && width === 'narrow' ? 2 : 0);
        // The menu carries the reply-mode rows for either reason: a persona's
        // session, or a session whose delivery is the message mode itself.
        expect(menu.querySelectorAll('[data-delivery-option]').length).toBe(session.persona || session.message ? 2 : 0);
        // Three persona pages plus this conversation's binding-settings drawer.
        expect([...menu.querySelectorAll('[data-persona-menu]')].map((entry) => entry.getAttribute('data-persona-menu'))).toEqual(session.persona ? [
          'persona.menu.conversations', 'persona.menu.settings', 'persona.menu.memory', 'persona.menu.binding',
        ] : []);
        expect(menu.querySelector('[data-bot-settings-open]')).toBeNull();
        expect(menu.querySelector('[data-session-rename]')).not.toBeNull();
        expect(menu.querySelector('[data-side-question]')).not.toBeNull();

        const shortcut = new KeyboardEvent('keydown', { key: '.', code: 'Period', ctrlKey: true, shiftKey: true, cancelable: true });
        await act(async () => { window.dispatchEvent(shortcut); });
        expect(shortcut.defaultPrevented).toBe(session.message);
        expect(readTimelineView('session-a', fixture.session)).toBe(session.message ? 'message' : 'process');
      } finally {
        await view.unmount();
        fixture.session = undefined;
      }
    });
  });
});

describe('right rail responsive layout', () => {
  it('does not place historical prompt pagination in an empty composer queue', async () => {
    fixture.partialPrompts = true;
    fixture.seat = undefined;
    const view = await mountAt('wide');
    try {
      const provider = (fixture.seat as import('./ConversationShell').ConversationSeat | undefined)?.composer as { props: { children: { props: { header?: unknown } } } };
      expect(provider).toBeDefined();
      expect(provider.props.children.props.header).toBeUndefined();
    } finally {
      await view.unmount();
      fixture.partialPrompts = false;
      fixture.seat = undefined;
    }
  });

  it('keeps the rail closed by default below lg while exposing the direct header Inspector sheet toggle', async () => {
    const view = await mountAt('narrow');
    try {
      expect(view.rail()).toBeNull();
      expect(view.host.querySelector('.app-overlay-backdrop')).toBeNull();
      expect(view.toggle()).not.toBeNull();
      expect(view.toggle()?.getAttribute('aria-expanded')).toBe('false');

      await act(async () => { view.toggle()!.click(); });
      expect(view.rail()).not.toBeNull();
      expect(view.toggle()?.getAttribute('aria-expanded')).toBe('true');
      expect(localStorage.getItem('kiki.layout')).toBeNull();

      await act(async () => { view.toggle()!.click(); });
      expect(view.rail()).toBeNull();
      expect(view.toggle()?.getAttribute('aria-expanded')).toBe('false');
    } finally {
      await view.unmount();
    }
  });

  it('renders the rail inline on wide screens and follows railOpenByDefault', async () => {
    const openByDefault = await mountAt('wide', true);
    try {
      expect(openByDefault.rail()).not.toBeNull();
      expect(openByDefault.toggle()?.getAttribute('aria-expanded')).toBe('true');
    } finally {
      await openByDefault.unmount();
    }

    const closedByDefault = await mountAt('wide', false);
    try {
      expect(closedByDefault.rail()).toBeNull();
      expect(closedByDefault.toggle()?.getAttribute('aria-expanded')).toBe('false');
    } finally {
      await closedByDefault.unmount();
    }
  });

  it('preserves the wide-screen preference across wide → narrow → wide', async () => {
    const view = await mountAt('wide', true);
    try {
      expect(view.rail()).not.toBeNull();
      await act(async () => { view.toggle()!.click(); });
      expect(view.rail()).toBeNull();
      expect(view.toggle()?.getAttribute('aria-expanded')).toBe('false');

      await resizeTo('narrow');
      expect(view.rail()).toBeNull();
      // Narrow keeps its own closed sheet state without mutating wide layoutPrefs.
      expect(view.toggle()?.getAttribute('aria-expanded')).toBe('false');

      await resizeTo('wide');
      expect(view.rail()).toBeNull();
      expect(view.toggle()?.getAttribute('aria-expanded')).toBe('false');

      await act(async () => { view.toggle()!.click(); });
      expect(view.rail()).not.toBeNull();
      await resizeTo('narrow');
      expect(view.toggle()?.getAttribute('aria-expanded')).toBe('false');
      await resizeTo('wide');
      expect(view.rail()).not.toBeNull();
      expect(view.toggle()?.getAttribute('aria-expanded')).toBe('true');
    } finally {
      await view.unmount();
    }
  });

  it('keeps the conversation mounted in cockpit mode and at narrow widths', async () => {
    localStorage.setItem('kiki.railMode', 'cockpit');
    const view = await mountAt('wide');
    try {
      const transcript = view.host.querySelector('[data-transcript]');
      expect(transcript).not.toBeNull();
      expect(view.rail()).not.toBeNull();
      await resizeTo('narrow');
      expect(view.host.querySelector('[data-transcript]')).toBe(transcript);

      expect(view.rail()).toBeNull();
      await resizeTo('wide');
      expect(view.host.querySelector('[data-transcript]')).toBe(transcript);
      expect(view.rail()).not.toBeNull();
      expect(view.toggle()?.getAttribute('aria-expanded')).toBe('true');
    } finally {
      await view.unmount();
      localStorage.removeItem('kiki.railMode');
    }
  });

  it('does not make the cwd a rail entry when the rail is unavailable', async () => {
    const view = await mountTitleWithoutRail();
    try {
      const cwd = view.host.querySelector('[data-session-cwd]');
      expect(cwd?.tagName).toBe('SPAN');
      await act(async () => { cwd?.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
      expect(view.host.querySelector('[data-session-rail]')).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  it('swaps docked Preview and Inspector inline at 1024–1599px (incl. 1440px) with zero scrim, restores Preview on close, and coexists at >=1600px', async () => {
    togglePreviewPanelCalls = 0;
    fixture.session = { id: 'session-a', title: 'Priority band', workspace_id: 'ws_a', agent_config: {}, metadata: {} } as Session;
    const view = await mountAt('priority', true);
    try {
      // Without an open preview, docked rail stays inline at 1024–1599px.
      expect(view.rail()).not.toBeNull();
      expect(view.toggle()?.getAttribute('aria-expanded')).toBe('true');

      // Opening docked preview at 1024–1599px yields the docked rail without mutating layoutPrefs.
      fixture.previewPresentation = { open: true, maximized: false };
      await view.rerender();
      expect(view.rail()).toBeNull();
      expect(view.toggle()?.getAttribute('aria-expanded')).toBe('false');
      expect(localStorage.getItem('kiki.layout')).toBeNull();

      // Clicking the Inspector toggle collapses Preview and mounts Inspector inline with zero scrim.
      await act(async () => { view.toggle()!.click(); });
      expect(togglePreviewPanelCalls).toBe(1);
      expect(fixture.previewPresentation?.open).toBe(false);
      await view.rerender();
      expect(view.rail()).not.toBeNull();
      expect(view.toggle()?.getAttribute('aria-expanded')).toBe('true');
      expect(slots['rail']?.querySelector('[data-rail-backdrop]')).toBeNull();
      expect(localStorage.getItem('kiki.layout')).toBeNull();

      // Clicking the Inspector toggle again closes Inspector and restores Preview cleanly.
      await act(async () => { view.toggle()!.click(); });
      expect(togglePreviewPanelCalls).toBe(2);
      expect(fixture.previewPresentation?.open).toBe(true);
      await view.rerender();
      expect(view.rail()).toBeNull();
      expect(view.toggle()?.getAttribute('aria-expanded')).toBe('false');

      // Explicit swap to Inspector followed by a new explicit Preview open: Preview wins and clears swap restore.
      await act(async () => { view.toggle()!.click(); });
      expect(togglePreviewPanelCalls).toBe(3);
      await view.rerender();
      expect(view.rail()).not.toBeNull();
      fixture.previewPresentation = { open: true, maximized: false };
      await view.rerender();
      expect(view.rail()).toBeNull();
      expect(localStorage.getItem('kiki.layout')).toBeNull();

      // Widening to >=1600px restores the docked rail inline alongside Preview with zero scrim.
      await resizeTo('wide');
      expect(view.rail()).not.toBeNull();
      expect(slots['rail']?.querySelector('[data-rail-backdrop]')).toBeNull();
      expect(view.toggle()?.getAttribute('aria-expanded')).toBe('true');
    } finally {
      await view.unmount();
      fixture.session = undefined;
    }
  });

  it('keeps accessible attention count on the Inspector toggle while Preview owns the right pane at 1024–1599px without stealing focus', async () => {
    fixture.session = { id: 'session-a', title: 'Attention swap', workspace_id: 'ws_a', agent_config: {}, metadata: {} } as Session;
    const view = await mountAt('priority', true);
    try {
      fixture.previewPresentation = { open: true, maximized: false };
      await view.rerender();
      expect(view.rail()).toBeNull();

      const focusTarget = document.createElement('button');
      document.body.append(focusTarget);
      focusTarget.focus();
      expect(document.activeElement).toBe(focusTarget);

      fixture.blocks = [{
        kind: 'approval',
        id: 'app-1',
        request: {
          approval_id: 'app-1',
          session_id: 'session-a',
          tool_call_id: 'call-1',
          tool_name: 'Bash',
          action: 'Run test',
          tool_input_display: 'pnpm test',
          created_at: '2026-01-01T00:00:00.000Z',
          expires_at: '2026-01-02T00:00:00.000Z',
        },
        resolution: undefined,
      }];
      await act(async () => { fixture.notify(); });
      await view.rerender();

      expect(view.rail()).toBeNull();
      expect(document.activeElement).toBe(focusTarget);
      const toggle = view.toggle()!;
      expect(toggle.dataset['railHint']).toBe('needs-you');
      expect(toggle.querySelector('[data-rail-toggle-badge]')?.textContent).toBe('1');
      expect(toggle.getAttribute('aria-label')).toContain('1');
      focusTarget.remove();
    } finally {
      fixture.blocks = [];
      await view.unmount();
      fixture.session = undefined;
    }
  });

  it('yields docked rail when preview maximizes at >=1600px, resets transient overlay across regimes, and restores docked rail on unmaximize', async () => {
    fixture.session = { id: 'session-a', title: 'Maximized choreography', workspace_id: 'ws_a', agent_config: {}, metadata: {} } as Session;
    const view = await mountAt('wide', true);
    try {
      expect(view.rail()).not.toBeNull();

      // Maximizing preview yields docked rail automatically; zero floating rail left behind.
      fixture.previewPresentation = { open: true, maximized: true };
      await view.rerender();
      expect(view.rail()).toBeNull();
      expect(localStorage.getItem('kiki.layout')).toBeNull();

      // Summoning overlay while maximized opens rail + scrim, and Escape dismisses it without mutating layoutPrefs.
      await act(async () => { view.toggle()!.click(); });
      expect(view.rail()).not.toBeNull();
      expect(slots['rail']?.querySelector('[data-rail-backdrop]')).not.toBeNull();

      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
      });
      expect(view.rail()).toBeNull();
      expect(localStorage.getItem('kiki.layout')).toBeNull();

      // Summon again, then unmaximize preview: transient overlay clears and docked rail returns inline (no scrim).
      await act(async () => { view.toggle()!.click(); });
      expect(slots['rail']?.querySelector('[data-rail-backdrop]')).not.toBeNull();
      fixture.previewPresentation = { open: true, maximized: false };
      await view.rerender();
      expect(view.rail()).not.toBeNull();
      expect(slots['rail']?.querySelector('[data-rail-backdrop]')).toBeNull();
      expect(localStorage.getItem('kiki.layout')).toBeNull();
    } finally {
      await view.unmount();
      fixture.session = undefined;
    }
  });
});

it.each([
  new Error('Media preview exceeds its byte budget'),
  new ApiError({ code: 413, msg: 'Payload too large', data: null }),
  new ApiError({ code: -3, msg: 'preview_budget_exceeded', data: null }),
])('retains the original image when an edit preview is too large: %s', async (error) => {
  fixture.readMediaPreview.mockRejectedValue(error);
  const mounted = await mountAt('wide');
  try {
    expect(fixture.loadEditAttachments).toBeDefined();
    const attachments = await fixture.loadEditAttachments!({
      kind: 'user', id: 'user-large', text: 'image', createdAt: '2026-01-01T00:00:00.000Z',
      media: [{ kind: 'image', fileId: 'large-image', name: 'large.png', mime: 'image/png' }],
    }, new AbortController().signal);
    expect(attachments).toEqual([{
      kind: 'retained', name: 'large.png',
      content: { type: 'image', name: 'large.png', source: { kind: 'session_media', file_id: 'large-image' } },
    }]);
    expect(fixture.readMediaPreview).toHaveBeenCalledWith('session-a', 'large-image', expect.anything());
  } finally {
    await mounted.unmount();
    fixture.readMediaPreview.mockReset();
  }
});
