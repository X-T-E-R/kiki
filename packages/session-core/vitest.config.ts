import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { DEFAULT_VITEST_EXCLUDE, defaultVitestMaxWorkers } from '../../build/vitest-default-excludes.mjs';

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@kiki\/protocol$/, replacement: fileURLToPath(new URL('../protocol/src/index.ts', import.meta.url)) },
      { find: '@kiki/plugin-sdk/im', replacement: fileURLToPath(new URL('../plugin-sdk/src/im.ts', import.meta.url)) },
      { find: '@kiki/plugin-sdk/messages', replacement: fileURLToPath(new URL('../plugin-sdk/src/messages.ts', import.meta.url)) },
      { find: '@kiki/plugin-sdk/media', replacement: fileURLToPath(new URL('../plugin-sdk/src/media.ts', import.meta.url)) },
      { find: '@kiki/plugin-sdk/media-download', replacement: fileURLToPath(new URL('../plugin-sdk/src/media-download.ts', import.meta.url)) },
      { find: '@kiki/plugin-sdk/harness-account', replacement: fileURLToPath(new URL('../plugin-sdk/src/harness-account.ts', import.meta.url)) },
      { find: '@kiki/plugin-sdk/harness-quota', replacement: fileURLToPath(new URL('../plugin-sdk/src/harness-quota.ts', import.meta.url)) },
      { find: '@kiki/plugin-sdk/llm-provider', replacement: fileURLToPath(new URL('../plugin-sdk/src/llm-provider.ts', import.meta.url)) },
      { find: '@kiki/plugin-sdk/provider-quota', replacement: fileURLToPath(new URL('../plugin-sdk/src/provider-quota.ts', import.meta.url)) },
      { find: '@kiki/plugin-sdk/session-import', replacement: fileURLToPath(new URL('../plugin-sdk/src/session-import.ts', import.meta.url)) },
      { find: '@kiki/plugin-sdk/asr', replacement: fileURLToPath(new URL('../plugin-sdk/src/asr.ts', import.meta.url)) },
      { find: /^@kiki\/plugin-sdk$/, replacement: fileURLToPath(new URL('../plugin-sdk/src/index.ts', import.meta.url)) },
    ],
  },
  server: {
    deps: {
      inline: ['@kiki/protocol', '@kiki/plugin-sdk'],
    },
  },
  test: {
    name: 'session-core',
    maxWorkers: defaultVitestMaxWorkers(),
    include: ['src/**/*.{test,integration,e2e}.ts'],
    exclude: DEFAULT_VITEST_EXCLUDE,
  },
});
