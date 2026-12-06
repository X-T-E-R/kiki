import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { DEFAULT_VITEST_EXCLUDE, defaultVitestMaxWorkers } from '../../build/vitest-default-excludes.mjs';

export default defineConfig({
  resolve: {
    alias: {
      '@kiki/protocol/agentName': fileURLToPath(new URL('../protocol/src/agentName.ts', import.meta.url)),
      '@kiki/protocol': fileURLToPath(new URL('../protocol/src/index.ts', import.meta.url)),
      '@kiki/plugin-sdk/im': fileURLToPath(new URL('../plugin-sdk/src/im.ts', import.meta.url)),
      '@kiki/plugin-sdk/messages': fileURLToPath(new URL('../plugin-sdk/src/messages.ts', import.meta.url)),
      '@kiki/plugin-sdk/media': fileURLToPath(new URL('../plugin-sdk/src/media.ts', import.meta.url)),
      '@kiki/plugin-sdk/media-download': fileURLToPath(new URL('../plugin-sdk/src/media-download.ts', import.meta.url)),
      '@kiki/plugin-sdk/harness-account': fileURLToPath(new URL('../plugin-sdk/src/harness-account.ts', import.meta.url)),
      '@kiki/plugin-sdk/harness-quota': fileURLToPath(new URL('../plugin-sdk/src/harness-quota.ts', import.meta.url)),
      '@kiki/plugin-sdk/llm-provider': fileURLToPath(new URL('../plugin-sdk/src/llm-provider.ts', import.meta.url)),
      '@kiki/plugin-sdk/provider-quota': fileURLToPath(new URL('../plugin-sdk/src/provider-quota.ts', import.meta.url)),
      '@kiki/plugin-sdk/session-import': fileURLToPath(new URL('../plugin-sdk/src/session-import.ts', import.meta.url)),
      '@kiki/plugin-sdk/asr': fileURLToPath(new URL('../plugin-sdk/src/asr.ts', import.meta.url)),
      '@kiki/plugin-sdk': fileURLToPath(new URL('../plugin-sdk/src/index.ts', import.meta.url)),
    },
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
