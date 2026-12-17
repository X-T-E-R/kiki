import {
  backgroundMediaTypeOf,
  type DynamicBackgroundConfig,
  type PluginAppearanceBackgroundVariant,
  type PluginAppearanceWireItem,
} from '@kiki/protocol';

import { spaceStorage } from '../spaceStorage';
import {
  effectiveBackgroundPrefs,
  normalizeLook,
  writeBackgroundPrefs,
  type BackgroundMediaRef,
  type BackgroundPrefs,
  type BackgroundSlot,
} from './background';
import { invalidateDisplayMedia } from './displayMedia';
import { setPluginDynamicBackdrop } from './dynamicBackdrop';
import { fetchPluginAppearanceAsset, type ServerEndpoint } from './packsApi';
import { isSafeAppearanceMode } from './safeMode';
import { clearStyleLayer, setStyleLayer } from './styleLayers';

const SANDBOX_IFRAME_CSP =
  "default-src 'self' 'unsafe-inline' data: blob:; script-src 'self' 'unsafe-inline'; connect-src 'none'";

export function injectSandboxCspIntoHtml(html: string): string {
  const metaTag = `<meta http-equiv="Content-Security-Policy" content="${SANDBOX_IFRAME_CSP}">`;
  const headOpen = /<head(?:\s[^>]*)?>/i.exec(html);
  if (headOpen !== null) {
    const insertAt = headOpen.index + headOpen[0].length;
    return `${html.slice(0, insertAt)}${metaTag}${html.slice(insertAt)}`;
  }
  const htmlOpen = /<html(?:\s[^>]*)?>/i.exec(html);
  if (htmlOpen !== null) {
    const insertAt = htmlOpen.index + htmlOpen[0].length;
    return `${html.slice(0, insertAt)}<head>${metaTag}</head>${html.slice(insertAt)}`;
  }
  const doctype = /<!doctype\s+html\s*>/i.exec(html);
  if (doctype !== null) {
    const insertAt = doctype.index + doctype[0].length;
    return `${html.slice(0, insertAt)}<head>${metaTag}</head>${html.slice(insertAt)}`;
  }
  return `<!doctype html><head>${metaTag}</head>${html}`;
}

export const PLUGIN_MEDIA_PREFIX = 'plugin-asset:';

export function pluginAssetMediaId(pluginId: string, assetPath: string): string {
  const clean = assetPath.replace(/^\.\//, '').replace(/^\/+/, '');
  return `${PLUGIN_MEDIA_PREFIX}${pluginId}/${clean}`;
}

export function parsePluginAssetMediaId(id: string): { pluginId: string; assetPath: string } | null {
  if (!id.startsWith(PLUGIN_MEDIA_PREFIX)) return null;
  const rest = id.slice(PLUGIN_MEDIA_PREFIX.length);
  const slash = rest.indexOf('/');
  return slash <= 0 ? null : { pluginId: rest.slice(0, slash), assetPath: rest.slice(slash + 1) };
}

export interface ActivePluginAppearanceSelection {
  readonly id: string;
  readonly applyCss: boolean;
  readonly applyBackground: boolean;
  readonly applyCodeTheme: boolean;
}

export type AppearanceParamValues = Readonly<Record<string, string | number | boolean>>;

const SELECTION_KEY = 'kiki.pluginAppearance.v1';
const PARAMS_KEY = 'kiki.appearanceParams.v1';

let cachedSelection: ActivePluginAppearanceSelection | null | undefined;
let cachedParams: Readonly<Record<string, AppearanceParamValues>> | undefined;
let catalog: readonly PluginAppearanceWireItem[] = [];
let catalogSettled = false;

const listeners = new Set<() => void>();
const ownedBlobUrls: string[] = [];
let runtimeGeneration = 0;

function emit(): void {
  for (const listener of listeners) listener();
}

export function subscribePluginAppearanceState(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function normalizeSelection(raw: unknown): ActivePluginAppearanceSelection | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const id = typeof record['id'] === 'string' && record['id'].includes(':') ? record['id'] : null;
  if (id === null) return null;
  return {
    id,
    applyCss: record['applyCss'] !== false,
    applyBackground: record['applyBackground'] !== false,
    applyCodeTheme: record['applyCodeTheme'] !== false,
  };
}

export function pluginAppearanceSelectionSnapshot(): ActivePluginAppearanceSelection | null {
  if (cachedSelection === undefined) {
    try {
      const raw = spaceStorage.getItem(SELECTION_KEY);
      cachedSelection = raw === null ? null : normalizeSelection(JSON.parse(raw));
    } catch {
      cachedSelection = null;
    }
  }
  return cachedSelection;
}

export function writePluginAppearanceSelection(next: ActivePluginAppearanceSelection | null): void {
  const normalized = next === null ? null : normalizeSelection(next);
  cachedSelection = normalized;
  try {
    if (normalized === null) spaceStorage.removeItem(SELECTION_KEY);
    else spaceStorage.setItem(SELECTION_KEY, JSON.stringify(normalized));
  } catch {
    // Ignore storage errors.
  }
  emit();
}

function readParamsStorage(): Readonly<Record<string, AppearanceParamValues>> {
  try {
    const raw = spaceStorage.getItem(PARAMS_KEY);
    if (raw === null) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const out: Record<string, AppearanceParamValues> = {};
    for (const [id, bag] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof bag !== 'object' || bag === null || Array.isArray(bag)) continue;
      const clean: Record<string, string | number | boolean> = {};
      for (const [key, value] of Object.entries(bag as Record<string, unknown>)) {
        if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
          clean[key] = value;
        }
      }
      if (Object.keys(clean).length > 0) out[id] = clean;
    }
    return out;
  } catch {
    return {};
  }
}

export function appearanceParamsSnapshot(): Readonly<Record<string, AppearanceParamValues>> {
  if (cachedParams === undefined) cachedParams = readParamsStorage();
  return cachedParams;
}

export function appearanceParamsFor(appearanceId: string): AppearanceParamValues {
  return appearanceParamsSnapshot()[appearanceId] ?? {};
}

export function writeAppearanceParams(appearanceId: string, values: AppearanceParamValues | null): void {
  const current = { ...appearanceParamsSnapshot() };
  if (values === null || Object.keys(values).length === 0) {
    delete current[appearanceId];
  } else {
    current[appearanceId] = values;
  }
  cachedParams = current;
  try {
    if (Object.keys(current).length === 0) spaceStorage.removeItem(PARAMS_KEY);
    else spaceStorage.setItem(PARAMS_KEY, JSON.stringify(current));
  } catch {
    // Ignore storage errors.
  }
  emit();
}

export function pluginAppearancesCatalog(): readonly PluginAppearanceWireItem[] {
  return catalog;
}

function slotBelongsToDisabledPlugin(
  slot: BackgroundSlot | null,
  enabledPluginIds: ReadonlySet<string>,
): boolean {
  if (slot === null) return false;
  if (slot.packId !== undefined && slot.packId.startsWith('plugin:')) {
    const owner = slot.packId.slice('plugin:'.length);
    if (!enabledPluginIds.has(owner)) return true;
  }
  for (const ref of slot.media) {
    const parsed = parsePluginAssetMediaId(ref.id);
    if (parsed !== null && !enabledPluginIds.has(parsed.pluginId)) return true;
  }
  if (slot.poster !== undefined) {
    const parsed = parsePluginAssetMediaId(slot.poster.id);
    if (parsed !== null && !enabledPluginIds.has(parsed.pluginId)) return true;
  }
  return false;
}

export function reconcilePluginBackgroundPrefs(items: readonly PluginAppearanceWireItem[]): boolean {
  const enabledPluginIds = new Set(items.map((item) => item.pluginId));
  const prefs = effectiveBackgroundPrefs();
  const clearLight = slotBelongsToDisabledPlugin(prefs.light, enabledPluginIds);
  const clearDark = slotBelongsToDisabledPlugin(prefs.dark, enabledPluginIds);
  if (!clearLight && !clearDark) return false;
  writeBackgroundPrefs({
    light: clearLight ? null : prefs.light,
    dark: clearDark ? null : prefs.dark,
    linked: prefs.linked,
  });
  return true;
}

export function pluginCatalogRevisionSnapshot(): string {
  return catalog.map((item) => `${item.id}@${item.revision}`).join(',');
}

export function setPluginAppearancesCatalog(
  items: readonly PluginAppearanceWireItem[],
  settled = true,
): void {
  const changed = JSON.stringify(items) !== JSON.stringify(catalog);
  catalogSettled = settled;
  if (changed) {
    catalog = items;
    invalidateDisplayMedia(PLUGIN_MEDIA_PREFIX);
  }
  if (settled) {
    reconcilePluginBackgroundPrefs(items);
  }
  if (changed) {
    emit();
  }
}

export function resolveActivePluginAppearance(): PluginAppearanceWireItem | null {
  const selection = pluginAppearanceSelectionSnapshot();
  if (selection === null) return null;
  return catalog.find((item) => item.id === selection.id) ?? null;
}

export function isPluginAppearanceCatalogSettled(): boolean {
  return catalogSettled;
}

export function activePluginAppearanceParamVariables(): Record<string, string> {
  if (isSafeAppearanceMode()) return {};
  const item = resolveActivePluginAppearance();
  if (item === null || item.settings.length === 0) return {};
  const overrides = appearanceParamsFor(item.id);
  const vars: Record<string, string> = {};
  for (const setting of item.settings) {
    if (setting.cssVar === undefined) continue;
    const raw = overrides[setting.key] ?? setting.default;
    if (raw === undefined) continue;
    if (typeof raw === 'number') {
      vars[setting.cssVar] = `${raw}${setting.unit ?? ''}`;
    } else if (typeof raw === 'boolean') {
      vars[setting.cssVar] = raw ? '1' : '0';
    } else if (raw.trim().length > 0) {
      vars[setting.cssVar] = raw.trim();
    }
  }
  return vars;
}

export function activePluginCodeTheme(): { readonly light?: string; readonly dark?: string } | null {
  if (isSafeAppearanceMode()) return null;
  const selection = pluginAppearanceSelectionSnapshot();
  if (selection === null || !selection.applyCodeTheme) return null;
  const item = resolveActivePluginAppearance();
  return item?.codeTheme ?? null;
}

function refOfPluginAsset(pluginId: string, file: string): BackgroundMediaRef | null {
  const clean = file.replace(/^\.\//, '');
  const type = backgroundMediaTypeOf(clean);
  if (type === null) return null;
  return {
    id: pluginAssetMediaId(pluginId, clean),
    kind: type.kind,
    mime: type.mime,
    name: clean.split('/').at(-1) ?? clean,
    bytes: 0,
  };
}

function slotOfPluginVariant(
  item: PluginAppearanceWireItem,
  variant: PluginAppearanceBackgroundVariant | undefined,
): BackgroundSlot | null {
  if (variant === undefined || variant.media === undefined || variant.media.length === 0) return null;
  const refs = variant.media
    .map((file) => refOfPluginAsset(item.pluginId, file))
    .filter((ref): ref is BackgroundMediaRef => ref !== null);
  if (refs.length === 0) return null;
  return {
    media: refs,
    poster: variant.poster === undefined ? undefined : (refOfPluginAsset(item.pluginId, variant.poster) ?? undefined),
    interval: variant.interval ?? 0,
    look: normalizeLook(variant),
    packId: `plugin:${item.pluginId}`,
  };
}

export function hasPluginAppearanceBackground(item: PluginAppearanceWireItem): boolean {
  if (item.dynamicBackground !== undefined) return true;
  if (item.background?.light?.dynamic !== undefined || item.background?.dark?.dynamic !== undefined) return true;
  if (item.background?.light?.media && item.background.light.media.length > 0) return true;
  if (item.background?.dark?.media && item.background.dark.media.length > 0) return true;
  return false;
}

function currentDocumentTheme(): 'light' | 'dark' {
  if (typeof document !== 'undefined' && document.documentElement.dataset['theme'] === 'dark') {
    return 'dark';
  }
  return 'light';
}

export function resolvePluginDynamicBackground(
  item: PluginAppearanceWireItem,
  theme: 'light' | 'dark' = currentDocumentTheme(),
): DynamicBackgroundConfig | undefined {
  return item.background?.[theme]?.dynamic ?? item.dynamicBackground;
}

export function pluginAppearanceBackgroundPrefs(
  item: PluginAppearanceWireItem,
): Omit<BackgroundPrefs, 'assist'> | null {
  const light = slotOfPluginVariant(item, item.background?.light);
  const dark = slotOfPluginVariant(item, item.background?.dark);
  if (light === null && dark === null) return null;
  if (light === null || dark === null) return { light: light ?? dark, dark: null, linked: true };
  return { light, dark, linked: false };
}

function revokeOwnedUrls(): void {
  while (ownedBlobUrls.length > 0) {
    const url = ownedBlobUrls.pop();
    if (url !== undefined) URL.revokeObjectURL(url);
  }
}

export function clearPluginAppearanceRuntime(): void {
  runtimeGeneration += 1;
  revokeOwnedUrls();
  if (typeof document !== 'undefined') {
    clearStyleLayer('plugin', document);
  }
  setPluginDynamicBackdrop(null);
}

function fontFormatOf(assetPath: string): string {
  const lower = assetPath.toLowerCase();
  if (lower.endsWith('.woff2')) return 'woff2';
  if (lower.endsWith('.woff')) return 'woff';
  if (lower.endsWith('.otf')) return 'opentype';
  return 'truetype';
}

export async function syncPluginAppearanceRuntime(
  endpoint: ServerEndpoint | null,
  theme?: 'light' | 'dark',
): Promise<void> {
  const run = ++runtimeGeneration;
  if (typeof document === 'undefined') return;
  const selection = pluginAppearanceSelectionSnapshot();
  const item = resolveActivePluginAppearance();

  if (isSafeAppearanceMode() || selection === null || item === null || endpoint === null) {
    revokeOwnedUrls();
    clearStyleLayer('plugin', document);
    setPluginDynamicBackdrop(null);
    return;
  }

  const nextBlobUrls: string[] = [];
  const cssParts: string[] = [];

  if (selection.applyCss) {
    for (const font of item.fonts) {
      const blob = await fetchPluginAppearanceAsset(endpoint, item.pluginId, font.assetPath).catch(() => null);
      if (run !== runtimeGeneration) {
        for (const u of nextBlobUrls) URL.revokeObjectURL(u);
        return;
      }
      if (blob === null) continue;
      const url = URL.createObjectURL(blob);
      nextBlobUrls.push(url);
      cssParts.push(
        `@font-face {\n  font-family: "${font.family.replaceAll('"', '\\"')}";\n  src: url("${url}") format("${fontFormatOf(font.assetPath)}");\n  font-weight: ${font.weight ?? '100 900'};\n  font-style: ${font.style ?? 'normal'};\n  font-display: swap;\n}`,
      );
    }

    const iconEntries: string[] = [];
    for (const [iconKey, assetPath] of Object.entries(item.iconAssets)) {
      const blob = await fetchPluginAppearanceAsset(endpoint, item.pluginId, assetPath).catch(() => null);
      if (run !== runtimeGeneration) {
        for (const u of nextBlobUrls) URL.revokeObjectURL(u);
        return;
      }
      if (blob === null) continue;
      const url = URL.createObjectURL(blob);
      nextBlobUrls.push(url);
      iconEntries.push(`  --kiki-icon-${iconKey}: url("${url}");`);
    }
    if (iconEntries.length > 0) {
      cssParts.push(`:root {\n${iconEntries.join('\n')}\n}`);
    }

    for (const cssPath of item.cssAssets) {
      const blob = await fetchPluginAppearanceAsset(endpoint, item.pluginId, cssPath).catch(() => null);
      if (run !== runtimeGeneration) {
        for (const u of nextBlobUrls) URL.revokeObjectURL(u);
        return;
      }
      if (blob === null) continue;
      const text = await blob.text();
      if (run !== runtimeGeneration) {
        for (const u of nextBlobUrls) URL.revokeObjectURL(u);
        return;
      }
      if (text.trim().length > 0) cssParts.push(text);
    }
  }

  let dynamicIframeUrl: string | undefined;
  const activeTheme = theme ?? currentDocumentTheme();
  const dynamicConfig = selection.applyBackground
    ? resolvePluginDynamicBackground(item, activeTheme)
    : undefined;
  if (dynamicConfig?.kind === 'iframe' && dynamicConfig.entry !== undefined) {
    const cleanEntry = dynamicConfig.entry.replace(/^\.\//, '');
    const blob = await fetchPluginAppearanceAsset(endpoint, item.pluginId, cleanEntry).catch(() => null);
    if (run !== runtimeGeneration) {
      for (const u of nextBlobUrls) URL.revokeObjectURL(u);
      return;
    }
    if (blob !== null) {
      const rawHtml = await blob.text();
      if (run !== runtimeGeneration) {
        for (const u of nextBlobUrls) URL.revokeObjectURL(u);
        return;
      }
      const hardenedHtml = injectSandboxCspIntoHtml(rawHtml);
      const htmlBlob = new Blob([hardenedHtml], { type: 'text/html; charset=utf-8' });
      dynamicIframeUrl = URL.createObjectURL(htmlBlob);
      nextBlobUrls.push(dynamicIframeUrl);
    }
  }

  if (run !== runtimeGeneration) {
    for (const u of nextBlobUrls) URL.revokeObjectURL(u);
    return;
  }

  revokeOwnedUrls();
  ownedBlobUrls.push(...nextBlobUrls);
  setStyleLayer('plugin', cssParts.join('\n\n'), document);
  if (dynamicConfig !== undefined) {
    setPluginDynamicBackdrop({ config: dynamicConfig, iframeUrl: dynamicIframeUrl });
  } else {
    setPluginDynamicBackdrop(null);
  }
}

export function resetPluginAppearanceCache(): void {
  cachedSelection = undefined;
  cachedParams = undefined;
  catalog = [];
  catalogSettled = false;
  clearPluginAppearanceRuntime();
}
