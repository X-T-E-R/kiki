import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  refreshProviderModels,
  probeProviderModels,
  resolveConfiguredProviderApiKey,
  type ManagedKimiConfigShape,
  type RefreshProviderHost,
} from '../src/index';

function createHost(
  initial: ManagedKimiConfigShape,
  options: { readonly oauthToken?: string } = {},
): {
  readonly host: RefreshProviderHost;
  readonly config: () => ManagedKimiConfigShape;
  readonly removeProvider: ReturnType<typeof vi.fn>;
  readonly setConfig: ReturnType<typeof vi.fn>;
} {
  let config = structuredClone(initial);
  const removeProvider = vi.fn(async (providerId: string) => {
    delete config.providers[providerId];
    for (const [alias, raw] of Object.entries(config.models ?? {})) {
      if (raw['provider'] === providerId) delete config.models?.[alias];
    }
    return structuredClone(config);
  });
  const setConfig = vi.fn(async (patch: ManagedKimiConfigShape) => {
    config = structuredClone(patch);
    return structuredClone(config);
  });
  return {
    host: {
      getConfig: async () => structuredClone(config),
      removeProvider,
      setConfig,
      resolveOAuthToken: async () => {
        if (options.oauthToken === undefined) {
          throw new Error('OAuth is not expected outside the managed provider tests.');
        }
        return options.oauthToken;
      },
    },
    config: () => structuredClone(config),
    removeProvider,
    setConfig,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const MANAGED_MODELS_RESPONSE = {
  data: [
    {
      id: 'kimi-k2',
      context_length: 262144,
      supports_reasoning: true,
      display_name: 'Kimi K2',
    },
  ],
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('configured provider API key resolution', () => {
  it('reads only the explicit variable and never consults runtime env for inline or legacy sources', () => {
    const reads: string[] = [];
    const runtimeEnv = new Proxy<Record<string, string | undefined>>({ EXAMPLE_PROVIDER_KEY: 'runtime-fixture' }, {
      get(target, key: string) { reads.push(key); return target[key]; },
      ownKeys() { throw new Error('runtime environment enumeration is forbidden'); },
    });
    expect(resolveConfiguredProviderApiKey({ apiKey: 'inline-fixture', apiKeyEnv: 'EXAMPLE_PROVIDER_KEY' }, {}, runtimeEnv)).toEqual({ apiKey: 'inline-fixture' });
    expect(resolveConfiguredProviderApiKey({}, { apiKey: 'legacy-fixture', envName: 'LEGACY_KEY' }, runtimeEnv)).toEqual({ apiKey: 'legacy-fixture', envName: 'LEGACY_KEY' });
    expect(reads).toEqual([]);
    expect(resolveConfiguredProviderApiKey({ apiKeyEnv: 'EXAMPLE_PROVIDER_KEY' }, {}, runtimeEnv)).toEqual({ apiKey: 'runtime-fixture', envName: 'EXAMPLE_PROVIDER_KEY' });
    expect(reads).toEqual(['EXAMPLE_PROVIDER_KEY']);
    expect(resolveConfiguredProviderApiKey({ apiKeyEnv: 'EXAMPLE_PROVIDER_KEY', env: { EXAMPLE_PROVIDER_KEY: '' } }, { apiKey: 'legacy-fixture' }, runtimeEnv)).toEqual({ apiKey: undefined, envName: 'EXAMPLE_PROVIDER_KEY' });
    expect(reads).toEqual(['EXAMPLE_PROVIDER_KEY']);
  });
});

describe('generic provider model metadata', () => {
  const row = { id: 'example-model', display_name: 'Example Model', context_window: 262144, max_output_tokens: 32768 };
  const cases = [
    { data: [row] },
    { models: [{ name: 'models/example-model', displayName: 'Example Model', inputTokenLimit: 262144, outputTokenLimit: 32768 }] },
    [{ id: 'example-model', displayName: 'Example Model', contextWindow: 262144, maxTokens: 32768 }],
    { data: [{ id: 'example-model', display_name: 'Example Model', context_length: 262144, max_tokens: 32768 }] },
  ];

  it.each(cases)('preserves metadata through probe and refresh for %j', async (payload) => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(payload)));
    const expected = { remoteId: 'example-model', displayName: 'Example Model', maxContextSize: 262144, maxOutputSize: 32768 };
    expect(await probeProviderModels({ type: 'openai', baseUrl: 'https://example.test/v1', apiKey: 'YOUR_API_KEY' })).toEqual({
      ok: true, models: ['example-model'], details: [expected],
    });
    const fixture = createHost({ providers: { gateway: { type: 'openai', baseUrl: 'https://example.test/v1', apiKey: 'YOUR_API_KEY' } } });
    const result = await refreshProviderModels(fixture.host, { providerId: 'gateway' });
    expect(result.failed).toEqual([]);
    expect(result.discovered?.[0]?.models).toEqual([expected]);
    expect(fixture.setConfig).not.toHaveBeenCalled();
  });

  it('keeps id-only rows, deduplicates ids, and ignores invalid limits', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ data: [
      { id: 'example-model', context_window: 0, context_length: 12.5, max_output_tokens: -1, max_tokens: '8192' },
      'example-model', 'another-model', null, {}, { id: ' ' },
    ] })));
    expect(await probeProviderModels({ type: 'openai', baseUrl: 'https://example.test', apiKey: 'YOUR_API_KEY' })).toEqual({
      ok: true,
      models: ['example-model', 'another-model'],
      details: [{ remoteId: 'example-model' }, { remoteId: 'another-model' }],
    });
  });

  it('strips the models/ prefix from ids, names and plain strings of a models list', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ models: [{ id: 'models/alpha' }, 'models/beta', { name: 'models/gamma' }] })));
    expect(await probeProviderModels({ type: 'openai', baseUrl: 'https://example.test', apiKey: 'YOUR_API_KEY' })).toEqual({
      ok: true,
      models: ['alpha', 'beta', 'gamma'],
      details: [{ remoteId: 'alpha' }, { remoteId: 'beta' }, { remoteId: 'gamma' }],
    });
  });

  it('keeps only capabilities and efforts Kiki knows and a default effort that is among them', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ data: [
      { id: 'kept', capabilities: ['thinking', 'tool_use', 'teleport'], supportEfforts: ['Low', 'HIGH', 'turbo'], defaultEffort: 'high' },
      { id: 'stray-default', supportEfforts: ['low', 'high'], defaultEffort: 'medium' },
      { id: 'no-efforts', supportEfforts: ['turbo'], defaultEffort: 'turbo', capabilities: ['teleport'] },
    ] })));
    const result = await probeProviderModels({ type: 'openai', baseUrl: 'https://example.test', apiKey: 'YOUR_API_KEY' });
    expect(result).toEqual({
      ok: true,
      models: ['kept', 'stray-default', 'no-efforts'],
      details: [
        { remoteId: 'kept', capabilities: ['thinking', 'tool_use'], supportEfforts: ['low', 'high'], defaultEffort: 'high' },
        { remoteId: 'stray-default', supportEfforts: ['low', 'high'] },
        { remoteId: 'no-efforts' },
      ],
    });
  });

  it('preserves a persistent effort candidate and persistent default through probe and refresh while filtering unknown values', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ data: [
      { id: 'astra', support_efforts: ['high', 'ultra', 'persistent', 'turbo'], default_effort: 'persistent' },
      { id: 'unknown-default', supportEfforts: ['persistent', 'high'], defaultEffort: 'turbo' },
    ] })));
    const probe = await probeProviderModels({ type: 'openai', baseUrl: 'https://example.test/v1', apiKey: 'YOUR_API_KEY' });
    expect(probe).toEqual({
      ok: true,
      models: ['astra', 'unknown-default'],
      details: [
        { remoteId: 'astra', supportEfforts: ['high', 'ultra', 'persistent'], defaultEffort: 'persistent' },
        { remoteId: 'unknown-default', supportEfforts: ['persistent', 'high'] },
      ],
    });
    const fixture = createHost({ providers: { gateway: { type: 'openai', baseUrl: 'https://example.test/v1', apiKey: 'YOUR_API_KEY' } }, models: {} });
    const result = await refreshProviderModels(fixture.host, { providerId: 'gateway' });
    expect(result.failed).toEqual([]);
    expect(result.discovered?.[0]?.models).toEqual([
      { remoteId: 'astra', supportEfforts: ['high', 'ultra', 'persistent'], defaultEffort: 'persistent' },
      { remoteId: 'unknown-default', supportEfforts: ['persistent', 'high'] },
    ]);
  });

  it.each([{}, null, { data: [] }, { models: [{}] }])('rejects invalid or empty probe responses %j', async (payload) => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(payload)));
    expect(await probeProviderModels({ type: 'openai', baseUrl: 'https://example.test', apiKey: 'YOUR_API_KEY' })).toEqual({
      ok: false, error: { kind: 'other', message: 'Provider returned an invalid or empty models list.' },
    });
  });
});

describe('refreshProviderModels suggestions', () => {
  it.each(['openai', 'platform'] as const)('uses an explicit runtime variable for %s discovery without storing its value', async (kind) => {
    vi.stubEnv('EXAMPLE_PROVIDER_KEY', 'runtime-fixture');
    const fetchMock = vi.fn(async () => jsonResponse({ data: [{ id: 'kimi-k2', context_length: 262144 }] }));
    vi.stubGlobal('fetch', fetchMock);
    const providerId = kind === 'platform' ? 'moonshot-cn' : 'gateway';
    const fixture = createHost({ providers: { [providerId]: { type: kind === 'platform' ? 'kimi' : 'openai', baseUrl: 'https://gateway.example.test/v1', apiKeyEnv: 'EXAMPLE_PROVIDER_KEY' } }, models: {} });
    const before = fixture.config();
    const result = await refreshProviderModels(fixture.host, { providerId });
    expect(result.failed).toEqual([]);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]).toEqual([expect.anything(), expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer runtime-fixture' }) })]);
    expect(fixture.config()).toEqual(before);
    expect(fixture.setConfig).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain('runtime-fixture');
  });

  it.each([undefined, ''] as const)('does not discover with missing or empty explicit credentials (%s)', async (value) => {
    vi.stubEnv('EXAMPLE_PROVIDER_KEY', value);
    vi.stubEnv('OPENAI_API_KEY', 'implicit-fixture');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const fixture = createHost({ providers: { gateway: { type: 'openai', baseUrl: 'https://gateway.example.test/v1', apiKeyEnv: 'EXAMPLE_PROVIDER_KEY', env: { OPENAI_API_KEY: 'legacy-fixture' } } }, models: {} });
    const result = await refreshProviderModels(fixture.host, { providerId: 'gateway' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.failed).toHaveLength(1);
  });

  it('redacts explicitly resolved runtime credentials from discovery failures', async () => {
    vi.stubEnv('EXAMPLE_PROVIDER_KEY', 'runtime-fixture');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('request failed with runtime-fixture'); }));
    const fixture = createHost({ providers: { gateway: { type: 'openai', baseUrl: 'https://gateway.example.test/v1', apiKeyEnv: 'EXAMPLE_PROVIDER_KEY' } }, models: {} });
    const result = await refreshProviderModels(fixture.host, { providerId: 'gateway' });
    expect(result.failed).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain('runtime-fixture');
  });

  it('reports a scoped generic provider catalog as a suggestion and never writes config', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ data: [{ id: 'gpt-new' }, { id: 'gpt-new' }] }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const fixture = createHost({
      providers: {
        gateway: { type: 'openai', baseUrl: 'https://gateway.example.test/v1/', apiKey: 'sk-gateway' },
        untouched: {
          type: 'openai_responses',
          baseUrl: 'https://untouched.example.test/v1',
          apiKey: 'sk-untouched',
        },
      },
      models: {
        'gateway/gpt-old': { provider: 'gateway', model: 'gpt-old', maxContextSize: 128000 },
        'my-gpt': {
          provider: 'gateway',
          model: 'gpt-custom',
          maxContextSize: 64000,
          displayName: 'My GPT',
        },
      },
      defaultModel: 'my-gpt',
      thinking: { enabled: false },
    });
    const before = fixture.config();

    const result = await refreshProviderModels(fixture.host, { providerId: 'gateway' });

    expect(result).toEqual({
      changed: [],
      unchanged: ['gateway'],
      failed: [],
      discovered: [
        {
          providerId: 'gateway',
          fetchedAt: expect.any(Number),
          models: [{ remoteId: 'gpt-new' }],
        },
      ],
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://gateway.example.test/v1/models',
      expect.objectContaining({
        headers: expect.objectContaining({
          Accept: 'application/json',
          Authorization: 'Bearer sk-gateway',
        }),
      }),
    );
    expect(fixture.removeProvider).not.toHaveBeenCalled();
    expect(fixture.setConfig).not.toHaveBeenCalled();
    expect(fixture.config()).toEqual(before);
  });

  it('suggests Anthropic models during a full run and keeps another provider failure isolated', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith('https://broken.example.test')) throw new Error('socket closed');
      return jsonResponse({ data: [{ id: 'claude-new' }] });
    });
    vi.stubGlobal('fetch', fetchMock);
    const fixture = createHost({
      providers: {
        broken: {
          type: 'openai_responses',
          baseUrl: 'https://broken.example.test/v1',
          apiKey: 'sk-broken',
        },
        claude: {
          type: 'anthropic',
          baseUrl: 'https://claude.example.test/v1',
          env: { ANTHROPIC_API_KEY: 'sk-anthropic-env' },
        },
      },
      models: {},
    });
    const before = fixture.config();

    const result = await refreshProviderModels(fixture.host, { scope: 'all' });

    expect(result).toEqual({
      changed: [],
      unchanged: ['claude'],
      failed: [{ provider: 'broken', reason: 'socket closed' }],
      discovered: [
        {
          providerId: 'claude',
          fetchedAt: expect.any(Number),
          models: [{ remoteId: 'claude-new' }],
        },
      ],
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://claude.example.test/v1/models',
      expect.objectContaining({
        headers: {
          Accept: 'application/json',
          'anthropic-version': '2023-06-01',
          'x-api-key': 'sk-anthropic-env',
        },
      }),
    );
    expect(fixture.setConfig).not.toHaveBeenCalled();
    expect(fixture.config()).toEqual(before);
  });

  it('reports an empty scoped catalog as an empty suggestion instead of a failure', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ data: [] })));
    const fixture = createHost({
      providers: {
        empty: { type: 'openai', baseUrl: 'https://empty.example.test/v1', apiKey: 'sk-empty' },
      },
      models: {},
    });

    await expect(refreshProviderModels(fixture.host, { providerId: 'empty' })).resolves.toEqual({
      changed: [],
      unchanged: ['empty'],
      failed: [],
      discovered: [{ providerId: 'empty', fetchedAt: expect.any(Number), models: [] }],
    });
    expect(fixture.removeProvider).not.toHaveBeenCalled();
    expect(fixture.setConfig).not.toHaveBeenCalled();
  });

  it('suggests open-platform models without writing the platform config', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        data: [
          {
            id: 'kimi-k2-0712-preview',
            context_length: 256000,
            supports_reasoning: true,
            supports_image_in: true,
          },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const fixture = createHost({
      providers: {
        'moonshot-cn': { type: 'kimi', apiKey: 'sk-platform' },
      },
      models: {},
    });
    const before = fixture.config();

    const result = await refreshProviderModels(fixture.host, { providerId: 'moonshot-cn' });

    expect(result.changed).toEqual([]);
    expect(result.failed).toEqual([]);
    expect(result.unchanged).toEqual(['moonshot-cn']);
    expect(result.discovered).toEqual([
      {
        providerId: 'moonshot-cn',
        fetchedAt: expect.any(Number),
        models: [
          {
            remoteId: 'kimi-k2-0712-preview',
            maxContextSize: 256000,
            capabilities: ['thinking', 'image_in', 'tool_use'],
          },
        ],
      },
    ]);
    expect(fixture.setConfig).not.toHaveBeenCalled();
    expect(fixture.config()).toEqual(before);
  });

  it('suggests custom-registry models without applying the registry entry', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        acme: {
          id: 'acme',
          name: 'Acme Registry',
          api: 'https://acme.example.test/v1',
          type: 'openai',
          models: {
            m1: { id: 'm1', name: 'M1', limit: { context: 200000 } },
          },
        },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const fixture = createHost({
      providers: {
        acme: {
          type: 'openai',
          apiKey: 'sk-acme',
          source: {
            kind: 'apiJson',
            url: 'https://registry.example.test/api.json',
            apiKey: 'sk-registry',
          },
        },
      },
      models: {},
    });
    const before = fixture.config();

    const result = await refreshProviderModels(fixture.host, { scope: 'all' });

    expect(result).toEqual({
      changed: [],
      unchanged: ['acme'],
      failed: [],
      discovered: [
        {
          providerId: 'acme',
          fetchedAt: expect.any(Number),
          models: [
            {
              remoteId: 'm1',
              displayName: 'M1',
              maxContextSize: 200000,
              capabilities: ['tool_use'],
            },
          ],
        },
      ],
    });
    expect(fixture.removeProvider).not.toHaveBeenCalled();
    expect(fixture.setConfig).not.toHaveBeenCalled();
    expect(fixture.config()).toEqual(before);
  });

  it('distinguishes a configured generic source with no credential', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const fixture = createHost({
      providers: {
        missing: { type: 'openai', baseUrl: 'https://missing.example.test/v1' },
      },
      models: {},
    });

    await expect(refreshProviderModels(fixture.host, { providerId: 'missing' })).resolves.toEqual({
      changed: [],
      unchanged: [],
      failed: [{ provider: 'missing', reason: 'provider model source requires an API key' }],
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('refreshProviderModels managed Kimi Code (OAuth)', () => {
  it('still writes the managed provider models back through the host', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(MANAGED_MODELS_RESPONSE));
    vi.stubGlobal('fetch', fetchMock);
    const fixture = createHost(
      {
        providers: {
          'managed:kimi-code': {
            type: 'kimi',
            baseUrl: 'https://api.kimi.com/coding/v1',
            oauth: { storage: 'file', key: 'oauth/kimi-code' },
          },
        },
        models: {},
      },
      { oauthToken: 'oauth-access-token' },
    );

    const result = await refreshProviderModels(fixture.host, { providerId: 'managed:kimi-code' });

    expect(result.changed).toEqual([
      { providerId: 'managed:kimi-code', providerName: 'Kimi Code', added: 1, removed: 0 },
    ]);
    expect(result.unchanged).toEqual([]);
    expect(result.failed).toEqual([]);
    expect(result.discovered).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.kimi.com/coding/v1/models',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer oauth-access-token' }),
      }),
    );
    expect(fixture.removeProvider).toHaveBeenCalledWith('managed:kimi-code');
    expect(fixture.setConfig).toHaveBeenCalledTimes(1);
    expect(fixture.config().models?.['kimi-code/kimi-k2']).toMatchObject({
      provider: 'managed:kimi-code',
      model: 'kimi-k2',
      maxContextSize: 262144,
    });
  });

  it('preserves a default model and thinking selection changed during the managed fetch', async () => {
    const fixture = createHost({
      providers: {
        'managed:kimi-code': { type: 'kimi', oauth: { storage: 'file', key: 'oauth/example' } },
        example: { type: 'openai', apiKey: 'example-key' },
      },
      models: { 'example/model': { provider: 'example', model: 'model', maxContextSize: 64000 } },
    }, { oauthToken: 'example-token' });
    vi.stubGlobal('fetch', vi.fn(async () => {
      await fixture.host.setConfig({ ...fixture.config(), defaultModel: 'example/model', thinking: { enabled: false } });
      return jsonResponse(MANAGED_MODELS_RESPONSE);
    }));

    const result = await refreshProviderModels(fixture.host, { scope: 'oauth' });

    expect(result.failed).toEqual([]);
    expect(fixture.config()).toMatchObject({ defaultModel: 'example/model', thinking: { enabled: false } });
  });

  it('keeps unchanged data on disk when the managed catalog is identical', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(MANAGED_MODELS_RESPONSE)));
    const first = createHost(
      {
        providers: {
          'managed:kimi-code': {
            type: 'kimi',
            baseUrl: 'https://api.kimi.com/coding/v1',
            oauth: { storage: 'file', key: 'oauth/kimi-code' },
          },
        },
        models: {},
      },
      { oauthToken: 'oauth-access-token' },
    );
    await refreshProviderModels(first.host, { providerId: 'managed:kimi-code' });
    const persisted = first.config();

    const second = createHost(persisted, { oauthToken: 'oauth-access-token' });
    const result = await refreshProviderModels(second.host, { providerId: 'managed:kimi-code' });

    expect(result.changed).toEqual([]);
    expect(result.unchanged).toEqual(['managed:kimi-code']);
    expect(second.setConfig).not.toHaveBeenCalled();
    expect(second.removeProvider).not.toHaveBeenCalled();
  });
});

describe('unchanged managed catalog selection', () => {
  it.each([undefined, 'example/model', 'explicit-missing-alias'])('restores only an absent default (%s)', async (defaultModel) => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(MANAGED_MODELS_RESPONSE)));
    const first = createHost({
      providers: { 'managed:kimi-code': { type: 'kimi', oauth: { storage: 'file', key: 'oauth/example' } } },
      models: {},
    }, { oauthToken: 'example-token' });
    await refreshProviderModels(first.host, { scope: 'oauth' });
    const persisted = first.config();
    persisted.providers['example'] = { type: 'openai', baseUrl: 'https://example.test/v1', apiKey: 'fixture-key' };
    persisted.models!['example/model'] = { provider: 'example', model: 'model', maxContextSize: 64000 };
    persisted.defaultModel = defaultModel;
    persisted.thinking = { enabled: false };
    const second = createHost(persisted, { oauthToken: 'example-token' });

    const result = await refreshProviderModels(second.host, { scope: 'oauth' });

    expect(second.removeProvider).not.toHaveBeenCalled();
    expect(second.config().providers).toEqual(persisted.providers);
    expect(second.config().models).toEqual(persisted.models);
    if (defaultModel === undefined) {
      expect(result.changed).toEqual([{ providerId: 'managed:kimi-code', providerName: 'Kimi Code', added: 0, removed: 0 }]);
      expect(second.config().defaultModel).toBe('kimi-code/kimi-k2');
      expect(second.setConfig).toHaveBeenCalledOnce();
      expect(result.unchanged).toEqual([]);
    } else {
      expect(result.changed).toEqual([]);
      expect(result.unchanged).toEqual(['managed:kimi-code']);
      expect(second.config()).toEqual(persisted);
      expect(second.setConfig).not.toHaveBeenCalled();
    }
  });
});

describe('refreshProviderModels credential safety', () => {
  it('rejects a credential with an internal newline before any request or header exists', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const apiKey = 'sk-live\n-abcdefgh';
    const fixture = createHost({
      providers: {
        gateway: { type: 'openai', baseUrl: 'https://gateway.example.test/v1', apiKey },
      },
      models: {},
    });

    const result = await refreshProviderModels(fixture.host, { providerId: 'gateway' });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.changed).toEqual([]);
    expect(result.discovered).toBeUndefined();
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]?.reason).toContain('control characters');
    expect(JSON.stringify(result)).not.toContain('sk-live');
    expect(JSON.stringify(result)).not.toContain('abcdefgh');
  });

  it('redacts a credential the provider echoes back in its error body', async () => {
    const apiKey = 'sk-gateway-9f3c1d7e';
    const fetchMock = vi.fn(async () =>
      jsonResponse(
        {
          error: {
            message:
              `The API key ${apiKey} is invalid. Authorization: Bearer ${apiKey}`,
          },
        },
        401,
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    const fixture = createHost({
      providers: {
        gateway: { type: 'openai', baseUrl: 'https://gateway.example.test/v1', apiKey },
      },
      models: {},
    });

    const result = await refreshProviderModels(fixture.host, { providerId: 'gateway' });

    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]?.reason).toContain('[redacted]');
    expect(JSON.stringify(result)).not.toContain(apiKey);
  });

  it('redacts a managed OAuth token the provider echoes back', async () => {
    const token = 'oauth-token-4d1f8a2b';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({ error: { message: `expired token ${token}` } }, 401),
      ),
    );
    const fixture = createHost(
      {
        providers: {
          'managed:kimi-code': {
            type: 'kimi',
            baseUrl: 'https://api.kimi.com/coding/v1',
            oauth: { storage: 'file', key: 'oauth/kimi-code' },
          },
        },
        models: {},
      },
      { oauthToken: token },
    );

    const result = await refreshProviderModels(fixture.host, { providerId: 'managed:kimi-code' });

    expect(result.changed).toEqual([]);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]?.reason).toContain('rejected OAuth credentials');
    expect(JSON.stringify(result)).not.toContain(token);
  });
});
