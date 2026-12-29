import { createRequire } from 'node:module';
import type * as TantivyNative from '@kiki/tantivy-native';

export type TantivyNativeModule = typeof TantivyNative;

let resolved = false;
let cachedModule: TantivyNativeModule | null = null;
let cachedError: string | null = null;

function loadTantivyNative(): TantivyNativeModule | null {
  if (resolved) return cachedModule;
  resolved = true;
  try {
    const req = createRequire(import.meta.url);
    const mod = req('@kiki/tantivy-native') as TantivyNativeModule;
    if (typeof mod?.isAvailable === 'function' && mod.isAvailable()) {
      cachedModule = mod;
      cachedError = null;
    } else {
      cachedModule = null;
      cachedError = typeof mod?.loadError === 'function' ? mod.loadError() : 'tantivy-native unavailable';
    }
  } catch (error) {
    cachedModule = null;
    cachedError = error instanceof Error ? error.message : String(error);
  }
  return cachedModule;
}

export function isTantivyAvailable(): boolean {
  return loadTantivyNative() !== null;
}

export function tantivyLoadError(): string | null {
  loadTantivyNative();
  return cachedError;
}

export function requireTantivyNative(): TantivyNativeModule {
  const mod = loadTantivyNative();
  if (mod === null) {
    throw new Error(cachedError ?? 'tantivy-native binding is unavailable');
  }
  return mod;
}
