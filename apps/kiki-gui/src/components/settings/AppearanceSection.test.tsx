// @vitest-environment jsdom

/**
 * Settings → Appearance: every control applies immediately (no draft), the
 * non-token choices land on <html> as data attributes, and "Restore defaults"
 * resets the whole page while keeping an undo.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { translate } from '@kiki/session-core/i18n';
import {
  readLayoutPreferences,
  readSettings,
  resetLayoutPreferencesForTests,
  writeSettings,
} from '@kiki/session-core/settings';

import { I18nProvider } from '../../i18n';
import {
  clearSelectedSkinCache,
  readSkinPrefs,
  resetBackgroundPrefsCache,
  startSkinSync,
  writeBackgroundPrefs,
  writeSkinPrefs,
} from '../../lib/skins';
import { AppearanceSection } from './AppearanceSection';
import { pluginGuiSlotsQueryKey } from '../plugins/PluginComposerSlots';
import { openOptions, openPanel } from './testControls';
import { useUserSkins } from '../../lib/skins/useUserSkins';
import { useAppearancePacks } from '../../lib/skins/useAppearancePacks';

const listSkinsMock = vi.hoisted(() => vi.fn());
const getSkinMock = vi.hoisted(() => vi.fn());

const appearanceConnection = vi.hoisted(() => ({
  url: 'http://127.0.0.1:1',
  token: 'test-token',
  scopeId: 'local',
  spaceKey: 'main',
  wsStatus: 'open' as 'open' | 'connecting' | 'closed',
  meta: null as { server_id: string; current_space_id?: string } | null,
}));

vi.mock('../../state/connection', () => ({
  useConnection: () => ({
    config: { url: appearanceConnection.url, token: appearanceConnection.token },
    scopeId: appearanceConnection.scopeId,
    spaceKey: appearanceConnection.spaceKey,
    wsStatus: appearanceConnection.wsStatus,
    meta: appearanceConnection.meta,
    client: {
      listSkins: listSkinsMock,
      getSkin: getSkinMock,
    },
  }),
}));
vi.mock('../../host', () => ({ useHost: () => ({ kind: 'browser' }) }));

const reactAct = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean };
let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;
let stopSync: () => void;

async function renderAppearance() {
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <I18nProvider><AppearanceSection /></I18nProvider>
      </QueryClientProvider>,
    );
  });
}

beforeAll(() => {
  vi.stubGlobal('navigator', { language: 'en-US' });
  reactAct.IS_REACT_ACT_ENVIRONMENT = true;
});

const PACKS = {
  items: [{ id: 'dusk-harbor', name: 'Dusk Harbor', variants: ['light', 'dark'], hasSkin: true, hasVideo: false, bytes: 2048 }],
  directory: '/home/fixture/.kiki/themes',
  skipped: [],
};
const PACK = {
  kind: 'kiki-appearance-pack',
  version: 1,
  id: 'dusk-harbor',
  name: 'Dusk Harbor',
  variants: {
    light: { colors: { accent: '#9a3f1c' }, background: { media: ['day.webp'], opacity: 0.8, scope: 'main' } },
  },
};

beforeEach(async () => {
  appearanceConnection.url = 'http://127.0.0.1:1';
  appearanceConnection.token = 'test-token';
  appearanceConnection.scopeId = 'local';
  appearanceConnection.spaceKey = 'main';
  appearanceConnection.wsStatus = 'open';
  appearanceConnection.meta = null;
  listSkinsMock.mockReset().mockResolvedValue({ items: [], directory: '/home/fixture/.kiki/themes', skipped: [] });
  getSkinMock.mockReset();
  localStorage.clear();
  resetLayoutPreferencesForTests();
  resetBackgroundPrefsCache();
  writeBackgroundPrefs({ light: null, dark: null, linked: true });
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
    const url = String(input);
    const body = url.endsWith('/appearance/packs') ? PACKS : url.endsWith('/appearance/packs/dusk-harbor') ? { pack: PACK, bytes: 2048 } : null;
    return new Response(JSON.stringify(body === null ? { code: 40409, msg: 'not found', data: null } : { code: 0, msg: 'ok', data: body }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }));
  writeSettings({ theme: 'system', motion: 'system', proseFont: 'sans' });
  writeSkinPrefs({ selection: { source: 'builtin', id: 'paper' }, tweaks: {} });
  stopSync = startSkinSync();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await renderAppearance();
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  stopSync();
});

const button = (selector: string) => container.querySelector<HTMLButtonElement>(selector)!;

/** Open a font role's picker and pick one of its rows. */
async function pickFont(role: string, value: string) {
  await act(async () => { button(`[data-font-role="${role}"] [aria-haspopup="listbox"]`).click(); });
  // The rows live in the panel, which a picker without its own
  // `panelClassName` portals to <body> rather than into the card.
  const row = openOptions().find((option) => option.getAttribute('data-option-value') === value);
  if (row === undefined) throw new Error(`no font row ${value}`);
  await act(async () => { row.click(); });
}

describe('AppearanceSection', () => {
  it('renders every card and no draft bar', () => {
    for (const id of ['st-card-appearance', 'st-card-appearance-layout', 'st-card-appearance-background', 'st-card-appearance-type', 'st-card-skin-files']) {
      expect(container.querySelector(`#${id}`), id).not.toBeNull();
    }
    expect(container.querySelector('[data-settings-draft]')).toBeNull();
    // Nothing to restore at the defaults.
    expect(container.querySelector('[data-appearance-restore]')).toBeNull();
  });

  it('puts the theme and the skin tiles first and keeps shape controls ahead of type', () => {
    const ids = [...container.querySelectorAll('[id^="st-card"]')].map((node) => node.id);
    expect(ids).toEqual(['st-card-appearance', 'st-card-appearance-layout', 'st-card-appearance-background', 'st-card-appearance-type', 'st-card-skin-files']);
  });

  it('marks appearance cards as device-scoped without an identified space', () => {
    for (const id of ['st-card-appearance', 'st-card-appearance-background', 'st-card-appearance-type', 'st-card-appearance-layout', 'st-card-skin-files']) {
      expect(container.querySelector<HTMLElement>(`#${id} [data-settings-panel-scope]`)?.dataset['settingsPanelScope'], id).toBe('app');
    }
    expect(container.querySelector('#st-card-skin-files')?.textContent).not.toContain('connected server');
  });

  it('marks portable appearance cards as space-scoped and keeps device-only controls clear', async () => {
    appearanceConnection.meta = { server_id: 'server-a', current_space_id: 'h-acme' };
    await renderAppearance();

    for (const id of ['st-card-appearance', 'st-card-appearance-background', 'st-card-appearance-type', 'st-card-appearance-layout', 'st-card-skin-files']) {
      expect(container.querySelector<HTMLElement>(`#${id} [data-settings-panel-scope]`)?.dataset['settingsPanelScope'], id).toBe('space');
    }
    const skinFiles = container.querySelector<HTMLElement>('#st-card-skin-files [data-settings-panel-scope]');
    expect(skinFiles?.textContent).toContain(translate('en', 'st.scope.space'));

    const motionField = container.querySelector('[data-motion-choice]')?.closest('[data-settings-field]');
    expect(motionField?.textContent).toContain(translate('en', 'st.scope.device'));
    expect(motionField?.textContent).not.toContain(translate('en', 'st.scope.appliesTo'));

    for (const selector of ['[data-ui-zoom-control]', '[data-prose-size-control]', '[data-code-size-control]', '[data-chat-width-choice]']) {
      const field = container.querySelector(selector)?.closest('[data-settings-field]');
      expect(field?.textContent, selector).toContain(translate('en', 'st.scope.device'));
    }
  });

  it('steps interface scale, offers reset away from 100%, and folds into Restore defaults + Undo', async () => {
    expect(container.querySelector('[data-ui-zoom-value]')?.textContent).toBe('100%');
    expect(container.querySelector('[data-ui-zoom-reset]')).toBeNull();

    await act(async () => { button('[data-ui-zoom-in]').click(); });
    expect(readSettings().uiZoom).toBe(110);
    expect(container.querySelector('[data-ui-zoom-value]')?.textContent).toBe('110%');
    expect(container.querySelector('[data-ui-zoom-reset]')).not.toBeNull();
    expect(container.querySelector('[data-appearance-restore]')).not.toBeNull();

    await act(async () => { button('[data-ui-zoom-in]').click(); });
    expect(readSettings().uiZoom).toBe(125);
    expect(container.querySelector('[data-ui-zoom-value]')?.textContent).toBe('125%');

    await act(async () => { button('[data-appearance-restore]').click(); });
    expect(readSettings().uiZoom).toBe(100);
    expect(container.querySelector('[data-ui-zoom-value]')?.textContent).toBe('100%');
    expect(container.querySelector('[data-ui-zoom-reset]')).toBeNull();

    const undo = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Undo')!;
    await act(async () => { undo.click(); });
    expect(readSettings().uiZoom).toBe(125);
    expect(container.querySelector('[data-ui-zoom-value]')?.textContent).toBe('125%');

    await act(async () => { button('[data-ui-zoom-reset]').click(); });
    expect(readSettings().uiZoom).toBe(100);
  });

  it('steps conversation text size, code size, and reading width, mirrors them onto <html>, and folds into Restore defaults + Undo', async () => {
    expect(container.querySelector('[data-prose-size-value]')?.textContent).toBe('14.5px');
    expect(container.querySelector('[data-code-size-value]')?.textContent).toBe('12.5px');
    expect(document.documentElement.dataset['kikiChatWidth']).toBe('standard');
    expect(document.documentElement.style.getPropertyValue('--kiki-prose-font-size')).toBe('');
    expect(document.documentElement.style.getPropertyValue('--kiki-code-font-size')).toBe('');

    await act(async () => { button('[data-prose-size-in]').click(); });
    await act(async () => { button('[data-prose-size-in]').click(); });
    expect(readSettings().proseFontSize).toBe(15.5);
    expect(container.querySelector('[data-prose-size-value]')?.textContent).toBe('15.5px');
    expect(document.documentElement.style.getPropertyValue('--kiki-prose-font-size')).toBe('15.5px');

    await act(async () => { button('[data-code-size-in]').click(); });
    await act(async () => { button('[data-code-size-in]').click(); });
    expect(readSettings().codeFontSize).toBe(14);
    expect(container.querySelector('[data-code-size-value]')?.textContent).toBe('14px');
    expect(document.documentElement.style.getPropertyValue('--kiki-code-font-size')).toBe('14px');

    await act(async () => { button('[data-chat-width-choice="wide"]').click(); });
    expect(readSettings().chatWidth).toBe('wide');
    expect(document.documentElement.dataset['kikiChatWidth']).toBe('wide');

    await act(async () => { button('[data-appearance-restore]').click(); });
    expect(readSettings().proseFontSize).toBe(14.5);
    expect(readSettings().codeFontSize).toBe(12.5);
    expect(readSettings().chatWidth).toBe('standard');
    expect(document.documentElement.dataset['kikiChatWidth']).toBe('standard');
    expect(document.documentElement.style.getPropertyValue('--kiki-prose-font-size')).toBe('');
    expect(document.documentElement.style.getPropertyValue('--kiki-code-font-size')).toBe('');

    const undo = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Undo')!;
    await act(async () => { undo.click(); });
    expect(readSettings().proseFontSize).toBe(15.5);
    expect(readSettings().codeFontSize).toBe(14);
    expect(readSettings().chatWidth).toBe('wide');
    expect(document.documentElement.dataset['kikiChatWidth']).toBe('wide');
    expect(document.documentElement.style.getPropertyValue('--kiki-prose-font-size')).toBe('15.5px');
    expect(document.documentElement.style.getPropertyValue('--kiki-code-font-size')).toBe('14px');

    await act(async () => { button('[data-prose-size-reset]').click(); });
    await act(async () => { button('[data-code-size-reset]').click(); });
    expect(readSettings().proseFontSize).toBe(14.5);
    expect(readSettings().codeFontSize).toBe(12.5);
  });

  it('applies motion and prose choices at once and mirrors them onto <html>', async () => {
    await act(async () => { button('[data-motion-choice="reduce"]').click(); });
    expect(readSettings().motion).toBe('reduce');
    expect(document.documentElement.dataset['kikiMotion']).toBe('reduce');

    await pickFont('prose', 'sans');
    expect(readSettings().proseFont).toBe('sans');
    expect(document.documentElement.dataset['kikiProse']).toBe('sans');
  });

  it('switches skin instantly and marks the selection without an accent fill', async () => {
    await act(async () => { button('[data-skin-choice="porcelain"]').click(); });
    expect(readSkinPrefs().selection.id).toBe('porcelain');
    expect(document.documentElement.dataset['skin']).toBe('porcelain');
    const selected = button('[data-skin-choice="porcelain"]');
    expect(selected.getAttribute('aria-pressed')).toBe('true');
    expect(selected.className).not.toContain('accent');
  });

  it('keeps "Restore defaults" hidden while only the theme differs', async () => {
    await act(async () => { button('[data-theme-choice="dark"]').click(); });
    expect(readSettings().theme).toBe('dark');
    expect(container.querySelector('[data-appearance-restore]')).toBeNull();
    await pickFont('prose', 'serif');
    expect(container.querySelector('[data-appearance-restore]')).not.toBeNull();
  });

  it('shows exactly six built-in families with localized pair names and no prose descriptions', () => {
    const families = ['paper', 'porcelain', 'celadon', 'apricot', 'iris', 'contrast'];
    const choices = [...container.querySelectorAll<HTMLElement>('[data-skin-choice]')].map((node) => node.dataset['skinChoice']);
    expect(choices.filter((id) => families.includes(id!))).toEqual(families);
    for (const id of ['linen', 'graphite', 'forest', 'claret', 'heather', 'nocturne', 'sand', 'slate']) {
      expect(choices).not.toContain(id);
    }
    const paper = button('[data-skin-choice="paper"]');
    expect(paper.textContent).toContain(translate('en', 'st.skin.name.paper'));
    expect(container.querySelector('[data-skin-description]')).toBeNull();
  });

  it('restores every customization, keeps the theme choice, and can undo it', async () => {
    await act(async () => { button('[data-theme-choice="dark"]').click(); });
    await act(async () => { button('[data-skin-choice="porcelain"]').click(); });
    await act(async () => { button('[data-motion-choice="full"]').click(); });

    await act(async () => { button('[data-appearance-restore]').click(); });
    expect(readSettings().theme).toBe('dark');
    expect(readSettings().motion).toBe('system');
    expect(readSkinPrefs().selection.id).toBe('paper');
    expect(container.querySelector('[data-appearance-restore]')).toBeNull();

    const undo = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Undo')!;
    await act(async () => { undo.click(); });
    expect(readSettings().theme).toBe('dark');
    expect(readSettings().motion).toBe('full');
    expect(readSkinPrefs().selection.id).toBe('porcelain');
  });

  it('takes a typed family for each role, applies it as you type, and leaves it for a preset', async () => {
    for (const role of ['sans', 'prose', 'mono']) {
      await pickFont(role, '__custom');
      const input = container.querySelector<HTMLInputElement>(`[data-font-role="${role}"] [data-font-custom] input`)!;
      expect(input).not.toBeNull();
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        setter.call(input, 'Fixture Face');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    }
    const tweaks = readSkinPrefs().tweaks;
    expect(tweaks.fontSans?.startsWith("'Fixture Face', ")).toBe(true);
    expect(tweaks.fontProse?.startsWith("'Fixture Face', ")).toBe(true);
    expect(tweaks.fontMono?.startsWith("'Fixture Face', ")).toBe(true);
    expect(document.documentElement.style.getPropertyValue('--font-mono')).toContain('Fixture Face');
    expect(document.documentElement.style.getPropertyValue('--kiki-prose-user')).toContain('Fixture Face');
    // The sample line previews the typed face.
    expect(container.querySelector<HTMLElement>('[data-font-role="sans"] [data-font-sample]')?.style.fontFamily).toContain('Fixture Face');
    // A preset takes over and drops the typed family.
    await pickFont('prose', 'serif');
    expect(readSkinPrefs().tweaks.fontProse).toBeUndefined();
    expect(container.querySelector('[data-font-role="prose"] [data-font-custom]')).toBeNull();
    // Restore defaults clears the rest and closes their fields.
    await act(async () => { button('[data-appearance-restore]').click(); });
    expect(readSkinPrefs().tweaks).toEqual({});
    expect(container.querySelector('[data-font-custom]')).toBeNull();
  });

  it('keeps font IME preedit raw and applies the cleaned committed family only at compositionend', async () => {
    await pickFont('sans', '__custom');
    const input = container.querySelector<HTMLInputElement>('[data-font-role="sans"] [data-font-custom] input')!;
    await act(async () => {
      input.focus();
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '  ni; Face');
      input.setSelectionRange(4, 4);
      input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
    });
    expect(input.value).toBe('  ni; Face');
    expect(input.selectionStart).toBe(4);
    expect(readSkinPrefs().tweaks.fontSans).toBeUndefined();
    // An unrelated settings update must not restore the previous font prop.
    await act(async () => { writeSettings({ motion: 'reduce' }); });
    expect(input.value).toBe('  ni; Face');
    expect(input.selectionStart).toBe(4);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '  中文; Face');
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中文' }));
    });
    expect(input.value).toBe('中文 Face');
    expect(readSkinPrefs().tweaks.fontSans).toContain('中文 Face');
  });

  it('opens a settings dropdown toward the page, not past its right edge', async () => {
    const trigger = button('[data-font-role="sans"] [aria-haspopup="listbox"]');
    // A row control at the right edge of a 1024px viewport.
    trigger.getBoundingClientRect = () => ({ left: 880, right: 1000, top: 200, bottom: 232, width: 120, height: 32, x: 880, y: 200, toJSON: () => ({}) });
    await act(async () => { trigger.click(); });
    const panel = openPanel();
    // Portaled through Base UI with fixed positioning so overflow ancestors cannot clip it.
    const positioner = panel.parentElement as HTMLElement | null;
    expect(panel.closest('[data-base-ui-portal]')).not.toBeNull();
    expect(positioner?.style.position).toBe('fixed');
  });

  it('lists pack colors in the skin picker and applies a pack as colors plus background', async () => {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    const packSkin = button('[data-skin-choice="dusk-harbor"]');
    expect(packSkin.textContent).toContain('From an appearance pack');
    await act(async () => { button('[data-pack-use="dusk-harbor"]').click(); });
    expect(readSkinPrefs().selection).toEqual({ source: 'pack', id: 'dusk-harbor' });
    expect(document.documentElement.dataset['kikiBg']).toBe('main');
    expect(button('[data-pack-use="dusk-harbor"]').getAttribute('aria-pressed')).toBe('true');
    // The background half is an ordinary edit afterwards, and Restore drops it.
    await act(async () => { button('[data-appearance-restore]').click(); });
    expect(document.documentElement.dataset['kikiBg']).toBeUndefined();
  });

  it('fetches only the selected user skin or pack detail on cold start, then loads the rest when Appearance opens', async () => {
    await act(async () => { root.unmount(); });
    const coldClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const skinOf = (id: string, name: string) => ({
      kind: 'kiki-skin' as const,
      version: 1 as const,
      id,
      name,
      variants: { light: { colors: { accent: '#2f6b58' } } },
    });
    const packOf = (id: string, name: string) => ({
      kind: 'kiki-appearance-pack' as const,
      version: 1 as const,
      id,
      name,
      variants: { light: { colors: { accent: '#9a3f1c' } } },
    });

    listSkinsMock.mockReset().mockResolvedValue({
      items: [
        { id: 'moss', name: 'Moss' },
        { id: 'linen-ink', name: 'Linen Ink' },
        { id: 'amber-fog', name: 'Amber Fog' },
      ],
      directory: '/home/fixture/.kiki/themes',
      skipped: [],
    });
    getSkinMock.mockReset().mockImplementation(async (id: string) => ({
      skin: skinOf(id, id.toUpperCase()),
    }));

    const packDetailRequests: string[] = [];
    let packListRequests = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/appearance/packs')) {
        packListRequests += 1;
        return new Response(JSON.stringify({
          code: 0,
          msg: 'ok',
          data: {
            items: [
              { id: 'dusk-harbor', name: 'Dusk Harbor', variants: ['light'], hasSkin: true, hasVideo: false, bytes: 1024 },
              { id: 'rain-cedar', name: 'Rain Cedar', variants: ['light'], hasSkin: true, hasVideo: false, bytes: 1024 },
            ],
            directory: '/home/fixture/.kiki/themes',
            skipped: [],
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      const match = /\/appearance\/packs\/([^/]+)$/.exec(url);
      if (match !== null) {
        const id = decodeURIComponent(match[1]!);
        packDetailRequests.push(id);
        return new Response(JSON.stringify({
          code: 0,
          msg: 'ok',
          data: { pack: packOf(id, id === 'dusk-harbor' ? 'Dusk Harbor' : 'Rain Cedar'), bytes: 1024 },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ code: 40409, msg: 'not found', data: null }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }));

    writeSkinPrefs({ selection: { source: 'user', id: 'linen-ink' }, tweaks: {} });

    function AppBootProbe() {
      useUserSkins();
      useAppearancePacks();
      return null;
    }

    root = createRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={coldClient}>
          <I18nProvider><AppBootProbe /></I18nProvider>
        </QueryClientProvider>,
      );
    });
    for (let i = 0; i < 4; i += 1) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    }

    expect(listSkinsMock).toHaveBeenCalledTimes(1);
    expect(packListRequests).toBe(1);
    expect(getSkinMock.mock.calls.map((c) => c[0])).toEqual(['linen-ink']);
    expect(packDetailRequests).toEqual([]);

    // Switching selection to an appearance pack fetches only that pack's detail.
    await act(async () => {
      writeSkinPrefs({ selection: { source: 'pack', id: 'rain-cedar' }, tweaks: {} });
    });
    for (let i = 0; i < 4; i += 1) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    }
    expect(packDetailRequests).toEqual(['rain-cedar']);
    expect(getSkinMock).toHaveBeenCalledTimes(1);

    // Opening Settings → Appearance loads the remaining details and renders every item.
    await act(async () => {
      root.render(
        <QueryClientProvider client={coldClient}>
          <I18nProvider><AppearanceSection /></I18nProvider>
        </QueryClientProvider>,
      );
    });
    for (let i = 0; i < 5; i += 1) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    }

    expect(new Set(getSkinMock.mock.calls.map((c) => c[0]))).toEqual(new Set(['moss', 'linen-ink', 'amber-fog']));
    expect(new Set(packDetailRequests)).toEqual(new Set(['dusk-harbor', 'rain-cedar']));
    for (const id of ['moss', 'linen-ink', 'amber-fog', 'dusk-harbor', 'rain-cedar']) {
      expect(container.querySelector(`[data-skin-choice="${id}"]`), id).not.toBeNull();
    }
    expect(container.querySelector('[data-pack="dusk-harbor"]')).not.toBeNull();
    expect(container.querySelector('[data-pack="rain-cedar"]')).not.toBeNull();
  });

  it('refetches user skins when connection/space identity changes and preserves cached skin on transient errors', async () => {
    await act(async () => { root.unmount(); });
    const freshClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const skinA = {
      kind: 'kiki-skin' as const,
      version: 1 as const,
      id: 'space-a-skin',
      name: 'Space A',
      variants: { light: { colors: { paper: '#E8F3EC' } } },
    };
    const skinB = {
      kind: 'kiki-skin' as const,
      version: 1 as const,
      id: 'space-b-skin',
      name: 'Space B',
      variants: { light: { colors: { paper: '#F3E8F0' } } },
    };

    // Seed cached user skin before a transient detail fetch failure.
    writeSkinPrefs({ selection: { source: 'user', id: 'space-a-skin' }, tweaks: {} });
    localStorage.setItem('kiki.skin.cache', JSON.stringify(skinA));
    clearSelectedSkinCache();
    localStorage.setItem('kiki.skin.cache', JSON.stringify(skinA));

    let failDetail = true;
    listSkinsMock.mockReset().mockImplementation(async () => ({
      items: appearanceConnection.spaceKey === 'main'
        ? [{ id: 'space-a-skin', name: 'Space A' }]
        : [{ id: 'space-b-skin', name: 'Space B' }],
      directory: '/themes',
      skipped: [],
    }));
    getSkinMock.mockReset().mockImplementation(async (id: string) => {
      if (id === 'space-a-skin' && failDetail) {
        throw Object.assign(new Error('503 Service Unavailable'), { status: 503 });
      }
      return { skin: id === 'space-a-skin' ? skinA : skinB };
    });

    appearanceConnection.wsStatus = 'connecting';

    function Probe() {
      useUserSkins();
      return null;
    }

    root = createRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={freshClient}>
          <Probe />
        </QueryClientProvider>,
      );
    });
    for (let i = 0; i < 4; i += 1) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    }

    // Transient 503 must NOT wipe the local paint cache.
    expect(localStorage.getItem('kiki.skin.cache')).not.toBeNull();
    expect(JSON.parse(localStorage.getItem('kiki.skin.cache')!).id).toBe('space-a-skin');

    // Reconnecting wsStatus='open' recovers and loads the live skin.
    failDetail = false;
    appearanceConnection.wsStatus = 'open';
    await act(async () => {
      root.render(
        <QueryClientProvider client={freshClient}>
          <Probe />
        </QueryClientProvider>,
      );
    });
    for (let i = 0; i < 4; i += 1) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    }
    expect(getSkinMock).toHaveBeenCalledWith('space-a-skin');

    // Switching spaceKey must trigger a fresh listSkins call (not serve stale cache).
    const listCallsBeforeSwitch = listSkinsMock.mock.calls.length;
    appearanceConnection.spaceKey = 'work-space';
    writeSkinPrefs({ selection: { source: 'user', id: 'space-b-skin' }, tweaks: {} });
    await act(async () => {
      root.render(
        <QueryClientProvider client={freshClient}>
          <Probe />
        </QueryClientProvider>,
      );
    });
    for (let i = 0; i < 4; i += 1) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    }
    expect(listSkinsMock.mock.calls.length).toBeGreaterThan(listCallsBeforeSwitch);
    expect(getSkinMock).toHaveBeenCalledWith('space-b-skin');
  });

  it('keeps per-space Activity on and Inbox off by default while AppRail is active, toggles both cleanly, and supports single-space auto-hide', async () => {
    const navGroup = container.querySelector('#st-card-appearance-layout [data-appearance-sidebar-nav]');
    expect(navGroup).not.toBeNull();
    expect(button('[data-appearance-nav-toggle="activity"]').getAttribute('aria-pressed')).toBe('false');
    expect(button('[data-appearance-nav-toggle="usage"]').getAttribute('aria-pressed')).toBe('true');
    expect(button('[data-appearance-nav-toggle="memory"]').getAttribute('aria-pressed')).toBe('true');
    expect(button('[data-appearance-nav-toggle="personas"]').getAttribute('aria-pressed')).toBe('true');

    await act(async () => { button('[data-appearance-nav-toggle="activity"]').click(); });
    expect(button('[data-appearance-nav-toggle="activity"]').getAttribute('aria-pressed')).toBe('true');
    expect(readLayoutPreferences().railPinnedNavItems).toEqual(['memory', 'personas', 'usage', 'activity']);

    await act(async () => { button('[data-appearance-nav-toggle="usage"]').click(); });
    expect(button('[data-appearance-nav-toggle="usage"]').getAttribute('aria-pressed')).toBe('false');
    expect(readLayoutPreferences().railPinnedNavItems).toEqual(['memory', 'personas', 'activity']);

    const autoHideSwitch = container.querySelector<HTMLElement>('[data-auto-hide-single-space-rail]')!;
    expect(autoHideSwitch).not.toBeNull();
    expect(readLayoutPreferences().autoHideSingleSpaceRail).toBeUndefined();
    await act(async () => { autoHideSwitch.click(); });
    expect(readLayoutPreferences().autoHideSingleSpaceRail).toBe(true);
  });

  it('renders pinnable rail plugin switches when plugins contribute rail/sidebar/toolbar panels', async () => {
    await queryClient.cancelQueries({ queryKey: pluginGuiSlotsQueryKey('local', {}) });
    await act(async () => {
      queryClient.setQueryData(pluginGuiSlotsQueryKey('local', {}), [
        {
          slot: 'sidebar-panel',
          pluginId: 'kiki-relay',
          id: 'panel:relay',
          panelId: 'relay',
          title: { default: 'Encrypted Relay' },
          order: 20,
        },
        {
          slot: 'sidebar-panel',
          pluginId: 'kiki-phone',
          id: 'panel:preview',
          panelId: 'preview',
          bridge: 'kiki.panel.v1',
          title: { default: 'Phone Preview' },
          order: 40,
        },
      ]);
    });
    await renderAppearance();
    const railGroup = container.querySelector('#st-card-appearance-layout [data-appearance-rail-plugins]');
    expect(railGroup).not.toBeNull();
    const relayToggle = button('[data-appearance-rail-plugin-toggle="kiki-relay:relay"]');
    const phoneToggle = button('[data-appearance-rail-plugin-toggle="kiki-phone:preview"]');
    expect(relayToggle.getAttribute('aria-pressed')).toBe('true');
    expect(phoneToggle.getAttribute('aria-pressed')).toBe('false');

    await act(async () => { phoneToggle.click(); });
    expect(phoneToggle.getAttribute('aria-pressed')).toBe('true');
    expect(readLayoutPreferences().pinnedRailPlugins).toEqual(['kiki-phone:preview']);

    await act(async () => { relayToggle.click(); });
    expect(relayToggle.getAttribute('aria-pressed')).toBe('false');
    expect(readLayoutPreferences().unpinnedRailPlugins).toEqual(['kiki-relay:relay']);
  });
});
