/**
 * Desktop space-namespaced storage (multi-home isolation design §6.4).
 *
 * Desktop "switch" mode keeps one desktop process and one window for every
 * space, so all spaces share a WebView data directory — and therefore one
 * `localStorage`. Keys that point at a space's own data are rewritten by
 * `spaceStorage` to `kiki.space.<homeId>.<key>`; the main space keeps the
 * original key names, so an existing user's storage does not move, and CLI /
 * browser hosts never configure a space at all.
 *
 * The mechanism lives in `@kiki/session-core/storage` (session-core modules
 * use it and must not depend on the GUI). This module owns the desktop boot
 * contract that supplies the active space, plus the inventory of keys that are
 * namespaced, application-level, or neither.
 *
 * Boot contract — the desktop entry must resolve the space before any app
 * module reads a namespaced key, in one of two ways:
 *
 *   1. Expose the `desktop_active_space` command returning
 *      `{ homeId, name, color, isPrimary, path, ... }`; `initializeSpaceStorage`
 *      awaits it during boot, before the app graph loads.
 *   2. Or inject the same payload before the app bundle runs, e.g. a Tauri
 *      `initialization_script`:
 *      `window.__KIKI_ACTIVE_SPACE__ = { homeId, name, color, isPrimary }`.
 *
 * `initializeSpaceStorage(host)` reads (2) first and falls back to (1). An
 * absent payload, an unreadable one, and the main space all resolve to `null`,
 * which means "keep the original key names" — i.e. exactly the pre-space
 * behavior (CLI, `kiki web`, and desktop builds without space support). The
 * desktop entry names the main space `homeId: 'main'` (also accepted as an
 * explicit `isPrimary: true`); every other homeId is namespaced.
 */

import { isDesktopHostKind } from '../host/host';
import {
  configureSpaceStorage,
  activeSpace,
  type ActiveSpace,
} from '@kiki/session-core/storage';

export * from '@kiki/session-core/storage';

/** Read another home's last-view without rebinding this window's namespace. */
export function readHomeStorageItem(homeId: string, key: string): string | null {
  const namespaced = homeId === 'main' ? key : `kiki.space.${homeId}.${key}`;
  try { return localStorage.getItem(namespaced); } catch { return null; }
}

/** Global the desktop entry may write before the app bundle runs. */
export const ACTIVE_SPACE_BOOT_GLOBAL = '__KIKI_ACTIVE_SPACE__';

/** Per-window sessionStorage mirror read synchronously by `public/theme-boot.js`. */
export const ACTIVE_SPACE_BOOT_SESSION_KEY = 'kiki.activeSpace.boot';

export function persistWindowBootSpace(space: Pick<ActiveSpace, 'homeId' | 'isPrimary'> | null): void {
  if (typeof sessionStorage === 'undefined') return;
  try {
    if (space === null || space.isPrimary === true || space.homeId === 'main') {
      sessionStorage.setItem(
        ACTIVE_SPACE_BOOT_SESSION_KEY,
        JSON.stringify({ homeId: 'main', isPrimary: true }),
      );
      return;
    }
    sessionStorage.setItem(
      ACTIVE_SPACE_BOOT_SESSION_KEY,
      JSON.stringify({ homeId: space.homeId, isPrimary: false }),
    );
  } catch {
    // sessionStorage is optional; __KIKI_ACTIVE_SPACE__ and host IPC still run.
  }
}

/** The desktop entry's homeId for the main space, which keeps the original
 *  key names. A subspace never carries this id. */
export const MAIN_SPACE_HOME_ID = 'main';

/** The part of the host adapter the space boot needs. */
export interface SpaceBootHost {
  readonly kind: 'browser' | 'tauri' | 'electron' | 'vscode';
  /** Raw active-space payload from the desktop entry; validated here. */
  readonly activeSpace?: () => Promise<unknown>;
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * Validate the active-space descriptor the desktop entry supplies (as an
 * object or its JSON text). Anything unrecognized — an older build, a
 * truncated payload — reads as `null`, the main space, so a broken hand-off
 * degrades to the pre-space key names instead of inventing a namespace.
 */
export function parseActiveSpacePayload(raw: unknown): ActiveSpace | null {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return null;
    }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const homeId = stringField(record, 'homeId');
  if (homeId === undefined) return null;
  return {
    homeId,
    name: stringField(record, 'name'),
    color: stringField(record, 'color'),
    preset: stringField(record, 'preset'),
    isPrimary: record['isPrimary'] === true || homeId === MAIN_SPACE_HOME_ID ? true : undefined,
  };
}

/** The payload injected into this document before the app bundle ran, if any. */
export function injectedActiveSpace(): ActiveSpace | null {
  if (typeof window === 'undefined') return null;
  return parseActiveSpacePayload(
    (window as unknown as Record<string, unknown>)[ACTIVE_SPACE_BOOT_GLOBAL],
  );
}

/**
 * Resolve the active space and point `spaceStorage` at it. The app graph must
 * load only after this resolves: a module that reads a namespaced key at
 * module scope (e.g. the skin pack cache) would otherwise read it from the
 * main space's namespace.
 *
 * Returns the namespaced space, or `null` for the main space / a non-desktop
 * host. Never throws: a desktop build without the space command yet simply
 * keeps the original key names.
 */
export async function initializeSpaceStorage(
  host: SpaceBootHost | null,
): Promise<ActiveSpace | null> {
  const injected = injectedActiveSpace();
  if (injected !== null) {
    configureSpaceStorage(injected);
    persistWindowBootSpace(injected);
    return activeSpace();
  }
  if (host !== null && isDesktopHostKind(host.kind) && host.activeSpace !== undefined) {
    try {
      const fromHost = parseActiveSpacePayload(await host.activeSpace());
      if (fromHost !== null) {
        configureSpaceStorage(fromHost);
        persistWindowBootSpace(fromHost);
        return activeSpace();
      }
    } catch {
      // The desktop build has no `desktop_active_space` command yet.
    }
  }
  configureSpaceStorage(null);
  persistWindowBootSpace(null);
  return null;
}

/**
 * The §6.4 inventory. `spaceStorage.test.ts` scans the sources
 * (`apps/kiki-gui/src` + `packages/session-core/src`) against these lists, so a
 * key that joins a shared namespace without being classified here, or a new
 * `localStorage` call outside the namespacing wrapper, fails a test instead of
 * silently leaking state across spaces.
 */

/** Keys that point at the active space's own data. */
export const SPACE_SCOPED_STORAGE_KEYS = [
  'kiki.modelPicker',
  'kiki.lastSessionId',
  'kiki.viewRoute',
  'kiki.drafts',
  'kiki.unconfirmedSubmissions',
  'kiki.composerStates',
  'kiki.newSessionDraft',
  'kiki.sessionSeen.v1',
  'kiki.completionObserved.v1',
  'kiki.annotationOverrides',
  'kiki.restartRequired',
  'kiki.onboarding',
  'kiki.skin',
  'kiki.skin.boot',
  'kiki.skin.cache',
  'kiki.skin.packCache',
  'kiki.background',
  'kiki.usage.filters.v2',
  'kiki.nb_search.pinned_lanes',
  'kiki.sidebar.workspaceGroups',
  'kiki.sidebar.topLevelThreads',
  'kiki.timelineView',
  // Per-session output-layer view state (preset / view mode), keyed inside the
  // value by session id. A home's sessions are its own, so the map is too.
  'kiki.output-layer.sessions.v1',
  // The work mode a window opens in. Space-scoped because a home's modes are
  // its own; the window dimension lives inside the stored value, not the key.
  'kiki.windowMode',
] as const;

/** Key families whose suffix varies per workspace (`kiki.draft.new.<scopeId>`). */
export const SPACE_SCOPED_KEY_PREFIXES = ['kiki.draft.new.'] as const;

/** Application-level preferences that stay shared across spaces. */
export const GLOBAL_STORAGE_KEYS = [
  'kiki.locale',
  'kiki.viewRouteOwner',
  'kiki.navHistory.v1',
  'kiki.navScopeHandoff.v1',
  'kiki.settings',
  'kiki.layout',
  'kiki.desktopPrefs',
  'kiki.previewPanelWidth',
  'kiki.terminalPanel.v1',
  // Device-level rail mode (standard / cockpit); not in §6.4 because it selects UI, not
  // a space's data. Classified here so the scan stays exhaustive.
  'kiki.railMode',
  // Device-level settings-list layout (sort / density / folded groups). It
  // selects UI over generic buckets, never a space's own ids, so it stays
  // shared across spaces (`components/settings/list/listState.ts`).
  'kiki.settingsLists',
  // The device's cached copy of each space's preferences, keyed inside the
  // value by server + home (`lib/spaceAuthority.ts`). The server stays the
  // authority, so the key itself is device-level.
  'kiki.spacePreferences.cache',
  // This device's own id, sent once when a space that has never carried
  // preferences is told which client its earlier look came from.
  'kiki.deviceId',
  // One-time first-run hints this device has already had (the tour line, the
  // notification question; `@kiki/session-core/settings` onboarding.ts). They
  // teach the app, not a home's data: opening a subspace must not repeat them.
  'kiki.firstRun',
  // The once-per-device "this is Auto mode" line on the first approval card
  // (`components/Interactions.tsx`); same reason as `kiki.firstRun`.
  'kiki.firstRun.autoExplained',
  // Which settings navigation layout (`lib/settingsIaPrototype.ts`) this device
  // shows. It selects UI over generic buckets, never a home's own ids.
  'kiki.settingsIaPrototype',
  // Device-level conversation read cursors and triage marks
  // (`@kiki/session-core/settings` sessionReadState.ts / sessionTriage.ts);
  // their keys inside the value are already space-qualified conversation refs.
  'kiki.conversationSeen.v2',
  'kiki.conversationTriage.v1',
  // Resizable panel widths (`lib/panelLayoutStorage.ts`): a device layout over
  // generic panel group ids, never a home's own ids.
  'kiki.panels.',
  // Sidebar persona order (`components/persona/SidebarPersonaSection.tsx`);
  // device-level UI ordering, stored globally like the rest of the sidebar.
  'kiki.sidebar.personaOrder',
] as const;

/** `kiki.*` names that are deliberately neither of the above. */
export const EXCLUDED_STORAGE_KEYS = [
  // Desktop connections never persist (`persist: false`), so this key only ever
  // holds a browser direct-connect choice; the desktop token stays in memory.
  'kiki.connection',
  // This window's own id (`lib/workModes.ts`) and active-space pre-paint hint
  // (`lib/spaceStorage.ts` + `public/theme-boot.js`). Both live in per-window
  // session storage, so they are outside localStorage space scoping by design.
  'kiki.windowId',
  'kiki.activeSpace.boot',
  // Output-layer results (`lib/outputLayerClient.ts`) cache what a server
  // derived, and `components/output-layer/useOutputLayerClient.ts` already
  // rewrites the physical key to `<key>:<scopeKey>` from the active space, so
  // the value cannot cross homes. It is listed here instead of space-scoped
  // because `spaceStorage` must not prefix it a second time.
  'kiki.output-layer.results.v1',
  // The mobile app shell's connection markers (`lib/appShell.ts`). Like
  // `kiki.connection` they belong to how this device reaches a server, not to
  // a home or the app's preferences: `kiki.shell.managed` says the stored
  // connection was put there by the shell, and `kiki.peer.token` is a legacy
  // session-storage token the app now only deletes. Neither is space-scoped,
  // and neither may travel in a settings export — the second is a credential.
  'kiki.shell.managed',
  'kiki.peer.token',
  // One-shot reload guard (`main.tsx`) in session storage for a stale Vite
  // preload; it lives for one tab and is not a preference.
  'kiki.vite-preload-reloaded',
  // The `kiki.space.` namespace prefix itself, matched while scanning for a
  // skin background stored by an older space (`lib/skins/background.ts`).
  'kiki.space.',
  // Phone view: this tab chose the desktop workbench over the mobile shell
  // (`mobile/mobileShellRoute.ts`, session storage), a per-tab view choice.
  'kiki.mobile.preferDesktop',
  // Phone view: the device's last bound assistant chat per space
  // (`mobile/mobileAssistantStore.ts`); its value is keyed by space inside.
  'kiki.mobile.assistant.v1',
] as const;
