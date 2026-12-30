import { useEffect } from 'react';
import type { Locale } from '../../i18n';
import { prefersDark, type ResolvedTheme } from '../../lib/theme';

export interface PanelPresentation {
  readonly locale: Locale;
  readonly theme: ResolvedTheme;
  readonly tokens?: Record<string, string>;
}

const PRESENTATION_TOKEN_KEYS = [
  '--color-paper',
  '--color-panel',
  '--color-hairline',
  '--color-hairline-strong',
  '--color-ink',
  '--color-ink-soft',
  '--color-ink-faint',
  '--color-accent',
  '--color-accent-deep',
  '--color-on-accent',
  '--color-selected',
  '--color-selected-ink',
  '--color-success',
  '--color-danger',
] as const;

function readPresentationTokens(): Record<string, string> | undefined {
  if (typeof window === 'undefined' || typeof getComputedStyle !== 'function') return undefined;
  const styles = getComputedStyle(document.documentElement);
  const tokens: Record<string, string> = {};
  for (const key of PRESENTATION_TOKEN_KEYS) {
    const value = styles.getPropertyValue(key).trim();
    if (value !== '') tokens[key] = value;
  }
  return Object.keys(tokens).length > 0 ? tokens : undefined;
}

export function currentPresentation(locale: Locale): PanelPresentation {
  const theme = document.documentElement.dataset['theme'];
  return {
    locale,
    theme: theme === 'dark' || theme === 'light' ? theme : (prefersDark() ? 'dark' : 'light'),
    tokens: readPresentationTokens(),
  };
}

export function usePresentationChanges(onChange: () => void): void {
  useEffect(() => {
    if (typeof MutationObserver === 'undefined') return undefined;
    const observer = new MutationObserver(() => { onChange(); });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style', 'data-skin-rev'] });
    return () => { observer.disconnect(); };
  }, [onChange]);
}
