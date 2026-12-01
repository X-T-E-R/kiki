// @vitest-environment jsdom

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { initialInputModality, installInputModality } from './inputModality';

const SRC = resolve(import.meta.dirname, '..');

function mediaView(matches: Record<string, boolean>): Pick<Window, 'matchMedia'> {
  return { matchMedia: (query: string) => ({ matches: matches[query] === true }) as MediaQueryList };
}

function pointer(type: 'pointerdown' | 'pointermove', pointerType: string): Event {
  return Object.assign(new Event(type), { pointerType });
}

describe('input modality', () => {
  let uninstall: (() => void) | undefined;
  afterEach(() => {
    uninstall?.();
    uninstall = undefined;
  });

  it('starts as touch only when every pointer is coarse', () => {
    expect(initialInputModality(mediaView({ '(pointer: coarse)': true }))).toBe('touch');
    // A touchscreen laptop: coarse primary pointer, but a touchpad or mouse is present.
    expect(initialInputModality(mediaView({ '(pointer: coarse)': true, '(any-pointer: fine)': true }))).toBe('mouse');
    expect(initialInputModality(mediaView({ '(any-pointer: fine)': true }))).toBe('mouse');
    expect(initialInputModality(undefined)).toBe('mouse');
  });

  it('follows the last pointer once one is used', () => {
    uninstall = installInputModality(document);
    document.dispatchEvent(pointer('pointerdown', 'touch'));
    expect(document.documentElement.dataset['input']).toBe('touch');
    document.dispatchEvent(pointer('pointermove', 'mouse'));
    expect(document.documentElement.dataset['input']).toBe('mouse');
  });
});

describe('touch sizing follows the hand, not the device', () => {
  const stylesheets = (() => {
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (name.endsWith('.css')) found.push(full);
      }
    };
    walk(SRC);
    return found;
  })();
  const stripCss = (text: string) => text.replaceAll(/\/\*[\s\S]*?\*\//g, '');
  const css = stripCss(readFileSync(join(SRC, 'index.css'), 'utf8'));
  const normalize = (text: string) => text.replaceAll(/\s+/g, '');

  it('declares the input variants on <html data-input>', () => {
    // Tailwind's built-in `pointer-coarse:` is `@media (pointer: coarse)`, which a
    // touchscreen laptop matches under its mouse. Losing these (an upstream sync
    // rewriting index.css, say) puts touch-sized targets and stuck-open hover
    // reveals back under the mouse.
    const flat = normalize(css);
    for (const declaration of [
      "@custom-varianttouch-input(&:where([data-input='touch']*));",
      "@custom-variantpointer-coarse(&:where([data-input='touch']*));",
      "@custom-variantmouse-input(&:where(:root:not([data-input='touch'])*));",
      '@custom-variantdevice-coarse(@media(pointer:coarse));',
    ]) {
      expect(flat).toContain(declaration);
    }
  });

  it('keeps device pointer queries in stylesheets to the reviewed device facts', () => {
    // Software-keyboard viewport height, iOS input zoom and phone layout are facts
    // about the device. Sizing or revealing a control for a finger uses
    // `pointer-coarse:` / `touch-input:` / `mouse-input:` instead.
    const queries = stylesheets.flatMap((file) =>
      [...stripCss(readFileSync(file, 'utf8')).matchAll(/@media[^{;]*/g)]
        .map((match) => normalize(match[0]))
        .filter((query) => /pointer:|hover:/.test(query))
        .map((query) => `${relative(SRC, file).replaceAll('\\', '/')} ${query}`),
    );
    expect(queries.toSorted()).toEqual([
      // Code-block tools become a header strip on touch-only devices and phones.
      'components/markdown/markdown.css @media(pointer:coarse)and(not(any-pointer:fine)),(max-width:639px)',
      // Software-keyboard viewport height and the iOS 16px input floor.
      'index.css @media(pointer:coarse)',
      // Hero scrollbar gutter and transcript reading size: device layout, so a tap
      // on a touchscreen laptop does not reflow the page.
      'index.css @media(pointer:coarse)',
      'index.css @media(pointer:coarse)',
      // `device-coarse:` variant declaration.
      'index.css @media(pointer:coarse))',
      // Phone layout block and the `phone:` variant declaration.
      'index.css @media(pointer:coarse)and(max-width:639px)',
      // Compact hero around the software keyboard and on short phone viewports.
      'index.css @media(pointer:coarse)and(max-width:639px)and(max-height:600px)',
      'index.css @media(pointer:coarse)and(max-width:767px)',
      'index.css @media(pointer:coarse)and(max-width:639px))',
    ].toSorted());
  });

  it('keeps device pointer queries in scripts to their reviewed owners', () => {
    const allowed = new Set([
      'lib/inputModality.ts',
      'lib/layoutHooks.ts',
      'mobile/mobileShellRoute.ts',
      'mobile/useSoftKeyboardOpen.ts',
    ]);
    const offenders: string[] = [];
    const deviceCoarseMisuse: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) {
          walk(full);
          continue;
        }
        if (!/\.tsx?$/.test(name) || /\.test\.tsx?$/.test(name)) continue;
        const file = relative(SRC, full).replaceAll('\\', '/');
        const code = readFileSync(full, 'utf8').replaceAll(/\/\*[\s\S]*?\*\//g, '').replaceAll(/^\s*\/\/.*$/gm, '');
        // Both `matchMedia('(pointer: coarse)')` and compact Tailwind arbitrary
        // variants such as `[@media(hover:none)]:`.
        if (!allowed.has(file) && /\((?:any-)?pointer:\s*(?:coarse|fine)\)|\(hover:\s*(?:none|hover)\)/.test(code)) offenders.push(file);
        // `device-coarse:` is for the keyboard viewport, the iOS 16px floor and a
        // cursor that mirrors a device-based JS click policy, never for sizing.
        for (const match of code.matchAll(/device-coarse:([^\s'"`]+)/g)) {
          if (!/^(?:(?:min-)?h-\[var\(--kiki-visual-height|text-\[(?:16px|length:max\(16px)|cursor-)/.test(match[1] ?? '')) {
            deviceCoarseMisuse.push(`${file}: ${match[0]}`);
          }
        }
      }
    };
    walk(SRC);
    expect(offenders, 'read <html data-input> via touch-input:/mouse-input: instead of a device media query').toEqual([]);
    expect(deviceCoarseMisuse, 'size and reveal with pointer-coarse:/touch-input:/mouse-input:').toEqual([]);
  });
});
