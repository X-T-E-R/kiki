import { createRequire } from 'node:module';

import type * as SearchNativeTypes from '@kiki/search-native';

export type SearchNativeModule = typeof SearchNativeTypes;

let loadedAttempted = false;
let cachedModule: SearchNativeModule | undefined;
let testLoaderOverride: (() => SearchNativeModule | undefined) | undefined;

function loadDefaultSearchNative(): SearchNativeModule | undefined {
  if (loadedAttempted) return cachedModule;
  loadedAttempted = true;
  try {
    const require = createRequire(import.meta.url);
    const mod = require('@kiki/search-native') as SearchNativeModule;
    if (
      typeof mod.isNativeSearchAvailable === 'function' &&
      typeof mod.grepNative === 'function' &&
      typeof mod.globNative === 'function' &&
      mod.isNativeSearchAvailable()
    ) {
      cachedModule = mod;
    }
  } catch {
    cachedModule = undefined;
  }
  return cachedModule;
}

/**
 * Returns the lazily loaded `@kiki/search-native` module when its native N-API binding is available on this platform.
 */
export function getSearchNative(): SearchNativeModule | undefined {
  if (testLoaderOverride !== undefined) {
    return testLoaderOverride();
  }
  return loadDefaultSearchNative();
}

/**
 * Checks whether an error indicates that the native search addon could not be loaded and should fall back to `rg`.
 */
export function isSearchNativeUnavailableError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { readonly code?: unknown }).code === 'SEARCH_NATIVE_UNAVAILABLE'
  );
}

/**
 * Overrides the `@kiki/search-native` loader in tests. Pass `undefined` to restore default loading.
 */
export function setSearchNativeLoaderForTest(
  loader: (() => SearchNativeModule | undefined) | undefined,
): void {
  testLoaderOverride = loader;
}
