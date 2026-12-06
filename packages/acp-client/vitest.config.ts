import { defineConfig } from 'vitest/config';
import { DEFAULT_VITEST_EXCLUDE, defaultVitestMaxWorkers } from '../../build/vitest-default-excludes.mjs';

export default defineConfig({
  test: {
    name: 'acp-client',
    maxWorkers: defaultVitestMaxWorkers(),
    include: ['test/**/*.{test,integration}.ts'],
    exclude: DEFAULT_VITEST_EXCLUDE,
  },
});
