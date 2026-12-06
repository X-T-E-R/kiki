import { defineConfig } from 'vitest/config';
import { DEFAULT_VITEST_EXCLUDE, defaultVitestMaxWorkers } from '../../build/vitest-default-excludes.mjs';

export default defineConfig({
  test: {
    maxWorkers: defaultVitestMaxWorkers(),
    include: ['test/**/*.test.ts', 'test/**/*.integration.ts'],
    exclude: DEFAULT_VITEST_EXCLUDE,
  },
});
