import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

declare const __KIKI_VERSION__: string | undefined;

const KNOWN_PACKAGE_NAMES = new Set([
  '@kiki/agent-core-v2',
  '@kiki/desktop-server',
  '@kiki/cli',
  '@kiki/desktop',
  '@kiki/node-sdk',
  '@kiki/kap-server',
]);
const PLACEHOLDER_VERSIONS = new Set(['unknown', '0', '0.0.0']);
const UNKNOWN_VERSION = 'unknown';
const MAX_WALK_UP = 8;

let cachedCoreVersion: string | undefined;

/** Options for resolving the Kiki runtime/package version. */
export interface ResolveCoreVersionOptions {
  readonly buildVersion?: string;
  readonly startDir?: string;
}

/** Validates and normalizes a candidate version string, rejecting blanks and placeholders. */
export function normalizeTelemetryVersion(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || PLACEHOLDER_VERSIONS.has(trimmed.toLowerCase())) return undefined;
  return trimmed;
}

/** Resolves the Kiki version from build-time define or nearby Kiki package metadata. */
export function resolveCoreVersionFrom(options?: ResolveCoreVersionOptions): string {
  const fromBuild = normalizeTelemetryVersion(options?.buildVersion);
  if (fromBuild !== undefined) return fromBuild;
  return walkForPackageVersion(options?.startDir);
}

/** Resolves and caches the current Kiki runtime version for telemetry and diagnostics. */
export function resolveCoreVersion(): string {
  cachedCoreVersion ??= resolveCoreVersionFrom({
    buildVersion: typeof __KIKI_VERSION__ === 'string' ? __KIKI_VERSION__ : undefined,
  });
  return cachedCoreVersion;
}

function walkForPackageVersion(startDir?: string): string {
  try {
    let dir = startDir ?? import.meta.dirname;
    for (let i = 0; i < MAX_WALK_UP; i++) {
      const candidate = resolve(dir, 'package.json');
      if (existsSync(candidate)) {
        const pkg = JSON.parse(readFileSync(candidate, 'utf-8')) as {
          name?: unknown;
          version?: unknown;
        };
        if (typeof pkg.name === 'string' && KNOWN_PACKAGE_NAMES.has(pkg.name)) {
          const version = normalizeTelemetryVersion(pkg.version);
          if (version !== undefined) return version;
        }
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
  }
  return UNKNOWN_VERSION;
}
