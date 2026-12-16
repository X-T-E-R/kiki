import { z } from 'zod';

export const modelSwitchModeSchema = /* @__PURE__ */ z.enum(['direct', 'compact', 'fresh']);
export type ModelSwitchMode = z.infer<typeof modelSwitchModeSchema>;

export const modelSwitchOverflowModeSchema = /* @__PURE__ */ z.enum(['compact', 'fresh']);
export type ModelSwitchOverflowMode = z.infer<typeof modelSwitchOverflowModeSchema>;

export const effortMismatchPolicySchema = /* @__PURE__ */ z.enum(['nearest', 'target_default', 'clamp_down']);
export type EffortMismatchPolicy = z.infer<typeof effortMismatchPolicySchema>;

export const modelBindingEffortSourceSchema = /* @__PURE__ */ z.enum(['explicit', 'target', 'default']);
export type ModelBindingEffortSource = z.infer<typeof modelBindingEffortSourceSchema>;

export const modelBindingSchema = /* @__PURE__ */ z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('alias'),
    ref: z.string().min(1),
    revision: z.string().min(1).optional(),
    requested_effort: z.string().nullable().optional(),
    effort_source: modelBindingEffortSourceSchema.optional(),
  }),
  z.object({
    kind: z.literal('concrete'),
    ref: z.string().min(1),
  }),
]);
export type ModelBinding = z.infer<typeof modelBindingSchema>;

export const modelAliasStrategySchema = /* @__PURE__ */ z.enum(['off', 'script']);
export type ModelAliasStrategy = z.infer<typeof modelAliasStrategySchema>;

export const modelAliasTargetSchema = /* @__PURE__ */ z.object({
  model: z.string().trim().min(1),
  thinking_effort: z.string().trim().min(1).optional(),
});
export type ModelAliasTarget = z.infer<typeof modelAliasTargetSchema>;

export const modelAliasCatalogTargetSchema = /* @__PURE__ */ z.object({
  model: z.string().min(1),
  thinking_effort: z.string().min(1).optional(),
  resolved: z.boolean(),
  provider_id: z.string().optional(),
  display_name: z.string().optional(),
  max_context_size: z.number().int().min(0).optional(),
  capabilities: z.array(z.string()).optional(),
  support_efforts: z.array(z.string()).optional(),
  effective_effort: z.string().optional(),
});
export type ModelAliasCatalogTarget = z.infer<typeof modelAliasCatalogTargetSchema>;

export const modelAliasCatalogItemSchema = /* @__PURE__ */ z.object({
  name: z.string().min(1),
  strategy: modelAliasStrategySchema,
  script: z.string().min(1).optional(),
  switch_mode: modelSwitchModeSchema.optional(),
  overflow_mode: modelSwitchOverflowModeSchema.optional(),
  effort_mismatch: effortMismatchPolicySchema.optional(),
  revision: z.string().min(1),
  targets: z.array(modelAliasCatalogTargetSchema),
  primary_model: z.string().min(1).optional(),
  effective_effort: z.string().optional(),
});
export type ModelAliasCatalogItem = z.infer<typeof modelAliasCatalogItemSchema>;

export const modelAliasEntitySchema = /* @__PURE__ */ z.object({
  name: z.string().min(1),
  strategy: modelAliasStrategySchema,
  script: z.string().min(1).optional(),
  switch_mode: modelSwitchModeSchema.optional(),
  overflow_mode: modelSwitchOverflowModeSchema.optional(),
  effort_mismatch: effortMismatchPolicySchema.optional(),
  targets: z.array(modelAliasTargetSchema).min(1),
  revision: z.string().min(1),
});
export type ModelAliasEntity = z.infer<typeof modelAliasEntitySchema>;

export const createModelAliasRequestSchema = /* @__PURE__ */ z
  .object({
    name: z.string().trim().min(1),
    strategy: modelAliasStrategySchema.optional(),
    script: z.string().trim().min(1).optional(),
    switch_mode: modelSwitchModeSchema.optional(),
    overflow_mode: modelSwitchOverflowModeSchema.optional(),
    effort_mismatch: effortMismatchPolicySchema.optional(),
    targets: z.array(modelAliasTargetSchema).min(1),
  })
  .strict();
export type CreateModelAliasRequest = z.infer<typeof createModelAliasRequestSchema>;

export const patchModelAliasRequestSchema = /* @__PURE__ */ z
  .object({
    base_revision: z.string().min(1).optional(),
    strategy: modelAliasStrategySchema.optional(),
    script: z.string().trim().min(1).nullable().optional(),
    switch_mode: modelSwitchModeSchema.nullable().optional(),
    overflow_mode: modelSwitchOverflowModeSchema.nullable().optional(),
    effort_mismatch: effortMismatchPolicySchema.nullable().optional(),
    targets: z.array(modelAliasTargetSchema).min(1).optional(),
    primary_model: z.string().trim().min(1).optional(),
  })
  .strict();
export type PatchModelAliasRequest = z.infer<typeof patchModelAliasRequestSchema>;

export const listModelAliasesResponseSchema = /* @__PURE__ */ z.object({
  items: z.array(modelAliasCatalogItemSchema),
});
export type ListModelAliasesResponse = z.infer<typeof listModelAliasesResponseSchema>;

export const deleteModelAliasResponseSchema = /* @__PURE__ */ z.object({
  deleted: z.literal(true),
  name: z.string().min(1),
});
export type DeleteModelAliasResponse = z.infer<typeof deleteModelAliasResponseSchema>;

export const modelRoutingScriptConfigSchema = /* @__PURE__ */ z.object({
  command: z.string().trim().min(1),
  args: z.array(z.string()).optional(),
  cwd: z.string().trim().min(1).optional(),
  timeout_ms: z.number().int().min(100).max(60_000).optional(),
  env: z.record(z.string(), z.string()).optional(),
});
export type ModelRoutingScriptConfig = z.infer<typeof modelRoutingScriptConfigSchema>;

export const modelRoutingScriptEntitySchema = /* @__PURE__ */ modelRoutingScriptConfigSchema.extend({
  id: z.string().min(1),
  revision: z.string().min(1),
});
export type ModelRoutingScriptEntity = z.infer<typeof modelRoutingScriptEntitySchema>;

export const createModelRoutingScriptRequestSchema = /* @__PURE__ */ z
  .object({
    id: z.string().trim().min(1),
    command: z.string().trim().min(1),
    args: z.array(z.string()).optional(),
    cwd: z.string().trim().min(1).optional(),
    timeout_ms: z.number().int().min(100).max(60_000).optional(),
    env: z.record(z.string(), z.string()).optional(),
  })
  .strict();
export type CreateModelRoutingScriptRequest = z.infer<typeof createModelRoutingScriptRequestSchema>;

export const patchModelRoutingScriptRequestSchema = /* @__PURE__ */ z
  .object({
    base_revision: z.string().min(1).optional(),
    command: z.string().trim().min(1).optional(),
    args: z.array(z.string()).nullable().optional(),
    cwd: z.string().trim().min(1).nullable().optional(),
    timeout_ms: z.number().int().min(100).max(60_000).nullable().optional(),
    env: z.record(z.string(), z.string()).nullable().optional(),
  })
  .strict();
export type PatchModelRoutingScriptRequest = z.infer<typeof patchModelRoutingScriptRequestSchema>;

export const listModelRoutingScriptsResponseSchema = /* @__PURE__ */ z.object({
  items: z.array(modelRoutingScriptEntitySchema),
});
export type ListModelRoutingScriptsResponse = z.infer<typeof listModelRoutingScriptsResponseSchema>;

export const deleteModelRoutingScriptResponseSchema = /* @__PURE__ */ z.object({
  deleted: z.literal(true),
  id: z.string().min(1),
});
export type DeleteModelRoutingScriptResponse = z.infer<typeof deleteModelRoutingScriptResponseSchema>;

export interface ModelSwitchPolicyRuleInput {
  readonly id: string;
  readonly enabled: boolean;
  readonly fromModels?: readonly string[];
  readonly toModels?: readonly string[];
  readonly mode: ModelSwitchMode;
  readonly confirm?: boolean;
}

export interface ModelSwitchPolicyPreferencesInput {
  readonly defaultMode: ModelSwitchMode;
  readonly confirm: boolean;
  readonly overflowMode?: ModelSwitchOverflowMode;
  readonly effortMismatch?: EffortMismatchPolicy;
  readonly aliasSwitchMode?: ModelSwitchMode;
  readonly aliasConfirm?: boolean;
  readonly rules: readonly ModelSwitchPolicyRuleInput[];
}

export interface ResolveModelSwitchPolicyOptions {
  readonly sourceModelSwitchMode?: ModelSwitchMode;
  readonly aliasSwitchMode?: ModelSwitchMode;
  readonly aliasOverflowMode?: ModelSwitchOverflowMode;
  readonly aliasEffortMismatch?: EffortMismatchPolicy;
  readonly isAliasRepoint?: boolean;
}

export interface ResolvedModelSwitchPolicy {
  readonly mode: ModelSwitchMode;
  readonly confirm: boolean;
  readonly overflowMode: ModelSwitchOverflowMode;
  readonly effortMismatch: EffortMismatchPolicy;
  readonly matchedRuleId?: string;
  readonly matchedRuleIndex?: number;
}

/** Case-sensitive glob matcher supporting `*` and `?` wildcards for model switch rules. */
export function matchesModelSwitchPattern(pattern: string, canonicalModelId: string): boolean {
  const characters = Array.from(canonicalModelId);
  let previous = Array.from({ length: characters.length + 1 }, () => false);
  previous[0] = true;
  for (const token of pattern) {
    const current = Array.from({ length: characters.length + 1 }, () => false);
    if (token === '*') {
      current[0] = previous[0] === true;
      for (let index = 1; index <= characters.length; index += 1) {
        current[index] = current[index - 1] === true || previous[index] === true;
      }
    } else {
      for (let index = 1; index <= characters.length; index += 1) {
        current[index] = previous[index - 1] === true && (token === '?' || token === characters[index - 1]);
      }
    }
    previous = current;
  }
  return previous[characters.length] === true;
}

/** Unified model-switch policy resolver shared by engine turn-admission repoints and client UI flows. */
export function resolveModelSwitchPolicy(
  preferences: ModelSwitchPolicyPreferencesInput,
  fromCanonicalId: string,
  toCanonicalId: string,
  explicitMode?: ModelSwitchMode,
  options?: ResolveModelSwitchPolicyOptions,
): ResolvedModelSwitchPolicy {
  const matchedRuleIndex = preferences.rules.findIndex((rule) => {
    if (!rule.enabled) return false;
    const fromMatches = rule.fromModels === undefined || rule.fromModels.some((pattern) => matchesModelSwitchPattern(pattern, fromCanonicalId));
    const toMatches = rule.toModels === undefined || rule.toModels.some((pattern) => matchesModelSwitchPattern(pattern, toCanonicalId));
    return fromMatches && toMatches;
  });
  const rule = preferences.rules[matchedRuleIndex];
  const isAliasRepoint = options?.isAliasRepoint === true;
  const fallbackMode: ModelSwitchMode = isAliasRepoint
    ? (options?.aliasSwitchMode ?? preferences.aliasSwitchMode ?? 'direct')
    : preferences.defaultMode;
  const fallbackConfirm = isAliasRepoint ? (preferences.aliasConfirm ?? false) : preferences.confirm;
  return {
    mode: explicitMode ?? rule?.mode ?? options?.sourceModelSwitchMode ?? fallbackMode,
    confirm: rule?.confirm ?? fallbackConfirm,
    overflowMode: options?.aliasOverflowMode ?? preferences.overflowMode ?? 'compact',
    effortMismatch: options?.aliasEffortMismatch ?? preferences.effortMismatch ?? 'nearest',
    matchedRuleId: rule?.id,
    matchedRuleIndex: rule === undefined ? undefined : matchedRuleIndex,
  };
}

const EFFORT_RANK: Readonly<Record<string, number>> = {
  off: 0,
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
  ultra: 7,
  persistent: 8,
};

function nonEmptyEffort(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}

function effortRankOf(effort: string | undefined): number | undefined {
  const normalized = nonEmptyEffort(effort)?.toLowerCase();
  return normalized === undefined ? undefined : EFFORT_RANK[normalized];
}

/** Maps a requested effort to a supported level using the configured mismatch policy without blocking. */
export function resolveEffortWithMismatchPolicy(
  requested: string | undefined,
  supportedEfforts: readonly string[] | undefined,
  fallbackDefault?: string,
  policy: EffortMismatchPolicy = 'nearest',
): string | undefined {
  const supported = supportedEfforts?.map(nonEmptyEffort).filter((value): value is string => value !== undefined) ?? [];
  const normalizedFallback = nonEmptyEffort(fallbackDefault)?.toLowerCase();
  const normalizedRequested = nonEmptyEffort(requested)?.toLowerCase();
  if (supported.length === 0) {
    return normalizedRequested ?? normalizedFallback;
  }
  const byLower = new Map<string, string>();
  for (const candidate of supported) {
    const lower = candidate.toLowerCase();
    if (!byLower.has(lower)) byLower.set(lower, candidate);
  }
  const resolvedDefault = (normalizedFallback !== undefined ? byLower.get(normalizedFallback) : undefined) ?? supported[0];
  if (normalizedRequested === undefined) {
    return resolvedDefault;
  }
  const exact = byLower.get(normalizedRequested);
  if (exact !== undefined) return exact;
  if (policy === 'target_default') {
    return resolvedDefault;
  }
  const requestedRank = effortRankOf(normalizedRequested);
  if (requestedRank === undefined) {
    return resolvedDefault;
  }
  if (policy === 'clamp_down') {
    let bestBelow: string | undefined;
    let bestBelowRank = -1;
    let lowest: string | undefined;
    let lowestRank = Number.POSITIVE_INFINITY;
    for (const candidate of supported) {
      const rank = effortRankOf(candidate);
      if (rank === undefined) continue;
      if (rank < lowestRank) {
        lowestRank = rank;
        lowest = candidate;
      }
      if (rank <= requestedRank && rank > bestBelowRank) {
        bestBelowRank = rank;
        bestBelow = candidate;
      }
    }
    return bestBelow ?? lowest ?? resolvedDefault;
  }
  let bestCandidate: string | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  let bestRank = -1;
  for (const candidate of supported) {
    const rank = effortRankOf(candidate);
    if (rank === undefined) continue;
    const distance = Math.abs(rank - requestedRank);
    if (distance < bestDistance) {
      bestDistance = distance;
      bestCandidate = candidate;
      bestRank = rank;
    } else if (distance === bestDistance) {
      const candidateIsDefault = normalizedFallback !== undefined && candidate.toLowerCase() === normalizedFallback;
      const bestIsDefault = normalizedFallback !== undefined && bestCandidate?.toLowerCase() === normalizedFallback;
      if (candidateIsDefault && !bestIsDefault) {
        bestCandidate = candidate;
        bestRank = rank;
      } else if (!bestIsDefault && rank > bestRank) {
        bestCandidate = candidate;
        bestRank = rank;
      }
    }
  }
  return bestCandidate ?? resolvedDefault;
}
