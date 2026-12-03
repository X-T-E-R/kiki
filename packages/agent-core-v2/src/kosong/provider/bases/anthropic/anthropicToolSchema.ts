import { isDeepStrictEqual } from 'node:util';
import type { Tool as AnthropicTool } from '@anthropic-ai/sdk/resources/messages/messages.js';

type JsonRecord = Record<string, unknown>;
type AdditionalPropertiesSpec = boolean | JsonRecord | undefined;

const ROOT_COMBINATOR_KEYS = ['oneOf', 'anyOf', 'allOf', 'not'] as const;
const STRIPPED_ROOT_COMBINATOR_SEGMENTS = new Set<string>(ROOT_COMBINATOR_KEYS);
const NON_SCHEMA_LITERAL_KEYS = new Set(['const', 'enum', 'default', 'examples']);
const RETAINED_ROOT_SCHEMA_KEYS = new Set([
  '$defs',
  'definitions',
  'patternProperties',
  'dependentSchemas',
  'dependencies',
  'propertyNames',
  'unevaluatedProperties',
]);
const ENUM_CANDIDATE_KEYS = new Set(['const', 'enum', 'type', 'description', 'title']);
const CONJUNCTION_FORBIDDEN_KEYS = new Set([
  'oneOf',
  'anyOf',
  'allOf',
  'not',
  'if',
  'then',
  'else',
  '$ref',
]);
const STRUCTURAL_SIBLING_KEYS = new Set([
  'properties',
  'required',
  'additionalProperties',
  'allOf',
  'oneOf',
  'anyOf',
  'type',
]);
const STRIPPED_ROOT_KEYS = new Set([
  'oneOf',
  'anyOf',
  'allOf',
  'not',
  '$ref',
  'type',
  'properties',
  'required',
  'additionalProperties',
]);

interface ObjectContribution {
  readonly properties: JsonRecord;
  readonly required: string[];
  readonly additionalProperties: AdditionalPropertiesSpec;
}

interface EnumCandidate {
  readonly type?: string;
  readonly values: unknown[];
  readonly description?: string;
  readonly title?: string;
}

interface HoistedDefsState {
  readonly byPointer: Map<string, string>;
  readonly defs: JsonRecord;
  readonly existingNames: Set<string>;
}

function isPlainObject(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function withoutDescription(record: JsonRecord): JsonRecord {
  if (!Object.hasOwn(record, 'description')) return record;
  const { description: _description, ...rest } = record;
  return rest;
}

function mergeDescriptions(leftRaw: unknown, rightRaw: unknown): string | undefined {
  const left = typeof leftRaw === 'string' ? leftRaw.trim() : '';
  const right = typeof rightRaw === 'string' ? rightRaw.trim() : '';
  if (left.length === 0) return right.length > 0 ? right : undefined;
  if (right.length === 0 || left === right) return left;
  if (left.split(' | ').includes(right)) return left;
  return `${left} | ${right}`;
}

function withMergedDescription(base: JsonRecord, incomingDescription: unknown): JsonRecord {
  const merged = mergeDescriptions(base['description'], incomingDescription);
  if (merged === undefined) {
    return withoutDescription(base);
  }
  return { ...base, description: merged };
}

function appendUniqueStrings(target: readonly string[], incoming: readonly unknown[]): string[] {
  const result = [...target];
  const seen = new Set(target);
  for (const item of incoming) {
    if (typeof item === 'string' && !seen.has(item)) {
      seen.add(item);
      result.push(item);
    }
  }
  return result;
}

function isStrippedRootPointer(pointer: string): boolean {
  if (!pointer.startsWith('#/')) return false;
  const firstSegment = pointer.slice(2).split('/', 1)[0];
  return firstSegment !== undefined && STRIPPED_ROOT_COMBINATOR_SEGMENTS.has(firstSegment);
}

function resolveLocalSchemaTarget(
  root: JsonRecord,
  pointer: string,
): JsonRecord | boolean | undefined {
  if (!pointer.startsWith('#/')) return undefined;
  const segments = pointer.slice(2).split('/');
  let current: unknown = root;
  for (const rawSegment of segments) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSegment);
    } catch {
      decoded = rawSegment;
    }
    const key = decoded.replaceAll('~1', '/').replaceAll('~0', '~');
    if (Array.isArray(current)) {
      if (!/^(0|[1-9]\d*)$/.test(key)) return undefined;
      const index = Number(key);
      if (index >= current.length) return undefined;
      current = current[index];
      continue;
    }
    if (!isPlainObject(current) || !Object.hasOwn(current, key)) return undefined;
    current = current[key];
  }
  if (typeof current === 'boolean' || isPlainObject(current)) return current;
  return undefined;
}

function resolveLocalPointer(root: JsonRecord, pointer: string): JsonRecord | undefined {
  const target = resolveLocalSchemaTarget(root, pointer);
  return isPlainObject(target) ? target : undefined;
}

function containsPointerRef(node: unknown, targetPointer: string): boolean {
  if (Array.isArray(node)) {
    return node.some((item) => containsPointerRef(item, targetPointer));
  }
  if (!isPlainObject(node)) return false;
  if (node['$ref'] === targetPointer) return true;
  return Object.entries(node).some(
    ([key, value]) => !NON_SCHEMA_LITERAL_KEYS.has(key) && containsPointerRef(value, targetPointer),
  );
}

function allocateHoistedDefName(pointer: string, state: HoistedDefsState): string {
  const rawBase = pointer
    .slice(2)
    .split('/')
    .map((segment) => segment.replaceAll(/[^A-Za-z0-9_]/g, '_'))
    .filter((segment) => segment.length > 0)
    .join('_');
  const base = rawBase.length > 0 ? `projected_${rawBase}` : 'projected_ref';
  let candidate = base;
  let suffix = 1;
  while (state.existingNames.has(candidate)) {
    candidate = `${base}_${String(suffix)}`;
    suffix += 1;
  }
  state.existingNames.add(candidate);
  return candidate;
}

function resolveStrippedRootRefs(
  value: unknown,
  root: JsonRecord,
  hoisted: HoistedDefsState,
  seenRefs: ReadonlySet<string>,
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => resolveStrippedRootRefs(item, root, hoisted, seenRefs));
  }
  if (!isPlainObject(value)) return value;

  const ref = value['$ref'];
  if (typeof ref === 'string' && isStrippedRootPointer(ref)) {
    const existingHoisted = hoisted.byPointer.get(ref);
    if (existingHoisted !== undefined) {
      const rewritten: JsonRecord = { ...value, $ref: `#/$defs/${existingHoisted}` };
      for (const [key, entry] of Object.entries(rewritten)) {
        if (key === '$ref' || NON_SCHEMA_LITERAL_KEYS.has(key)) continue;
        rewritten[key] = resolveStrippedRootRefs(entry, root, hoisted, seenRefs);
      }
      return rewritten;
    }

    const target = resolveLocalSchemaTarget(root, ref);
    if (typeof target === 'boolean') {
      return target;
    }
    if (target !== undefined) {
      if (seenRefs.has(ref) || containsPointerRef(target, ref)) {
        const defName = allocateHoistedDefName(ref, hoisted);
        hoisted.byPointer.set(ref, defName);
        hoisted.defs[defName] = resolveStrippedRootRefs(
          structuredClone(target),
          root,
          hoisted,
          new Set([...seenRefs, ref]),
        );
        const rewritten: JsonRecord = { ...value, $ref: `#/$defs/${defName}` };
        for (const [key, entry] of Object.entries(rewritten)) {
          if (key === '$ref' || NON_SCHEMA_LITERAL_KEYS.has(key)) continue;
          rewritten[key] = resolveStrippedRootRefs(entry, root, hoisted, seenRefs);
        }
        return rewritten;
      }

      const inlinedTarget = resolveStrippedRootRefs(
        structuredClone(target),
        root,
        hoisted,
        new Set([...seenRefs, ref]),
      );
      const siblingEntries = Object.entries(value).filter(([key]) => key !== '$ref');
      if (siblingEntries.length === 0) {
        return inlinedTarget;
      }
      if (isPlainObject(inlinedTarget)) {
        const merged: JsonRecord = { ...inlinedTarget };
        for (const [key, entry] of siblingEntries) {
          merged[key] = NON_SCHEMA_LITERAL_KEYS.has(key)
            ? entry
            : resolveStrippedRootRefs(entry, root, hoisted, seenRefs);
        }
        return merged;
      }
      return inlinedTarget;
    }
  }

  const next: JsonRecord = {};
  for (const [key, entry] of Object.entries(value)) {
    next[key] = NON_SCHEMA_LITERAL_KEYS.has(key)
      ? entry
      : resolveStrippedRootRefs(entry, root, hoisted, seenRefs);
  }
  return next;
}

function resolveBranchRef(
  node: JsonRecord,
  root: JsonRecord,
  seenRefs: ReadonlySet<string>,
): { readonly node: JsonRecord; readonly seenRefs: ReadonlySet<string> } {
  let current = node;
  let seen = seenRefs;
  while (typeof current['$ref'] === 'string') {
    const ref = current['$ref'];
    if (seen.has(ref)) break;
    const target = resolveLocalPointer(root, ref);
    if (target === undefined) break;
    seen = new Set([...seen, ref]);
    const clonedTarget = structuredClone(target);
    const siblings: JsonRecord = {};
    let hasStructuralSibling = false;
    for (const [key, value] of Object.entries(current)) {
      if (key === '$ref') continue;
      if (STRUCTURAL_SIBLING_KEYS.has(key)) {
        hasStructuralSibling = true;
      }
      siblings[key] = value;
    }
    if (hasStructuralSibling) {
      return { node: { allOf: [clonedTarget, siblings] }, seenRefs: seen };
    }
    current = clonedTarget;
  }
  return { node: current, seenRefs: seen };
}

function excludesObjectType(node: JsonRecord): boolean {
  const type = node['type'];
  if (typeof type === 'string') return type !== 'object';
  if (Array.isArray(type)) return !type.includes('object');
  return false;
}

function inferPrimitiveType(values: readonly unknown[]): string | undefined {
  if (values.length === 0) return undefined;
  let inferred: string | undefined;
  for (const value of values) {
    const kind = value === null ? 'null' : typeof value;
    if (kind !== 'string' && kind !== 'number' && kind !== 'boolean' && kind !== 'null') {
      return undefined;
    }
    if (inferred === undefined) {
      inferred = kind;
    } else if (inferred !== kind) {
      return undefined;
    }
  }
  return inferred;
}

function isCompatibleWithType(values: readonly unknown[], explicitType: string): boolean {
  switch (explicitType) {
    case 'string':
      return values.every((value) => typeof value === 'string');
    case 'boolean':
      return values.every((value) => typeof value === 'boolean');
    case 'null':
      return values.every((value) => value === null);
    case 'number':
      return values.every((value) => typeof value === 'number');
    case 'integer':
      return values.every((value) => typeof value === 'number' && Number.isInteger(value));
    default:
      return false;
  }
}

function extractEnumCandidate(schema: JsonRecord): EnumCandidate | undefined {
  const hasConst = Object.hasOwn(schema, 'const');
  const hasEnum = Array.isArray(schema['enum']);
  if (!hasConst && !hasEnum) return undefined;
  for (const key of Object.keys(schema)) {
    if (!ENUM_CANDIDATE_KEYS.has(key)) return undefined;
  }
  if (schema['type'] !== undefined && typeof schema['type'] !== 'string') return undefined;
  const values = hasConst ? [schema['const']] : (schema['enum'] as unknown[]);
  if (values.length === 0) return undefined;
  return {
    type: typeof schema['type'] === 'string' ? schema['type'] : undefined,
    values,
    description: typeof schema['description'] === 'string' ? schema['description'] : undefined,
    title: typeof schema['title'] === 'string' ? schema['title'] : undefined,
  };
}

function resolveCompatibleEnumType(
  left: EnumCandidate,
  right: EnumCandidate,
): { readonly compatible: boolean; readonly type?: string } {
  if (left.type !== undefined && right.type !== undefined) {
    if (left.type === right.type) return { compatible: true, type: left.type };
    if (
      (left.type === 'integer' && right.type === 'number') ||
      (left.type === 'number' && right.type === 'integer')
    ) {
      return { compatible: true, type: 'number' };
    }
    return { compatible: false };
  }
  if (left.type !== undefined) {
    return isCompatibleWithType(right.values, left.type)
      ? { compatible: true, type: left.type }
      : { compatible: false };
  }
  if (right.type !== undefined) {
    return isCompatibleWithType(left.values, right.type)
      ? { compatible: true, type: right.type }
      : { compatible: false };
  }
  const leftInferred = inferPrimitiveType(left.values);
  const rightInferred = inferPrimitiveType(right.values);
  if (leftInferred !== undefined && leftInferred === rightInferred) {
    return { compatible: true };
  }
  return { compatible: false };
}

function tryMergeEnumCandidates(left: JsonRecord, right: JsonRecord): JsonRecord | undefined {
  const leftCandidate = extractEnumCandidate(left);
  const rightCandidate = extractEnumCandidate(right);
  if (leftCandidate === undefined || rightCandidate === undefined) return undefined;
  const resolvedType = resolveCompatibleEnumType(leftCandidate, rightCandidate);
  if (!resolvedType.compatible) return undefined;

  const mergedValues: unknown[] = [];
  for (const value of [...leftCandidate.values, ...rightCandidate.values]) {
    if (!mergedValues.some((existing) => isDeepStrictEqual(existing, value))) {
      mergedValues.push(structuredClone(value));
    }
  }

  const merged: JsonRecord = {};
  if (resolvedType.type !== undefined) {
    merged['type'] = resolvedType.type;
  }
  merged['enum'] = mergedValues;
  const mergedTitle = leftCandidate.title ?? rightCandidate.title;
  if (mergedTitle !== undefined) {
    merged['title'] = mergedTitle;
  }
  const mergedDescription = mergeDescriptions(leftCandidate.description, rightCandidate.description);
  if (mergedDescription !== undefined) {
    merged['description'] = mergedDescription;
  }
  return merged;
}

function unwrapPureCombinator(node: JsonRecord, key: 'anyOf' | 'allOf'): JsonRecord[] {
  const entries = node[key];
  if (
    Array.isArray(entries) &&
    Object.keys(node).length === 1 &&
    entries.every((item) => isPlainObject(item))
  ) {
    return entries;
  }
  return [node];
}

function mergeUnionPropertySchemas(existing: unknown, incoming: unknown): unknown {
  if (!isPlainObject(existing) || !isPlainObject(incoming)) {
    return existing;
  }
  if (isDeepStrictEqual(existing, incoming)) return existing;
  if (isDeepStrictEqual(withoutDescription(existing), withoutDescription(incoming))) {
    return withMergedDescription(existing, incoming['description']);
  }
  const mergedEnum = tryMergeEnumCandidates(existing, incoming);
  if (mergedEnum !== undefined) return mergedEnum;

  const candidates: JsonRecord[] = [];
  for (const item of [
    ...unwrapPureCombinator(existing, 'anyOf'),
    ...unwrapPureCombinator(incoming, 'anyOf'),
  ]) {
    let absorbed = false;
    for (let i = 0; i < candidates.length; i += 1) {
      const current = candidates[i]!;
      if (isDeepStrictEqual(current, item)) {
        absorbed = true;
        break;
      }
      if (isDeepStrictEqual(withoutDescription(current), withoutDescription(item))) {
        candidates[i] = withMergedDescription(current, item['description']);
        absorbed = true;
        break;
      }
      const combinedEnum = tryMergeEnumCandidates(current, item);
      if (combinedEnum !== undefined) {
        candidates[i] = combinedEnum;
        absorbed = true;
        break;
      }
    }
    if (!absorbed) {
      candidates.push(item);
    }
  }

  return candidates.length === 1 ? candidates[0]! : { anyOf: candidates };
}

function canFlatMergeConjunction(left: JsonRecord, right: JsonRecord): boolean {
  for (const key of Object.keys(left)) {
    if (CONJUNCTION_FORBIDDEN_KEYS.has(key)) return false;
  }
  for (const key of Object.keys(right)) {
    if (CONJUNCTION_FORBIDDEN_KEYS.has(key)) return false;
    if (key === 'description') continue;
    if (Object.hasOwn(left, key) && !isDeepStrictEqual(left[key], right[key])) {
      return false;
    }
  }
  return true;
}

function mergeConjunctionPropertySchemas(existing: unknown, incoming: unknown): unknown {
  if (!isPlainObject(existing) || !isPlainObject(incoming)) {
    return existing;
  }
  if (isDeepStrictEqual(existing, incoming)) return existing;
  if (isDeepStrictEqual(withoutDescription(existing), withoutDescription(incoming))) {
    return withMergedDescription(existing, incoming['description']);
  }
  if (canFlatMergeConjunction(existing, incoming)) {
    const merged: JsonRecord = { ...existing, ...incoming };
    const description = mergeDescriptions(existing['description'], incoming['description']);
    if (description !== undefined) {
      merged['description'] = description;
    } else {
      delete merged['description'];
    }
    return merged;
  }

  const entries: JsonRecord[] = [];
  for (const item of [
    ...unwrapPureCombinator(existing, 'allOf'),
    ...unwrapPureCombinator(incoming, 'allOf'),
  ]) {
    if (!entries.some((entry) => isDeepStrictEqual(entry, item))) {
      entries.push(item);
    }
  }
  return entries.length === 1 ? entries[0]! : { allOf: entries };
}

function mergeUnionAdditionalProperties(
  values: readonly AdditionalPropertiesSpec[],
): AdditionalPropertiesSpec {
  if (values.length === 0) return undefined;
  if (values.every((value) => value === false)) return false;
  if (values.every((value) => value === undefined)) return undefined;
  if (values.some((value) => value === true || value === undefined)) return true;
  const schemas = values.filter((value): value is JsonRecord => isPlainObject(value));
  if (schemas.length === 0) return undefined;
  let merged: unknown = schemas[0]!;
  for (let i = 1; i < schemas.length; i += 1) {
    merged = mergeUnionPropertySchemas(merged, schemas[i]!);
  }
  return isPlainObject(merged) ? merged : undefined;
}

function mergeConjunctionAdditionalProperties(
  existing: AdditionalPropertiesSpec,
  incoming: AdditionalPropertiesSpec,
): AdditionalPropertiesSpec {
  if (incoming === undefined) return existing;
  if (existing === undefined) return incoming;
  if (existing === false || incoming === false) return false;
  if (existing === true) return incoming;
  if (incoming === true) return existing;
  const merged = mergeConjunctionPropertySchemas(existing, incoming);
  return isPlainObject(merged) ? merged : existing;
}

function extractAdditionalProperties(
  node: JsonRecord,
  root: JsonRecord,
  hoisted: HoistedDefsState,
): AdditionalPropertiesSpec {
  const raw = node['additionalProperties'];
  if (raw === undefined) return undefined;
  const hasPatternProperties =
    isPlainObject(node['patternProperties']) && Object.keys(node['patternProperties']).length > 0;
  if (raw === false) {
    return hasPatternProperties;
  }
  if (raw === true) return true;
  if (isPlainObject(raw)) {
    const resolved = resolveStrippedRootRefs(structuredClone(raw), root, hoisted, new Set());
    return isPlainObject(resolved) ? resolved : undefined;
  }
  return undefined;
}

function mergePropertiesInto(
  target: JsonRecord,
  source: JsonRecord,
  mergeProperty: (existing: unknown, incoming: unknown) => unknown,
): void {
  for (const [key, value] of Object.entries(source)) {
    if (!Object.hasOwn(target, key)) {
      target[key] = value;
    } else {
      target[key] = mergeProperty(target[key], value);
    }
  }
}

function extractUnionContribution(
  branches: readonly unknown[],
  root: JsonRecord,
  hoisted: HoistedDefsState,
  seenRefs: ReadonlySet<string>,
): ObjectContribution | undefined {
  const objectBranches: ObjectContribution[] = [];
  for (const branch of branches) {
    if (!isPlainObject(branch)) continue;
    const resolved = resolveBranchRef(branch, root, seenRefs);
    if (excludesObjectType(resolved.node)) continue;
    objectBranches.push(extractObjectContribution(resolved.node, root, hoisted, resolved.seenRefs));
  }
  if (objectBranches.length === 0) return undefined;

  const properties: JsonRecord = {};
  for (const branch of objectBranches) {
    mergePropertiesInto(properties, branch.properties, mergeUnionPropertySchemas);
  }

  let required = [...objectBranches[0]!.required];
  for (let i = 1; i < objectBranches.length; i += 1) {
    const branchRequired = new Set(objectBranches[i]!.required);
    required = required.filter((key) => branchRequired.has(key));
    if (required.length === 0) break;
  }

  const additionalProperties = mergeUnionAdditionalProperties(
    objectBranches.map((branch) => branch.additionalProperties),
  );

  return { properties, required, additionalProperties };
}

function extractObjectContribution(
  rawNode: JsonRecord,
  root: JsonRecord,
  hoisted: HoistedDefsState,
  seenRefs: ReadonlySet<string>,
): ObjectContribution {
  const resolved = resolveBranchRef(rawNode, root, seenRefs);
  const node = resolved.node;
  const nextSeen = resolved.seenRefs;

  const properties: JsonRecord = {};
  let required: string[] = [];
  let additionalProperties = extractAdditionalProperties(node, root, hoisted);

  if (isPlainObject(node['properties'])) {
    for (const [key, value] of Object.entries(node['properties'])) {
      properties[key] = resolveStrippedRootRefs(structuredClone(value), root, hoisted, new Set());
    }
  }
  if (Array.isArray(node['required'])) {
    required = appendUniqueStrings(required, node['required']);
  }

  if (Array.isArray(node['allOf'])) {
    for (const entry of node['allOf']) {
      if (!isPlainObject(entry)) continue;
      const sub = extractObjectContribution(entry, root, hoisted, nextSeen);
      mergePropertiesInto(properties, sub.properties, mergeConjunctionPropertySchemas);
      required = appendUniqueStrings(required, sub.required);
      additionalProperties = mergeConjunctionAdditionalProperties(
        additionalProperties,
        sub.additionalProperties,
      );
    }
  }

  for (const unionKey of ['oneOf', 'anyOf'] as const) {
    const branches = node[unionKey];
    if (!Array.isArray(branches)) continue;
    const unionContribution = extractUnionContribution(branches, root, hoisted, nextSeen);
    if (unionContribution === undefined) continue;
    mergePropertiesInto(properties, unionContribution.properties, mergeConjunctionPropertySchemas);
    required = appendUniqueStrings(required, unionContribution.required);
    additionalProperties = mergeConjunctionAdditionalProperties(
      additionalProperties,
      unionContribution.additionalProperties,
    );
  }

  return { properties, required, additionalProperties };
}

/**
 * Projects a tool's root JSON Schema into an Anthropic-compatible `input_schema` without
 * root-level `oneOf`/`anyOf`/`allOf`/`not` combinators. Clean object roots are returned
 * untouched by reference to preserve prompt-cache stability and gateway passthrough.
 */
export function projectAnthropicToolInputSchema(
  schema: Record<string, unknown>,
): AnthropicTool['input_schema'] {
  const hasRootCombinator = ROOT_COMBINATOR_KEYS.some((key) => schema[key] !== undefined);
  if (!hasRootCombinator && schema['type'] === 'object') {
    return schema as AnthropicTool['input_schema'];
  }

  const clonedRoot = structuredClone(schema);
  const existingDefs = isPlainObject(clonedRoot['$defs']) ? clonedRoot['$defs'] : undefined;
  const hoisted: HoistedDefsState = {
    byPointer: new Map(),
    defs: {},
    existingNames: new Set(existingDefs === undefined ? [] : Object.keys(existingDefs)),
  };

  const contribution = extractObjectContribution(clonedRoot, clonedRoot, hoisted, new Set());

  const projected: JsonRecord = {};
  for (const [key, value] of Object.entries(clonedRoot)) {
    if (STRIPPED_ROOT_KEYS.has(key)) continue;
    projected[key] = RETAINED_ROOT_SCHEMA_KEYS.has(key)
      ? resolveStrippedRootRefs(value, clonedRoot, hoisted, new Set())
      : value;
  }

  if (Object.keys(hoisted.defs).length > 0) {
    const existingProjectedDefs = isPlainObject(projected['$defs']) ? projected['$defs'] : {};
    projected['$defs'] = { ...existingProjectedDefs, ...hoisted.defs };
  }

  projected['type'] = 'object';
  projected['properties'] = contribution.properties;
  const validRequired = contribution.required.filter((key) =>
    Object.hasOwn(contribution.properties, key),
  );
  if (validRequired.length > 0) {
    projected['required'] = validRequired;
  }
  if (contribution.additionalProperties !== undefined) {
    projected['additionalProperties'] = contribution.additionalProperties;
  }

  return projected as AnthropicTool['input_schema'];
}
