import {
  matchesModelSwitchPattern,
  modelSwitchConfigSchema,
  resolveModelSwitchPolicy,
  type EffortMismatchPolicy,
  type ModelSwitchConfig,
  type ModelSwitchMode,
  type ModelSwitchOverflowMode,
} from '@kiki/protocol';

export { matchesModelSwitchPattern };
export type { EffortMismatchPolicy, ModelSwitchMode, ModelSwitchOverflowMode } from '@kiki/protocol';

export interface ModelSwitchPreferenceRule {
  readonly id: string;
  readonly enabled: boolean;
  readonly fromModels?: readonly string[];
  readonly toModels?: readonly string[];
  readonly mode: ModelSwitchMode;
  readonly confirm?: boolean;
}

export interface ModelSwitchPreferences {
  readonly defaultMode: ModelSwitchMode;
  readonly confirm: boolean;
  readonly overflowMode?: ModelSwitchOverflowMode;
  readonly effortMismatch?: EffortMismatchPolicy;
  readonly aliasSwitchMode?: ModelSwitchMode;
  readonly aliasConfirm?: boolean;
  readonly rules: readonly ModelSwitchPreferenceRule[];
}

export interface ResolvedModelSwitchPreferences {
  readonly mode: ModelSwitchMode;
  readonly confirm: boolean;
  readonly overflowMode: ModelSwitchOverflowMode;
  readonly effortMismatch: EffortMismatchPolicy;
  readonly matchedRuleId?: string;
  readonly matchedRuleIndex?: number;
}

export function readModelSwitchPreferences(wire?: Partial<ModelSwitchConfig>): ModelSwitchPreferences {
  const config = modelSwitchConfigSchema.parse(wire ?? {});
  return {
    defaultMode: config.default_mode,
    confirm: config.confirm,
    overflowMode: config.overflow_mode,
    effortMismatch: config.effort_mismatch,
    aliasSwitchMode: config.alias_switch_mode,
    aliasConfirm: config.alias_confirm,
    rules: config.rules.map((rule) => ({
      id: rule.id,
      enabled: rule.enabled,
      fromModels: rule.from_models,
      toModels: rule.to_models,
      mode: rule.mode,
      confirm: rule.confirm,
    })),
  };
}

export function modelSwitchPreferencesToWire(preferences: ModelSwitchPreferences): ModelSwitchConfig {
  return modelSwitchConfigSchema.parse({
    default_mode: preferences.defaultMode,
    confirm: preferences.confirm,
    overflow_mode: preferences.overflowMode ?? 'compact',
    effort_mismatch: preferences.effortMismatch ?? 'nearest',
    alias_switch_mode: preferences.aliasSwitchMode ?? 'direct',
    alias_confirm: preferences.aliasConfirm ?? false,
    rules: preferences.rules.map((rule) => ({
      id: rule.id,
      enabled: rule.enabled,
      from_models: rule.fromModels,
      to_models: rule.toModels,
      mode: rule.mode,
      confirm: rule.confirm,
    })),
  });
}

export function previewModelSwitchRule(
  rule: ModelSwitchPreferenceRule,
  fromCanonicalId: string,
  toCanonicalId: string,
): { fromMatches: boolean; toMatches: boolean; matches: boolean } {
  const fromMatches = rule.fromModels === undefined || rule.fromModels.some((pattern) => matchesModelSwitchPattern(pattern, fromCanonicalId));
  const toMatches = rule.toModels === undefined || rule.toModels.some((pattern) => matchesModelSwitchPattern(pattern, toCanonicalId));
  return { fromMatches, toMatches, matches: rule.enabled && fromMatches && toMatches };
}

export interface ResolveModelSwitchOptions {
  readonly sourceModelSwitchMode?: ModelSwitchMode;
  readonly aliasSwitchMode?: ModelSwitchMode;
  readonly aliasOverflowMode?: ModelSwitchOverflowMode;
  readonly aliasEffortMismatch?: EffortMismatchPolicy;
  readonly isAliasRepoint?: boolean;
}

/** Returns a value snapshot; use its mode in the accepted operation instead of resolving again after settings change. */
export function resolveModelSwitchPreferences(
  preferences: ModelSwitchPreferences,
  fromCanonicalId: string,
  toCanonicalId: string,
  explicitMode?: ModelSwitchMode,
  options?: ResolveModelSwitchOptions,
): ResolvedModelSwitchPreferences {
  return resolveModelSwitchPolicy(preferences, fromCanonicalId, toCanonicalId, explicitMode, options);
}

export function rememberModelSwitchChoice(
  preferences: ModelSwitchPreferences,
  fromCanonicalId: string,
  toCanonicalId: string,
  mode: ModelSwitchMode,
): ModelSwitchPreferences {
  const resolved = resolveModelSwitchPreferences(preferences, fromCanonicalId, toCanonicalId);
  if (resolved.matchedRuleIndex === undefined) {
    return { ...preferences, defaultMode: mode, confirm: false };
  }
  return {
    ...preferences,
    rules: preferences.rules.map((rule, index) => index === resolved.matchedRuleIndex ? { ...rule, mode, confirm: false } : rule),
  };
}
