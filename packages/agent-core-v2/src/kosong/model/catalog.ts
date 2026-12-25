import { z } from 'zod';
import {
  bindingOriginSchema,
  decisionCapabilitiesWireSchema,
  decisionProtocolForProviderType,
  decisionProtocolSchema,
  generationParametersSchema,
  modelBehaviorToWire,
  modelBehaviorWireSchema,
  modelProtocolSourceSchema,
  nativeToolsConfigSchema,
  nativeToolSourcesSchema,
  providerPluginInfoSchema,
  type DecisionCapabilitiesWire,
  type DecisionProtocol,
  type DecisionSourceStatus,
  type NativeToolSources,
  type NativeToolsConfig,
  type ProviderPluginInfo,
} from '@kiki/protocol';

import { createDecorator, type ServiceIdentifier } from '#/_base/di/instantiation';
import type { ModelCapability } from '#/kosong/contract/capability';
import {
  redactNativeToolsConfig,
  resolveLayeredNativeTools,
  type ResolvedNativeToolsResult,
} from '#/kosong/protocol/nativeTools';
import type { ProviderRequestAuth, ServiceTier } from '#/kosong/contract/provider';
import type { TokenUsage } from '#/kosong/contract/usage';
import type { AnthropicMessageThreadsConfig } from '#/kosong/contract/anthropicThreads';
import type { RequestCompression } from '#/kosong/contract/requestCompression';
import type { ResponsesWebSocketConfig } from '#/kosong/contract/responsesTransport';
import { EffectiveProtocolSchema, ProtocolSchema, type Protocol, type ProtocolProviderOptions } from '#/kosong/protocol/protocol';

import { ENV_MODEL_PROVIDER_KEY, type ProviderConfig, type ProviderDecisionConfig } from '../provider/provider';
import { resolveProviderApiKey } from '../provider/providerDefinition';
import {
  IMAGE_MIME_TYPES,
  type ImagePolicyConfig,
  type ResolvedImagePolicy,
} from '../provider/providerImagePolicy';
import {
  anthropicMessageThreadsToWire,
  AnthropicMessageThreadsWireSchema,
  requestCompressionToWire,
  responsesWebSocketToWire,
  RequestCompressionWireSchema,
  ResponsesWebSocketWireSchema,
} from '../provider/requestCompression';
import {
  RequestIdentityPolicyWireSchema,
  requestIdentityToWire,
} from '../requestIdentity/requestIdentityPolicy';

import type { ModelInspection } from './inspection';
import type { ModelRecord, ModelUsagePosition } from './model';
import { effectiveModelConfig, explainModelAuthOrigin, explainModelEndpointOrigin } from './modelAuth';
import { explainModelProtocol } from './modelProtocol';
import { parametersToWire, type GenerationParameters, type ResolvedModelUsage } from './parameters';
import type { ModelRequester } from './modelRequester';

export interface AuthProvider {
  readonly canRefresh?: boolean;

  getAuth(options?: { readonly force?: boolean }): Promise<ProviderRequestAuth | undefined>;
}

export class StaticAuthProvider implements AuthProvider {
  readonly canRefresh = false;

  constructor(private readonly apiKey: string | undefined) {}
  async getAuth(): Promise<ProviderRequestAuth | undefined> {
    if (this.apiKey === undefined || this.apiKey.trim().length === 0) return undefined;
    return { apiKey: this.apiKey };
  }
}

export interface Model {
  readonly id: string;
  readonly name: string;
  readonly pricingModel?: string;
  readonly aliases: readonly string[];
  readonly protocol: Protocol;
  readonly protocolSource?: 'model' | 'provider' | 'vendor' | 'plugin';
  readonly pluginOwner?: { readonly pluginId: string; readonly providerId: string; readonly generation: number };
  readonly baseUrl?: string;
  readonly requestCompression?: RequestCompression;
  readonly responsesWebSocket?: ResponsesWebSocketConfig;
  readonly anthropicMessageThreads?: AnthropicMessageThreadsConfig;
  readonly headers: Readonly<Record<string, string>>;

  readonly capabilities: ModelCapability;
  readonly maxContextSize: number;
  readonly maxInputSize?: number;
  readonly maxOutputSize?: number;
  readonly displayName?: string;
  readonly reasoningKey?: string;
  readonly supportEfforts?: readonly string[];
  readonly defaultEffort?: string;
  readonly overrides?: ModelRecord['overrides'];
  readonly contextBudget?: number;
  readonly autoCompact?: number;
  readonly contextStrategy?: 'summarize' | 'auto' | 'fresh';
  readonly switchMode?: 'direct' | 'compact' | 'fresh';
  readonly maxCompletionTokens?: number;
  readonly requestParams?: ModelRecord['requestParams'];
  readonly nativeTools?: NativeToolsConfig;
  readonly providerNativeTools?: NativeToolsConfig;
  readonly effectiveNativeTools?: NativeToolsConfig;
  readonly nativeToolSources?: NativeToolSources;
  readonly serviceTier?: ServiceTier;
  readonly generationParameters?: GenerationParameters;
  readonly usageParameters?: Readonly<Record<ModelUsagePosition, ResolvedModelUsage>>;
  readonly preferredThinkingEffort?: string;
  readonly alwaysThinking: boolean;
  readonly providerType?: string;
  readonly providerName: string;
  readonly imagePolicy: ResolvedImagePolicy;

  readonly authProvider: AuthProvider;
  readonly credentialSource?: DecisionSourceStatus['credential_source'];
  readonly credentialEnv?: string;
  readonly providerOptions?: ProtocolProviderOptions;
}

export interface ModelPingResult {
  readonly ok: boolean;
  readonly durationMs: number;
  readonly text?: string;
  readonly finishReason?: string;
  readonly usage?: TokenUsage;
  readonly error?: string;
  readonly errorCode?: string;
  readonly httpStatus?: number;
}

const imagePolicyWireSchema = z.object({
  accepted_types: z.array(z.enum(IMAGE_MIME_TYPES)).min(1).optional(),
  convert_unsupported: z.enum(['off', 'auto', 'png', 'jpeg']).optional(),
});

export const modelCatalogItemSchema = z.object({
  id: z.string().min(1),
  provider_id: z.string(),
  enabled: z.boolean().optional(),
  remote_id: z.string().min(1),
  pricing_model: z.string().trim().min(1).optional(),
  display_name: z.string().min(1).optional(),
  max_context_size: z.number().int().min(0),
  auto_compact: z.number().int().positive().safe().optional(),
  context_strategy: z.enum(['summarize', 'auto', 'fresh']).optional(),
  switch_mode: z.enum(['direct', 'compact', 'fresh']).optional(),
  capabilities: z.array(z.string()).optional(),
  effective_capabilities: z.array(z.string()).optional(),
  protocol: ProtocolSchema.optional(),
  effective_protocol: EffectiveProtocolSchema.optional(),
  protocol_source: modelProtocolSourceSchema.optional(),
  endpoint_source: bindingOriginSchema.optional(),
  endpoint_env: z.string().min(1).optional(),
  auth_source: bindingOriginSchema.optional(),
  auth_env: z.string().min(1).optional(),
  support_efforts: z.array(z.string()).optional(),
  default_effort: z.string().optional(),
  service_tier: z.enum(['auto', 'default', 'flex', 'priority']).optional(),
  parameters: generationParametersSchema.optional(),
  behavior: modelBehaviorWireSchema.optional(),
  request_identity: RequestIdentityPolicyWireSchema.optional(),
  images: imagePolicyWireSchema.optional(),
  native_tools: nativeToolsConfigSchema.optional(),
  effective_native_tools: nativeToolsConfigSchema.optional(),
  native_tool_sources: nativeToolSourcesSchema.optional(),
  recipe: z.string().min(1).optional(),
  recipe_options: z.record(z.string(), z.boolean()).optional(),
});
export type ModelCatalogItem = z.infer<typeof modelCatalogItemSchema>;

export const providerCatalogStatusSchema = z.enum([
  'connected',
  'error',
  'unconfigured',
]);
export type ProviderCatalogStatus = z.infer<typeof providerCatalogStatusSchema>;

export const providerCatalogItemSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1).optional(),
  enabled: z.boolean().optional(),
  type: z.string().min(1),
  service: z.enum(['chat', 'decision']).optional(),
  decision_protocol: decisionProtocolSchema.optional(),
  decision_endpoint: z.string().optional(),
  decision_capabilities: decisionCapabilitiesWireSchema.optional(),
  effective_base_url: z.string().optional(),
  base_url: z.string().min(1).optional(),
  default_model: z.string().min(1).optional(),
  defaults: generationParametersSchema.optional(),
  request_identity: RequestIdentityPolicyWireSchema.optional(),
  request_compression: RequestCompressionWireSchema.optional(),
  responses_web_socket: ResponsesWebSocketWireSchema.optional(),
  anthropic_message_threads: AnthropicMessageThreadsWireSchema.optional(),
  images: imagePolicyWireSchema.optional(),
  native_tools: nativeToolsConfigSchema.optional(),
  api_key: z.string().min(1).optional(),
  api_key_env: z.string().min(1).optional(),
  has_api_key: z.boolean(),
  status: providerCatalogStatusSchema,
  models: z.array(z.string().min(1)).optional(),
  model_source: z.enum(['static', 'discover', 'oauth-catalog']).optional(),
  custom_header_keys: z.array(z.string()).optional(),
  env_keys: z.array(z.string()).optional(),
  oauth: z.object({ storage: z.enum(['file', 'keyring']), signed_in: z.boolean() }).optional(),
  plugin: providerPluginInfoSchema.optional(),
});
export type ProviderCatalogItem = z.infer<typeof providerCatalogItemSchema>;
export type { ProviderPluginInfo };

export const setDefaultModelResponseSchema = z.object({
  default_model: z.string().min(1),
  model: modelCatalogItemSchema,
});
export type SetDefaultModelResponse = z.infer<typeof setDefaultModelResponseSchema>;

export interface ProviderCredentialState {
  readonly hasApiKey: boolean;
  readonly hasOAuthToken: boolean;
}

export function providerCredentialFields(
  providerId: string,
  provider: Pick<ProviderConfig, 'type' | 'baseUrl' | 'apiKey' | 'apiKeyEnv' | 'env'>,
): { api_key?: string; api_key_env?: string } {
  if (providerId === ENV_MODEL_PROVIDER_KEY) {
    return { api_key_env: provider.apiKey?.trim() ? 'KIKI_MODEL_API_KEY' : undefined };
  }
  if (provider.apiKey?.trim()) return { api_key: provider.apiKey };
  return { api_key_env: resolveProviderApiKey(provider).envName };
}

export interface PrecomputedProtocolModelFields {
  readonly effective?: ModelRecord;
  readonly protocolSource?: ModelCatalogItem['protocol_source'];
  readonly bindingOrigins?: Pick<ModelCatalogItem, 'endpoint_source' | 'endpoint_env' | 'auth_source' | 'auth_env'>;
}

export function toProtocolModel(
  model: Pick<
    Model,
    | 'id'
    | 'name'
    | 'protocol'
    | 'providerType'
    | 'providerName'
    | 'displayName'
    | 'maxContextSize'
    | 'autoCompact'
    | 'contextStrategy'
    | 'switchMode'
    | 'capabilities'
    | 'alwaysThinking'
    | 'supportEfforts'
    | 'preferredThinkingEffort'
    | 'overrides'
    | 'defaultEffort'
    | 'serviceTier'
    | 'nativeTools'
    | 'effectiveNativeTools'
    | 'nativeToolSources'
  >,
  record: ModelRecord,
  providerType?: string,
  provider?: Pick<ProviderConfig, 'baseUrl' | 'type' | 'env' | 'apiKey' | 'apiKeyEnv' | 'oauth' | 'nativeTools'>,
  precomputed?: PrecomputedProtocolModelFields,
): ModelCatalogItem {
  const effective = precomputed?.effective ?? effectiveModelConfig(record, providerType ?? model.providerType);
  const protocolSource =
    precomputed !== undefined && 'protocolSource' in precomputed
      ? precomputed.protocolSource
      : explainModelProtocol(record, providerOf(providerType ?? model.providerType))?.source;
  const bindingOrigins =
    precomputed?.bindingOrigins ?? modelBindingOriginFields(record, provider ?? providerOf(providerType ?? model.providerType));
  const effectiveCapabilities = modelCapabilityNames(model.capabilities);
  if (model.alwaysThinking) effectiveCapabilities.push('always_thinking');
  return {
    id: model.id,
    protocol: record.protocol,
    effective_protocol: model.protocol,
    protocol_source: protocolSource,
    ...bindingOrigins,
    provider_id: model.providerName,
    remote_id: model.name ?? model.id,
    display_name: model.displayName ?? model.name ?? model.id,
    max_context_size: model.maxContextSize,
    auto_compact: model.autoCompact,
    context_strategy: model.contextStrategy,
    switch_mode: model.switchMode,
    capabilities: effective.capabilities,
    effective_capabilities:
      effective.capabilities === undefined && effectiveCapabilities.length === 0
        ? undefined
        : effectiveCapabilities,
    support_efforts: model.supportEfforts === undefined ? undefined : [...model.supportEfforts],
    default_effort: model.preferredThinkingEffort ?? model.overrides?.defaultEffort ?? model.defaultEffort,
    service_tier: model.serviceTier,
    pricing_model: record.pricingModel,
    parameters: parametersToWire(record.parameters),
    behavior: modelBehaviorToWire(record.behavior),
    request_identity: requestIdentityToWire(record.requestIdentity),
    images: imagePolicyToWire(record.images),
    native_tools: redactNativeToolsForCatalog(model.nativeTools),
    effective_native_tools: redactNativeToolsForCatalog(model.effectiveNativeTools),
    native_tool_sources: model.effectiveNativeTools === undefined ? undefined : model.nativeToolSources,
    recipe: recipeReferenceOf(record.recipe),
    recipe_options: recipeReferenceOf(record.recipe) === undefined ? undefined : record.recipeOptions,
  };
}

export function toProtocolModelFallback(
  modelId: string,
  record: ModelRecord,
  providerType?: string,
  provider?: Pick<ProviderConfig, 'baseUrl' | 'type' | 'env' | 'apiKey' | 'apiKeyEnv' | 'oauth' | 'nativeTools'>,
  recipeSettings?: Record<string, unknown>,
): ModelCatalogItem {
  const effective = effectiveModelConfig(record, providerType);
  const explained = explainModelProtocol(record, providerOf(providerType));
  const remoteId = effective.name ?? effective.model ?? modelId;
  const resolvedNativeTools = resolveModelNativeToolsLayers(record, provider, recipeSettings);
  return {
    id: modelId,
    protocol: record.protocol,
    effective_protocol: explained?.protocol,
    protocol_source: explained?.source,
    ...modelBindingOriginFields(record, provider ?? providerOf(providerType)),
    provider_id: effective.provider ?? effective.providerId ?? '',
    remote_id: remoteId,
    display_name: effective.displayName ?? remoteId,
    max_context_size: effective.maxContextSize ?? 0,
    auto_compact: effective.autoCompact,
    context_strategy: effective.contextStrategy,
    switch_mode: effective.switchMode,
    capabilities: effective.capabilities,
    effective_capabilities: undefined,
    support_efforts: effective.supportEfforts,
    default_effort: effective.defaultEffort,
    service_tier: effective.serviceTier,
    pricing_model: record.pricingModel,
    parameters: parametersToWire(record.parameters),
    behavior: modelBehaviorToWire(record.behavior),
    request_identity: requestIdentityToWire(record.requestIdentity),
    images: imagePolicyToWire(record.images),
    native_tools: redactNativeToolsForCatalog(record.nativeTools),
    effective_native_tools: redactNativeToolsForCatalog(resolvedNativeTools.effective),
    native_tool_sources: resolvedNativeTools.effective === undefined ? undefined : resolvedNativeTools.sources,
    recipe: recipeReferenceOf(record.recipe),
    recipe_options: recipeReferenceOf(record.recipe) === undefined ? undefined : record.recipeOptions,
  };
}

/** Extracts legacy `request_params.tools` array entries for native tool resolution. */
export function legacyNativeToolsOf(
  requestParams: ModelRecord['requestParams'] | Record<string, unknown> | undefined,
): readonly Readonly<Record<string, unknown>>[] | undefined {
  const tools = requestParams?.['tools'];
  return Array.isArray(tools) ? (tools as readonly Readonly<Record<string, unknown>>[]) : undefined;
}

/** Resolves layered native tools across provider, stored model, overrides, and optional recipe settings. */
export function resolveModelNativeToolsLayers(
  record: ModelRecord,
  provider?: Pick<ProviderConfig, 'nativeTools'>,
  recipeSettings?: Record<string, unknown>,
): ResolvedNativeToolsResult {
  return resolveLayeredNativeTools({
    provider: provider?.nativeTools,
    model: record.nativeTools,
    modelLegacyTools: legacyNativeToolsOf(record.requestParams),
    overrides: record.overrides?.nativeTools,
    overridesLegacyTools: legacyNativeToolsOf(record.overrides?.requestParams),
    recipe: recipeSettings?.['nativeTools'] as NativeToolsConfig | undefined,
    recipeLegacyTools: legacyNativeToolsOf(recipeSettings?.['requestParams'] as ModelRecord['requestParams'] | undefined),
  });
}

/** Returns a redacted, schema-valid copy of native tools for ordinary catalog DTOs, omitting invalid configs. */
export function redactNativeToolsForCatalog(config: NativeToolsConfig | undefined): NativeToolsConfig | undefined {
  if (config === undefined || !nativeToolsConfigSchema.safeParse(config).success) return undefined;
  return redactNativeToolsConfig(config);
}

/** Recursively redacts native tool secrets in catalog DTO trees while preserving non-sensitive fields. */
export function redactNativeToolSecretsInTree(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => redactNativeToolSecretsInTree(entry));
  if (typeof value !== 'object' || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (
      (key === 'native_tools' || key === 'nativeTools') &&
      typeof entry === 'object' &&
      entry !== null &&
      !Array.isArray(entry)
    ) {
      out[key] = redactNativeToolsConfig(entry as NativeToolsConfig);
    } else {
      out[key] = redactNativeToolSecretsInTree(entry);
    }
  }
  return out;
}

function recipeReferenceOf(recipe: string | undefined): string | undefined {
  const value = recipe?.trim();
  return value === undefined || value === '' || value === 'off' ? undefined : value;
}

function providerOf(providerType: string | undefined): { readonly type: string } | undefined {
  return providerType === undefined ? undefined : { type: providerType };
}

export function modelBindingOriginFields(
  record: ModelRecord,
  provider?: Pick<ProviderConfig, 'baseUrl' | 'type' | 'env' | 'apiKey' | 'apiKeyEnv' | 'oauth'>,
): Pick<ModelCatalogItem, 'endpoint_source' | 'endpoint_env' | 'auth_source' | 'auth_env'> {
  const endpoint = explainModelEndpointOrigin(record, provider);
  const auth = explainModelAuthOrigin(record, provider);
  return {
    endpoint_source: endpoint.source,
    ...(endpoint.source === 'env' && endpoint.envName !== undefined ? { endpoint_env: endpoint.envName } : {}),
    auth_source: auth.source,
    ...(auth.source === 'env' && auth.envName !== undefined ? { auth_env: auth.envName } : {}),
  };
}

export function modelCapabilityNames(capabilities: ModelCapability): string[] {
  const out: string[] = [];
  if (capabilities.image_in) out.push('image_in');
  if (capabilities.video_in) out.push('video_in');
  if (capabilities.audio_in) out.push('audio_in');
  if (capabilities.thinking) out.push('thinking');
  if (capabilities.tool_use) out.push('tool_use');
  if (capabilities.dynamically_loaded_tools) out.push('dynamically_loaded_tools');
  return out;
}

export function toProtocolProvider(
  providerId: string,
  provider: ProviderConfig,
  models: Readonly<Record<string, ModelRecord>>,
  globalDefaultModel: string | undefined,
  credential: ProviderCredentialState,
  precomputedModels?: string[],
): ProviderCatalogItem {
  const providerModels = precomputedModels ?? modelIdsForProvider(models, providerId);
  const defaultModel =
    provider.defaultModel ?? globalDefaultForProvider(models, globalDefaultModel, providerId);
  const key = providerCredentialFields(providerId, provider);
  return {
    id: providerId,
    type: provider.type ?? 'openai',
    service: decisionProtocolForProviderType(provider.type) === undefined ? 'chat' : 'decision',
    decision_protocol: decisionProtocolForProviderType(provider.type),
    decision_endpoint: provider.decisionEndpoint,
    decision_capabilities: decisionCapabilitiesToWire(provider.decision),
    effective_base_url: explainModelEndpointOrigin({}, provider).baseUrl,
    base_url: provider.baseUrl,
    default_model: defaultModel,
    defaults: parametersToWire(provider.defaults),
    request_identity: requestIdentityToWire(provider.requestIdentity),
    request_compression: requestCompressionToWire(provider.requestCompression),
    responses_web_socket: responsesWebSocketToWire(provider.responsesWebSocket),
    anthropic_message_threads: anthropicMessageThreadsToWire(provider.anthropicMessageThreads),
    images: imagePolicyToWire(provider.images),
    native_tools: redactNativeToolsForCatalog(provider.nativeTools),
    api_key_env: key.api_key_env,
    has_api_key: credential.hasApiKey,
    status: credential.hasApiKey || credential.hasOAuthToken ? 'connected' : 'unconfigured',
    models: providerModels,
    model_source: provider.modelSource,
    custom_header_keys: provider.customHeaders === undefined ? undefined : Object.keys(provider.customHeaders),
    env_keys: provider.env === undefined ? undefined : Object.keys(provider.env),
    oauth: provider.oauth === undefined ? undefined : { storage: provider.oauth.storage, signed_in: credential.hasOAuthToken },
  };
}

function decisionCapabilitiesToWire(config: ProviderDecisionConfig | undefined): DecisionCapabilitiesWire | undefined {
  if (config === undefined) return undefined;
  const out: Record<string, { model?: string; endpoint?: string }> = {};
  for (const protocol of ['system_one', 'pair_score', 'openai_decisions'] as const) {
    const cap = config[protocol];
    if (cap === undefined) continue;
    out[protocol] = { model: cap.model, endpoint: cap.endpoint };
  }
  return Object.keys(out).length === 0 ? undefined : out as DecisionCapabilitiesWire;
}

function imagePolicyToWire(config: ImagePolicyConfig | undefined): z.infer<typeof imagePolicyWireSchema> | undefined {
  if (config === undefined) return undefined;
  return {
    accepted_types: config.acceptedTypes === undefined ? undefined : [...config.acceptedTypes],
    convert_unsupported: config.convertUnsupported,
  };
}

export function groupModelIdsByProvider(
  models: Readonly<Record<string, ModelRecord>>,
): ReadonlyMap<string, string[]> {
  const grouped = new Map<string, string[]>();
  for (const [modelId, record] of Object.entries(models)) {
    const providerId = record.provider;
    if (providerId === undefined) continue;
    let list = grouped.get(providerId);
    if (list === undefined) {
      list = [];
      grouped.set(providerId, list);
    }
    list.push(modelId);
  }
  return grouped;
}

export function modelIdsForProvider(
  models: Readonly<Record<string, ModelRecord>>,
  providerId: string,
): string[] {
  return Object.entries(models)
    .filter(([, record]) => record.provider === providerId)
    .map(([modelId]) => modelId);
}

export function globalDefaultForProvider(
  models: Readonly<Record<string, ModelRecord>>,
  globalDefaultModel: string | undefined,
  providerId: string,
): string | undefined {
  if (globalDefaultModel === undefined) return undefined;
  const record = models[globalDefaultModel];
  return record?.provider === providerId ? globalDefaultModel : undefined;
}

export interface ConnectionEndpoint {
  readonly providerName: string;
  readonly baseUrl?: string;
  readonly defaultModel?: string;
  readonly decisionEndpoint?: string;
  readonly protocol?: z.infer<typeof decisionProtocolSchema>;
  readonly headers: Readonly<Record<string, string>>;
  readonly authProvider: AuthProvider;
  readonly credentialSource: DecisionSourceStatus['credential_source'];
  readonly credentialEnv?: string;
}

export interface IModelCatalog {
  readonly _serviceBrand: undefined;

  get(id: string, recipeSettings?: Record<string, unknown>): Model;
  getRequester(id: string, recipeSettings?: Record<string, unknown>): ModelRequester;
  getConnectionRequester(providerId: string, modelName: string, maxContextSize: number): ModelRequester;
  getConnectionEndpoint(providerId: string, protocol?: DecisionProtocol): ConnectionEndpoint;
  inspect(id: string): ModelInspection;
  ping(id: string): Promise<ModelPingResult>;
  findByName(name: string): readonly string[];

  listModels(): Promise<readonly ModelCatalogItem[]>;
  listProviders(): Promise<readonly ProviderCatalogItem[]>;
  getProvider(providerId: string): Promise<ProviderCatalogItem>;
  setDefaultModel(modelId: string): Promise<SetDefaultModelResponse>;
}

export const IModelCatalog: ServiceIdentifier<IModelCatalog> =
  createDecorator<IModelCatalog>('modelResolver');
