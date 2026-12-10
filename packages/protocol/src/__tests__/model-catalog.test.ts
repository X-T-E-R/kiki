import { describe, expect, it } from 'vitest';

import {
  configResponseSchema,
  createProviderRequestSchema,
  getModelResponseSchema,
  getProviderResponseSchema,
  listModelsResponseSchema,
  listDiscoveredModelsResponseSchema,
  refreshProviderModelsResponseSchema,
  patchConfigRequestSchema,
  listProvidersResponseSchema,
  modelCatalogItemSchema,
  modelEntitySchema,
  patchModelRequestSchema,
  modelUsagePolicySchema,
  createModelRequestSchema,
  patchProviderRequestSchema,
  providerCatalogItemSchema,
  providerCatalogStatusSchema,
  probeProviderRequestSchema,
  probeProviderResponseSchema,
  refreshProviderRequestSchema,
  requestIdentityPolicySchema,
  requestIdentityProfileDraftSchema,
  setDefaultModelResponseSchema,
  type ModelCatalogItem,
  type ProviderCatalogItem,
} from '../index';

describe('model catalog schemas', () => {
  const model: ModelCatalogItem = {
    id: 'fast',
    provider_id: 'edge',
    remote_id: 'vendor/model:v1',
    display_name: 'Kimi K2',
    max_context_size: 131072,
    capabilities: ['thinking'],
    request_identity: { overrides: { client: { user_agent: 'host' } } },
    images: { accepted_types: ['image/png'], convert_unsupported: 'png' },
  };

  const provider: ProviderCatalogItem = {
    id: 'kimi',
    type: 'kimi',
    base_url: 'https://api.example.test/v1',
    default_model: 'k2',
    request_identity: {
      preset: 'grok_build_compatible',
      overrides: { client: { user_agent: 'grok_build' } },
    },
    images: { accepted_types: ['image/jpeg', 'image/png'], convert_unsupported: 'auto' },
    has_api_key: true,
    status: 'connected',
    models: ['k2'],
  };

  it('round-trips process-local suggestions without inventing configured aliases', () => {
    const items = [{ provider_id: 'edge', fetched_at: null, attempted_at: 100, failure_reason: 'HTTP 401', models: [] },
      { provider_id: 'other', fetched_at: 99, attempted_at: 100, models: [{ remote_id: 'vendor/new' }] }];
    expect(listDiscoveredModelsResponseSchema.parse({ items })).toEqual({ items });
    expect(refreshProviderModelsResponseSchema.parse({ changed: [], unchanged: [], failed: [], discovered: items }).discovered).toEqual(items);
  });

  it('accepts a request-only key for single-provider refresh', () => {
    expect(refreshProviderRequestSchema.parse({ api_key: 'sk-draft' })).toEqual({ api_key: 'sk-draft' });
    expect(refreshProviderRequestSchema.safeParse({ api_key: '' }).success).toBe(false);
    expect(refreshProviderRequestSchema.safeParse({ provider_id: 'edge' }).success).toBe(false);
  });

  it('validates unsaved provider probes and structured error categories', () => {
    const draft = { type: 'anthropic', base_url: 'https://api.example.test/v1', api_key: 'draft-key' };
    expect(probeProviderRequestSchema.parse(draft)).toEqual(draft);
    expect(probeProviderRequestSchema.safeParse({ ...draft, type: 'unknown' }).success).toBe(false);
    expect(probeProviderRequestSchema.safeParse({ ...draft, persistent: true }).success).toBe(false);
    expect(probeProviderResponseSchema.parse({ ok: true, models: ['claude-example'] })).toEqual({ ok: true, models: ['claude-example'] });
    expect(probeProviderResponseSchema.parse({ ok: false, error: { kind: 'unauthorized', status: 401, message: 'Rejected.' } }))
      .toEqual({ ok: false, error: { kind: 'unauthorized', status: 401, message: 'Rejected.' } });
    expect(probeProviderResponseSchema.safeParse({ ok: false, error: { kind: 'unknown', message: 'Failed.' } }).success).toBe(false);
  });

  it('accepts the OpenCode preset and its behavior axes', () => {
    const identity = {
      preset: 'opencode_compatible',
      overrides: { lineage: { format: 'opencode' }, client: { user_agent: 'opencode' } },
    };
    expect(requestIdentityPolicySchema.parse(identity)).toEqual(identity);
    expect(patchProviderRequestSchema.parse({ request_identity: identity })).toEqual({ request_identity: identity });
  });

  it('keeps provider compression and websocket layers without filling omitted fields', () => {
    const request_compression = { min_bytes: 0, targets: ['https://b.example.test/v1', 'https://a.example.test/v1'] };
    const responses_web_socket = { off: true as const };
    expect(providerCatalogItemSchema.parse({ ...provider, request_compression, responses_web_socket })).toMatchObject({
      request_compression,
      responses_web_socket,
    });
    expect(patchProviderRequestSchema.parse({ request_compression, responses_web_socket })).toEqual({
      request_compression,
      responses_web_socket,
    });
    expect(patchProviderRequestSchema.parse({ request_compression: null, responses_web_socket: null })).toEqual({
      request_compression: null,
      responses_web_socket: null,
    });
    expect(patchProviderRequestSchema.parse({ request_compression: { encoding: 'off' } })).toEqual({
      request_compression: { encoding: 'off' },
    });
    expect(createProviderRequestSchema.parse({
      id: 'example',
      type: 'openai',
      request_compression,
      responses_web_socket: { targets: ['https://example.test/v1'] },
    })).toMatchObject({ request_compression, responses_web_socket: { targets: ['https://example.test/v1'] } });
    expect(providerCatalogItemSchema.parse(provider)).not.toHaveProperty('request_compression');
  });

  it('round-trips optional provider enablement across catalog, entity, and mutation schemas', () => {
    expect(modelCatalogItemSchema.parse(model).enabled).toBeUndefined();
    expect(providerCatalogItemSchema.parse(provider).enabled).toBeUndefined();

    const disabledModel = { ...model, enabled: false };
    const disabledProvider = { ...provider, enabled: false };
    expect(modelCatalogItemSchema.parse(disabledModel)).toEqual(disabledModel);
    expect(providerCatalogItemSchema.parse(disabledProvider)).toEqual(disabledProvider);

    const entity = {
      ...disabledModel,
      provider_source: 'provider' as const,
      effective_parameters: {},
      parameter_sources: {},
      revision: 'example-revision',
      issues: [],
    };
    expect(modelEntitySchema.parse(entity)).toEqual(entity);

    const created = { id: 'example', type: 'openai', enabled: false };
    expect(createProviderRequestSchema.parse(created)).toEqual(created);
    expect(patchProviderRequestSchema.parse({ enabled: false })).toEqual({ enabled: false });
    expect(patchProviderRequestSchema.parse({ enabled: null })).toEqual({ enabled: null });
    expect(patchProviderRequestSchema.safeParse({ enabled: 'false' }).success).toBe(false);
  });

  it('round-trips a model catalog item', () => {
    expect(modelCatalogItemSchema.parse(model)).toEqual(model);
  });

  it('retains Recipe catalog bindings with boolean option selections', () => {
    const bound = { ...model, recipe: 'installation:example', recipe_options: { brief: true, research: false } };
    expect(modelCatalogItemSchema.parse(bound)).toEqual(bound);
    expect(listModelsResponseSchema.parse({ items: [bound] })).toEqual({ items: [bound] });
    expect(modelCatalogItemSchema.safeParse({ ...bound, recipe_options: { brief: 'true' } }).success).toBe(false);
    expect(modelCatalogItemSchema.parse(model)).not.toHaveProperty('recipe');
  });

  it('keeps the local alias and the remote id independent', () => {
    const item = modelCatalogItemSchema.parse(model);
    expect(item.id).toBe('fast');
    expect(item.remote_id).toBe('vendor/model:v1');
    expect(item.provider_id).toBe('edge');
    expect(modelCatalogItemSchema.safeParse({ ...model, remote_id: undefined }).success).toBe(false);
    expect(modelCatalogItemSchema.safeParse({ ...model, id: '' }).success).toBe(false);
    // An unresolved flat model reports an empty provider id instead of a
    // fabricated one; the model still names a local alias and a remote id.
    expect(
      modelCatalogItemSchema.safeParse({ ...model, provider_id: '' }).success,
    ).toBe(true);
  });

  it('rejects invalid model context sizes', () => {
    expect(modelCatalogItemSchema.safeParse({ ...model, max_context_size: -1 }).success).toBe(false);
  });

  it('steering cadence accepts snake-case policy fields in common and identity cognition branches', () => {
    const cognition = {
      steering: 'cognition/example.md', steering_on_turn: false, steering_on_input: true, steering_interval_steps: 0,
      steering_same_source_cooldown_steps: 0,
      main: { steering: 'cognition/main.md', steering_on_turn: true, steering_interval_steps: 4, steering_same_source_cooldown_steps: 3 }, independent: 'same',
    };
    expect(patchModelRequestSchema.parse({ cognition, base_revision: 'example-revision' })).toEqual({ cognition, base_revision: 'example-revision' });
    expect(modelEntitySchema.parse({ ...model, provider_source: 'provider', cognition, effective_parameters: {}, parameter_sources: {}, revision: 'example-revision', issues: [] }).cognition).toEqual(cognition);
    for (const steering_interval_steps of [-1, 1.5, '2']) {
      expect(patchModelRequestSchema.safeParse({ cognition: { steering_interval_steps } }).success).toBe(false);
    }
    for (const steering_same_source_cooldown_steps of [-1, 1.5]) {
      expect(patchModelRequestSchema.safeParse({ cognition: { steering_same_source_cooldown_steps }, base_revision: 'example-revision' }).success).toBe(false);
    }
    expect(patchModelRequestSchema.safeParse({ cognition: { steering_on_input: 'false' } }).success).toBe(false);
  });

  it('round-trips a read-only effective model endpoint independently of the stored override', () => {
    const entity = {
      ...model,
      provider_source: 'provider',
      base_url: ' https://model.example.test/v1 ',
      effective_parameters: {},
      parameter_sources: {},
      revision: 'example-revision',
      issues: [],
    };
    const response = { ...entity, effective_base_url: 'https://model.example.test/v1' };
    expect(modelEntitySchema.parse(response)).toEqual(response);
    expect(getModelResponseSchema.parse(JSON.parse(JSON.stringify(response)))).toEqual(response);
    expect(getModelResponseSchema.parse(entity)).not.toHaveProperty('effective_base_url');
    for (const effective_base_url of ['', null, 42])
      expect(modelEntitySchema.safeParse({ ...entity, effective_base_url }).success).toBe(false);
    expect(patchModelRequestSchema.safeParse({ effective_base_url: response.effective_base_url }).success).toBe(false);
    expect(createModelRequestSchema.safeParse({ provider_id: 'edge', remote_id: 'remote-model', effective_base_url: response.effective_base_url }).success).toBe(false);
  });

  it('accepts a sparse model patch and rejects unknown fields', () => {
    expect(patchModelRequestSchema.parse({ display_name: 'Fast' })).toEqual({
      display_name: 'Fast',
    });
    expect(patchModelRequestSchema.parse({ adaptive_thinking: null })).toEqual({
      adaptive_thinking: null,
    });
    expect(patchModelRequestSchema.safeParse({ max_output_size: 0 }).success).toBe(false);
    expect(patchModelRequestSchema.safeParse({ models: [] }).success).toBe(false);
  });

  it('accepts sparse image-policy leaf updates and null clears', () => {
    expect(
      patchModelRequestSchema.parse({ images: { convert_unsupported: 'off' } }),
    ).toEqual({ images: { convert_unsupported: 'off' } });
    expect(
      patchProviderRequestSchema.parse({ images: { accepted_types: ['IMAGE/JPG'] } }),
    ).toEqual({ images: { accepted_types: ['image/jpeg'] } });
    expect(
      patchProviderRequestSchema.parse({ images: { accepted_types: null } }),
    ).toEqual({ images: { accepted_types: null } });
    expect(patchModelRequestSchema.parse({ images: null })).toEqual({ images: null });
    expect(
      patchProviderRequestSchema.safeParse({ images: { accepted_types: [] } }).success,
    ).toBe(false);
    expect(
      patchProviderRequestSchema.safeParse({ images: { future_option: true } }).success,
    ).toBe(false);
  });

  it('never accepts a model list inside a provider patch', () => {
    expect(patchProviderRequestSchema.parse({ base_url: null })).toEqual({ base_url: null });
    expect(
      patchProviderRequestSchema.safeParse({ models: [{ remote_id: 'k2' }] }).success,
    ).toBe(false);
  });

  it('allows creating a connection with zero models', () => {
    const created = createProviderRequestSchema.parse({
      id: 'edge',
      type: 'openai',
      base_url: 'https://api.example.test/v1',
    });
    expect(created.models).toBeUndefined();
    expect(
      createProviderRequestSchema.safeParse({
        id: 'edge',
        type: 'openai',
        default_model: 'k2',
        models: [{ remote_id: 'other' }],
      }).success,
    ).toBe(false);
  });

  it.each(['connected', 'error', 'unconfigured'] as const)(
    'accepts provider status %s',
    (status) => {
      expect(providerCatalogStatusSchema.parse(status)).toBe(status);
    },
  );

  it('round-trips inline keys or env names across provider and config responses', () => {
    expect(providerCatalogItemSchema.parse({ ...provider, api_key: 'sk-inline' }).api_key).toBe('sk-inline');
    expect(getProviderResponseSchema.parse({ ...provider, api_key_env: 'KIMI_API_KEY', revision: 'rev-1' }).api_key_env).toBe('KIMI_API_KEY');
    expect(configResponseSchema.parse({ providers: { kimi: { type: 'kimi', api_key: 'sk-inline', has_api_key: true } } }).providers['kimi']?.api_key).toBe('sk-inline');
    expect(providerCatalogItemSchema.parse(provider)).toEqual(provider);
    expect(getProviderResponseSchema.parse({ ...provider, revision: 'rev-1' })).toEqual({
      ...provider,
      revision: 'rev-1',
    });
  });

  it('rejects unknown request-identity fields recursively', () => {
    expect(requestIdentityPolicySchema.safeParse({ preset: 'none', future_root: true }).success).toBe(false);
    expect(
      requestIdentityPolicySchema.safeParse({
        preset: 'none',
        overrides: { request: { future_axis: 'value' } },
      }).success,
    ).toBe(false);
  });

  it('rejects recursively empty layers and accepts one override leaf', () => {
    expect(requestIdentityPolicySchema.safeParse({}).success).toBe(false);
    expect(requestIdentityPolicySchema.safeParse({ overrides: {} }).success).toBe(false);
    expect(
      requestIdentityPolicySchema.safeParse({ overrides: { lineage: {}, client: {} } }).success,
    ).toBe(false);
    expect(
      requestIdentityPolicySchema.safeParse({
        overrides: { client: { user_agent: 'host' } },
      }).success,
    ).toBe(true);
  });

  it('accepts kimi_code and rejects the removed kiki preset name', () => {
    expect(requestIdentityPolicySchema.safeParse({ preset: 'kimi_code' }).success).toBe(true);
    expect(requestIdentityPolicySchema.safeParse({ preset: 'kiki' }).success).toBe(false);
  });

  it('round-trips branch session scope for model, provider, and global request identities', () => {
    const modelIdentity = {
      overrides: { lineage: { branch_session_scope: 'agent_session' as const } },
    };
    const providerIdentity = {
      overrides: { lineage: { branch_session_scope: 'shared_session' as const } },
    };
    const globalIdentity = {
      overrides: { lineage: { branch_session_scope: 'follow_session_scope' as const } },
    };

    expect(modelCatalogItemSchema.parse({ ...model, request_identity: modelIdentity }).request_identity).toEqual(modelIdentity);
    expect(providerCatalogItemSchema.parse({ ...provider, request_identity: providerIdentity }).request_identity).toEqual(providerIdentity);
    expect(configResponseSchema.parse({ request_identity: globalIdentity }).request_identity).toEqual(globalIdentity);
    expect(patchConfigRequestSchema.parse({ request_identity: globalIdentity })).toEqual({ request_identity: globalIdentity });
    const profile = requestIdentityProfileDraftSchema.parse({
      label: 'Custom identity',
      base_preset: 'none',
      overrides: { lineage: { branch_session_scope: 'shared_session' } },
      track: null,
      version: { mode: 'kiki' },
      user_agent: '',
      headers: [],
      params: [],
    });
    expect(profile.overrides?.lineage?.branch_session_scope).toBe('shared_session');
  });

  it('accepts an object to replace global request identity', () => {
    const request_identity = { overrides: { client: { user_agent: 'host' as const } } };
    expect(configResponseSchema.parse({ request_identity })).toMatchObject({ request_identity });
    expect(patchConfigRequestSchema.parse({ request_identity })).toEqual({ request_identity });
  });

  it('accepts omission to keep global request identity', () => {
    expect(patchConfigRequestSchema.parse({})).not.toHaveProperty('request_identity');
  });

  it('accepts null to clear global request identity', () => {
    expect(patchConfigRequestSchema.parse({ request_identity: null })).toEqual({
      request_identity: null,
    });
    expect(configResponseSchema.safeParse({ request_identity: null }).success).toBe(false);
  });

  it('uses the standalone model token-only auto_compact contract for initial provider models', () => {
    const body = {
      id: 'example', type: 'openai',
      models: [{ remote_id: 'first', auto_compact: 120000 }, { remote_id: 'second', auto_compact: 90000 }, { remote_id: 'inherited' }],
    };
    expect(createProviderRequestSchema.parse(body)).toEqual(body);
    for (const auto_compact of [0, -1, 0.85, 1.5, '85%', '120000', null, Number.MAX_SAFE_INTEGER + 1, Infinity, NaN]) {
      expect(createProviderRequestSchema.safeParse({ ...body, models: [{ remote_id: 'invalid', auto_compact }] }).success).toBe(false);
      expect(createModelRequestSchema.safeParse({ provider_id: 'example', remote_id: 'invalid', auto_compact }).success).toBe(false);
    }
    expect(patchModelRequestSchema.parse({ auto_compact: null })).toEqual({ auto_compact: null });
  });

  it('round-trips list responses and set-default response', () => {
    expect(listModelsResponseSchema.parse({ items: [model] })).toEqual({
      items: [model],
    });
    expect(listProvidersResponseSchema.parse({ items: [provider] })).toEqual({
      items: [provider],
    });
    expect(
      setDefaultModelResponseSchema.parse({ default_model: 'k2', model }),
    ).toEqual({
      default_model: 'k2',
      model,
    });
  });
});


describe('model usage identity contract', () => {
  it('preserves omission, API default, off and sparse null clears', () => {
    const usage = { main: { thinking_effort: 'off', service_tier: { kind: 'api_default' }, auto_compact: 160000 }, independent: { context_budget: 200000, max_completion_tokens: 8000 } };
    expect(modelUsagePolicySchema.parse(usage)).toEqual(usage);
    expect(createModelRequestSchema.parse({ provider_id: 'edge', remote_id: 'remote', usage }).usage).toEqual(usage);
    const patch = { usage: { main: { service_tier: null, thinking_effort: 'high' }, independent: null } };
    expect(patchModelRequestSchema.parse(patch)).toEqual(patch);
    expect(patchModelRequestSchema.parse({ usage: null })).toEqual({ usage: null });
    expect(modelUsagePolicySchema.safeParse({ sub: { thinking_effort: 'high' } }).success).toBe(false);
    expect(modelUsagePolicySchema.safeParse({ main: { provider_id: 'other' } }).success).toBe(false);
    expect(modelUsagePolicySchema.safeParse({ main: { auto_compact: 0 } }).success).toBe(false);
    expect(modelUsagePolicySchema.safeParse({ main: { thinking_effort: { kind: 'api_default' } } }).success).toBe(false);
  });
});
