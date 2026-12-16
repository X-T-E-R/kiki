import type { EffortMismatchPolicy } from '@kiki/protocol';
import { Error2 } from '#/_base/errors/errors';
import { CONFIG_INVALID_ERROR_CODE } from '#/kosong/contract/errors';
import type { ThinkingEffort } from '#/kosong/contract/provider';
import type { IProtocolAdapterRegistry, Protocol } from '#/kosong/protocol/protocol';

import { getProviderDefinitions } from '../provider/providerDefinition';

import type { ModelThinkingMetadata, ThinkingDefaults } from './model.types';

export interface ThinkingConfig {
  enabled?: boolean;
  effort?: string;
  forcedEffort?: string;
  keep?: string;
}

export function drivesThinkingThroughTraits(providerType: string | undefined): boolean {
  if (providerType === undefined) return false;
  return getProviderDefinitions(providerType).some((definition) =>
    definition.traits.some((trait) => trait.withThinking !== undefined),
  );
}

export function usesTraitDrivenThinking(
  registry: IProtocolAdapterRegistry,
  protocol: Protocol,
  providerType?: string,
): boolean {
  return registry
    .resolveAdapterIdentity(protocol, providerType)
    .traits.some(({ trait }) => trait.withThinking !== undefined);
}

export function requiresStrictThinkingValidation(
  registry: IProtocolAdapterRegistry,
  protocol: Protocol,
  providerType?: string,
): boolean {
  if (providerType === undefined) return false;
  const traits = registry.resolveAdapterIdentity(protocol, providerType).traits;
  let strict = false;
  for (const { trait } of traits) {
    if (trait.withThinking !== undefined) {
      strict = trait.strictThinkingValidation === true;
    }
  }
  return strict;
}

export function wireHasProtocolThinkingDisable(protocol: string | undefined): boolean {
  return protocol === 'anthropic' || protocol === 'kimi';
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}

export function normalizeRequestedThinkingEffort(
  requested: string | undefined,
): ThinkingEffort | undefined {
  return nonEmpty(requested)?.toLowerCase() as ThinkingEffort | undefined;
}

export function resolveForcedThinkingEffort(
  forced: string | undefined,
  effective: ThinkingEffort,
  traitDriven: boolean,
): ThinkingEffort | undefined {
  if (!traitDriven || effective === 'off') return undefined;
  return nonEmpty(forced)?.toLowerCase() as ThinkingEffort | undefined;
}

function hasCapability(
  capabilities: ModelThinkingMetadata['capabilities'],
  capability: string,
): boolean {
  if (capabilities === undefined) return false;
  if (isCapabilityList(capabilities)) {
    return capabilities.some((candidate) => candidate.trim().toLowerCase() === capability);
  }
  switch (capability) {
    case 'thinking':
      return capabilities.thinking;
    case 'always_thinking':
      return false;
    default:
      return false;
  }
}

function isCapabilityList(
  capabilities: ModelThinkingMetadata['capabilities'],
): capabilities is readonly string[] {
  return Array.isArray(capabilities);
}

function middleOf(values: readonly string[]): string {
  return values[Math.floor(values.length / 2)]!;
}

function effortsFor(model: ModelThinkingMetadata | undefined): readonly string[] {
  return model?.supportEfforts?.map(nonEmpty).filter((v): v is string => v !== undefined) ?? [];
}

export function modelSupportsThinking(model: ModelThinkingMetadata | undefined): boolean {
  if (model === undefined) return false;
  return (
    model.alwaysThinking === true ||
    model.adaptiveThinking === true ||
    hasCapability(model.capabilities, 'thinking') ||
    hasCapability(model.capabilities, 'always_thinking')
  );
}

/** Derives an effort for a new binding only when the model declares no default. */
export function derivedBindingThinkingEffort(
  model: ModelThinkingMetadata | undefined,
  defaults: ThinkingDefaults | undefined,
): string | undefined {
  if (model === undefined || (
    normalizeRequestedThinkingEffort(model.preferredThinkingEffort)
    ?? normalizeRequestedThinkingEffort(model.overrides?.defaultEffort)
    ?? normalizeRequestedThinkingEffort(model.defaultEffort)
  ) !== undefined) return undefined;
  const efforts = effortsFor(model);
  if (efforts.length === 0) return modelSupportsThinking(model) ? 'on' : undefined;
  const globalEffort = normalizeRequestedThinkingEffort(defaults?.effort);
  return globalEffort !== undefined && efforts.includes(globalEffort) ? globalEffort : middleOf(efforts);
}

export function defaultThinkingEffortForModel(
  model: ModelThinkingMetadata | undefined,
): ThinkingEffort {
  if (model === undefined || !modelSupportsThinking(model)) return 'off';
  const efforts = effortsFor(model);
  if (efforts.length > 0) {
    const declaredDefault = nonEmpty(model.defaultEffort);
    return (declaredDefault !== undefined && efforts.includes(declaredDefault)
      ? declaredDefault
      : middleOf(efforts)) as ThinkingEffort;
  }
  return 'on';
}

export function modelSupportsThinkingEffort(
  effort: ThinkingEffort,
  model: ModelThinkingMetadata | undefined,
  strictValidation: boolean,
): boolean {
  if (!strictValidation || effort === 'off') return true;
  if (!modelSupportsThinking(model)) return false;
  const efforts = effortsFor(model);
  return efforts.length === 0 || effort === 'on' || efforts.includes(effort);
}

function normalizeThinkingEffortForModel(
  effort: ThinkingEffort,
  model: ModelThinkingMetadata | undefined,
  strictValidation: boolean,
): ThinkingEffort {
  if (effort === 'off' && model?.alwaysThinking !== true) return 'off';
  const efforts = effortsFor(model);
  if (!strictValidation) {
    return effort === 'on' && efforts.length > 0
      ? defaultThinkingEffortForModel(model)
      : effort;
  }
  if (!modelSupportsThinking(model)) return 'off';
  if (efforts.length === 0) return 'on';
  if (effort === 'on' || !efforts.includes(effort)) {
    return defaultThinkingEffortForModel(model);
  }
  return effort;
}

export function resolveThinkingEffortForModel(
  requested: string | undefined,
  defaults: ThinkingDefaults | undefined,
  model: ModelThinkingMetadata | undefined,
  strictValidation = false,
  requireModelDefault = false,
  modelLabel?: string,
): ThinkingEffort {
  if (requireModelDefault) {
    const effort = normalizeRequestedThinkingEffort(requested)
      ?? normalizeRequestedThinkingEffort(model?.preferredThinkingEffort)
      ?? normalizeRequestedThinkingEffort(model?.overrides?.defaultEffort)
      ?? normalizeRequestedThinkingEffort(model?.defaultEffort)
      ?? (model?.capabilities !== undefined && !modelSupportsThinking(model) ? 'off' : undefined);
    if (effort === undefined) {
      throw new Error2(CONFIG_INVALID_ERROR_CODE,
        `The selected model${modelLabel === undefined ? '' : ` "${modelLabel}"`} has no resolvable default thinking effort. Provide effort explicitly or configure a model default.`,
        { details: { requiredParameter: 'effort' } });
    }
    const efforts = effortsFor(model);
    if (model === undefined || effort === 'off' && model.alwaysThinking === true
      || effort !== 'off' && (efforts.length > 0 ? !efforts.includes(effort) : !modelSupportsThinking(model))) {
      const supportedHint = efforts.length > 0 ? ` (supported: ${efforts.join(', ')})` : '';
      throw new Error2(CONFIG_INVALID_ERROR_CODE,
        `Thinking effort "${effort}" is not supported by the selected model${supportedHint}. Provide a supported effort or correct its default.`,
        { details: { thinkingEffort: effort, supportedEfforts: [...efforts] } });
    }
    return effort;
  }
  const modelDefault = normalizeRequestedThinkingEffort(model?.preferredThinkingEffort)
    ?? normalizeRequestedThinkingEffort(model?.overrides?.defaultEffort);
  const configured = modelDefault
    ?? normalizeRequestedThinkingEffort(model?.defaultEffort)
    ?? normalizeRequestedThinkingEffort(defaults?.effort);
  const normalized = normalizeRequestedThinkingEffort(requested);
  let effort: ThinkingEffort;
  if (normalized !== undefined) {
    effort = normalized;
  } else if (modelDefault !== undefined) {
    effort = modelDefault;
  } else if (defaults?.enabled === false) {
    effort = 'off';
  } else {
    effort = configured ?? defaultThinkingEffortForModel(model);
  }

  if (effort === 'off' && model?.alwaysThinking === true) {
    effort =
      configured !== undefined && configured !== 'off'
        ? configured
        : defaultThinkingEffortForModel(model);
  }
  return normalizeThinkingEffortForModel(effort, model, strictValidation);
}

const KEEP_OFF_VALUES = new Set(['0', 'false', 'no', 'off', 'none', 'null']);

type KeepResolution =
  | { readonly specified: false }
  | { readonly specified: true; readonly value: string | undefined };

function parseKeepValue(raw: string | undefined): KeepResolution {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed.length === 0) return { specified: false };
  if (KEEP_OFF_VALUES.has(trimmed.toLowerCase())) return { specified: true, value: undefined };
  return { specified: true, value: trimmed };
}

export function resolveThinkingKeep(
  envKeep: string | undefined,
  configKeep: string | undefined,
  thinkingEffort: ThinkingEffort,
): string | undefined {
  if (thinkingEffort === 'off') return undefined;
  const fromEnv = parseKeepValue(envKeep);
  if (fromEnv.specified) return fromEnv.value;
  const fromConfig = parseKeepValue(configKeep);
  if (fromConfig.specified) return fromConfig.value;
  return 'all';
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
};

function effortRankOf(effort: string | undefined): number | undefined {
  const normalized = nonEmpty(effort)?.toLowerCase();
  if (normalized === undefined) return undefined;
  return EFFORT_RANK[normalized];
}

/** Returns true when the requested effort string is a recognized effort level eligible for mismatch mapping. */
export function isRecognizedThinkingEffort(effort: string | undefined): boolean {
  const normalized = nonEmpty(effort)?.toLowerCase();
  if (normalized === undefined) return false;
  return normalized === 'on' || effortRankOf(normalized) !== undefined;
}

/** Maps a requested effort to a supported level using the configured mismatch policy without blocking. */
export function resolveEffortWithMismatchPolicy(
  requested: string | undefined,
  supportedEfforts: readonly string[] | undefined,
  fallbackDefault?: string,
  policy: EffortMismatchPolicy = 'nearest',
): string | undefined {
  const supported = supportedEfforts?.map(nonEmpty).filter((value): value is string => value !== undefined) ?? [];
  const normalizedFallback = nonEmpty(fallbackDefault)?.toLowerCase();
  const normalizedRequested = nonEmpty(requested)?.toLowerCase();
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

/** Maps a requested effort to the nearest supported level on the ordered effort scale without blocking. */
export function nearestSupportedEffort(
  requested: string | undefined,
  supportedEfforts: readonly string[] | undefined,
  fallbackDefault?: string,
): string | undefined {
  return resolveEffortWithMismatchPolicy(requested, supportedEfforts, fallbackDefault, 'nearest');
}

/** Resolves thinking effort for a model using the configured mismatch policy so alias or target switches never block. */
export function resolveThinkingEffortNearestForModel(
  requested: string | undefined,
  model: ModelThinkingMetadata | undefined,
  fallbackDefault?: string,
  mismatchPolicy: EffortMismatchPolicy = 'nearest',
): ThinkingEffort {
  const normalizedRequested = normalizeRequestedThinkingEffort(requested);
  if (model === undefined) {
    return normalizedRequested ?? normalizeRequestedThinkingEffort(fallbackDefault) ?? 'off';
  }
  if (!modelSupportsThinking(model)) {
    return 'off';
  }
  if (normalizedRequested === 'off' && model.alwaysThinking !== true) {
    return 'off';
  }
  const efforts = effortsFor(model);
  const modelDefault =
    normalizeRequestedThinkingEffort(model.preferredThinkingEffort) ??
    normalizeRequestedThinkingEffort(model.overrides?.defaultEffort) ??
    normalizeRequestedThinkingEffort(model.defaultEffort) ??
    defaultThinkingEffortForModel(model);
  if (efforts.length === 0) {
    return normalizedRequested === 'off' && model.alwaysThinking !== true ? 'off' : 'on';
  }
  if (normalizedRequested === undefined || normalizedRequested === 'on') {
    const candidate = normalizeRequestedThinkingEffort(fallbackDefault) ?? modelDefault;
    if (candidate === 'off' && model.alwaysThinking !== true) return 'off';
    return (resolveEffortWithMismatchPolicy(candidate, efforts, modelDefault, mismatchPolicy) ?? modelDefault) as ThinkingEffort;
  }
  return (resolveEffortWithMismatchPolicy(normalizedRequested, efforts, modelDefault, mismatchPolicy) ?? modelDefault) as ThinkingEffort;
}
