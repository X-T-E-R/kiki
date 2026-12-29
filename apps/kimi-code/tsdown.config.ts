import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { defineConfig } from 'tsdown';

import { rawTextPlugin } from '../../build/raw-text-plugin.mjs';
import { BUILT_IN_CATALOG_DEFINE, builtInCatalogDefine } from './scripts/built-in-catalog.mjs';

const appRoot = import.meta.dirname;
const packageJson = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf-8'),
) as { version: string };

export default defineConfig({
  entry: ['./src/entry.ts'],
  format: ['esm'],
  outDir: 'dist',
  clean: true,
  dts: false,
  hash: false,
  shims: true,
  banner: {
    js: '#!/usr/bin/env node',
  },
  plugins: [rawTextPlugin()],
  alias: {
    '@': resolve(appRoot, 'src'),
  },
  define: {
    [BUILT_IN_CATALOG_DEFINE]: builtInCatalogDefine(),
    __KIKI_VERSION__: JSON.stringify(packageJson.version),
  },
  deps: {
    alwaysBundle: [/^@kiki\/(?!(?:auth-native|search-native|tantivy-native)$)/, '@nb-corp/nb-im'],
    neverBundle: ['@kiki/auth-native', '@kiki/search-native', '@kiki/tantivy-native'],
    onlyBundle: false,
  },
  outputOptions: {
    codeSplitting: true,
    entryFileNames: 'main.mjs',
    chunkFileNames: '[name]-[hash].mjs',
  },
});
