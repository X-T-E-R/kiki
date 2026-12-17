// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInThisContext } from 'node:vm';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SPACE_PREFERENCES, SKIN_COLOR_TOKENS, type SpaceDetail } from '@kiki/protocol';
import type { KikiClient } from '../client';
import { clearSpaceAuthority, configureSpaceAuthority, configureSpacePreferencePorts } from '../spaceAuthority';
import { skinPrefsSnapshot } from './store';

import { translate } from '@kiki/session-core/i18n';
import { writeSettings } from '@kiki/session-core/settings';
import { configureSpaceStorage } from '@kiki/session-core/storage';

import {
  BUILTIN_SKINS,
  DEFAULT_SKIN_ID,
  SKIN_BOOT_STORAGE_KEY,
  activePluginAppearanceParamVariables,
  addCustomCssSnippet,
  allSkinVariables,
  applyCurrentSkin,
  applySkinVariables,
  buildSkinExport,
  builtinSkinDescriptionKey,
  builtinSkinNameKey,
  clearAllCustomStyleLayers,
  clearSelectedSkinCache,
  customCssSnapshot,
  declaredVariants,
  effectiveBackgroundPrefs,
  enterSafeAppearanceMode,
  exitSafeAppearanceMode,
  findBuiltinSkin,
  hasPackBackground,
  hexToRgbTriplet,
  injectSandboxCspIntoHtml,
  isSafeAppearanceMode,
  normalizeSkinPrefs,
  pluginAssetMediaId,
  readSkinPrefs,
  readStyleLayer,
  resetCustomCssCache,
  resetDynamicBackdropCache,
  resetPluginAppearanceCache,
  resetSafeAppearanceCache,
  resolvePluginDynamicBackground,
  resolveSkin,
  setPackSkins,
  setPluginAppearancesCatalog,
  setSkinPreview,
  setUserSkins,
  skinVariablesFor,
  slugify,
  spaceTweaksOf,
  startSkinSync,
  updateCustomCssSnippet,
  variantToCssVariables,
  writeAppearanceParams,
  writeBackgroundPrefs,
  writePluginAppearanceSelection,
  writeSkinPrefs,
} from './index';
import { activeCodeThemeRevision, setActiveCodeThemes } from '../../components/markdown/streamdown-plugins';
import { displayBlob, invalidateDisplayMedia, resetDisplayMedia } from './displayMedia';
import { applyTheme } from '../theme';

function effectiveRootVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

/** Relative luminance / WCAG contrast, to re-check the shipped palettes. */
function luminance(hex: string): number {
  const body = hex.replace('#', '');
  const full = body.length === 3 ? body.split('').map((c) => `${c}${c}`).join('') : body;
  const channels = [0, 2, 4]
    .map((i) => Number.parseInt(full.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].toSorted((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

afterEach(() => {
  configureSpaceStorage(null);
  setSkinPreview(null);
  setUserSkins([], null);
  clearSelectedSkinCache();
  localStorage.clear();
  applySkinVariables(document.documentElement, {});
  delete document.documentElement.dataset['theme'];
  delete document.documentElement.dataset['skin'];
});

describe('built-in skins', () => {
  it('ships exactly six paired families with complete palettes and Inkstone as the default dark', () => {
    expect(BUILTIN_SKINS.map((skin) => skin.id)).toEqual(['paper', 'porcelain', 'celadon', 'apricot', 'iris', 'contrast']);
    for (const skin of BUILTIN_SKINS) {
      expect(declaredVariants(skin)).toEqual(['light', 'dark']);
      for (const mode of ['light', 'dark'] as const) {
        expect(Object.keys(skin.variants[mode]!.colors!).toSorted()).toEqual([...SKIN_COLOR_TOKENS].toSorted());
      }
    }
    expect(findBuiltinSkin(DEFAULT_SKIN_ID)?.variants.dark?.colors?.paper).toBe('#1B2226');
  });

  it('gives every built-in a localized pair name and description in both locales', () => {
    for (const skin of BUILTIN_SKINS) {
      for (const key of [builtinSkinDescriptionKey(skin.id), builtinSkinNameKey(skin.id)]) {
        expect(key, skin.id).toBeDefined();
        expect(translate('en', key!), skin.id).not.toBe(key);
        expect(translate('zh', key!), skin.id).not.toBe(translate('en', key!));
      }
    }
    expect(builtinSkinDescriptionKey('ocean')).toBeUndefined();
    expect(builtinSkinDescriptionKey('toString')).toBeUndefined();
  });

  it('keeps shell text at AA on normal and hover grounds in both modes', () => {
    for (const skin of BUILTIN_SKINS) {
      for (const mode of ['light', 'dark'] as const) {
        const c = skin.variants[mode]!.colors!;
        for (const text of ['shellInk', 'shellInkStrong', 'shellInkSoft', 'shellDanger'] as const) {
          for (const ground of ['shell', 'shellHover'] as const) {
            expect(contrast(c[text]!, c[ground]!), `${skin.id}/${mode}/${text}/${ground}`).toBeGreaterThanOrEqual(4.5);
          }
        }
      }
    }
  });

  it('keeps text at WCAG AA on every surface of every variant', () => {
    for (const skin of BUILTIN_SKINS) {
      if (skin.id === DEFAULT_SKIN_ID) continue; // base palette: checked from index.css below
      for (const theme of declaredVariants(skin)) {
        const colors = skin.variants[theme]!.colors;
        if (colors === undefined) continue; // an empty variant is the base palette
        for (const surface of ['canvas', 'paper', 'panel'] as const) {
          for (const text of ['ink', 'inkSoft', 'inkFaint', 'accent', 'success', 'danger', 'amberInk'] as const) {
            const ratio = contrast(colors[text]!, colors[surface]!);
            expect(ratio, `${skin.id}/${theme}: ${text} on ${surface}`).toBeGreaterThanOrEqual(4.5);
          }
          // Focal roles, where the skin states them (else derived, see apply.ts).
          for (const text of ['sectionInk', 'attention', 'selectedInk'] as const) {
            if (colors[text] === undefined) continue;
            expect(contrast(colors[text], colors[surface]!), `${skin.id}/${theme}: ${text} on ${surface}`).toBeGreaterThanOrEqual(4.5);
          }
        }
        if (colors.selected !== undefined) {
          for (const text of ['ink', 'inkSoft', 'inkFaint', 'selectedInk'] as const) {
            expect(contrast(colors[text]!, colors.selected), `${skin.id}/${theme}: ${text} on selected`).toBeGreaterThanOrEqual(4.5);
          }
        }
        // Labels on filled surfaces: the case plain `text-white` got wrong.
        expect(contrast(colors.onAccent!, colors.accent!), `${skin.id}/${theme} onAccent`)
          .toBeGreaterThanOrEqual(4.5);
        expect(contrast(colors.onDanger!, colors.danger!), `${skin.id}/${theme} onDanger`)
          .toBeGreaterThanOrEqual(4.5);
        expect(contrast(colors.shellInk!, colors.shell!), `${skin.id}/${theme} shellInk`)
          .toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('holds High contrast to its promise: AAA text, borders you can see, no hue-only signal', () => {
    const skin = findBuiltinSkin('contrast')!;
    for (const theme of ['light', 'dark'] as const) {
      const c = skin.variants[theme]!.colors!;
      for (const surface of ['canvas', 'paper', 'panel'] as const) {
        for (const text of ['ink', 'inkSoft', 'inkFaint'] as const) {
          expect(contrast(c[text]!, c[surface]!), `contrast/${theme}: ${text} on ${surface}`).toBeGreaterThanOrEqual(7);
        }
        // WCAG 1.4.11: a border is a component boundary and needs 3:1.
        expect(contrast(c.hairline!, c[surface]!), `contrast/${theme}: hairline on ${surface}`).toBeGreaterThanOrEqual(3);
      }
      expect(contrast(c.selectedInk!, c.selected!), `contrast/${theme}: selected row`).toBeGreaterThanOrEqual(7);
    }
  });

  it('gives every new skin its own hue, not a near copy of another', () => {
    const hue = (hex: string) => {
      const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number];
      const max = Math.max(r, g, b); const min = Math.min(r, g, b); const d = max - min;
      if (d === 0) return 0;
      const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
      return (h * 60 + 360) % 360;
    };
    const accents = BUILTIN_SKINS.filter((s) => s.id !== 'contrast' && s.id !== DEFAULT_SKIN_ID)
      .map((s) => ({ id: s.id, h: hue((s.variants.dark ?? s.variants.light)!.colors!.accent!) }));
    for (const [i, a] of accents.entries()) {
      for (const b of accents.slice(i + 1)) {
        const gap = Math.min(Math.abs(a.h - b.h), 360 - Math.abs(a.h - b.h));
        expect(gap, `${a.id} vs ${b.id} accent hue`).toBeGreaterThanOrEqual(20);
      }
    }
  });

  it('keeps the default Paper palette (index.css) at AA, faint text and focal roles included', () => {
    const css = readFileSync(resolve(import.meta.dirname, '../../index.css'), 'utf8');
    const block = (start: string) => {
      const from = css.indexOf(start);
      return css.slice(from, css.indexOf('\n}', from));
    };
    const read = (text: string) => Object.fromEntries([...text.matchAll(/--color-([a-z-]+):\s*(#[0-9a-f]{6});/gi)].map((m) => [m[1]!, m[2]!]));
    const light = read(block('@theme {'));
    const dark = { ...light, ...read(block("[data-theme='dark'] {")) };
    for (const [theme, p] of [['light', light], ['dark', dark]] as const) {
      for (const surface of ['canvas', 'paper', 'panel', 'selected']) {
        for (const text of ['ink', 'ink-soft', 'ink-faint', 'accent-ink', 'section-ink', 'attention', 'selected-ink', 'success', 'danger', 'amber-ink']) {
          expect(contrast(p[text]!, p[surface]!), `paper/${theme}: ${text} on ${surface}`).toBeGreaterThanOrEqual(4.5);
        }
      }
      expect(contrast(p['attention']!, p['attention-soft']!), `paper/${theme}: attention on its wash`).toBeGreaterThanOrEqual(4.5);
    }
    // The sheet reads as the brightest step: paper sits clearly above canvas.
    expect(luminance(light['paper']!)).toBeGreaterThan(luminance(light['canvas']!) * 1.1);
  });
});

describe('variantToCssVariables', () => {
  it('maps a color token onto every variable it drives', () => {
    const vars = variantToCssVariables({ colors: { paper: '#fafafa' } });
    expect(vars['--color-paper']).toBe('#fafafa');
    // Streamdown's shadcn mirrors must move with the palette or code blocks desync.
    expect(vars['--color-muted']).toBe('#fafafa');
    expect(vars['--color-sidebar']).toBe('#fafafa');
  });

  it('converts the shadow ink to the rgb triplet its consumers need', () => {
    expect(hexToRgbTriplet('#1c1917')).toBe('28 25 23');
    expect(hexToRgbTriplet('#abc')).toBe('170 187 204');
    expect(variantToCssVariables({ colors: { shadowInk: '#000000' } })['--kiki-shadow-ink'])
      .toBe('0 0 0');
  });

  it('emits shape tokens with their units', () => {
    const vars = variantToCssVariables({ shape: { radius: 14, stageGap: 6, spacing: 0.22 } });
    expect(vars['--kiki-sheet-radius']).toBe('14px');
    expect(vars['--kiki-stage-gap']).toBe('6px');
    expect(vars['--spacing']).toBe('0.22rem');
  });

  it('lets a tweak beat the skin and derives the accent companions', () => {
    const vars = variantToCssVariables(
      { colors: { accent: '#111111', accentDeep: '#000000' } },
      { accent: '#ff0000' },
    );
    expect(vars['--color-accent']).toBe('#ff0000');
    expect(vars['--color-accent-deep']).toContain('#ff0000');
    expect(vars['--color-accent-soft']).toContain('#ff0000');
  });

  it('produces nothing for a null variant with no tweaks', () => {
    expect(variantToCssVariables(null)).toEqual({});
  });
});

describe('applySkinVariables', () => {
  it('clears the previous skin before writing the next one into the theme style layer (not inline)', () => {
    applySkinVariables(document.documentElement, { '--color-paper': '#111111' });
    expect(document.documentElement.style.getPropertyValue('--color-paper')).toBe('');
    expect(effectiveRootVar('--color-paper')).toBe('#111111');

    applySkinVariables(document.documentElement, { '--color-ink': '#eeeeee' });
    expect(effectiveRootVar('--color-paper')).toBe('');
    expect(effectiveRootVar('--color-ink')).toBe('#eeeeee');
  });

  it('owns every variable it can write, so a revert is exact', () => {
    const owned = allSkinVariables();
    expect(owned).toContain('--color-paper');
    expect(owned).toContain('--font-sans');
    expect(owned).toContain('--spacing');
    expect(owned).toContain('--kiki-shadow-ink');
  });
});

describe('skinVariablesFor', () => {
  it('follows the resolved theme for a dual-variant skin', () => {
    const prefs = { selection: { source: 'builtin' as const, id: 'porcelain' }, tweaks: {} };
    const light = skinVariablesFor(prefs, 'light');
    const dark = skinVariablesFor(prefs, 'dark');
    expect(light['--color-paper']).toBe('#F8FBFF');
    expect(dark['--color-paper']).toBe('#152238');
  });

  it('applies a dark-only user skin in both modes without inventing a variant', () => {
    setUserSkins([{ kind: 'kiki-skin', version: 1, id: 'midnight', name: 'Midnight', variants: { dark: { colors: { paper: '#001122' } } } }], '/themes');
    const prefs = { selection: { source: 'user' as const, id: 'midnight' }, tweaks: {} };
    expect(skinVariablesFor(prefs, 'light')['--color-paper']).toBe('#001122');
    expect(skinVariablesFor(prefs, 'dark')['--color-paper']).toBe('#001122');
  });

  it('falls back to the base palette for a selection that cannot be resolved', () => {
    const prefs = { selection: { source: 'user' as const, id: 'gone' }, tweaks: {} };
    expect(skinVariablesFor(prefs, 'dark')).toEqual({});
  });

  it('keeps the tweaks when the skin itself is missing', () => {
    const prefs = { selection: { source: 'user' as const, id: 'gone' }, tweaks: { accent: '#00ff00' } };
    expect(skinVariablesFor(prefs, 'dark')['--color-accent']).toBe('#00ff00');
  });
});

describe('skin prefs storage', () => {
  it('defaults to the built-in Paper skin', () => {
    expect(readSkinPrefs()).toEqual({
      selection: { source: 'builtin', id: DEFAULT_SKIN_ID },
      tweaks: {},
    });
  });

  it('round-trips a selection and tweaks', () => {
    writeSkinPrefs({ selection: { source: 'user', id: 'ocean' }, tweaks: { radius: 4 } });
    expect(readSkinPrefs()).toEqual({
      selection: { source: 'user', id: 'ocean' },
      tweaks: { radius: 4 },
    });
  });

  it('rejects stored values that would smuggle CSS or escape the range', () => {
    expect(normalizeSkinPrefs({
      selection: { source: 'builtin', id: '../../evil' },
      tweaks: { accent: 'red; background: url(x)', fontSans: 'a{}', radius: 9999, spacing: 40 },
    })).toEqual({ selection: { source: 'builtin', id: DEFAULT_SKIN_ID }, tweaks: {} });
  });

  it('ignores a malformed stored blob entirely', () => {
    localStorage.setItem('kiki.skin', 'not json');
    expect(readSkinPrefs().selection.id).toBe(DEFAULT_SKIN_ID);
  });

  it('migrates all eight retired built-ins on boot, preserving tweaks and brightness', () => {
    for (const id of ['linen', 'graphite', 'forest', 'claret', 'heather', 'nocturne', 'sand', 'slate']) {
      expect(findBuiltinSkin(id), id).toBeUndefined();
      localStorage.setItem('kiki.skin', JSON.stringify({ selection: { source: 'builtin', id }, tweaks: { accent: '#0b6e87', radius: 6 } }));
      clearSelectedSkinCache();
      expect(readSkinPrefs(), id).toEqual({
        selection: { source: 'builtin', id: DEFAULT_SKIN_ID },
        tweaks: { accent: '#0b6e87', radius: 6 },
      });
      expect(skinVariablesFor(readSkinPrefs(), 'light')['--color-paper']).toBe('#FBFAF6');
      expect(skinVariablesFor(readSkinPrefs(), 'dark')['--color-paper']).toBe('#1B2226');
    }
  });

  it('paints retired choices as Paper or Inkstone in main and desktop space storage', () => {
    for (const space of [null, { homeId: 'example-space' }]) {
      configureSpaceStorage(space);
      for (const mode of ['light', 'dark'] as const) {
        writeSettings({ theme: mode });
        writeSkinPrefs({ selection: { source: 'builtin', id: 'nocturne' }, tweaks: {} });
        applyCurrentSkin();
        expect(readSkinPrefs().selection.id).toBe(DEFAULT_SKIN_ID);
        expect(document.documentElement.dataset['skin']).toBe(DEFAULT_SKIN_ID);
        expect(effectiveRootVar('--color-paper')).toBe(mode === 'light' ? '#FBFAF6' : '#1B2226');
      }
    }
  });

  it('only retires built-ins: a user or pack skin that happens to be named slate is kept', () => {
    expect(normalizeSkinPrefs({ selection: { source: 'user', id: 'slate' } }).selection).toEqual({ source: 'user', id: 'slate' });
    expect(normalizeSkinPrefs({ selection: { source: 'pack', id: 'sand' } }).selection).toEqual({ source: 'pack', id: 'sand' });
  });
});

describe('user skin catalog', () => {
  const ocean = {
    kind: 'kiki-skin' as const,
    version: 1 as const,
    id: 'ocean',
    name: 'Ocean',
    variants: { dark: { colors: { paper: '#001122' } } },
  };

  it('resolves a user selection only once the file is loaded', () => {
    expect(resolveSkin({ source: 'user', id: 'ocean' })).toBeNull();
    setUserSkins([ocean], '/home/u/.kiki/themes');
    expect(resolveSkin({ source: 'user', id: 'ocean' })?.name).toBe('Ocean');
  });

  it('never resolves a user id to a same-named built-in', () => {
    setUserSkins([], null);
    expect(resolveSkin({ source: 'user', id: 'porcelain' })).toBeNull();
    expect(resolveSkin({ source: 'builtin', id: 'porcelain' })?.name).toBe('瓷白 Porcelain × 深海 Deepwater');
  });

  it('writes the selected user skin to the paint cache', () => {
    writeSkinPrefs({ selection: { source: 'user', id: 'ocean' }, tweaks: {} });
    setUserSkins([ocean], '/themes');
    expect(JSON.parse(localStorage.getItem('kiki.skin.cache')!).id).toBe('ocean');
  });

  it('paints a cached user skin before the catalog request lands', () => {
    // A fresh document: prefs and cache on disk, catalog not fetched yet.
    localStorage.setItem('kiki.skin', JSON.stringify({
      selection: { source: 'user', id: 'ocean' },
      tweaks: {},
    }));
    localStorage.setItem('kiki.skin.cache', JSON.stringify(ocean));
    clearSelectedSkinCache();
    localStorage.setItem('kiki.skin.cache', JSON.stringify(ocean));

    expect(resolveSkin({ source: 'user', id: 'ocean' })?.name).toBe('Ocean');
    expect(skinVariablesFor(readSkinPrefs(), 'dark')['--color-paper']).toBe('#001122');
  });

  it('drops the cache when the selected file is gone from the server', () => {
    writeSkinPrefs({ selection: { source: 'user', id: 'ocean' }, tweaks: {} });
    setUserSkins([ocean], '/themes');
    expect(resolveSkin({ source: 'user', id: 'ocean' })).not.toBeNull();

    // The user deleted the file; the catalog comes back without it.
    setUserSkins([], '/themes');
    expect(resolveSkin({ source: 'user', id: 'ocean' })).toBeNull();
    expect(localStorage.getItem('kiki.skin.cache')).toBeNull();
  });

  it('refuses a tampered cache entry', () => {
    writeSkinPrefs({ selection: { source: 'user', id: 'evil' }, tweaks: {} });
    clearSelectedSkinCache();
    localStorage.setItem('kiki.skin.cache', JSON.stringify({
      kind: 'kiki-skin',
      version: 1,
      id: 'evil',
      name: 'Evil',
      css: 'body { display: none }',
      variants: { dark: { colors: { paper: '#000000' } } },
    }));
    expect(resolveSkin({ source: 'user', id: 'evil' })).toBeNull();
  });
});

describe('startSkinSync', () => {
  it('applies the stored skin and follows a theme flip', () => {
    writeSettings({ theme: 'light' });
    writeSkinPrefs({ selection: { source: 'builtin', id: 'porcelain' }, tweaks: {} });

    const stop = startSkinSync();
    expect(effectiveRootVar('--color-paper')).toBe('#F8FBFF');
    expect(document.documentElement.dataset['skin']).toBe('porcelain');

    writeSettings({ theme: 'dark' });
    applyTheme('dark');
    expect(effectiveRootVar('--color-paper')).toBe('#152238');
    stop();
  });

  it('repaints on a live preview and drops it again', () => {
    writeSettings({ theme: 'light' });
    writeSkinPrefs({ selection: { source: 'builtin', id: DEFAULT_SKIN_ID }, tweaks: {} });
    const stop = startSkinSync();
    setSkinPreview({
      selection: { source: 'builtin', id: DEFAULT_SKIN_ID },
      tweaks: { accent: '#ff0000' },
    });
    expect(effectiveRootVar('--color-accent')).toBe('#ff0000');

    // Dropping the preview restores the stored default palette exactly.
    setSkinPreview(null);
    expect(effectiveRootVar('--color-accent')).toBe('#C8401A');
    stop();
  });

  it('never leaves a preview in storage', () => {
    setSkinPreview({
      selection: { source: 'builtin', id: 'porcelain' },
      tweaks: { accent: '#ff0000' },
    });
    expect(readSkinPrefs().tweaks).toEqual({});
  });

  it('stops applying after teardown', () => {
    writeSettings({ theme: 'light' });
    const stop = startSkinSync();
    stop();
    applySkinVariables(document.documentElement, {});
    writeSkinPrefs({ selection: { source: 'builtin', id: 'porcelain' }, tweaks: {} });
    expect(document.documentElement.style.getPropertyValue('--color-paper')).toBe('');
  });

  it('clears data-skin when the selection cannot be resolved', () => {
    writeSkinPrefs({ selection: { source: 'user', id: 'gone' }, tweaks: {} });
    applyCurrentSkin();
    expect(document.documentElement.dataset['skin']).toBeUndefined();
  });

  it('persists compact boot payload for non-default skins, skips live previews, and clears on revert to default', () => {
    writeSettings({ theme: 'light', proseFont: 'sans', motion: 'system' });
    writeSkinPrefs({ selection: { source: 'builtin', id: 'celadon' }, tweaks: {} });
    const stop = startSkinSync();
    try {
      const boot = JSON.parse(localStorage.getItem(SKIN_BOOT_STORAGE_KEY)!);
      expect(boot.skinId).toBe('celadon');
      expect(boot.light['--color-paper']).toBe('#F2F7EF');
      expect(boot.dark['--color-paper']).toBe('#1A2925');

      // Live preview must never overwrite the persisted boot payload.
      setSkinPreview({ selection: { source: 'builtin', id: 'iris' }, tweaks: {} });
      expect(JSON.parse(localStorage.getItem(SKIN_BOOT_STORAGE_KEY)!).skinId).toBe('celadon');
      setSkinPreview(null);

      // Reverting to default untweaked skin clears kiki.skin.boot cleanly.
      writeSkinPrefs({ selection: { source: 'builtin', id: DEFAULT_SKIN_ID }, tweaks: {} });
      expect(localStorage.getItem(SKIN_BOOT_STORAGE_KEY)).toBeNull();
    } finally {
      stop();
    }
  });

  it('preserves pre-painted user and pack skins while catalog is pending and updates once settled', () => {
    writeSettings({ theme: 'dark', proseFont: 'sans', motion: 'system' });
    writeSkinPrefs({ selection: { source: 'user', id: 'midnight-ocean' }, tweaks: {} });
    localStorage.setItem(SKIN_BOOT_STORAGE_KEY, JSON.stringify({
      v: 1,
      theme: 'dark',
      skinId: 'midnight-ocean',
      light: { '--color-paper': '#F0F4F8' },
      dark: { '--color-paper': '#0A192F' },
    }));
    // Simulate public/theme-boot.js pre-paint before JS bundle starts sync.
    document.documentElement.dataset['skin'] = 'midnight-ocean';
    document.documentElement.style.setProperty('--color-paper', '#0A192F');
    clearSelectedSkinCache();

    const stop = startSkinSync();
    try {
      // While /skins is still pending, pre-painted tokens and boot payload stay intact.
      expect(document.documentElement.dataset['skin']).toBe('midnight-ocean');
      expect(document.documentElement.style.getPropertyValue('--color-paper')).toBe('#0A192F');
      expect(localStorage.getItem(SKIN_BOOT_STORAGE_KEY)).not.toBeNull();

      // Once live /skins resolves with an updated palette, DOM and boot cache update seamlessly.
      setUserSkins([{
        kind: 'kiki-skin',
        version: 1,
        id: 'midnight-ocean',
        name: 'Midnight Ocean',
        variants: { dark: { colors: { paper: '#0B203B' } } },
      }], '/themes');
      expect(effectiveRootVar('--color-paper')).toBe('#0B203B');
      expect(JSON.parse(localStorage.getItem(SKIN_BOOT_STORAGE_KEY)!).dark['--color-paper']).toBe('#0B203B');

      // When server authoritatively confirms deletion, revert cleanly and clear boot payload.
      setUserSkins([], '/themes');
      expect(document.documentElement.dataset['skin']).toBeUndefined();
      expect(effectiveRootVar('--color-paper')).toBe('');
      expect(localStorage.getItem(SKIN_BOOT_STORAGE_KEY)).toBeNull();
    } finally {
      stop();
    }
  });

  it('warms selected user skin paint cache immediately on writeSkinPrefs', () => {
    const ocean = {
      kind: 'kiki-skin' as const,
      version: 1 as const,
      id: 'ocean-warm',
      name: 'Ocean Warm',
      variants: { dark: { colors: { paper: '#002233' } } },
    };
    setUserSkins([ocean], '/themes');
    writeSkinPrefs({ selection: { source: 'user', id: 'ocean-warm' }, tweaks: {} });
    expect(JSON.parse(localStorage.getItem('kiki.skin.cache')!).id).toBe('ocean-warm');
  });

  it('isolates pack skin cache per active space', () => {
    setPackSkins([{
      kind: 'kiki-skin',
      version: 1,
      id: 'dusk-pack',
      name: 'Dusk',
      variants: { light: { colors: { paper: '#FAF0E6' } } },
    }]);
    expect(resolveSkin({ source: 'pack', id: 'dusk-pack' })?.name).toBe('Dusk');
    configureSpaceStorage({ homeId: 'other-space' });
    expect(resolveSkin({ source: 'pack', id: 'dusk-pack' })).toBeNull();
  });
});

describe('buildSkinExport', () => {
  it('writes a resolved file, not a diff against the built-in', () => {
    const exported = buildSkinExport(
      { selection: { source: 'builtin', id: 'porcelain' }, tweaks: { accent: '#ff0000', radius: 4 } },
      'My Porcelain',
    );
    expect(exported.filename).toBe('my-porcelain.json');
    const file = JSON.parse(exported.json);
    expect(file.kind).toBe('kiki-skin');
    expect(file.id).toBe('my-porcelain');
    expect(file.name).toBe('My Porcelain');
    // The tweak is baked in, and the rest of Porcelain's tokens travel with it.
    expect(file.variants.light.colors.accent).toBe('#ff0000');
    expect(file.variants.light.colors.paper).toBe('#F8FBFF');
    expect(file.variants.dark.colors.accent).toBe('#ff0000');
    expect(file.variants.light.shape.radius).toBe(4);
  });

  it('exports the complete default pair with tweaks baked in', () => {
    const file = JSON.parse(buildSkinExport(
      { selection: { source: 'builtin', id: DEFAULT_SKIN_ID }, tweaks: { accent: '#00ff00' } },
      'Mine',
    ).json);
    for (const mode of ['light', 'dark'] as const) {
      expect(file.variants[mode].colors).toEqual({ ...findBuiltinSkin(DEFAULT_SKIN_ID)!.variants[mode]!.colors, accent: '#00ff00' });
    }
  });

  it('only exports the variants a user skin declares', () => {
    setUserSkins([{ kind: 'kiki-skin', version: 1, id: 'midnight', name: 'Midnight', variants: { dark: { colors: { paper: '#001122' } } } }], '/themes');
    const file = JSON.parse(buildSkinExport(
      { selection: { source: 'user', id: 'midnight' }, tweaks: {} },
      'Night',
    ).json);
    expect(Object.keys(file.variants)).toEqual(['dark']);
  });

  it('falls back to a usable id for a name that slugifies to nothing', () => {
    expect(buildSkinExport(
      { selection: { source: 'builtin', id: DEFAULT_SKIN_ID }, tweaks: {} },
      '///',
    ).filename).toBe('my-skin.json');
    expect(slugify('  Ocean Blue 2  ')).toBe('ocean-blue-2');
  });
});

describe('tweaks as a space value', () => {
  // The protocol carries the density as a multiple of the stylesheet's step,
  // not as the rem value the sheet uses, so the three densities this GUI
  // offers (compact 0.22rem, default 0.25rem, roomy 0.29rem) travel as the
  // multiples 0.88 / 1 / 1.16 and read back as those same rem values.
  it('sends the density as a multiple of the stylesheet step', () => {
    expect(spaceTweaksOf({ spacing: 0.22 }).spacing).toBe(0.88);
    expect(spaceTweaksOf({ spacing: 0.25 }).spacing).toBe(1);
    expect(spaceTweaksOf({ spacing: 0.29 }).spacing).toBe(1.16);
  });

  it('passes the rest of the tweaks through unchanged', () => {
    expect(spaceTweaksOf({ accent: '#0b6e87', fontSans: 'Georgia, serif', radius: 6, spacing: 0.25 }))
      .toEqual({ accent: '#0b6e87', fontSans: 'Georgia, serif', radius: 6, spacing: 1 });
  });
});

describe('server spacing consumption', () => {
  const identity = { serverId: 'server-a', homeId: 'main' };
  function detail(spacing?: number): SpaceDetail {
    return {
      schema: 2, id: 'main', name: 'Main', primary: true, revision: 'r1',
      inherit: { config: true, agents: true, instructions: true, skills: true, mcp: true, appearance: true, plugins: false, credentials: 'shared', generic_roots: true },
      groups: [], items: [], preferences: { ...DEFAULT_SPACE_PREFERENCES, tweaks: spacing === undefined ? {} : { spacing } },
      preference_authority: true, restart_required: false,
    };
  }
  afterEach(() => {
    clearSpaceAuthority();
    configureSpacePreferencePorts(undefined);
  });

  it.each([[0.5, 0.125], [1, 0.25], [2, 0.5]])('renders wire density %s as %srem and preserves it in an ordinary tweak save', async (wire, rem) => {
    localStorage.setItem('kiki.skin', JSON.stringify({ selection: { source: 'builtin', id: 'paper' }, tweaks: { spacing: 0.22 } }));
    configureSpaceAuthority(identity, detail(wire));
    const stop = startSkinSync();
    try {
      expect(skinPrefsSnapshot().tweaks.spacing).toBe(rem);
      expect(effectiveRootVar('--spacing')).toBe(`${rem}rem`);
      expect(spaceTweaksOf(skinPrefsSnapshot().tweaks).spacing).toBe(wire);
      const preview = vi.fn().mockResolvedValue({ token: 't', rows: [{ id: 'pref:skin' }, { id: 'pref:tweaks' }] });
      const client = { klient: { rest: { homes: { preview, apply: vi.fn().mockResolvedValue({ detail: detail(wire) }) } } } } as unknown as KikiClient;
      configureSpacePreferencePorts({ client: () => client, identity: () => identity, spaceId: () => 'main' });
      writeSkinPrefs({ tweaks: { ...skinPrefsSnapshot().tweaks, radius: 6 } });
      await Promise.resolve();
      await Promise.resolve();
      expect(preview).toHaveBeenCalledWith('main', {
        action: 'edit',
        changes: [
          { id: 'pref:skin', value: { source: 'builtin', id: 'paper' } },
          { id: 'pref:tweaks', value: { spacing: wire, radius: 6 } },
        ],
      });
      expect(readSkinPrefs().tweaks.spacing).toBe(0.22);
      configureSpaceAuthority(identity, detail());
      expect(skinPrefsSnapshot().tweaks.spacing).toBeUndefined();
      expect(effectiveRootVar('--spacing')).toBe('');
    } finally {
      stop();
    }
  });

  it('keeps legacy device/file spacing validation separate from the space wire range', () => {
    for (const spacing of [0.125, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(normalizeSkinPrefs({ tweaks: { spacing } }).tweaks.spacing).toBeUndefined();
    }
    for (const spacing of [0.19, 0.22, 0.25, 0.29, 0.33]) {
      expect(normalizeSkinPrefs({ tweaks: { spacing } }).tweaks.spacing).toBe(spacing);
    }
  });

  it('preserves packCache and kiki.skin.boot across pre-hydration list-only passes before spaceAuthority settles', () => {
    const sakuraPackSkin = {
      kind: 'kiki-skin' as const,
      version: 1 as const,
      id: 'sakura-pack',
      name: 'Sakura Pack',
      variants: { dark: { colors: { paper: '#1D1522' } } },
    };
    setPackSkins([sakuraPackSkin]);
    localStorage.setItem(SKIN_BOOT_STORAGE_KEY, JSON.stringify({
      v: 1,
      theme: 'dark',
      skinId: 'sakura-pack',
      light: {},
      dark: { '--color-paper': '#1D1522' },
    }));
    document.documentElement.dataset['skin'] = 'sakura-pack';
    document.documentElement.style.setProperty('--color-paper', '#1D1522');

    // Simulate useAppearancePacks running while selectedId === null (before spaceAuthority hydrates):
    // targetSummaries is [] while listedIds still contains 'sakura-pack'.
    setPackSkins([], { allDetails: false, listedIds: ['sakura-pack'], queriedIds: [] });
    expect(JSON.parse(localStorage.getItem('kiki.skin.packCache')!)).toHaveLength(1);

    const stop = startSkinSync();
    try {
      configureSpaceAuthority(identity, {
        ...detail(),
        preferences: { ...DEFAULT_SPACE_PREFERENCES, theme: 'dark', skin: { source: 'pack', id: 'sakura-pack' } },
      });
      expect(document.documentElement.dataset['skin']).toBe('sakura-pack');
      expect(effectiveRootVar('--color-paper')).toBe('#1D1522');
      expect(localStorage.getItem(SKIN_BOOT_STORAGE_KEY)).not.toBeNull();
    } finally {
      stop();
    }
  });
});

describe('5-layer style engine, safe mode, custom CSS, and personalization gaps', () => {
  afterEach(() => {
    exitSafeAppearanceMode();
    resetSafeAppearanceCache();
    resetCustomCssCache();
    resetDynamicBackdropCache();
    resetPluginAppearanceCache();
    resetDisplayMedia();
    clearAllCustomStyleLayers(document);
  });

  it('lets ordinary user CSS override theme tokens without !important and cleanly removes on toggle off', () => {
    writeSettings({ theme: 'light' });
    writeSkinPrefs({ selection: { source: 'builtin', id: 'porcelain' }, tweaks: { accent: '#123456' } });
    const stop = startSkinSync();
    try {
      expect(effectiveRootVar('--color-accent')).toBe('#123456');
      expect(document.documentElement.style.getPropertyValue('--color-accent')).toBe('');

      const snippet = addCustomCssSnippet({
        name: 'Override Accent',
        css: ':root { --color-accent: #ff00aa; }',
      });
      expect(effectiveRootVar('--color-accent')).toBe('#ff00aa');
      expect(readStyleLayer('user-css', document)).toContain('#ff00aa');

      const order = [...document.head.querySelectorAll('style[data-kiki-style-layer]')].map((el) =>
        el.getAttribute('data-kiki-style-layer'),
      );
      expect(order.indexOf('theme')).toBeLessThan(order.indexOf('tweaks'));
      expect(order.indexOf('tweaks')).toBeLessThan(order.indexOf('user-css'));

      updateCustomCssSnippet(snippet.id, { enabled: false });
      expect(readStyleLayer('user-css', document)).toBe('');
      expect(effectiveRootVar('--color-accent')).toBe('#123456');
    } finally {
      stop();
    }
  });

  it('safe appearance mode bypasses custom skins and CSS while preserving saved storage and restores on exit', () => {
    writeSettings({ theme: 'light' });
    writeSkinPrefs({ selection: { source: 'builtin', id: 'porcelain' }, tweaks: { accent: '#112233' } });
    addCustomCssSnippet({ name: 'Broken CSS', css: ':root { --color-paper: #000000; }' });
    const stop = startSkinSync();
    try {
      expect(effectiveRootVar('--color-paper')).toBe('#000000');

      enterSafeAppearanceMode();
      expect(isSafeAppearanceMode()).toBe(true);
      expect(document.documentElement.dataset['kikiSafeAppearance']).toBe('1');
      expect(readStyleLayer('theme', document)).toBe('');
      expect(readStyleLayer('tweaks', document)).toBe('');
      expect(readStyleLayer('user-css', document)).toBe('');
      expect(readSkinPrefs().selection.id).toBe('porcelain');
      expect(customCssSnapshot()).toHaveLength(1);

      exitSafeAppearanceMode();
      expect(isSafeAppearanceMode()).toBe(false);
      expect(document.documentElement.dataset['kikiSafeAppearance']).toBeUndefined();
      expect(effectiveRootVar('--color-paper')).toBe('#000000');
    } finally {
      stop();
    }
  });

  it('preserves namespaced plugin skins in cold-boot selected cache (Gap 1)', () => {
    localStorage.setItem('kiki.skin.cache', JSON.stringify({
      kind: 'kiki-skin',
      version: 1,
      id: 'aurora-plugin:sea-glass',
      name: 'Sea Glass',
      variants: { dark: { colors: { paper: '#0c1d24' } } },
    }));
    clearSelectedSkinCache();
    // Re-seed cache after clearSelectedSkinCache clears it
    localStorage.setItem('kiki.skin.cache', JSON.stringify({
      kind: 'kiki-skin',
      version: 1,
      id: 'aurora-plugin:sea-glass',
      name: 'Sea Glass',
      variants: { dark: { colors: { paper: '#0c1d24' } } },
    }));
    const resolved = resolveSkin({ source: 'user', id: 'aurora-plugin:sea-glass' });
    expect(resolved?.id).toBe('aurora-plugin:sea-glass');
    expect(resolved?.variants.dark?.colors?.paper).toBe('#0c1d24');
  });

  it('distinguishes color-only packs from packs with backgrounds (Gap 2)', () => {
    expect(hasPackBackground({
      kind: 'kiki-appearance-pack',
      version: 1,
      id: 'colors-only',
      name: 'Colors Only',
      variants: { dark: { colors: { paper: '#101010' } } },
    })).toBe(false);
    expect(hasPackBackground({
      kind: 'kiki-appearance-pack',
      version: 1,
      id: 'with-bg',
      name: 'With BG',
      variants: { dark: { background: { media: ['bg.webp'] } } },
    })).toBe(true);
  });

  it('scopes displayMedia cache by server/revision key and invalidates cleanly (Gap 3)', async () => {
    let calls = 0;
    const blobA = new Blob(['a'], { type: 'text/plain' });
    const blobB = new Blob(['b'], { type: 'text/plain' });
    const loadA = async () => { calls += 1; return blobA; };
    const loadB = async () => { calls += 1; return blobB; };

    const first = await displayBlob('pack:dusk/day.webp', 320, loadA, 'conn1|dusk@rev1');
    const cached = await displayBlob('pack:dusk/day.webp', 320, loadB, 'conn1|dusk@rev1');
    const revised = await displayBlob('pack:dusk/day.webp', 320, loadB, 'conn1|dusk@rev2');

    expect(first).toBe(blobA);
    expect(cached).toBe(blobA);
    expect(revised).toBe(blobB);
    expect(calls).toBe(2);

    invalidateDisplayMedia('conn1|dusk@rev2|');
    const reloaded = await displayBlob('pack:dusk/day.webp', 320, loadA, 'conn1|dusk@rev2');
    expect(reloaded).toBe(blobA);
    expect(calls).toBe(3);
  });

  it('computes live CSS variables from plugin appearance settings and clears on plugin disable', () => {
    setPluginAppearancesCatalog([{
      id: 'acme-theme:glass',
      pluginId: 'acme-theme',
      appearanceId: 'glass',
      name: 'Glass',
      revision: 'rev1',
      cssAssets: [],
      fonts: [],
      iconAssets: {},
      settings: [
        { key: 'blur', title: 'Blur', type: 'number', format: 'range', minimum: 0, maximum: 32, default: 12, unit: 'px', cssVar: '--kiki-glass-blur' },
      ],
      hasPluginSettings: false,
    }], true);
    writePluginAppearanceSelection({ id: 'acme-theme:glass', applyCss: true, applyBackground: true, applyCodeTheme: true });
    expect(activePluginAppearanceParamVariables()).toEqual({ '--kiki-glass-blur': '12px' });

    writeAppearanceParams('acme-theme:glass', { blur: 20 });
    expect(activePluginAppearanceParamVariables()).toEqual({ '--kiki-glass-blur': '20px' });

    // Plugin disabled -> disappears from catalog -> params immediately cleared
    setPluginAppearancesCatalog([], true);
    expect(activePluginAppearanceParamVariables()).toEqual({});
  });

  it('evicts stale plugin-asset static backgrounds on plugin disable while keeping local wallpaper (F5)', () => {
    const localSlot = {
      media: [{ id: 'local-1', kind: 'image' as const, mime: 'image/jpeg', name: 'local.jpg', bytes: 128 }],
      interval: 0,
      look: { fit: 'cover' as const, alignment: 'center' as const, blur: 0, opacity: 1, brightness: 1, surfaceOpacity: 0.9, surfaceBlur: 0, scrim: 0.1, scope: 'window' as const },
    };
    const pluginSlot = {
      media: [{ id: pluginAssetMediaId('acme-theme', './assets/bg.jpg'), kind: 'image' as const, mime: 'image/jpeg', name: 'bg.jpg', bytes: 256 }],
      interval: 0,
      look: { fit: 'cover' as const, alignment: 'center' as const, blur: 0, opacity: 1, brightness: 1, surfaceOpacity: 0.9, surfaceBlur: 0, scrim: 0.1, scope: 'window' as const },
      packId: 'plugin:acme-theme',
    };
    writeBackgroundPrefs({ light: localSlot, dark: pluginSlot, linked: false });
    expect(effectiveBackgroundPrefs().dark?.packId).toBe('plugin:acme-theme');

    setPluginAppearancesCatalog([], true);
    const after = effectiveBackgroundPrefs();
    expect(after.dark).toBeNull();
    expect(after.light?.media[0]?.id).toBe('local-1');
  });

  it('injects sandbox CSP meta tag into plugin dynamic backdrop HTML regardless of <head> presence (F5)', () => {
    const withHead = injectSandboxCspIntoHtml('<!doctype html><html><head><title>BG</title></head><body></body></html>');
    expect(withHead).toContain('<head><meta http-equiv="Content-Security-Policy"');
    expect(withHead).toContain("connect-src 'none'");

    const withoutHead = injectSandboxCspIntoHtml('<html><body><canvas></canvas></body></html>');
    expect(withoutHead).toContain('<head><meta http-equiv="Content-Security-Policy"');
    expect(withoutHead).toContain("connect-src 'none'");

    const fragment = injectSandboxCspIntoHtml('<canvas id="fx"></canvas>');
    expect(fragment.startsWith('<!doctype html><head><meta http-equiv="Content-Security-Policy"')).toBe(true);
  });

  it('resolves theme-specific plugin dynamicBackground before falling back to top-level dynamicBackground', () => {
    const item = {
      id: 'acme:dual',
      pluginId: 'acme',
      appearanceId: 'dual',
      name: 'Dual',
      revision: 'r1',
      cssAssets: [],
      fonts: [],
      iconAssets: {},
      settings: [],
      hasPluginSettings: false,
      dynamicBackground: { kind: 'preset' as const, preset: 'aurora' as const },
      background: {
        dark: {
          fit: 'cover' as const,
          alignment: 'center' as const,
          blur: 0,
          opacity: 1,
          brightness: 1,
          surfaceOpacity: 0.9,
          surfaceBlur: 0,
          scrim: 0.1,
          scope: 'window' as const,
          dynamic: { kind: 'preset' as const, preset: 'particles' as const },
        },
      },
    };
    expect(resolvePluginDynamicBackground(item, 'dark')?.preset).toBe('particles');
    expect(resolvePluginDynamicBackground(item, 'light')?.preset).toBe('aurora');
  });

  it('pre-paint dark theme-boot beats later [data-theme=dark] stylesheet and runtime layers move to head tail for user-css overrides (F3)', () => {
    const bootPath = resolve(import.meta.dirname, '../../../public/theme-boot.js');
    const bootCode = readFileSync(bootPath, 'utf-8');
    localStorage.setItem(
      SKIN_BOOT_STORAGE_KEY,
      JSON.stringify({
        v: 1,
        theme: 'dark',
        light: { '--color-paper': '#ffffff' },
        dark: { '--color-paper': '#123456' },
        skinId: 'porcelain',
      }),
    );

    // Run theme-boot.js before index.css arrives
    runInThisContext(bootCode);
    const indexCss = document.createElement('style');
    indexCss.textContent = '[data-theme="dark"] { --color-paper: #191918; }';
    document.head.append(indexCss);

    try {
      const prePaintCss = readStyleLayer('theme', document);
      expect(prePaintCss.startsWith(':root[data-theme="dark"] {')).toBe(true);
      expect(prePaintCss).toContain('--color-paper: #123456;');

      writeSettings({ theme: 'dark' });
      writeSkinPrefs({ selection: { source: 'builtin', id: 'porcelain' }, tweaks: {} });
      const stop = startSkinSync();
      try {
        expect(readStyleLayer('theme', document).startsWith(':root {')).toBe(true);
        const headChildren = [...document.head.children];
        const indexPos = headChildren.indexOf(indexCss);
        const themeEl = document.head.querySelector('style[data-kiki-style-layer="theme"]')!;
        expect(headChildren.indexOf(themeEl)).toBeGreaterThan(indexPos);
        expect(effectiveRootVar('--color-paper')).not.toBe('#191918');

        addCustomCssSnippet({ name: 'Dark override', css: ':root { --color-paper: #010203; }' });
        expect(effectiveRootVar('--color-paper')).toBe('#010203');
      } finally {
        stop();
      }
    } finally {
      indexCss.remove();
    }
  });

  it('bumps activeCodeThemeRevision when setActiveCodeThemes switches code themes (F7)', () => {
    const before = activeCodeThemeRevision();
    setActiveCodeThemes('github-light', 'tokyo-night');
    expect(activeCodeThemeRevision()).toBe(before + 1);
    setActiveCodeThemes('github-light', 'tokyo-night');
    expect(activeCodeThemeRevision()).toBe(before + 1);
    setActiveCodeThemes(undefined, undefined);
    expect(activeCodeThemeRevision()).toBe(before + 2);
  });

  it('exits safe mode without throwing when Electron contextBridge defines read-only __KIKI_SAFE_APPEARANCE__ (F2)', () => {
    Object.defineProperty(window, '__KIKI_SAFE_APPEARANCE__', {
      value: true,
      writable: false,
      configurable: false,
    });
    sessionStorage.clear();
    resetSafeAppearanceCache();

    expect(isSafeAppearanceMode()).toBe(true);
    expect(() => exitSafeAppearanceMode()).not.toThrow();
    expect(isSafeAppearanceMode()).toBe(false);

    resetSafeAppearanceCache();
    expect(isSafeAppearanceMode()).toBe(false);

    enterSafeAppearanceMode();
    expect(isSafeAppearanceMode()).toBe(true);
    expect(() => exitSafeAppearanceMode()).not.toThrow();
    expect(isSafeAppearanceMode()).toBe(false);
  });
});
