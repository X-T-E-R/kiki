import {
  DEFAULT_REPLAY_SCOPE_HEADERS,
  NATIVE_TOOL_LOCAL_POLICIES,
  NATIVE_TOOL_PROTOCOLS,
  NATIVE_TOOL_REDACTED_SENTINEL,
  isNativeToolRedactedValue,
  isSensitiveNativeToolKey,
  nativeToolDeclarationSchema,
  nativeToolSlotSchema,
  type NativeToolDeclaration,
  type NativeToolLocalPolicy,
  type NativeToolProtocol,
  type NativeToolSlot,
  type NativeToolSlotObject,
  type NativeToolSlotSource,
  type NativeToolsConfig,
  type NativeToolSources,
} from '@kiki/protocol';

export {
  DEFAULT_REPLAY_SCOPE_HEADERS,
  NATIVE_TOOL_LOCAL_POLICIES,
  NATIVE_TOOL_PROTOCOLS,
  NATIVE_TOOL_REDACTED_SENTINEL,
  isNativeToolRedactedValue,
  isSensitiveNativeToolKey,
};

export type SlotMeta = Omit<NativeToolSlotObject, 'tools'>;

export interface NativeToolTemplate {
  readonly key: string;
  readonly label: string;
  readonly declaration: NativeToolDeclaration;
}

/**
 * Standard verbatim upstream declarations offered as one-click fill chips.
 * Never a whitelist: inserting a template simply appends a transparent editable
 * protocol object to the slot.
 */
export const NATIVE_TOOL_TEMPLATES: Readonly<Record<NativeToolProtocol, readonly NativeToolTemplate[]>> = {
  openai_responses: [
    { key: 'web_search', label: 'web_search', declaration: { type: 'web_search' } },
    { key: 'x_search', label: 'x_search', declaration: { type: 'x_search' } },
    { key: 'image_generation', label: 'image_generation', declaration: { type: 'image_generation' } },
    { key: 'code_interpreter', label: 'code_interpreter', declaration: { type: 'code_interpreter', container: { type: 'auto' } } },
  ],
  anthropic: [
    { key: 'web_search_20250305', label: 'web_search_20250305', declaration: { type: 'web_search_20250305', name: 'web_search' } },
    { key: 'web_fetch_20250910', label: 'web_fetch_20250910', declaration: { type: 'web_fetch_20250910', name: 'web_fetch' } },
    { key: 'code_execution_20250522', label: 'code_execution_20250522', declaration: { type: 'code_execution_20250522', name: 'code_execution' } },
  ],
  'google-genai': [
    { key: 'googleSearch', label: 'googleSearch', declaration: { googleSearch: {} } },
    { key: 'urlContext', label: 'urlContext', declaration: { urlContext: {} } },
    { key: 'codeExecution', label: 'codeExecution', declaration: { codeExecution: {} } },
  ],
};

export function isNativeProtocol(value: string | undefined): value is NativeToolProtocol {
  return value === 'openai_responses' || value === 'anthropic' || value === 'google-genai';
}

export function initialNativeProtocol(effectiveProtocol?: string): NativeToolProtocol {
  return isNativeProtocol(effectiveProtocol) ? effectiveProtocol : 'openai_responses';
}

export interface ParsedSlotParts {
  readonly authored: boolean;
  readonly explicitlyDisabled: boolean;
  readonly tools: readonly NativeToolDeclaration[];
  readonly meta: SlotMeta;
}

export function readSlotParts(slot: NativeToolSlot | undefined): ParsedSlotParts {
  if (slot === undefined) {
    return { authored: false, explicitlyDisabled: false, tools: [], meta: {} };
  }
  if (Array.isArray(slot)) {
    return {
      authored: true,
      explicitlyDisabled: slot.length === 0,
      tools: slot,
      meta: {},
    };
  }
  const { tools, ...meta } = slot;
  return {
    authored: true,
    explicitlyDisabled: tools.length === 0 && Object.keys(cleanMeta(meta)).length === 0,
    tools,
    meta,
  };
}

function cleanMeta(meta: SlotMeta): SlotMeta {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (value === undefined) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    if (typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length === 0) continue;
    out[key] = value;
  }
  return out as SlotMeta;
}

export function buildSlot(tools: readonly NativeToolDeclaration[], meta: SlotMeta): NativeToolSlot {
  const cleaned = cleanMeta(meta);
  const clonedTools = tools.map((item) => structuredClone(item));
  if (Object.keys(cleaned).length === 0) {
    return clonedTools;
  }
  return {
    ...structuredClone(cleaned),
    tools: clonedTools,
  };
}

export function readSlotLocalPolicy(meta: SlotMeta): NativeToolLocalPolicy | undefined {
  return meta.local_policy ?? meta.localPolicy;
}

export function readSlotConflictNames(meta: SlotMeta): readonly string[] {
  return meta.conflict_names ?? meta.conflictNames ?? [];
}

export function readSlotInclude(meta: SlotMeta): readonly string[] {
  return meta.include ?? [];
}

export function readSlotHeaders(meta: SlotMeta): Readonly<Record<string, string>> {
  return meta.headers ?? {};
}

export function readSlotRequestConfig(meta: SlotMeta): Readonly<Record<string, unknown>> | undefined {
  return meta.request_config ?? meta.requestConfig;
}

export function updateSlotMeta(
  slot: NativeToolSlot | undefined,
  updater: (meta: SlotMeta) => SlotMeta,
): NativeToolSlot | undefined {
  const parts = readSlotParts(slot);
  const nextMeta = cleanMeta(updater({ ...parts.meta }));
  if (parts.tools.length === 0 && Object.keys(nextMeta).length === 0) {
    return parts.explicitlyDisabled ? [] : undefined;
  }
  return buildSlot(parts.tools, nextMeta);
}

export function updateConfigSlot(
  config: NativeToolsConfig | undefined,
  protocol: NativeToolProtocol,
  nextSlot: NativeToolSlot | undefined,
): NativeToolsConfig | undefined {
  const next: NativeToolsConfig = config === undefined ? {} : structuredClone(config);

  if (nextSlot === undefined) {
    delete next[protocol];
  } else {
    next[protocol] = structuredClone(nextSlot);
  }

  return hasAnyConfigField(next) ? next : undefined;
}

export function updateReplayScopeHeaders(
  config: NativeToolsConfig | undefined,
  headers: readonly string[],
): NativeToolsConfig | undefined {
  const cleaned = headers.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
  const next: NativeToolsConfig = config === undefined ? {} : structuredClone(config);

  if (cleaned.length === 0) {
    delete next.replay_scope_headers;
  } else {
    next.replay_scope_headers = cleaned;
  }

  return hasAnyConfigField(next) ? next : undefined;
}

function hasAnyConfigField(config: NativeToolsConfig): boolean {
  return Object.values(config).some((entry) => entry !== undefined);
}

export function areStringRecordsEqual(
  left: Readonly<Record<string, string>> | undefined,
  right: Readonly<Record<string, string>> | undefined,
): boolean {
  const a = left === undefined ? [] : Object.entries(left);
  const b = right === undefined ? [] : Object.entries(right);
  if (a.length !== b.length) return false;
  for (const [key, value] of a) {
    if (right?.[key] !== value) return false;
  }
  return true;
}

export function valueContainsRedactedSentinel(value: unknown): boolean {
  if (isNativeToolRedactedValue(value)) return true;
  if (Array.isArray(value)) {
    return value.some((entry) => valueContainsRedactedSentinel(entry));
  }
  if (typeof value === 'object' && value !== null) {
    return Object.values(value).some((entry) => valueContainsRedactedSentinel(entry));
  }
  return false;
}

function stripRedactedFromRecord(
  record: Record<string, unknown>,
  pathPrefix: string,
  strippedKeys: string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    const keyPath = pathPrefix === '' ? key : `${pathPrefix}.${key}`;
    if (isNativeToolRedactedValue(value)) {
      strippedKeys.push(keyPath);
      continue;
    }
    if (Array.isArray(value)) {
      out[key] = value.map((entry, idx) =>
        typeof entry === 'object' && entry !== null && !Array.isArray(entry)
          ? stripRedactedFromRecord(entry as Record<string, unknown>, `${keyPath}[${idx}]`, strippedKeys)
          : entry,
      );
      continue;
    }
    if (typeof value === 'object' && value !== null) {
      const cleaned = stripRedactedFromRecord(value as Record<string, unknown>, keyPath, strippedKeys);
      const isHeaderBag = key === 'headers' || key === 'kiki_headers' || key === 'kikiHeaders';
      if (isHeaderBag && Object.keys(cleaned).length === 0) continue;
      out[key] = cleaned;
      continue;
    }
    out[key] = value;
  }
  return out;
}

/**
 * Strips server-emitted redacted credential sentinels when forking an inherited
 * provider slot into a model's own slot so literal `••••••••` placeholders are
 * never persisted at a layer that has no stored original secret.
 */
export function stripRedactedCredentialsFromSlot(slot: NativeToolSlot): {
  readonly slot: NativeToolSlot;
  readonly strippedKeys: readonly string[];
} {
  const strippedKeys: string[] = [];
  const parts = readSlotParts(slot);
  const nextTools = parts.tools.map((decl) =>
    stripRedactedFromRecord(structuredClone(decl) as Record<string, unknown>, '', strippedKeys) as NativeToolDeclaration,
  );
  const nextMeta = stripRedactedFromRecord(
    structuredClone(parts.meta) as Record<string, unknown>,
    '',
    strippedKeys,
  ) as SlotMeta;

  const uniqueKeys = [...new Set(strippedKeys)];
  return {
    slot: buildSlot(nextTools, nextMeta),
    strippedKeys: uniqueKeys,
  };
}

export function slotToolCount(slot: NativeToolSlot | undefined): number {
  if (slot === undefined) return 0;
  return Array.isArray(slot) ? slot.length : slot.tools.length;
}

export type SlotSourceBadge =
  | 'model'
  | 'provider'
  | 'override'
  | 'recipe'
  | 'legacy_request_params'
  | 'disabled'
  | 'none';

export interface SlotDisplayState {
  readonly badge: SlotSourceBadge;
  readonly shadowedBy?: 'override' | 'recipe';
  readonly inheritedPreview?: NativeToolSlot;
  readonly inheritedCount: number;
}

export function resolveSlotDisplayState(options: {
  readonly scope: 'model' | 'provider';
  readonly protocol: NativeToolProtocol;
  readonly ownSlot: NativeToolSlot | undefined;
  readonly providerSlot?: NativeToolSlot;
  readonly effectiveSlot?: NativeToolSlot;
  readonly serverSource?: NativeToolSlotSource;
}): SlotDisplayState {
  const { scope, ownSlot, providerSlot, effectiveSlot, serverSource } = options;

  if (scope === 'provider') {
    if (ownSlot === undefined) {
      return { badge: 'none', inheritedCount: 0 };
    }
    const parts = readSlotParts(ownSlot);
    return {
      badge: parts.explicitlyDisabled ? 'disabled' : 'provider',
      inheritedCount: 0,
    };
  }

  if (ownSlot !== undefined) {
    const parts = readSlotParts(ownSlot);
    const shadowedBy = serverSource === 'override' || serverSource === 'recipe' ? serverSource : undefined;
    return {
      badge: parts.explicitlyDisabled ? 'disabled' : 'model',
      shadowedBy,
      inheritedCount: 0,
    };
  }

  if (providerSlot !== undefined) {
    const parts = readSlotParts(providerSlot);
    const preview = effectiveSlot ?? providerSlot;
    return {
      badge: serverSource === 'override' || serverSource === 'recipe'
        ? serverSource
        : parts.explicitlyDisabled
          ? 'disabled'
          : 'provider',
      inheritedPreview: preview,
      inheritedCount: slotToolCount(preview),
    };
  }

  if (serverSource !== undefined && serverSource !== 'none' && serverSource !== 'model') {
    return {
      badge: serverSource,
      inheritedPreview: effectiveSlot,
      inheritedCount: slotToolCount(effectiveSlot),
    };
  }

  if (effectiveSlot !== undefined) {
    const parts = readSlotParts(effectiveSlot);
    return {
      badge: parts.explicitlyDisabled ? 'disabled' : 'provider',
      inheritedPreview: effectiveSlot,
      inheritedCount: slotToolCount(effectiveSlot),
    };
  }

  return { badge: 'none', inheritedCount: 0 };
}

export function describeDeclaration(decl: NativeToolDeclaration): {
  readonly title: string;
  readonly detail?: string;
  readonly enabled: boolean;
} {
  const enabled = decl.enabled !== false;
  const wire = typeof decl.wire === 'object' && decl.wire !== null && !Array.isArray(decl.wire)
    ? decl.wire
    : undefined;
  const source = wire ?? decl;
  const rawType = typeof source['type'] === 'string' ? source['type'] : undefined;
  const rawName = typeof source['name'] === 'string' ? source['name'] : undefined;
  const firstWireKey = Object.keys(source).find((key) =>
    key !== 'id'
    && key !== 'enabled'
    && key !== 'category'
    && key !== 'local_policy'
    && key !== 'localPolicy'
    && key !== 'conflict_names'
    && key !== 'conflictNames'
    && key !== 'policy_name'
    && key !== 'policyName'
    && key !== 'headers'
    && key !== 'kiki_headers'
    && key !== 'kikiHeaders'
    && key !== 'include'
    && key !== 'request_config'
    && key !== 'requestConfig'
    && key !== 'replay_scope_headers'
    && key !== 'replayScopeHeaders',
  );

  const title = rawType ?? decl.id ?? rawName ?? firstWireKey ?? 'custom_tool';
  const detailParts: string[] = [];
  if (rawName !== undefined && rawName !== title) detailParts.push(rawName);
  const policy = decl.local_policy ?? decl.localPolicy;
  if (policy !== undefined) detailParts.push(policy);
  if (decl.category !== undefined) detailParts.push(decl.category);

  return {
    title,
    detail: detailParts.length > 0 ? detailParts.join(' · ') : undefined,
    enabled,
  };
}

export function formatSlotJson(slot: NativeToolSlot | undefined): string {
  return slot === undefined ? '' : JSON.stringify(slot, null, 2);
}

export function parseSlotJson(raw: string):
  | { readonly ok: true; readonly slot: NativeToolSlot | undefined }
  | { readonly ok: false; readonly kind: 'syntax' | 'schema'; readonly detail: string } {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return { ok: true, slot: undefined };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    return {
      ok: false,
      kind: 'syntax',
      detail: error instanceof Error ? error.message : 'Invalid JSON',
    };
  }
  const result = nativeToolSlotSchema.safeParse(parsed);
  if (!result.success) {
    const issue = result.error.issues[0];
    const path = issue !== undefined && issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
    return {
      ok: false,
      kind: 'schema',
      detail: `${path}${issue?.message ?? 'Invalid native tool slot structure'}`,
    };
  }
  return { ok: true, slot: result.data };
}

export function parseDeclarationJson(raw: string):
  | { readonly ok: true; readonly declaration: NativeToolDeclaration }
  | { readonly ok: false; readonly kind: 'syntax' | 'schema'; readonly detail: string } {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return { ok: false, kind: 'syntax', detail: 'Empty JSON' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    return {
      ok: false,
      kind: 'syntax',
      detail: error instanceof Error ? error.message : 'Invalid JSON',
    };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, kind: 'schema', detail: 'Declaration must be a JSON object' };
  }
  const result = nativeToolDeclarationSchema.safeParse(parsed);
  if (!result.success) {
    const issue = result.error.issues[0];
    return {
      ok: false,
      kind: 'schema',
      detail: issue?.message ?? 'Invalid declaration object',
    };
  }
  return { ok: true, declaration: result.data };
}

export function parseRequestConfigJson(raw: string):
  | { readonly ok: true; readonly value: Record<string, unknown> | undefined }
  | { readonly ok: false; readonly kind: 'syntax' | 'object'; readonly detail: string } {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return { ok: true, value: undefined };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    return {
      ok: false,
      kind: 'syntax',
      detail: error instanceof Error ? error.message : 'Invalid JSON',
    };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, kind: 'object', detail: 'Expected a JSON object' };
  }
  const record = parsed as Record<string, unknown>;
  return { ok: true, value: Object.keys(record).length === 0 ? undefined : record };
}

export function defaultCustomDeclaration(protocol: NativeToolProtocol): NativeToolDeclaration {
  if (protocol === 'google-genai') {
    return { customTool: {} };
  }
  return { type: 'custom_tool' };
}

export function getSlotSource(
  sources: NativeToolSources | undefined,
  protocol: NativeToolProtocol,
): NativeToolSlotSource | undefined {
  return sources?.[protocol];
}
