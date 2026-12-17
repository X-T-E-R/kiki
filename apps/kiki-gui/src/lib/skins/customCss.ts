import { spaceStorage } from '../spaceStorage';
import { isSafeAppearanceMode } from './safeMode';
import { clearStyleLayer, setStyleLayer } from './styleLayers';

export interface CustomCssSnippet {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly css: string;
  readonly updatedAt: number;
}

const STORAGE_KEY = 'kiki.customCss.v1';
const MAX_SNIPPETS = 64;
const MAX_SNIPPET_CHARS = 256 * 1024;

let cached: readonly CustomCssSnippet[] | undefined;
const listeners = new Set<() => void>();

function normalizeSnippet(raw: unknown): CustomCssSnippet | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const id = typeof record['id'] === 'string' && record['id'].trim().length > 0 ? record['id'].trim() : null;
  const name = typeof record['name'] === 'string' && record['name'].trim().length > 0 ? record['name'].trim() : null;
  const css = typeof record['css'] === 'string' ? record['css'].slice(0, MAX_SNIPPET_CHARS) : '';
  if (id === null || name === null) return null;
  const enabled = record['enabled'] !== false;
  const updatedAt = typeof record['updatedAt'] === 'number' && Number.isFinite(record['updatedAt'])
    ? record['updatedAt']
    : Date.now();
  return { id, name: name.slice(0, 120), enabled, css, updatedAt };
}

function readFromStorage(): readonly CustomCssSnippet[] {
  try {
    const raw = spaceStorage.getItem(STORAGE_KEY);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: CustomCssSnippet[] = [];
    for (const item of parsed) {
      const snippet = normalizeSnippet(item);
      if (snippet === null || seen.has(snippet.id)) continue;
      seen.add(snippet.id);
      out.push(snippet);
      if (out.length >= MAX_SNIPPETS) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function customCssSnapshot(): readonly CustomCssSnippet[] {
  if (cached === undefined) cached = readFromStorage();
  return cached;
}

export function subscribeCustomCss(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function emit(): void {
  for (const listener of listeners) listener();
}

export function writeCustomCssSnippets(snippets: readonly CustomCssSnippet[]): void {
  const normalized: CustomCssSnippet[] = [];
  const seen = new Set<string>();
  for (const item of snippets) {
    const clean = normalizeSnippet(item);
    if (clean === null || seen.has(clean.id)) continue;
    seen.add(clean.id);
    normalized.push(clean);
    if (normalized.length >= MAX_SNIPPETS) break;
  }
  cached = normalized;
  try {
    if (normalized.length === 0) spaceStorage.removeItem(STORAGE_KEY);
    else spaceStorage.setItem(STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // In-memory state still applies.
  }
  applyCustomCssLayer();
  emit();
}

function generateSnippetId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `css-${crypto.randomUUID().slice(0, 8)}`;
  }
  return `css-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export function addCustomCssSnippet(input: {
  readonly name: string;
  readonly css: string;
  readonly enabled?: boolean;
}): CustomCssSnippet {
  const created: CustomCssSnippet = {
    id: generateSnippetId(),
    name: input.name.trim() || 'Custom CSS',
    enabled: input.enabled !== false,
    css: input.css,
    updatedAt: Date.now(),
  };
  writeCustomCssSnippets([...customCssSnapshot(), created]);
  return created;
}

export function updateCustomCssSnippet(
  id: string,
  patch: Partial<Pick<CustomCssSnippet, 'name' | 'css' | 'enabled'>>,
): void {
  const current = customCssSnapshot();
  const next = current.map((item) =>
    item.id === id
      ? {
          ...item,
          ...(patch.name !== undefined ? { name: patch.name.trim() || item.name } : {}),
          ...(patch.css !== undefined ? { css: patch.css } : {}),
          ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
          updatedAt: Date.now(),
        }
      : item,
  );
  writeCustomCssSnippets(next);
}

export function removeCustomCssSnippet(id: string): void {
  writeCustomCssSnippets(customCssSnapshot().filter((item) => item.id !== id));
}

export function composeCustomCss(snippets: readonly CustomCssSnippet[]): string {
  const active = snippets.filter((item) => item.enabled && item.css.trim().length > 0);
  if (active.length === 0) return '';
  return active.map((item) => `/* ${item.name.replaceAll('*/', '* /')} */\n${item.css}`).join('\n\n');
}

export function applyCustomCssLayer(): void {
  if (typeof document === 'undefined') return;
  if (isSafeAppearanceMode()) {
    clearStyleLayer('user-css', document);
    return;
  }
  setStyleLayer('user-css', composeCustomCss(customCssSnapshot()), document);
}

export function resetCustomCssCache(): void {
  cached = undefined;
}
