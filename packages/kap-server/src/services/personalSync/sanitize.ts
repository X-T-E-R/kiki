import type { IConfigRegistry } from '@kiki/agent-core-v2';
import { classifyConfigSyncScope, isMachineSpecificStringValue } from '@kiki/agent-core-v2/app/config/configLayers';
import { isPortableMcpField, type SpaceUnit, type Units } from '../portableSpace/treeProjection';

const PERSONAL_CONFIG_BLOCKLIST = new Set([
  'disabled_skills',
  'disabled_named_profiles',
  'default_permission_mode',
  'extra_skill_dirs',
]);

const SECRET_FIELD_PATTERN =
  /(?:auth|bearer|token|secret|password|api.?key|private.?key|cookie|access.?key|signature|credential|session|^x[-_]access$)/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Strips userinfo credentials and all query parameters from network URLs while leaving clean URLs untouched. */
export function sanitizeUrlString(raw: string): string {
  const trimmed = raw.trim();
  if (!/^(?:https?|wss?|git|ssh):\/\//i.test(trimmed) || !URL.canParse(trimmed)) return raw;
  const parsed = new URL(trimmed);
  if (parsed.username === '' && parsed.password === '' && parsed.search === '') return raw;
  parsed.username = '';
  parsed.password = '';
  parsed.search = '';
  return parsed.toString();
}

function sameSanitizedUrlBase(existing: unknown, incoming: unknown): boolean {
  if (typeof existing !== 'string' || typeof incoming !== 'string') return false;
  return sanitizeUrlString(existing) === sanitizeUrlString(incoming);
}

/** Recursively removes machine-specific string values, secret fields, and URL query/userinfo credentials from structured portable payloads. */
export function sanitizePortableValue(
  value: unknown,
  path: readonly string[],
  options?: { stripSecretKeys?: boolean },
): unknown {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^(?:https?|wss?|git|ssh):\/\//i.test(trimmed) && URL.canParse(trimmed)) {
      return sanitizeUrlString(trimmed);
    }
    if (isMachineSpecificStringValue(value, path)) return undefined;
    return value;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const entry of value) {
      const filtered = sanitizePortableValue(entry, path, options);
      if (filtered !== undefined) out.push(filtered);
    }
    return out;
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (options?.stripSecretKeys && SECRET_FIELD_PATTERN.test(key)) continue;
      const filtered = sanitizePortableValue(entry, [...path, key], options);
      if (filtered !== undefined) out[key] = filtered;
    }
    return out;
  }
  return value;
}

/** Applies personal-sync egress filtering across config, mcp, and extensions units in place. */
export function sanitizeUnitsForPersonalSync(units: Units): void {
  for (const [id, unit] of Array.from(units)) {
    if (unit.domain === 'credentials' || unit.domain === 'sessions' || unit.domain === 'plugins') {
      units.delete(id);
      continue;
    }
    if (unit.value === undefined || Buffer.isBuffer(unit.value)) continue;
    if (unit.domain === 'config') {
      const keyParts = unit.key[0]?.startsWith('config.') ? unit.key.slice(1) : unit.key;
      const section = keyParts[0] ?? '';
      if (PERSONAL_CONFIG_BLOCKLIST.has(section)) {
        units.delete(id);
        continue;
      }
      const filtered = sanitizePortableValue(unit.value, keyParts);
      if (filtered === undefined) units.delete(id);
      else if (filtered !== unit.value) units.set(id, { ...unit, value: filtered });
      continue;
    }
    if (unit.domain === 'mcp') {
      const filtered = sanitizePortableValue(unit.value, unit.key);
      if (filtered === undefined) units.delete(id);
      else if (filtered !== unit.value) units.set(id, { ...unit, value: filtered });
      continue;
    }
    if (unit.domain === 'skills' && unit.key[0] === 'skill_repos') {
      const filtered = sanitizePortableValue(unit.value, unit.key, { stripSecretKeys: true });
      if (filtered === undefined) units.delete(id);
      else if (filtered !== unit.value) units.set(id, { ...unit, value: filtered });
    }
  }
}

/** Returns a sanitized clone of a unit safe for conflict summaries, previews, and persisted conflict snapshots. */
export function sanitizedUnitView(unit: SpaceUnit | undefined): SpaceUnit | undefined {
  if (!unit || unit.domain === 'credentials') return undefined;
  if (unit.value === undefined || Buffer.isBuffer(unit.value)) return unit;
  const keyParts = unit.domain === 'config' && unit.key[0]?.startsWith('config.') ? unit.key.slice(1) : unit.key;
  const filtered = sanitizePortableValue(unit.value, keyParts, {
    stripSecretKeys: unit.domain === 'skills' || unit.domain === 'plugins',
  });
  return { ...unit, value: filtered };
}

/** Builds a bounded sanitized preview string for conflict inspection. */
export function sanitizedConflictPreview(unit: SpaceUnit | undefined): string | undefined {
  const safe = sanitizedUnitView(unit);
  if (!safe || safe.value === undefined) return undefined;
  if (Buffer.isBuffer(safe.value)) {
    if (safe.value.includes(0)) return undefined;
    return safe.value.toString('utf8').slice(0, 4000);
  }
  try {
    return JSON.stringify(safe.value, null, 2).slice(0, 4000);
  } catch {
    return undefined;
  }
}

/** Builds a bounded sanitized one-line summary for conflict listings. */
export function sanitizedUnitSummary(unit: SpaceUnit | undefined): string | undefined {
  if (!unit) return undefined;
  if (unit.domain === 'credentials') return 'Credential (masked)';
  const safe = sanitizedUnitView(unit);
  if (!safe || safe.value === undefined) return undefined;
  return Buffer.isBuffer(safe.value) ? `${safe.value.length} bytes` : JSON.stringify(safe.value).slice(0, 256);
}

function isMachineLocalLeaf(
  domain: 'config' | 'mcp' | 'extensions',
  keyPath: readonly string[],
  value: unknown,
  registry?: Pick<IConfigRegistry, 'getSection'>,
): boolean {
  if (domain === 'config') {
    if (classifyConfigSyncScope(keyPath[0] ?? '', keyPath.slice(1), registry, { unknownSectionScope: 'machine' }) !== 'portable') {
      return true;
    }
    return isMachineSpecificStringValue(value, keyPath);
  }
  if (domain === 'mcp') {
    const fieldPath = keyPath.slice(1);
    return !isPortableMcpField(fieldPath, value);
  }
  const leaf = keyPath.at(-1) ?? '';
  if (SECRET_FIELD_PATTERN.test(leaf)) return true;
  return isMachineSpecificStringValue(value, keyPath);
}

/** Merges an incoming portable patch into an existing target object, replacing portable leaves (including deletions) while preserving target machine-local leaves under the exact projection ownership rules. */
export function mergePortablePatch(
  domain: 'config' | 'mcp' | 'extensions',
  keyPath: readonly string[],
  existing: unknown,
  incoming: unknown,
  registry?: Pick<IConfigRegistry, 'getSection'>,
): unknown {
  if (typeof existing === 'string' && typeof incoming === 'string') {
    if (sameSanitizedUrlBase(existing, incoming) && existing !== incoming) return existing;
    return incoming;
  }
  if (!isRecord(existing) || !isRecord(incoming)) return incoming;
  const merged: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(existing)) merged[key] = value;
  for (const [key, value] of Object.entries(incoming)) {
    merged[key] = mergePortablePatch(domain, [...keyPath, key], merged[key], value, registry);
  }
  prunePortableRemovals(domain, keyPath, merged, incoming, registry);
  return merged;
}

/** Removes portable leaves absent from `incoming` while retaining target machine-local leaves. */
export function prunePortableRemovals(
  domain: 'config' | 'mcp' | 'extensions',
  keyPath: readonly string[],
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>,
  registry?: Pick<IConfigRegistry, 'getSection'>,
): void {
  for (const key of Object.keys(existing)) {
    const childPath = [...keyPath, key];
    const currentValue = existing[key];
    if (isRecord(currentValue)) {
      if (isRecord(incoming[key])) {
        prunePortableRemovals(domain, childPath, currentValue, incoming[key], registry);
        if (Object.keys(currentValue).length === 0 && !isMachineLocalLeaf(domain, childPath, currentValue, registry)) {
          delete existing[key];
        }
      } else if (!(key in incoming)) {
        if (!isMachineLocalLeaf(domain, childPath, currentValue, registry)) {
          const cleaned = { ...currentValue };
          prunePortableRemovals(domain, childPath, cleaned, {}, registry);
          if (Object.keys(cleaned).length === 0) delete existing[key];
          else existing[key] = cleaned;
        }
      }
      continue;
    }
    if (!(key in incoming) && !isMachineLocalLeaf(domain, childPath, currentValue, registry)) {
      delete existing[key];
    }
  }
}
