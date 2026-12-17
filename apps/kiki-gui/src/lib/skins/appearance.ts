/**
 * Appearance preferences that are not palette tokens: the motion level,
 * the face assistant prose is set in, and device-local reading / code sizes
 * and column width. Mirrored onto `<html>` as data attributes and CSS custom
 * properties so plain CSS can key on them — `data-kiki-motion` is read by
 * `styles/motion.css`, `data-kiki-prose` by `styles/skin.css`, and
 * `data-kiki-chat-width` / `--kiki-prose-font-size` / `--kiki-code-font-size`
 * by `index.css`.
 *
 * They live in the desktop settings store (not the skin prefs) because they
 * are per-device reading choices, not part of a shareable skin file.
 */

import {
  DEFAULT_CHAT_WIDTH,
  DEFAULT_CODE_FONT_SIZE,
  DEFAULT_PROSE_FONT_SIZE,
  DEFAULT_UI_ZOOM,
  normalizeChatWidth,
  normalizeCodeFontSize,
  normalizeProseFontSize,
  readSettings,
  writeSettings,
  type ChatWidthPreference,
  type CodeFontSizePx,
  type MotionPreference,
  type ProseFontPreference,
  type ProseFontSizePx,
  type UiZoomPercent,
} from '@kiki/session-core/settings';
import type { DynamicBackgroundConfig, SpacePreferenceValues } from '@kiki/protocol';

import { spacePreferenceEnabled, writeSpacePreferenceBatch } from '../spaceAuthority';
import {
  DEFAULT_BACKGROUND_PREFS,
  backgroundPrefsSnapshot,
  backgroundToSpaceValue,
  localMediaIdsOf,
  setUndoProtectedMediaIds,
  writeBackgroundPrefs,
  type BackgroundPrefs,
} from './background';
import { customCssSnapshot, writeCustomCssSnippets, type CustomCssSnippet } from './customCss';
import { dynamicBackdropSnapshot, writeDynamicBackdrop } from './dynamicBackdrop';
import {
  pluginAppearanceSelectionSnapshot,
  writePluginAppearanceSelection,
  type ActivePluginAppearanceSelection,
} from './pluginAppearances';
import {
  DEFAULT_SKIN_PREFS,
  skinPrefsSnapshot,
  skinPrefsToSpaceValues,
  writeSkinPrefs,
  type SkinPrefs,
} from './store';

export function appearanceSizeVariables(prefs: {
  readonly proseFontSize?: ProseFontSizePx;
  readonly codeFontSize?: CodeFontSizePx;
}): Record<string, string> {
  const vars: Record<string, string> = {};
  const proseSize = normalizeProseFontSize(prefs.proseFontSize);
  const codeSize = normalizeCodeFontSize(prefs.codeFontSize);
  if (proseSize !== DEFAULT_PROSE_FONT_SIZE) {
    vars['--kiki-prose-font-size'] = `${proseSize}px`;
  }
  if (codeSize !== DEFAULT_CODE_FONT_SIZE) {
    vars['--kiki-code-font-size'] = `${codeSize}px`;
  }
  return vars;
}

export function applyAppearanceAttributes(prefs: {
  readonly motion: MotionPreference;
  readonly proseFont: ProseFontPreference;
  readonly proseFontSize?: ProseFontSizePx;
  readonly codeFontSize?: CodeFontSizePx;
  readonly chatWidth?: ChatWidthPreference;
}): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const chatWidth = normalizeChatWidth(prefs.chatWidth);
  root.dataset['kikiMotion'] = prefs.motion;
  root.dataset['kikiProse'] = prefs.proseFont;
  root.dataset['kikiChatWidth'] = chatWidth;
  // Never keep font-size overrides inline on <html>; they live in the `tweaks` style layer.
  root.style.removeProperty('--kiki-prose-font-size');
  root.style.removeProperty('--kiki-code-font-size');
}

/** Every appearance choice the Appearance page owns, as one snapshot. */
export interface AppearanceSnapshot {
  readonly theme: ReturnType<typeof readSettings>['theme'];
  readonly motion: MotionPreference;
  readonly proseFont: ProseFontPreference;
  readonly uiZoom: UiZoomPercent;
  readonly proseFontSize: ProseFontSizePx;
  readonly codeFontSize: CodeFontSizePx;
  readonly chatWidth: ChatWidthPreference;
  readonly skin: SkinPrefs;
  readonly background: BackgroundPrefs;
  readonly customCss?: readonly CustomCssSnippet[];
  readonly dynamicBackdrop?: DynamicBackgroundConfig | null;
  readonly pluginAppearance?: ActivePluginAppearanceSelection | null;
}

export const DEFAULT_APPEARANCE: AppearanceSnapshot = {
  theme: 'system',
  motion: 'system',
  proseFont: 'sans',
  uiZoom: DEFAULT_UI_ZOOM,
  proseFontSize: DEFAULT_PROSE_FONT_SIZE,
  codeFontSize: DEFAULT_CODE_FONT_SIZE,
  chatWidth: DEFAULT_CHAT_WIDTH,
  skin: DEFAULT_SKIN_PREFS,
  background: DEFAULT_BACKGROUND_PREFS,
  customCss: [],
  dynamicBackdrop: null,
  pluginAppearance: null,
};

export function readAppearance(): AppearanceSnapshot {
  const settings = readSettings();
  return {
    theme: settings.theme,
    motion: settings.motion,
    proseFont: settings.proseFont,
    uiZoom: settings.uiZoom,
    proseFontSize: settings.proseFontSize,
    codeFontSize: settings.codeFontSize,
    chatWidth: settings.chatWidth,
    skin: skinPrefsSnapshot(),
    background: backgroundPrefsSnapshot(),
    customCss: customCssSnapshot(),
    dynamicBackdrop: dynamicBackdropSnapshot(),
    pluginAppearance: pluginAppearanceSelectionSnapshot(),
  };
}

/**
 * True when nothing on the Appearance page has been customized. Light / dark
 * is a basic preference (onboarding asks for it) and has its own one-click
 * control, so it does not count as a customization here.
 */
export function isDefaultAppearance(snapshot: AppearanceSnapshot): boolean {
  const hasEnabledCss = (snapshot.customCss ?? []).some((item) => item.enabled && item.css.trim().length > 0);
  return snapshot.motion === DEFAULT_APPEARANCE.motion
    && snapshot.proseFont === DEFAULT_APPEARANCE.proseFont
    && snapshot.uiZoom === DEFAULT_APPEARANCE.uiZoom
    && snapshot.proseFontSize === DEFAULT_APPEARANCE.proseFontSize
    && snapshot.codeFontSize === DEFAULT_APPEARANCE.codeFontSize
    && snapshot.chatWidth === DEFAULT_APPEARANCE.chatWidth
    && JSON.stringify(snapshot.skin) === JSON.stringify(DEFAULT_APPEARANCE.skin)
    && snapshot.background.light === null && snapshot.background.dark === null
    && !hasEnabledCss
    && (snapshot.dynamicBackdrop ?? null) === null
    && (snapshot.pluginAppearance ?? null) === null;
}

/**
 * "Restore defaults": every customization back to the default, the theme
 * choice kept as it is.
 */
export function defaultAppearanceFor(current: AppearanceSnapshot): AppearanceSnapshot {
  return { ...DEFAULT_APPEARANCE, theme: current.theme };
}

/** Write a whole snapshot back — used by "Restore defaults" and its undo. */
export function writeAppearance(
  snapshot: AppearanceSnapshot,
  options?: { readonly protectUndoFrom?: AppearanceSnapshot | null },
): void {
  if (options?.protectUndoFrom !== undefined) {
    setUndoProtectedMediaIds(
      options.protectUndoFrom === null ? [] : localMediaIdsOf(options.protectUndoFrom.background),
    );
  }
  if (spacePreferenceEnabled()) {
    const portableBackground = backgroundToSpaceValue(snapshot.background);
    const batch: Partial<SpacePreferenceValues> = {
      theme: snapshot.theme,
      proseFont: snapshot.proseFont,
      ...skinPrefsToSpaceValues(snapshot.skin, true),
      ...(portableBackground !== null ? { background: portableBackground } : {}),
    };
    void writeSpacePreferenceBatch(batch);
    writeSettings({
      motion: snapshot.motion,
      uiZoom: snapshot.uiZoom,
      proseFontSize: snapshot.proseFontSize,
      codeFontSize: snapshot.codeFontSize,
      chatWidth: snapshot.chatWidth,
    });
    if (portableBackground === null) {
      writeBackgroundPrefs(snapshot.background);
    }
  } else {
    writeSettings({
      theme: snapshot.theme,
      motion: snapshot.motion,
      proseFont: snapshot.proseFont,
      uiZoom: snapshot.uiZoom,
      proseFontSize: snapshot.proseFontSize,
      codeFontSize: snapshot.codeFontSize,
      chatWidth: snapshot.chatWidth,
    });
    writeSkinPrefs(snapshot.skin);
    writeBackgroundPrefs(snapshot.background);
  }
  if (snapshot.customCss !== undefined) {
    writeCustomCssSnippets(snapshot.customCss);
  }
  if (snapshot.dynamicBackdrop !== undefined) {
    writeDynamicBackdrop(snapshot.dynamicBackdrop);
  }
  if (snapshot.pluginAppearance !== undefined) {
    writePluginAppearanceSelection(snapshot.pluginAppearance);
  }
}
