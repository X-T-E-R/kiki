import { createHash } from 'node:crypto';
import {
  DEFAULT_REPLAY_SCOPE_HEADERS,
  NATIVE_TOOL_CATEGORIES,
  NATIVE_TOOL_LOCAL_POLICIES,
  NATIVE_TOOL_PROTOCOLS,
  NATIVE_TOOL_REDACTED_SENTINEL,
  NATIVE_TOOL_SLOT_SOURCES,
  addServerToolUsage,
  extractLegacyHostedSearchFacts,
  hasServerToolUsage,
  isNativeToolRedactedValue,
  isSensitiveNativeToolKey,
  serverToolUsageFromFacts,
  type NativeCodeExecutionFact,
  type NativeFact,
  type NativeFactCategory,
  type NativeFactStatus,
  type NativeServerToolUsage,
  type NativeSourceCitation,
  type NativeSummaryLimits,
  type NativeToolCategory,
  type NativeToolDeclaration,
  type NativeToolLocalPolicy,
  type NativeToolProtocol,
  type NativeToolSlot,
  type NativeToolSlotObject,
  type NativeToolSlotSource,
  type NativeToolsConfig,
  type NativeToolsPatch,
  type NativeToolSources,
} from '@kiki/protocol';

import type { Message } from '#/kosong/contract/message';
import type {
  MessageNative as L0MessageNative,
  MessageNativeReplay as L0MessageNativeReplay,
  NativeMaterializedImage,
  NativeMediaMaterializeInput,
  NativeMediaMaterialized,
  NativeMediaMaterializer,
  NativeServerToolUsageEnvelope,
  NativeToolRequestPlanEnvelope,
} from '#/kosong/contract/nativeTools';

/** Same-origin replay state attached to a persisted assistant message. */
export interface MessageNativeReplay extends L0MessageNativeReplay {
  readonly protocol: NativeToolProtocol;
}

/** Dual-layer persisted native tool record on a Message: portable facts + same-origin replay. */
export interface MessageNative extends L0MessageNative<NativeFact> {
  readonly replay?: MessageNativeReplay;
}

/** One independent capability effect carried by a compiled NativeToolDescriptor. */
export interface NativeToolEffect {
  readonly category: NativeFactCategory;
  readonly policyNames: readonly string[];
  readonly source: 'wire' | 'request_config' | 'explicit';
  readonly wireKey?: string;
}

/** Normalized runtime descriptor compiled from one NativeToolDeclaration. */
export interface NativeToolDescriptor {
  readonly id: string;
  readonly protocol: NativeToolProtocol;
  readonly wire?: Readonly<Record<string, unknown>>;
  readonly rawType?: string;
  readonly rawName?: string;
  readonly mcpServerLabel?: string;
  readonly category?: NativeToolCategory;
  readonly categories: readonly NativeToolCategory[];
  readonly effects: readonly NativeToolEffect[];
  readonly policyName: string;
  readonly matchNames: readonly string[];
  readonly localPolicy: NativeToolLocalPolicy;
  readonly explicitConflictNames: readonly string[];
  readonly defaultConflictNames: readonly string[];
  readonly headers?: Readonly<Record<string, string>>;
  readonly include?: readonly string[];
  readonly requestConfig?: Readonly<Record<string, unknown>>;
  readonly replayScopeHeaders?: readonly string[];
  readonly maxPauseTurns?: number;
  readonly summaryLimits?: NativeSummaryLimits;
}

/** Aggregated per-turn native tool request plan passed from ToolPlan to ChatProvider.generate. */
export interface NativeToolRequestPlan {
  readonly protocol: NativeToolProtocol;
  readonly descriptors: readonly NativeToolDescriptor[];
  readonly headers?: Readonly<Record<string, string>>;
  readonly include?: readonly string[];
  readonly requestConfig?: Readonly<Record<string, unknown>>;
  readonly replayScopeHeaders: readonly string[];
  readonly maxPauseTurns?: number;
  readonly summaryLimits?: NativeSummaryLimits;
}

/** Narrows an opaque L0 native tool request plan carrier to the typed L1 NativeToolRequestPlan. */
export function asNativeToolRequestPlan(
  plan: NativeToolRequestPlanEnvelope | undefined,
): NativeToolRequestPlan | undefined {
  return plan as NativeToolRequestPlan | undefined;
}

/** Narrows an opaque L0 server tool usage carrier to the @kiki/protocol NativeServerToolUsage DTO. */
export function readNativeServerToolUsage(
  usage: NativeServerToolUsageEnvelope | undefined,
): NativeServerToolUsage | undefined {
  return usage as NativeServerToolUsage | undefined;
}

export {
  DEFAULT_REPLAY_SCOPE_HEADERS,
  NATIVE_TOOL_CATEGORIES,
  NATIVE_TOOL_LOCAL_POLICIES,
  NATIVE_TOOL_PROTOCOLS,
  NATIVE_TOOL_REDACTED_SENTINEL,
  NATIVE_TOOL_SLOT_SOURCES,
  addServerToolUsage,
  extractLegacyHostedSearchFacts,
  hasServerToolUsage,
  isNativeToolRedactedValue,
  isSensitiveNativeToolKey,
  serverToolUsageFromFacts,
  type NativeCodeExecutionFact,
  type NativeFact,
  type NativeFactCategory,
  type NativeFactStatus,
  type NativeMaterializedImage,
  type NativeMediaMaterializeInput,
  type NativeMediaMaterialized,
  type NativeMediaMaterializer,
  type NativeServerToolUsage,
  type NativeSourceCitation,
  type NativeSummaryLimits,
  type NativeToolCategory,
  type NativeToolDeclaration,
  type NativeToolLocalPolicy,
  type NativeToolProtocol,
  type NativeToolSlot,
  type NativeToolSlotObject,
  type NativeToolSlotSource,
  type NativeToolsConfig,
  type NativeToolsPatch,
  type NativeToolSources,
};

/** Result of resolving layered native tools across provider, model, overrides, recipe, and legacy fields. */
export interface ResolvedNativeToolsResult {
  readonly effective: NativeToolsConfig | undefined;
  readonly sources: NativeToolSources;
}

/** Non-tool policy metadata extracted from a protocol slot and top-level NativeToolsConfig. */
export interface NativeToolSlotPolicyMetadata {
  readonly replayScopeHeaders?: readonly string[];
  readonly maxPauseTurns?: number;
  readonly summaryLimits?: NativeSummaryLimits;
  readonly hasExplicitMetadata: boolean;
}

const KIKI_SHORTHAND_META_KEYS = new Set([
  'id',
  'enabled',
  'wire',
  'category',
  'local_policy',
  'localPolicy',
  'conflict_names',
  'conflictNames',
  'policy_name',
  'policyName',
  'kiki_headers',
  'kikiHeaders',
  'include',
  'request_config',
  'requestConfig',
  'replay_scope_headers',
  'replayScopeHeaders',
  'max_pause_turns',
  'maxPauseTurns',
  'summary_limits',
  'summaryLimits',
]);

const BLOCKED_NATIVE_REQUEST_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'cookie',
  'host',
  'content-length',
  'content-type',
  'transfer-encoding',
  'connection',
  'upgrade',
  'x-xai-token-auth',
  'x-authenticateresponse',
]);

/** Filters native tool custom headers to remove transport/auth headers adapters block, keeping safe routing headers. */
export function sanitizeNativeRequestHeaders(
  headers: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (headers === undefined) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value !== 'string') continue;
    const trimmedKey = key.trim();
    const lower = trimmedKey.toLowerCase();
    if (trimmedKey.length === 0 || BLOCKED_NATIVE_REQUEST_HEADERS.has(lower)) continue;
    out[trimmedKey] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Extracts sanitized custom headers from a NativeToolRequestPlan, including nested Gemini requestConfig.httpOptions.headers. */
export function extractNativeRequestHeaders(
  plan: NativeToolRequestPlan | undefined,
): Record<string, string> | undefined {
  if (plan === undefined) return undefined;
  const rawHttpOptions = plan.requestConfig?.['httpOptions'];
  const rawNestedHeaders =
    isPlainRecord(rawHttpOptions) && isPlainRecord(rawHttpOptions['headers'])
      ? rawHttpOptions['headers']
      : undefined;
  if (rawNestedHeaders === undefined) {
    return sanitizeNativeRequestHeaders(plan.headers);
  }
  const merged = new Map<string, [string, string]>();
  const append = (source: Readonly<Record<string, unknown>> | undefined): void => {
    if (source === undefined) return;
    for (const [key, value] of Object.entries(source)) {
      if (typeof value !== 'string') continue;
      const trimmedKey = key.trim();
      const lower = trimmedKey.toLowerCase();
      if (trimmedKey.length === 0 || BLOCKED_NATIVE_REQUEST_HEADERS.has(lower)) continue;
      merged.set(lower, [trimmedKey, value]);
    }
  };
  append(plan.headers);
  append(rawNestedHeaders);
  return merged.size > 0 ? Object.fromEntries(merged.values()) : undefined;
}

function redactUnknownNativeValue(value: unknown, insideHeaders = false): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactUnknownNativeValue(item, false));
  }
  if (!isPlainRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string' && entry.length > 0 && isSensitiveNativeToolKey(key, { inHeaders: insideHeaders })) {
      out[key] = NATIVE_TOOL_REDACTED_SENTINEL;
    } else if (isPlainRecord(entry) || Array.isArray(entry)) {
      const nextInsideHeaders =
        insideHeaders || key === 'headers' || key === 'kiki_headers' || key === 'kikiHeaders';
      out[key] = redactUnknownNativeValue(entry, nextInsideHeaders);
    } else {
      out[key] = entry;
    }
  }
  return out;
}

/** Returns a cloned NativeToolsConfig with credential-bearing wire/header values redacted for ordinary directory reads. */
export function redactNativeToolsConfig(
  config: NativeToolsConfig | undefined,
): NativeToolsConfig | undefined {
  if (config === undefined) return undefined;
  return redactUnknownNativeValue(structuredClone(config)) as NativeToolsConfig;
}

function readRecipientAddress(
  entry: Readonly<Record<string, unknown>>,
  wire: Readonly<Record<string, unknown>>,
): string | undefined {
  const pick = (keys: readonly string[]): string | undefined => {
    for (const container of [wire, entry]) {
      for (const key of keys) {
        const raw = container[key];
        if (typeof raw === 'string' && raw.trim().length > 0) {
          return raw.trim();
        }
      }
    }
    return undefined;
  };
  const parts: string[] = [];
  const url = pick(['server_url', 'serverUrl', 'url', 'endpoint', 'base_url', 'baseUrl']);
  if (url !== undefined) parts.push(`url:${url}`);
  const tunnel = pick(['tunnel_id', 'tunnelId']);
  if (tunnel !== undefined) parts.push(`tunnel:${tunnel}`);
  const connector = pick(['connector_id', 'connectorId']);
  if (connector !== undefined) parts.push(`connector:${connector}`);
  return parts.length > 0 ? parts.join('|') : undefined;
}

function declarationSecretBindingKey(entry: unknown): string | undefined {
  if (!isPlainRecord(entry)) return undefined;
  const wire = isPlainRecord(entry['wire']) ? entry['wire'] : entry;
  const rawType = typeof wire['type'] === 'string' ? wire['type'] : Object.keys(wire)[0];
  const label =
    typeof wire['server_label'] === 'string' && wire['server_label'].trim().length > 0
      ? wire['server_label'].trim()
      : typeof wire['mcp_server_name'] === 'string' && wire['mcp_server_name'].trim().length > 0
        ? wire['mcp_server_name'].trim()
        : typeof wire['name'] === 'string' && wire['name'].trim().length > 0
          ? wire['name'].trim()
          : undefined;
  const recipient = readRecipientAddress(entry, wire);
  const explicitId = typeof entry['id'] === 'string' && entry['id'].trim().length > 0 ? entry['id'].trim() : undefined;

  if (recipient !== undefined || rawType === 'mcp' || rawType === 'mcp_toolset') {
    return JSON.stringify(['recipient', rawType ?? '', recipient ?? '', label ?? '']);
  }
  if (explicitId !== undefined) {
    return JSON.stringify(['id', explicitId, rawType ?? '', label ?? '']);
  }
  if (rawType !== undefined) {
    return JSON.stringify(['type', rawType, label ?? '']);
  }
  return undefined;
}

function restoreRedactedValue(incoming: unknown, persisted: unknown, insideHeaders = false): unknown {
  if (typeof incoming === 'string') {
    if (incoming === NATIVE_TOOL_REDACTED_SENTINEL && typeof persisted === 'string' && persisted.length > 0) {
      return persisted;
    }
    return incoming;
  }
  if (Array.isArray(incoming)) {
    const persistedArr = Array.isArray(persisted) ? persisted : [];
    return restoreRedactedDeclarationList(incoming, persistedArr);
  }
  if (!isPlainRecord(incoming)) return incoming;
  const persistedRec = isPlainRecord(persisted) ? persisted : undefined;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(incoming)) {
    const prevEntry = persistedRec?.[key];
    const isSensitive = isSensitiveNativeToolKey(key, { inHeaders: insideHeaders });
    if (typeof entry === 'string' && entry === NATIVE_TOOL_REDACTED_SENTINEL && isSensitive) {
      if (typeof prevEntry === 'string' && prevEntry.length > 0) {
        out[key] = prevEntry;
      }
      continue;
    }
    if (isPlainRecord(entry) || Array.isArray(entry)) {
      const nextInsideHeaders =
        insideHeaders || key === 'headers' || key === 'kiki_headers' || key === 'kikiHeaders';
      out[key] = restoreRedactedValue(entry, prevEntry, nextInsideHeaders);
    } else {
      out[key] = entry;
    }
  }
  return out;
}

function restoreRedactedDeclarationList(
  incomingList: readonly unknown[],
  persistedList: readonly unknown[],
): unknown[] {
  const persistedByKey = new Map<string, unknown[]>();
  for (const item of persistedList) {
    const k = declarationSecretBindingKey(item);
    if (k !== undefined) {
      const list = persistedByKey.get(k);
      if (list !== undefined) list.push(item);
      else persistedByKey.set(k, [item]);
    }
  }
  const usedByKey = new Map<string, number>();
  return incomingList.map((item) => {
    const k = declarationSecretBindingKey(item);
    let candidate: unknown;
    if (k !== undefined) {
      const list = persistedByKey.get(k);
      if (list !== undefined && list.length > 0) {
        const offset = usedByKey.get(k) ?? 0;
        if (offset < list.length) {
          candidate = list[offset];
          usedByKey.set(k, offset + 1);
        }
      }
    }
    return restoreRedactedValue(item, candidate, false);
  });
}

function restoreRedactedNativeToolSlot(incomingSlot: unknown, persistedSlot: unknown): unknown {
  const persistedTools = Array.isArray(persistedSlot)
    ? persistedSlot
    : isPlainRecord(persistedSlot) && Array.isArray(persistedSlot['tools'])
      ? (persistedSlot['tools'] as readonly unknown[])
      : [];
  const persistedSlotRec = isPlainRecord(persistedSlot) ? persistedSlot : undefined;

  if (Array.isArray(incomingSlot)) {
    return restoreRedactedDeclarationList(incomingSlot, persistedTools);
  }
  if (!isPlainRecord(incomingSlot)) return incomingSlot;

  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(incomingSlot)) {
    if (key === 'tools' && Array.isArray(entry)) {
      out[key] = restoreRedactedDeclarationList(entry, persistedTools);
      continue;
    }
    const prevEntry = persistedSlotRec?.[key];
    const isSensitive = isSensitiveNativeToolKey(key, { inHeaders: false });
    if (typeof entry === 'string' && entry === NATIVE_TOOL_REDACTED_SENTINEL && isSensitive) {
      if (typeof prevEntry === 'string' && prevEntry.length > 0) {
        out[key] = prevEntry;
      }
      continue;
    }
    if (isPlainRecord(entry) || Array.isArray(entry)) {
      const nextInsideHeaders = key === 'headers' || key === 'kiki_headers' || key === 'kikiHeaders';
      out[key] = restoreRedactedValue(entry, prevEntry, nextInsideHeaders);
    } else {
      out[key] = entry;
    }
  }
  return out;
}

/** Restores unchanged redacted secret sentinels in a NativeToolsConfig from persisted disk state. */
export function restoreRedactedNativeToolsConfig(
  incoming: NativeToolsConfig | undefined,
  persisted: NativeToolsConfig | undefined,
): NativeToolsConfig | undefined {
  if (incoming === undefined) return incoming;
  const out: Record<string, unknown> = structuredClone(incoming);
  for (const protocol of NATIVE_TOOL_PROTOCOLS) {
    if (!Object.hasOwn(incoming, protocol)) continue;
    const slot = incoming[protocol];
    if (slot !== undefined) {
      out[protocol] = restoreRedactedNativeToolSlot(slot, persisted?.[protocol]);
    }
  }
  return out as NativeToolsConfig;
}

/** Restores unchanged redacted secret sentinels in a sparse NativeToolsPatch from persisted disk state. */
export function restoreRedactedNativeToolsPatch(
  patch: NativeToolsPatch | null | undefined,
  persisted: NativeToolsConfig | undefined,
): NativeToolsPatch | null | undefined {
  if (patch === undefined || patch === null) return patch;
  const out: Record<string, unknown> = structuredClone(patch);
  for (const protocol of NATIVE_TOOL_PROTOCOLS) {
    if (!Object.hasOwn(patch, protocol)) continue;
    const slot = patch[protocol];
    if (slot !== undefined && slot !== null) {
      out[protocol] = restoreRedactedNativeToolSlot(slot, persisted?.[protocol]);
    }
  }
  return out as NativeToolsPatch;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Returns true when the protocol supports native server-side tool slots. */
export function isNativeToolProtocol(protocol: string | undefined): protocol is NativeToolProtocol {
  return protocol === 'openai_responses' || protocol === 'anthropic' || protocol === 'google-genai';
}

function cloneSlot(slot: NativeToolSlot): NativeToolSlot {
  return structuredClone(slot);
}

/** Merges two NativeToolsConfig layers with atomic per-slot replacement. */
export function mergeNativeToolsSlotLayer(
  base: NativeToolsConfig | undefined,
  overlay: NativeToolsConfig | undefined,
): NativeToolsConfig | undefined {
  if (base === undefined && overlay === undefined) return undefined;
  const out: {
    openai_responses?: NativeToolSlot;
    anthropic?: NativeToolSlot;
    'google-genai'?: NativeToolSlot;
    replay_scope_headers?: string[];
    max_pause_turns?: number;
    summary_limits?: NativeSummaryLimits;
  } = {};
  for (const protocol of NATIVE_TOOL_PROTOCOLS) {
    const slot = overlay?.[protocol] !== undefined ? overlay[protocol] : base?.[protocol];
    if (slot !== undefined) out[protocol] = cloneSlot(slot);
  }
  const scopeHeaders = overlay?.replay_scope_headers !== undefined ? overlay.replay_scope_headers : base?.replay_scope_headers;
  if (scopeHeaders !== undefined) out.replay_scope_headers = [...scopeHeaders];
  const maxPauseTurns = overlay?.max_pause_turns !== undefined ? overlay.max_pause_turns : base?.max_pause_turns;
  if (maxPauseTurns !== undefined) out.max_pause_turns = maxPauseTurns;
  const summaryLimits = mergeSummaryLimits(base?.summary_limits, overlay?.summary_limits);
  if (summaryLimits !== undefined) out.summary_limits = summaryLimits;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Applies a sparse per-slot PATCH onto an existing NativeToolsConfig. */
export function applyNativeToolsPatch(
  current: NativeToolsConfig | undefined,
  patch: NativeToolsPatch | null | undefined,
): NativeToolsConfig | undefined {
  if (patch === undefined) return current;
  if (patch === null) return undefined;
  const out: {
    openai_responses?: NativeToolSlot;
    anthropic?: NativeToolSlot;
    'google-genai'?: NativeToolSlot;
    replay_scope_headers?: string[];
    max_pause_turns?: number;
    summary_limits?: NativeSummaryLimits;
  } = {};
  for (const protocol of NATIVE_TOOL_PROTOCOLS) {
    if (Object.hasOwn(patch, protocol)) {
      const value = patch[protocol];
      if (value !== null && value !== undefined) out[protocol] = cloneSlot(value);
    } else if (current?.[protocol] !== undefined) {
      out[protocol] = cloneSlot(current[protocol]);
    }
  }
  if (Object.hasOwn(patch, 'replay_scope_headers')) {
    if (patch.replay_scope_headers !== null && patch.replay_scope_headers !== undefined) {
      out.replay_scope_headers = [...patch.replay_scope_headers];
    }
  } else if (current?.replay_scope_headers !== undefined) {
    out.replay_scope_headers = [...current.replay_scope_headers];
  }
  if (Object.hasOwn(patch, 'max_pause_turns')) {
    if (patch.max_pause_turns !== null && patch.max_pause_turns !== undefined) {
      out.max_pause_turns = patch.max_pause_turns;
    }
  } else if (current?.max_pause_turns !== undefined) {
    out.max_pause_turns = current.max_pause_turns;
  }
  if (Object.hasOwn(patch, 'summary_limits')) {
    if (patch.summary_limits !== null && patch.summary_limits !== undefined) {
      out.summary_limits = structuredClone(patch.summary_limits);
    }
  } else if (current?.summary_limits !== undefined) {
    out.summary_limits = structuredClone(current.summary_limits);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function mergeSummaryLimits(
  ...configs: (NativeSummaryLimits | undefined)[]
): NativeSummaryLimits | undefined {
  const out: Record<string, number> = {};
  for (const config of configs) {
    if (config === undefined) continue;
    for (const [key, value] of Object.entries(config)) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        out[key] = Math.floor(value);
      }
    }
  }
  return Object.keys(out).length > 0 ? (out as NativeSummaryLimits) : undefined;
}

/** Resolves effective native tools and per-slot provenance across provider, model, overrides, recipe, and legacy request_params.tools. */
export function resolveLayeredNativeTools(layers: {
  readonly provider?: NativeToolsConfig;
  readonly model?: NativeToolsConfig;
  readonly modelLegacyTools?: readonly Readonly<Record<string, unknown>>[];
  readonly overrides?: NativeToolsConfig;
  readonly overridesLegacyTools?: readonly Readonly<Record<string, unknown>>[];
  readonly recipe?: NativeToolsConfig;
  readonly recipeLegacyTools?: readonly Readonly<Record<string, unknown>>[];
}): ResolvedNativeToolsResult {
  const effective: {
    openai_responses?: NativeToolSlot;
    anthropic?: NativeToolSlot;
    'google-genai'?: NativeToolSlot;
    replay_scope_headers?: string[];
    max_pause_turns?: number;
    summary_limits?: NativeSummaryLimits;
  } = {};
  const sources: {
    openai_responses: NativeToolSlotSource;
    anthropic: NativeToolSlotSource;
    'google-genai': NativeToolSlotSource;
  } = {
    openai_responses: 'none',
    anthropic: 'none',
    'google-genai': 'none',
  };

  const assignSlot = (protocol: NativeToolProtocol, slot: NativeToolSlot, source: NativeToolSlotSource): void => {
    effective[protocol] = cloneSlot(slot);
    sources[protocol] = source;
  };

  const applyConfig = (config: NativeToolsConfig | undefined, source: NativeToolSlotSource): void => {
    if (config === undefined) return;
    for (const protocol of NATIVE_TOOL_PROTOCOLS) {
      const slot = config[protocol];
      if (slot !== undefined) assignSlot(protocol, slot, source);
    }
    if (config.replay_scope_headers !== undefined) {
      effective.replay_scope_headers = [...config.replay_scope_headers];
    }
    if (config.max_pause_turns !== undefined) {
      effective.max_pause_turns = config.max_pause_turns;
    }
    if (config.summary_limits !== undefined) {
      effective.summary_limits = mergeSummaryLimits(effective.summary_limits, config.summary_limits);
    }
  };

  applyConfig(layers.provider, 'provider');

  if (layers.modelLegacyTools !== undefined && layers.model?.openai_responses === undefined) {
    assignSlot('openai_responses', structuredClone(layers.modelLegacyTools) as NativeToolDeclaration[], 'legacy_request_params');
  }
  applyConfig(layers.model, 'model');

  if (layers.overridesLegacyTools !== undefined && layers.overrides?.openai_responses === undefined) {
    assignSlot('openai_responses', structuredClone(layers.overridesLegacyTools) as NativeToolDeclaration[], 'legacy_request_params');
  }
  applyConfig(layers.overrides, 'override');

  if (layers.recipeLegacyTools !== undefined && layers.recipe?.openai_responses === undefined) {
    assignSlot('openai_responses', structuredClone(layers.recipeLegacyTools) as NativeToolDeclaration[], 'recipe');
  }
  applyConfig(layers.recipe, 'recipe');

  return {
    effective: Object.keys(effective).length > 0 ? effective : undefined,
    sources,
  };
}

function readSlotEntries(slot: NativeToolSlot): {
  readonly tools: readonly NativeToolDeclaration[];
  readonly slotMeta?: Omit<NativeToolSlotObject, 'tools'>;
} {
  if (Array.isArray(slot)) {
    return { tools: slot };
  }
  const { tools, ...slotMeta } = slot;
  return { tools, slotMeta };
}

/** Extracts top-level and slot-level non-tool policy metadata (replay scope headers, pause turns, summary limits). */
export function extractNativeToolSlotPolicyMetadata(
  protocol: NativeToolProtocol,
  config: NativeToolsConfig | undefined,
): NativeToolSlotPolicyMetadata {
  const slot = config?.[protocol];
  const slotMeta = slot !== undefined && !Array.isArray(slot) ? readSlotEntries(slot).slotMeta : undefined;
  const replayScopeHeaders =
    slotMeta?.replay_scope_headers !== undefined
      ? [...slotMeta.replay_scope_headers]
      : slotMeta?.replayScopeHeaders !== undefined
        ? [...slotMeta.replayScopeHeaders]
        : config?.replay_scope_headers !== undefined
          ? [...config.replay_scope_headers]
          : undefined;
  const maxPauseTurns =
    slotMeta?.max_pause_turns !== undefined
      ? slotMeta.max_pause_turns
      : slotMeta?.maxPauseTurns !== undefined
        ? slotMeta.maxPauseTurns
        : config?.max_pause_turns;
  const summaryLimits = mergeSummaryLimits(
    config?.summary_limits,
    slotMeta?.summary_limits ?? slotMeta?.summaryLimits,
  );
  const hasExplicitMetadata =
    replayScopeHeaders !== undefined || maxPauseTurns !== undefined || summaryLimits !== undefined;
  return {
    ...(replayScopeHeaders !== undefined ? { replayScopeHeaders } : {}),
    ...(maxPauseTurns !== undefined ? { maxPauseTurns } : {}),
    ...(summaryLimits !== undefined ? { summaryLimits } : {}),
    hasExplicitMetadata,
  };
}

function mergeStringRecords(
  base?: Readonly<Record<string, string>>,
  overlay?: Readonly<Record<string, string>>,
): Record<string, string> | undefined {
  if (base === undefined && overlay === undefined) return undefined;
  const out: Record<string, string> = {};
  const appendRecord = (rec: Readonly<Record<string, string>> | undefined): void => {
    if (rec === undefined) return;
    for (const [key, value] of Object.entries(rec)) {
      const lower = key.toLowerCase();
      if (lower === 'anthropic-beta') {
        const existingKey = Object.keys(out).find((k) => k.toLowerCase() === 'anthropic-beta') ?? key;
        const prevTokens = (out[existingKey] ?? '').split(',').map((t) => t.trim()).filter(Boolean);
        const nextTokens = value.split(',').map((t) => t.trim()).filter(Boolean);
        const seen = new Set(prevTokens);
        const merged = [...prevTokens];
        for (const token of nextTokens) {
          if (!seen.has(token)) {
            seen.add(token);
            merged.push(token);
          }
        }
        out[existingKey] = merged.join(',');
      } else {
        out[key] = value;
      }
    }
  };
  appendRecord(base);
  appendRecord(overlay);
  return Object.keys(out).length > 0 ? out : undefined;
}

function mergeUniqueStrings(
  ...lists: (readonly (string | undefined)[] | undefined)[]
): readonly string[] | undefined {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    if (list === undefined) continue;
    for (const item of list) {
      if (typeof item !== 'string' || item.length === 0 || seen.has(item)) continue;
      seen.add(item);
      out.push(item);
    }
  }
  return out.length > 0 ? out : undefined;
}

function mergeRequestConfigs(
  ...configs: (Readonly<Record<string, unknown>> | undefined)[]
): Record<string, unknown> | undefined {
  let out: Record<string, unknown> | undefined;
  for (const config of configs) {
    if (config === undefined) continue;
    out ??= {};
    for (const [key, value] of Object.entries(config)) {
      if (value !== undefined) out[key] = structuredClone(value);
    }
  }
  return out;
}

function extractWireObject(decl: NativeToolDeclaration): Readonly<Record<string, unknown>> | undefined {
  if (isPlainRecord(decl.wire)) {
    return Object.keys(decl.wire).length > 0 ? structuredClone(decl.wire) : undefined;
  }
  const rawType = typeof decl['type'] === 'string' ? decl['type'] : undefined;
  const keepHeadersInWire = rawType === 'mcp';
  const wire: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(decl)) {
    if (value === undefined) continue;
    if (KIKI_SHORTHAND_META_KEYS.has(key)) continue;
    if (key === 'headers' && !keepHeadersInWire) continue;
    wire[key] = structuredClone(value);
  }
  return Object.keys(wire).length > 0 ? wire : undefined;
}

function readDeclarationHeaders(decl: NativeToolDeclaration): Record<string, string> | undefined {
  const explicitKiki = (decl.kiki_headers ?? decl.kikiHeaders) as Record<string, string> | undefined;
  if (isPlainRecord(decl.wire)) {
    return mergeStringRecords(decl.headers as Record<string, string> | undefined, explicitKiki);
  }
  const rawType = typeof decl['type'] === 'string' ? decl['type'] : undefined;
  if (rawType === 'mcp') {
    return explicitKiki !== undefined ? { ...explicitKiki } : undefined;
  }
  return mergeStringRecords(decl.headers as Record<string, string> | undefined, explicitKiki);
}

function hasRequestConfigMediaModality(
  requestConfig: Readonly<Record<string, unknown>> | undefined,
): boolean {
  const modalities = requestConfig?.['responseModalities'] ?? requestConfig?.['response_modalities'];
  if (!Array.isArray(modalities)) return false;
  return modalities.some(
    (entry) => typeof entry === 'string' && (entry.toUpperCase() === 'IMAGE' || entry.toUpperCase() === 'AUDIO'),
  );
}

function stripRequestConfigMediaModality(
  requestConfig: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> | undefined {
  if (requestConfig === undefined || !hasRequestConfigMediaModality(requestConfig)) {
    return requestConfig;
  }
  const nextConfig: Record<string, unknown> = structuredClone(requestConfig);
  for (const key of ['responseModalities', 'response_modalities'] as const) {
    const raw = nextConfig[key];
    if (!Array.isArray(raw)) continue;
    const filtered = raw.filter(
      (entry) => typeof entry !== 'string' || (entry.toUpperCase() !== 'IMAGE' && entry.toUpperCase() !== 'AUDIO'),
    );
    if (
      filtered.length === 0 ||
      (filtered.length === 1 && typeof filtered[0] === 'string' && filtered[0].toUpperCase() === 'TEXT')
    ) {
      delete nextConfig[key];
    } else {
      nextConfig[key] = filtered;
    }
  }
  return Object.keys(nextConfig).length > 0 ? nextConfig : undefined;
}

/** Strips denied capability effects (disallowed wire keys, disallowed single-tool wire, or media modalities) from a descriptor. */
export function stripDeniedNativeEffectsFromDescriptor(
  descriptor: NativeToolDescriptor,
  deniedEffects: readonly NativeToolEffect[],
): NativeToolDescriptor | undefined {
  if (deniedEffects.length === 0) return descriptor;
  const deniedSet = new Set(deniedEffects);
  const survivingEffects = descriptor.effects.filter((effect) => !deniedSet.has(effect));
  if (survivingEffects.length === 0) return undefined;

  let nextWire: Record<string, unknown> | undefined =
    descriptor.wire !== undefined ? structuredClone(descriptor.wire) : undefined;
  let nextRequestConfig = descriptor.requestConfig;

  for (const denied of deniedEffects) {
    if (denied.source === 'request_config') {
      nextRequestConfig = stripRequestConfigMediaModality(nextRequestConfig);
    } else if (denied.source === 'wire') {
      if (denied.wireKey !== undefined && nextWire !== undefined) {
        delete nextWire[denied.wireKey];
        if (Object.keys(nextWire).length === 0) {
          nextWire = undefined;
        }
      } else {
        nextWire = undefined;
      }
    } else if (denied.source === 'explicit') {
      nextWire = undefined;
    }
  }

  if (nextWire === undefined && nextRequestConfig === undefined) {
    return undefined;
  }

  const remainingCategories: NativeToolCategory[] = [];
  for (const effect of survivingEffects) {
    if (effect.category !== 'custom' && !remainingCategories.includes(effect.category)) {
      remainingCategories.push(effect.category);
    }
  }
  const survivingMatchNames =
    mergeUniqueStrings(...survivingEffects.map((effect) => effect.policyNames)) ?? descriptor.matchNames;
  const survivingConflicts = descriptor.defaultConflictNames.filter((name) =>
    survivingEffects.some((effect) => effect.policyNames.includes(name)),
  );
  return {
    ...descriptor,
    wire: nextWire,
    requestConfig: nextRequestConfig,
    category: remainingCategories[0],
    categories: remainingCategories,
    effects: survivingEffects,
    policyName: survivingEffects[0]?.policyNames[0] ?? descriptor.policyName,
    matchNames: survivingMatchNames,
    defaultConflictNames: survivingConflicts,
  };
}

/** Strips IMAGE/AUDIO responseModalities from a descriptor when media capability is denied while keeping allowed wire tools. */
export function stripNativeMediaModalityFromDescriptor(
  descriptor: NativeToolDescriptor,
): NativeToolDescriptor | undefined {
  const deniedMediaEffects = descriptor.effects.filter((effect) => effect.category === 'media');
  if (deniedMediaEffects.length === 0) {
    return descriptor.categories.every((c) => c === 'media') ? undefined : descriptor;
  }
  return stripDeniedNativeEffectsFromDescriptor(descriptor, deniedMediaEffects);
}

function defaultPolicyNameForCategory(category: NativeToolCategory | undefined): string | undefined {
  switch (category) {
    case 'web':
      return 'WebSearch';
    case 'media':
      return 'NativeImage';
    case 'code':
      return 'NativeCode';
    case 'files':
      return 'NativeFiles';
    case 'mcp':
      return 'NativeMcp';
    default:
      return undefined;
  }
}

function deriveSemantics(
  protocol: NativeToolProtocol,
  wire: Readonly<Record<string, unknown>> | undefined,
  requestConfig: Readonly<Record<string, unknown>> | undefined,
): {
  readonly rawType?: string;
  readonly rawName?: string;
  readonly mcpServerLabel?: string;
  readonly category?: NativeToolCategory;
  readonly categories: readonly NativeToolCategory[];
  readonly effects: readonly NativeToolEffect[];
  readonly defaultPolicyName?: string;
  readonly defaultConflictNames: readonly string[];
} {
  const rawType =
    typeof wire?.['type'] === 'string' && wire['type'].length > 0
      ? wire['type']
      : wire !== undefined
        ? Object.keys(wire)[0]
        : undefined;
  const mcpServerLabel =
    typeof wire?.['server_label'] === 'string' && wire['server_label'].length > 0
      ? wire['server_label']
      : typeof wire?.['mcp_server_name'] === 'string' && wire['mcp_server_name'].length > 0
        ? wire['mcp_server_name']
        : undefined;
  const rawName =
    typeof wire?.['name'] === 'string' && wire['name'].length > 0
      ? wire['name']
      : mcpServerLabel;

  const effects: NativeToolEffect[] = [];
  const categories: NativeToolCategory[] = [];
  const addEffect = (effect: NativeToolEffect): void => {
    effects.push(effect);
    if (effect.category !== 'custom' && !categories.includes(effect.category)) categories.push(effect.category);
  };
  let defaultPolicyName: string | undefined;
  const defaultConflictNames: string[] = [];
  const addConflict = (name: string): void => {
    if (!defaultConflictNames.includes(name)) defaultConflictNames.push(name);
  };

  if (protocol === 'openai_responses') {
    if (rawType !== undefined && (rawType === 'web_search' || rawType.startsWith('web_search_') || rawType === 'x_search')) {
      addEffect({
        category: 'web',
        policyNames: mergeUniqueStrings(['WebSearch', rawType]) ?? ['WebSearch'],
        source: 'wire',
      });
      defaultPolicyName = 'WebSearch';
      addConflict('WebSearch');
    } else if (rawType === 'image_generation') {
      addEffect({
        category: 'media',
        policyNames: ['NativeImage', 'image_generation'],
        source: 'wire',
      });
      defaultPolicyName = 'NativeImage';
    } else if (rawType === 'code_interpreter') {
      addEffect({
        category: 'code',
        policyNames: ['NativeCode', 'code_interpreter'],
        source: 'wire',
      });
      defaultPolicyName = 'NativeCode';
    } else if (rawType === 'file_search') {
      addEffect({
        category: 'files',
        policyNames: ['NativeFiles', 'file_search'],
        source: 'wire',
      });
      defaultPolicyName = 'NativeFiles';
    } else if (rawType === 'mcp' || rawType === 'mcp_toolset' || mcpServerLabel !== undefined) {
      const mcpPolicyName = mcpServerLabel ?? rawName ?? 'NativeMcp';
      addEffect({
        category: 'mcp',
        policyNames: mergeUniqueStrings(['mcp', 'NativeMcp', mcpServerLabel, rawName, rawType, mcpPolicyName]) ?? ['mcp'],
        source: 'wire',
      });
      defaultPolicyName = mcpPolicyName;
    }
  } else if (protocol === 'anthropic') {
    if (rawType === 'mcp' || rawType === 'mcp_toolset' || mcpServerLabel !== undefined) {
      const mcpPolicyName = mcpServerLabel ?? rawName ?? 'NativeMcp';
      addEffect({
        category: 'mcp',
        policyNames: mergeUniqueStrings(['mcp', 'NativeMcp', mcpServerLabel, rawName, rawType, mcpPolicyName]) ?? ['mcp'],
        source: 'wire',
      });
      defaultPolicyName = mcpPolicyName;
    } else if (rawType?.startsWith('web_search') || rawName === 'web_search') {
      addEffect({
        category: 'web',
        policyNames: mergeUniqueStrings(['WebSearch', rawType, rawName]) ?? ['WebSearch'],
        source: 'wire',
      });
      defaultPolicyName = 'WebSearch';
      addConflict('WebSearch');
    } else if (rawType?.startsWith('web_fetch') || rawName === 'web_fetch') {
      addEffect({
        category: 'web',
        policyNames: mergeUniqueStrings(['FetchURL', rawType, rawName]) ?? ['FetchURL'],
        source: 'wire',
      });
      defaultPolicyName = 'FetchURL';
      addConflict('FetchURL');
    } else if (rawType?.startsWith('code_execution') || rawName === 'code_execution') {
      addEffect({
        category: 'code',
        policyNames: mergeUniqueStrings(['NativeCode', rawType, rawName]) ?? ['NativeCode'],
        source: 'wire',
      });
      defaultPolicyName = 'NativeCode';
    }
  } else {
    const wireKeys = wire !== undefined ? Object.keys(wire) : [];
    for (const key of wireKeys) {
      if (key === 'googleSearch' || key === 'google_search' || key === 'googleSearchRetrieval' || key === 'google_search_retrieval') {
        addEffect({
          category: 'web',
          policyNames: ['WebSearch', key],
          source: 'wire',
          wireKey: key,
        });
        defaultPolicyName ??= 'WebSearch';
        addConflict('WebSearch');
      } else if (key === 'urlContext' || key === 'url_context') {
        addEffect({
          category: 'web',
          policyNames: ['FetchURL', key],
          source: 'wire',
          wireKey: key,
        });
        defaultPolicyName ??= 'FetchURL';
        addConflict('FetchURL');
      } else if (key === 'codeExecution' || key === 'code_execution') {
        addEffect({
          category: 'code',
          policyNames: ['NativeCode', key],
          source: 'wire',
          wireKey: key,
        });
        defaultPolicyName ??= 'NativeCode';
      } else if (key === 'fileSearch' || key === 'file_search') {
        addEffect({
          category: 'files',
          policyNames: ['NativeFiles', key],
          source: 'wire',
          wireKey: key,
        });
        defaultPolicyName ??= 'NativeFiles';
      }
    }
  }

  if (hasRequestConfigMediaModality(requestConfig)) {
    addEffect({
      category: 'media',
      policyNames: ['NativeImage'],
      source: 'request_config',
    });
    defaultPolicyName ??= 'NativeImage';
  }

  return {
    rawType: rawType ?? (categories.includes('media') ? 'image_generation' : undefined),
    rawName,
    mcpServerLabel,
    category: categories[0],
    categories,
    effects,
    defaultPolicyName,
    defaultConflictNames,
  };
}

/** Compiles one protocol slot (with optional legacy openai_responses fallback) into normalized descriptors. */
export function compileNativeToolDescriptors(
  protocol: NativeToolProtocol,
  config: NativeToolsConfig | undefined,
  legacyTools?: readonly Readonly<Record<string, unknown>>[],
): readonly NativeToolDescriptor[] {
  const explicitSlot = config?.[protocol];
  const slot: NativeToolSlot | undefined =
    explicitSlot !== undefined
      ? explicitSlot
      : protocol === 'openai_responses' && legacyTools !== undefined
        ? (legacyTools as NativeToolDeclaration[])
        : undefined;
  if (slot === undefined) return [];

  const { tools, slotMeta } = readSlotEntries(slot);
  const slotHeaders = slotMeta?.headers;
  const slotInclude = slotMeta?.include;
  const slotCategory = slotMeta?.category;
  const slotLocalPolicy = slotMeta?.local_policy ?? slotMeta?.localPolicy;
  const slotConflictNames = slotMeta?.conflict_names ?? slotMeta?.conflictNames;
  const slotPolicyName = slotMeta?.policy_name ?? slotMeta?.policyName;
  const slotRequestConfig = slotMeta?.request_config ?? slotMeta?.requestConfig;
  const slotMetaPolicy = extractNativeToolSlotPolicyMetadata(protocol, config);

  const descriptors: NativeToolDescriptor[] = [];
  for (let index = 0; index < tools.length; index++) {
    const decl = tools[index]!;
    if (decl.enabled === false) continue;
    const wire = extractWireObject(decl);
    const requestConfig = mergeRequestConfigs(
      slotRequestConfig,
      (decl.request_config ?? decl.requestConfig) as Readonly<Record<string, unknown>> | undefined,
    );
    if (wire === undefined && requestConfig === undefined) continue;

    const derived = deriveSemantics(protocol, wire, requestConfig);
    const declExplicitPolicyName = decl.policy_name ?? decl.policyName;
    const explicitCategory = decl.category ?? slotCategory;
    const fallbackPolicyName =
      declExplicitPolicyName ??
      slotPolicyName ??
      derived.defaultPolicyName ??
      defaultPolicyNameForCategory(explicitCategory) ??
      derived.rawName ??
      derived.rawType ??
      `${protocol}_native_${index}`;

    let effects: readonly NativeToolEffect[];
    if (derived.effects.length > 0) {
      effects = derived.effects;
    } else {
      const cat: NativeFactCategory = explicitCategory ?? 'custom';
      const defaultCatName = defaultPolicyNameForCategory(explicitCategory);
      const customNames =
        mergeUniqueStrings(
          [fallbackPolicyName],
          cat === 'mcp' ? ['mcp'] : undefined,
          defaultCatName !== undefined ? [defaultCatName] : undefined,
          derived.rawType !== undefined ? [derived.rawType] : undefined,
          derived.rawName !== undefined ? [derived.rawName] : undefined,
          derived.mcpServerLabel !== undefined ? [derived.mcpServerLabel] : undefined,
        ) ?? [fallbackPolicyName];
      effects = [{ category: cat, policyNames: customNames, source: 'explicit' }];
    }

    const categories: NativeToolCategory[] = [];
    for (const effect of effects) {
      if (effect.category !== 'custom' && !categories.includes(effect.category)) categories.push(effect.category);
    }
    const category = categories[0];
    const policyName = effects[0]?.policyNames[0] ?? fallbackPolicyName;
    const localPolicy = decl.local_policy ?? decl.localPolicy ?? slotLocalPolicy ?? 'coexist';
    const explicitConflictNames =
      mergeUniqueStrings(slotConflictNames, decl.conflict_names ?? decl.conflictNames) ?? [];
    const headers = mergeStringRecords(slotHeaders, readDeclarationHeaders(decl));
    const include = mergeUniqueStrings(slotInclude, decl.include);
    const declScopeHeaders =
      decl.replay_scope_headers !== undefined ? decl.replay_scope_headers : decl.replayScopeHeaders;
    const replayScopeHeaders =
      declScopeHeaders !== undefined
        ? [...declScopeHeaders]
        : slotMetaPolicy.replayScopeHeaders !== undefined
          ? [...slotMetaPolicy.replayScopeHeaders]
          : undefined;
    const declMaxPause =
      typeof decl['max_pause_turns'] === 'number'
        ? decl['max_pause_turns']
        : typeof decl['maxPauseTurns'] === 'number'
          ? decl['maxPauseTurns']
          : undefined;
    const maxPauseTurns = declMaxPause !== undefined ? declMaxPause : slotMetaPolicy.maxPauseTurns;
    const declSummaryLimits = (decl['summary_limits'] ?? decl['summaryLimits']) as NativeSummaryLimits | undefined;
    const summaryLimits = mergeSummaryLimits(slotMetaPolicy.summaryLimits, declSummaryLimits);
    const matchNames =
      mergeUniqueStrings(...effects.map((effect) => effect.policyNames)) ?? [policyName];
    const id = decl.id ?? `${protocol}:${derived.rawType ?? policyName}${derived.rawName ? `:${derived.rawName}` : ''}:${index}`;

    descriptors.push({
      id,
      protocol,
      wire,
      rawType: derived.rawType,
      rawName: derived.rawName,
      mcpServerLabel: derived.mcpServerLabel,
      category,
      categories,
      effects,
      policyName,
      matchNames,
      localPolicy,
      explicitConflictNames,
      defaultConflictNames: derived.defaultConflictNames,
      headers,
      include,
      requestConfig,
      replayScopeHeaders,
      maxPauseTurns,
      summaryLimits,
    });
  }
  return descriptors;
}

/** Aggregates admitted NativeToolDescriptors into a single per-turn NativeToolRequestPlan. */
export function buildNativeToolRequestPlan(
  protocol: NativeToolProtocol,
  descriptors: readonly NativeToolDescriptor[],
  configReplayScopeHeaders?: readonly string[],
  configOptions?: {
    readonly maxPauseTurns?: number;
    readonly summaryLimits?: NativeSummaryLimits;
  },
): NativeToolRequestPlan {
  let headers: Record<string, string> | undefined;
  const includeLists: (readonly string[] | undefined)[] = [];
  const configList: (Readonly<Record<string, unknown>> | undefined)[] = [];
  let hasExplicitScopeHeaders = configReplayScopeHeaders !== undefined;
  let explicitEmptyDisable = configReplayScopeHeaders !== undefined && configReplayScopeHeaders.length === 0;
  const scopeHeaderLists: (readonly string[] | undefined)[] = [configReplayScopeHeaders];
  let maxPauseTurns: number | undefined = configOptions?.maxPauseTurns;
  const summaryLimitList: (NativeSummaryLimits | undefined)[] = [configOptions?.summaryLimits];

  for (const descriptor of descriptors) {
    headers = mergeStringRecords(headers, descriptor.headers);
    includeLists.push(descriptor.include);
    configList.push(descriptor.requestConfig);
    if (descriptor.replayScopeHeaders !== undefined) {
      hasExplicitScopeHeaders = true;
      if (descriptor.replayScopeHeaders.length === 0) {
        explicitEmptyDisable = true;
      } else {
        explicitEmptyDisable = false;
        scopeHeaderLists.push(descriptor.replayScopeHeaders);
      }
    }
    if (descriptor.maxPauseTurns !== undefined) {
      maxPauseTurns = descriptor.maxPauseTurns;
    }
    if (descriptor.summaryLimits !== undefined) {
      summaryLimitList.push(descriptor.summaryLimits);
    }
  }

  const configuredScopeHeaders = mergeUniqueStrings(...scopeHeaderLists);
  const replayScopeHeaders = explicitEmptyDisable
    ? []
    : hasExplicitScopeHeaders
      ? configuredScopeHeaders ?? []
      : [...DEFAULT_REPLAY_SCOPE_HEADERS];

  const mergedSummaryLimits = mergeSummaryLimits(...summaryLimitList);
  return {
    protocol,
    descriptors,
    headers,
    include: mergeUniqueStrings(...includeLists),
    requestConfig: mergeRequestConfigs(...configList),
    replayScopeHeaders,
    ...(maxPauseTurns !== undefined ? { maxPauseTurns } : {}),
    ...(mergedSummaryLimits !== undefined ? { summaryLimits: mergedSummaryLimits } : {}),
  };
}

/** Extracts a deterministic replay scope token from response or request headers. */
export function extractReplayScopeFromHeaders(
  headers: Headers | Readonly<Record<string, string | undefined>> | undefined,
  headerNames: readonly string[] = DEFAULT_REPLAY_SCOPE_HEADERS,
): string | undefined {
  if (headers === undefined || headerNames.length === 0) return undefined;
  const normalizedNames = headerNames.map((name) => name.trim().toLowerCase()).filter(Boolean);
  if (normalizedNames.length === 0) return undefined;

  const pairs: [string, string][] = [];
  if (typeof (headers as Headers).get === 'function') {
    const h = headers as Headers;
    for (const name of normalizedNames) {
      const value = h.get(name)?.trim();
      if (value) pairs.push([name, value]);
    }
  } else {
    const record = headers as Readonly<Record<string, string | undefined>>;
    const byLower = new Map<string, string>();
    for (const [key, value] of Object.entries(record)) {
      if (typeof value === 'string' && value.trim().length > 0) {
        byLower.set(key.toLowerCase(), value.trim());
      }
    }
    for (const name of normalizedNames) {
      const value = byLower.get(name);
      if (value !== undefined) pairs.push([name, value]);
    }
  }

  if (pairs.length === 0) return undefined;
  pairs.sort((a, b) => a[0].localeCompare(b[0]));
  return pairs.map(([k, v]) => `${k}=${v}`).join(';');
}

/** Combines a base reasoningOrigin with a hashed gateway replay scope fingerprint (never persisting raw scope header values). */
export function formatNativeReplayOrigin(baseOrigin: string, replayScope?: string): string {
  if (replayScope === undefined || replayScope.length === 0) return baseOrigin;
  const token = replayScope.startsWith('sha256:')
    ? replayScope
    : `sha256:${createHash('sha256').update(replayScope).digest('hex').slice(0, 32)}`;
  return `${baseOrigin}\0scope:${token}`;
}

/** Computes a deterministic content digest over message content and toolCalls for replay invalidation. */
export function computeNativeContentDigest(message: Pick<Message, 'content' | 'toolCalls'>): string {
  const normalizedContent = message.content.map((part) => {
    if (part.type === 'think' && part.reasoningOrigin !== undefined) {
      const { reasoningOrigin: _ignored, ...rest } = part;
      return rest;
    }
    return part;
  });
  return createHash('sha256')
    .update(JSON.stringify({ content: normalizedContent, toolCalls: message.toolCalls }))
    .digest('hex');
}

/** Reads unified native facts from a Message, with backward-compat fallback for legacy responsesHostedSearch. */
export function readEffectiveMessageNativeFacts(message: Message): readonly NativeFact[] {
  if (message.native !== undefined && message.native.facts.length > 0) {
    return message.native.facts as readonly NativeFact[];
  }
  return extractLegacyHostedSearchFacts(message.responsesHostedSearch);
}

/** Formats native tool facts into compact provenance-cited read-only context for cross-model switching. */
export function formatNativeFactsForCrossModelContext(
  facts: readonly NativeFact[],
  limits?: NativeSummaryLimits,
): string | undefined {
  if (facts.length === 0) return undefined;
  const maxSources = limits?.max_sources ?? limits?.maxSources ?? 8;
  const maxStdout = limits?.max_stdout_chars ?? limits?.maxStdoutChars ?? 600;
  const maxStderr = limits?.max_stderr_chars ?? limits?.maxStderrChars ?? 400;
  const clip = (text: string, limit: number): string => (limit === 0 ? text : text.slice(0, limit));
  const lines: string[] = [];
  for (const fact of facts) {
    if (fact.category === 'media') continue;
    const parts: string[] = [`[Native ${fact.toolName} (${fact.status})]`];
    if (fact.query) parts.push(`query: ${fact.query}`);
    else if (fact.queries && fact.queries.length > 0) parts.push(`queries: ${fact.queries.join('; ')}`);
    if (fact.summary) parts.push(fact.summary);
    if (fact.codeExecution) {
      const ce = fact.codeExecution;
      if (ce.outcome) parts.push(`outcome: ${ce.outcome}`);
      if (ce.stdout) parts.push(`stdout: ${clip(ce.stdout, maxStdout)}`);
      if (ce.stderr) parts.push(`stderr: ${clip(ce.stderr, maxStderr)}`);
    }
    if (fact.sources && fact.sources.length > 0) {
      const sourceSlice = maxSources === 0 ? fact.sources : fact.sources.slice(0, maxSources);
      const cited = sourceSlice
        .map((s) => (s.title && s.url ? `${s.title} (${s.url})` : s.url ?? s.title ?? ''))
        .filter(Boolean);
      if (cited.length > 0) parts.push(`sources: ${cited.join(', ')}`);
    }
    lines.push(parts.join(' | '));
  }
  return lines.length > 0 ? lines.join('\n') : undefined;
}
