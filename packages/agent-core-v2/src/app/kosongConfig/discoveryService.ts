import { createHash } from 'node:crypto';

import { decisionProtocolForProviderType, type ProbeProviderRequest, type ProbeProviderResponse } from '@kiki/protocol';
import {
  probeProviderModels,
  readCodexModelsCache,
  refreshProviderModels,
  type DiscoveredModel as OAuthDiscoveredModel,
  type ManagedKimiConfigShape,
  type ManagedKimiOAuthRef,
  type RefreshProviderHost,
  type RefreshResult,
} from '@kiki/oauth';
import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { Error2 } from '#/_base/errors/errors';
import { IOAuthService } from '#/app/auth/auth';
import { AuthErrors } from '#/app/auth/errors';
import { IAgentIdentity } from '#/app/agentIdentity/agentIdentity';
import { IConfigService } from '#/app/config/config';
import { IEventService } from '#/app/event/event';
import { ModelCatalogErrors } from '#/kosong/model/errors';
import { IModelService, type ModelRecord } from '#/kosong/model/model';
import {
  IProviderService,
  type ModelSource,
  type OAuthRef,
  type ProviderConfig,
} from '#/kosong/provider/provider';
import { getProviderDefinition } from '#/kosong/provider/providerDefinition';

import {
  DEFAULT_MODEL_SECTION,
  MODELS_SECTION,
  PROVIDERS_SECTION,
  THINKING_SECTION,
} from './configSection';
import {
  IProviderDiscoveryService,
  ModelCatalogChanged,
  type DiscoveredModel,
  type DiscoveredProviderModels,
  type ListDiscoveredModelsResponse,
  type RefreshProviderModelsOptions,
  type RefreshProviderModelsResponse,
} from './discovery';

interface StaticExclusion {
  readonly providers: Readonly<Record<string, ProviderConfig>>;
  readonly models: Readonly<Record<string, ModelRecord>>;
  readonly defaultModel?: string;
  readonly thinking?: ManagedKimiConfigShape['thinking'];
}

interface DiscoveryCacheEntry {
  readonly connection: string;
  readonly value: DiscoveredProviderModels;
}

const EMPTY_EXCLUSION: StaticExclusion = { providers: {}, models: {} };

export class ProviderDiscoveryService implements IProviderDiscoveryService {
  declare readonly _serviceBrand: undefined;

  private refreshChain: Promise<unknown> = Promise.resolve();
  private readonly discovered = new Map<string, DiscoveryCacheEntry>();

  constructor(
    @IProviderService private readonly providerService: IProviderService,
    @IConfigService private readonly config: IConfigService,
    @IOAuthService private readonly oauth: IOAuthService,
    @IEventService private readonly events: IEventService,
    @IAgentIdentity private readonly identity: IAgentIdentity,
    @IModelService private readonly modelService: IModelService,
  ) {}

  async listDiscoveredModels(): Promise<ListDiscoveredModelsResponse> {
    await this.config.ready;
    await this.modelService.ready;
    const providers = this.readUserConfigShape().providers;
    const configured = new Map<string, Set<string>>();
    for (const model of Object.values(this.modelService.list())) {
      const providerId = model.providerId ?? model.provider ?? this.providerService.getDefaultProvider();
      const remoteId = model.name ?? model.model;
      if (providerId === undefined || remoteId === undefined) continue;
      const ids = configured.get(providerId) ?? new Set<string>();
      ids.add(remoteId);
      configured.set(providerId, ids);
    }
    const items: DiscoveredProviderModels[] = [];
    for (const [id, entry] of this.discovered) {
      if (entry.connection !== connectionFingerprint(providers[id])) {
        this.discovered.delete(id);
        continue;
      }
      items.push({
        ...entry.value,
        models: entry.value.models.filter((model) => !configured.get(id)?.has(model.remote_id)),
      });
    }
    return structuredClone({ items });
  }

  async probeProviderModels(draft: ProbeProviderRequest): Promise<ProbeProviderResponse> {
    if (decisionProtocolForProviderType(draft.type) !== undefined) throw new Error2('config.invalid', 'Decision connections use the synthetic decision probe, not chat model discovery');
    await this.config.reload();
    const result = await probeProviderModels({ type: draft.type, baseUrl: draft.base_url, apiKey: draft.api_key });
    if (!result.ok) return result;
    return { ok: true, models: result.models, details: result.details.map(toDiscoveredModel) };
  }

  private customRegistrySource(provider: ProviderConfig): { readonly url: string; readonly apiKey: string } | undefined {
    const source = provider.source;
    if (source?.['kind'] !== 'apiJson' || typeof source['url'] !== 'string' || typeof source['apiKey'] !== 'string') return undefined;
    return { url: source['url'], apiKey: source['apiKey'] };
  }

  private isolateCustomRegistryTarget(
    config: ManagedKimiConfigShape,
    providerId: string,
  ): ManagedKimiConfigShape {
    const target = config.providers[providerId] as ProviderConfig | undefined;
    const targetSource = target === undefined ? undefined : this.customRegistrySource(target);
    if (targetSource === undefined) return config;
    const providers = Object.fromEntries(Object.entries(config.providers).map(([id, provider]) => {
      const source = this.customRegistrySource(provider as ProviderConfig);
      if (id === providerId || source?.url !== targetSource.url || source.apiKey.trim() === '') {
        return [id, provider];
      }
      return [id, {
        ...provider,
        source: { ...(provider as ProviderConfig).source, apiKey: '' },
      }];
    }));
    return { ...config, providers: providers as ManagedKimiConfigShape['providers'] };
  }

  refreshProviderModels(
    options: RefreshProviderModelsOptions = {},
  ): Promise<RefreshProviderModelsResponse> {
    const run = this.refreshChain.then(() => this.doRefreshProviderModels(options));
    this.refreshChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async doRefreshProviderModels(
    options: RefreshProviderModelsOptions,
  ): Promise<RefreshProviderModelsResponse> {
    await this.config.reload();
    if (options.providerId !== undefined) {
      const provider = this.providerService.get(options.providerId);
      if (provider === undefined) {
        throw new Error2(
          ModelCatalogErrors.codes.PROVIDER_NOT_FOUND,
          `provider ${options.providerId} does not exist`,
        );
      }
      if (this.effectiveModelSource(provider) === 'static') {
        this.discovered.delete(options.providerId);
        return (await this.discoverLocalCodexModels(options.providerId, provider)) ?? { changed: [], unchanged: [], failed: [] };
      }
    }

    const exclusion = this.computeStaticExclusion();
    const configured = this.readUserConfigShape(exclusion);
    const providerId = options.providerId;
    const scoped = providerId === undefined ? configured : this.isolateCustomRegistryTarget(configured, providerId);
    const connections = new Map(Object.entries(scoped.providers).map(([id, provider]) =>
      [id, connectionFingerprint(provider)]));
    const target = providerId === undefined ? undefined : scoped.providers[providerId];
    const initial = providerId !== undefined && target !== undefined && target['oauth'] === undefined && options.apiKey !== undefined
      ? {
          ...scoped,
          providers: {
            ...scoped.providers,
            [providerId]: { ...target, apiKey: options.apiKey },
          },
        }
      : scoped;
    const { outboundUserAgent } = await this.identity.resolved();
    const result = await refreshProviderModels(this.buildRefreshHost(exclusion, outboundUserAgent, initial), {
      scope: options.scope,
      providerId: options.providerId,
    });
    const attemptedAt = Date.now();
    for (const group of result.discovered ?? []) {
      const connection = connections.get(group.providerId);
      if (connection === undefined) continue;
      this.discovered.set(group.providerId, {
        connection,
        value: {
          provider_id: group.providerId,
          fetched_at: group.fetchedAt,
          attempted_at: attemptedAt,
          models: group.models.map(toDiscoveredModel),
        },
      });
    }
    for (const failure of result.failed) {
      const connection = connections.get(failure.provider);
      if (connection === undefined) continue;
      const previous = this.discovered.get(failure.provider);
      const value = previous?.connection === connection ? previous.value : undefined;
      this.discovered.set(failure.provider, {
        connection,
        value: {
          provider_id: failure.provider,
          fetched_at: value?.fetched_at ?? null,
          attempted_at: attemptedAt,
          failure_reason: failure.reason,
          models: value?.models ?? [],
        },
      });
    }
    const response = mapRefreshResult(result);
    if (result.discovered !== undefined) {
      const refreshedIds = new Set(result.discovered.map((group) => group.providerId));
      response.discovered = (await this.listDiscoveredModels()).items.filter((group) =>
        refreshedIds.has(group.provider_id));
    }
    if (response.changed.length > 0 || (response.discovered?.length ?? 0) > 0 || response.failed.length > 0) {
      this.events.publish(new ModelCatalogChanged({ payload: response }));
    }
    return response;
  }

  private async discoverLocalCodexModels(
    providerId: string,
    provider: ProviderConfig,
  ): Promise<RefreshProviderModelsResponse | undefined> {
    const source = provider.oauth?.source;
    if (source?.kind !== 'local_original' || source.provider !== 'openai-codex') return undefined;
    const attemptedAt = Date.now();
    const connection = connectionFingerprint(this.readUserConfigShape().providers[providerId]);
    let failure: string | undefined;
    try {
      const cache = await readCodexModelsCache(source.homeDir);
      if (cache === undefined) failure = 'No models_cache.json was found in the linked Codex home. Run Codex once, then refresh again.';
      else if (cache.models.length === 0) failure = 'The linked Codex home lists no visible models.';
      else {
        this.discovered.set(providerId, {
          connection,
          value: {
            provider_id: providerId,
            fetched_at: cache.fetchedAt,
            attempted_at: attemptedAt,
            source: 'local_codex_cache',
            models: cache.models.map(toDiscoveredModel),
          },
        });
      }
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    if (failure !== undefined) return { changed: [], unchanged: [], failed: [{ provider: providerId, reason: failure }] };
    const response: RefreshProviderModelsResponse = {
      changed: [],
      unchanged: [],
      failed: [],
      discovered: (await this.listDiscoveredModels()).items.filter((group) => group.provider_id === providerId),
    };
    this.events.publish(new ModelCatalogChanged({ payload: response }));
    return response;
  }

  private effectiveModelSource(provider: ProviderConfig): ModelSource | undefined {
    if (decisionProtocolForProviderType(provider.type) !== undefined) return 'static';
    return (
      provider.modelSource ??
      (provider.type === undefined ? undefined : getProviderDefinition(provider.type)?.modelSource)
    );
  }

  private computeStaticExclusion(): StaticExclusion {
    const providers =
      this.config.inspect<Record<string, ProviderConfig>>(PROVIDERS_SECTION).userValue ?? {};
    const staticIds = Object.entries(providers)
      .filter(([, provider]) => this.effectiveModelSource(provider) === 'static')
      .map(([id]) => id);
    if (staticIds.length === 0) return EMPTY_EXCLUSION;

    const excludedProviders: Record<string, ProviderConfig> = {};
    for (const id of staticIds) {
      const provider = providers[id];
      if (provider !== undefined) excludedProviders[id] = provider;
    }
    const models =
      this.config.inspect<Record<string, ModelRecord>>(MODELS_SECTION).userValue ?? {};
    const excludedModels: Record<string, ModelRecord> = {};
    for (const [modelId, record] of Object.entries(models)) {
      if (record.provider !== undefined && record.provider in excludedProviders) {
        excludedModels[modelId] = record;
      }
    }
    const defaultModel = this.config.inspect<string>(DEFAULT_MODEL_SECTION).userValue;
    const thinking = this.config.inspect<ManagedKimiConfigShape['thinking']>(
      THINKING_SECTION,
    ).userValue;
    return {
      providers: excludedProviders,
      models: excludedModels,
      defaultModel:
        defaultModel !== undefined && defaultModel in excludedModels ? defaultModel : undefined,
      thinking:
        defaultModel !== undefined && defaultModel in excludedModels ? thinking : undefined,
    };
  }

  private buildRefreshHost(
    exclusion: StaticExclusion,
    userAgent: string,
    initial: ManagedKimiConfigShape,
  ): RefreshProviderHost {
    return {
      getConfig: async () => structuredClone(initial),
      removeProvider: (providerId) => this.shapeWithoutProvider(providerId),
      setConfig: (patch) => this.applyRefreshPatch(patch, exclusion),
      resolveOAuthToken: (providerName, oauthRef) => this.resolveOAuthToken(providerName, oauthRef),
      userAgent,
    };
  }

  private readUserConfigShape(exclusion: StaticExclusion = EMPTY_EXCLUSION): ManagedKimiConfigShape {
    const providers =
      this.config.inspect<Record<string, ProviderConfig>>(PROVIDERS_SECTION).userValue ?? {};
    const models =
      this.config.inspect<Record<string, ModelRecord>>(MODELS_SECTION).userValue ?? {};
    const defaultModel = this.config.inspect<string>(DEFAULT_MODEL_SECTION).userValue;
    const thinking =
      this.config.inspect<ManagedKimiConfigShape['thinking']>(THINKING_SECTION).userValue;
    return {
      providers: withoutKeys(providers, exclusion.providers) as ManagedKimiConfigShape['providers'],
      models: withoutKeys(models, exclusion.models) as ManagedKimiConfigShape['models'],
      defaultModel,
      thinking: thinking === undefined ? undefined : { ...thinking },
    };
  }

  private shapeWithoutProvider(providerId: string): Promise<ManagedKimiConfigShape> {
    const current = this.readUserConfigShape();
    const providers = current.providers as Record<string, ProviderConfig>;
    const restProviders = Object.fromEntries(
      Object.entries(providers).filter(([id]) => id !== providerId),
    );
    const models = (current.models ?? {}) as Record<string, ModelRecord>;
    const restModels = Object.fromEntries(
      Object.entries(models).filter(([, record]) => record.provider !== providerId),
    );
    return Promise.resolve({
      ...current,
      providers: restProviders,
      models: restModels,
    } as ManagedKimiConfigShape);
  }

  private async applyRefreshPatch(
    patch: ManagedKimiConfigShape,
    exclusion: StaticExclusion,
  ): Promise<ManagedKimiConfigShape> {
    const userProviders =
      this.config.inspect<Record<string, ProviderConfig>>(PROVIDERS_SECTION).userValue ?? {};
    const userModels =
      this.config.inspect<Record<string, ModelRecord>>(MODELS_SECTION).userValue ?? {};
    const sections: Record<string, unknown> = {};
    if (patch.providers !== undefined) {
      sections[PROVIDERS_SECTION] = {
        ...exclusion.providers,
        ...patch.providers,
      };
    }
    if (patch.models !== undefined) {
      sections[MODELS_SECTION] = {
        ...exclusion.models,
        ...(patch.models as Record<string, ModelRecord>),
      };
    }
    const restoreDefault = exclusion.defaultModel !== undefined;
    if ('defaultModel' in patch) {
      sections[DEFAULT_MODEL_SECTION] = restoreDefault
        ? exclusion.defaultModel
        : patch.defaultModel;
    }
    if ('thinking' in patch) {
      sections[THINKING_SECTION] = restoreDefault ? exclusion.thinking : patch.thinking;
    }
    await this.config.replaceSections(sections);
    return {
      providers:
        patch.providers !== undefined
          ? ({ ...exclusion.providers, ...patch.providers } as ManagedKimiConfigShape['providers'])
          : (userProviders as ManagedKimiConfigShape['providers']),
      models:
        patch.models !== undefined
          ? ({ ...exclusion.models, ...patch.models } as ManagedKimiConfigShape['models'])
          : (userModels as ManagedKimiConfigShape['models']),
      defaultModel:
        'defaultModel' in patch
          ? restoreDefault
            ? exclusion.defaultModel
            : patch.defaultModel
          : this.config.inspect<string>(DEFAULT_MODEL_SECTION).userValue,
      thinking:
        'thinking' in patch
          ? restoreDefault
            ? exclusion.thinking
            : patch.thinking
          : this.config.inspect<ManagedKimiConfigShape['thinking']>(THINKING_SECTION).userValue,
    };
  }

  private async resolveOAuthToken(
    providerName: string,
    oauthRef?: ManagedKimiOAuthRef,
  ): Promise<string> {
    const tokenProvider = this.oauth.resolveTokenProvider(
      providerName,
      oauthRef as unknown as OAuthRef | undefined,
    );
    if (tokenProvider === undefined) {
      throw new Error2(AuthErrors.codes.AUTH_TOKEN_MISSING, 'OAuth token provider is not configured.', {
        details: { provider_id: providerName },
      });
    }
    return tokenProvider.getAccessToken();
  }
}

function toDiscoveredModel(model: OAuthDiscoveredModel): DiscoveredModel {
  return {
    remote_id: model.remoteId,
    display_name: model.displayName,
    max_context_size: model.maxContextSize,
    max_output_size: model.maxOutputSize,
    default_effort: model.defaultEffort,
    capabilities: model.capabilities === undefined ? undefined : [...model.capabilities],
    support_efforts: model.supportEfforts === undefined ? undefined : [...model.supportEfforts],
  };
}

function connectionFingerprint(provider: ManagedKimiConfigShape['providers'][string] | undefined): string {
  if (provider === undefined) return '';
  return createHash('sha256').update(JSON.stringify({
    type: provider.type,
    baseUrl: provider.baseUrl,
    apiKey: provider.apiKey,
    apiKeyEnv: provider['apiKeyEnv'],
    env: provider['env'],
    customHeaders: provider['customHeaders'],
    oauth: provider.oauth,
    source: provider['source'],
    modelSource: provider['modelSource'],
  })).digest('hex');
}

function withoutKeys<T>(
  record: Readonly<Record<string, T>>,
  excluded: Readonly<Record<string, unknown>>,
): Record<string, T> {
  if (Object.keys(excluded).length === 0) return { ...record };
  return Object.fromEntries(Object.entries(record).filter(([key]) => !(key in excluded)));
}

function mapRefreshResult(result: RefreshResult): RefreshProviderModelsResponse {
  return {
    changed: result.changed.map((change) => ({
      provider_id: change.providerId,
      provider_name: change.providerName,
      added: change.added,
      removed: change.removed,
    })),
    unchanged: [...result.unchanged],
    failed: result.failed.map((failure) => ({
      provider: failure.provider,
      reason: failure.reason,
    })),
  };
}

registerScopedService(
  LifecycleScope.App,
  IProviderDiscoveryService,
  ProviderDiscoveryService,
  ScopeActivation.OnScopeCreated,
  'kosongConfig',
);
