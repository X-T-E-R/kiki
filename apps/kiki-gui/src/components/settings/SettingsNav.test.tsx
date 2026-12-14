// @vitest-environment jsdom

/**
 * Grouped settings navigation (redesign batch 1): visual group headers,
 * breadcrumb search hits, and the unknown-section notice with search guidance.
 */

import { act } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '../../i18n';
import { SettingsNav } from './SettingsNav';
import { UnknownSettingsSection } from './UnknownSection';

const containers: HTMLDivElement[] = [];
const roots: Root[] = [];
const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT: boolean;
};

beforeAll(() => {
  vi.stubGlobal('navigator', { language: 'en-US' });
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  for (const root of roots.splice(0)) root.unmount();
  for (const container of containers.splice(0)) container.remove();
});

afterAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = false;
  vi.unstubAllGlobals();
});

async function render(node: React.ReactNode, queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.append(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      // The navigation reads the installed-plugin cache to name what can be
      // opened. A harness with no server gives it an empty cache rather than a
      // missing provider, which is the state it renders in before a connection.
      <QueryClientProvider client={queryClient}>
        <I18nProvider>{node}</I18nProvider>
      </QueryClientProvider>,
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return container;
}

async function typeInto(input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function click(element: Element): Promise<void> {
  await act(async () => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

const noop = () => {};

describe('SettingsNav grouped tree', () => {
  it('ignores stored prototype mode, renders no picker, keeps the 8 groups, and uses real names for renamed leaves', async () => {
    localStorage.setItem('kiki.settingsIaPrototype', 'objects');
    try {
      const container = await render(
        <SettingsNav active="connection" searchFocusToken={null} onNavigate={noop} onSearchHit={noop} />,
      );
      // No experimental picker rendered
      expect(container.querySelector('[data-settings-ia-picker]')).toBeNull();

      // Groups stay the 8 purpose groups
      const groups = [...container.querySelectorAll('[data-settings-nav-group]')];
      expect(groups.map((group) => group.getAttribute('data-settings-nav-group')))
        .toEqual(['device', 'subscriptions', 'models-agents', 'sessions-work', 'capabilities', 'rules', 'connection', 'advanced']);

      // Assert leaf labels for subscriptions, devices, connection, connection-services, extensions, browser-control, and developer
      const leafText = (id: string) => container.querySelector(`[data-settings-nav-leaf="${id}"]`)?.textContent?.trim();
      expect(leafText('subscriptions')).toBe('Subscriptions');
      expect(leafText('devices')).toBe('My devices');
      expect(leafText('spaces')).toBe('Spaces');
      expect(leafText('connection-services')).toBe('Access');
      expect(leafText('connection')).toBe('This device’s connection');
      expect(leafText('ssh')).toBe('SSH hosts');
      expect(leafText('extensions')).toBe('Extensions & tools');
      expect(leafText('browser-control')).toBe('Browser & computer');
      expect(leafText('developer')).toBe('Developer & labs');
    } finally {
      localStorage.removeItem('kiki.settingsIaPrototype');
    }
  });

  it('draws one continuous list of intent groups, every leaf reachable', async () => {
    const container = await render(
      <SettingsNav active="ai" searchFocusToken={null} onNavigate={noop} onSearchHit={noop} />,
    );
    // No scope blocks above the groups; subtle top hairline dividers separate groups after the first.
    expect(container.querySelector('[data-settings-nav-storage]')).toBeNull();
    const tree = container.querySelector('[data-settings-nav-tree]')!;
    expect([...tree.children].every((child) => child.hasAttribute('data-settings-nav-group'))).toBe(true);
    expect(tree.children[0]?.className).toContain('first:border-t-0');
    expect(tree.children[1]?.className).toContain('border-t');
    expect(tree.children[0]?.querySelector('p')?.className).toContain('font-bold');
    expect(container.querySelector('[data-settings-nav-leaf="ai"]')?.className).toContain('bg-ink/[0.06]');
    expect(container.textContent).not.toMatch(/All sessions|127\.0\.0\.1/);
    const groups = [...container.querySelectorAll('[data-settings-nav-group]')];
    expect(groups.map((group) => group.getAttribute('data-settings-nav-group')))
      .toEqual(['device', 'subscriptions', 'models-agents', 'sessions-work', 'capabilities', 'rules', 'connection', 'advanced']);
    expect(groups.map((group) => group.querySelector('p')?.textContent))
      .toEqual(['App', 'Setup & Subscriptions', 'Models & agents', 'Sessions & work', 'Capabilities', 'Permissions & security', 'Spaces & devices', 'Advanced']);
    for (const group of groups) expect(group.querySelector(':scope > button')).toBeNull();
    const leaves = (index: number) => [...groups[index]!.querySelectorAll('[data-settings-nav-leaf]')].map((leaf) => leaf.getAttribute('data-settings-nav-leaf'));
    expect(leaves(0)).toEqual(['general', 'appearance', 'shortcuts', 'notifications']);
    expect(leaves(1)).toEqual(['subscriptions']);
    expect(leaves(2)).toEqual(['ai', 'agents']);
    expect(leaves(3)).toEqual(['sessions', 'workspaces', 'memory']);
    // Hooks are automation: they sit with the agent's capabilities, not rules.
    expect(leaves(4)).toEqual(['extensions', 'search', 'browser-control', 'hooks']);
    expect(leaves(5)).toEqual(['permissions']);
    // Devices, spaces and external services sit with the ways of reaching a server;
    // workspaces with the sessions that run in them.
    expect(leaves(6)).toEqual(['devices', 'spaces', 'connection-services', 'connection', 'ssh']);
    expect(leaves(7)).toEqual(['about', 'developer']);
  });

  it('highlights only the active leaf and navigates on click', async () => {
    const visited: string[] = [];
    const container = await render(
      <SettingsNav active="extensions" searchFocusToken={null} onNavigate={(id) => { visited.push(id); }} onSearchHit={noop} />,
    );
    const active = [...container.querySelectorAll('[aria-current="page"]')];
    expect(active.map((button) => button.textContent)).toEqual(['Extensions & tools']);
    // Selection is the shared row rule (a paper sheet + inset mark from
    // .row-interactive[aria-current]), not an accent fill.
    expect(active[0]!.classList.contains('row-interactive')).toBe(true);
    expect(container.querySelector('nav')!.innerHTML).not.toContain('accent');
    const models = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Models')!;
    await click(models);
    expect(visited).toEqual(['ai']);
  });

  it('shows group › section › card breadcrumbs in search hits', async () => {
    const container = await render(
      <SettingsNav active="general" searchFocusToken={null} onNavigate={noop} onSearchHit={noop} />,
    );
    const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    await typeInto(input, 'appearance');
    const hits = [...container.querySelectorAll('[role="option"]')];
    expect(hits.length).toBeGreaterThan(0);
    // The group › section separator is the drawn chevron, not a typed glyph.
    expect(hits[0]!.textContent).toBe('Theme & colorAppAppearance');
    expect(hits[0]!.querySelector('[data-icon="chevron"]')).not.toBeNull();
  });

  it('finds cards by legacy synonym and reports the hit', async () => {
    const hits: string[] = [];
    const container = await render(
      <SettingsNav active="general" searchFocusToken={null} onNavigate={noop} onSearchHit={(entry) => { hits.push(entry.cardId); }} />,
    );
    const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    await typeInto(input, '供应商');
    const option = [...container.querySelectorAll('[role="option"]')]
      .find((element) => element.textContent!.endsWith('Models'))!;
    await click(option);
    expect(hits.length).toBe(1);
  });

  it('lands legacy connection & remote search queries on their canonical Spaces & devices pages', async () => {
    const container = await render(
      <SettingsNav active="general" searchFocusToken={null} onNavigate={noop} onSearchHit={noop} />,
    );
    const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    const expectSectionFor = async (query: string, expectedSections: readonly string[]) => {
      const matched: string[] = [];
      const local = await render(
        <SettingsNav active="general" searchFocusToken={null} onNavigate={noop} onSearchHit={(entry) => { matched.push(entry.section); }} />,
      );
      const search = local.querySelector<HTMLInputElement>('input[type="search"]')!;
      await typeInto(search, query);
      const options = [...local.querySelectorAll('[role="option"]')];
      expect(options.length, query).toBeGreaterThan(0);
      for (const opt of options) await click(opt);
      expect(matched.some((sec) => expectedSections.includes(sec)), `${query} -> ${matched.join(',')}`).toBe(true);
    };
    expect(input).not.toBeNull();
    await expectSectionFor('外部接入', ['connection-services']);
    await expectSectionFor('Access from elsewhere', ['connection-services']);
    await expectSectionFor('其他 Kiki', ['spaces', 'connection-services']);
    await expectSectionFor('Other Kiki', ['spaces', 'connection-services']);
    await expectSectionFor('Connection & remote', ['connection']);
  });

  it('keeps the tree at two levels: a page\'s tabs and an open plugin never become nav children', async () => {
    const container = await render(
      <SettingsNav active="search" searchFocusToken={null} onNavigate={noop} onSearchHit={noop} />,
    );
    expect(container.querySelector('[data-settings-nav-subtabs]')).toBeNull();
    expect(container.querySelector('[data-settings-nav-plugin]')).toBeNull();
    // The leaf itself stays the one clickable row and still highlights.
    expect(container.querySelector('[data-settings-nav-leaf="search"]')?.getAttribute('aria-current')).toBe('page');
  });

  it('says what needs attention in words: a word on the leaf, and on the phone index one row per problem that opens it', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(['providers'], { items: [
      { id: 'alt', type: 'openai', base_url: 'https://api.example.test/v1', has_api_key: false, status: 'unconfigured' },
      { id: 'fixture', type: 'openai', base_url: 'https://api.example.test/v1', has_api_key: true, status: 'connected' },
      // A decision service without a key is not something a conversation runs into.
      { id: 'judge', type: 'system_one', service: 'decision', has_api_key: false, status: 'unconfigured' },
    ] });
    queryClient.setQueryData(['plugins'], {
      plugins: [
        { id: 'broken-plugin', displayName: 'Broken', state: 'error', hasErrors: true, enabled: true },
        { id: 'fine-plugin', displayName: 'Fine', state: 'ok', hasErrors: false, enabled: true },
      ],
    });
    const visited: string[] = [];
    const index = await render(
      <SettingsNav active={null} searchFocusToken={null} onNavigate={(target) => { visited.push(target); }} onSearchHit={noop} showAttention />,
      queryClient,
    );
    expect(index.querySelector('[data-settings-nav-attention="ai"]')?.textContent).toBe('Needs attention');
    expect(index.querySelector('[data-settings-nav-attention="extensions"]')).not.toBeNull();
    expect(index.querySelector('[data-settings-nav-attention="general"]')).toBeNull();
    const rows = [...index.querySelectorAll('[data-settings-attention-row]')];
    expect(rows.map((row) => row.textContent)).toEqual(['Models · alt: Needs a key', 'Extensions & tools · Broken: Error']);
    await click(rows[0]!);
    await click(rows[1]!);
    expect(visited).toEqual(['ai?tab=providers#st-card-providers', 'plugins?plugin=broken-plugin']);

    // The desktop rail marks the leaves only.
    const rail = await render(<SettingsNav active="general" searchFocusToken={null} onNavigate={noop} onSearchHit={noop} />, queryClient);
    expect(rail.querySelector('[data-settings-nav-attention="ai"]')).not.toBeNull();
    expect(rail.querySelector('[data-settings-attention]')).toBeNull();
  });

  it('shows nothing about attention while the reads are unknown or failed', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = await render(
      <SettingsNav active={null} searchFocusToken={null} onNavigate={noop} onSearchHit={noop} showAttention />,
      queryClient,
    );
    expect(container.querySelector('[data-settings-attention]')).toBeNull();
    const fail = (queryKey: readonly unknown[]) => queryClient.fetchQuery({ queryKey, queryFn: async () => { throw new Error('connection unavailable'); } }).catch(() => undefined);
    await act(async () => { await Promise.all([fail(['providers']), fail(['plugins']), fail(['config'])]); });
    // A failed read is not a problem with any object: no group, no leaf word, no dot.
    expect(container.querySelector('[data-settings-attention]')).toBeNull();
    expect(container.querySelector('[data-settings-nav-attention]')).toBeNull();
    expect(container.querySelector('[data-settings-nav-error]')).toBeNull();
    expect(container.querySelectorAll('[data-settings-nav-leaf]').length).toBeGreaterThan(10);
  });

  it('shows the bottom scroll hint only when scrollable with more items below, and hides it at scroll end', async () => {
    const container = await render(
      <SettingsNav active="general" searchFocusToken={null} onNavigate={noop} onSearchHit={noop} />,
    );
    const scroller = container.querySelector<HTMLDivElement>('[data-settings-nav-scroll]')!;
    expect(container.querySelector('[data-settings-nav-more-below]')).toBeNull();

    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 420 });
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 820 });
    Object.defineProperty(scroller, 'scrollTop', { configurable: true, writable: true, value: 0 });
    await act(async () => { window.dispatchEvent(new Event('resize')); });
    expect(container.querySelector('[data-settings-nav-more-below]')).not.toBeNull();

    scroller.scrollTop = 400;
    await act(async () => { scroller.dispatchEvent(new Event('scroll')); });
    expect(container.querySelector('[data-settings-nav-more-below]')).toBeNull();
  });
});

describe('UnknownSettingsSection', () => {
  it('names the missing section and offers search instead of a silent fallback', async () => {
    const hits: string[] = [];
    const container = await render(
      <UnknownSettingsSection section="retired-page" onSearchHit={(entry) => { hits.push(entry.section); }} />,
    );
    expect(container.textContent).toContain('This setting does not exist');
    expect(container.textContent).toContain('retired-page');
    const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    await typeInto(input, 'mcp server');
    const option = container.querySelector('[role="option"]')!;
    await click(option);
    expect(hits).toEqual(['extensions']);
  });
});
