import { defineConfig } from 'tsdown';

export default defineConfig([
  {
    entry: {
      'native-fs-watch-error-guard': './src/native-fs-watch-error-guard.ts',
      'worker-heap-policy': './src/worker-heap-policy.ts',
      'ensure-lock': './src/ensure-lock.ts',
      proxy: './src/proxy.ts',
      'client-helpers': './src/client-helpers.ts',
      logging: './src/logging/index.ts',
    },
    format: ['esm'],
    tsconfig: 'tsconfig.subpaths.json',
    dts: { eager: true },
    outDir: 'dist',
    clean: false,
    deps: {
      alwaysBundle: [/^@kiki\//],
      neverBundle: [],
    },
  },
  {
    entry: {
      'workspace-trust': './src/workspace-trust.ts',
      'agent-file': './src/agent-file.ts',
    },
    format: ['esm'],
    tsconfig: 'tsconfig.subpaths.json',
    dts: { oxc: true },
    outDir: 'dist',
    clean: false,
    deps: {
      alwaysBundle: [/^@kiki\//],
      neverBundle: [],
    },
  },
]);
