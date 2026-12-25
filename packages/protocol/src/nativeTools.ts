import { z } from 'zod';
import {
  NATIVE_TOOL_CATEGORIES,
  NATIVE_TOOL_PROTOCOLS,
  addServerToolUsage,
  extractLegacyHostedSearchFacts,
  hasServerToolUsage,
  nativeCodeExecutionFactSchema,
  nativeFactCategorySchema,
  nativeFactSchema,
  nativeFactStatusSchema,
  nativeServerToolUsageSchema,
  nativeSourceCitationSchema,
  nativeToolCategorySchema,
  nativeToolProtocolSchema,
  serverToolUsageFromFacts,
  type NativeCodeExecutionFact,
  type NativeFact,
  type NativeFactCategory,
  type NativeFactStatus,
  type NativeServerToolUsage,
  type NativeSourceCitation,
  type NativeToolCategory,
  type NativeToolProtocol,
} from '@kiki/transcript';

export {
  NATIVE_TOOL_CATEGORIES,
  NATIVE_TOOL_PROTOCOLS,
  addServerToolUsage,
  extractLegacyHostedSearchFacts,
  hasServerToolUsage,
  nativeCodeExecutionFactSchema,
  nativeFactCategorySchema,
  nativeFactSchema,
  nativeFactStatusSchema,
  nativeServerToolUsageSchema,
  nativeSourceCitationSchema,
  nativeToolCategorySchema,
  nativeToolProtocolSchema,
  serverToolUsageFromFacts,
  type NativeCodeExecutionFact,
  type NativeFact,
  type NativeFactCategory,
  type NativeFactStatus,
  type NativeServerToolUsage,
  type NativeSourceCitation,
  type NativeToolCategory,
  type NativeToolProtocol,
};

export const NATIVE_TOOL_LOCAL_POLICIES = [
  'coexist',
  'replace',
  'exclusive_native',
  'skip_when_client_tools_present',
] as const;

export const nativeToolLocalPolicySchema = /* @__PURE__ */ z.enum(NATIVE_TOOL_LOCAL_POLICIES);
export type NativeToolLocalPolicy = z.infer<typeof nativeToolLocalPolicySchema>;

export const NATIVE_TOOL_SLOT_SOURCES = [
  'model',
  'provider',
  'override',
  'recipe',
  'legacy_request_params',
  'none',
] as const;

export const nativeToolSlotSourceSchema = /* @__PURE__ */ z.enum(NATIVE_TOOL_SLOT_SOURCES);
export type NativeToolSlotSource = z.infer<typeof nativeToolSlotSourceSchema>;

export const DEFAULT_REPLAY_SCOPE_HEADERS = ['x-cpr-replay-scope'] as const;

/** Sentinel placeholder emitted by ordinary directory reads in place of redacted native tool credentials. */
export const NATIVE_TOOL_REDACTED_SENTINEL = '••••••••';

const SENSITIVE_NATIVE_TOOL_KEY_RE =
  /^(?:authorization|proxy[-_]?authorization|x[-_]?api[-_]?key|api[-_]?key|apikey|cookie|set[-_]?cookie|token|secret|password|passwd|credential|private[-_]?key|access[-_]?key|secret[-_]?key|subscription[-_]?key|functions[-_]?key|master[-_]?key|signing[-_]?key|client[-_]?key|auth[-_]?key|x[-_]?auth[-_]?token|x[-_]?xai[-_]?token[-_]?auth|x[-_]?authenticateresponse)$|(?:^|[-_])(?:authorization|api[-_]?key|access[-_]?key|private[-_]?key|secret[-_]?key|subscription[-_]?key|functions[-_]?key|master[-_]?key|signing[-_]?key|client[-_]?key|auth[-_]?key|token|secret|password|passwd|cookie|credential)s?$/i;

const NON_SECRET_HEADER_KEY_RE =
  /^(?:idempotency[-_]?key|cache[-_]?key|public[-_]?key|sort[-_]?key|routing[-_]?key|partition[-_]?key|group[-_]?key)$/i;

const HEADER_CREDENTIAL_KEY_SUFFIX_RE = /[-_]key$/i;

/** Returns true when a native tool wire/header key may carry credentials and is redacted in ordinary directory reads. */
export function isSensitiveNativeToolKey(
  key: string,
  options?: { readonly inHeaders?: boolean },
): boolean {
  const normalized = key.trim();
  if (normalized.length === 0) return false;
  if (SENSITIVE_NATIVE_TOOL_KEY_RE.test(normalized)) return true;
  if (options?.inHeaders === true && !NON_SECRET_HEADER_KEY_RE.test(normalized)) {
    return HEADER_CREDENTIAL_KEY_SUFFIX_RE.test(normalized);
  }
  return false;
}

/** Returns true when a value is the exact redacted credential sentinel emitted by ordinary directory reads. */
export function isNativeToolRedactedValue(value: unknown): value is typeof NATIVE_TOOL_REDACTED_SENTINEL {
  return value === NATIVE_TOOL_REDACTED_SENTINEL;
}

const stringRecordSchema = /* @__PURE__ */ z.record(z.string().min(1), z.string());
const nonEmptyStringArraySchema = /* @__PURE__ */ z.array(z.string().min(1));
const plainJsonObjectSchema = /* @__PURE__ */ z.record(z.string(), z.unknown());
const nonNegativeIntSchema = /* @__PURE__ */ z.number().int().min(0);

/**
 * Optional truncation budgets for cross-model native evidence and custom tool summaries.
 * Setting any field to `0` disables truncation for that dimension.
 */
export const nativeSummaryLimitsSchema = /* @__PURE__ */ z
  .object({
    max_sources: nonNegativeIntSchema.optional(),
    maxSources: nonNegativeIntSchema.optional(),
    max_stdout_chars: nonNegativeIntSchema.optional(),
    maxStdoutChars: nonNegativeIntSchema.optional(),
    max_stderr_chars: nonNegativeIntSchema.optional(),
    maxStderrChars: nonNegativeIntSchema.optional(),
    max_tool_input_chars: nonNegativeIntSchema.optional(),
    maxToolInputChars: nonNegativeIntSchema.optional(),
    max_tool_output_chars: nonNegativeIntSchema.optional(),
    maxToolOutputChars: nonNegativeIntSchema.optional(),
  })
  .strict();

export type NativeSummaryLimits = z.infer<typeof nativeSummaryLimitsSchema>;

/**
 * One provider-native tool declaration. Accepts either an explicit envelope
 * (`{ wire, headers?, include?, category?, local_policy?, conflict_names?, ... }`)
 * or a bare verbatim upstream protocol object (e.g. `{ type: 'web_search' }` or
 * `{ googleSearch: {} }`), preserving arbitrary upstream keys without static
 * type whitelists or snake/camel key rewriting.
 */
export const nativeToolDeclarationSchema = /* @__PURE__ */ z
  .object({
    id: z.string().min(1).optional(),
    enabled: z.boolean().optional(),
    wire: plainJsonObjectSchema.optional(),
    category: nativeToolCategorySchema.optional(),
    local_policy: nativeToolLocalPolicySchema.optional(),
    localPolicy: nativeToolLocalPolicySchema.optional(),
    conflict_names: nonEmptyStringArraySchema.optional(),
    conflictNames: nonEmptyStringArraySchema.optional(),
    policy_name: z.string().min(1).optional(),
    policyName: z.string().min(1).optional(),
    headers: stringRecordSchema.optional(),
    kiki_headers: stringRecordSchema.optional(),
    kikiHeaders: stringRecordSchema.optional(),
    include: nonEmptyStringArraySchema.optional(),
    request_config: plainJsonObjectSchema.optional(),
    requestConfig: plainJsonObjectSchema.optional(),
    replay_scope_headers: nonEmptyStringArraySchema.optional(),
    replayScopeHeaders: nonEmptyStringArraySchema.optional(),
  })
  .passthrough();

export type NativeToolDeclaration = z.infer<typeof nativeToolDeclarationSchema>;

/**
 * Optional slot-level wrapper carrying shared metadata (`headers`, `include`,
 * `category`, `local_policy`, `conflict_names`, `request_config`,
 * `replay_scope_headers`) alongside the slot's `tools` array.
 */
export const nativeToolSlotObjectSchema = /* @__PURE__ */ z
  .object({
    tools: z.array(nativeToolDeclarationSchema),
    headers: stringRecordSchema.optional(),
    include: nonEmptyStringArraySchema.optional(),
    category: nativeToolCategorySchema.optional(),
    local_policy: nativeToolLocalPolicySchema.optional(),
    localPolicy: nativeToolLocalPolicySchema.optional(),
    conflict_names: nonEmptyStringArraySchema.optional(),
    conflictNames: nonEmptyStringArraySchema.optional(),
    policy_name: z.string().min(1).optional(),
    policyName: z.string().min(1).optional(),
    request_config: plainJsonObjectSchema.optional(),
    requestConfig: plainJsonObjectSchema.optional(),
    replay_scope_headers: nonEmptyStringArraySchema.optional(),
    replayScopeHeaders: nonEmptyStringArraySchema.optional(),
    max_pause_turns: nonNegativeIntSchema.optional(),
    maxPauseTurns: nonNegativeIntSchema.optional(),
    summary_limits: nativeSummaryLimitsSchema.optional(),
    summaryLimits: nativeSummaryLimitsSchema.optional(),
  })
  .strict();

export type NativeToolSlotObject = z.infer<typeof nativeToolSlotObjectSchema>;

export const nativeToolSlotSchema = /* @__PURE__ */ z.union([
  z.array(nativeToolDeclarationSchema),
  nativeToolSlotObjectSchema,
]);

export type NativeToolSlot = z.infer<typeof nativeToolSlotSchema>;

/**
 * Protocol-slotted native tools configuration stored on a provider, model,
 * model override, or recipe. Omitting a slot inherits from lower layers; an
 * empty array `[]` explicitly disables the slot at that layer.
 */
export const nativeToolsConfigSchema = /* @__PURE__ */ z
  .object({
    openai_responses: nativeToolSlotSchema.optional(),
    anthropic: nativeToolSlotSchema.optional(),
    'google-genai': nativeToolSlotSchema.optional(),
    replay_scope_headers: nonEmptyStringArraySchema.optional(),
    max_pause_turns: nonNegativeIntSchema.optional(),
    summary_limits: nativeSummaryLimitsSchema.optional(),
  })
  .strict();

export type NativeToolsConfig = z.infer<typeof nativeToolsConfigSchema>;
export type NativeToolsWire = NativeToolsConfig;

/**
 * Sparse per-slot PATCH for `native_tools`: absent keeps the stored slot,
 * `null` clears that slot to restore inheritance, `[]` explicitly disables,
 * and a non-empty array or slot object replaces the slot verbatim.
 */
export const nativeToolsPatchSchema = /* @__PURE__ */ z
  .object({
    openai_responses: nativeToolSlotSchema.nullable().optional(),
    anthropic: nativeToolSlotSchema.nullable().optional(),
    'google-genai': nativeToolSlotSchema.nullable().optional(),
    replay_scope_headers: nonEmptyStringArraySchema.nullable().optional(),
    max_pause_turns: nonNegativeIntSchema.nullable().optional(),
    summary_limits: nativeSummaryLimitsSchema.nullable().optional(),
  })
  .strict();

export type NativeToolsPatch = z.infer<typeof nativeToolsPatchSchema>;

export const nativeToolSourcesSchema = /* @__PURE__ */ z
  .object({
    openai_responses: nativeToolSlotSourceSchema.optional(),
    anthropic: nativeToolSlotSourceSchema.optional(),
    'google-genai': nativeToolSlotSourceSchema.optional(),
  })
  .strict();

export type NativeToolSources = z.infer<typeof nativeToolSourcesSchema>;
