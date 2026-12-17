import { clearAllCustomStyleLayers } from './styleLayers';

const SAFE_MODE_STORAGE_KEY = 'kiki.safeAppearance';
const SAFE_MODE_DISMISSED_KEY = 'kiki.safeAppearance.dismissed';
const listeners = new Set<() => void>();

declare global {
  interface Window {
    __KIKI_SAFE_APPEARANCE__?: boolean;
  }
}

let cachedSafeMode: boolean | null = null;
let hostSafeDismissed = false;

function readUrlSafeParam(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const params = new URLSearchParams(window.location.search);
    return params.get('safe-appearance') === '1' || params.get('safe-mode') === '1';
  } catch {
    return false;
  }
}

function readSessionFlag(key: string): boolean {
  if (typeof sessionStorage === 'undefined') return false;
  try {
    return sessionStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function isHostSafeDismissed(): boolean {
  return hostSafeDismissed || readSessionFlag(SAFE_MODE_DISMISSED_KEY);
}

function computeSafeAppearanceMode(): boolean {
  if (readSessionFlag(SAFE_MODE_STORAGE_KEY)) return true;
  if (readUrlSafeParam()) return true;
  if (typeof window !== 'undefined' && window.__KIKI_SAFE_APPEARANCE__ === true && !isHostSafeDismissed()) {
    return true;
  }
  if (typeof document !== 'undefined' && document.documentElement.dataset['kikiSafeAppearance'] === '1') {
    return true;
  }
  return false;
}

export function isSafeAppearanceMode(): boolean {
  if (cachedSafeMode === null) {
    cachedSafeMode = computeSafeAppearanceMode();
  }
  return cachedSafeMode;
}

function emit(): void {
  for (const listener of listeners) listener();
}

export function subscribeSafeAppearanceMode(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function enterSafeAppearanceMode(): void {
  cachedSafeMode = true;
  hostSafeDismissed = false;
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem(SAFE_MODE_DISMISSED_KEY);
      sessionStorage.setItem(SAFE_MODE_STORAGE_KEY, '1');
    }
  } catch {
    // Session storage unavailable; in-memory safe mode still applies.
  }
  if (typeof document !== 'undefined') {
    document.documentElement.dataset['kikiSafeAppearance'] = '1';
    delete document.documentElement.dataset['skin'];
    clearAllCustomStyleLayers(document);
  }
  emit();
}

export function exitSafeAppearanceMode(): void {
  cachedSafeMode = false;
  const hadHostFlag = typeof window !== 'undefined' && window.__KIKI_SAFE_APPEARANCE__ === true;
  if (hadHostFlag) {
    hostSafeDismissed = true;
  }
  if (typeof window !== 'undefined') {
    try {
      const url = new URL(window.location.href);
      let changed = false;
      if (url.searchParams.has('safe-appearance')) {
        url.searchParams.delete('safe-appearance');
        changed = true;
      }
      if (url.searchParams.has('safe-mode')) {
        url.searchParams.delete('safe-mode');
        changed = true;
      }
      if (changed && typeof window.history?.replaceState === 'function') {
        window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
      }
    } catch {
      // Ignore URL cleanup errors in non-standard environments.
    }
  }
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem(SAFE_MODE_STORAGE_KEY);
      if (hadHostFlag) {
        sessionStorage.setItem(SAFE_MODE_DISMISSED_KEY, '1');
      } else {
        sessionStorage.removeItem(SAFE_MODE_DISMISSED_KEY);
      }
    }
  } catch {
    // Ignore storage unavailability.
  }
  if (typeof document !== 'undefined') {
    delete document.documentElement.dataset['kikiSafeAppearance'];
  }
  emit();
}

export function toggleSafeAppearanceMode(): boolean {
  if (isSafeAppearanceMode()) {
    exitSafeAppearanceMode();
    return false;
  }
  enterSafeAppearanceMode();
  return true;
}

export function resetSafeAppearanceCache(): void {
  cachedSafeMode = null;
  hostSafeDismissed = false;
}

/**
 * Global keyboard shortcut (`Ctrl+Alt+Shift+0` / `Cmd+Opt+Shift+0`) so a user
 * whose custom CSS broke clicks or visibility can immediately escape to clean
 * defaults without losing saved styles.
 */
export function installSafeAppearanceShortcut(): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const onKeyDown = (event: KeyboardEvent) => {
    const primaryMod = event.ctrlKey || event.metaKey;
    if (!primaryMod || !event.altKey || !event.shiftKey) return;
    if (event.code !== 'Digit0' && event.key !== '0' && event.key !== ')') return;
    event.preventDefault();
    toggleSafeAppearanceMode();
  };
  window.addEventListener('keydown', onKeyDown, true);
  return () => {
    window.removeEventListener('keydown', onKeyDown, true);
  };
}
