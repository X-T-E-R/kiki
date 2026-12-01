import { isDeepStrictEqual } from 'node:util';

export interface RecordDiff {
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly changed: readonly string[];
}

export function isEmptyDiff(diff: RecordDiff): boolean {
  return diff.added.length === 0 && diff.removed.length === 0 && diff.changed.length === 0;
}

export function diffRecords<T>(
  previous: Readonly<Record<string, T>> | undefined,
  current: Readonly<Record<string, T>> | undefined,
): RecordDiff {
  const prev = previous ?? {};
  const curr = current ?? {};
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  for (const key of Object.keys(curr)) {
    if (!(key in prev)) {
      added.push(key);
    } else if (!deepEqual(prev[key], curr[key])) {
      changed.push(key);
    }
  }
  for (const key of Object.keys(prev)) {
    if (!(key in curr)) {
      removed.push(key);
    }
  }
  return { added, removed, changed };
}

function hasNullProtoObject(value: unknown, seen: Set<object>): boolean {
  if (typeof value !== 'object' || value === null) return false;
  if (seen.has(value)) return false;
  seen.add(value);
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto === null) return true;
  if (Array.isArray(value) || proto === Object.prototype) {
    for (const key of Reflect.ownKeys(value)) {
      if (Array.isArray(value) && key === 'length') continue;
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (desc !== undefined && 'value' in desc && hasNullProtoObject(desc.value, seen)) {
        return true;
      }
    }
  }
  return false;
}

function normalizeNullPrototypes(value: unknown, clones: WeakMap<object, unknown>): unknown {
  if (typeof value !== 'object' || value === null) return value;
  if (clones.has(value)) return clones.get(value);
  const proto: unknown = Object.getPrototypeOf(value);
  if (Array.isArray(value)) {
    const copy = new Array<unknown>(value.length);
    clones.set(value, copy);
    for (const key of Reflect.ownKeys(value)) {
      if (key === 'length') continue;
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (desc === undefined) continue;
      if ('value' in desc) {
        Object.defineProperty(copy, key, { ...desc, value: normalizeNullPrototypes(desc.value, clones) });
      } else {
        Object.defineProperty(copy, key, desc);
      }
    }
    return copy;
  }
  if (proto === null || proto === Object.prototype) {
    const copy: Record<PropertyKey, unknown> = {};
    clones.set(value, copy);
    for (const key of Reflect.ownKeys(value)) {
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (desc === undefined) continue;
      if ('value' in desc) {
        Object.defineProperty(copy, key, { ...desc, value: normalizeNullPrototypes(desc.value, clones) });
      } else {
        Object.defineProperty(copy, key, desc);
      }
    }
    return copy;
  }
  return value;
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (isDeepStrictEqual(a, b)) return true;
  if (!hasNullProtoObject(a, new Set()) && !hasNullProtoObject(b, new Set())) return false;
  return isDeepStrictEqual(
    normalizeNullPrototypes(a, new WeakMap()),
    normalizeNullPrototypes(b, new WeakMap()),
  );
}
