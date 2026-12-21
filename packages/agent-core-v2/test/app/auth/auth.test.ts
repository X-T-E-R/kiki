import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import {
  resolveKimiCodeOAuthKey,
  resolveKimiCodeRuntimeAuth,
  GITHUB_COPILOT_METHOD,
  OAuthAccessDeniedError,
  OAuthDeviceMethods,
  LocalOriginalOAuthService,
  KimiOriginalOAuthService,
  type TokenInfo,
} from '@kiki/oauth';

import { DisposableStore } from '#/_base/di/lifecycle';
import { createServices, type TestInstantiationService } from '#/_base/di/test';
import { Emitter } from '#/_base/event';
import { IAuthSummaryService, IOAuthService, IOAuthToolkit } from '#/app/auth/auth';
import { AuthSummaryService, OAuthService } from '#/app/auth/authService';
import { IAuthLegacyService } from '#/app/authLegacy/authLegacy';
import { AuthLegacyService } from '#/app/authLegacy/authLegacyService';
import { IConfigService } from '#/app/config/config';
import { IEventService } from '#/app/event/event';
import type { Event2 } from '#/app/event/event2';
import { ILogService } from '#/_base/log/log';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IModelService, type ModelRecord } from '#/kosong/model/model';
import { MODELS_SECTION } from '#/app/kosongConfig/configSection';
import { IProviderService, type ProviderConfig, type ProvidersChangedEvent } from '#/kosong/provider/provider';

import '#/kosong/provider/providers/kimi/kimi.contrib';

import { registerBootstrapServices } from '../bootstrap/stubs';
import { registerTelemetryServices } from '../telemetry/stubs';

const OAUTH_PROVIDER = 'managed:kimi-code';
const NON_OAUTH_PROVIDER = 'openai-main';

const deviceAuth = {
  userCode: 'ABCD-EFGH',
  deviceCode: 'device-code',
  verificationUri: 'https://example.com/device',
  verificationUriComplete: 'https://example.com/device?code=ABCD-EFGH',
  expiresIn: 900,
  interval: 5,
};

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const EXAMPLE_COM_SCOPED_REF = {
  storage: 'file',
  key: resolveKimiCodeOAuthKey({ baseUrl: 'https://api.example.com' }),
  oauthHost: 'https://auth.kimi.com',
} as const;

const ENV_SCOPED_REF = {
  storage: 'file',
  key: resolveKimiCodeOAuthKey({
    oauthHost: 'https://env-auth.example.com',
    baseUrl: 'https://env-api.example.com/coding/v1',
  }),
  oauthHost: 'https://env-auth.example.com',
} as const;

const OVERSEAS_SCOPED_REF = {
  storage: 'file',
  key: resolveKimiCodeOAuthKey({
    oauthHost: 'https://auth.kimi.ai',
    baseUrl: 'https://api.kimi.ai/coding/v1',
  }),
  oauthHost: 'https://auth.kimi.ai',
} as const;

interface FakeToolkit {
  readonly login: Mock<(...args: any[]) => any>;
  readonly logout: ReturnType<typeof vi.fn>;
  readonly getCachedAccessToken: ReturnType<typeof vi.fn>;
  readonly tokenProvider: ReturnType<typeof vi.fn>;
  readonly getManagedUsage: ReturnType<typeof vi.fn>;
  readonly getManagedUserInfo: ReturnType<typeof vi.fn>;
}

describe('OAuthService', () => {
  let disposables: DisposableStore;
  let ix: TestInstantiationService;
  let providers: Record<string, ProviderConfig>;
  let models: Record<string, ModelRecord>;
  let defaultModel: string | undefined;
  let thinking: { enabled?: boolean; effort?: string } | undefined;
  let toolkit: FakeToolkit;
  let providerSet: ReturnType<typeof vi.fn<(name: string, config: ProviderConfig) => Promise<void>>>;
  let configSet: ReturnType<typeof vi.fn>;
  let configReplace: ReturnType<typeof vi.fn>;
  let events: Event2[];
  let providerChangedEmitter: Emitter<ProvidersChangedEvent>;

  beforeEach(() => {
    disposables = new DisposableStore();
    providerChangedEmitter = new Emitter<ProvidersChangedEvent>();
    providers = {
      [OAUTH_PROVIDER]: {
        type: 'kimi',
        baseUrl: 'https://api.example.com',
        oauth: { storage: 'file', key: 'oauth/kimi-code' },
      },
      [NON_OAUTH_PROVIDER]: { type: 'openai', apiKey: 'sk-test' },
    };
    providerSet = vi.fn(async (name: string, config: ProviderConfig) => {
      providers = { ...providers, [name]: config };
    });
    models = {};
    defaultModel = undefined;
    thinking = undefined;
    configSet = vi.fn(async (domain: string, value: unknown) => {
      if (domain === 'defaultModel') {
        defaultModel = value as string | undefined;
        return;
      }
      if (domain === 'thinking') {
        thinking = value as { enabled?: boolean; effort?: string } | undefined;
        return;
      }
      throw new Error(`unexpected config set: ${domain}`);
    });
    configReplace = vi.fn(async (domain: string, value: unknown) => {
      if (domain === 'providers') {
        providers = value as Record<string, ProviderConfig>;
        return;
      }
      if (domain === 'models') {
        models = value as Record<string, ModelRecord>;
        return;
      }
      if (domain === 'defaultModel') {
        defaultModel = value as string | undefined;
        return;
      }
      if (domain === 'thinking') {
        thinking = value as { enabled?: boolean; effort?: string } | undefined;
        return;
      }
      throw new Error(`unexpected config replace: ${domain}`);
    });
    events = [];
    toolkit = {
      login: vi.fn<(...args: any[]) => any>(),
      logout: vi.fn().mockResolvedValue({ providerName: OAUTH_PROVIDER, ok: true }),
      getCachedAccessToken: vi.fn().mockResolvedValue(undefined),
      tokenProvider: vi.fn().mockReturnValue({ getAccessToken: async () => 'access-token' }),
      getManagedUsage: vi.fn().mockResolvedValue({ kind: 'error', message: 'not configured' }),
      getManagedUserInfo: vi.fn().mockResolvedValue({ kind: 'error', message: 'not configured' }),
    };
    ix = createServices(disposables, {
      base: [registerBootstrapServices, registerTelemetryServices],
      additionalServices: (reg) => {
        reg.definePartialInstance(IProviderService, {
          get: ((name: string) => providers[name]) as IProviderService['get'],
          list: (() => providers) as IProviderService['list'],
          set: providerSet as unknown as IProviderService['set'],
          onDidChangeProviders: providerChangedEmitter.event as IProviderService['onDidChangeProviders'],
        });
        reg.definePartialInstance(IConfigService, {
          get: ((domain: string) => configBacking()[domain]) as IConfigService['get'],
          inspect: ((domain: string) => ({
            value: configBacking()[domain],
            defaultValue: undefined,
            userValue: configBacking()[domain],
            memoryValue: undefined,
          })) as IConfigService['inspect'],
          set: configSet as unknown as IConfigService['set'],
          replace: configReplace as unknown as IConfigService['replace'],
          reload: vi.fn().mockResolvedValue(undefined) as unknown as IConfigService['reload'],
          onDidChangeConfiguration: (() => ({ dispose: () => { } })) as IConfigService['onDidChangeConfiguration'],
          onDidSectionChange: (() => ({ dispose: () => { } })) as IConfigService['onDidSectionChange'],
        });
        reg.definePartialInstance(ILogService, {
          info: vi.fn(),
          warn: vi.fn(),
          debug: vi.fn(),
          error: vi.fn(),
        });
        reg.definePartialInstance(IEventService, {
          publish: (event: Event2) => events.push(event),
          subscribe: () => ({ dispose: () => {} }),
        });
        reg.defineInstance(IOAuthToolkit, toolkit as unknown as IOAuthToolkit);
        reg.define(IOAuthService, OAuthService);
      },
    });
  });
  afterEach(async () => {
    await disposables.dispose();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  function createService(): IOAuthService {
    return ix.get(IOAuthService);
  }

  function configBacking(): Record<string, unknown> {
    return { providers, models, defaultModel, thinking };
  }

  function stubManagedModelsFetch(): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          {
            id: 'kimi-k2',
            context_length: 131072,
            supports_reasoning: true,
            display_name: 'Kimi K2',
          },
        ],
      }),
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('startLogin resolves a device-code flow and flips to authenticated on success', async () => {
    stubManagedModelsFetch();
    toolkit.login.mockImplementation((_provider, options) => {
      options.onDeviceCode(deviceAuth);
      return Promise.resolve({ providerName: OAUTH_PROVIDER, ok: true });
    });
    const svc = createService();

    const start = await svc.startLogin(OAUTH_PROVIDER);
    expect(start).toMatchObject({
      provider: OAUTH_PROVIDER,
      verification_uri: deviceAuth.verificationUri,
      verification_uri_complete: deviceAuth.verificationUriComplete,
      user_code: deviceAuth.userCode,
      interval: deviceAuth.interval,
      status: 'pending',
    });
    expect(toolkit.login).toHaveBeenCalledWith(
      OAUTH_PROVIDER,
      expect.objectContaining({
        oauthRef: EXAMPLE_COM_SCOPED_REF,
        baseUrl: 'https://api.example.com',
        oauthHost: undefined,
      }),
    );

    await vi.waitFor(() => expect(svc.getFlow(OAUTH_PROVIDER)?.status).toBe('authenticated'));
  });

  it('provisions the managed provider through the provider service after login', async () => {
    stubManagedModelsFetch();
    toolkit.login.mockImplementation((_provider, options) => {
      options.onDeviceCode(deviceAuth);
      return Promise.resolve({ providerName: OAUTH_PROVIDER, ok: true });
    });
    const svc = createService();
    await svc.startLogin(OAUTH_PROVIDER);
    await flush();

    expect(providerSet).toHaveBeenCalledWith(
      OAUTH_PROVIDER,
      expect.objectContaining({
        type: 'kimi',
        baseUrl: 'https://api.example.com',
        apiKey: '',
        oauth: EXAMPLE_COM_SCOPED_REF,
      }),
    );
  });

  it('startLogin resolves an env-scoped oauth ref for the managed provider without oauth config', async () => {
    providers[OAUTH_PROVIDER] = { type: 'kimi', baseUrl: 'https://api.example.com' };
    stubManagedModelsFetch();
    toolkit.login.mockImplementation((_provider, options) => {
      options.onDeviceCode(deviceAuth);
      return Promise.resolve({ providerName: OAUTH_PROVIDER, ok: true });
    });
    const svc = createService();
    await svc.startLogin(OAUTH_PROVIDER);

    expect(toolkit.login).toHaveBeenCalledWith(
      OAUTH_PROVIDER,
      expect.objectContaining({
        oauthRef: EXAMPLE_COM_SCOPED_REF,
        baseUrl: 'https://api.example.com',
      }),
    );
    await flush();
    expect(providerSet).toHaveBeenCalledWith(
      OAUTH_PROVIDER,
      expect.objectContaining({
        type: 'kimi',
        baseUrl: 'https://api.example.com',
        oauth: EXAMPLE_COM_SCOPED_REF,
      }),
    );
  });

  it('startLogin reuses the configured oauth ref when it matches the login environment', async () => {
    providers[OAUTH_PROVIDER] = {
      type: 'kimi',
      baseUrl: 'https://api.kimi.com/coding/v1',
      oauth: { storage: 'file', key: 'oauth/kimi-code' },
    };
    stubManagedModelsFetch();
    toolkit.login.mockImplementation((_provider, options) => {
      options.onDeviceCode(deviceAuth);
      return Promise.resolve({ providerName: OAUTH_PROVIDER, ok: true });
    });
    const svc = createService();
    await svc.startLogin(OAUTH_PROVIDER);

    expect(toolkit.login).toHaveBeenCalledWith(
      OAUTH_PROVIDER,
      expect.objectContaining({
        oauthRef: { storage: 'file', key: 'oauth/kimi-code' },
        baseUrl: 'https://api.kimi.com/coding/v1',
      }),
    );
  });

  it('startLogin honors KIKI_CODE_BASE_URL / KIKI_CODE_OAUTH_HOST for the login environment', async () => {
    vi.stubEnv('KIKI_CODE_BASE_URL', 'https://env-api.example.com/coding/v1');
    vi.stubEnv('KIKI_CODE_OAUTH_HOST', 'https://env-auth.example.com');
    stubManagedModelsFetch();
    toolkit.login.mockImplementation((_provider, options) => {
      options.onDeviceCode(deviceAuth);
      return Promise.resolve({ providerName: OAUTH_PROVIDER, ok: true });
    });
    const svc = createService();
    await svc.startLogin(OAUTH_PROVIDER);

    expect(toolkit.login).toHaveBeenCalledWith(
      OAUTH_PROVIDER,
      expect.objectContaining({
        oauthRef: ENV_SCOPED_REF,
        baseUrl: 'https://env-api.example.com/coding/v1',
        oauthHost: 'https://env-auth.example.com',
      }),
    );
    await flush();
    expect(providerSet).toHaveBeenCalledWith(
      OAUTH_PROVIDER,
      expect.objectContaining({
        type: 'kimi',
        baseUrl: 'https://env-api.example.com/coding/v1',
        oauth: ENV_SCOPED_REF,
      }),
    );
  });

  it('startLogin with region global resolves the global login environment', async () => {
    stubManagedModelsFetch();
    toolkit.login.mockImplementation((_provider, options) => {
      options.onDeviceCode(deviceAuth);
      return Promise.resolve({ providerName: OAUTH_PROVIDER, ok: true });
    });
    const svc = createService();
    await svc.startLogin(OAUTH_PROVIDER, { region: 'global' });

    expect(toolkit.login).toHaveBeenCalledWith(
      OAUTH_PROVIDER,
      expect.objectContaining({
        oauthRef: OVERSEAS_SCOPED_REF,
        baseUrl: 'https://api.kimi.ai/coding/v1',
        oauthHost: 'https://auth.kimi.ai',
      }),
    );
    await flush();
    expect(providerSet).toHaveBeenCalledWith(
      OAUTH_PROVIDER,
      expect.objectContaining({
        type: 'kimi',
        baseUrl: 'https://api.kimi.ai/coding/v1',
        oauth: OVERSEAS_SCOPED_REF,
      }),
    );
  });

  it('startLogin with a region still honors env endpoint overrides', async () => {
    vi.stubEnv('KIKI_CODE_OAUTH_HOST', 'https://env-auth.example.com');
    stubManagedModelsFetch();
    toolkit.login.mockImplementation((_provider, options) => {
      options.onDeviceCode(deviceAuth);
      return Promise.resolve({ providerName: OAUTH_PROVIDER, ok: true });
    });
    const svc = createService();
    await svc.startLogin(OAUTH_PROVIDER, { region: 'global' });

    expect(toolkit.login).toHaveBeenCalledWith(
      OAUTH_PROVIDER,
      expect.objectContaining({
        oauthHost: 'https://env-auth.example.com',
        baseUrl: 'https://api.example.com',
      }),
    );
  });

  it('getRegion resolves cn by default and global from the persisted login host', () => {
    vi.stubEnv('KIKI_CODE_REGION_MARKER', 'off');
    const svc = createService();
    expect(svc.getRegion()).toBe('mainland-cn');

    providers[OAUTH_PROVIDER] = {
      type: 'kimi',
      oauth: { storage: 'file', key: OVERSEAS_SCOPED_REF.key, oauthHost: 'https://auth.kimi.ai' },
    };
    expect(svc.getRegion()).toBe('global');
  });

  it('getRegion reads the install marker from the bootstrapped home unless KIKI_CODE_REGION_MARKER=off', async () => {
    const home = ix.get(IBootstrapService).homeDir;
    try {
      await mkdir(home, { recursive: true });
      await writeFile(join(home, 'region'), 'global\n', 'utf-8');
      vi.stubEnv('KIKI_CODE_OAUTH_HOST', '');
      providers[OAUTH_PROVIDER] = { type: 'kimi' };
      expect(createService().getRegion()).toBe('global');

      vi.stubEnv('KIKI_CODE_REGION_MARKER', 'off');
      expect(createService().getRegion()).toBe('mainland-cn');
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('getRegion reads the marker from the bootstrapped home, not KIKI_HOME', async () => {
    const bootstrapHome = ix.get(IBootstrapService).homeDir;
    const envHome = await mkdtemp(join(tmpdir(), 'kimi-v2-auth-envhome-'));
    try {
      await mkdir(bootstrapHome, { recursive: true });
      await writeFile(join(bootstrapHome, 'region'), 'global\n', 'utf-8');
      vi.stubEnv('KIKI_HOME', envHome);
      vi.stubEnv('KIKI_CODE_OAUTH_HOST', '');
      providers[OAUTH_PROVIDER] = { type: 'kimi' };
      expect(createService().getRegion()).toBe('global');
    } finally {
      await rm(bootstrapHome, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      await rm(envHome, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('getRegion resolves cn from the default-slot oauth ref despite an global marker', async () => {
    const home = ix.get(IBootstrapService).homeDir;
    try {
      await mkdir(home, { recursive: true });
      await writeFile(join(home, 'region'), 'global\n', 'utf-8');
      vi.stubEnv('KIKI_CODE_OAUTH_HOST', '');
      providers[OAUTH_PROVIDER] = {
        type: 'kimi',
        oauth: { storage: 'file', key: 'oauth/kimi-code' },
      };
      expect(createService().getRegion()).toBe('mainland-cn');
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('resolves the runtime credential slot to the env environment after an env-scoped login', async () => {
    vi.stubEnv('KIKI_CODE_BASE_URL', 'https://env-api.example.com/coding/v1');
    vi.stubEnv('KIKI_CODE_OAUTH_HOST', 'https://env-auth.example.com');
    stubManagedModelsFetch();
    toolkit.login.mockImplementation((_provider, options) => {
      options.onDeviceCode(deviceAuth);
      return Promise.resolve({ providerName: OAUTH_PROVIDER, ok: true });
    });
    const svc = createService();
    await svc.startLogin(OAUTH_PROVIDER);
    await vi.waitFor(() => expect(svc.getFlow(OAUTH_PROVIDER)?.status).toBe('authenticated'));

    await svc.status(OAUTH_PROVIDER);
    expect(toolkit.getCachedAccessToken).toHaveBeenCalledWith(
      OAUTH_PROVIDER,
      expect.objectContaining({
        key: resolveKimiCodeOAuthKey({
          oauthHost: 'https://env-auth.example.com',
          baseUrl: 'https://env-api.example.com/coding/v1',
        }),
      }),
    );
  });

  it('startLogin rejects when the device authorization fails before onDeviceCode', async () => {
    toolkit.login.mockRejectedValue(new Error('device authorization request failed'));
    const svc = createService();
    await expect(svc.startLogin(OAUTH_PROVIDER)).rejects.toThrow(
      'device authorization request failed',
    );
  });

  it('startLogin returns authenticated when login resolves without issuing a device code (already-authenticated fast path)', async () => {
    const fetchMock = stubManagedModelsFetch();
    toolkit.login.mockResolvedValue({ providerName: OAUTH_PROVIDER, ok: true });
    const svc = createService();

    const start = await svc.startLogin(OAUTH_PROVIDER);
    expect(start).toMatchObject({
      provider: OAUTH_PROVIDER,
      status: 'authenticated',
      flow_id: expect.any(String),
    });
    expect(providerSet).toHaveBeenCalledWith(
      OAUTH_PROVIDER,
      expect.objectContaining({
        type: 'kimi',
        baseUrl: 'https://api.example.com',
        oauth: EXAMPLE_COM_SCOPED_REF,
      }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(configReplace).toHaveBeenCalledWith('defaultModel', 'kimi-code/kimi-k2');
  });

  it.each([undefined, 'personal'])('login with a synced catalog fills only an absent selection (%s)', async (selection) => {
    stubManagedModelsFetch();
    toolkit.login.mockResolvedValue({ providerName: OAUTH_PROVIDER, ok: true });
    const svc = createService();
    await svc.refreshOAuthProviderModels();
    const catalogModel = models['kimi-code/kimi-k2']!;
    models['personal'] = { ...catalogModel, provider: NON_OAUTH_PROVIDER };
    defaultModel = selection;
    configReplace.mockClear();

    await expect(svc.startLogin(OAUTH_PROVIDER)).resolves.toMatchObject({ status: 'authenticated' });

    expect(defaultModel).toBe(selection ?? 'kimi-code/kimi-k2');
    expect(configReplace.mock.calls.map(([section]) => section)).toEqual(
      selection === undefined ? ['defaultModel', 'thinking'] : [],
    );
  });

  it('startLogin returns authenticated when model refresh fails on the already-authenticated fast path', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('network disabled in test'));
    vi.stubGlobal('fetch', fetchMock);
    toolkit.login.mockResolvedValue({ providerName: OAUTH_PROVIDER, ok: true });
    const svc = createService();

    await expect(svc.startLogin(OAUTH_PROVIDER)).resolves.toMatchObject({
      provider: OAUTH_PROVIDER,
      status: 'authenticated',
      flow_id: expect.any(String),
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(providerSet).toHaveBeenCalledWith(
      OAUTH_PROVIDER,
      expect.objectContaining({
        type: 'kimi',
        baseUrl: 'https://api.example.com',
        oauth: EXAMPLE_COM_SCOPED_REF,
      }),
    );
    expect(configReplace).not.toHaveBeenCalledWith('defaultModel', expect.any(String));
  });

  it('keeps a device-code login authenticated when model fetch is unavailable after authorization', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('network disabled in test'));
    vi.stubGlobal('fetch', fetchMock);
    toolkit.login.mockImplementation((_provider, options) => {
      options.onDeviceCode(deviceAuth);
      return Promise.resolve({ providerName: OAUTH_PROVIDER, ok: true });
    });
    const svc = createService();

    await expect(svc.startLogin(OAUTH_PROVIDER)).resolves.toMatchObject({
      provider: OAUTH_PROVIDER,
      status: 'pending',
    });
    await vi.waitFor(() => expect(svc.getFlow(OAUTH_PROVIDER)?.status).toBe('authenticated'));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(configReplace).not.toHaveBeenCalledWith('defaultModel', expect.any(String));
  });

  it('refreshes managed models and sets the default model after a device-code login succeeds', async () => {
    const fetchMock = stubManagedModelsFetch();
    toolkit.login.mockImplementation((_provider, options) => {
      options.onDeviceCode(deviceAuth);
      return Promise.resolve({ providerName: OAUTH_PROVIDER, ok: true });
    });
    const svc = createService();

    await svc.startLogin(OAUTH_PROVIDER);
    await vi.waitFor(() => expect(svc.getFlow(OAUTH_PROVIDER)?.status).toBe('authenticated'));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(providerSet).toHaveBeenCalledWith(
      OAUTH_PROVIDER,
      expect.objectContaining({
        type: 'kimi',
        oauth: EXAMPLE_COM_SCOPED_REF,
      }),
    );
    expect(configReplace).toHaveBeenCalledWith(
      'models',
      expect.objectContaining({
        'kimi-code/kimi-k2': expect.objectContaining({ model: 'kimi-k2' }),
      }),
    );
    expect(configReplace).toHaveBeenCalledWith('defaultModel', 'kimi-code/kimi-k2');
  });

  it('keeps an in-flight OAuth flow alive when unrelated providers change', async () => {
    toolkit.login.mockImplementation((_provider, options) => {
      options.onDeviceCode(deviceAuth);
      return new Promise(() => { });
    });
    const svc = createService();
    await svc.startLogin(OAUTH_PROVIDER);
    expect(svc.getFlow(OAUTH_PROVIDER)?.status).toBe('pending');

    providerChangedEmitter.fire({ added: ['other-provider'], removed: [], changed: [] });

    expect(svc.getFlow(OAUTH_PROVIDER)?.status).toBe('pending');
  });

  it('aborts an in-flight OAuth flow when its provider is removed from config', async () => {
    toolkit.login.mockImplementation((_provider, options) => {
      options.onDeviceCode(deviceAuth);
      return new Promise(() => { });
    });
    const svc = createService();
    await svc.startLogin(OAUTH_PROVIDER);
    expect(svc.getFlow(OAUTH_PROVIDER)?.status).toBe('pending');

    providerChangedEmitter.fire({ added: [], removed: [OAUTH_PROVIDER], changed: [] });

    const flow = svc.getFlow(OAUTH_PROVIDER);
    expect(flow?.status).toBe('cancelled');
    expect(flow?.error_message).toBe('Provider configuration changed during login.');
  });

  it('marks an in-flight OAuth flow cancelled (not vanished) when its provider config changes', async () => {
    toolkit.login.mockImplementation((_provider, options) => {
      options.onDeviceCode(deviceAuth);
      return new Promise(() => { });
    });
    const svc = createService();
    await svc.startLogin(OAUTH_PROVIDER);
    expect(svc.getFlow(OAUTH_PROVIDER)?.status).toBe('pending');

    providerChangedEmitter.fire({ added: [], removed: [], changed: [OAUTH_PROVIDER] });

    const flow = svc.getFlow(OAUTH_PROVIDER);
    expect(flow?.status).toBe('cancelled');
    expect(flow?.error_message).toBe('Provider configuration changed during login.');
  });

  it('does not finalize a login whose provider changed after toolkit.login resolved', async () => {
    let resolveLogin!: (value: { providerName: string; ok: true }) => void;
    toolkit.login.mockImplementation((_provider, options) => {
      options.onDeviceCode(deviceAuth);
      return new Promise((resolve) => {
        resolveLogin = resolve;
      });
    });
    const svc = createService();
    await svc.startLogin(OAUTH_PROVIDER);
    expect(svc.getFlow(OAUTH_PROVIDER)?.status).toBe('pending');

    resolveLogin({ providerName: OAUTH_PROVIDER, ok: true });
    providerChangedEmitter.fire({ added: [], removed: [], changed: [OAUTH_PROVIDER] });

    await vi.waitFor(() => expect(svc.getFlow(OAUTH_PROVIDER)?.status).toBe('cancelled'));
  });

  it('reports pending until provisioning finishes after the grant settles', async () => {
    stubManagedModelsFetch();
    toolkit.login.mockImplementation((_provider, options) => {
      options.onDeviceCode(deviceAuth);
      return Promise.resolve({ providerName: OAUTH_PROVIDER, ok: true });
    });
    let resolveProvision!: () => void;
    providerSet.mockImplementation((name: string, config: ProviderConfig) => {
      providers = { ...providers, [name]: config };
      return new Promise<void>((resolve) => {
        resolveProvision = resolve;
      });
    });
    const svc = createService();
    await svc.startLogin(OAUTH_PROVIDER);

    await vi.waitFor(() => {
      expect(providerSet).toHaveBeenCalled();
    });
    expect(svc.getFlow(OAUTH_PROVIDER)?.status).toBe('pending');

    resolveProvision();
    await vi.waitFor(() => {
      expect(svc.getFlow(OAUTH_PROVIDER)?.status).toBe('authenticated');
    });
  });

  it('keeps the login authenticated when its own provisioning fires a provider change', async () => {
    stubManagedModelsFetch();
    toolkit.login.mockImplementation((_provider, options) => {
      options.onDeviceCode(deviceAuth);
      return Promise.resolve({ providerName: OAUTH_PROVIDER, ok: true });
    });
    providerSet.mockImplementation((name: string, config: ProviderConfig) => {
      providers = { ...providers, [name]: config };
      providerChangedEmitter.fire({ added: [], removed: [], changed: [name] });
      return Promise.resolve();
    });
    const svc = createService();
    await svc.startLogin(OAUTH_PROVIDER);

    await vi.waitFor(() => expect(svc.getFlow(OAUTH_PROVIDER)?.status).toBe('authenticated'));
  });

  it('cancelLogin aborts a pending flow and marks it cancelled', async () => {
    let capturedSignal: AbortSignal | undefined;
    toolkit.login.mockImplementation((_provider, options) => {
      capturedSignal = options.signal;
      options.onDeviceCode(deviceAuth);
      return new Promise(() => { });
    });
    const svc = createService();
    await svc.startLogin(OAUTH_PROVIDER);

    const result = await svc.cancelLogin(OAUTH_PROVIDER);
    expect(result).toEqual({ cancelled: true, status: 'cancelled' });
    expect(capturedSignal?.aborted).toBe(true);
    expect(svc.getFlow(OAUTH_PROVIDER)?.status).toBe('cancelled');
  });

  it('logout delegates to the toolkit and clears any pending flow', async () => {
    toolkit.login.mockImplementation((_provider, options) => {
      options.onDeviceCode(deviceAuth);
      return new Promise(() => { });
    });
    const svc = createService();
    await svc.startLogin(OAUTH_PROVIDER);

    const result = await svc.logout(OAUTH_PROVIDER);
    expect(result).toEqual({ logged_out: true, provider: OAUTH_PROVIDER });
    expect(toolkit.logout).toHaveBeenCalledWith(OAUTH_PROVIDER, EXAMPLE_COM_SCOPED_REF);
    expect(configReplace).toHaveBeenCalledWith('providers', {
      [NON_OAUTH_PROVIDER]: { type: 'openai', apiKey: 'sk-test' },
    });
  });

  it('logout removes managed provider models and dangling defaults', async () => {
    models = {
      'kimi-code/kimi-k2': {
        provider: OAUTH_PROVIDER,
        model: 'kimi-k2',
        maxContextSize: 131072,
      },
      'custom-default': {
        provider: NON_OAUTH_PROVIDER,
        model: 'gpt-4o',
        maxContextSize: 8192,
      },
    };
    defaultModel = 'kimi-code/kimi-k2';
    thinking = { enabled: true };
    const svc = createService();

    const result = await svc.logout(OAUTH_PROVIDER);

    expect(result).toEqual({ logged_out: true, provider: OAUTH_PROVIDER });
    expect(configReplace).toHaveBeenCalledWith('providers', {
      [NON_OAUTH_PROVIDER]: { type: 'openai', apiKey: 'sk-test' },
    });
    expect(configReplace).toHaveBeenCalledWith('models', {
      'custom-default': {
        provider: NON_OAUTH_PROVIDER,
        model: 'gpt-4o',
        maxContextSize: 8192,
      },
    });
    expect(configReplace).toHaveBeenCalledWith('defaultModel', undefined);
    expect(configReplace).toHaveBeenCalledWith('thinking', undefined);
  });

  it('logout surfaces managed provider cleanup write failures', async () => {
    const failure = new Error('config write failed');
    configReplace.mockRejectedValueOnce(failure);
    const svc = createService();

    await expect(svc.logout(OAUTH_PROVIDER)).rejects.toThrow('config write failed');
    expect(toolkit.logout).toHaveBeenCalledWith(OAUTH_PROVIDER, EXAMPLE_COM_SCOPED_REF);
  });

  it('status reports loggedIn based on the cached access token', async () => {
    const svc = createService();
    expect(await svc.status(OAUTH_PROVIDER)).toEqual({ loggedIn: false });

    toolkit.getCachedAccessToken.mockResolvedValue('cached-token');
    expect(await svc.status(OAUTH_PROVIDER)).toEqual({
      loggedIn: true,
      provider: OAUTH_PROVIDER,
    });
  });

  it('resolveTokenProvider delegates to the toolkit', () => {
    const svc = createService();
    const provider = svc.resolveTokenProvider(NON_OAUTH_PROVIDER, { storage: 'file', key: 'k' });
    expect(provider).toEqual({ getAccessToken: expect.any(Function) });
    expect(toolkit.tokenProvider).toHaveBeenCalledWith(NON_OAUTH_PROVIDER, {
      storage: 'file',
      key: 'k',
    });
  });

  it('resolveTokenProvider re-derives the managed provider oauth ref from the current base url', () => {
    const svc = createService();
    svc.resolveTokenProvider(OAUTH_PROVIDER, { storage: 'file', key: 'stale-key' });
    const expectedRef = resolveKimiCodeRuntimeAuth({
      configuredBaseUrl: 'https://api.example.com',
      configuredOAuthRef: { storage: 'file', key: 'stale-key' },
    }).oauthRef;
    expect(toolkit.tokenProvider).toHaveBeenCalledWith(OAUTH_PROVIDER, expectedRef);
  });

  it('getManagedUsage resolves the managed runtime auth and delegates to the toolkit', async () => {
    const usage = { kind: 'ok' as const, summary: null, limits: [], extraUsage: null };
    toolkit.getManagedUsage.mockResolvedValue(usage);
    const svc = createService();

    await expect(svc.getManagedUsage(OAUTH_PROVIDER)).resolves.toBe(usage);
    expect(toolkit.getManagedUsage).toHaveBeenCalledWith(OAUTH_PROVIDER, {
      oauthRef: EXAMPLE_COM_SCOPED_REF,
      baseUrl: 'https://api.example.com',
    });
  });

  it('getManagedUserInfo resolves the managed runtime auth and delegates to the toolkit', async () => {
    const userInfo = {
      kind: 'ok' as const,
      userInfo: {
        userId: 'u_1',
        nickname: 'moonwalker',
        status: 'USER_STATUS_NORMAL',
        region: 'REGION_CN',
        userLevel: 30,
        userLevelName: 'Vivace',
        domain: 1,
        domainName: 'DOMAIN_EXAMPLE',
      },
    };
    toolkit.getManagedUserInfo.mockResolvedValue(userInfo);
    const svc = createService();

    await expect(svc.getManagedUserInfo(OAUTH_PROVIDER)).resolves.toBe(userInfo);
    expect(toolkit.getManagedUserInfo).toHaveBeenCalledWith(OAUTH_PROVIDER, {
      oauthRef: EXAMPLE_COM_SCOPED_REF,
      baseUrl: 'https://api.example.com',
    });
  });

  it('refreshOAuthProviderModels returns an empty result when no Kimi Code provider is configured', async () => {
    providers = { [NON_OAUTH_PROVIDER]: { type: 'openai', apiKey: 'sk-test' } };
    const svc = createService();

    await expect(svc.refreshOAuthProviderModels()).resolves.toEqual({
      changed: [],
      unchanged: [],
      failed: [],
    });
    expect(toolkit.tokenProvider).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it('refreshOAuthProviderModels fetches models and writes back the changed sections', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          {
            id: 'kimi-k2',
            context_length: 131072,
            supports_reasoning: true,
            display_name: 'Kimi K2',
          },
        ],
      }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const svc = createService();

    const result = await svc.refreshOAuthProviderModels();

    expect(result.failed).toEqual([]);
    expect(result.changed).toEqual([
      {
        provider_id: OAUTH_PROVIDER,
        provider_name: 'Kimi Code',
        added: 1,
        removed: 0,
      },
    ]);
    expect(configReplace).toHaveBeenCalledWith(
      'providers',
      expect.objectContaining({ [OAUTH_PROVIDER]: expect.objectContaining({ type: 'kimi' }) }),
    );
    expect(configReplace).toHaveBeenCalledWith(
      'models',
      expect.objectContaining({
        'kimi-code/kimi-k2': expect.objectContaining({ model: 'kimi-k2' }),
      }),
    );
    expect(configReplace).toHaveBeenCalledWith('defaultModel', 'kimi-code/kimi-k2');
    expect(configReplace).toHaveBeenCalledWith('thinking', { enabled: true });
    expect(events).toEqual([
      expect.objectContaining({
        type: 'event.model_catalog.changed',
        payload: result,
      }),
    ]);
  });

  it('serializes concurrent refreshOAuthProviderModels runs so they never overlap', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const fetchMock = vi.fn().mockImplementation(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 20));
      inFlight--;
      return {
        ok: true,
        json: async () => ({
          data: [
            {
              id: 'kimi-k2',
              context_length: 131072,
              supports_reasoning: true,
              display_name: 'Kimi K2',
            },
          ],
        }),
      };
    });
    vi.stubGlobal('fetch', fetchMock);
    const svc = createService();

    await Promise.all([svc.refreshOAuthProviderModels(), svc.refreshOAuthProviderModels()]);

    expect(maxInFlight).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  describe('device sign-in methods', () => {
    const copilotToken = 'tid=1;proxy-ep=proxy.individual.githubcopilot.com';
    let loginImpl: (options: { onDeviceCode?: (device: typeof deviceAuth) => void }) => Promise<string>;
    let cached: string | undefined;
    let deviceMethods: {
      method: ReturnType<typeof vi.fn>;
      login: ReturnType<typeof vi.fn>;
      logout: ReturnType<typeof vi.fn>;
      getCachedAccessToken: ReturnType<typeof vi.fn>;
      getAccountDetails: ReturnType<typeof vi.fn>;
      connectionState: ReturnType<typeof vi.fn>;
      tokenProvider: ReturnType<typeof vi.fn>;
    };

    beforeEach(() => {
      cached = undefined;
      loginImpl = async (options) => {
        options.onDeviceCode?.(deviceAuth);
        await flush();
        cached = copilotToken;
        return copilotToken;
      };
      deviceMethods = {
        method: vi.fn(() => ({
          ...GITHUB_COPILOT_METHOD,
          baseUrlFor: () => 'https://api.individual.githubcopilot.com',
          requestHeaders: () => ({ 'Copilot-Integration-Id': 'vscode-chat' }),
          listModels: async () => [
            { id: 'gpt-4.1', displayName: 'GPT-4.1', contextLength: 128000, capabilities: ['tool_use'] },
          ],
        })),
        login: vi.fn((_provider: string, options: { onDeviceCode?: (device: typeof deviceAuth) => void }) => loginImpl(options)),
        logout: vi.fn(async () => { cached = undefined; }),
        getCachedAccessToken: vi.fn(async () => cached),
        getAccountDetails: vi.fn(async () => ({})),
        connectionState: vi.fn(async () => cached === undefined ? 'signed_out' : 'ready'),
        tokenProvider: vi.fn(() => ({ getAccessToken: async () => copilotToken })),
      };
      (toolkit as unknown as { deviceMethods: unknown }).deviceMethods = deviceMethods;
    });

    it('lists Kimi Code alongside the other sign-in methods', async () => {
      const svc = createService();
      const methods = await svc.listMethods();
      expect(methods.map((method) => method.id)).toEqual(['kimi-code', 'github-copilot', 'openai-codex', 'grok-build']);
      expect(methods.find((method) => method.id === 'github-copilot')).toMatchObject({
        provider: 'managed:github-copilot',
        protocol: 'openai',
        signed_in: false,
        account: { state: 'unknown' },
        quota: { state: 'unknown' },
      });
      expect(toolkit.getManagedUsage).not.toHaveBeenCalled();
    });

    it('projects signed-in accounts and quotas without exposing token material', async () => {
      toolkit.getCachedAccessToken.mockResolvedValue('sensitive-kimi-token');
      toolkit.getManagedUserInfo.mockResolvedValue({ kind: 'ok', userInfo: {
        userId: 'u_123', username: 'moonwalker',
      } });
      toolkit.getManagedUsage.mockResolvedValue({ kind: 'ok', summary: {
        used: 36, limit: 100, unit: 'percent', resetAt: '2026-10-01T00:00:00Z',
      }, limits: [], extraUsage: null });
      providers['managed:github-copilot'] = { type: 'openai', oauth: { storage: 'file', key: 'oauth/github-copilot' } };
      cached = 'sensitive-copilot-token';
      deviceMethods.getAccountDetails.mockResolvedValue({ accountId: 'octocat', quota: {
        label: 'Premium interactions', remaining: 25, unit: 'count',
      } });
      const methods = await createService().listMethods();
      expect(methods.find((method) => method.id === 'kimi-code')).toMatchObject({
        signed_in: true, account: { state: 'known', id: 'moonwalker' },
        quota: { state: 'known', remaining: 64, unit: 'percent' },
      });
      expect(methods.find((method) => method.id === 'github-copilot')).toMatchObject({
        signed_in: true, account: { state: 'known', id: 'octocat' },
        quota: { state: 'known', remaining: 25, unit: 'count' },
      });
      expect(JSON.stringify(methods)).not.toContain('sensitive-kimi-token');
    });

    it('reports unknown independently when account or quota data is unavailable', async () => {
      toolkit.getCachedAccessToken.mockResolvedValue('token');
      toolkit.getManagedUserInfo.mockRejectedValue(new Error('credential-secret'));
      toolkit.getManagedUsage.mockResolvedValue({ kind: 'ok', summary: null, limits: [], extraUsage: null });
      const method = (await createService().listMethods()).find((item) => item.id === 'kimi-code');
      expect(method).toMatchObject({ signed_in: true, account: { state: 'unknown' }, quota: { state: 'unknown' } });
      expect(JSON.stringify(method)).not.toContain('credential-secret');
    });

    it('signs in by method id, then provisions the provider and its models', async () => {
      const svc = createService();
      const start = await svc.startLogin('github-copilot');
      expect(start).toMatchObject({ provider: 'managed:github-copilot', status: 'pending', user_code: deviceAuth.userCode });
      expect(toolkit.login).not.toHaveBeenCalled();

      await vi.waitFor(() => expect(svc.getFlow('github-copilot')?.status).toBe('authenticated'));
      expect(providers['managed:github-copilot']).toMatchObject({
        type: 'openai',
        baseUrl: 'https://api.individual.githubcopilot.com',
        oauth: { storage: 'file', key: 'oauth/github-copilot' },
        customHeaders: { 'Copilot-Integration-Id': 'vscode-chat' },
      });
      expect(models['github-copilot/gpt-4.1']).toMatchObject({ provider: 'managed:github-copilot', model: 'gpt-4.1' });
      expect(defaultModel).toBe('github-copilot/gpt-4.1');
      expect(await svc.resolveTokenProvider('managed:github-copilot')?.getAccessToken()).toBe(copilotToken);
    });

    it('keeps request identity headers out of provisioned customHeaders', async () => {
      deviceMethods.method.mockReturnValueOnce({
        ...GITHUB_COPILOT_METHOD,
        baseUrlFor: () => 'https://api.individual.githubcopilot.com',
        requestHeaders: () => ({
          originator: 'kiki',
          'User-Agent': 'GitHubCopilotChat/0.35.0',
          'x-grok-client-identifier': 'kiki',
          'Copilot-Integration-Id': 'vscode-chat',
        }),
        listModels: async () => [
          { id: 'gpt-4.1', displayName: 'GPT-4.1', contextLength: 128000, capabilities: ['tool_use'] },
        ],
      });
      const svc = createService();
      await svc.startLogin('github-copilot');
      await vi.waitFor(() => expect(svc.getFlow('github-copilot')?.status).toBe('authenticated'));
      expect(providers['managed:github-copilot']?.customHeaders).toEqual({ 'Copilot-Integration-Id': 'vscode-chat' });
    });

    it('marks the flow denied when the device method rejects', async () => {
      loginImpl = async (options) => {
        options.onDeviceCode?.(deviceAuth);
        await flush();
        throw new OAuthAccessDeniedError('denied by user');
      };
      const svc = createService();
      await svc.startLogin('managed:github-copilot');
      await vi.waitFor(() => expect(svc.getFlow('github-copilot')?.status).toBe('denied'));
      expect(providers['managed:github-copilot']).toBeUndefined();
    });

    it('logout clears the method provider, its aliases, and a default that pointed at them', async () => {
      const svc = createService();
      await svc.startLogin('github-copilot');
      await vi.waitFor(() => expect(svc.getFlow('github-copilot')?.status).toBe('authenticated'));

      const result = await svc.logout('github-copilot');
      expect(result).toEqual({ logged_out: true, provider: 'managed:github-copilot' });
      expect(deviceMethods.logout).toHaveBeenCalledWith('managed:github-copilot');
      expect(providers['managed:github-copilot']).toBeUndefined();
      expect(models['github-copilot/gpt-4.1']).toBeUndefined();
      expect(defaultModel).toBeUndefined();
      expect(toolkit.logout).not.toHaveBeenCalled();
    });

    it('keeps an expired refreshable connection distinct from revoked credentials', async () => {
      providers['managed:openai-codex'] = { type: 'openai_responses', oauth: { storage: 'file', key: 'oauth/openai-codex' } };
      cached = 'expired-example';
      deviceMethods.connectionState.mockResolvedValue('refresh_required');
      const svc = createService();
      expect((await svc.listMethods()).find((method) => method.id === 'openai-codex')).toMatchObject({ signed_in: true, connection_state: 'refresh_required' });
      deviceMethods.connectionState.mockResolvedValue('reconnect_required');
      expect((await svc.listMethods()).find((method) => method.id === 'openai-codex')).toMatchObject({ signed_in: false, connection_state: 'reconnect_required' });
    });

    it('connects Grok through the real device manager, refreshes, reports revocation, and disconnects', async () => {
      delete providers[OAUTH_PROVIDER];
      const tokens = new Map<string, TokenInfo>();
      const makeToken = (generation: number) => `h.${Buffer.from(JSON.stringify({ sub: 'user-example', generation })).toString('base64url')}.s`;
      let grant = 0;
      let rejectRefresh = false;
      const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
        const request = new Request(input, init);
        if (request.url.endsWith('/device/code')) return new Response(JSON.stringify({ device_code: 'device-example', user_code: 'CODE-1234', verification_uri: 'https://auth.x.ai/device', expires_in: 300, interval: 1 }));
        if (request.url.endsWith('/oauth2/token')) {
          const form = new URLSearchParams(await request.text());
          if (form.get('grant_type') === 'refresh_token' && rejectRefresh) return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
          grant += 1;
          return new Response(JSON.stringify({ access_token: makeToken(grant), refresh_token: `refresh-${grant}`, expires_in: 3600 }));
        }
        expect(request.url).toBe('https://cli-chat-proxy.grok.com/v1/models');
        return new Response(JSON.stringify({ data: [{ model: 'grok-example', context_window: 256000, api_backend: 'responses' }] }));
      });
      const realMethods = new OAuthDeviceMethods({ homeDir: '/unused', storage: {
        load: async (name) => tokens.get(name), save: async (name, token) => { tokens.set(name, token); },
        remove: async (name) => { tokens.delete(name); }, list: async () => [...tokens.keys()],
      }, fetchImpl, sleep: async () => {}, disableCrossProcessLock: true });
      (toolkit as unknown as { deviceMethods: OAuthDeviceMethods }).deviceMethods = realMethods;
      const svc = createService();
      expect(await svc.startLogin('grok-build')).toMatchObject({ provider: 'managed:grok-build', status: 'pending', user_code: 'CODE-1234' });
      await vi.waitFor(() => expect(svc.getFlow('grok-build')?.status).toBe('authenticated'));
      expect(providers['managed:grok-build']).toMatchObject({ type: 'openai', baseUrl: 'https://cli-chat-proxy.grok.com/v1', oauth: { key: 'oauth/grok-build' } });
      expect(models['grok-build/grok-example']).toMatchObject({ provider: 'managed:grok-build', protocol: 'openai_responses' });
      expect((await svc.listMethods()).find((method) => method.id === 'grok-build')).toMatchObject({ signed_in: true, connection_state: 'ready', account: { state: 'known', id: 'user-example' }, quota: { state: 'unknown' } });
      await svc.resolveTokenProvider('managed:grok-build')?.getAccessToken({ force: true });
      expect(tokens.get('grok-build')?.refreshToken).toBe('refresh-2');
      expect((await svc.refreshOAuthProviderModels()).failed).toEqual([]);
      rejectRefresh = true;
      await expect(svc.resolveTokenProvider('managed:grok-build')?.getAccessToken({ force: true })).rejects.toMatchObject({ name: 'OAuthUnauthorizedError' });
      expect((await svc.listMethods()).find((method) => method.id === 'grok-build')).toMatchObject({ signed_in: false, connection_state: 'reconnect_required' });
      await svc.logout('grok-build');
      expect(providers['managed:grok-build']).toBeUndefined();
      expect(models['grok-build/grok-example']).toBeUndefined();
      expect((await svc.listMethods()).find((method) => method.id === 'grok-build')).toMatchObject({ signed_in: false, connection_state: 'signed_out' });
      expect(providers[NON_OAUTH_PROVIDER]).toMatchObject({ apiKey: 'sk-test' });
    });

    it('original Kimi source connects without account identity and preserves its slot through refresh and disconnect', async () => {
      const root = join(process.cwd(), '.tmp/original-auth-service');
      await mkdir(root, { recursive: true });
      const dir = await mkdtemp(join(root, 'kimi-'));
      const credentials = join(dir, 'credentials');
      await mkdir(credentials);
      await writeFile(join(dir, 'config.toml'), 'credentials_store = "file"\n');
      const credentialFile = join(credentials, 'kimi-code.json');
      const wire = JSON.stringify({ access_token: 'example-original-access', refresh_token: 'example-original-refresh',
        expires_at: Math.floor(Date.now() / 1000) + 7200, expires_in: 7200, scope: '', token_type: 'Bearer' });
      await writeFile(credentialFile, wire);
      const original = new LocalOriginalOAuthService({
        keyring: { load: async () => undefined, save: async () => { throw new Error('unexpected keyring write'); } },
        kimi: new KimiOriginalOAuthService(),
        parseConfig: JSON.parse,
        env: {},
      });
      (toolkit as unknown as { originalSources: LocalOriginalOAuthService }).originalSources = original;
      providers = { [NON_OAUTH_PROVIDER]: providers[NON_OAUTH_PROVIDER]! };
      models = { 'custom-default': { provider: NON_OAUTH_PROVIDER, model: 'example-model', maxContextSize: 8192 } };
      defaultModel = 'custom-default';
      const fetchMock = stubManagedModelsFetch();
      try {
        const svc = createService();
        const probe = await svc.probeOriginal({ provider: 'kimi-code', home_dir: dir });
        expect(probe).toMatchObject({ state: 'ready', account: { state: 'unknown' }, can_connect: true });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(await readFile(credentialFile, 'utf8')).toBe(wire);
        expect(await svc.connectOriginal({ provider: 'kimi-code', home_dir: dir })).toMatchObject({ state: 'ready', account: { state: 'unknown' } });
        const ref = providers[OAUTH_PROVIDER]!.oauth!;
        expect(ref.source).toMatchObject({ kind: 'local_original', provider: 'kimi-code', homeDir: dir, storageBackend: 'file' });
        expect(ref.source?.accountId).toBeUndefined();
        expect(models['kimi-code/kimi-k2']).toMatchObject({ provider: OAUTH_PROVIDER, model: 'kimi-k2' });
        expect(defaultModel).toBe('custom-default');
        expect((await svc.refreshOAuthProviderModels()).failed).toEqual([]);
        expect(providers[OAUTH_PROVIDER]!.oauth?.source).toEqual(ref.source);
        expect(defaultModel).toBe('custom-default');
        await svc.logout('kimi-code');
        expect(providers[OAUTH_PROVIDER]).toBeUndefined();
        expect(providers[NON_OAUTH_PROVIDER]).toMatchObject({ apiKey: 'sk-test' });
        expect(defaultModel).toBe('custom-default');
        expect(await readFile(credentialFile, 'utf8')).toBe(wire);
        expect(toolkit.logout).not.toHaveBeenCalled();
        await expect(original.getAccessToken(ref.source!)).rejects.toMatchObject({ name: 'OAuthUnauthorizedError' });
      } finally { await rm(dir, { recursive: true, force: true }); }
    });

    it('original source connects, refreshes models without changing identity selection, and disconnects without original logout', async () => {
      const root = join(process.cwd(), '.tmp/original-auth-service');
      await mkdir(root, { recursive: true });
      const dir = await mkdtemp(join(root, 'home-'));
      const scope = 'https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828';
      const expiresAt = Math.floor(Date.now() / 1000) + 60;
      const token = (exp: number) => `h.${Buffer.from(JSON.stringify({ sub: 'source-user', exp })).toString('base64url')}.s`;
      await writeFile(join(dir, 'auth.json'), JSON.stringify({ [scope]: { key: token(expiresAt), refresh_token: 'source-refresh',
        auth_mode: 'oidc', user_id: 'source-user', expires_at: new Date(expiresAt * 1000).toISOString(), create_time: new Date().toISOString() } }));
      let grants = 0;
      const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
        const request = new Request(input, init);
        if (request.url.endsWith('/oauth2/token')) { grants++; return Response.json({ access_token: token(expiresAt + 3600), refresh_token: 'rotated-source', expires_in: 3600 }); }
        expect(request.url).toBe('https://cli-chat-proxy.grok.com/v1/models');
        expect(request.headers.get('authorization')).toBe(`Bearer ${token(expiresAt + 3600)}`);
        return Response.json({ data: [{ model: 'grok-source', context_window: 128000 }] });
      });
      const original = new LocalOriginalOAuthService({ keyring: { load: async () => undefined, save: async () => { throw new Error('unexpected'); } },
        native: { canonicalizeOriginalHome: async (path) => path, ageEncrypt: async (value) => value, ageDecrypt: async (value) => value,
          acquireGrokAuthLock: async () => ({ release: () => {}, isCurrent: () => true }) }, parseConfig: JSON.parse, fetchImpl, env: {} });
      (toolkit as unknown as { originalSources: LocalOriginalOAuthService }).originalSources = original;
      (toolkit as unknown as { deviceMethods: OAuthDeviceMethods }).deviceMethods = new OAuthDeviceMethods({ homeDir: '/unused', fetchImpl });
      providers = { [NON_OAUTH_PROVIDER]: providers[NON_OAUTH_PROVIDER]! };
      try {
        const svc = createService();
        expect(await svc.probeOriginal({ provider: 'grok-build', home_dir: dir })).toMatchObject({ state: 'refresh_required', can_connect: true });
        expect(grants).toBe(0);
        expect(await svc.connectOriginal({ provider: 'grok-build', home_dir: dir, expected_account_id: 'source-user' })).toMatchObject({ state: 'ready' });
        const ref = providers['managed:grok-build']!.oauth!;
        expect(ref.source).toMatchObject({ kind: 'local_original', accountId: 'source-user', homeDir: dir });
        providers['managed:grok-build']!.requestIdentity = { profile: 'none' };
        expect((await svc.refreshOAuthProviderModels()).failed).toEqual([]);
        expect(providers['managed:grok-build']!.oauth?.source).toEqual(ref.source);
        expect(providers['managed:grok-build']!.requestIdentity).toEqual({ profile: 'none' });
        expect((await svc.listMethods()).find((value) => value.id === 'grok-build')).toMatchObject({ signed_in: true, auth_source: { kind: 'local_original', source_state: 'ready' }, account: { state: 'known', id: 'source-user' } });
        const before = await readFile(join(dir, 'auth.json'), 'utf8');
        await svc.logout('grok-build');
        expect(await readFile(join(dir, 'auth.json'), 'utf8')).toBe(before);
        expect(providers['managed:grok-build']).toBeUndefined();
        await expect(original.getAccessToken(ref.source!)).rejects.toMatchObject({ state: 'signed_out' });
        expect(grants).toBe(1);
      } finally { await rm(dir, { recursive: true, force: true }); }
    });

    it('uses failed rather than denied for Grok provisioning errors', async () => {
      deviceMethods.method.mockReturnValue({ ...GITHUB_COPILOT_METHOD, listModels: async () => { throw new Error('Model catalog unavailable.'); } });
      const svc = createService();
      await svc.startLogin('grok-build');
      await vi.waitFor(() => expect(svc.getFlow('grok-build')?.status).toBe('failed'));
      expect(svc.getFlow('grok-build')?.error_message).toBe('Model catalog unavailable.');
      expect(providers['managed:grok-build']).toBeUndefined();
      expect((await svc.listMethods()).find((method) => method.id === 'grok-build')).toMatchObject({ signed_in: false, connection_state: 'reconnect_required' });
    });

    it('logout wins over delayed catalog provisioning without resurrecting a provider', async () => {
      let resolveModels!: (value: unknown) => void;
      const pendingModels = new Promise((resolve) => { resolveModels = resolve; });
      deviceMethods.method.mockReturnValue({ ...GITHUB_COPILOT_METHOD, listModels: () => pendingModels });
      const svc = createService();
      await svc.startLogin('github-copilot');
      await flush();
      const logout = svc.logout('github-copilot');
      resolveModels([{ id: 'gpt-4.1', contextLength: 128000, capabilities: ['tool_use'] }]);
      await logout;
      expect(svc.getFlow('github-copilot')?.status).toBe('cancelled');
      expect(providers['managed:github-copilot']).toBeUndefined();
      expect(models['github-copilot/gpt-4.1']).toBeUndefined();
      expect(cached).toBeUndefined();
    });

    it('cancel during granted-token catalog lookup cleans the newly connected token', async () => {
      let resolveModels!: (value: unknown) => void;
      const pendingModels = new Promise((resolve) => { resolveModels = resolve; });
      deviceMethods.method.mockReturnValue({ ...GITHUB_COPILOT_METHOD, listModels: () => pendingModels });
      const svc = createService();
      await svc.startLogin('github-copilot');
      await flush();
      const cancelled = svc.cancelLogin('github-copilot');
      resolveModels([{ id: 'gpt-4.1', contextLength: 128000, capabilities: ['tool_use'] }]);
      expect(await cancelled).toEqual({ cancelled: true, status: 'cancelled' });
      expect(providers['managed:github-copilot']).toBeUndefined();
      expect(cached).toBeUndefined();
    });
  });
});

describe('AuthSummaryService', () => {
  let disposables: DisposableStore;
  let ix: TestInstantiationService;
  let providers: Record<string, ProviderConfig>;
  let models: Record<string, ModelRecord>;
  let defaultModel: string | undefined;
  let oauthStatus: ReturnType<typeof vi.fn>;
  let getCachedAccessToken: ReturnType<typeof vi.fn>;
  let reload: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    disposables = new DisposableStore();
    providers = {
      [OAUTH_PROVIDER]: {
        type: 'kimi',
        oauth: { storage: 'file', key: 'oauth/kimi-code' },
      },
      [NON_OAUTH_PROVIDER]: { type: 'openai', apiKey: 'sk-test' },
    };
    models = {
      kimi: {
        provider: OAUTH_PROVIDER,
        model: 'kimi-k2',
        protocol: 'openai',
        maxContextSize: 128000,
      },
      openai: {
        provider: NON_OAUTH_PROVIDER,
        model: 'gpt-4.1',
        protocol: 'openai',
        maxContextSize: 128000,
      },
    };
    defaultModel = 'kimi';
    oauthStatus = vi.fn();
    getCachedAccessToken = vi.fn().mockResolvedValue(undefined);
    reload = vi.fn().mockResolvedValue(undefined);
    ix = createServices(disposables, {
      additionalServices: (reg) => {
        reg.definePartialInstance(IProviderService, {
          get: ((name: string) => providers[name]) as IProviderService['get'],
          list: (() => providers) as IProviderService['list'],
          getDefaultProvider: () => undefined,
        });
        reg.definePartialInstance(IModelService, {
          resolveId: ((id: string) => {
            if (models[id] !== undefined) return id;
            if (id.includes('/')) return undefined;
            const matches = Object.keys(models).filter(
              (candidate) => candidate.endsWith(`/${id}`) || models[candidate]?.model === id,
            );
            return matches.length === 1 ? matches[0] : undefined;
          }) as IModelService['resolveId'],
          get: ((id: string) => models[id]) as IModelService['get'],
          list: (() => models) as IModelService['list'],
          getDefaultModel: (() => defaultModel) as IModelService['getDefaultModel'],
        });
        reg.definePartialInstance(IConfigService, {
          get: ((domain: string) => {
            if (domain === MODELS_SECTION) return models;
            if (domain === 'defaultModel') return defaultModel;
            return undefined;
          }) as IConfigService['get'],
          reload: reload as unknown as IConfigService['reload'],
          onDidChangeConfiguration: (() => ({ dispose: () => { } })) as IConfigService['onDidChangeConfiguration'],
          onDidSectionChange: (() => ({ dispose: () => { } })) as IConfigService['onDidSectionChange'],
        });
        reg.definePartialInstance(IOAuthService, {
          status: oauthStatus as unknown as IOAuthService['status'],
          getCachedAccessToken: getCachedAccessToken as unknown as IOAuthService['getCachedAccessToken'],
        });
        reg.definePartialInstance(ILogService, {
          info: vi.fn(),
          warn: vi.fn(),
          debug: vi.fn(),
          error: vi.fn(),
        });
        reg.define(IAuthSummaryService, AuthSummaryService);
      },
    });
  });
  afterEach(() => disposables.dispose());

  function createSummary(): IAuthSummaryService {
    return ix.get(IAuthSummaryService);
  }

  it('summarize reports status only for providers configured with oauth', async () => {
    oauthStatus.mockResolvedValue({ loggedIn: true, provider: OAUTH_PROVIDER });
    const result = await createSummary().summarize();
    expect(result).toEqual([{ loggedIn: true, provider: OAUTH_PROVIDER }]);
    expect(oauthStatus).toHaveBeenCalledWith(OAUTH_PROVIDER);
    expect(oauthStatus).not.toHaveBeenCalledWith(NON_OAUTH_PROVIDER);
  });

  it('summarize skips providers whose status throws', async () => {
    const OTHER_OAUTH = 'kimi-code-anthropic';
    providers[OTHER_OAUTH] = {
      type: 'kimi',
      oauth: { storage: 'file', key: 'oauth/kimi-code' },
    };
    oauthStatus.mockImplementation((name: string) => {
      if (name === OTHER_OAUTH) throw new Error('No OAuth manager configured');
      return { loggedIn: true, provider: name };
    });
    const result = await createSummary().summarize();
    expect(result).toEqual([{ loggedIn: true, provider: OAUTH_PROVIDER }]);
    expect(oauthStatus).toHaveBeenCalledWith(OAUTH_PROVIDER);
    expect(oauthStatus).toHaveBeenCalledWith(OTHER_OAUTH);
  });

  it('ensureReady throws provisioning_required when provider-backed config has no providers', async () => {
    providers = {};
    await expect(createSummary().ensureReady()).rejects.toMatchObject({
      code: 'auth.provisioning_required',
      details: undefined,
    });
    expect(oauthStatus).not.toHaveBeenCalled();
    expect(getCachedAccessToken).not.toHaveBeenCalled();
  });

  it('ensureReady throws model_not_resolved when the default model alias is missing', async () => {
    defaultModel = 'missing';

    await expect(createSummary().ensureReady()).rejects.toMatchObject({
      code: 'auth.model_not_resolved',
      details: { model_id: 'missing' },
    });
    expect(getCachedAccessToken).not.toHaveBeenCalled();
  });

  it('ensureReady throws model_not_resolved when the model provider is missing', async () => {
    delete providers[OAUTH_PROVIDER];

    await expect(createSummary().ensureReady()).rejects.toMatchObject({
      code: 'auth.model_not_resolved',
      details: { model_id: 'kimi', provider_id: OAUTH_PROVIDER },
    });
    expect(getCachedAccessToken).not.toHaveBeenCalled();
  });

  it('ensureReady throws token_missing when an oauth provider has no cached token', async () => {
    await expect(createSummary().ensureReady()).rejects.toMatchObject({
      code: 'auth.token_missing',
      details: { provider_id: OAUTH_PROVIDER },
    });
    expect(getCachedAccessToken).toHaveBeenCalledWith(OAUTH_PROVIDER, {
      storage: 'file',
      key: 'oauth/kimi-code',
    });
  });

  it('ensureReady propagates cached token read failures', async () => {
    getCachedAccessToken.mockRejectedValue(new Error('token store unreadable'));

    await expect(createSummary().ensureReady()).rejects.toThrow('token store unreadable');
    expect(getCachedAccessToken).toHaveBeenCalledWith(OAUTH_PROVIDER, {
      storage: 'file',
      key: 'oauth/kimi-code',
    });
  });

  it('ensureReady accepts provider api keys', async () => {
    await expect(createSummary().ensureReady('openai')).resolves.toBeUndefined();
    expect(getCachedAccessToken).not.toHaveBeenCalled();
  });

  it('ensureReady shares default-provider precedence with explicit and flat model routing', async () => {
    ix.stub(IProviderService, 'getDefaultProvider', () => NON_OAUTH_PROVIDER);
    models['implicit'] = { model: 'remote', protocol: 'openai', maxContextSize: 8192 };
    await expect(createSummary().ensureReady('implicit')).resolves.toBeUndefined();
    await expect(createSummary().ensureReady('kimi')).rejects.toMatchObject({ code: 'auth.token_missing', details: { provider_id: OAUTH_PROVIDER } });
    delete providers[NON_OAUTH_PROVIDER]!.apiKey;
    await expect(createSummary().ensureReady('implicit')).rejects.toMatchObject({ code: 'auth.token_missing', details: { provider_id: NON_OAUTH_PROVIDER } });
    ix.stub(IProviderService, 'getDefaultProvider', () => undefined);
    models['flat'] = { model: 'remote', protocol: 'openai', baseUrl: 'https://flat.example.test/v1', apiKey: 'flat-key' };
    await expect(createSummary().ensureReady('flat')).resolves.toBeUndefined();
  });

  it('ensureReady accepts cached oauth tokens', async () => {
    getCachedAccessToken.mockResolvedValue('access-token');
    await expect(createSummary().ensureReady('kimi')).resolves.toBeUndefined();
    expect(getCachedAccessToken).toHaveBeenCalledWith(OAUTH_PROVIDER, {
      storage: 'file',
      key: 'oauth/kimi-code',
    });
  });

  it('ensureReady resolves a bare default_model to its canonical entry', async () => {
    models = { 'managed/kimi': models['kimi']! };
    defaultModel = 'kimi';
    getCachedAccessToken.mockResolvedValue('access-token');

    await expect(createSummary().ensureReady()).resolves.toBeUndefined();
    expect(getCachedAccessToken).toHaveBeenCalledWith(OAUTH_PROVIDER, {
      storage: 'file',
      key: 'oauth/kimi-code',
    });
  });
});

describe('AuthLegacyService', () => {
  let disposables: DisposableStore;
  let ix: TestInstantiationService;
  let providers: Record<string, ProviderConfig>;
  let defaultModel: string | undefined;
  let oauthStatus: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    disposables = new DisposableStore();
    providers = {};
    defaultModel = undefined;
    oauthStatus = vi.fn();
    ix = createServices(disposables, {
      additionalServices: (reg) => {
        reg.definePartialInstance(IProviderService, {
          list: (() => providers) as IProviderService['list'],
          getDefaultProvider: () => undefined,
        });
        reg.definePartialInstance(IModelService, {
          ready: Promise.resolve(),
          getDefaultModel: (() => defaultModel) as IModelService['getDefaultModel'],
        });
        reg.definePartialInstance(IConfigService, {
          ready: Promise.resolve(),
          get: ((domain: string) =>
            domain === 'defaultModel' ? defaultModel : undefined) as IConfigService['get'],
        });
        reg.definePartialInstance(IOAuthService, {
          status: oauthStatus as unknown as IOAuthService['status'],
        });
        reg.define(IAuthLegacyService, AuthLegacyService);
      },
    });
  });
  afterEach(() => disposables.dispose());

  function createService(): IAuthLegacyService {
    return ix.get(IAuthLegacyService);
  }

  it('returns an empty snapshot when no providers are configured', async () => {
    await expect(createService().get()).resolves.toEqual({
      ready: false,
      providers_count: 0,
      default_model: null,
      managed_provider: null,
    });
    expect(oauthStatus).not.toHaveBeenCalled();
  });

  it('counts every configured provider, not only oauth ones', async () => {
    providers = {
      [OAUTH_PROVIDER]: { type: 'kimi', oauth: { storage: 'file', key: 'oauth/kimi-code' } },
      [NON_OAUTH_PROVIDER]: { type: 'openai', apiKey: 'sk-test' },
    };
    oauthStatus.mockResolvedValue({ loggedIn: false });
    const summary = await createService().get();
    expect(summary.providers_count).toBe(2);
  });

  it('reflects the configured default model', async () => {
    providers = { [NON_OAUTH_PROVIDER]: { type: 'kimi', apiKey: 'sk-test' } };
    defaultModel = 'k2';
    const summary = await createService().get();
    expect(summary.default_model).toBe('k2');
    expect(summary.managed_provider).toBeNull();
    expect(summary.ready).toBe(true);
  });

  it('is not ready when a provider exists but no default model is set', async () => {
    providers = { [NON_OAUTH_PROVIDER]: { type: 'kimi', apiKey: 'sk-test' } };
    const summary = await createService().get();
    expect(summary.providers_count).toBe(1);
    expect(summary.default_model).toBeNull();
    expect(summary.managed_provider).toBeNull();
    expect(summary.ready).toBe(false);
  });

  it('surfaces managed_provider.unauthenticated when configured without a cached token', async () => {
    providers = {
      [OAUTH_PROVIDER]: { type: 'kimi', oauth: { storage: 'file', key: 'oauth/kimi-code' } },
    };
    oauthStatus.mockResolvedValue({ loggedIn: false });
    const summary = await createService().get();
    expect(summary.managed_provider).toEqual({
      name: OAUTH_PROVIDER,
      status: 'unauthenticated',
    });
    expect(summary.ready).toBe(false);
  });

  it('surfaces managed_provider.authenticated when a cached token exists', async () => {
    providers = {
      [OAUTH_PROVIDER]: { type: 'kimi', oauth: { storage: 'file', key: 'oauth/kimi-code' } },
    };
    defaultModel = 'k2';
    oauthStatus.mockResolvedValue({ loggedIn: true, provider: OAUTH_PROVIDER });
    const summary = await createService().get();
    expect(summary.managed_provider).toEqual({
      name: OAUTH_PROVIDER,
      status: 'authenticated',
    });
    expect(summary.ready).toBe(true);
  });

  it('treats a throwing oauth status as unauthenticated', async () => {
    providers = {
      [OAUTH_PROVIDER]: { type: 'kimi', oauth: { storage: 'file', key: 'oauth/kimi-code' } },
    };
    oauthStatus.mockRejectedValue(new Error('token storage unavailable'));
    await expect(createService().get()).resolves.toMatchObject({
      managed_provider: { name: OAUTH_PROVIDER, status: 'unauthenticated' },
    });
  });
});
