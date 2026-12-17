/**
 * The skin contract: which CSS variable each semantic token drives, and how a
 * resolved skin gets onto the document.
 *
 * Layering. `index.css` owns the base palette (`@theme` for light,
 * `[data-theme='dark']` for dark) — that is the shell owner's territory and a
 * skin never edits it. A skin is applied one level above, as inline custom
 * properties on `<html>`, which win over both stylesheet layers by
 * specificity and disappear the moment the skin is cleared. The consequence
 * worth knowing: applying a skin is a pure DOM write with no stylesheet
 * rebuild, so a preview is instant and revert is exact.
 *
 * Every token maps to variables that already exist in `index.css`. Adding a
 * token here without a consumer is dead weight; a consumer reading a color
 * that is not in this table cannot be reskinned.
 */

import type { SkinColorToken, SkinFile, SkinFontToken, SkinVariant } from '@kiki/protocol';

import type { ResolvedTheme } from '../theme';
import { setStyleLayerVariables } from './styleLayers';

/**
 * Token → CSS variables. Several tokens drive more than one variable because
 * Streamdown's shadcn properties mirror the kiki palette (`--color-background`
 * and friends) and must move with it or its code blocks desync.
 */
export const COLOR_TOKEN_VARIABLES: Readonly<Record<SkinColorToken, readonly string[]>> = {
  canvas: ['--color-canvas'],
  paper: ['--color-paper', '--color-muted', '--color-sidebar'],
  panel: ['--color-panel', '--color-background'],
  hairline: ['--color-hairline', '--color-border', '--color-input'],
  hairlineStrong: ['--color-hairline-strong'],
  ink: ['--color-ink', '--color-foreground'],
  inkSoft: ['--color-ink-soft', '--color-muted-foreground'],
  inkFaint: ['--color-ink-faint'],
  accent: ['--color-accent', '--color-primary'],
  accentDeep: ['--color-accent-deep'],
  accentSoft: ['--color-accent-soft'],
  accentInk: ['--color-accent-ink'],
  onAccent: ['--color-on-accent', '--color-primary-foreground'],
  sectionInk: ['--color-section-ink'],
  selected: ['--color-selected'],
  selectedInk: ['--color-selected-ink'],
  attention: ['--color-attention'],
  attentionSoft: ['--color-attention-soft'],
  amberInk: ['--color-amber-ink'],
  amberCard: ['--color-amber-card'],
  amberRule: ['--color-amber-rule'],
  success: ['--color-success'],
  danger: ['--color-danger'],
  onDanger: ['--color-on-danger'],
  bubbleUser: ['--color-bubble-user'],
  bubblePeer: ['--color-bubble-peer'],
  scrollbar: ['--color-scrollbar'],
  scrollbarHover: ['--color-scrollbar-hover'],
  termScrollbar: ['--color-term-scrollbar'],
  shell: ['--color-shell'],
  shellInk: ['--color-shell-ink'],
  shellInkStrong: ['--color-shell-ink-strong'],
  shellInkSoft: ['--color-shell-ink-soft'],
  shellDanger: ['--color-shell-danger'],
  shellHairline: ['--color-shell-hairline'],
  shellHover: ['--color-shell-hover'],
  shadowInk: [], // handled separately: consumers want an `r g b` triplet
};

export const FONT_TOKEN_VARIABLES: Readonly<Record<SkinFontToken, readonly string[]>> = {
  display: ['--font-display'],
  sans: ['--font-sans'],
  mono: ['--font-mono'],
};

/** `#rgb` / `#rrggbb` → `"r g b"`, the form `rgb(var(--x) / a)` consumers need. */
export function hexToRgbTriplet(hex: string): string | null {
  const body = hex.replace('#', '');
  const full = body.length === 3 ? body.split('').map((c) => `${c}${c}`).join('') : body;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) return null;
  const parts = [0, 2, 4].map((index) => Number.parseInt(full.slice(index, index + 2), 16));
  return parts.join(' ');
}

/**
 * A skin's effective variant for a resolved theme. A dark-only skin returns
 * null for light: the caller keeps the base palette rather than inventing an
 * inverted variant the author never approved.
 */
export function variantFor(skin: SkinFile, theme: ResolvedTheme): SkinVariant | null {
  return skin.variants[theme] ?? null;
}

/** Themes a skin actually declares, in display order. */
export function declaredVariants(skin: SkinFile): readonly ResolvedTheme[] {
  const list: ResolvedTheme[] = [];
  if (skin.variants.light !== undefined) list.push('light');
  if (skin.variants.dark !== undefined) list.push('dark');
  return list;
}

/** Accent-as-text for a skin or tweak that moved the accent; see below. */
export const ACCENT_INK_MIX = 'color-mix(in oklab, var(--color-accent) 72%, var(--color-ink))';

/**
 * What a skin that leaves the focal roles out gets. Each reads a token the
 * skin already set, so contrast follows the skin's own checked values:
 * headings are inkSoft, "needs you" is accentInk (both AA by the built-in
 * test), and the selected wash is a light tint of the accent over panel.
 */
export const FOCAL_FALLBACKS: Readonly<Partial<Record<SkinColorToken, string>>> = {
  sectionInk: 'var(--color-ink-soft)',
  selected: 'color-mix(in oklab, var(--color-accent) 12%, var(--color-panel))',
  selectedInk: 'var(--color-accent-ink)',
  attention: 'var(--color-accent-ink)',
  attentionSoft: 'var(--color-accent-soft)',
  bubblePeer: 'color-mix(in oklab, var(--color-bubble-user) 35%, var(--color-paper))',
};

/** Local per-token overrides from the settings editor, applied over the skin. */
export interface SkinTweaks {
  readonly accent?: string;
  readonly fontSans?: string;
  readonly fontMono?: string;
  /** A typed family for assistant replies; wins over the serif / sans choice. */
  readonly fontProse?: string;
  readonly radius?: number;
  readonly spacing?: number;
}

export function splitSkinVariables(
  variant: SkinVariant | null,
  tweaks: SkinTweaks = {},
): { readonly themeVars: Record<string, string>; readonly tweakVars: Record<string, string> } {
  const themeVars: Record<string, string> = {};
  const tweakVars: Record<string, string> = {};

  for (const [token, value] of Object.entries(variant?.colors ?? {})) {
    if (typeof value !== 'string') continue;
    if (token === 'shadowInk') {
      const triplet = hexToRgbTriplet(value);
      if (triplet !== null) themeVars['--kiki-shadow-ink'] = triplet;
      continue;
    }
    for (const variable of COLOR_TOKEN_VARIABLES[token as SkinColorToken] ?? []) {
      themeVars[variable] = value;
    }
  }

  for (const [token, value] of Object.entries(variant?.fonts ?? {})) {
    if (typeof value !== 'string') continue;
    for (const variable of FONT_TOKEN_VARIABLES[token as SkinFontToken] ?? []) {
      themeVars[variable] = value;
    }
  }

  if (variant?.colors?.accent !== undefined && variant.colors.accentInk === undefined) {
    themeVars['--color-accent-ink'] = ACCENT_INK_MIX;
  }

  if (variant?.colors !== undefined && Object.keys(variant.colors).length > 0) {
    for (const [token, value] of Object.entries(FOCAL_FALLBACKS)) {
      if (variant.colors[token as SkinColorToken] === undefined) {
        for (const variable of COLOR_TOKEN_VARIABLES[token as SkinColorToken]) themeVars[variable] = value;
      }
    }
  }

  const shape = variant?.shape;
  if (shape?.radius !== undefined) themeVars['--kiki-sheet-radius'] = `${shape.radius}px`;
  if (shape?.stageGap !== undefined) themeVars['--kiki-stage-gap'] = `${shape.stageGap}px`;
  if (shape?.spacing !== undefined) themeVars['--spacing'] = `${shape.spacing}rem`;

  if (tweaks.accent !== undefined) {
    for (const variable of COLOR_TOKEN_VARIABLES.accent) tweakVars[variable] = tweaks.accent;
    tweakVars['--color-accent-deep'] = `color-mix(in oklab, ${tweaks.accent} 78%, black)`;
    tweakVars['--color-accent-soft'] = `color-mix(in oklab, ${tweaks.accent} 14%, var(--color-panel))`;
    tweakVars['--color-accent-ink'] = ACCENT_INK_MIX;
  }
  if (tweaks.fontSans !== undefined) tweakVars['--font-sans'] = tweaks.fontSans;
  if (tweaks.fontMono !== undefined) tweakVars['--font-mono'] = tweaks.fontMono;
  if (tweaks.fontProse !== undefined) tweakVars['--kiki-prose-user'] = tweaks.fontProse;
  if (tweaks.radius !== undefined) tweakVars['--kiki-sheet-radius'] = `${tweaks.radius}px`;
  if (tweaks.spacing !== undefined) tweakVars['--spacing'] = `${tweaks.spacing}rem`;

  return { themeVars, tweakVars };
}

/**
 * Flatten a variant plus the user's tweaks into the CSS custom properties to
 * write. Returned as a plain record so tests can assert the contract without a
 * DOM, and so the settings export can reuse the same resolution.
 */
export function variantToCssVariables(
  variant: SkinVariant | null,
  tweaks: SkinTweaks = {},
): Record<string, string> {
  const { themeVars, tweakVars } = splitSkinVariables(variant, tweaks);
  return { ...themeVars, ...tweakVars };
}

/** Every variable this module can write — the exact set to clear on revert. */
export function allSkinVariables(): readonly string[] {
  return [
    ...Object.values(COLOR_TOKEN_VARIABLES).flat(),
    ...Object.values(FONT_TOKEN_VARIABLES).flat(),
    '--kiki-shadow-ink',
    '--kiki-prose-user',
    '--kiki-sheet-radius',
    '--kiki-stage-gap',
    '--spacing',
    '--color-accent-deep',
    '--color-accent-soft',
    '--color-accent-ink',
  ];
}

/**
 * Write a resolved skin into the `theme` style layer (never inline on `<html>`)
 * so user custom CSS can override every token with normal specificity. When a
 * unit test passes a plain mock element without `ownerDocument`, falls back to
 * setting properties directly on `element.style`.
 */
export function applySkinVariables(
  element: {
    readonly ownerDocument?: Document | null;
    readonly style: { setProperty(name: string, value: string): void; removeProperty(name: string): void };
  },
  variables: Record<string, string>,
): void {
  for (const variable of allSkinVariables()) element.style.removeProperty(variable);
  const doc = element.ownerDocument;
  if (doc !== undefined && doc !== null && doc.head !== null) {
    setStyleLayerVariables('theme', variables, doc);
    return;
  }
  for (const [variable, value] of Object.entries(variables)) {
    element.style.setProperty(variable, value);
  }
}

export function applyLayeredSkinVariables(
  doc: Document,
  themeVars: Record<string, string>,
  tweakVars: Record<string, string>,
): void {
  for (const variable of allSkinVariables()) {
    doc.documentElement.style.removeProperty(variable);
  }
  setStyleLayerVariables('theme', themeVars, doc);
  setStyleLayerVariables('tweaks', tweakVars, doc);
}
