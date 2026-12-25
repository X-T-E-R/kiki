import { createHash } from 'node:crypto';

import {
  decisionProtocolForProviderType,
  modelBehaviorFromWire,
  modelBehaviorToWire,
  patchModelBehavior,
  createModelRequestSchema,
  createProviderRequestSchema,
  patchModelRequestSchema,
  patchProviderRequestSchema,
  nativeToolsConfigSchema,
  type CreateModelRequest,
  type CreateProviderRequest,
  type DecisionCapabilitiesPatch,
  type DecisionCapabilitiesWire,
  type ImagePolicyPatch,
  type ImagePolicyWire,
  type ModelEntity,
  type ModelIssue,
  type ModelProviderSource,
  type NativeToolsConfig,
  type PatchModelRequest,
  type PatchProviderRequest,
} from '@kiki/protocol';

import { Disposable } from '#/_base/di/lifecycle';
import { applyRecipeModelSettings } from '#/app/recipes/recipeModelSettings';
import { composeRecipeLayers, recipeReferences } from '#/app/recipes/recipeOverlay';
import { Error2, ErrorCodes } from '#/errors';
import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { ConfigTarget, IConfigService, type ConfigDiagnostic } from '#/app/config/config';
import { deepEqual } from '#/_base/utils/recordDiff';
import { withoutUndefined } from '#/app/config/configPure';
import { camelToSnake, transformPlainObject } from '#/app/config/toml';
import { CONFIG_INVALID_ERROR_CODE } from '#/kosong/contract/errors';
import {
  applyNativeToolsPatch,
  restoreRedactedNativeToolsConfig,
  restoreRedactedNativeToolsPatch,
} from '#/kosong/protocol/nativeTools';
import {
  modelBindingOriginFields,
  redactNativeToolsForCatalog,
  redactNativeToolSecretsInTree,
  resolveModelNativeToolsLayers,
  toProtocolProvider,
} from '#/kosong/model/catalog';
import { resolveProviderCredentialState } from '#/kosong/model/catalogService';
import { ModelCatalogErrors } from '#/kosong/model/errors';
import { deriveProviderId, nonEmpty, resolveConfiguredModelBaseUrl } from '#/kosong/model/modelAuth';
import { IModelOAuthTokens } from '#/kosong/model/modelOAuth';
import { decisionEndpoint } from '#/kosong/model/decision';
import type { ModelRecord, ModelsSection } from '#/kosong/model/model';
import { parametersFromWire, parametersToWire, patchGenerationParameters, resolveGenerationParameters, patchModelUsagePolicy, resolveModelUsage, usagePolicyFromWire, usagePolicyToWire, usageParametersToWire } from '#/kosong/model/parameters';
import { explainModelProtocol, resolveModelProtocol } from '#/kosong/model/modelProtocol';
import type { ProviderConfig, ProviderDecisionCapability, ProviderDecisionConfig, ProvidersSection } from '#/kosong/provider/provider';
import type { ImagePolicyConfig } from '#/kosong/provider/providerImagePolicy';
import {
  anthropicMessageThreadsFromWire,
  requestCompressionFromWire,
  responsesWebSocketFromWire,
} from '#/kosong/provider/requestCompression';
import {
  requestIdentityFromWire,
  requestIdentityToWire,
  resolveProviderRequestIdentity,
} from '#/kosong/requestIdentity/requestIdentityPolicy';

import { ModelsDevImportErrors } from './errors';
import {
  DEFAULT_MODEL_SECTION,
  DEFAULT_PROVIDER_SECTION,
  MODELS_SECTION,
  ModelRecordSchema,
  PROVIDERS_SECTION,
  ProviderConfigSchema,
  cognitionFromToml,
  cognitionToToml,
} from './configSection';
import {
  IModelCatalogMutationService,
  ModelIssueCodes,
  type ProviderEntity,
} from './modelCatalogMutation';

import { IRecipeService } from '#/app/recipes/recipes';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IOAuthService } from '#/app/auth/auth';
import { resolveModelRecipeReference } from '#/app/recipes/recipeReferenceResolution';
import { IModelPromptReader } from './modelPromptReader';
import { modelPromptBodies } from './modelPromptBodies';
import { patchModelSteeringSources } from './modelSteeringPatch';

interface ParsedLike<T> {
  parse(value: unknown): T;
}

function parseOrThrow<T>(schema: ParsedLike<T>, value: unknown): T {
  try {
    return schema.parse(value);
  } catch (error) {
    const issues = zodIssues(error);
    throw new Error2(
      CONFIG_INVALID_ERROR_CODE,
      issues.length === 0
        ? 'invalid model catalog payload'
        : issues.map((issue) => (issue.path === '' ? issue.message : `${issue.path}: ${issue.message}`)).join('; '),
      { details: { issues }, cause: error },
    );
  }
}

function collectZodLeafIssues(issue: unknown, prefix: readonly unknown[] = []): Array<{ path: string; message: string }> {
  if (typeof issue !== 'object' || issue === null) return [];
  const record = issue as { path?: unknown; message?: unknown; errors?: unknown; unionErrors?: unknown };
  const fullPath = [...prefix, ...(Array.isArray(record.path) ? record.path : [])];
  const branches: unknown[] = [];
  if (Array.isArray(record.errors)) {
    for (const branch of record.errors) {
      if (Array.isArray(branch)) branches.push(...branch);
    }
  }
  if (Array.isArray(record.unionErrors)) {
    for (const unionError of record.unionErrors) {
      const nested = (unionError as { issues?: unknown } | null)?.issues;
      if (Array.isArray(nested)) branches.push(...nested);
    }
  }
  if (branches.length > 0) {
    const leaves = branches.flatMap((branch) => collectZodLeafIssues(branch, fullPath));
    if (leaves.length > 0) {
      const seen = new Set<string>();
      return leaves.filter((leaf) => {
        const key = `${leaf.path}\u0000${leaf.message}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    }
  }
  return [{ path: fullPath.map(String).join('.'), message: typeof record.message === 'string' ? record.message : 'invalid' }];
}

function zodIssues(error: unknown): Array<{ path: string; message: string }> {
  if (typeof error !== 'object' || error === null) return [];
  const issues = (error as { issues?: unknown }).issues;
  if (!Array.isArray(issues)) return [];
  return issues.flatMap((issue) => collectZodLeafIssues(issue));
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries: string[] = [];
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry === undefined) continue;
      entries.push(`${JSON.stringify(key)}:${canonicalJson(entry)}`);
    }
    return `{${entries.toSorted().join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function revisionOf(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex').slice(0, 16);
}

function providersOf(config: IConfigService): ProvidersSection {
  return config.inspect<ProvidersSection>(PROVIDERS_SECTION).userValue ?? {};
}

function modelsOf(config: IConfigService): ModelsSection {
  return config.inspect<ModelsSection>(MODELS_SECTION).userValue ?? {};
}

function effectiveProvidersOf(config: IConfigService): ProvidersSection {
  return config.get<ProvidersSection>(PROVIDERS_SECTION) ?? {};
}

function effectiveModelsOf(config: IConfigService): ModelsSection {
  return config.get<ModelsSection>(MODELS_SECTION) ?? {};
}

function defaultProviderOf(config: IConfigService): string | undefined {
  return nonEmpty(config.get<string>(DEFAULT_PROVIDER_SECTION));
}

function defaultModelOf(config: IConfigService): string | undefined {
  return nonEmpty(config.inspect<string>(DEFAULT_MODEL_SECTION).userValue);
}

function providerRefOf(record: ModelRecord): string | undefined {
  return nonEmpty(record.providerId) ?? nonEmpty(record.provider);
}

function resolveProviderRef(
  record: ModelRecord,
  defaultProvider: string | undefined,
): { readonly providerId: string; readonly source: ModelProviderSource } {
  const explicit = nonEmpty(record.providerId);
  if (explicit !== undefined) return { providerId: explicit, source: 'provider_id' };
  const legacy = nonEmpty(record.provider);
  if (legacy !== undefined) return { providerId: legacy, source: 'provider' };
  if (defaultProvider !== undefined) {
    return { providerId: defaultProvider, source: 'default_provider' };
  }
  const baseUrl = nonEmpty(record.baseUrl);
  return { providerId: baseUrl === undefined ? '' : deriveProviderId(baseUrl), source: 'flat' };
}

function hasResolvableProtocol(record: ModelRecord, provider: ProviderConfig | undefined): boolean {
  return resolveModelProtocol(record, provider) !== undefined;
}

function modelIssues(
  record: ModelRecord,
  providers: ProvidersSection,
  ref: { readonly providerId: string; readonly source: ModelProviderSource },
): ModelIssue[] {
  const issues: ModelIssue[] = [];
  const provider = ref.source === 'flat' ? undefined : providers[ref.providerId];
  const providerMissing = ref.source !== 'flat' && provider === undefined;
  if (nonEmpty(record.name) === undefined && nonEmpty(record.model) === undefined) {
    issues.push({
      code: ModelIssueCodes.REMOTE_ID_MISSING,
      severity: 'error',
      path: 'remote_id',
      message: 'the model must name the remote model id it sends upstream',
    });
  }
  if (providerMissing) {
    issues.push({
      code: ModelIssueCodes.PROVIDER_MISSING,
      severity: 'error',
      path: 'provider_id',
      message: `provider "${ref.providerId}" is not configured`,
    });
  }
  if (ref.source === 'flat' && nonEmpty(record.baseUrl) === undefined) {
    issues.push({
      code: ModelIssueCodes.ENDPOINT_MISSING,
      severity: 'error',
      path: 'base_url',
      message: 'the model must reference a provider or declare its own base_url',
    });
  }
  if (record.maxContextSize === undefined) {
    issues.push({
      code: ModelIssueCodes.CONTEXT_MISSING,
      severity: 'warning',
      path: 'max_context_size',
      message: 'the model must declare a max_context_size before it can run',
    });
  }
  if (!providerMissing && !hasResolvableProtocol(record, provider)) {
    issues.push({
      code: ModelIssueCodes.PROTOCOL_UNRESOLVED,
      severity: 'warning',
      path: 'protocol',
      message: 'the model protocol cannot be resolved from the model or its provider type',
    });
  }
  if (record.requestIdentity !== undefined) {
    try {
      resolveProviderRequestIdentity({ requestIdentity: record.requestIdentity });
    } catch (error) {
      issues.push({
        code: ModelIssueCodes.REQUEST_IDENTITY_INVALID,
        severity: 'error',
        path: 'request_identity',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return issues;
}

function rejectedOverrideFields(id: string, diagnostics: readonly ConfigDiagnostic[]): string | undefined {
  const prefix = `[models] entry '${id}' overrides rejected `;
  const hit = diagnostics.find((item) => item.domain === MODELS_SECTION && item.message.startsWith(prefix));
  if (hit === undefined) return undefined;
  const fields = hit.message.slice(prefix.length).split(';')[0]?.trim();
  return fields === undefined || fields.length === 0 ? undefined : fields;
}

function modelEntity(
  id: string,
  record: ModelRecord,
  providers: ProvidersSection,
  defaultProvider: string | undefined,
  diagnostics: readonly ConfigDiagnostic[] = [],
): ModelEntity {
  const ref = resolveProviderRef(record, defaultProvider);
  const provider = ref.source === 'flat' ? undefined : providers[ref.providerId];
  const explained = explainModelProtocol(record, provider);
  const rejected = rejectedOverrideFields(id, diagnostics);
  const generation = resolveGenerationParameters(providers[ref.providerId], record);
  const usage = {
    main: resolveModelUsage(generation, record, 'main'),
    sub: resolveModelUsage(generation, record, 'sub'),
    independent: resolveModelUsage(generation, record, 'independent'),
  };
  const usageSources = (position: keyof typeof usage) => Object.fromEntries(Object.entries(usage[position].sources).filter(([, source]) => source !== undefined).map(([key, source]) => [
    key.replaceAll(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`), source?.detail ?? source?.kind ?? 'unknown',
  ]));
  const resolvedNativeTools = resolveModelNativeToolsLayers(record, provider);
  const nativeToolsCheck = record.nativeTools === undefined ? undefined : nativeToolsConfigSchema.safeParse(record.nativeTools);
  const nativeToolsIssue = nativeToolsCheck !== undefined && !nativeToolsCheck.success
    ? {
        code: 'native_tools_invalid',
        severity: 'error' as const,
        path: 'native_tools',
        message: nativeToolsCheck.error.issues
          .map((issue) => `${issue.path.length > 0 ? `${issue.path.map(String).join('.')}: ` : ''}${issue.message}`)
          .join('; ') || 'Invalid native_tools configuration',
      }
    : undefined;
  const storedOverrides = shallowSnake(record.overrides);
  return {
    id,
    provider_id: ref.providerId,
    provider_source: ref.source,
    remote_id: nonEmpty(record.name) ?? nonEmpty(record.model),
    pricing_model: record.pricingModel,
    display_name: record.displayName,
    max_context_size: record.maxContextSize,
    max_input_size: record.maxInputSize,
    max_output_size: record.maxOutputSize,
    auto_compact: record.autoCompact,
    context_strategy: record.contextStrategy,
    switch_mode: record.switchMode,
    capabilities: record.capabilities,
    support_efforts: record.supportEfforts,
    default_effort: record.defaultEffort,
    adaptive_thinking: record.adaptiveThinking,
    service_tier: record.serviceTier,
    parameters: parametersToWire(record.parameters),
    usage: usagePolicyToWire(record.usage),
    behavior: modelBehaviorToWire(record.behavior),
    usage_effective: { main: usageParametersToWire(usage.main.values), sub: usageParametersToWire(usage.sub.values), independent: usageParametersToWire(usage.independent.values) },
    usage_sources: { main: usageSources('main'), sub: usageSources('sub'), independent: usageSources('independent') },
    effective_parameters: parametersToWire(generation.values) ?? {},
    parameter_sources: Object.fromEntries(Object.entries(generation.sources).map(([key, source]) => [
      key.replaceAll(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`),
      source?.detail ?? source?.kind ?? 'unknown',
    ])),
    request_identity: requestIdentityToWire(record.requestIdentity),
    images: imagePolicyToWire(record.images),
    native_tools: redactNativeToolsForCatalog(record.nativeTools),
    provider_native_tools: redactNativeToolsForCatalog(provider?.nativeTools),
    effective_native_tools: redactNativeToolsForCatalog(resolvedNativeTools.effective),
    native_tool_sources: resolvedNativeTools.effective === undefined ? undefined : resolvedNativeTools.sources,
    aliases: record.aliases,
    reasoning_key: record.reasoningKey,
    off_effort: record.offEffort,
    context_budget: record.contextBudget,
    request_params: record.requestParams,
    cognition: record.cognition === undefined ? undefined : cognitionToToml(record.cognition as Record<string, unknown>) as ModelEntity['cognition'],
    prompt_overrides: record.promptOverrides as ModelEntity['prompt_overrides'],
    recipe: record.recipe,
    recipe_options: record.recipeOptions,
    overrides: storedOverrides === undefined ? undefined : (redactNativeToolSecretsInTree(storedOverrides) as Record<string, unknown>),
    protocol: record.protocol,
    effective_protocol: explained?.protocol,
    protocol_source: explained?.source,
    ...modelBindingOriginFields(record, provider),
    base_url: record.baseUrl,
    effective_base_url: resolveConfiguredModelBaseUrl(record, provider),
    revision: revisionOf(record),
    issues: [
      ...modelIssues(record, providers, ref),
      ...(nativeToolsIssue === undefined ? [] : [nativeToolsIssue]),
      ...(rejected === undefined ? [] : [{
        code: ModelIssueCodes.OVERRIDE_ROUTING_REJECTED,
        severity: 'warning' as const,
        path: 'overrides',
        message: rejected,
      }]),
      ...(record.recipe !== undefined ? [{ code: 'recipe-selected', severity: 'warning' as const, path: 'recipe', message: 'Recipe selected; saved model prompts and Recipe-covered settings are retained but ignored. Role, persona and workspace instructions remain active.' }] : []),
    ],
  };
}

function shallowSnake(value: object | undefined): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  return Object.fromEntries(Object.entries(value).map(([key, field]) => [camelToSnake(key), field]));
}

function writableRecord(record: ModelRecord): Record<string, unknown> {
  return { ...record } as Record<string, unknown>;
}

function assertTokenBudget(field: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error2(CONFIG_INVALID_ERROR_CODE, `${field} must be a positive integer`);
  }
}

function setCleared(target: object, key: string): void {
  (target as Record<string, unknown>)[key] = undefined;
}

function imagePolicyFromWire(value: ImagePolicyWire): ImagePolicyConfig {
  return {
    acceptedTypes: value.accepted_types,
    convertUnsupported: value.convert_unsupported,
  };
}

function imagePolicyToWire(value: ImagePolicyConfig | undefined): ImagePolicyWire | undefined {
  if (value === undefined) return undefined;
  return {
    accepted_types: value.acceptedTypes,
    convert_unsupported: value.convertUnsupported,
  };
}

function applyImagePolicyPatch(
  current: ImagePolicyConfig | undefined,
  patch: ImagePolicyPatch | null | undefined,
): ImagePolicyConfig | undefined {
  if (patch === undefined) return current;
  if (patch === null) return undefined;
  const next: ImagePolicyConfig = { ...current };
  if (patch.accepted_types !== undefined) {
    next.acceptedTypes = patch.accepted_types === null ? undefined : patch.accepted_types;
  }
  if (patch.convert_unsupported !== undefined) {
    next.convertUnsupported =
      patch.convert_unsupported === null ? undefined : patch.convert_unsupported;
  }
  return next;
}

function applyModelPatch(record: ModelRecord, patch: PatchModelRequest): ModelRecord {
  const next = writableRecord(record);
  const setOrClear = (key: string, value: unknown): void => {
    if (value === undefined) return;
    if (value === null) {
      setCleared(next, key);
      return;
    }
    next[key] = value;
  };
  if (patch.remote_id !== undefined) {
    next['model'] = patch.remote_id;
    if (next['name'] !== undefined) next['name'] = patch.remote_id;
  }
  if (patch.max_context_size !== undefined && patch.max_context_size !== null) {
    assertTokenBudget('max_context_size', patch.max_context_size);
  }
  if (patch.max_input_size !== undefined && patch.max_input_size !== null) {
    assertTokenBudget('max_input_size', patch.max_input_size);
  }
  if (patch.max_output_size !== undefined && patch.max_output_size !== null) {
    assertTokenBudget('max_output_size', patch.max_output_size);
  }
  if (patch.auto_compact !== undefined && patch.auto_compact !== null) {
    assertTokenBudget('model auto_compact', patch.auto_compact);
  }
  setOrClear('pricingModel', patch.pricing_model);
  setOrClear('displayName', patch.display_name);
  setOrClear('maxContextSize', patch.max_context_size);
  setOrClear('maxInputSize', patch.max_input_size);
  setOrClear('maxOutputSize', patch.max_output_size);
  setOrClear('autoCompact', patch.auto_compact);
  setOrClear('contextStrategy', patch.context_strategy);
  setOrClear('switchMode', patch.switch_mode);
  setOrClear('capabilities', patch.capabilities);
  setOrClear('supportEfforts', patch.support_efforts);
  setOrClear('defaultEffort', patch.default_effort);
  setOrClear('adaptiveThinking', patch.adaptive_thinking);
  setOrClear('serviceTier', patch.service_tier);
  setOrClear('aliases', patch.aliases);
  setOrClear('reasoningKey', patch.reasoning_key);
  setOrClear('offEffort', patch.off_effort);
  setOrClear('contextBudget', patch.context_budget);
  setOrClear('requestParams', patch.request_params);
  setOrClear('protocol', patch.protocol);
  setOrClear('promptOverrides', patch.prompt_overrides);
  setOrClear('recipe', patch.recipe);
  setOrClear('recipeOptions', patch.recipe_options);
  setOrClear('cognition', patch.cognition === null || patch.cognition === undefined ? patch.cognition : cognitionFromToml(patch.cognition));
  if (patch.steering_sources_patch !== undefined) next['cognition'] = patchModelSteeringSources(next['cognition'] as ModelRecord['cognition'], patch.steering_sources_patch);
  if (patch.overrides === undefined || patch.overrides === null) {
    setOrClear('overrides', patch.overrides);
  } else {
    const overridesInput: Record<string, unknown> = { ...patch.overrides };
    for (const key of ['native_tools', 'nativeTools'] as const) {
      if (Object.hasOwn(overridesInput, key)) {
        overridesInput[key] = restoreRedactedNativeToolsConfig(
          overridesInput[key] as NativeToolsConfig | undefined,
          record.overrides?.nativeTools,
        );
      }
    }
    setOrClear('overrides', transformPlainObject(overridesInput));
  }
  if (patch.parameters !== undefined) {
    next['parameters'] = patchGenerationParameters(record.parameters, patch.parameters);
  }
  if (patch.behavior !== undefined) next['behavior'] = patchModelBehavior(record.behavior, patch.behavior);
  if (patch.usage !== undefined) {
    next['usage'] = patchModelUsagePolicy(record.usage, patch.usage);
  }
  if (patch.request_identity !== undefined) {
    if (patch.request_identity === null) {
      setCleared(next, 'requestIdentity');
    } else {
      const policy = requestIdentityFromWire(patch.request_identity);
      resolveProviderRequestIdentity({ requestIdentity: policy });
      next['requestIdentity'] = policy;
    }
  }
  if (patch.images !== undefined) {
    if (patch.images === null) {
      setCleared(next, 'images');
    } else {
      next['images'] = applyImagePolicyPatch(record.images, patch.images);
    }
  }
  if (patch.native_tools !== undefined) {
    const nextNativeTools = applyNativeToolsPatch(
      record.nativeTools,
      restoreRedactedNativeToolsPatch(patch.native_tools, record.nativeTools),
    );
    if (nextNativeTools === undefined) {
      setCleared(next, 'nativeTools');
    } else {
      next['nativeTools'] = nextNativeTools;
    }
  }
  return next as ModelRecord;
}

function applyNamedValues(
  current: Readonly<Record<string, string>> | undefined,
  patch: Readonly<Record<string, string | null>>,
): Record<string, string> | undefined {
  const next: Record<string, string> = { ...current };
  for (const [name, value] of Object.entries(patch)) {
    if (value === null) delete next[name];
    else next[name] = value;
  }
  return Object.keys(next).length === 0 ? undefined : next;
}

function decisionCapabilitiesFromWire(value: DecisionCapabilitiesWire): ProviderDecisionConfig | undefined {
  const next: ProviderDecisionConfig = {};
  for (const protocol of ['system_one', 'pair_score', 'openai_decisions'] as const) {
    const cap = value[protocol];
    if (cap === undefined) continue;
    const entry: ProviderDecisionCapability = {};
    if (cap.model !== undefined) entry.model = cap.model;
    if (cap.endpoint !== undefined) entry.endpoint = cap.endpoint;
    next[protocol] = entry;
  }
  return Object.keys(next).length === 0 ? undefined : next;
}

function applyDecisionCapabilitiesPatch(
  current: ProviderDecisionConfig | undefined,
  patch: DecisionCapabilitiesPatch,
): ProviderDecisionConfig | undefined {
  const next: ProviderDecisionConfig = { ...current };
  for (const protocol of ['system_one', 'pair_score', 'openai_decisions'] as const) {
    const capPatch = patch[protocol];
    if (capPatch === undefined) continue;
    if (capPatch === null) {
      delete next[protocol];
      continue;
    }
    const existing = next[protocol];
    const entry: ProviderDecisionCapability = { ...existing };
    if (capPatch.model !== undefined) {
      if (capPatch.model === null) delete entry.model;
      else entry.model = capPatch.model;
    }
    if (capPatch.endpoint !== undefined) {
      if (capPatch.endpoint === null) delete entry.endpoint;
      else entry.endpoint = capPatch.endpoint;
    }
    next[protocol] = entry;
  }
  return Object.keys(next).length === 0 ? undefined : next;
}

function validateDecisionConnection(provider: ProviderConfig): void {
  const protocol = decisionProtocolForProviderType(provider.type);
  const baseUrl = resolveConfiguredModelBaseUrl({}, provider);
  if (protocol === undefined) {
    if (provider.decisionEndpoint !== undefined) throw new Error2(CONFIG_INVALID_ERROR_CODE, 'decision_endpoint requires a decision connection');
    if (provider.decision !== undefined) {
      for (const key of ['system_one', 'pair_score', 'openai_decisions'] as const) {
        const cap = provider.decision[key];
        if (cap === undefined) continue;
        if (baseUrl === undefined && cap.endpoint === undefined) continue;
        try { decisionEndpoint(baseUrl, key, cap.endpoint); }
        catch { throw new Error2(CONFIG_INVALID_ERROR_CODE, 'Decision endpoint must be HTTP(S), have no embedded credential, and stay on the connection origin'); }
      }
    }
    return;
  }
  if (provider.decision !== undefined) throw new Error2(CONFIG_INVALID_ERROR_CODE, 'Decision connections cannot attach extra decision_capabilities');
  if (baseUrl === undefined && provider.decisionEndpoint === undefined) return;
  try { decisionEndpoint(baseUrl, protocol, provider.decisionEndpoint); }
  catch { throw new Error2(CONFIG_INVALID_ERROR_CODE, 'Decision endpoint must be HTTP(S), have no embedded credential, and stay on the connection origin'); }
}

function applyProviderPatch(provider: ProviderConfig, patch: PatchProviderRequest): ProviderConfig {
  const next: ProviderConfig = { ...provider };
  if (patch.type !== undefined) next.type = patch.type;
  if (patch.decision_endpoint !== undefined) {
    if (patch.decision_endpoint === null) setCleared(next, 'decisionEndpoint');
    else next.decisionEndpoint = patch.decision_endpoint;
  }
  if (patch.decision_capabilities !== undefined) {
    if (patch.decision_capabilities === null) {
      setCleared(next, 'decision');
    } else {
      const updated = applyDecisionCapabilitiesPatch(provider.decision, patch.decision_capabilities);
      if (updated === undefined) setCleared(next, 'decision');
      else next.decision = updated;
    }
  }
  if (patch.base_url !== undefined) {
    if (patch.base_url !== null && patch.base_url.includes('${')) {
      throw new Error2(
        CONFIG_INVALID_ERROR_CODE,
        'base_url must not contain an environment variable placeholder',
      );
    }
    const baseUrl = patch.base_url === null ? undefined : nonEmpty(patch.base_url);
    if (baseUrl === undefined) {
      setCleared(next, 'baseUrl');
    } else {
      next.baseUrl = baseUrl;
    }
  }
  if (patch.default_model !== undefined) {
    const defaultModel = patch.default_model === null ? undefined : nonEmpty(patch.default_model);
    if (defaultModel === undefined) {
      setCleared(next, 'defaultModel');
    } else {
      next.defaultModel = defaultModel;
    }
  }
  if (patch.defaults !== undefined) {
    next.defaults = patchGenerationParameters(provider.defaults, patch.defaults);
  }
  if (patch.request_identity !== undefined) {
    if (patch.request_identity === null) {
      setCleared(next, 'requestIdentity');
    } else {
      const policy = requestIdentityFromWire(patch.request_identity);
      resolveProviderRequestIdentity({ requestIdentity: policy });
      next.requestIdentity = policy;
    }
  }
  if (patch.request_compression !== undefined) {
    if (patch.request_compression === null) setCleared(next, 'requestCompression');
    else next.requestCompression = requestCompressionFromWire(patch.request_compression);
  }
  if (patch.responses_web_socket !== undefined) {
    if (patch.responses_web_socket === null) setCleared(next, 'responsesWebSocket');
    else next.responsesWebSocket = responsesWebSocketFromWire(patch.responses_web_socket);
  }
  if (patch.anthropic_message_threads !== undefined) {
    if (patch.anthropic_message_threads === null) setCleared(next, 'anthropicMessageThreads');
    else next.anthropicMessageThreads = anthropicMessageThreadsFromWire(patch.anthropic_message_threads);
  }
  if (patch.images !== undefined) {
    if (patch.images === null) {
      setCleared(next, 'images');
    } else {
      next.images = applyImagePolicyPatch(provider.images, patch.images);
    }
  }
  if (patch.native_tools !== undefined) {
    const nextNativeTools = applyNativeToolsPatch(
      provider.nativeTools,
      restoreRedactedNativeToolsPatch(patch.native_tools, provider.nativeTools),
    );
    if (nextNativeTools === undefined) {
      setCleared(next, 'nativeTools');
    } else {
      next.nativeTools = nextNativeTools;
    }
  }
  if (patch.model_source !== undefined) {
    if (patch.model_source === null) setCleared(next, 'modelSource');
    else next.modelSource = patch.model_source;
  }
  if (patch.custom_headers !== undefined) {
    const headers = applyNamedValues(provider.customHeaders, patch.custom_headers);
    if (headers === undefined) setCleared(next, 'customHeaders');
    else next.customHeaders = headers;
  }
  if (patch.env !== undefined) {
    const env = applyNamedValues(provider.env, patch.env);
    if (env === undefined) setCleared(next, 'env');
    else next.env = env;
  }
  if (patch.api_key_env !== undefined) {
    if (patch.api_key_env === null) setCleared(next, 'apiKeyEnv');
    else next.apiKeyEnv = patch.api_key_env;
  }
  if (patch.api_key !== undefined) {
    if (patch.api_key === '') {
      setCleared(next, 'apiKey');
    } else {
      next.apiKey = patch.api_key;
    }
  }
  return next;
}

function conflictError(
  entity: 'model' | 'provider',
  id: string,
  expected: string | undefined,
  actual: string,
  current: Record<string, unknown>,
): Error2 {
  return new Error2(
    ModelCatalogErrors.codes.REVISION_CONFLICT,
    `${entity} "${id}" changed since it was read; reload it and reapply the edit`,
    {
      details: {
        entity,
        id,
        expected_revision: expected,
        actual_revision: actual,
        current: redactNativeToolSecretsInTree(current) as Record<string, unknown>,
      },
    },
  );
}

function oauthManagedError(id: string, detail: string): Error2 {
  return new Error2(
    ModelsDevImportErrors.codes.PROVIDER_OAUTH_MANAGED,
    `provider ${id} is managed by OAuth login; ${detail} instead`,
  );
}

export class ModelCatalogMutationService
  extends Disposable
  implements IModelCatalogMutationService
{
  declare readonly _serviceBrand: undefined;

  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    @IConfigService private readonly config: IConfigService,
    @IModelOAuthTokens private readonly oauth: IModelOAuthTokens,
    @IBootstrapService private readonly bootstrap: IBootstrapService,
    @IRecipeService private readonly recipes?: IRecipeService,
    @IModelPromptReader private readonly promptReader?: IModelPromptReader,
    @IOAuthService private readonly oauthService?: IOAuthService,
  ) {
    super();
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.chain.then(task, task);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async providerEntity(id: string, provider: ProviderConfig): Promise<ProviderEntity> {
    const credential = await resolveProviderCredentialState(id, provider, this.oauth);
    return {
      ...toProtocolProvider(id, provider, modelsOf(this.config), defaultModelOf(this.config), credential),
      revision: revisionOf(provider),
    };
  }

  async readModel(id: string): Promise<ModelEntity> {
    await this.config.ready;
    const entity = this.currentModelEntity(id);
    const cognition = structuredClone(effectiveModelsOf(this.config)[id]?.cognition);
    const saved = { ...entity, cognition_bodies: await modelPromptBodies(cognition, entity.revision, this.promptReader) };
    if (saved.recipe === undefined || saved.recipe === 'off') return saved;
    try {
      if (this.recipes === undefined) throw new Error2(ErrorCodes.VALIDATION_FAILED, 'Recipe service is unavailable');
      const record = effectiveModelsOf(this.config)[id]!;
      const resolved = await this.recipes.resolve(
        resolveModelRecipeReference(saved.recipe, id, this.config, this.bootstrap),
        undefined,
        record.recipeOptions,
      );
      const recipeDiagnostics = (resolved.diagnostics ?? []).map((diagnostic) => ({
        code: diagnostic.code,
        severity: 'warning' as const,
        path: diagnostic.path ?? 'recipe',
        message: diagnostic.message,
      }));
      const recipe = composeRecipeLayers([{ surface: 'model', installation_id: saved.recipe, resolved }], record.overrides)!;
      const effective = modelEntity(id, applyRecipeModelSettings(record, recipe.model), effectiveProvidersOf(this.config), defaultProviderOf(this.config), this.config.diagnostics());
      const localSources = Object.fromEntries(Object.entries(resolveGenerationParameters(undefined, { overrides: record.overrides }).sources).map(([key, value]) => [key, value.detail]));
      const sources = (values: Record<string, string>) => Object.fromEntries(Object.entries(values).map(([key, source]) => {
        const field = key.replaceAll(/_([a-z])/gu, (_, letter: string) => letter.toUpperCase());
        const legacyField = field === 'thinkingEffort' ? 'defaultEffort' : field === 'temperature' ? 'requestParams.temperature' : field === 'topP' ? 'requestParams.top_p' : field;
        const path = source === '[models.*.parameters]' ? `parameters.${field}` : source === '[models.*] legacy generation fields' ? legacyField
          : source.startsWith('[models.*.') && source.endsWith(']') ? source.slice('[models.*.'.length, -1) : undefined;
        const origin = path === undefined ? undefined : recipe.model_origins[path];
        return [key, origin === undefined ? source === '[models.*.parameters]' ? localSources[field] ?? source : source : `Recipe ${origin.manifest_id}@${origin.version} (${origin.source})`];
      }));
      const nativeProviderRef = resolveProviderRef(record, defaultProviderOf(this.config));
      const nativeProviders = effectiveProvidersOf(this.config);
      const nativeProvider = nativeProviderRef.source === 'flat' ? undefined : nativeProviders[nativeProviderRef.providerId];
      const resolvedRecipeNative = resolveModelNativeToolsLayers(record, nativeProvider, {
        ...resolved.model,
        nativeTools: recipe.model['nativeTools'],
      });
      return { ...saved, issues: [...effective.issues, ...recipeDiagnostics], effective_parameters: effective.effective_parameters, parameter_sources: sources(effective.parameter_sources), usage_effective: effective.usage_effective,
        effective_native_tools: redactNativeToolsForCatalog(resolvedRecipeNative.effective),
        native_tool_sources: resolvedRecipeNative.effective === undefined ? undefined : resolvedRecipeNative.sources,
        usage_sources: effective.usage_sources === undefined ? undefined : { main: sources(effective.usage_sources.main), sub: sources(effective.usage_sources.sub), independent: sources(effective.usage_sources.independent) },
        recipe_model_binding: { installation_id: saved.recipe, revision: resolved.revision, model: redactNativeToolSecretsInTree(recipe.model) as Record<string, unknown>, model_origins: recipe.model_origins, options: resolved.options, option_values: resolved.option_values, diagnostics: resolved.diagnostics, references: recipeReferences(recipe) } };
    } catch (error) {
      return { ...saved, issues: [...saved.issues, { code: 'recipe-unavailable', severity: 'error', path: 'recipe', message: error instanceof Error ? error.message : String(error) }] };
    }
  }

  async readProvider(id: string): Promise<ProviderEntity> {
    await this.config.ready;
    const provider = providersOf(this.config)[id];
    if (provider === undefined) {
      throw new Error2(ModelCatalogErrors.codes.PROVIDER_NOT_FOUND, `provider ${id} does not exist`);
    }
    return this.providerEntity(id, provider);
  }

  private currentModelEntity(id: string): ModelEntity {
    const record = effectiveModelsOf(this.config)[id];
    if (record === undefined) {
      throw new Error2(ModelCatalogErrors.codes.MODEL_NOT_FOUND, `model ${id} does not exist`);
    }
    return modelEntity(id, record, effectiveProvidersOf(this.config), defaultProviderOf(this.config), this.config.diagnostics());
  }

  async createModel(input: CreateModelRequest): Promise<ModelEntity> {
    await this.config.ready;
    return this.enqueue(async () => {
      const request = parseOrThrow(createModelRequestSchema, input);
      const models = modelsOf(this.config);
      const providers = effectiveProvidersOf(this.config);
      const providerId = request.provider_id;
      if (providers[providerId] === undefined) {
        throw new Error2(
          ModelCatalogErrors.codes.PROVIDER_NOT_FOUND,
          `provider ${providerId} does not exist`,
        );
      }
      if (decisionProtocolForProviderType(providers[providerId]?.type) !== undefined) throw new Error2(CONFIG_INVALID_ERROR_CODE, 'Decision connections do not contain chat models');
      const id = nonEmpty(request.id) ?? `${providerId}/${request.remote_id}`;
      if (models[id] !== undefined) {
        throw new Error2(ModelCatalogErrors.codes.MODEL_ALREADY_EXISTS, `model ${id} already exists`);
      }
      if (request.max_context_size !== undefined) {
        assertTokenBudget('max_context_size', request.max_context_size);
      }
      const record: ModelRecord = { provider: providerId, model: request.remote_id, pricingModel: request.pricing_model };
      if (request.protocol !== undefined) record.protocol = request.protocol;
      if (request.display_name !== undefined) record.displayName = request.display_name;
      if (request.max_context_size !== undefined) record.maxContextSize = request.max_context_size;
      if (request.max_input_size !== undefined) record.maxInputSize = request.max_input_size;
      if (request.max_output_size !== undefined) record.maxOutputSize = request.max_output_size;
      if (request.auto_compact !== undefined) record.autoCompact = request.auto_compact;
      if (request.context_strategy !== undefined) record.contextStrategy = request.context_strategy;
      if (request.switch_mode !== undefined) record.switchMode = request.switch_mode;
      if (request.capabilities !== undefined) record.capabilities = [...request.capabilities];
      if (request.support_efforts !== undefined) {
        record.supportEfforts = [...request.support_efforts];
      }
      if (request.default_effort !== undefined) record.defaultEffort = request.default_effort;
      if (request.adaptive_thinking !== undefined) {
        record.adaptiveThinking = request.adaptive_thinking;
      }
      if (request.service_tier !== undefined) record.serviceTier = request.service_tier;
      if (request.parameters !== undefined) record.parameters = parametersFromWire(request.parameters);
      if (request.usage !== undefined) record.usage = usagePolicyFromWire(request.usage);
      if (request.behavior !== undefined) record.behavior = modelBehaviorFromWire(request.behavior);
      if (request.images !== undefined) record.images = imagePolicyFromWire(request.images);
      if (request.native_tools !== undefined) {
        const restoredNative = restoreRedactedNativeToolsConfig(request.native_tools, undefined);
        if (restoredNative !== undefined) record.nativeTools = structuredClone(restoredNative);
      }
      if (request.request_identity !== undefined) {
        const policy = requestIdentityFromWire(request.request_identity);
        resolveProviderRequestIdentity({ requestIdentity: policy });
        record.requestIdentity = policy;
      }
      await this.writeSections({
        [MODELS_SECTION]: { ...models, [id]: record },
      });
      return modelEntity(id, record, providers, defaultProviderOf(this.config), this.config.diagnostics());
    });
  }

  async updateModel(id: string, patch: PatchModelRequest): Promise<ModelEntity> {
    await this.config.ready;
    return this.enqueue(async () => {
      const request = parseOrThrow(patchModelRequestSchema, patch);
      const localModels = this.config.inspect<ModelsSection>(MODELS_SECTION).userValue;
      const models = localModels ?? {};
      const local = models[id];
      const record = effectiveModelsOf(this.config)[id] ?? (local?.['enabled'] === false ? undefined : local);
      if (record === undefined) {
        throw new Error2(ModelCatalogErrors.codes.MODEL_NOT_FOUND, `model ${id} does not exist`);
      }
      const currentRevision = revisionOf(record);
      const next = applyModelPatch(local ?? {}, request);
      parseOrThrow(ModelRecordSchema, next);
      if (request.base_revision !== undefined && request.base_revision !== currentRevision) {
        throw conflictError('model', id, request.base_revision, currentRevision, {
          ...this.currentModelEntity(id),
        });
      }
      if (deepEqual(next, local)) return this.readModel(id);
      if (typeof request.recipe === 'string' && request.recipe !== 'off') {
        if (this.recipes === undefined) throw new Error2(ErrorCodes.VALIDATION_FAILED, 'Recipe service is unavailable');
        await this.recipes.resolve(resolveModelRecipeReference(request.recipe, id, this.config, this.bootstrap, true));
      }
      await this.writeSections(
        { [MODELS_SECTION]: { ...models, [id]: next } },
        { [MODELS_SECTION]: localModels },
        () =>
          conflictError('model', id, request.base_revision, this.currentModelEntity(id).revision, {
            ...this.currentModelEntity(id),
          }),
      );
      return this.readModel(id);
    });
  }

  async deleteModel(id: string, options?: { readonly baseRevision?: string }): Promise<void> {
    await this.config.ready;
    await this.enqueue(async () => {
      const models = modelsOf(this.config);
      const record = models[id];
      if (record === undefined) {
        throw new Error2(ModelCatalogErrors.codes.MODEL_NOT_FOUND, `model ${id} does not exist`);
      }
      const currentRevision = revisionOf(record);
      if (options?.baseRevision !== undefined && options.baseRevision !== currentRevision) {
        throw conflictError('model', id, options.baseRevision, currentRevision, {
          ...this.currentModelEntity(id),
        });
      }
      const { [id]: _removed, ...rest } = models;
      await this.writeSections(
        { [MODELS_SECTION]: rest },
        { [MODELS_SECTION]: models },
      );
    });
  }

  async createProvider(input: CreateProviderRequest): Promise<ProviderEntity> {
    await this.config.ready;
    return this.enqueue(async () => {
      const request = parseOrThrow(createProviderRequestSchema, input);
      const providers = providersOf(this.config);
      const models = modelsOf(this.config);
      const id = request.id;
      if (providers[id] !== undefined) {
        throw new Error2(
          ModelCatalogErrors.codes.PROVIDER_ALREADY_EXISTS,
          `provider ${id} already exists`,
        );
      }
      for (const entry of request.models ?? []) {
        const alias = `${id}/${entry.remote_id}`;
        if (models[alias] !== undefined) {
          throw new Error2(
            ModelCatalogErrors.codes.MODEL_ALREADY_EXISTS,
            `model ${alias} already exists`,
          );
        }
      }
      const provider: ProviderConfig = { type: request.type, decisionEndpoint: request.decision_endpoint };
      if (request.decision_capabilities !== undefined) {
        const decision = decisionCapabilitiesFromWire(request.decision_capabilities);
        if (decision !== undefined) provider.decision = decision;
      }
      if (request.api_key !== undefined && request.api_key !== '') provider.apiKey = request.api_key;
      if (request.api_key_env !== undefined) provider.apiKeyEnv = request.api_key_env;
      const baseUrl = request.base_url === undefined ? undefined : nonEmpty(request.base_url);
      if (baseUrl !== undefined) provider.baseUrl = baseUrl;
      if (request.defaults !== undefined) provider.defaults = parametersFromWire(request.defaults);
      if (request.images !== undefined) provider.images = imagePolicyFromWire(request.images);
      if (request.native_tools !== undefined) {
        const restoredNative = restoreRedactedNativeToolsConfig(request.native_tools, undefined);
        if (restoredNative !== undefined) provider.nativeTools = structuredClone(restoredNative);
      }
      if (request.request_identity !== undefined) {
        const policy = requestIdentityFromWire(request.request_identity);
        resolveProviderRequestIdentity({ requestIdentity: policy });
        provider.requestIdentity = policy;
      }
      if (request.request_compression !== undefined) {
        provider.requestCompression = requestCompressionFromWire(request.request_compression);
      }
      if (request.responses_web_socket !== undefined) {
        provider.responsesWebSocket = responsesWebSocketFromWire(request.responses_web_socket);
      }
      if (request.anthropic_message_threads !== undefined) {
        provider.anthropicMessageThreads = anthropicMessageThreadsFromWire(request.anthropic_message_threads);
      }
      const nextModels: ModelsSection = { ...models };
      for (const entry of request.models ?? []) {
        if (entry.max_context_size !== undefined) {
          assertTokenBudget('max_context_size', entry.max_context_size);
        }
        if (entry.max_output_size !== undefined) {
          assertTokenBudget('max_output_size', entry.max_output_size);
        }
        const record: ModelRecord = { provider: id, model: entry.remote_id, protocol: entry.protocol };
        if (entry.display_name !== undefined) record.displayName = entry.display_name;
        if (entry.max_context_size !== undefined) record.maxContextSize = entry.max_context_size;
        if (entry.auto_compact !== undefined) record.autoCompact = entry.auto_compact;
        if (entry.context_strategy !== undefined) record.contextStrategy = entry.context_strategy;
        if (entry.switch_mode !== undefined) record.switchMode = entry.switch_mode;
        if (entry.capabilities !== undefined) record.capabilities = [...entry.capabilities];
        if (entry.max_output_size !== undefined) record.maxOutputSize = entry.max_output_size;
        if (entry.support_efforts !== undefined) {
          record.supportEfforts = [...entry.support_efforts];
        }
        if (entry.default_effort !== undefined) record.defaultEffort = entry.default_effort;
        if (entry.adaptive_thinking !== undefined) {
          record.adaptiveThinking = entry.adaptive_thinking;
        }
        if (entry.images !== undefined) record.images = imagePolicyFromWire(entry.images);
        if (entry.native_tools !== undefined) {
          const restoredNative = restoreRedactedNativeToolsConfig(entry.native_tools, undefined);
          if (restoredNative !== undefined) record.nativeTools = structuredClone(restoredNative);
        }
        if (entry.behavior !== undefined) record.behavior = modelBehaviorFromWire(entry.behavior);
        if (entry.request_identity !== undefined) {
          const policy = requestIdentityFromWire(entry.request_identity);
          resolveProviderRequestIdentity({ requestIdentity: policy });
          record.requestIdentity = policy;
        }
        nextModels[`${id}/${entry.remote_id}`] = record;
      }
      if (request.default_model !== undefined) {
        provider.defaultModel = decisionProtocolForProviderType(request.type) === undefined ? `${id}/${request.default_model}` : request.default_model;
      }
      validateDecisionConnection(provider);
      const sections: Record<string, unknown> = {
        [PROVIDERS_SECTION]: { ...providers, [id]: provider },
        [MODELS_SECTION]: nextModels,
      };
      const firstEntry = (request.models ?? [])[0];
      if (defaultModelOf(this.config) === undefined && firstEntry !== undefined) {
        sections[DEFAULT_MODEL_SECTION] = provider.defaultModel ?? `${id}/${firstEntry.remote_id}`;
      }
      await this.writeSections(sections);
      return this.providerEntity(id, provider);
    });
  }

  async updateProvider(id: string, patch: PatchProviderRequest): Promise<ProviderEntity> {
    await this.config.ready;
    return this.enqueue(async () => {
      const request = parseOrThrow(patchProviderRequestSchema, patch);
      const providers = providersOf(this.config);
      const provider = providers[id];
      if (provider === undefined) {
        throw new Error2(ModelCatalogErrors.codes.PROVIDER_NOT_FOUND, `provider ${id} does not exist`);
      }
      const currentRevision = revisionOf(provider);
      if (provider.oauth !== undefined) {
        if (request.type !== undefined && request.type !== provider.type) {
          throw oauthManagedError(id, 'use POST /oauth/logout to change it');
        }
        if (request.api_key !== undefined || request.api_key_env !== undefined) {
          throw oauthManagedError(id, 'use POST /oauth/logout to replace its credential');
        }
      }
      const next = applyProviderPatch(provider, request);
      parseOrThrow(ProviderConfigSchema, next);
      validateDecisionConnection(next);
      if (decisionProtocolForProviderType(next.type) !== undefined && Object.values(modelsOf(this.config)).some((record) => providerRefOf(record) === id))
        throw new Error2(CONFIG_INVALID_ERROR_CODE, 'Remove chat models before changing this connection to a decision service');
      if (request.default_model !== undefined && next.defaultModel !== undefined && decisionProtocolForProviderType(next.type) === undefined) {
        const bound = modelsOf(this.config)[next.defaultModel];
        if (bound === undefined || providerRefOf(bound) !== id) {
          throw new Error2(
            CONFIG_INVALID_ERROR_CODE,
            `default_model ${next.defaultModel} is not a model of provider ${id}`,
          );
        }
      }
      if (deepEqual(next, provider)) return this.providerEntity(id, provider);
      if (request.base_revision !== undefined && request.base_revision !== currentRevision) {
        throw conflictError('provider', id, request.base_revision, currentRevision, {
          ...(await this.providerEntity(id, provider)),
        });
      }
      await this.writeSections(
        { [PROVIDERS_SECTION]: { ...providers, [id]: next } },
        { [PROVIDERS_SECTION]: providers },
        async () =>
          conflictError('provider', id, request.base_revision, revisionOf(providersOf(this.config)[id] ?? next), {
            ...(await this.providerEntity(id, providersOf(this.config)[id] ?? next)),
          }),
      );
      return this.providerEntity(id, next);
    });
  }

  async deleteProvider(id: string): Promise<void> {
    await this.config.ready;
    await this.enqueue(async () => {
      const providers = providersOf(this.config);
      const provider = providers[id];
      if (provider === undefined) {
        throw new Error2(ModelCatalogErrors.codes.PROVIDER_NOT_FOUND, `provider ${id} does not exist`);
      }
      if (provider.oauth !== undefined && this.oauthService !== undefined) {
        try {
          await this.oauthService.logout(id);
        } catch {
          void 0;
        }
      }
      const currentProviders = providersOf(this.config);
      const localModels = this.config.inspect<ModelsSection>(MODELS_SECTION).userValue;
      const models = localModels ?? {};
      const hasProvider = Object.hasOwn(currentProviders, id);
      const hasProviderModels = Object.values(models).some((record) => providerRefOf(record) === id);
      if (!hasProvider && !hasProviderModels) return;
      const { [id]: _removedProvider, ...restProviders } = currentProviders;
      const restModels = Object.fromEntries(
        Object.entries(models).filter(([, record]) => providerRefOf(record) !== id),
      );
      await this.writeSections(
        { [PROVIDERS_SECTION]: restProviders, [MODELS_SECTION]: restModels },
        { [PROVIDERS_SECTION]: currentProviders, [MODELS_SECTION]: localModels },
      );
    });
  }

  /**
   * One config transaction. `expected` turns the write into a compare-and-swap
   * on the section it read, and `onStale` converts a lost race into the same
   * structured conflict the revision check reports. Both sides are deep copies:
   * the config layer reads the write value's own `undefined` properties as
   * "remove this key", and the expected value must not alias the live section
   * the engine keeps mutating in place.
   */
  private async writeSections(
    sections: Readonly<Record<string, unknown>>,
    expected?: Readonly<Record<string, unknown>>,
    onStale?: () => Error2 | Promise<Error2>,
  ): Promise<void> {
    try {
      await this.config.replaceSections(
        structuredClone(sections),
        ConfigTarget.User,
        expected === undefined
          ? undefined
          : Object.fromEntries(Object.entries(structuredClone(expected)).map(([domain, value]) => [domain, withoutUndefined(value)])),
      );
    } catch (error) {
      if (
        onStale !== undefined &&
        error instanceof Error2 &&
        (error.details?.['reason'] === 'expected_values_mismatch' ||
          error.details?.['reason'] === 'write_conflict' ||
          error.message === 'Configuration changed during validation. Reload settings and retry.')
      ) {
        throw await onStale();
      }
      throw error;
    }
  }
}

registerScopedService(
  LifecycleScope.App,
  IModelCatalogMutationService,
  ModelCatalogMutationService,
  ScopeActivation.OnScopeCreated,
  'kosongConfig',
);
