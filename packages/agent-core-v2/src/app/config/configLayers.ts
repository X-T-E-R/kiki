import { deepMerge, isPlainObject } from './configPure';
import type { ConfigOrigin, ConfigSyncScope, IConfigRegistry } from './config';
import { snakeToCamel } from './toml';
import { DEFAULT_NOTIFICATIONS_CONFIG, NOTIFICATIONS_SECTION } from '#/app/notifications/configSection';

export const LOCAL_CONFIG_KEY = 'config.local.toml';

const PORTABLE_DEFAULT_DOMAINS = new Set([
  'schemaVersion',
  'defaultModel',
  'defaultProvider',
  'thinking',
  'prompt',
  'modelSwitchPreferences',
  'requestIdentity',
  'requestCompression',
  'responsesWebSocket',
  'anthropicMessageThreads',
  'models',
  'modelAliases',
  'providers',
  'notifications',
  'toolPolicy',
  'permissionRules',
  'experimental',
  'recipes',
  'agents',
  'subagent',
  'memory',
  'permission',
  'defaultPermissionMode',
  'defaultPlanMode',
  'plan',
  'loopControl',
  'sessionTitle',
  'fastModel',
  'tokenCounting',
  'image',
  'optionalCapabilities',
  'pluginSettings',
  'requestGovernance',
  'nbSearch',
  'errorTelemetry',
  'retry',
  'disabledSkills',
  'disabledNamedProfiles',
  'skipBuiltinProfileInstallation',
]);

const MACHINE_ONLY_DOMAINS = new Set([
  'credentials',
  'cpuWorkers',
  'sessionManager',
  'ssh',
  'browser',
  'computer',
  'search',
  'agentExecutorInstances',
  'modelRoutingScripts',
  'log',
  'gateway',
  'worktrees',
  'relay',
]);

export const MACHINE_KEY_PATTERN =
  /(?:^|_|-)(?:path|dir|root|bin|binary|executable|socket|port|host|hostname|listen|bind|address|cwd|home|gpu|cuda|metal|vulkan|hardware|device|display|workers|threads|heap|rss|memory_mb|driver|proxy|cert|key_file|identity_file)(?:$|_|-)/i;

const SECRET_KEY_PATTERN =
  /(?:apikey|accesskey|token|secret|password|authorization|privatekey|cookie|auth|credential|bearer|signature)$/i;

const CUSTOM_HEADER_CONTAINER_PATTERN = /^custom[_-]?headers$/i;

const SECRET_HEADER_VALUE_PATTERN = /^(?:bearer|basic|token)\s+\S+|^sk-[a-z0-9_-]{8,}/i;

export function mergeConfigLayers(
  base: Record<string, unknown>,
  home: Record<string, unknown>,
  local?: Record<string, unknown>,
): Record<string, unknown> {
  const merged = deepMerge(base, home);
  return local === undefined || Object.keys(local).length === 0 ? merged : deepMerge(merged, local);
}

export function selectSpaceBaseConfig(
  base: Record<string, unknown>,
  follow: boolean,
  selections?: Record<string, { mode: 'follow' | 'fixed' }>,
): Record<string, unknown> {
  const result = structuredClone(follow ? base : {});
  for (const [id, selection] of Object.entries(selections ?? {})) {
    if (!id.startsWith('config:')) continue;
    const path = id.slice(7).split('.');
    let target = result;
    let source: unknown = base;
    for (const key of path.slice(0, -1)) {
      if (!isPlainObject(target[key])) target[key] = {};
      target = target[key] as Record<string, unknown>;
      source = isPlainObject(source) ? source[key] : undefined;
    }
    const key = path.at(-1)!;
    const value = isPlainObject(source) ? source[key] : undefined;
    if (selection.mode === 'follow' && value !== undefined) target[key] = value;
    else delete target[key];
  }
  return result;
}

export function leafOrigins(
  value: unknown,
  base: unknown,
  home: unknown,
  validated: unknown,
  memory: unknown,
  envFields: ReadonlySet<string>,
  preset?: unknown,
  local?: unknown,
): Record<string, ConfigOrigin> {
  const result: Record<string, ConfigOrigin> = {};
  const at = (root: unknown, path: readonly string[]): unknown =>
    path.reduce<unknown>(
      (current, part) => (isPlainObject(current) ? current[part] : undefined),
      root,
    );
  const visit = (entry: unknown, path: string[]): void => {
    if (isPlainObject(entry) && Object.keys(entry).length > 0) {
      for (const [key, child] of Object.entries(entry)) visit(child, [...path, key]);
      return;
    }
    const key = path.join('.');
    const hasMemory = at(memory, path) !== undefined;
    const fromEnv =
      envFields.has(key) ||
      (at(validated, path) !== undefined && at(validated, path) !== entry && !hasMemory);
    result[key] = hasMemory
      ? 'memory'
      : fromEnv
        ? 'env'
        : at(local, path) !== undefined
          ? 'local'
          : at(home, path) !== undefined
            ? 'home'
            : at(base, path) !== undefined
              ? 'base'
              : at(preset, path) !== undefined
                ? 'preset'
                : 'default';
  };
  visit(value, []);
  return result;
}

/** Classifies whether a config domain/path is portable or machine-local; unknown sections fail closed to machine-local unless the caller explicitly opts into portable round-tripping, while key-level secret and machine-hardware patterns always stay machine-local. */
export function classifyConfigSyncScope(
  domain: string,
  keyPath: readonly string[] = [],
  registry?: Pick<IConfigRegistry, 'getSection'>,
  options?: { unknownSectionScope?: ConfigSyncScope },
): ConfigSyncScope {
  const camelDomain = snakeToCamel(domain);
  if (camelDomain === NOTIFICATIONS_SECTION && keyPath[0] === 'credential_values') return 'machine';
  if (camelDomain === 'experimental' && keyPath[0] !== undefined && keyPath[0] !== 'recipes') return 'machine';
  for (let i = 0; i < keyPath.length; i++) {
    const segment = keyPath[i]!;
    const compact = segment.replaceAll(/[_-]/g, '').toLowerCase();
    if (SECRET_KEY_PATTERN.test(compact)) return 'machine';
    if (camelDomain === 'providers' && (compact === 'env' || compact === 'trusttier')) return 'machine';
    const parent = i > 0 ? keyPath[i - 1]! : '';
    if (CUSTOM_HEADER_CONTAINER_PATTERN.test(parent) && /(?:auth|token|secret|key|cookie|session|credential|bearer|signature|pass)/i.test(segment)) {
      return 'machine';
    }
    const snakeSegment = segment.replaceAll(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
    if (snakeSegment !== 'display_name' && MACHINE_KEY_PATTERN.test(snakeSegment)) return 'machine';
  }
  if (MACHINE_ONLY_DOMAINS.has(camelDomain)) return 'machine';
  const section = registry?.getSection(camelDomain);
  if (section?.syncScope !== undefined) return section.syncScope;
  if (PORTABLE_DEFAULT_DOMAINS.has(camelDomain)) return 'portable';
  return options?.unknownSectionScope ?? 'machine';
}

export function isMachineSpecificStringValue(value: unknown, path: readonly string[] = []): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (/^(?:[A-Za-z]:[\\/]|\\\\|~\/|\/(?:Users|home|opt|var|etc|tmp|Volumes|srv|mnt|run|root|usr|bin|sbin|lib|dev|proc|sys|Library|Applications|private)\/)/.test(trimmed)) return true;
  if (/^(?:https?|wss?|git|ssh):\/\//i.test(trimmed) && URL.canParse(trimmed)) {
    const parsed = new URL(trimmed);
    if (parsed.username !== '' || parsed.password !== '') return true;
  }
  const inCustomHeaders = path.some((segment) => CUSTOM_HEADER_CONTAINER_PATTERN.test(segment));
  if (inCustomHeaders && SECRET_HEADER_VALUE_PATTERN.test(trimmed)) return true;
  return false;
}

function filterConfigBySyncScope(
  rawSnake: Record<string, unknown>,
  targetScope: ConfigSyncScope,
  registry?: Pick<IConfigRegistry, 'getSection'>,
  options?: { unknownSectionScope?: ConfigSyncScope },
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const visit = (domain: string, value: unknown, path: readonly string[]): unknown => {
    if (Array.isArray(value)) {
      const baseScope = classifyConfigSyncScope(domain, path, registry, options);
      if (targetScope === 'portable') {
        if (baseScope !== 'portable') return undefined;
        const filtered = value
          .map((item) => visit(domain, item, path))
          .filter((item) => item !== undefined);
        return filtered.length > 0 || value.length === 0 ? filtered : undefined;
      }
      if (baseScope === 'machine') return structuredClone(value);
      const machineItems = value
        .map((item) => visit(domain, item, path))
        .filter((item) => item !== undefined);
      return machineItems.length > 0 ? machineItems : undefined;
    }
    if (isPlainObject(value)) {
      if (Object.keys(value).length === 0) {
        return classifyConfigSyncScope(domain, path, registry, options) === targetScope ? {} : undefined;
      }
      const childOut: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value)) {
        const filtered = visit(domain, entry, [...path, key]);
        if (filtered !== undefined) childOut[key] = filtered;
      }
      return Object.keys(childOut).length > 0 ? childOut : undefined;
    }
    const baseScope = classifyConfigSyncScope(domain, path, registry, options);
    const effectiveScope: ConfigSyncScope =
      baseScope === 'portable' && isMachineSpecificStringValue(value, path) ? 'machine' : baseScope;
    return effectiveScope === targetScope ? structuredClone(value) : undefined;
  };
  for (const [key, entry] of Object.entries(rawSnake)) {
    const filtered = visit(key, entry, []);
    if (filtered !== undefined) out[key] = filtered;
  }
  return out;
}

/** Completes a portable notifications layer without dropping owner-local settings or credentials. */
export function mergePortableNotifications(existing: unknown, incoming: unknown): typeof DEFAULT_NOTIFICATIONS_CONFIG {
  return deepMerge(deepMerge(structuredClone(DEFAULT_NOTIFICATIONS_CONFIG), existing), incoming);
}

/** Extracts only portable configuration entries suitable for cross-machine sync; `unknownSectionScope` defaults to fail-closed `'machine'` and may be raised to `'portable'` by round-trip-preserving sync owners. */
export function extractPortableConfigLayer(
  rawSnake: Record<string, unknown>,
  registry?: Pick<IConfigRegistry, 'getSection'>,
  options?: { unknownSectionScope?: ConfigSyncScope },
): Record<string, unknown> {
  const result = filterConfigBySyncScope(rawSnake, 'portable', registry, options);
  if (isPlainObject(rawSnake[NOTIFICATIONS_SECTION])) result[NOTIFICATIONS_SECTION] = mergePortableNotifications(undefined, result[NOTIFICATIONS_SECTION]);
  return result;
}

/** Extracts machine-local configuration entries that stay pinned to this host. */
export function extractMachineLocalConfigLayer(
  rawSnake: Record<string, unknown>,
  registry?: Pick<IConfigRegistry, 'getSection'>,
): Record<string, unknown> {
  return filterConfigBySyncScope(rawSnake, 'machine', registry);
}
