import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

declare const __KIKI_VERSION__: string | undefined;

let cached: string | undefined;

export function getServerVersion(): string {
  if (cached !== undefined) return cached;
  if (typeof __KIKI_VERSION__ === 'string') {
    const trimmed = __KIKI_VERSION__.trim();
    if (trimmed.length > 0 && trimmed.toLowerCase() !== 'unknown') {
      cached = trimmed;
      return cached;
    }
  }
  try {
    const pkgUrl = new URL('../package.json', import.meta.url);
    const raw = readFileSync(fileURLToPath(pkgUrl), 'utf-8');
    const pkg = JSON.parse(raw) as { version?: unknown };
    cached = typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    cached = '0.0.0';
  }
  return cached;
}
