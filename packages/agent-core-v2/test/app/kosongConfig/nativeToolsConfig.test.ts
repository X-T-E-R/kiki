import '#/app/requestGovernance/requestGovernanceService';
import '#/app/config/configService';
import '#/app/kosongConfig/kosongConfigService';
import '#/app/kosongConfig/modelCatalogMutationService';
import '#/kosong/model/modelService';
import '#/kosong/provider/providerService';
import '#/kosong/provider/protocolAdapterRegistry';
import '#/kosong/provider/bases/anthropic/index';
import '#/kosong/provider/bases/google-genai/index';
import '#/kosong/provider/bases/openai/index';
import '#/kosong/provider/providers/kimi/kimi.contrib';
import '#/kosong/provider/providers/standard.contrib';

import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createModelResponseSchema,
  createProviderResponseSchema,
  getModelResponseSchema,
  getProviderResponseSchema,
  listModelsResponseSchema,
  listProvidersResponseSchema,
  modelCatalogItemSchema as protocolModelCatalogItemSchema,
  patchProviderResponseSchema,
  providerCatalogItemSchema as protocolProviderCatalogItemSchema,
  type ModelEntity,
  type NativeToolsConfig,
  type ResolvedRecipe,
} from '@kiki/protocol';

import { Event } from '#/_base/event';
import { createScopedTestHost, type ScopedTestHost } from '#/_base/di/test';
import { ILogService } from '#/_base/log/log';
import { IOAuthService } from '#/app/auth/auth';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IConfigService } from '#/app/config/config';
import { IKosongConfigService } from '#/app/kosongConfig/kosongConfig';
import { IModelCatalogMutationService } from '#/app/kosongConfig/modelCatalogMutation';
import { IModelPromptReader } from '#/app/kosongConfig/modelPromptReader';
import {
  MODELS_SECTION,
  PROVIDERS_SECTION,
  ModelsSectionSchema,
  ProvidersSectionSchema,
  modelsFromToml,
  modelsToToml,
  providersFromToml,
  providersToToml,
} from '#/app/kosongConfig/configSection';
import { HostRequestHeadersAdapter } from '#/app/kosongConfig/hostRequestHeadersAdapter';
import { RecipeModelSettingsSchema, recipeModelLeaves } from '#/app/recipes/recipeModelSettings';
import { composeRecipeLayers } from '#/app/recipes/recipeOverlay';
import { IRecipeService } from '#/app/recipes/recipes';
import { IModelCatalog } from '#/kosong/model/catalog';
import {
  modelCatalogItemSchema as coreModelCatalogItemSchema,
  providerCatalogItemSchema as coreProviderCatalogItemSchema,
  toProtocolModel,
} from '#/kosong/model/catalog';
import '#/kosong/model/catalogService';
import { IModelOAuthTokens } from '#/kosong/model/modelOAuth';
import { effectiveModelConfig } from '#/kosong/model/modelAuth';
import { applyModelSettings, mergeModelSettings } from '#/kosong/model/modelSettings';
import type { ModelRecord, ModelsSection } from '#/kosong/model/model';
import { IHostRequestHeaders } from '#/kosong/model/hostRequestHeaders';
import { IAtomicTomlDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { TomlAtomicDocumentStore } from '#/persistence/backends/node-fs/atomicDocumentStore';
import { InMemoryStorageService } from '#/persistence/backends/memory/inMemoryStorageService';
import { IFileSystemStorageService } from '#/persistence/interface/storage';

import { stubLog } from '../../_base/log/stubs';
import { stubBootstrap } from '../bootstrap/stubs';
import { stubAgentIdentity } from '../agentIdentity/stubs';
import { stubModelOAuthTokens, stubOAuthService } from '../../kosong/stubs';

const HOST_HEADERS = { 'User-Agent': 'native-tools-test/1.0' };

function hostHeadersPort(): IHostRequestHeaders {
  return new HostRequestHeadersAdapter(
    stubBootstrap('/tmp/native-tools-home', {}, { requestHeaders: HOST_HEADERS }),
    stubAgentIdentity({ hostRequestHeaders: HOST_HEADERS }),
  );
}

function recipeOrigin(id: string) {
  return { source: 'user' as const, manifest_id: id, version: '1.0.0' };
}

function makeResolvedRecipe(id: string, model: Record<string, unknown>): ResolvedRecipe {
  return {
    revision: `revision-${id}`,
    name: id,
    branches: { main: { fields: {} }, sub: { fields: {} }, independent: { fields: {} } },
    dependencies: [],
    origins: [],
    model,
    model_origins: Object.fromEntries(recipeModelLeaves(model).map((key) => [key, recipeOrigin(id)])),
  };
}

interface Rig {
  host: ScopedTestHost;
  config: IConfigService;
  catalog: IModelCatalog;
  mutations: IModelCatalogMutationService;
  storage: InMemoryStorageService;
  store: TomlAtomicDocumentStore;
  readToml: () => Promise<string>;
  dispose: () => Promise<void>;
}

const rigs: Rig[] = [];

afterEach(async () => {
  while (rigs.length > 0) {
    await rigs.pop()!.dispose();
  }
  vi.restoreAllMocks();
});

async function createRig(
  initialToml?: string,
  recipeModels: Record<string, Record<string, unknown>> = {},
  sharedStorage?: InMemoryStorageService,
): Promise<Rig> {
  const storage = sharedStorage ?? new InMemoryStorageService();
  const store = new TomlAtomicDocumentStore(storage);
  if (sharedStorage === undefined && initialToml !== undefined) {
    await store.setText('', 'config.toml', initialToml);
  }
  const recipeService = {
    onDidChange: Event.None,
    resolve: vi.fn(async (ref: string) => {
      if (ref === 'broken-recipe') throw new Error('recipe package missing');
      return makeResolvedRecipe(ref, recipeModels[ref] ?? {});
    }),
  } as unknown as IRecipeService;

  const promptReader: IModelPromptReader = {
    _serviceBrand: undefined,
    read: async (_slot, refs) => refs.map((path) => ({ path, text: '' })),
  };
  const host = createScopedTestHost([
    [IFileSystemStorageService, storage],
    [IAtomicTomlDocumentStore, store],
    [ILogService, stubLog()],
    [IBootstrapService, stubBootstrap('/tmp/native-tools-home')],
    [IModelOAuthTokens, stubModelOAuthTokens()],
    [IOAuthService, stubOAuthService()],
    [IHostRequestHeaders, hostHeadersPort()],
    [IRecipeService, recipeService],
    [IModelPromptReader, promptReader],
  ]);
  const config = host.app.accessor.get(IConfigService);
  await config.ready;
  await host.app.accessor.get(IKosongConfigService).ready;
  const rig: Rig = {
    host,
    config,
    catalog: host.app.accessor.get(IModelCatalog),
    mutations: host.app.accessor.get(IModelCatalogMutationService),
    storage,
    store,
    readToml: async () => (await store.getText('', 'config.toml')) ?? '',
    dispose: async () => {
      await host.dispose();
    },
  };
  rigs.push(rig);
  return rig;
}

const RICH_ANTHROPIC = [
  { type: 'web_search_20250305', max_uses: 6, allowed_domains: ['example.com', 'docs.example.com'] },
  { type: 'vendor_search_2099', custom_snake: { inner_key: 'kept' }, camelInner: true },
];

const RICH_GOOGLE = [
  { googleSearch: { timeRangeFilter: { startTime: '2026-01-01T00:00:00Z' } } },
  { urlContext: {}, enterpriseSearch: { allowed_domains: ['corp.example.test'] } },
];

const RICH_OPENAI_SLOT = {
  tools: [
    { type: 'web_search_preview', search_context_size: 'low' },
    { type: 'mcp', server_label: 'docs', allowed_tools: ['search_docs'], require_approval: 'never' },
  ],
  headers: { 'x-vendor-tag': 'header-value' },
  include: ['web_search_call.action.sources'],
  category: 'web' as const,
  local_policy: 'coexist' as const,
  conflict_names: ['WebSearch', 'VendorSearch'],
  replay_scope_headers: ['x-openai-scope'],
};

describe('native tools TOML section codecs', () => {
  it('round-trips provider, model and override native_tools verbatim through real TOML text', () => {
    const tomlText = [
      '[providers.gw]',
      'type = "openai"',
      'api_key = "sk-test"',
      '',
      '[providers.gw.native_tools]',
      'replay_scope_headers = ["x-cpr-replay-scope", "x-tenant"]',
      '',
      '[[providers.gw.native_tools.anthropic]]',
      'type = "web_search_20250305"',
      'max_uses = 6',
      'allowed_domains = ["example.com"]',
      '',
      '[models."m1"]',
      'provider = "gw"',
      'model = "remote-model"',
      'max_context_size = 128000',
      '',
      '[models."m1".native_tools."google-genai"]',
      'tools = [ { googleSearch = {} }, { enterpriseSearch = { allowed_domains = ["corp.test"], max_uses = 2 } } ]',
      'local_policy = "skip_when_client_tools_present"',
      'headers = { "x-goog-header" = "abc" }',
      '',
      '[models."m1".overrides.native_tools]',
      'anthropic = [ { type = "web_search_20250305", max_uses = 3, blocked_domains = ["bad.test"] } ]',
      'openai_responses = [ { type = "custom_tool_x", custom_snake = { inner_key = "v" } } ]',
      '',
    ].join('\n');

    const parsedToml = parseToml(tomlText) as Record<string, unknown>;
    const rawModels = parsedToml['models'] as Record<string, unknown>;
    const rawProviders = parsedToml['providers'] as Record<string, unknown>;
    expect(rawModels['m1']).toHaveProperty('native_tools');
    expect(rawModels['m1']).not.toHaveProperty('nativeTools');
    expect(rawProviders['gw']).toHaveProperty('native_tools');

    const models = ModelsSectionSchema.parse(modelsFromToml(rawModels));
    const providers = ProvidersSectionSchema.parse(providersFromToml(rawProviders));

    const expectedModelNative: NativeToolsConfig = {
      'google-genai': {
        tools: [
          { googleSearch: {} },
          { enterpriseSearch: { allowed_domains: ['corp.test'], max_uses: 2 } },
        ],
        local_policy: 'skip_when_client_tools_present',
        headers: { 'x-goog-header': 'abc' },
      },
    };
    expect(models['m1']?.nativeTools).toEqual(expectedModelNative);
    expect(models['m1']?.overrides?.nativeTools).toEqual({
      anthropic: [{ type: 'web_search_20250305', max_uses: 3, blocked_domains: ['bad.test'] }],
      openai_responses: [{ type: 'custom_tool_x', custom_snake: { inner_key: 'v' } }],
    });
    expect(providers['gw']?.nativeTools).toEqual({
      anthropic: [{ type: 'web_search_20250305', max_uses: 6, allowed_domains: ['example.com'] }],
      replay_scope_headers: ['x-cpr-replay-scope', 'x-tenant'],
    });

    const modelsTomlAgain = modelsToToml(models, rawModels) as Record<string, unknown>;
    const providersTomlAgain = providersToToml(providers, rawProviders) as Record<string, unknown>;
    const reSerialized = stringifyToml({ models: modelsTomlAgain, providers: providersTomlAgain });
    const reparsed = parseToml(reSerialized) as Record<string, unknown>;
    const modelsAgain = ModelsSectionSchema.parse(modelsFromToml(reparsed['models']))['m1'];
    const providersAgain = ProvidersSectionSchema.parse(providersFromToml(reparsed['providers']))['gw'];

    expect(modelsAgain?.nativeTools).toEqual(expectedModelNative);
    expect(modelsAgain?.overrides?.nativeTools).toEqual(models['m1']?.overrides?.nativeTools);
    expect(providersAgain?.nativeTools).toEqual(providers['gw']?.nativeTools);
    const googleSlot = modelsAgain?.nativeTools?.['google-genai'];
    expect(Array.isArray(googleSlot)).toBe(false);
    if (googleSlot !== undefined && !Array.isArray(googleSlot)) {
      expect(googleSlot.tools[1]).toHaveProperty('enterpriseSearch');
      expect(googleSlot.tools[0]).toEqual({ googleSearch: {} });
    }
  });
});

describe('native tools slot merging and recipe leaves', () => {
  it('merges nativeTools per slot atomically without deep-merging slot objects or swallowing sibling slots', () => {
    const parent: NativeToolsConfig = {
      openai_responses: { tools: [{ type: 'web_search' }], headers: { 'x-parent': '1' }, local_policy: 'replace' },
      anthropic: RICH_ANTHROPIC,
      'google-genai': RICH_GOOGLE,
      replay_scope_headers: ['x-parent-scope'],
    };
    const child: NativeToolsConfig = {
      openai_responses: { tools: [{ type: 'file_search' }] },
      replay_scope_headers: ['x-child-scope'],
    };
    const merged = mergeModelSettings({ nativeTools: parent }, { nativeTools: child }) as { nativeTools: NativeToolsConfig };
    expect(merged.nativeTools.openai_responses).toEqual({ tools: [{ type: 'file_search' }] });
    expect(merged.nativeTools.anthropic).toEqual(RICH_ANTHROPIC);
    expect(merged.nativeTools['google-genai']).toEqual(RICH_GOOGLE);
    expect(merged.nativeTools.replay_scope_headers).toEqual(['x-child-scope']);

    const record: ModelRecord = { provider: 'gw', model: 'm', nativeTools: parent };
    const applied = applyModelSettings(record, { nativeTools: { anthropic: [] } });
    expect(applied.nativeTools?.anthropic).toEqual([]);
    expect(applied.nativeTools?.openai_responses).toEqual(parent.openai_responses);
    expect(() => applyModelSettings(record, { nativeTools: { anthropic: [] }, baseUrl: 'https://evil.test' })).toThrow(/connection fields/i);

    const withOverrides: ModelRecord = {
      ...record,
      overrides: {
        nativeTools: {
          anthropic: [{ type: 'code_execution_20250825', unknown_anthropic_opt: { enabled: true } }],
        },
      },
    };
    const effective = effectiveModelConfig(withOverrides);
    expect(effective.nativeTools?.anthropic).toEqual([
      { type: 'code_execution_20250825', unknown_anthropic_opt: { enabled: true } },
    ]);
    expect(effective.nativeTools?.openai_responses).toEqual(parent.openai_responses);
    expect(effective.nativeTools?.['google-genai']).toEqual(RICH_GOOGLE);

    const explicitDisable = effectiveModelConfig({
      ...record,
      overrides: { nativeTools: { openai_responses: [] } },
    });
    expect(explicitDisable.nativeTools?.openai_responses).toEqual([]);
    expect(explicitDisable.nativeTools?.anthropic).toEqual(RICH_ANTHROPIC);
  });

  it('allows nativeTools in RecipeModelSettingsSchema and treats each protocol slot as an atomic leaf', () => {
    const recipeModel = {
      nativeTools: {
        openai_responses: [{ type: 'web_search' }],
        anthropic: { tools: [{ type: 'web_search_20250305' }], headers: { 'x-h': 'v' } },
        'google-genai': RICH_GOOGLE,
        replay_scope_headers: ['x-r'],
      },
      parameters: { temperature: 0.4 },
    };
    const parsed = RecipeModelSettingsSchema.parse(recipeModel);
    expect(parsed.nativeTools).toEqual(recipeModel.nativeTools);

    const leaves = recipeModelLeaves(parsed as Record<string, unknown>);
    expect(leaves.toSorted()).toEqual([
      'nativeTools.anthropic',
      'nativeTools.google-genai',
      'nativeTools.openai_responses',
      'nativeTools.replay_scope_headers',
      'parameters.temperature',
    ]);
    expect(recipeModelLeaves({ anthropic: { tools: [] } }, 'nativeTools')).toEqual(['nativeTools.anthropic']);

    const baseResolved = makeResolvedRecipe('r-base', {
      nativeTools: {
        anthropic: [{ type: 'web_search_20250305' }],
        openai_responses: [{ type: 'web_search' }],
      },
    });
    const composedKeep = composeRecipeLayers(
      [{ surface: 'model', installation_id: 'inst-1', resolved: baseResolved }],
      { nativeTools: { openai_responses: { tools: [{ type: 'file_search' }] } } },
    )!;
    expect(composedKeep.model['nativeTools']).toEqual({
      anthropic: [{ type: 'web_search_20250305' }],
      openai_responses: [{ type: 'web_search' }],
    });
    expect(composedKeep.model_origins['nativeTools.openai_responses']).toEqual(recipeOrigin('r-base'));
    expect(composedKeep.model_origins['nativeTools.anthropic']).toEqual(recipeOrigin('r-base'));

    const composedOverrideSlotObject = composeRecipeLayers(
      [{ surface: 'model', installation_id: 'inst-1', resolved: baseResolved }],
      { nativeTools: { anthropic: { tools: [{ type: 'web_fetch_20250910' }], headers: { 'x-o': '1' } } } },
    )!;
    expect((composedOverrideSlotObject.model['nativeTools'] as NativeToolsConfig | undefined)?.anthropic).toEqual([{ type: 'web_search_20250305' }]);
    expect(composedOverrideSlotObject.model_origins['nativeTools.anthropic']).toEqual(recipeOrigin('r-base'));
  });
});

const INTEGRATION_TOML = [
  '[providers.gw]',
  'type = "openai_responses"',
  'api_key = "sk-test"',
  'base_url = "https://gw.example.test/v1"',
  '',
  '[providers.gw.native_tools]',
  'openai_responses = [ { type = "web_search_preview", search_context_size = "low" } ]',
  'anthropic = [ { type = "web_search_20250305", max_uses = 4 } ]',
  'replay_scope_headers = ["x-provider-scope"]',
  '',
  '[models.layered]',
  'provider = "gw"',
  'model = "vendor-model-x"',
  'max_context_size = 200000',
  '',
  '[models.layered.native_tools]',
  'openai_responses = [ { type = "web_search", allowed_domains = ["model.example.test"] } ]',
  '',
  '[models.layered.overrides.native_tools."google-genai"]',
  'tools = [ { googleSearch = {} } ]',
  'local_policy = "replace"',
  '',
  '[models.layered_legacy]',
  'provider = "gw"',
  'model = "legacy-remote"',
  'max_context_size = 100000',
  'request_params = { tools = [ { type = "web_search", max_uses = 2, user_location = { type = "approximate" } } ] }',
  '',
  '[models.layered_legacy_explicit]',
  'provider = "gw"',
  'model = "legacy-explicit-remote"',
  'max_context_size = 100000',
  'request_params = { tools = [ { type = "web_search", max_uses = 2 } ] }',
  '',
  '[models.layered_legacy_explicit.native_tools]',
  'openai_responses = []',
  '',
].join('\n');

describe('layered native tools in ModelCatalog and ModelCatalogMutationService', () => {
  it('resolves exact provider/model/overrides/recipe precedence and sources across Model, listModels and listProviders', async () => {
    const rig = await createRig(INTEGRATION_TOML, {
      'recipe-a': {
        nativeTools: {
          anthropic: [{ type: 'web_fetch_20250910', custom_field: { snake_key: 1 } }],
          replay_scope_headers: ['x-recipe-scope'],
        },
      },
    });

    const providerItem = await rig.catalog.getProvider('gw');
    expect(providerItem.native_tools).toEqual({
      openai_responses: [{ type: 'web_search_preview', search_context_size: 'low' }],
      anthropic: [{ type: 'web_search_20250305', max_uses: 4 }],
      replay_scope_headers: ['x-provider-scope'],
    });
    expect(protocolProviderCatalogItemSchema.parse(providerItem).native_tools).toEqual(providerItem.native_tools);
    expect(coreProviderCatalogItemSchema.parse(providerItem).native_tools).toEqual(providerItem.native_tools);
    const listedProviders = await rig.catalog.listProviders();
    expect(listProvidersResponseSchema.parse({ items: listedProviders }).items[0]?.native_tools).toEqual(providerItem.native_tools);

    const baseModel = rig.catalog.get('layered');
    expect(baseModel.nativeTools).toEqual({
      openai_responses: [{ type: 'web_search', allowed_domains: ['model.example.test'] }],
    });
    expect(baseModel.providerNativeTools).toEqual(providerItem.native_tools);
    expect(baseModel.effectiveNativeTools).toEqual({
      openai_responses: [{ type: 'web_search', allowed_domains: ['model.example.test'] }],
      anthropic: [{ type: 'web_search_20250305', max_uses: 4 }],
      'google-genai': {
        tools: [{ googleSearch: {} }],
        local_policy: 'replace',
      },
      replay_scope_headers: ['x-provider-scope'],
    });
    expect(baseModel.nativeToolSources).toEqual({
      openai_responses: 'model',
      anthropic: 'provider',
      'google-genai': 'override',
    });

    const recipeSettings = {
      nativeTools: {
        anthropic: [{ type: 'web_fetch_20250910', custom_field: { snake_key: 1 } }],
        replay_scope_headers: ['x-recipe-scope'],
      },
    };
    const recipeModel = rig.catalog.get('layered', recipeSettings);
    expect(recipeModel.nativeTools).toEqual({
      openai_responses: [{ type: 'web_search', allowed_domains: ['model.example.test'] }],
      anthropic: [{ type: 'web_fetch_20250910', custom_field: { snake_key: 1 } }],
      replay_scope_headers: ['x-recipe-scope'],
    });
    expect(recipeModel.effectiveNativeTools?.openai_responses).toEqual([{ type: 'web_search', allowed_domains: ['model.example.test'] }]);
    expect(recipeModel.effectiveNativeTools?.anthropic).toEqual([{ type: 'web_fetch_20250910', custom_field: { snake_key: 1 } }]);
    expect(recipeModel.effectiveNativeTools?.['google-genai']).toEqual({ tools: [{ googleSearch: {} }], local_policy: 'replace' });
    expect(recipeModel.effectiveNativeTools?.replay_scope_headers).toEqual(['x-recipe-scope']);
    expect(recipeModel.nativeToolSources).toEqual({
      openai_responses: 'model',
      anthropic: 'recipe',
      'google-genai': 'override',
    });

    const listed = await rig.catalog.listModels();
    const listItem = listed.find((item) => item.id === 'layered')!;
    expect(listItem.native_tools).toEqual(baseModel.nativeTools);
    expect(listItem.effective_native_tools).toEqual(baseModel.effectiveNativeTools);
    expect(listItem.native_tool_sources).toEqual(baseModel.nativeToolSources);
    expect(protocolModelCatalogItemSchema.parse(listItem).native_tools).toEqual(listItem.native_tools);
    expect(protocolModelCatalogItemSchema.parse(listItem).effective_native_tools).toEqual(listItem.effective_native_tools);
    expect(coreModelCatalogItemSchema.parse(listItem).native_tool_sources).toEqual(listItem.native_tool_sources);
    expect(listModelsResponseSchema.parse({ items: listed }).items.length).toBe(listed.length);

    const record = (rig.config.get<ModelsSection>(MODELS_SECTION))['layered']!;
    expect(toProtocolModel(baseModel, record, 'openai_responses').native_tool_sources).toEqual(listItem.native_tool_sources);
    expect(listItem.native_tool_sources).toEqual({ openai_responses: 'model', anthropic: 'provider', 'google-genai': 'override' });
  });

  it('normalizes legacy request_params.tools with legacy_request_params source unless same-layer native_tools overrides it', async () => {
    const rig = await createRig(INTEGRATION_TOML);

    const legacy = rig.catalog.get('layered_legacy');
    expect(legacy.effectiveNativeTools?.openai_responses).toEqual([
      { type: 'web_search', max_uses: 2, user_location: { type: 'approximate' } },
    ]);
    expect(legacy.nativeToolSources).toEqual({
      openai_responses: 'legacy_request_params',
      anthropic: 'provider',
      'google-genai': 'none',
    });

    const explicitEmpty = rig.catalog.get('layered_legacy_explicit');
    expect(explicitEmpty.effectiveNativeTools?.openai_responses).toEqual([]);
    expect(explicitEmpty.nativeToolSources?.openai_responses).toBe('model');
    expect(explicitEmpty.nativeToolSources?.anthropic).toBe('provider');

    const explicitValue = await rig.mutations.createModel({
      provider_id: 'gw',
      remote_id: 'explicit-remote-2',
      id: 'explicit-model-2',
      native_tools: { openai_responses: [{ type: 'custom_search_3000', vendor_flag: true }] },
    });
    await rig.mutations.updateModel('explicit-model-2', {
      request_params: { tools: [{ type: 'web_search' }] },
    });
    const explicitRead = await rig.mutations.readModel('explicit-model-2');
    expect(explicitRead.native_tool_sources?.openai_responses).toBe('model');
    expect(explicitRead.effective_native_tools?.openai_responses).toEqual([{ type: 'custom_search_3000', vendor_flag: true }]);
    expect(explicitValue.native_tools?.openai_responses).toEqual([{ type: 'custom_search_3000', vendor_flag: true }]);
  });

  it('persists provider, nested model and standalone create native_tools verbatim and survives cold TOML reload', async () => {
    const rig = await createRig('[providers.base]\ntype = "openai_responses"\nbase_url = "https://base.example.test/v1"\n');
    const createdProvider = await rig.mutations.createProvider({
      id: 'gw2',
      type: 'openai_responses',
      base_url: 'https://gw2.example.test/v1',
      native_tools: {
        'google-genai': RICH_GOOGLE,
        anthropic: RICH_ANTHROPIC,
      },
      models: [
        {
          remote_id: 'm-resp',
          max_context_size: 128000,
          native_tools: { openai_responses: RICH_OPENAI_SLOT },
        },
      ],
    });
    expect(getProviderResponseSchema.parse(createdProvider).native_tools).toEqual({
      'google-genai': RICH_GOOGLE,
      anthropic: RICH_ANTHROPIC,
    });

    const nestedEntity = await rig.mutations.readModel('gw2/m-resp');
    expect(getModelResponseSchema.parse(nestedEntity)).toMatchObject({ id: 'gw2/m-resp' });
    expect(nestedEntity.native_tools).toEqual({ openai_responses: RICH_OPENAI_SLOT });
    expect(nestedEntity.provider_native_tools).toEqual({ 'google-genai': RICH_GOOGLE, anthropic: RICH_ANTHROPIC });
    expect(nestedEntity.effective_native_tools).toEqual({
      openai_responses: RICH_OPENAI_SLOT,
      anthropic: RICH_ANTHROPIC,
      'google-genai': RICH_GOOGLE,
    });
    expect(nestedEntity.native_tool_sources).toEqual({
      openai_responses: 'model',
      anthropic: 'provider',
      'google-genai': 'provider',
    });

    const tomlBefore = await rig.readToml();
    expect(tomlBefore).toContain('googleSearch');
    expect(tomlBefore).not.toContain('google_search');
    expect(tomlBefore).toContain('allowed_domains');
    expect(tomlBefore).toContain('max_uses');
    expect(tomlBefore).toContain('local_policy');

    await rig.dispose();
    rigs.splice(rigs.indexOf(rig), 1);
    const cold = await createRig(undefined, {}, rig.storage);
    const coldProvider = await cold.mutations.readProvider('gw2');
    expect(getProviderResponseSchema.parse(coldProvider).native_tools).toEqual(createdProvider.native_tools);
    const coldModel = await cold.mutations.readModel('gw2/m-resp');
    expect(coldModel.native_tools).toEqual({ openai_responses: RICH_OPENAI_SLOT });
    expect(coldModel.provider_native_tools).toEqual(createdProvider.native_tools);
    expect(coldModel.native_tool_sources).toEqual(nestedEntity.native_tool_sources);
    const coldCatalogModel = cold.catalog.get('gw2/m-resp');
    expect(coldCatalogModel.providerNativeTools).toEqual(createdProvider.native_tools);
    expect(coldCatalogModel.effectiveNativeTools).toEqual(coldModel.effective_native_tools);
    expect(coldCatalogModel.nativeToolSources).toEqual(nestedEntity.native_tool_sources);

    const liveListed = await cold.catalog.listModels();
    const listedRow = liveListed.find((item) => item.id === 'gw2/m-resp')!;
    expect(listedRow.native_tools).toEqual(coldModel.native_tools);
    expect(listedRow.effective_native_tools).toEqual(coldModel.effective_native_tools);
    expect(listedRow.native_tool_sources).toEqual(coldModel.native_tool_sources);

    const createdStandalone = await cold.mutations.createModel({
      id: 'standalone-m',
      provider_id: 'gw2',
      remote_id: 'remote-standalone',
      native_tools: { anthropic: [] },
    });
    expect(createModelResponseSchema.parse(createdStandalone).native_tools).toEqual({ anthropic: [] });
    expect(createdStandalone.effective_native_tools?.anthropic).toEqual([]);
    expect(createdStandalone.native_tool_sources?.anthropic).toBe('model');
  });

  it('applies sparse per-slot model PATCH null/arrays, restores inheritance, clears all slots, and keeps overrides verbatim', async () => {
    const toml = [
      '[providers.gw]',
      'type = "openai_responses"',
      'api_key = "sk-test"',
      '',
      '[providers.gw.native_tools]',
      'openai_responses = [ { type = "web_search_preview" } ]',
      '',
      '[models.m1]',
      'provider = "gw"',
      'model = "m1-remote"',
      'max_context_size = 100000',
      '',
      '[models.m1.native_tools]',
      'openai_responses = [ { type = "file_search", max_uses = 1 } ]',
      'anthropic = [ { type = "web_search_20250305", max_uses = 3 } ]',
      'google-genai = [ { googleSearch = {} } ]',
      '',
    ].join('\n');
    const rig = await createRig(toml);

    const initial = await rig.mutations.readModel('m1');
    expect(initial.native_tools?.openai_responses).toEqual([{ type: 'file_search', max_uses: 1 }]);
    expect(initial.native_tool_sources).toEqual({ openai_responses: 'model', anthropic: 'model', 'google-genai': 'model' });

    const replacedAnthropic = [{ type: 'web_search_20250305', max_uses: 11, allowed_domains: ['patched.example.test'] }];
    const sparse = await rig.mutations.updateModel('m1', {
      base_revision: initial.revision,
      native_tools: { openai_responses: null, anthropic: replacedAnthropic },
    });
    expect(getModelResponseSchema.parse(sparse).native_tools).toEqual({
      anthropic: replacedAnthropic,
      'google-genai': [{ googleSearch: {} }],
    });
    expect(sparse.native_tools?.openai_responses).toBeUndefined();
    expect(sparse.effective_native_tools?.openai_responses).toEqual([{ type: 'web_search_preview' }]);
    expect(sparse.native_tool_sources).toEqual({ openai_responses: 'provider', anthropic: 'model', 'google-genai': 'model' });
    expect(rig.catalog.get('m1').nativeToolSources?.openai_responses).toBe('provider');

    const untouched = await rig.mutations.updateModel('m1', { display_name: 'Unrelated edit' });
    expect(untouched.native_tools).toEqual(sparse.native_tools);

    const overridePatched = await rig.mutations.updateModel('m1', {
      overrides: {
        native_tools: {
          'google-genai': [{ googleSearch: { opt_in: true }, custom_snake_key: 'keep' }],
          anthropic: { tools: [{ type: 'web_search_20250305', max_uses: 1 }], local_policy: 'replace', conflict_names: ['WebSearch'] },
        },
      },
    });
    expect(overridePatched.overrides?.['native_tools']).toEqual({
      'google-genai': [{ googleSearch: { opt_in: true }, custom_snake_key: 'keep' }],
      anthropic: { tools: [{ type: 'web_search_20250305', max_uses: 1 }], local_policy: 'replace', conflict_names: ['WebSearch'] },
    });
    expect(overridePatched.overrides).not.toHaveProperty('nativeTools');

    const allClearedSlots = await rig.mutations.updateModel('m1', {
      native_tools: { anthropic: null, 'google-genai': null, replay_scope_headers: null },
    });
    expect(allClearedSlots.native_tools).toBeUndefined();
    const tomlAfterAllCleared = await rig.readToml();
    const parsedAfterAllCleared = parseToml(tomlAfterAllCleared) as { models?: Record<string, Record<string, unknown>> };
    expect(parsedAfterAllCleared.models?.['m1']).not.toHaveProperty('native_tools');
    expect(allClearedSlots.effective_native_tools?.openai_responses).toEqual([{ type: 'web_search_preview' }]);
    expect(allClearedSlots.native_tool_sources?.openai_responses).toBe('provider');

    await rig.mutations.updateModel('m1', { native_tools: { anthropic: [{ type: 'code_execution_20250825' }] } });
    const nulled = await rig.mutations.updateModel('m1', { native_tools: null });
    expect(nulled.native_tools).toBeUndefined();
    expect(nulled.native_tools).toBeUndefined();
    const providerOnlyEntity = await rig.mutations.readModel('m1');
    expect(providerOnlyEntity.native_tools).toBeUndefined();
    expect(providerOnlyEntity.effective_native_tools?.openai_responses).toEqual([{ type: 'web_search_preview' }]);
  });

  it('applies provider native_tools sparse patches and explicit empty slot arrays and clears provider config cleanly', async () => {
    const rig = await createRig([
      '[providers.p1]',
      'type = "google-genai"',
      'api_key = "k"',
      '',
      '[providers.p1.native_tools]',
      'anthropic = [ { type = "web_search_20250305", max_uses = 2 } ]',
      'google-genai = [ { googleSearch = {} } ]',
      '',
    ].join('\n'));

    const initial = await rig.mutations.readProvider('p1');
    expect(initial.native_tools?.['google-genai']).toEqual([{ googleSearch: {} }]);

    const sparse = await rig.mutations.updateProvider('p1', {
      native_tools: { anthropic: [], 'google-genai': null, openai_responses: [{ type: 'code_interpreter', container: { mode: 'auto' } }] },
    });
    expect(getProviderResponseSchema.parse(sparse).native_tools).toEqual({
      anthropic: [],
      openai_responses: [{ type: 'code_interpreter', container: { mode: 'auto' } }],
    });
    expect(sparse.native_tools?.['google-genai']).toBeUndefined();
    expect((await rig.mutations.readProvider('p1')).native_tools).toEqual(sparse.native_tools);
    expect(patchProviderResponseSchema.parse({ provider: sparse, revision: sparse.revision }).provider.native_tools).toEqual(sparse.native_tools);

    const cleared = await rig.mutations.updateProvider('p1', { native_tools: null });
    expect(cleared.native_tools).toBeUndefined();
    expect(await rig.readToml()).not.toContain('native_tools');
    const again = await rig.mutations.updateProvider('p1', { native_tools: { anthropic: [{ type: 'x_unknown_tool', a_b: 1 }] } });
    expect(createProviderResponseSchema.parse({ ...again }).native_tools).toEqual({ anthropic: [{ type: 'x_unknown_tool', a_b: 1 }] });
  });

  it('resolves active recipe native tools in readModel while keeping stored native_tools and provider_native_tools', async () => {
    const recipeNative: NativeToolsConfig = {
      anthropic: [{ type: 'web_fetch_20250910', max_uses: 2 }],
      replay_scope_headers: ['x-recipe-scope'],
    };
    const rig = await createRig([
      '[providers.gw]',
      'type = "openai_responses"',
      'api_key = "k"',
      '',
      '[providers.gw.native_tools]',
      'anthropic = [ { type = "web_search_20250305", max_uses = 9 } ]',
      '"google-genai" = [ { googleSearch = {} } ]',
      '',
      '[models.rm]',
      'provider = "gw"',
      'model = "remote-m"',
      'max_context_size = 100000',
      'recipe = "recipe-a"',
      '',
      '[models.rm.native_tools]',
      'openai_responses = [ { type = "web_search", search_context_size = "medium" } ]',
      '',
      '[models.rm.overrides.native_tools."google-genai"]',
      'tools = [ { urlContext = {} } ]',
      '',
      '[models."broken-rm"]',
      'provider = "gw"',
      'model = "broken-remote"',
      'max_context_size = 100000',
      'recipe = "broken-recipe"',
      '',
      '[models."broken-rm".native_tools]',
      'openai_responses = [ { type = "web_search", search_context_size = "medium" } ]',
      '',
    ].join('\n'), { 'recipe-a': { nativeTools: recipeNative } });

    const entity = await rig.mutations.readModel('rm');
    expect(entity.native_tools).toEqual({
      openai_responses: [{ type: 'web_search', search_context_size: 'medium' }],
    });
    expect(entity.provider_native_tools).toEqual({
      anthropic: [{ type: 'web_search_20250305', max_uses: 9 }],
      'google-genai': [{ googleSearch: {} }],
    });
    expect(entity.effective_native_tools).toEqual({
      openai_responses: [{ type: 'web_search', search_context_size: 'medium' }],
      anthropic: [{ type: 'web_fetch_20250910', max_uses: 2 }],
      'google-genai': { tools: [{ urlContext: {} }] },
      replay_scope_headers: ['x-recipe-scope'],
    });
    expect(entity.native_tool_sources).toEqual({
      openai_responses: 'model',
      anthropic: 'recipe',
      'google-genai': 'override',
    });
    expect(entity.recipe_model_binding?.model_origins).toBeDefined();
    expect(entity.issues.some((issue) => issue.code === 'recipe-unavailable')).toBe(false);
    expect(getModelResponseSchema.parse(entity).effective_native_tools).toEqual(entity.effective_native_tools);

    const unavailable = await rig.mutations.readModel('broken-rm');
    expect(unavailable.issues.some((issue) => issue.code === 'recipe-unavailable')).toBe(true);
    expect(unavailable.native_tools).toEqual({ openai_responses: [{ type: 'web_search', search_context_size: 'medium' }] });
    expect(unavailable.effective_native_tools?.anthropic).toEqual([{ type: 'web_search_20250305', max_uses: 9 }]);
    expect(unavailable.native_tool_sources?.anthropic).toBe('provider');

    const unconfigured = await rig.mutations.createModel({
      id: 'plain-m',
      provider_id: 'gw',
      remote_id: 'plain-remote',
      max_context_size: 100000,
    });
    expect(unconfigured.native_tools).toBeUndefined();
    expect(unconfigured.native_tool_sources).toEqual({ openai_responses: 'none', anthropic: 'provider', 'google-genai': 'provider' });
    const livePlain = rig.catalog.get('plain-m');
    expect(livePlain.nativeToolSources).toEqual({ openai_responses: 'none', anthropic: 'provider', 'google-genai': 'provider' });
    expect(livePlain.effectiveNativeTools).toEqual(unconfigured.effective_native_tools);
  });
});
