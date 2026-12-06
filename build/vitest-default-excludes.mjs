import { availableParallelism } from 'node:os';

export const DEFAULT_VITEST_EXCLUDE = [
  '**/node_modules/**',
  '**/dist/**',
  '**/out/**',
  '**/.git/**',
  '**/.tmp/**',
  '**/.worktrees/**',
  '**/*.local.test.ts',
  '**/*.local.test.tsx',
];

export function defaultVitestMaxWorkers(win32Cap = 4) {
  const raw = process.env['VITEST_MAX_WORKERS'];
  if (raw !== undefined && raw.trim().length > 0) {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return process.platform === 'win32'
    ? Math.min(win32Cap, Math.max(2, Math.floor(availableParallelism() / 4)))
    : undefined;
}

