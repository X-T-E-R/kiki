import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { defaultVitestMaxWorkers } from '../../../build/vitest-default-excludes.mjs';

export default defineConfig({
  root: import.meta.dirname,
  resolve: {
    alias: [
      {
        find: '@kiki/protocol/pairing',
        replacement: fileURLToPath(
          new URL('../../../packages/protocol/src/pairing.ts', import.meta.url),
        ),
      },
      {
        find: /^@kiki\/protocol$/,
        replacement: fileURLToPath(
          new URL('../../../packages/protocol/src/index.ts', import.meta.url),
        ),
      },
    ],
  },
  test: {
    name: 'mobile-launcher',
    maxWorkers: defaultVitestMaxWorkers(),
    include: ['test/**/*.test.ts'],
  },
});
