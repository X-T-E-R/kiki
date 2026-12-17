/**
 * Skin selection state: which skin is active, the user's per-token tweaks, and
 * any user skin files fetched from the connected server.
 *
 * Where a skin comes from depends on the host, and the two cases are genuinely
 * different:
 *
 *   - Built-in skins ship in the bundle and work on every host, offline, with
 *     no server. They are the only skins a browser tab has before it connects.
 *   - User skin files live in `<KIKI_HOME>/themes/` on the machine that runs
 *     kap-server, and arrive over the read-only REST surface. For a desktop
 *     install that directory is the user's own; for a browser pointed at a
 *     remote server it is the *server operator's* directory. That is the
 *     honest model — the browser has no filesystem — and the settings UI says
 *     which server the list came from.
 *
 * A selection is stored as `{ source, id }` so a user skin that disappears
 * (server offline, file deleted) degrades to the base palette instead of
 * silently resolving to a different skin with the same name.
 */

import { parseSkinFile, type SkinFile, type SpacePreferenceValues } from '@kiki/protocol';

import {
  spaceAuthoritySnapshot,
  spacePreferenceEnabled,
  spacePreferenceValue,
  subscribeSpaceAuthority,
  writeSpacePreferenceBatch,
} from '../spaceAuthority';
import type { SkinTweaks } from './apply';
import { DEFAULT_SKIN_ID, RETIRED_BUILTIN_SKIN_IDS, findBuiltinSkin } from './builtin';
import { isPluginAppearanceCatalogSettled, pluginAppearancesCatalog } from './pluginAppearances';
import { onDidChangeSpaceStorage, spaceStorage } from '../spaceStorage';

/**
 * `user` covers everything the server's `/skins` route lists: skin files in
 * the themes folder and themes contributed by enabled plugins (id
 * `<plugin>:<theme>`). `pack` is the colors of an installed appearance pack.
 */
export type SkinSource = 'builtin' | 'user' | 'pack';

/** Ids a selection may carry: a file stem, or a plugin skin's `<plugin>:<theme>`. */
const SELECTION_ID = /^[a-z0-9][a-z0-9_-]{0,63}$|^[a-z0-9][a-z0-9._-]{0,63}:[a-z0-9][a-z0-9_-]{0,63}$/;

export interface SkinSelection {
  readonly source: SkinSource;
  readonly id: string;
}

export interface SkinPrefs {
  readonly selection: SkinSelection;
  readonly tweaks: SkinTweaks;
}

export const DEFAULT_SKIN_PREFS: SkinPrefs = {
  selection: { source: 'builtin', id: DEFAULT_SKIN_ID },
  tweaks: {},
};

const STORAGE_KEY = 'kiki.skin';

const HEX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const FONT_STACK = /^[\p{L}\p{N}\u4E00-\u9FFF '",\-_. ]{1,200}$/u;

/** Re-validate stored prefs: localStorage is user-writable and survives downgrades. */
export function normalizeSkinPrefs(raw: unknown): SkinPrefs {
  if (typeof raw !== 'object' || raw === null) return DEFAULT_SKIN_PREFS;
  const source = raw as { selection?: unknown; tweaks?: unknown };
  const rawSelection = source.selection as { source?: unknown; id?: unknown } | undefined;
  const selection: SkinSelection =
    typeof rawSelection?.id === 'string'
    && SELECTION_ID.test(rawSelection.id)
    && (rawSelection.source === 'builtin' || rawSelection.source === 'user' || rawSelection.source === 'pack')
      ? { source: rawSelection.source, id: rawSelection.id }
      : DEFAULT_SKIN_PREFS.selection;

  const rawTweaks = (source.tweaks ?? {}) as Record<string, unknown>;
  const tweaks: SkinTweaks = {
    ...(typeof rawTweaks['accent'] === 'string' && HEX.test(rawTweaks['accent'])
      ? { accent: rawTweaks['accent'] }
      : {}),
    ...(typeof rawTweaks['fontSans'] === 'string' && FONT_STACK.test(rawTweaks['fontSans'])
      ? { fontSans: rawTweaks['fontSans'] }
      : {}),
    ...(typeof rawTweaks['fontMono'] === 'string' && FONT_STACK.test(rawTweaks['fontMono'])
      ? { fontMono: rawTweaks['fontMono'] }
      : {}),
    ...(typeof rawTweaks['fontProse'] === 'string' && FONT_STACK.test(rawTweaks['fontProse'])
      ? { fontProse: rawTweaks['fontProse'] }
      : {}),
    ...(typeof rawTweaks['radius'] === 'number'
    && rawTweaks['radius'] >= 0
    && rawTweaks['radius'] <= 28
      ? { radius: rawTweaks['radius'] }
      : {}),
    ...(typeof rawTweaks['spacing'] === 'number'
    && rawTweaks['spacing'] >= 0.19
    && rawTweaks['spacing'] <= 0.33
      ? { spacing: rawTweaks['spacing'] }
      : {}),
  };

  return { selection: migrateSelection(selection), tweaks };
}

/**
 * A retired built-in becomes Paper / Inkstone. The user's
 * tweaks are kept: they chose an accent or a radius, not the retired palette.
 */
function migrateSelection(selection: SkinSelection): SkinSelection {
  return selection.source === 'builtin' && RETIRED_BUILTIN_SKIN_IDS.has(selection.id)
    ? DEFAULT_SKIN_PREFS.selection
    : selection;
}

export function readSkinPrefs(): SkinPrefs {
  try {
    const raw = spaceStorage.getItem(STORAGE_KEY);
    return raw === null ? DEFAULT_SKIN_PREFS : normalizeSkinPrefs(JSON.parse(raw));
  } catch {
    return DEFAULT_SKIN_PREFS;
  }
}

// ---------------------------------------------------------------------------
// Space authority: a space can carry its own skin selection and tweaks. When
// it does, those decide what the document shows and every edit is a space
// change; the key below stays this device's own copy for spaces without one.
// ---------------------------------------------------------------------------

/**
 * The stylesheet's `--spacing` is a rem step while the protocol carries the
 * density as a multiple of it, so the default density (0.25rem) is 1 on the
 * wire. The editor offers 0.88 / 1 / 1.16, but a space can carry the entire
 * protocol range 0.5–2. Its 0.125–0.5rem step renders directly in CSS; the older
 * device/file normalizer keeps its own narrower range.
 */
const SPACING_BASE_REM = 0.25;

function normalizeSpaceSkinPrefs(raw: SkinPrefs): SkinPrefs {
  const normalized = normalizeSkinPrefs(raw);
  const spacing = raw.tweaks.spacing;
  if (spacing === undefined || !Number.isFinite(spacing) || spacing < 0.5 * SPACING_BASE_REM || spacing > 2 * SPACING_BASE_REM) return normalized;
  return { ...normalized, tweaks: { ...normalized.tweaks, spacing } };
}

function tweaksFromSpace(tweaks: SpacePreferenceValues['tweaks']): SkinTweaks {
  return {
    ...(tweaks.accent === undefined ? {} : { accent: tweaks.accent }),
    ...(tweaks.fontSans === undefined ? {} : { fontSans: tweaks.fontSans }),
    ...(tweaks.fontMono === undefined ? {} : { fontMono: tweaks.fontMono }),
    ...(tweaks.fontProse === undefined ? {} : { fontProse: tweaks.fontProse }),
    ...(tweaks.radius === undefined ? {} : { radius: tweaks.radius }),
    ...(tweaks.spacing === undefined ? {} : { spacing: tweaks.spacing * SPACING_BASE_REM }),
  };
}

function tweaksToSpace(tweaks: SkinTweaks): SpacePreferenceValues['tweaks'] {
  return {
    ...(tweaks.accent === undefined ? {} : { accent: tweaks.accent }),
    ...(tweaks.fontSans === undefined ? {} : { fontSans: tweaks.fontSans }),
    ...(tweaks.fontMono === undefined ? {} : { fontMono: tweaks.fontMono }),
    ...(tweaks.fontProse === undefined ? {} : { fontProse: tweaks.fontProse }),
    ...(tweaks.radius === undefined ? {} : { radius: tweaks.radius }),
    ...(tweaks.spacing === undefined ? {} : { spacing: Number((tweaks.spacing / SPACING_BASE_REM).toFixed(4)) }),
  };
}

/** The wire form of this device's tweaks, for the one-time import (§6.2). */
export { tweaksToSpace as spaceTweaksOf };

/** The space's own selection and tweaks, or `undefined` when it has none. */
export function spaceSkinPrefs(): SkinPrefs | undefined {
  const selection = spacePreferenceValue('skin');
  if (selection === undefined) return undefined;
  return normalizeSpaceSkinPrefs({ selection, tweaks: tweaksFromSpace(spacePreferenceValue('tweaks') ?? {}) });
}

// Memoized against the authority state so `useSyncExternalStore` sees one
// stable object per change instead of a fresh one per read.
let spaceSource: unknown;
let spaceValue: SkinPrefs | undefined;
let spaceValueReady = false;

function spaceSkinPrefsMemo(): SkinPrefs | undefined {
  const authority = spaceAuthoritySnapshot();
  if (!spaceValueReady || spaceSource !== authority) {
    spaceSource = authority;
    spaceValue = spaceSkinPrefs();
    spaceValueReady = true;
  }
  return spaceValue;
}

// Pub/sub so the settings editor's live preview, the document sync loop, and
// any other reader move together without prop drilling through the app.
const listeners = new Set<() => void>();
let snapshotCache: SkinPrefs | undefined;

export function subscribeSkinPrefs(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * The *stored* prefs. Identity is stable across reads and only changes when
 * the stored value actually changes — `useSyncExternalStore` compares by
 * identity, so handing back a fresh object per read is an infinite render
 * loop. The transient preview deliberately does NOT move this snapshot.
 */
export function skinPrefsSnapshot(): SkinPrefs {
  const fromSpace = spaceSkinPrefsMemo();
  if (fromSpace !== undefined) {
    snapshotCache = fromSpace;
    return fromSpace;
  }
  snapshotCache ??= readSkinPrefs();
  return snapshotCache;
}

/** Stable snapshot for SSR/first render — never a fresh object per read. */
export function skinPrefsServerSnapshot(): SkinPrefs {
  return DEFAULT_SKIN_PREFS;
}

function notify(): void {
  for (const listener of listeners) listener();
}

/** Replace the stored snapshot only when it differs, then notify. */
function publishStored(next: SkinPrefs): void {
  if (JSON.stringify(next) === JSON.stringify(snapshotCache)) {
    notify();
    return;
  }
  snapshotCache = next;
  notify();
}

export function skinPrefsToSpaceValues(
  prefs: SkinPrefs,
  includeTweaks = true,
): Pick<SpacePreferenceValues, 'skin'> & Partial<Pick<SpacePreferenceValues, 'tweaks'>> {
  return {
    skin: prefs.selection,
    ...(includeTweaks ? { tweaks: tweaksToSpace(prefs.tweaks) } : {}),
  };
}

export function writeSkinPrefs(patch: Partial<SkinPrefs>): void {
  const raw = { ...skinPrefsSnapshot(), ...patch };
  const next = spacePreferenceEnabled() ? normalizeSpaceSkinPrefs(raw) : normalizeSkinPrefs(raw);
  // Keep the local paint cache warm immediately when selecting a loaded user
  // skin, so an immediate reload after selection never waits on `/skins`.
  if (next.selection.source === 'user') {
    const live = userSkins.find((skin) => skin.id === next.selection.id);
    if (live !== undefined) {
      selectedCache = live;
      selectedCacheLoaded = true;
      writeSelectedCache(live);
    }
  }
  // A space that carries its own preferences owns them: the edit is a space
  // change, and the device key is left alone so it keeps meaning "this machine".
  if (spacePreferenceEnabled()) {
    const batch: Partial<SpacePreferenceValues> = {};
    if (patch.selection !== undefined) batch.skin = next.selection;
    if (patch.tweaks !== undefined) batch.tweaks = tweaksToSpace(next.tweaks);
    if (Object.keys(batch).length > 0) void writeSpacePreferenceBatch(batch);
    return;
  }
  try {
    spaceStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage is a convenience; the in-memory selection still applies.
  }
  publishStored(next);
}

// The space's values can arrive after the first paint and change under a draft;
// either way the document re-applies through the same subscriber set.
subscribeSpaceAuthority(() => {
  snapshotCache = undefined;
  notify();
});

/**
 * Unsaved preview state. The settings editor writes here on every keystroke so
 * the whole app repaints live, and either commits it to storage or drops it.
 * Kept out of localStorage on purpose: a half-finished tweak must not survive
 * a reload, or a user who dislikes their own experiment cannot escape it.
 */
let preview: SkinPrefs | null = null;

export function setSkinPreview(next: SkinPrefs | null): void {
  const changed = JSON.stringify(next) !== JSON.stringify(preview);
  preview = next;
  // Only the document-level sync cares; the stored snapshot stays put so a
  // preview does not re-render (and re-trigger) the editor that set it.
  if (changed) notify();
}

export function skinPreview(): SkinPrefs | null {
  return preview;
}

/** What the document should currently show: the preview if any, else storage. */
export function effectiveSkinPrefs(): SkinPrefs {
  return preview ?? skinPrefsSnapshot();
}

// ---------------------------------------------------------------------------
// User skin catalog, populated from the server's read-only themes REST.
// ---------------------------------------------------------------------------

/**
 * Last-known copy of the *selected* user skin, kept in localStorage.
 *
 * Without it, a user skin cannot paint until the catalog request comes back,
 * so every reload flashes the default palette first — exactly the flash the
 * pre-paint theme script in index.html exists to prevent. The cache is a
 * render aid only: the file on disk stays authoritative, and a fetch that
 * returns something different immediately replaces it.
 */
const SELECTED_CACHE_KEY = 'kiki.skin.cache';

function readSelectedCache(): SkinFile | null {
  try {
    const raw = spaceStorage.getItem(SELECTED_CACHE_KEY);
    if (raw === null) return null;
    const parsed = parseSkinFile(JSON.parse(raw), undefined, { allowNamespacedId: true });
    return parsed.skin;
  } catch {
    return null;
  }
}

function writeSelectedCache(skin: SkinFile | null): void {
  try {
    if (skin === null) spaceStorage.removeItem(SELECTED_CACHE_KEY);
    else spaceStorage.setItem(SELECTED_CACHE_KEY, JSON.stringify(skin));
  } catch {
    // Cache is optional; the catalog fetch still applies the skin.
  }
}

export interface SkinCatalogSettleOptions {
  readonly allDetails?: boolean;
  readonly listedIds?: readonly string[];
  readonly queriedIds?: readonly string[];
}

let userSkins: readonly SkinFile[] = [];
let userSkinsDirectory: string | null = null;
let userSkinsSettled = false;
let allUserSkinsSettled = false;
let listedUserSkinIds: Set<string> | null = null;
let settledUserSkinIds = new Set<string>();
let selectedCache: SkinFile | null = null;
let selectedCacheLoaded = false;

export function isSkinSelectionSettled(selection: SkinSelection): boolean {
  if (selection.source === 'builtin') return true;
  if (selection.source === 'user') {
    if (!userSkinsSettled) return false;
    if (allUserSkinsSettled) return true;
    if (listedUserSkinIds !== null && !listedUserSkinIds.has(selection.id)) return true;
    return settledUserSkinIds.has(selection.id);
  }
  if (selection.source === 'pack') {
    if (selection.id.includes(':')) {
      return isPluginAppearanceCatalogSettled();
    }
    if (!packSkinsSettled) return false;
    if (allPackSkinsSettled) return true;
    if (listedPackSkinIds !== null && !listedPackSkinIds.has(selection.id)) return true;
    return settledPackSkinIds.has(selection.id);
  }
  return settledPackSkinIds.has(selection.id);
}

function skinIdsOf(skins: readonly SkinFile[]): string[] {
  return skins.map((skin) => skin.id).filter((id): id is string => typeof id === 'string' && id !== '');
}

export function setUserSkins(
  skins: readonly SkinFile[],
  directory: string | null,
  options?: SkinCatalogSettleOptions,
): void {
  const fullCatalog = options === undefined || options.allDetails === true;
  const previousSettled = userSkinsSettled;
  const previousAllSettled = allUserSkinsSettled;
  const previousSettledSize = settledUserSkinIds.size;

  let nextSkins: readonly SkinFile[];
  if (fullCatalog) {
    nextSkins = skins;
    allUserSkinsSettled = true;
    listedUserSkinIds = new Set(skinIdsOf(skins));
    settledUserSkinIds = new Set(skinIdsOf(skins));
  } else {
    if (options.listedIds !== undefined) {
      listedUserSkinIds = new Set(options.listedIds);
    }
    const queried = new Set(options.queriedIds ?? skinIdsOf(skins));
    for (const id of queried) settledUserSkinIds.add(id);
    const byId = new Map<string, SkinFile>();
    for (const existing of userSkins) {
      if (typeof existing.id !== 'string' || existing.id === '') continue;
      if (queried.has(existing.id)) continue;
      if (listedUserSkinIds !== null && !listedUserSkinIds.has(existing.id)) continue;
      byId.set(existing.id, existing);
    }
    for (const fresh of skins) {
      if (typeof fresh.id === 'string' && fresh.id !== '') byId.set(fresh.id, fresh);
    }
    nextSkins = [...byId.values()];
  }

  const changed =
    !previousSettled
    || fullCatalog !== previousAllSettled
    || settledUserSkinIds.size !== previousSettledSize
    || directory !== userSkinsDirectory
    || JSON.stringify(nextSkins) !== JSON.stringify(userSkins);
  userSkins = nextSkins;
  userSkinsDirectory = directory;
  userSkinsSettled = true;

  // Refresh the paint cache only once the active user skin's own existence/detail
  // is settled, so a list-only pre-hydration pass never wipes `kiki.skin.cache`.
  const selection = effectiveSkinPrefs().selection;
  if (selection.source === 'user' && isSkinSelectionSettled(selection)) {
    const live = nextSkins.find((skin) => skin.id === selection.id) ?? null;
    selectedCache = live;
    selectedCacheLoaded = true;
    writeSelectedCache(live);
  }
  if (changed) notify();
}

export function getUserSkins(): readonly SkinFile[] {
  return userSkins;
}

export function getUserSkinsDirectory(): string | null {
  return userSkinsDirectory;
}

export function isUserSkinsSettled(): boolean {
  const selection = effectiveSkinPrefs().selection;
  if (selection.source === 'user') return isSkinSelectionSettled(selection);
  return userSkinsSettled;
}

/**
 * Colors of installed appearance packs, as skins. A pack selection is applied
 * by the pack controller, which also sets the pack's background; this list
 * only lets the palette resolve on the first frame and after a theme flip.
 */
let packSkins: readonly SkinFile[] = [];
let packSkinsLoaded = false;
let packSkinsSettled = false;
let allPackSkinsSettled = false;
let listedPackSkinIds: Set<string> | null = null;
let settledPackSkinIds = new Set<string>();
const PACK_SKIN_CACHE_KEY = 'kiki.skin.packCache';

function readPackSkinCache(): readonly SkinFile[] {
  try {
    const raw = spaceStorage.getItem(PACK_SKIN_CACHE_KEY);
    if (raw === null) return [];
    const list = JSON.parse(raw) as unknown;
    return Array.isArray(list)
      ? list
        .map((entry) => parseSkinFile(entry, undefined, { allowNamespacedId: true }).skin)
        .filter((skin): skin is SkinFile => skin !== null)
      : [];
  } catch {
    return [];
  }
}

function ensurePackSkinsLoaded(): readonly SkinFile[] {
  if (!packSkinsLoaded) {
    packSkins = readPackSkinCache();
    packSkinsLoaded = true;
  }
  return packSkins;
}

export function setPackSkins(
  skins: readonly SkinFile[],
  options?: SkinCatalogSettleOptions,
): void {
  const current = ensurePackSkinsLoaded();
  const fullCatalog = options === undefined || options.allDetails === true;
  const previousSettled = packSkinsSettled;
  const previousAllSettled = allPackSkinsSettled;
  const previousSettledSize = settledPackSkinIds.size;

  let nextSkins: readonly SkinFile[];
  if (fullCatalog) {
    nextSkins = skins;
    allPackSkinsSettled = true;
    listedPackSkinIds = new Set(skinIdsOf(skins));
    settledPackSkinIds = new Set(skinIdsOf(skins));
  } else {
    if (options.listedIds !== undefined) {
      listedPackSkinIds = new Set(options.listedIds);
    }
    const queried = new Set(options.queriedIds ?? skinIdsOf(skins));
    for (const id of queried) settledPackSkinIds.add(id);
    const byId = new Map<string, SkinFile>();
    for (const existing of current) {
      if (typeof existing.id !== 'string' || existing.id === '') continue;
      if (queried.has(existing.id)) continue;
      if (listedPackSkinIds !== null && !listedPackSkinIds.has(existing.id)) continue;
      byId.set(existing.id, existing);
    }
    for (const fresh of skins) {
      if (typeof fresh.id === 'string' && fresh.id !== '') byId.set(fresh.id, fresh);
    }
    nextSkins = [...byId.values()];
  }

  const changed =
    !previousSettled
    || fullCatalog !== previousAllSettled
    || settledPackSkinIds.size !== previousSettledSize
    || JSON.stringify(nextSkins) !== JSON.stringify(current);
  packSkins = nextSkins;
  packSkinsLoaded = true;
  packSkinsSettled = true;
  try {
    spaceStorage.setItem(PACK_SKIN_CACHE_KEY, JSON.stringify(nextSkins));
  } catch {
    // Cache is optional.
  }
  if (changed) notify();
}

export function isPackSkinsSettled(): boolean {
  const selection = effectiveSkinPrefs().selection;
  if (selection.source === 'pack') return isSkinSelectionSettled(selection);
  return packSkinsSettled;
}

/** Drop the cached copy of the selected user skin (test teardown). */
export function clearSelectedSkinCache(): void {
  userSkinsSettled = false;
  allUserSkinsSettled = false;
  listedUserSkinIds = null;
  settledUserSkinIds = new Set();
  selectedCache = null;
  selectedCacheLoaded = false;
  packSkins = [];
  packSkinsLoaded = false;
  packSkinsSettled = false;
  allPackSkinsSettled = false;
  listedPackSkinIds = null;
  settledPackSkinIds = new Set();
  writeSelectedCache(null);
}

onDidChangeSpaceStorage(() => {
  snapshotCache = undefined;
  userSkins = [];
  userSkinsDirectory = null;
  userSkinsSettled = false;
  allUserSkinsSettled = false;
  listedUserSkinIds = null;
  settledUserSkinIds = new Set();
  selectedCache = null;
  selectedCacheLoaded = false;
  packSkins = [];
  packSkinsLoaded = false;
  packSkinsSettled = false;
  allPackSkinsSettled = false;
  listedPackSkinIds = null;
  settledPackSkinIds = new Set();
  notify();
});

/**
 * Resolve a selection to a skin.
 *
 * For a user skin the catalog is preferred, and the localStorage cache is the
 * fallback that makes the first frame after a reload correct. A selection with
 * neither returns null — a missing file must look missing, never get silently
 * substituted by a same-named built-in.
 */
export function resolveSkin(selection: SkinSelection): SkinFile | null {
  if (selection.source === 'builtin') return findBuiltinSkin(selection.id) ?? null;
  if (selection.source === 'pack') {
    const fromPlugin = pluginAppearancesCatalog().find((item) => item.id === selection.id)?.skin;
    if (fromPlugin !== undefined) return fromPlugin;
    return ensurePackSkinsLoaded().find((skin) => skin.id === selection.id) ?? null;
  }
  const live = userSkins.find((skin) => skin.id === selection.id);
  if (live !== undefined) return live;
  const fromPlugin = pluginAppearancesCatalog().find((item) => item.id === selection.id)?.skin;
  if (fromPlugin !== undefined) return fromPlugin;
  if (!selectedCacheLoaded) {
    selectedCache = readSelectedCache();
    selectedCacheLoaded = true;
  }
  return selectedCache?.id === selection.id ? selectedCache : null;
}
