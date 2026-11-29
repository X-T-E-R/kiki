// @vitest-environment jsdom

/**
 * Space-scoped storage contract (isolation design §6.4): the wrapper's key
 * names, the desktop boot hand-off, the call sites that must route through it,
 * and a source scan that fails when a key joins the shared namespace without
 * being classified in the inventory.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { parseModelPickerMemory, useModelPickerMemory } from './modelPickerMemory';

import { loadPinnedLanes, savePinnedLanes } from '../components/settings/nbSearch/types';
import { readTimelineView, writeTimelineView } from '../components/message/messageViewMode';
import { writeBackgroundPrefs } from './skins/background';
import { readSkinPrefs, writeSkinPrefs } from './skins/store';
import {
  ACTIVE_SPACE_BOOT_GLOBAL,
  EXCLUDED_STORAGE_KEYS,
  GLOBAL_STORAGE_KEYS,
  MAIN_SPACE_HOME_ID,
  SPACE_SCOPED_KEY_PREFIXES,
  SPACE_SCOPED_STORAGE_KEYS,
  activeSpace,
  configureSpaceStorage,
  initializeSpaceStorage,
  parseActiveSpacePayload,
  spaceStorageKey,
  type SpaceBootHost,
} from './spaceStorage';
import { USAGE_FILTER_DEFAULTS, readStoredUsageFilters, writeStoredUsageFilters } from './usageV2';
import { readTopLevelThreads, writeTopLevelThreads } from './threadDisplayMemory';
import { isSpaceViewRoute, markSpaceViewRoute, readSpaceViewRoute, restoreSpaceViewAtBoot, writeSpaceViewRoute } from './spaceViewState';
import { adoptWindowId, configureWorkModes, writeWindowModeId } from './workModes';

// Matches the repo's other fs-driven GUI tests: vitest gives `import.meta.url`
// a file URL here, while `new URL(..., import.meta.url)` does not.
const REPO_ROOT = resolve(import.meta.dirname, '../../../..');

function clearInjectedSpace(): void {
  delete (window as unknown as Record<string, unknown>)[ACTIVE_SPACE_BOOT_GLOBAL];
}

afterEach(() => {
  configureSpaceStorage(null);
  clearInjectedSpace();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  vi.restoreAllMocks();
});

describe('space view memory', () => {
  it('remembers each space and connection independently, with page queries and hashes', () => {
    writeSpaceViewRoute('/s/session-a/tasks?filter=running#task');
    writeSpaceViewRoute('/s/remote', 'ssh:example.test');
    configureSpaceStorage({ homeId: 'space-b' });
    expect(readSpaceViewRoute()).toBeUndefined();
    writeSpaceViewRoute('/settings/ai?tab=defaults');
    expect(readSpaceViewRoute('ssh:example.test')).toBeUndefined();
    configureSpaceStorage(null);
    expect(readSpaceViewRoute()).toBe('/s/session-a/tasks?filter=running#task');
    expect(readSpaceViewRoute('ssh:example.test')).toBe('/s/remote');
  });

  it('replaces an inherited session URL before the target space boots and restores on return', () => {
    window.history.replaceState(null, '', '/s/session-a');
    writeSpaceViewRoute('/s/session-a');
    markSpaceViewRoute('/s/session-a');
    configureSpaceStorage({ homeId: 'space-b' });
    restoreSpaceViewAtBoot({ kind: 'tauri' });
    expect(window.location.pathname).toBe('/new');
    window.history.replaceState(null, '', '/usage?range=month');
    writeSpaceViewRoute('/usage?range=month');
    markSpaceViewRoute('/usage?range=month');
    configureSpaceStorage(null);
    restoreSpaceViewAtBoot({ kind: 'tauri' });
    expect(window.location.pathname).toBe('/s/session-a');
    configureSpaceStorage({ homeId: 'space-b' });
    restoreSpaceViewAtBoot({ kind: 'tauri' });
    expect(`${window.location.pathname}${window.location.search}`).toBe('/usage?range=month');
  });

  it('handles native switches and new windows without a GUI enterSpace call', () => {
    writeSpaceViewRoute('/board?workspace=example');
    window.history.replaceState(null, '', '/s/foreign');
    restoreSpaceViewAtBoot({ kind: 'tauri' });
    expect(`${window.location.pathname}${window.location.search}`).toBe('/board?workspace=example');
  });

  it('keeps same-space refresh and browser deep links intact', () => {
    writeSpaceViewRoute('/usage');
    markSpaceViewRoute('/usage');
    window.history.replaceState(null, '', '/s/explicit');
    restoreSpaceViewAtBoot({ kind: 'tauri' });
    expect(window.location.pathname).toBe('/s/explicit');
    configureSpaceStorage({ homeId: 'space-b' });
    restoreSpaceViewAtBoot({ kind: 'browser' });
    expect(window.location.pathname).toBe('/s/explicit');
    restoreSpaceViewAtBoot({ kind: 'vscode' });
    expect(window.location.pathname).toBe('/s/explicit');
  });

  it('keeps the existing space-scoped last-session preference until a page is remembered', () => {
    localStorage.setItem('kiki.lastSessionId', 'legacy-a');
    configureSpaceStorage({ homeId: 'space-b' });
    window.history.replaceState(null, '', '/s/legacy-a');
    restoreSpaceViewAtBoot({ kind: 'tauri' });
    expect(window.location.pathname).toBe('/new');
    configureSpaceStorage(null);
    restoreSpaceViewAtBoot({ kind: 'tauri' });
    expect(window.location.pathname).toBe('/s/legacy-a');
  });

  it.each(['/s/session-a', '/activity'])('preserves native notification activity from %s', (source) => {
    markSpaceViewRoute(source);
    configureSpaceStorage({ homeId: 'space-b' });
    writeSpaceViewRoute('/s/session-b');
    window.history.replaceState(null, '', '/activity');
    restoreSpaceViewAtBoot({ kind: 'tauri' });
    expect(window.location.pathname).toBe('/activity');
  });

  it('restores the target view when the source space was already on activity', () => {
    markSpaceViewRoute('/activity');
    configureSpaceStorage({ homeId: 'space-b' });
    writeSpaceViewRoute('/s/session-b');
    window.history.replaceState({ idx: 1, key: 'activity' }, '', '/activity');
    restoreSpaceViewAtBoot({ kind: 'tauri' });
    expect(window.location.pathname).toBe('/s/session-b');
  });

  it('ignores corrupt, external, unsupported and credential-bearing saved routes', () => {
    for (const value of ['invalid', 'null', '[]', '{"local":42}', '{"local":"/removed"}']) {
      localStorage.setItem('kiki.viewRoute', value);
      expect(readSpaceViewRoute()).toBeUndefined();
    }
    for (const route of ['/', '/removed', '//example.test/s/a', '/\\\\example.test/s/a', 'https://example.test/s/a', '/new?token=secret', '/new#token=secret', '/new?server=http://example.test']) {
      expect(isSpaceViewRoute(route), route).toBe(false);
    }
    expect(readSpaceViewRoute('__proto__')).toBeUndefined();
  });

  it('falls back safely when storage is unavailable', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
    window.history.replaceState(null, '', '/s/foreign');
    expect(() => writeSpaceViewRoute('/usage')).not.toThrow();
    expect(() => restoreSpaceViewAtBoot({ kind: 'tauri' })).not.toThrow();
    expect(window.location.pathname).toBe('/new');
  });
});

describe('a window opened into a mode', () => {
  afterEach(() => {
    configureWorkModes({ homeId: 'main' });
    adoptWindowId('w-default');
    writeWindowModeId('kiki');
  });

  it('starts on its own mode landing page on a home and window that have no view yet', () => {
    configureSpaceStorage({ homeId: 'space-b' });
    configureWorkModes({ homeId: 'space-b' });
    adoptWindowId('w-work-one');
    writeWindowModeId('work');
    window.history.replaceState(null, '', '/s/foreign');
    restoreSpaceViewAtBoot({ kind: 'tauri' });
    expect(window.location.pathname).toBe('/work');
  });

  it('keeps this window’s own saved route, and a second window of the same mode does not adopt it', () => {
    configureSpaceStorage({ homeId: 'space-b' });
    configureWorkModes({ homeId: 'space-b' });
    adoptWindowId('w-work-one');
    writeWindowModeId('work');
    writeSpaceViewRoute('/s/session-b/tasks?filter=running');
    window.history.replaceState(null, '', '/s/foreign');
    restoreSpaceViewAtBoot({ kind: 'tauri' });
    expect(`${window.location.pathname}${window.location.search}`).toBe('/s/session-b/tasks?filter=running');

    // A second window on this home is a separate window, with its own session
    // storage and none of the first one's route ownership.
    sessionStorage.clear();
    adoptWindowId('w-work-two');
    writeWindowModeId('work');
    window.history.replaceState(null, '', '/s/foreign');
    restoreSpaceViewAtBoot({ kind: 'tauri' });
    // It has no route of its own, so it lands on the mode rather than adopting
    // the first window's session.
    expect(window.location.pathname).toBe('/work');
  });

  it('still reaches the same home’s last session in a window that is not in a mode', () => {
    configureSpaceStorage({ homeId: 'space-b' });
    configureWorkModes({ homeId: 'space-b' });
    adoptWindowId('w-kiki-one');
    localStorage.setItem(spaceStorageKey('kiki.lastSessionId'), 'session-b');
    window.history.replaceState(null, '', '/s/foreign');
    restoreSpaceViewAtBoot({ kind: 'tauri' });
    expect(window.location.pathname).toBe('/s/session-b');
  });
});

describe('thread display memory', () => {
  it('persists top-level ids per connection and per space, including return to nesting', () => {
    writeTopLevelThreads('local', new Set(['thread']));
    writeTopLevelThreads('ssh:example.test', new Set(['remote-thread']));
    expect([...readTopLevelThreads('local')]).toEqual(['thread']);
    expect([...readTopLevelThreads('ssh:example.test')]).toEqual(['remote-thread']);
    configureSpaceStorage({ homeId: 'other' });
    expect([...readTopLevelThreads('local')]).toEqual([]);
    writeTopLevelThreads('local', new Set(['other-thread']));
    configureSpaceStorage(null);
    expect([...readTopLevelThreads('local')]).toEqual(['thread']);
    writeTopLevelThreads('local', new Set());
    expect([...readTopLevelThreads('local')]).toEqual([]);
    expect([...readTopLevelThreads('ssh:example.test')]).toEqual(['remote-thread']);
  });

  it('ignores malformed records and invalid ids', () => {
    for (const raw of ['invalid', 'null', '[]', '42']) {
      localStorage.setItem('kiki.sidebar.topLevelThreads', raw);
      expect([...readTopLevelThreads('local')]).toEqual([]);
    }
    localStorage.setItem('kiki.sidebar.topLevelThreads', '{"local":["thread",null,1,""]}');
    expect([...readTopLevelThreads('local')]).toEqual(['thread']);
    expect([...readTopLevelThreads('__proto__')]).toEqual([]);
  });
});

describe('active-space payload', () => {
  it('accepts an object or its JSON text', () => {
    expect(parseActiveSpacePayload({ homeId: 'acme', name: 'ACME', color: '#f00' })).toEqual({
      homeId: 'acme',
      name: 'ACME',
      color: '#f00',
      preset: undefined,
      isPrimary: undefined,
    });
    expect(parseActiveSpacePayload('{"homeId":"acme"}')).toEqual({
      homeId: 'acme',
      name: undefined,
      color: undefined,
      preset: undefined,
      isPrimary: undefined,
    });
  });

  it('reads the main space from its homeId or an explicit flag', () => {
    expect(parseActiveSpacePayload({ homeId: MAIN_SPACE_HOME_ID })).toMatchObject({ isPrimary: true });
    expect(parseActiveSpacePayload({ homeId: 'acme', isPrimary: true })).toMatchObject({ isPrimary: true });
  });

  it('degrades unknown payloads to the main space instead of inventing a namespace', () => {
    for (const raw of [null, undefined, 42, [], '', 'not json', {}, { homeId: '' }, { homeId: 7 }]) {
      expect(parseActiveSpacePayload(raw), JSON.stringify(raw)).toBeNull();
    }
  });
});

describe('space storage boot', () => {
  function tauriHost(payload: unknown): SpaceBootHost & { activeSpace: () => Promise<unknown> } {
    return { kind: 'tauri', activeSpace: () => Promise.resolve(payload) };
  }

  it('namespaces a subspace the desktop reports', async () => {
    await initializeSpaceStorage(tauriHost({ homeId: 'acme', name: 'ACME' }));
    expect(activeSpace()).toEqual({ homeId: 'acme', name: 'ACME', color: undefined, isPrimary: undefined });
    expect(spaceStorageKey('kiki.skin')).toBe('kiki.space.acme.kiki.skin');
  });

  it('keeps the original keys for the main space', async () => {
    await initializeSpaceStorage(tauriHost({ homeId: MAIN_SPACE_HOME_ID, name: 'Kiki' }));
    expect(activeSpace()).toBeNull();
    expect(spaceStorageKey('kiki.skin')).toBe('kiki.skin');
  });

  it('falls back to the main space when the desktop build has no space command yet', async () => {
    const failing: SpaceBootHost = { kind: 'tauri', activeSpace: () => Promise.reject(new Error('unknown command')) };
    await expect(initializeSpaceStorage(failing)).resolves.toBeNull();
    expect(spaceStorageKey('kiki.skin')).toBe('kiki.skin');
  });

  it('never namespaces a browser or VS Code host', async () => {
    await expect(initializeSpaceStorage({ kind: 'browser' })).resolves.toBeNull();
    await expect(initializeSpaceStorage({ kind: 'vscode' })).resolves.toBeNull();
    expect(spaceStorageKey('kiki.skin')).toBe('kiki.skin');
  });

  it('prefers a payload injected before the bundle ran over the command', async () => {
    (window as unknown as Record<string, unknown>)[ACTIVE_SPACE_BOOT_GLOBAL] = { homeId: 'injected' };
    const command = vi.fn(() => Promise.resolve({ homeId: 'from-command' }));
    const space = await initializeSpaceStorage({ kind: 'tauri', activeSpace: command });
    expect(space?.homeId).toBe('injected');
    expect(command).not.toHaveBeenCalled();
  });
});

describe('call sites route through the wrapper', () => {
  it('writes skin prefs, background, usage filters and pinned lanes into the namespace', () => {
    configureSpaceStorage({ homeId: 'acme' });

    writeSkinPrefs({ tweaks: { accent: '#0b6e87' } });
    expect(readSkinPrefs().tweaks.accent).toBe('#0b6e87');
    expect(localStorage.getItem('kiki.space.acme.kiki.skin')).toContain('#0b6e87');
    expect(localStorage.getItem('kiki.skin')).toBeNull();

    writeBackgroundPrefs({ light: null, dark: null, linked: true, assist: false });
    expect(localStorage.getItem('kiki.space.acme.kiki.background')).toContain('"assist":false');
    expect(localStorage.getItem('kiki.background')).toBeNull();

    const filters = { ...USAGE_FILTER_DEFAULTS, range: 'this_month' as const };
    writeStoredUsageFilters(filters);
    expect(readStoredUsageFilters()).toEqual(filters);
    expect(localStorage.getItem('kiki.space.acme.kiki.usage.filters.v2')).not.toBeNull();
    expect(localStorage.getItem('kiki.usage.filters.v2')).toBeNull();

    savePinnedLanes(['lane-a']);
    expect(loadPinnedLanes()).toEqual(['lane-a']);
    expect(localStorage.getItem('kiki.space.acme.kiki.nb_search.pinned_lanes')).toBe('["lane-a"]');
    expect(localStorage.getItem('kiki.nb_search.pinned_lanes')).toBeNull();
  });

  it('isolates timeline choices for the same session id across spaces', () => {
    writeTimelineView('shared-session-id', 'message');
    configureSpaceStorage({ homeId: 'acme' });
    expect(readTimelineView('shared-session-id', { delivery: 'reply' })).toBe('process');
    writeTimelineView('shared-session-id', 'process');
    expect(localStorage.getItem('kiki.space.acme.kiki.timelineView')).toContain('process');
    configureSpaceStorage(null);
    expect(readTimelineView('shared-session-id', { delivery: 'reply' })).toBe('message');
  });

  it('reads the same key the main space wrote before the switch', () => {
    writeSkinPrefs({ tweaks: { accent: '#123456' } });
    expect(localStorage.getItem('kiki.skin')).toContain('#123456');
    configureSpaceStorage({ homeId: 'acme' });
    expect(readSkinPrefs().tweaks.accent).toBeUndefined();
    expect(localStorage.getItem('kiki.space.acme.kiki.skin')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Source scan: the §6.4 inventory must cover what the sources actually do.
// ---------------------------------------------------------------------------

const SOURCE_ROOTS = ['apps/kiki-gui/src', 'packages/session-core/src'] as const;

/** Modules that own the storage mechanism itself. */
const WRAPPER_FILES = new Set<string>([
  'apps/kiki-gui/src/lib/spaceStorage.ts',
  'packages/session-core/src/storage/spaceStorage.ts',
  'packages/session-core/src/storage/index.ts',
]);

/**
 * Modules allowed to call `localStorage` directly, because every key they touch
 * is application-level (or deliberately outside the namespace). A module that
 * is not listed here must go through `spaceStorage` — that is what keeps a
 * newly added key from silently joining the shared namespace.
 */
const RAW_STORAGE_ALLOWLIST = new Set<string>([
  ...WRAPPER_FILES,
  // Mixed: global `kiki.settings` / `kiki.desktopPrefs` + space-scoped keys
  // through the wrapper.
  'packages/session-core/src/settings/settings.ts',
  // Global: `kiki.layout`.
  'packages/session-core/src/settings/layoutPrefs.ts',
  // Global: settings transfer package export/import.
  'packages/session-core/src/settings/settingsTransfer.ts',
  // Global: `kiki.terminalPanel.v1`.
  'packages/session-core/src/settings/terminalPrefs.ts',
  // Global: `kiki.locale`.
  'apps/kiki-gui/src/i18n/index.tsx',
  'apps/kiki-gui/src/lib/timelineLocate.ts',
  // Global: `kiki.previewPanelWidth`.
  'apps/kiki-gui/src/components/mediaPreview.tsx',
  // Global: `kiki.railMode`.
  'apps/kiki-gui/src/components/rail-variants/shell.tsx',
  // Global: `kiki.settingsLists` (sort / density / folded groups of the
  // settings lists; generic buckets, no space-scoped ids).
  'apps/kiki-gui/src/components/settings/list/listState.ts',
  // Excluded: `kiki.connection` (desktop connections never persist).
  'apps/kiki-gui/src/state/connectionConfig.ts',
  // Excluded: the mobile shell's `kiki.shell.managed` marker and the legacy
  // `kiki.peer.token` (session storage), both connection state, never a
  // space's data and never part of a settings export. The module only checks
  // and clears them; the token itself is held in document memory.
  'apps/kiki-gui/src/lib/appShell.ts',
  // Global: `kiki.spacePreferences.cache` (each space's cached preferences,
  // keyed by server + home inside the value) and `kiki.deviceId`.
  'apps/kiki-gui/src/lib/spaceAuthority.ts',
  // Mixed: global `kiki.firstRun` (one-time hints) + the space-scoped
  // `kiki.onboarding` mark through the wrapper.
  'packages/session-core/src/settings/onboarding.ts',
  // Global: `kiki.firstRun.autoExplained` (the once-per-device Auto mode
  // explanation on the first approval card).
  'apps/kiki-gui/src/components/Interactions.tsx',
  // Global: `kiki.settingsIaPrototype` (which settings nav layout this device uses).
  'apps/kiki-gui/src/lib/settingsIaPrototype.ts',
  // Excluded: `kiki.output-layer.results.v1`, whose physical key the module
  // itself suffixes with the active space (`<key>:<scopeKey>`).
  'apps/kiki-gui/src/components/output-layer/useOutputLayerClient.ts',
  // Reads the pre-space `kiki.output-layer.sessions.v1` once per boot to carry
  // a subspace's own earlier records forward; it never writes that plain key.
  'apps/kiki-gui/src/components/output-layer/outputLayerStore.ts',
  // Global: `kiki.sidebar.personaOrder`.
  'apps/kiki-gui/src/components/persona/SidebarPersonaSection.tsx',
  // Global: `kiki.panels.<group>` panel widths.
  'apps/kiki-gui/src/lib/panelLayoutStorage.ts',
  // Reads `kiki.space.*` skin backgrounds left by older builds; owns the
  // global skin background key.
  'apps/kiki-gui/src/lib/skins/background.ts',
  // Global: `kiki.conversationSeen.v2` (values keyed by space-qualified refs).
  'packages/session-core/src/settings/sessionReadState.ts',
  // Global: `kiki.conversationTriage.v1` (values keyed by space-qualified refs).
  'packages/session-core/src/settings/sessionTriage.ts',
  // Excluded: `kiki.mobile.assistant.v1`, keyed by space inside the value.
  'apps/kiki-gui/src/mobile/mobileAssistantStore.ts',
]);

const KEY_LITERAL = /kiki\.[A-Za-z0-9_.-]*/g;

/** A `/` after one of these starts a regex literal, not a division. */
const REGEX_PRECEDERS = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^']);

function lastSignificant(text: string): string | undefined {
  for (let i = text.length - 1; i >= 0; i -= 1) {
    const ch = text[i]!;
    if (ch !== ' ' && ch !== '\t' && ch !== '\n' && ch !== '\r') return ch;
  }
  return undefined;
}

/**
 * Drop comments before scanning: docblocks name keys and `localStorage` all the
 * time, and prose is not a call site. String and template contents are kept
 * verbatim, so a literal in code can never be hidden by this pass — the worst
 * case is a comment that survives and reads as a mention.
 */
function stripComments(source: string): string {
  let out = '';
  let quote: string | null = null;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (quote !== null) {
      out += ch;
      if (ch === '\\') {
        out += next ?? '';
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 1;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    if (ch === '/') {
      const previous = lastSignificant(out);
      if (previous === undefined || REGEX_PRECEDERS.has(previous)) {
        // Regex literal: `'` and `"` inside it are characters, not quotes.
        out += ch;
        let inClass = false;
        for (i += 1; i < source.length; i += 1) {
          const char = source[i]!;
          if (char === '\n') break;
          out += char;
          if (char === '\\') {
            out += source[i + 1] ?? '';
            i += 1;
          } else if (char === '[') inClass = true;
          else if (char === ']') inClass = false;
          else if (char === '/' && !inClass) break;
        }
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    out += ch;
  }
  return out;
}

function sourceFiles(root: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(full));
    else if (/\.tsx?$/.test(entry.name) && !/\.(test|integration|e2e)\.tsx?$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

function repoPath(full: string): string {
  return relative(REPO_ROOT, full).replaceAll('\\', '/');
}

interface ScannedSource {
  readonly path: string;
  /** Raw text: used for the `localStorage.` access pattern, which prose never has. */
  readonly source: string;
  /** Comment-free text: used for key literals and the mechanism's own calls. */
  readonly code: string;
}

function scannedSources(): readonly ScannedSource[] {
  return SOURCE_ROOTS.flatMap((root) =>
    sourceFiles(join(REPO_ROOT, root)).map((full) => {
      const source = readFileSync(full, 'utf8');
      return { path: repoPath(full), source, code: stripComments(source) };
    }),
  );
}

/** True when the module reads or writes `localStorage`, code rather than prose. */
function usesRawLocalStorage(file: ScannedSource): boolean {
  const withoutAvailabilityChecks = file.code.replaceAll(/\btypeof\s+localStorage\b(?!\s*(?:[.[]|\?\.|!(?!=)))/g, '');
  return /\blocalStorage\b/.test(withoutAvailabilityChecks);
}

function quotedKeyLiterals(code: string): string[] {
  const found: string[] = [];
  for (const match of code.matchAll(KEY_LITERAL)) {
    const before = code.slice(0, match.index).at(-1);
    if (before === "'" || before === '"' || before === '`') found.push(match[0]);
  }
  return found;
}

function isClassified(key: string): boolean {
  return (
    (SPACE_SCOPED_STORAGE_KEYS as readonly string[]).includes(key) ||
    (GLOBAL_STORAGE_KEYS as readonly string[]).includes(key) ||
    (EXCLUDED_STORAGE_KEYS as readonly string[]).includes(key) ||
    SPACE_SCOPED_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))
  );
}

function isSpaceScoped(key: string): boolean {
  return (
    (SPACE_SCOPED_STORAGE_KEYS as readonly string[]).includes(key) ||
    SPACE_SCOPED_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))
  );
}

describe('storage source scan', () => {
  const sources = scannedSources();

  it.each([
    ["typeof localStorage !== 'undefined'", false],
    ["// localStorage.getItem('kiki.drafts')\nspaceStorage.getItem('kiki.drafts')", false],
    ["localStorage.getItem('kiki.drafts')", true],
    ["typeof localStorage.getItem === 'function'", true],
    ["typeof localStorage['getItem'] === 'function'", true],
    ["typeof localStorage?.getItem === 'function'", true],
    ["typeof localStorage!.getItem === 'function'", true],
    ["typeof localStorage!['getItem'] === 'function'", true],
    ['const storage = localStorage', true],
    ["window.localStorage.getItem('kiki.drafts')", true],
    ["typeof localStorage !== 'undefined' && localStorage.getItem('kiki.drafts')", true],
  ])('detects raw storage use in %s', (source, expected) => {
    expect(usesRawLocalStorage({ path: 'example.ts', source, code: stripComments(source) })).toBe(expected);
  });

  it('has sources to scan', () => {
    expect(sources.length).toBeGreaterThan(100);
  });

  it('touches localStorage only in the wrapper and the listed application-level owners', () => {
    const offenders = sources
      .filter(usesRawLocalStorage)
      .map((file) => file.path)
      .filter((path) => !RAW_STORAGE_ALLOWLIST.has(path));
    expect(
      offenders,
      'route space-scoped keys through spaceStorage (lib/spaceStorage.ts) or list the module here with its application-level keys',
    ).toEqual([]);
  });

  it('classifies every kiki.* key a storage-touching module mentions', () => {
    const unclassified = new Set<string>();
    for (const file of sources) {
      if (WRAPPER_FILES.has(file.path)) continue;
      if (!usesRawLocalStorage(file) && !/\bspaceStorage\b/.test(file.code)) continue;
      for (const key of quotedKeyLiterals(file.code)) {
        if (!isClassified(key)) unclassified.add(`${file.path}: ${key}`);
      }
    }
    expect([...unclassified]).toEqual([]);
  });

  it('routes every space-scoped key of a storage-touching module through spaceStorage', () => {
    const offenders = sources
      .filter((file) => !WRAPPER_FILES.has(file.path))
      .filter((file) => usesRawLocalStorage(file) || /\bspaceStorage\b/.test(file.code))
      .filter((file) => quotedKeyLiterals(file.code).some(isSpaceScoped))
      .filter((file) => !/\bspaceStorage\./.test(file.code))
      .map((file) => file.path);
    expect(offenders).toEqual([]);
  });

  it('keeps every inventory entry present in the sources', () => {
    // Registry declarations in the wrapper itself do not count as usage: an
    // entry that no module actually uses is a stale entry.
    const used = sources.filter((file) => !WRAPPER_FILES.has(file.path));
    const allKeys = new Set(used.flatMap((file) => quotedKeyLiterals(file.code)));
    const allCode = used.map((file) => file.code).join('\n');
    const missing = [
      ...SPACE_SCOPED_STORAGE_KEYS,
      ...GLOBAL_STORAGE_KEYS,
      ...EXCLUDED_STORAGE_KEYS,
      ...SPACE_SCOPED_KEY_PREFIXES,
    ].filter((key) => !allKeys.has(key) && !allCode.includes(`${key}\${`));
    expect(missing).toEqual([]);
  });

  it('keeps at least one space-scoped owner using the wrapper', () => {
    const users = sources
      .filter((file) => /\bspaceStorage\./.test(file.code))
      .map((file) => file.path);
    expect(users).toEqual(
      expect.arrayContaining([
        'packages/session-core/src/composer/drafts.ts',
        'packages/session-core/src/settings/settings.ts',
        'apps/kiki-gui/src/lib/skins/store.ts',
      ]),
    );
  });
});

describe('model picker device memory', () => {
  it('keeps recent selections and count separate for each connection', async () => {
    configureSpaceStorage(null);
    const container = document.createElement('div');
    const root = createRoot(container);
    const views = new Map<string, ReturnType<typeof useModelPickerMemory>>();
    function Probe({ id }: { id: string }) { views.set(id, useModelPickerMemory({ connectionId: id, scopeId: 'home' })); return null; }
    try {
      await act(async () => { root.render([createElement(Probe, { key: 'a', id: 'a' }), createElement(Probe, { key: 'b', id: 'b' })]); });
      await act(async () => { views.get('a')!.record('provider/model'); views.get('a')!.setLimit(3); });
      expect(views.get('a')!.recent).toEqual(['provider/model']);
      expect(views.get('a')!.limit).toBe(3);
      expect(views.get('b')!.recent).toEqual([]);
      expect(views.get('b')!.limit).toBe(10);
    } finally { await act(async () => { root.unmount(); }); }
  });
  it('defaults to ten, bounds the preference, and retains only thirty unique nonempty ids', () => {
    expect(parseModelPickerMemory(null)).toEqual({ limit: 10, recent: [] });
    expect(parseModelPickerMemory('broken')).toEqual({ limit: 10, recent: [] });
    expect(parseModelPickerMemory(JSON.stringify({ limit: 0, recent: ['', 'a', 'a', 1, 'b'] }))).toEqual({ limit: 1, recent: ['a', 'b'] });
    const memory = parseModelPickerMemory(JSON.stringify({ limit: 99, recent: Array.from({ length: 40 }, (_, index) => `model-${index}`) }));
    expect(memory.limit).toBe(30);
    expect(memory.recent).toHaveLength(30);
  });
});
