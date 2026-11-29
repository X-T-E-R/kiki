// @vitest-environment jsdom

/**
 * Ctrl+K content search: an index the server cannot serve, or a read that
 * failed, is not "no sessions match" — the switcher says which and offers the
 * same retry the sidebar has, while the local title matches and the typed
 * query stay put.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { Session } from '@kiki/protocol';

import { I18nProvider } from '../i18n';
import { QuickSwitcher } from './QuickSwitcher';

const { client } = vi.hoisted(() => ({
  client: { searchMessages: vi.fn(), retrySearchIndexer: vi.fn(), getMemoryAdvisorSettings: vi.fn(), patchMemoryAdvisorSettings: vi.fn() },
}));
vi.mock('../state/connection', () => ({ useConnection: () => ({ client }), useOptionalConnection: () => ({ client }) }));

const actEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean };

beforeAll(() => {
  localStorage.setItem('kiki.locale', 'en');
  actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  // jsdom has no layout: the switcher scrolls the active row into view.
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: () => {} });
});

const roots: Root[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => { root.unmount(); });
  }
  document.body.innerHTML = '';
  client.searchMessages.mockReset();
  client.retrySearchIndexer.mockReset();
  client.getMemoryAdvisorSettings.mockReset();
  client.patchMemoryAdvisorSettings.mockReset();
});

function session(id: string, title: string): Session {
  return {
    id,
    workspace_id: 'wd_fixture_000000000000',
    title,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    busy: false,
    metadata: { cwd: 'C:/fixture/workshop' },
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
    message_count: 2,
    last_seq: 10,
  } as Session;
}

const sessions = [session('session_alpha', 'Alpha cache notes'), session('session_beta', 'Beta roadmap')];

function searchPage(indexState: Record<string, unknown>, items: readonly unknown[] = []): never {
  return { items, has_more: false, source: 'index', index_state: indexState } as never;
}

const readyPage = () => searchPage({ state: 'ready', indexed_sessions: 2, total_sessions: 2, documents: 4 });
const hit = {
  session_id: 'session_beta',
  workspace_id: 'wd_fixture_000000000000',
  session_title: 'Beta roadmap',
  agent_id: 'main',
  role: 'assistant' as const,
  snippet: 'the cache lives here',
  time: Date.parse('2026-01-01T00:00:00.000Z'),
  turn: 3,
  score: 1,
};

function LocationProbe() {
  const location = useLocation();
  return <span data-test-location>{`${location.pathname}${location.search}${location.hash}`}</span>;
}

async function mount(): Promise<void> {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <I18nProvider>
            <LocationProbe />
            <QuickSwitcher sessions={sessions} onClose={() => {}} />
          </I18nProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
}

async function settle(ms = 25): Promise<void> {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
}

/** Poll until the predicate holds (the content layer settles after a debounce). */
async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (predicate()) return;
    await settle();
  }
  throw new Error(`${label} never rendered; the switcher showed: ${document.body.textContent ?? ''}`);
}

/** Type into the switcher's own field (the dialog is portaled into body). */
async function typeQuery(value: string): Promise<HTMLInputElement> {
  const input = document.querySelector<HTMLInputElement>('input[role="combobox"]')!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await settle(400);
  return input;
}

const has = (selector: string) => () => document.querySelector(selector) !== null;
const hasText = (text: string) => () => document.body.textContent?.includes(text) === true;
const gone = (selector: string) => () => document.querySelector(selector) === null;
const rows = () => document.querySelectorAll('#quick-switcher-list [role="option"]').length;

describe('quick switcher keyboard', () => {
  it('leaves the Enter that commits an IME candidate to the IME', async () => {
    client.searchMessages.mockResolvedValue(readyPage());
    await mount();
    const input = await typeQuery('cache');
    await waitFor(hasText('Alpha cache notes'), 'the local title match');
    const location = () => document.querySelector('[data-test-location]')?.textContent;
    // Chromium flags a composing Enter; Safari/WKWebView delivers the
    // committing Enter after compositionend with only keyCode 229.
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, keyCode: 229 }));
    });
    expect(location()).toBe('/');
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(location()).toBe('/s/session_alpha');
  });
});

describe('quick switcher content search', () => {
  // 'cache' keeps a local title match beside the failure; 'distant' matches
  // nothing local, which is the state the old switcher answered with "no
  // sessions match" although the content search had only failed — that second
  // case is what the fix has to be judged on.
  it.each(['cache', 'distant'])('states a failed read instead of "no sessions match" (%s) and retries without losing the query', async (query) => {
    client.searchMessages
      .mockRejectedValueOnce(new Error('network is unreachable'))
      .mockResolvedValue(searchPage({ state: 'ready', indexed_sessions: 2, total_sessions: 2, documents: 4 }, [hit]));
    await mount();
    const input = await typeQuery(query);
    expect(client.searchMessages).toHaveBeenCalledTimes(1);
    if (query === 'cache') await waitFor(hasText('Alpha cache notes'), 'the local title match');
    else expect(rows()).toBe(0);
    await waitFor(has('[data-search-error]'), 'the failed-read state');
    expect(document.querySelector('[data-switcher-search-status]')).not.toBeNull();
    expect(document.body.textContent).toContain('network is unreachable');
    expect(document.body.textContent).not.toContain('No sessions match');
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-search-initial-retry]')!.click(); });
    await waitFor(hasText('the cache lives here'), 'the hit the retry read');
    await waitFor(gone('[data-search-error]'), 'the failed-read state to clear');
    expect(client.searchMessages).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).not.toContain('No sessions match');
    expect(input.value).toBe(query);
  });

  it('states an unavailable index, keeps the local matches, and retries the indexer', async () => {
    client.retrySearchIndexer.mockResolvedValue({} as never);
    client.searchMessages
      .mockResolvedValueOnce(searchPage({ state: 'unavailable', reason: 'indexer_backoff' }))
      .mockResolvedValue(searchPage({ state: 'ready', indexed_sessions: 2, total_sessions: 2, documents: 4 }, [hit]));
    await mount();
    const input = await typeQuery('cache');
    await waitFor(hasText('Alpha cache notes'), 'the local title match');
    await waitFor(has('[data-search-unavailable]'), 'the unavailable-index state');
    expect(document.querySelector('[data-search-unavailable]')?.textContent).toContain('indexer is backing off');
    expect(document.body.textContent).not.toContain('No sessions match');
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-search-unavailable-retry]')!.click(); });
    await waitFor(hasText('the cache lives here'), 'the hit the retried index returned');
    expect(client.retrySearchIndexer).toHaveBeenCalledTimes(1);
    await waitFor(gone('[data-search-unavailable]'), 'the unavailable-index state to clear');
    expect(input.value).toBe('cache');
  });

  it('still claims an empty result when the search really answered with none', async () => {
    client.searchMessages.mockResolvedValue(readyPage());
    await mount();
    await typeQuery('persimmon');
    await waitFor(hasText('No sessions match'), 'the empty results message');
    expect(document.querySelector('[data-search-error]')).toBeNull();
    expect(document.querySelector('[data-search-unavailable]')).toBeNull();
    expect(document.querySelector('[data-switcher-search-status]')).toBeNull();
    expect(document.body.textContent).toContain('No sessions match');
  });

  it('highlights hit snippets, shows turn and subagent badges, and carries encoded step and query params on open', async () => {
    client.searchMessages.mockResolvedValue(
      searchPage({ state: 'ready', indexed_sessions: 2, total_sessions: 2, documents: 4 }, [{
        ...hit,
        session_id: 'session/beta',
        agent_id: 'sub/worker',
        turn: 7,
        step_id: 't7.3',
        snippet: 'the cache lives here',
      }]),
    );
    await mount();
    await typeQuery('cache');
    await waitFor(has('[data-switcher-hit-turn]'), 'the hit row with turn badge');

    const hitRow = [...document.querySelectorAll<HTMLButtonElement>('#quick-switcher-list [role="option"]')]
      .find((node) => node.textContent?.includes('the cache lives here'))!;
    expect(hitRow.querySelector('mark')?.textContent?.toLowerCase()).toBe('cache');
    expect(hitRow.querySelector('[data-switcher-hit-turn]')?.textContent).toBe('#7');
    expect(hitRow.querySelector('[data-switcher-hit-agent]')?.textContent).toBe('sub/worker');

    await act(async () => { hitRow.click(); });
    expect(document.querySelector('[data-test-location]')?.textContent).toBe(
      '/s/session%2Fbeta/agent/sub%2Fworker?turn=7&step=t7.3&q=cache',
    );
  });
});

describe('quick switcher memory advisor command', () => {
  const settings = (mode: 'off' | 'rank', selector?: { protocol: 'chat_json'; model: string }) => ({
    enabled: true, approval: 'auto', budget: 2000, workspaces: {}, effective_enabled: true,
    advisor: { mode, selector, egress_ack: [] },
    advisor_status: { state: mode === 'off' ? 'off' : selector === undefined ? 'unconfigured' : 'ready', consent_required: false, logical_calls: 0, requests: 0, retries: 0, displaced_ids: [], unjudged_count: 0 },
  });
  const row = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find((node) => node.textContent?.includes(label));

  it('switches the advisor in place with the mode alone and keeps the chosen model', async () => {
    client.getMemoryAdvisorSettings.mockResolvedValue(settings('rank', { protocol: 'chat_json', model: 'cheap-judge' }));
    client.patchMemoryAdvisorSettings.mockImplementation(async (patch: { advisor: { mode: 'off' | 'rank' } }) => settings(patch.advisor.mode, { protocol: 'chat_json', model: 'cheap-judge' }));
    await mount();
    await waitFor(() => row('Turn off Memory Advisor') !== undefined, 'advisor command');
    await act(async () => { row('Turn off Memory Advisor')!.click(); });
    await settle();
    expect(client.patchMemoryAdvisorSettings).toHaveBeenCalledWith({ advisor: { mode: 'off' } }, undefined);
  });

  it('opens Decision models instead of switching when no source is chosen', async () => {
    client.getMemoryAdvisorSettings.mockResolvedValue(settings('rank'));
    await mount();
    await waitFor(() => row('Set up Memory Advisor') !== undefined, 'advisor setup command');
    await act(async () => { row('Set up Memory Advisor')!.click(); });
    await settle();
    expect(client.patchMemoryAdvisorSettings).not.toHaveBeenCalled();
    expect(document.querySelector('[data-test-location]')?.textContent).toBe('/settings/ai?tab=defaults#st-card-decision-judges');
  });

  it('finds the /usage command action by either Activity or Usage in English and 运行 or 用量 in Chinese', async () => {
    client.searchMessages.mockResolvedValue(readyPage());
    for (const term of ['Activity', 'Usage', '运行', '用量']) {
      await mount();
      const input = document.querySelector<HTMLInputElement>('input[role="combobox"]')!;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
        setter.call(input, term);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await settle();
      const match = row('Open activity and usage');
      expect(match).toBeDefined();
      await act(async () => { match!.click(); });
      expect(document.querySelector('[data-test-location]')?.textContent).toBe('/usage');
      for (const root of roots.splice(0)) {
        await act(async () => { root.unmount(); });
      }
      document.body.innerHTML = '';
    }
  });
});

describe('quick switcher 10,000-session scale', () => {
  it('opens and filters 10,000 sessions with bounded DOM rows and instant top-K matching', async () => {
    client.searchMessages.mockResolvedValue(readyPage());
    const tenKSessions: Session[] = Array.from({ length: 10_000 }, (_, index) => ({
      ...session(`session-${index}`, `Workspace thread ${index}`),
      updated_at: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    }));

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const openStart = performance.now();
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <I18nProvider>
              <LocationProbe />
              <QuickSwitcher sessions={tenKSessions} onClose={() => {}} />
            </I18nProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    const openMs = performance.now() - openStart;
    expect(rows()).toBeGreaterThan(0);
    expect(rows()).toBeLessThanOrEqual(40);
    expect(document.body.textContent).toContain('Workspace thread 9999');
    expect(openMs).toBeLessThan(1500);

    const input = document.querySelector<HTMLInputElement>('input[role="combobox"]')!;
    const filterStart = performance.now();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, 'thread 4242');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const filterMs = performance.now() - filterStart;
    expect(rows()).toBeGreaterThan(0);
    expect(rows()).toBeLessThanOrEqual(40);
    expect(document.body.textContent).toContain('Workspace thread 4242');
    expect(filterMs).toBeLessThan(500);

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(document.querySelector('[data-test-location]')?.textContent).toBe('/s/session-4242');
  });
});

describe('quick switcher memory route scoping across places', () => {
  it('never leaks main workspace ID into /h/:id/memory or /p/:id/memory when activeWorkspaceId is absent, and preserves explicit place workspaceId', async () => {
    client.searchMessages.mockResolvedValue(readyPage());
    const rootSessions = [{ ...session('s-main', 'Main session'), workspace_id: 'ws-main' }];
    const renderAt = async (initialEntry: string, activeWorkspaceId?: string) => {
      const container = document.createElement('div');
      document.body.append(container);
      const root = createRoot(container);
      roots.push(root);
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <MemoryRouter initialEntries={[initialEntry]}>
              <I18nProvider>
                <LocationProbe />
                <QuickSwitcher
                  sessions={rootSessions}
                  activeWorkspaceId={activeWorkspaceId}
                  initialQuery="Memory"
                  onClose={() => {}}
                />
              </I18nProvider>
            </MemoryRouter>
          </QueryClientProvider>,
        );
      });
      const match = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
        (el.textContent ?? '').includes('Memory'),
      );
      expect(match).toBeDefined();
      await act(async () => { match!.click(); });
      const loc = document.querySelector('[data-test-location]')?.textContent;
      for (const r of roots.splice(0)) {
        await act(async () => { r.unmount(); });
      }
      document.body.innerHTML = '';
      return loc;
    };

    expect(await renderAt('/h/h-niatavern01/new', undefined)).toBe('/h/h-niatavern01/memory');
    expect(await renderAt('/h/h-niatavern01/s/sess-siyu', 'ws-siyu')).toBe('/h/h-niatavern01/memory?workspace=ws-siyu');
    expect(await renderAt('/new', undefined)).toBe('/memory?workspace=ws-main');
  });
});
