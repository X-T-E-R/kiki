/**
 * Per-space `localStorage` namespacing for the desktop app (multi-home
 * isolation design §6.4).
 *
 * Desktop "switch" mode shows every space in one window, so all spaces share a
 * WebView data directory — and therefore one `localStorage`. Keys that point at
 * a space's own data (drafts, last session, skin, usage filters, …) are
 * rewritten to `kiki.space.<homeId>.<key>`; the main space keeps the original
 * key names, so an existing user's storage does not move, and CLI / browser
 * hosts never configure a space at all.
 *
 * This module is the mechanism only: it stays framework-free so session-core
 * modules can use it, and it is inert until someone configures a space. The
 * desktop boot contract that supplies the active space and the inventory of
 * namespaced keys live in `apps/kiki-gui/src/lib/spaceStorage.ts`.
 */

/** The space the wrapper resolves keys against. */
export interface ActiveSpace {
  readonly homeId: string;
  /** Display name, carried so callers can label the space without a second lookup. */
  readonly name?: string;
  readonly color?: string;
  readonly preset?: string;
  /** The main space keeps the original key names. */
  readonly isPrimary?: boolean;
}

/** Prefix of a namespaced key: `kiki.space.<homeId>.` + the original key. */
export const SPACE_STORAGE_PREFIX = 'kiki.space.';

let active: ActiveSpace | null = null;
const spaceChangeListeners = new Set<() => void>();

/**
 * Point the wrapper at `space`. `null`, an empty `homeId`, and the main space
 * (`isPrimary`) all restore the original key names; anything else namespaces
 * every key this module hands out.
 */
export function configureSpaceStorage(space: ActiveSpace | null): void {
  const next = space !== null && space.homeId !== '' && space.isPrimary !== true ? space : null;
  const changed = (active?.homeId ?? null) !== (next?.homeId ?? null);
  active = next;
  if (changed) {
    for (const listener of spaceChangeListeners) listener();
  }
}

/** Subscribe to active space-storage scope changes (e.g. desktop space switch). */
export function onDidChangeSpaceStorage(listener: () => void): () => void {
  spaceChangeListeners.add(listener);
  return () => { spaceChangeListeners.delete(listener); };
}

/** The configured space, or `null` while the main space (or a non-desktop host) is active. */
export function activeSpace(): ActiveSpace | null {
  return active;
}

/** The storage key `key` maps to for the active space. */
export function spaceStorageKey(key: string): string {
  return active === null ? key : `${SPACE_STORAGE_PREFIX}${active.homeId}.${key}`;
}

/** The storage operations a namespaced key needs. */
export interface SpaceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** The storage key `key` maps to for an explicit target home (`main` or empty uses unprefixed keys). */
export function spaceStorageKeyForHome(homeId: string | null | undefined, key: string): string {
  const trimmed = typeof homeId === 'string' ? homeId.trim() : '';
  return trimmed === '' || trimmed === 'main' ? key : `${SPACE_STORAGE_PREFIX}${trimmed}.${key}`;
}

/** Target-qualified `SpaceStorage` handle that never mutates the window's process-global `activeSpace()`. */
export function spaceStorageForHome(homeId: string | null | undefined): SpaceStorage {
  const trimmed = typeof homeId === 'string' ? homeId.trim() : '';
  const prefix = trimmed === '' || trimmed === 'main' ? '' : `${SPACE_STORAGE_PREFIX}${trimmed}.`;
  return {
    getItem: (key) => localStorage.getItem(`${prefix}${key}`),
    setItem: (key, value) => { localStorage.setItem(`${prefix}${key}`, value); },
    removeItem: (key) => { localStorage.removeItem(`${prefix}${key}`); },
  };
}

/** `localStorage` as the active space sees it — the drop-in for namespaced keys. */
export const spaceStorage: SpaceStorage & {
  capture(): SpaceStorage;
  forHome(homeId: string | null | undefined): SpaceStorage;
} = {
  capture: () => spaceStorageForHome(active === null ? null : active.homeId),
  forHome: (homeId) => spaceStorageForHome(homeId),
  getItem: (key) => localStorage.getItem(spaceStorageKey(key)),
  setItem: (key, value) => {
    localStorage.setItem(spaceStorageKey(key), value);
  },
  removeItem: (key) => {
    localStorage.removeItem(spaceStorageKey(key));
  },
};
