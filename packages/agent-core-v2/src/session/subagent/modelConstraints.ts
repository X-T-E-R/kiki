import type { AgentModelConstraints, ProfileModelMenuConstraint } from '@kiki/agent-profiles/agentProfile';
import {
  BINDING_ADVISORY_VERSION,
  type BindingAdvisory,
  type BindingAdvisoryDimension,
  type BindingValueSource,
} from '@kiki/agent-profiles/bindingAdvisory';

import type { AgentModelProfile } from '#/app/agentProfileCatalog/agentProfileCatalog';
import { resolveModelProfileEntry } from '#/app/agentProfileCatalog/modelProfileOverlay';
import { Error2, ErrorCodes } from '#/errors';
import { normalizeRequestedThinkingEffort } from '#/kosong/model/thinking';
import type { IModelService } from '#/kosong/model/model';

export interface SubagentRoleModelConstraints extends AgentModelConstraints {
  readonly modelProfiles?: readonly AgentModelProfile[];
  readonly modelConstraintProfiles?: readonly AgentModelProfile[];
  readonly restrictModelsToMenu?: boolean;
  readonly modelMenuConstraint?: ProfileModelMenuConstraint;
  readonly origin?: string;
}

export interface SubagentBindingConstraintLayer {
  readonly constraints: SubagentRoleModelConstraints;
  readonly ruleSource: string;
}

export function buildSubagentBindingConstraintLayers(input: {
  readonly baseProfile: SubagentRoleModelConstraints & {
    readonly name: string;
    readonly fileDefinition?: unknown;
    readonly sourcePath?: string;
  };
  readonly lease?: SubagentRoleModelConstraints;
  readonly spawnPolicy?: SubagentRoleModelConstraints;
  readonly profileName?: string;
}): readonly SubagentBindingConstraintLayer[] {
  const profileName = input.profileName ?? input.baseProfile.name;
  const layers: SubagentBindingConstraintLayer[] = [
    {
      constraints: roleConstraintsFromProfile({
        ...input.baseProfile,
        modelConstraintProfiles: input.lease?.modelProfiles === undefined
          ? input.baseProfile.modelConstraintProfiles
          : [...(input.baseProfile.modelConstraintProfiles ?? []), ...(input.baseProfile.modelProfiles ?? [])],
        modelProfiles: input.lease?.modelProfiles === undefined ? input.baseProfile.modelProfiles : undefined,
      }),
      ruleSource: input.baseProfile.fileDefinition === undefined
        ? `profile:${profileName}`
        : `profile-file:${input.baseProfile.sourcePath ?? profileName}`,
    },
  ];
  if (input.lease !== undefined) {
    layers.push({
      constraints: roleConstraintsFromProfile(input.lease),
      ruleSource: `caller-lease:${profileName}`,
    });
  }
  if (input.spawnPolicy !== undefined) {
    layers.push({
      constraints: roleConstraintsFromProfile(input.spawnPolicy),
      ruleSource: 'caller-spawn-constraints',
    });
  }
  return layers;
}

export function roleConstraintsFromProfile(
  profile: SubagentRoleModelConstraints,
  origin?: string,
): SubagentRoleModelConstraints {
  return {
    allowedModels: profile.allowedModels,
    denyModels: profile.denyModels,
    allowedEfforts: profile.allowedEfforts,
    preferredModels: profile.preferredModels,
    discouragedModels: profile.discouragedModels,
    preferredEfforts: profile.preferredEfforts,
    modelProfiles: profile.modelProfiles,
    modelConstraintProfiles: profile.modelConstraintProfiles,
    restrictModelsToMenu: profile.restrictModelsToMenu,
    modelMenuConstraint: profile.modelMenuConstraint,
    origin,
  };
}

export function resolveRoleThinkingDefault(
  constraints: SubagentRoleModelConstraints | undefined,
  model: string,
  models?: IModelService,
): string | undefined {
  return resolveModelProfileEntry(constraints?.modelProfiles, model, resolveId(models))?.thinkingEffort;
}

interface BindingConstraintCheck {
  readonly model: string;
  readonly aliasRef?: string;
  readonly requestedModel?: string;
  readonly thinking?: string;
  readonly requestedThinking?: string;
  readonly constraints?: SubagentRoleModelConstraints;
  readonly models?: IModelService;
  readonly ruleSource: string;
  readonly modelValueSource: BindingValueSource;
  readonly thinkingValueSource?: BindingValueSource;
  readonly checkModel?: boolean;
  readonly checkThinking?: boolean;
  readonly position?: 'main' | 'sub';
}

export function assertRoleBindingConstraints(input: BindingConstraintCheck): void {
  const violation = hardBindingViolations(input)[0];
  if (violation === undefined) return;
  throw new Error2(ErrorCodes.PROFILE_CONSTRAINT_VIOLATION, violation.message,
    { details: { strength: 'hard', ruleSource: violation.ruleSource, ruleValues: violation.ruleValues,
      effectiveValue: violation.effectiveValue, requestedValue: violation.requestedValue,
      valueSource: violation.valueSource, dimension: violation.dimension, model: violation.model } });
}

function hardBindingViolations(input: BindingConstraintCheck): BindingAdvisory[] {
  const canonical = resolveModelIdentity(input.model, input.models);
  const identities = modelIdentities(input.model, input.aliasRef, input.models);
  const violations: BindingAdvisory[] = [];
  const add = (code: BindingAdvisory['code'], ruleSource: string, values: readonly string[], value: string,
    dimension: BindingAdvisoryDimension, message: string) => {
    violations.push({ version: BINDING_ADVISORY_VERSION, code, ruleSource, ruleValues: [...values],
      effectiveValue: value, requestedValue: dimension === 'model' ? input.requestedModel : input.requestedThinking,
      valueSource: dimension === 'model' ? input.modelValueSource : input.thinkingValueSource ?? input.modelValueSource,
      dimension, model: canonical, message });
  };
  const menu = input.constraints?.modelMenuConstraint;
  if (input.checkModel !== false && !menuModelAllowed(identities, input.constraints, input.models)) {
    const ruleSource = menu?.source ?? `${input.ruleSource}.restrict_models_to_menu`;
    add('model_not_allowed', ruleSource, menu?.identities ?? [], canonical, 'model',
      `Hard constraint ${ruleSource} rejects model "${canonical}". Select an effective menu item or edit the profile declaration.`);
  }
  for (const layer of constraintLayers(input.constraints, input.model, input.aliasRef, input.models, input.ruleSource)) {
    const reject = (field: string, values: readonly string[], value: string, dimension: BindingAdvisoryDimension) => {
      const ruleSource = `${layer.source}.${field}`;
      add(dimension === 'thinking_effort' ? 'effort_not_allowed' : field === 'deny_models' ? 'model_denied' : 'model_not_allowed',
        ruleSource, values, value, dimension,
        `Hard constraint ${ruleSource} rejects ${dimension} "${value}". Select a permitted value or edit the constraint; pins and advisories cannot override it.`);
    };
    if (input.checkModel !== false) {
      if (canonical.trim() === '' && (layer.constraints.allowedModels !== undefined || (layer.constraints.denyModels?.length ?? 0) > 0)) {
        reject('model_binding', [...(layer.constraints.allowedModels ?? []), ...(layer.constraints.denyModels ?? [])], 'unbound', 'model');
      }
      if (layer.constraints.denyModels !== undefined) {
        const denied = identitySet(layer.constraints.denyModels, input.models);
        const deniedMatch = identities.find((id) => denied.has(id));
        if (deniedMatch !== undefined) {
          reject('deny_models', layer.constraints.denyModels, deniedMatch, 'model');
        }
      }
      if (layer.constraints.allowedModels !== undefined) {
        const allowed = identitySet(layer.constraints.allowedModels, input.models);
        if (!identities.some((id) => allowed.has(id))) {
          reject('allowed_models', layer.constraints.allowedModels, canonical, 'model');
        }
      }
    }
    if (input.checkThinking !== false && input.thinking !== undefined && layer.constraints.allowedEfforts !== undefined
      && !effortAllowed(input.thinking, layer.constraints.allowedEfforts)) {
      reject('allowed_efforts', layer.constraints.allowedEfforts, input.thinking, 'thinking_effort');
    }
  }
  return violations;
}

export function roleBindingAdvisories(input: BindingConstraintCheck): readonly BindingAdvisory[] {
  if (input.position === 'main') {
    return hardBindingViolations(input).map((violation) => ({ ...violation,
      message: `Selected ${violation.dimension} "${violation.effectiveValue}" is outside ${violation.ruleSource}; continuing with the user's main-agent selection.` }));
  }
  assertRoleBindingConstraints(input);
  const constraints = input.constraints;
  if (constraints === undefined) return [];
  const advisories: BindingAdvisory[] = [];
  const canonicalModel = resolveModelIdentity(input.model, input.models);
  const identities = modelIdentities(input.model, input.aliasRef, input.models);
  const layers = [{ constraints, source: input.ruleSource }, ...matchingEntries(constraints.modelProfiles, input.model, input.aliasRef, input.models)
    .map((entry) => ({ constraints: entry, source: `${input.ruleSource}.model_profiles:${entry.alias}` }))];
  for (const layer of layers) {
    const add = (code: BindingAdvisory['code'], field: string, values: readonly string[], dimension: BindingAdvisoryDimension, value: string) => {
      const source = dimension === 'model' ? input.modelValueSource : input.thinkingValueSource ?? input.modelValueSource;
      advisories.push({ version: BINDING_ADVISORY_VERSION, code, dimension,
        ruleSource: `${layer.source}.${field}`, ruleValues: [...values],
        requestedValue: dimension === 'model' ? input.requestedModel : input.requestedThinking,
        effectiveValue: value, valueSource: source, model: canonicalModel,
        message: `Soft recommendation ${layer.source}.${field} ${code === 'model_discouraged' ? 'advises avoiding' : 'prefers'} [${values.join(', ')}]; continuing with "${value}" from ${bindingSelectionDescription(source)}.` });
    };
    if (input.checkModel !== false) {
      const discouraged = layer.constraints.discouragedModels;
      const discouragedSet = discouraged === undefined ? undefined : identitySet(discouraged, input.models);
      const discouragedMatch = discouragedSet === undefined ? undefined : identities.find((id) => discouragedSet.has(id));
      if (discouraged !== undefined && discouragedMatch !== undefined) {
        add('model_discouraged', 'discouraged_models', discouraged, 'model', discouragedMatch);
      } else if (layer.constraints.preferredModels !== undefined) {
        const preferred = identitySet(layer.constraints.preferredModels, input.models);
        if (!identities.some((id) => preferred.has(id))) {
          add('model_not_preferred', 'preferred_models', layer.constraints.preferredModels, 'model', canonicalModel);
        }
      }
    }
    if (input.checkThinking !== false && input.thinking !== undefined && layer.constraints.preferredEfforts !== undefined
      && !effortAllowed(input.thinking, layer.constraints.preferredEfforts)) {
      add('effort_not_preferred', 'preferred_efforts', layer.constraints.preferredEfforts, 'thinking_effort', input.thinking);
    }
  }
  return advisories;
}

export function pinBindingAdvisory(input: {
  readonly dimension: BindingAdvisoryDimension;
  readonly ruleSource: string;
  readonly pinnedValue: string;
  readonly requestedValue?: string;
  readonly effectiveValue: string;
  readonly valueSource: BindingValueSource;
  readonly model?: string;
  readonly models?: IModelService;
}): BindingAdvisory | undefined {
  const same = input.dimension === 'model'
    ? resolveModelIdentity(input.pinnedValue, input.models) === resolveModelIdentity(input.effectiveValue, input.models)
    : effortKey(input.pinnedValue) === effortKey(input.effectiveValue);
  if (same) return undefined;
  const field = input.dimension === 'model' ? 'model_alias' : 'thinking_effort';
  return {
    version: BINDING_ADVISORY_VERSION,
    code: input.dimension === 'model' ? 'model_pin_overridden' : 'effort_pin_overridden',
    dimension: input.dimension,
    ruleSource: `${input.ruleSource}.${field}`,
    ruleValue: input.pinnedValue,
    requestedValue: input.requestedValue,
    effectiveValue: input.effectiveValue,
    valueSource: input.valueSource,
    model: input.model,
    message: `${input.ruleSource} recommends ${field} "${input.pinnedValue}"; continuing with "${input.effectiveValue}" from ${bindingSelectionDescription(input.valueSource)}.`,
  };
}

export function roleHasModelConstraints(constraints: SubagentRoleModelConstraints): boolean {
  return constraints.restrictModelsToMenu === true
    || [constraints, ...(constraints.modelProfiles ?? []), ...(constraints.modelConstraintProfiles ?? [])]
      .some((layer) => layer.allowedModels !== undefined || (layer.denyModels?.length ?? 0) > 0);
}

export function roleModelAllowed(model: string, constraints: SubagentRoleModelConstraints | undefined, models?: IModelService): boolean {
  const canonical = resolveModelIdentity(model, models);
  if (!menuModelAllowed([canonical], constraints, models)) return false;
  return constraintLayers(constraints, model, undefined, models, 'profile').every((layer) =>
    !identitySet(layer.constraints.denyModels, models).has(canonical)
    && (layer.constraints.allowedModels === undefined || identitySet(layer.constraints.allowedModels, models).has(canonical)));
}

export function roleModelRecommended(model: string, constraints: SubagentRoleModelConstraints | undefined, models?: IModelService): boolean {
  if (!roleModelAllowed(model, constraints, models)) return false;
  const canonical = resolveModelIdentity(model, models);
  return constraints === undefined || (!identitySet(constraints.discouragedModels, models).has(canonical)
    && (constraints.preferredModels === undefined || identitySet(constraints.preferredModels, models).has(canonical)));
}

export function roleEffortRecommended(model: string, thinking: string | undefined, constraints: SubagentRoleModelConstraints | undefined, models?: IModelService): boolean {
  if (thinking === undefined) return true;
  return constraintLayers(constraints, model, undefined, models, 'profile').every((layer) =>
    (layer.constraints.allowedEfforts === undefined || effortAllowed(thinking, layer.constraints.allowedEfforts)))
    && (constraints?.preferredEfforts === undefined || effortAllowed(thinking, constraints.preferredEfforts));
}

function constraintLayers(
  constraints: SubagentRoleModelConstraints | undefined,
  model: string,
  aliasRef: string | undefined,
  models: IModelService | undefined,
  source: string,
) {
  if (constraints === undefined) return [];
  return [{ constraints, source }, ...matchingEntries([...(constraints.modelProfiles ?? []), ...(constraints.modelConstraintProfiles ?? [])], model, aliasRef, models)
    .map((entry) => ({ constraints: entry, source: `${source}.model_profiles:${entry.alias}` }))];
}

function matchingEntries(
  entries: readonly AgentModelProfile[] | undefined,
  model: string,
  aliasRef: string | undefined,
  models: IModelService | undefined,
): readonly AgentModelProfile[] {
  const resolver = resolveId(models);
  return (entries ?? []).filter((entry) =>
    resolveModelProfileEntry([entry], model, resolver) === entry ||
    (aliasRef !== undefined && aliasRef.length > 0 && resolveModelProfileEntry([entry], aliasRef, resolver) === entry),
  );
}

function modelIdentities(model: string, aliasRef: string | undefined, models?: IModelService): readonly string[] {
  const canonical = resolveModelIdentity(model, models);
  const trimmedAlias = aliasRef?.trim();
  if (trimmedAlias === undefined || trimmedAlias.length === 0 || trimmedAlias === canonical) {
    return [canonical];
  }
  return [canonical, trimmedAlias];
}

function bindingSelectionDescription(source: BindingValueSource): string {
  if (source === 'dispatch-explicit' || source === 'runtime-explicit') return 'explicit selection';
  if (source === 'resume-existing') return 'saved binding';
  if (source === 'environment-forced') return 'environment-forced value';
  return source.replaceAll('-', ' ');
}

function effortAllowed(thinking: string, permitted: readonly string[]): boolean {
  return permitted.some((effort) => effortKey(effort) === effortKey(thinking));
}

function effortKey(value: string): string {
  return normalizeRequestedThinkingEffort(value) ?? value.trim().toLowerCase();
}

function resolveModelIdentity(model: string, models?: IModelService): string {
  return models?.resolveId(model) ?? model;
}

function identitySet(entries: readonly string[] | undefined, models?: IModelService): Set<string> {
  return new Set((entries ?? []).map((model) => resolveModelIdentity(model, models)));
}

function menuModelAllowed(identities: readonly string[], constraints: SubagentRoleModelConstraints | undefined, models: IModelService | undefined): boolean {
  if (constraints?.restrictModelsToMenu !== true) return true;
  const menu = identitySet(constraints.modelMenuConstraint?.identities ?? [], models);
  return identities.some((id) => menu.has(id));
}

function resolveId(models: IModelService | undefined): (id: string) => string | undefined {
  return (id) => models === undefined ? id : models.resolveId(id);
}
