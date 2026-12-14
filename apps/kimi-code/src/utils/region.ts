/**
 * Process-wide region cache for the CLI/TUI.
 *
 * Region decides which deployment (mainland-China .com / international .ai)
 * the client's off-session endpoints point at: CDN (updates, plugins, tips),
 * site links, telemetry. The OAuth login flow itself does NOT read this — it
 * takes explicit hosts; this cache is for everything derived afterwards.
 *
 * Resolution lives in `@kiki/oauth` (see `resolveKimiRegion`);
 * this module only adds the one thing that package deliberately does not own:
 * reading the persisted login's oauth ref (credential key + `oauthHost`) out
 * of config.toml overlaid with credentials/credentials.toml, synchronously,
 * using the SDK's `mergeConfigCredentials` rules without loading the full SDK.
 * First call wins; `refreshKimiRegion` re-resolves after login/logout rewrote
 * the oauth ref.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import {
  credentialsPathFor,
  mergeConfigCredentials,
  resolveConfigPath,
} from '@kiki/node-sdk/client-helpers';
import {
  KIMI_CODE_OAUTH_KEY,
  KIMI_REGION_PROFILES,
  resolveKimiRegion,
  type KimiRegion,
  type KimiRegionProfile,
} from '@kiki/oauth';
import { parse as parseToml } from 'smol-toml';

// Same value as DEFAULT_OAUTH_PROVIDER_NAME in '#/constant/app' — inlined here
// to keep the import one-directional (constant/app derives URLs from this
// module, so this module must not import back from it).
const MANAGED_KIMI_CODE_PROVIDER_KEY = 'managed:kimi-code';

/** Platform-selector value for the global OAuth login entry. */
export const KIMI_CODE_GLOBAL_PLATFORM_VALUE = 'kimi-code-global';

let cached: KimiRegion | undefined;

export interface PersistedKimiOAuthRef {
  readonly key: string;
  readonly oauthHost?: string;
}

function readTomlFile(filePath: string): Record<string, unknown> | undefined {
  let raw: string;
  try {
    if (!existsSync(filePath)) return undefined;
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
  if (raw.trim().length === 0) return undefined;
  try {
    return parseToml(raw);
  } catch {
    return undefined;
  }
}

function readCredentialsOverlay(configPath: string): Record<string, unknown> | undefined {
  const current = credentialsPathFor(configPath);
  const legacy = join(dirname(configPath), 'credentials.toml');
  let currentText: string | undefined;
  let legacyText: string | undefined;
  try {
    if (existsSync(current)) currentText = readFileSync(current, 'utf8');
    if (existsSync(legacy)) legacyText = readFileSync(legacy, 'utf8');
  } catch {
    return undefined;
  }
  if (currentText !== undefined && legacyText !== undefined && currentText !== legacyText) {
    return undefined;
  }
  const text = currentText ?? legacyText;
  if (text === undefined || text.trim().length === 0) return undefined;
  try {
    return parseToml(text);
  } catch {
    return undefined;
  }
}

function normalizeOAuthKeys(data: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (data === undefined) return undefined;
  const providers = data['providers'];
  if (typeof providers !== 'object' || providers === null || Array.isArray(providers)) return data;
  const provider = (providers as Record<string, unknown>)[MANAGED_KIMI_CODE_PROVIDER_KEY];
  if (typeof provider !== 'object' || provider === null || Array.isArray(provider)) return data;
  const oauth = (provider as Record<string, unknown>)['oauth'];
  if (typeof oauth !== 'object' || oauth === null || Array.isArray(oauth)) return data;
  const normalizedOAuth: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(oauth as Record<string, unknown>)) {
    normalizedOAuth[key.replaceAll(/_([a-z])/g, (_, ch: string) => ch.toUpperCase())] = value;
  }
  return {
    ...data,
    providers: {
      ...(providers as Record<string, unknown>),
      [MANAGED_KIMI_CODE_PROVIDER_KEY]: {
        ...(provider as Record<string, unknown>),
        oauth: normalizedOAuth,
      },
    },
  };
}

/** The oauth ref persisted by a previous login, if any. */
export function persistedKimiOAuthRef(): PersistedKimiOAuthRef | undefined {
  const configPath = resolveConfigPath({});
  const configData = normalizeOAuthKeys(readTomlFile(configPath));
  const credentialsData = normalizeOAuthKeys(readCredentialsOverlay(configPath));
  if (configData === undefined && credentialsData === undefined) return undefined;
  const merged = mergeConfigCredentials(configData ?? {}, credentialsData ?? {});
  const providers = merged['providers'];
  if (typeof providers !== 'object' || providers === null || Array.isArray(providers)) return undefined;
  const provider = (providers as Record<string, unknown>)[MANAGED_KIMI_CODE_PROVIDER_KEY];
  if (typeof provider !== 'object' || provider === null || Array.isArray(provider)) return undefined;
  const oauth = (provider as Record<string, unknown>)['oauth'];
  if (typeof oauth !== 'object' || oauth === null || Array.isArray(oauth)) return undefined;
  const record = oauth as Record<string, unknown>;
  if (typeof record['key'] !== 'string' || record['key'].length === 0) return undefined;
  const rawHost = record['oauthHost'];
  const oauthHost = typeof rawHost === 'string' && rawHost.length > 0 ? rawHost : undefined;
  return { key: record['key'], oauthHost };
}

/** Region for a no-flag `kimi login` / `kimi acp --login`: a fresh install
    follows the resolved region (env/marker/default); the default slot (only
    ever a mainland-cn login) re-pins the profile explicitly; a scoped slot —
    a global login, or a custom env persisted with only KIKI_CODE_BASE_URL and
    no oauthHost — keeps its configured hosts (`undefined`). */
export function regionForBareLogin(ref: PersistedKimiOAuthRef | undefined): KimiRegion | undefined {
  if (ref === undefined) return currentKimiRegion();
  return ref.key === KIMI_CODE_OAUTH_KEY ? 'mainland-cn' : undefined;
}

export function currentKimiRegion(): KimiRegion {
  if (cached === undefined) {
    const persisted = persistedKimiOAuthRef();
    cached = resolveKimiRegion({
      configuredOAuthHost: persisted?.oauthHost,
      configuredOAuthKey: persisted?.key,
      readMarker: process.env['KIKI_CODE_REGION_MARKER'] !== 'off',
    });
  }
  return cached;
}

export function currentKimiProfile(): KimiRegionProfile {
  return KIMI_REGION_PROFILES[currentKimiRegion()];
}

/** Drop the cache and re-resolve. Call after login/logout rewrote config. */
export function refreshKimiRegion(): KimiRegion {
  cached = undefined;
  return currentKimiRegion();
}
