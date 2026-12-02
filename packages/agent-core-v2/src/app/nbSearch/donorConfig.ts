import { homedir } from 'node:os';
import { resolve } from 'node:path';
import {
  builtInProviderRegistrations,
  defaultConfiguration,
  resolveCapturedConfiguration,
  stableFingerprint,
  type CanonicalConfig,
  type CanonicalConfigPatch,
  type ConfigCompatMode,
  type ConfigurationWarning,
  type ResolvedConfiguration,
} from '@nb-corp/nb-search';
import { findUnknownNbSearchProviderOptions } from '@kiki/protocol';

export { defaultConfiguration as defaultNbSearchConfiguration } from '@nb-corp/nb-search';

export type NbSearchCompatMode = ConfigCompatMode | 'auto';

const BUILTIN_QUERY_OPS = new Map(
  builtInProviderRegistrations().map((registration) => [
    registration.descriptor.provider_id,
    new Set(registration.descriptor.query_operations.map((op) => op.operation_id)),
  ]),
);

const BUILTIN_FETCH_OPS = new Map(
  builtInProviderRegistrations().map((registration) => [
    registration.descriptor.provider_id,
    new Set(registration.descriptor.fetch_operations.map((op) => op.operation_id)),
  ]),
);

function hasUnregisteredProviderOrOperation(config: CanonicalConfig): boolean {
  for (const instance of Object.values(config.provider_instances)) {
    if (!BUILTIN_QUERY_OPS.has(instance.provider_id)) return true;
  }
  for (const lane of Object.values(config.lanes)) {
    const providerId = config.provider_instances[lane.provider_instance_id]?.provider_id;
    if (providerId === undefined) return true;
    const isQuery = BUILTIN_QUERY_OPS.get(providerId)?.has(lane.operation_id) === true;
    const isFetch = BUILTIN_FETCH_OPS.get(providerId)?.has(lane.operation_id) === true;
    if (!isQuery && !isFetch) return true;
  }
  return false;
}

function isKnownQueryLane(config: CanonicalConfig, laneId: string): boolean {
  const lane = config.lanes[laneId];
  if (lane === undefined) return false;
  const providerId = config.provider_instances[lane.provider_instance_id]?.provider_id;
  return providerId !== undefined && BUILTIN_QUERY_OPS.get(providerId)?.has(lane.operation_id) === true;
}

function isKnownFetchLane(config: CanonicalConfig, laneId: string): boolean {
  const lane = config.lanes[laneId];
  if (lane === undefined) return false;
  const providerId = config.provider_instances[lane.provider_instance_id]?.provider_id;
  return providerId !== undefined && BUILTIN_FETCH_OPS.get(providerId)?.has(lane.operation_id) === true;
}

function explicitDefaultSearchLane(
  canonical: CanonicalConfigPatch | undefined,
  kiki: CanonicalConfigPatch | undefined,
): string | undefined {
  const kikiDefaults = kiki?.defaults;
  if (kikiDefaults !== undefined && kikiDefaults !== null && Object.hasOwn(kikiDefaults, 'search_lane')) {
    return typeof kikiDefaults.search_lane === 'string' ? kikiDefaults.search_lane : undefined;
  }
  const canonicalDefaults = canonical?.defaults;
  if (canonicalDefaults !== undefined && canonicalDefaults !== null && Object.hasOwn(canonicalDefaults, 'search_lane')) {
    return typeof canonicalDefaults.search_lane === 'string' ? canonicalDefaults.search_lane : undefined;
  }
  return undefined;
}

function pruneUnregisteredEntries(resolved: ResolvedConfiguration): ResolvedConfiguration {
  const warnings: ConfigurationWarning[] = [...resolved.warnings];
  const next = structuredClone(resolved.config);
  const nextInstances: Record<string, CanonicalConfig['provider_instances'][string]> = { ...next.provider_instances };
  const removedInstances = new Set<string>();
  for (const [instanceId, instance] of Object.entries(nextInstances)) {
    if (!BUILTIN_QUERY_OPS.has(instance.provider_id)) {
      removedInstances.add(instanceId);
      delete nextInstances[instanceId];
      warnings.push({
        code: 'UNKNOWN_PROVIDER',
        path: `provider_instances.${instanceId}`,
        target: instance.provider_id,
        message: `Provider "${instance.provider_id}" on instance "${instanceId}" is not registered.`,
      });
    }
  }
  const nextLanes: Record<string, CanonicalConfig['lanes'][string]> = { ...next.lanes };
  const removedLanes = new Set<string>();
  for (const [laneId, lane] of Object.entries(nextLanes)) {
    const providerId = nextInstances[lane.provider_instance_id]?.provider_id;
    const known = providerId !== undefined
      && (BUILTIN_QUERY_OPS.get(providerId)?.has(lane.operation_id) === true
        || BUILTIN_FETCH_OPS.get(providerId)?.has(lane.operation_id) === true);
    if (!known || removedInstances.has(lane.provider_instance_id)) {
      removedLanes.add(laneId);
      delete nextLanes[laneId];
      warnings.push({
        code: 'UNKNOWN_LANE',
        path: `lanes.${laneId}`,
        target: laneId,
        message: `Lane "${laneId}" does not reference a registered operation.`,
      });
    }
  }
  const workingConfig: CanonicalConfig = {
    ...next,
    provider_instances: nextInstances,
    lanes: nextLanes,
  };
  const nextPresets: Record<string, CanonicalConfig['presets'][string]> = { ...workingConfig.presets };
  for (const [presetName, preset] of Object.entries(nextPresets)) {
    const kept = preset.lanes.filter((laneId) => !removedLanes.has(laneId) && Object.hasOwn(workingConfig.lanes, laneId));
    if (kept.length !== preset.lanes.length) {
      for (const laneId of preset.lanes) {
        if (!kept.includes(laneId)) {
          warnings.push({
            code: 'UNKNOWN_LANE',
            path: `presets.${presetName}.lanes`,
            target: laneId,
            message: `Skipped unregistered lane "${laneId}" in preset "${presetName}".`,
          });
        }
      }
      if (kept.length > 0) nextPresets[presetName] = { lanes: kept };
      else delete nextPresets[presetName];
    }
  }
  const nextDefaults: CanonicalConfig['defaults'] = workingConfig.defaults.fetch_chain === undefined
    ? workingConfig.defaults
    : {
        ...workingConfig.defaults,
        fetch_chain: workingConfig.defaults.fetch_chain.flatMap((chain, index) => {
          const kept = chain.pipelines.filter((pipelineId) => !removedLanes.has(pipelineId) && Object.hasOwn(workingConfig.lanes, pipelineId));
          for (const pipelineId of chain.pipelines) {
            if (!kept.includes(pipelineId)) {
              warnings.push({
                code: 'UNKNOWN_PIPELINE',
                path: `defaults.fetch_chain[${String(index)}].pipelines`,
                target: pipelineId,
                message: `Skipped unregistered fetch pipeline "${pipelineId}".`,
              });
            }
          }
          return kept.length > 0 ? [{ ...chain, pipelines: kept }] : [];
        }),
      };
  const finalConfig: CanonicalConfig = {
    ...workingConfig,
    presets: nextPresets,
    defaults: nextDefaults,
  };
  return {
    ...resolved,
    config: finalConfig,
    warnings,
    compat: 'strict',
    config_revision: `config-4-${stableFingerprint(finalConfig).slice(0, 16)}`,
  };
}

export function nbSearchPaths(env: NodeJS.ProcessEnv) {
  const home = resolve(nonempty(env['NB_SEARCH_HOME']) ?? resolve(homedir(), '.nb-search'));
  return { home, canonical: resolve(nonempty(env['NB_SEARCH_CONFIG']) ?? resolve(home, 'config.json')), secrets: resolve(home, 'secrets.json'), lock: resolve(home, '.config-access.lock') };
}
export function resolveNbSearchCapturedConfig(env: NodeJS.ProcessEnv, canonical: CanonicalConfigPatch | undefined, kiki: CanonicalConfigPatch | undefined, compat: NbSearchCompatMode = 'auto'): ResolvedConfiguration {
  const paths = nbSearchPaths(env);
  const captured = { home: paths.home, canonicalPath: paths.canonical, canonical: canonical ?? {} };
  if (compat === 'strict' || compat === 'tolerant') {
    return resolveCapturedConfiguration(captured, { env, config: kiki, compat });
  }
  const explicitLane = explicitDefaultSearchLane(canonical, kiki);
  try {
    const strict = resolveCapturedConfiguration(captured, { env, config: kiki, compat: 'strict' });
    if (!hasUnregisteredProviderOrOperation(strict.config)) return strict;
    if (explicitLane !== undefined && (isKnownQueryLane(strict.config, explicitLane) || isKnownFetchLane(strict.config, explicitLane))) {
      return pruneUnregisteredEntries(strict);
    }
    return resolveCapturedConfiguration(captured, { env, config: kiki, compat: 'tolerant' });
  } catch (strictError) {
    const tolerant = resolveCapturedConfiguration(captured, { env, config: kiki, compat: 'tolerant' });
    if (tolerant.warnings.length === 0) throw strictError;
    if (explicitLane !== undefined && isKnownFetchLane(tolerant.config, explicitLane)) {
      throw strictError;
    }
    if (explicitLane !== undefined && isKnownQueryLane(tolerant.config, explicitLane)) {
      const pruned = pruneUnregisteredEntries({
        ...tolerant,
        config: {
          ...tolerant.config,
          defaults: {
            ...tolerant.config.defaults,
            search_lane: explicitLane,
          },
        },
        warnings: tolerant.warnings.filter(
          (warning) => !(warning.path === 'defaults.search_lane' && warning.code === 'FALLBACK_SELECTED'),
        ),
      });
      return pruned;
    }
    return tolerant;
  }
}
export function resolveNbSearchConfig(env: NodeJS.ProcessEnv, canonical: CanonicalConfigPatch | undefined, kiki: CanonicalConfigPatch | undefined, compat: NbSearchCompatMode = 'auto'): CanonicalConfig { return resolveNbSearchCapturedConfig(env, canonical, kiki, compat).config; }
export function nbSearchConfigIssues(error: unknown, config?: CanonicalConfigPatch, issue = 'EFFECTIVE_CONFIG_INVALID'): string[] {
  const unknownOption = config === undefined ? undefined : findUnknownNbSearchProviderOptions(config, builtInProviderRegistrations().map((registration) => registration.descriptor))[0];
  const diagnostic = unknownOption === undefined ? nbSearchConfigDiagnostic(error) : unknownOption.option_key === undefined ? `CONFIGURATION_ERROR:provider_instances.${unknownOption.provider_instance_id}.provider_id` : `CONFIGURATION_ERROR:provider_instances.${unknownOption.provider_instance_id}.options.${unknownOption.option_key}`;
  return diagnostic === undefined || diagnostic === issue ? [issue] : [issue, diagnostic];
}
function nbSearchConfigDiagnostic(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined;
  const code = 'code' in error && typeof error.code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(error.code) ? error.code : 'CONFIGURATION_ERROR';
  const message = 'message' in error && typeof error.message === 'string' ? error.message : undefined;
  const path = message?.match(/^(?:resolved configuration|local nb-search configuration|canonical configuration|host configuration) is invalid: (defaults\.(?:search_lane|fetch_chain)|fetch\.routing(?:\.[\w.]+)?):/)?.[1];
  return path === undefined ? code : `${code}:${path}`;
}
export function nbSearchConfigRevision(config: CanonicalConfig): string { return `config-4-${stableFingerprint(config).slice(0, 16)}`; }
export function pinnedNbSearchConfig(config: CanonicalConfig): CanonicalConfigPatch {
  const defaults = defaultConfiguration(config.home ?? ''); const result: Record<string, unknown> = { ...structuredClone(config) };
  for (const key of Object.keys(defaults)) if (result[key] === undefined) result[key] = null;
  for (const key of ['provider_instances', 'credential_slots', 'lanes', 'presets', 'defaults'] as const) { const value: Record<string, unknown> = { ...config[key] }; for (const inherited of Object.keys(defaults[key])) if (value[inherited] === undefined) value[inherited] = null; result[key] = value; }
  return result as CanonicalConfigPatch;
}
function nonempty(value: string | undefined): string | undefined { const trimmed = value?.trim(); return trimmed === '' ? undefined : trimmed; }
