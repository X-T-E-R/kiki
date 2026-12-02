import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DisposableStore } from '#/_base/di/lifecycle';
import { createServices, type TestInstantiationService } from '#/_base/di/test';
import { Emitter } from '#/_base/event';
import { IConfigService, type ConfigChangedEvent } from '#/app/config/config';
import { NB_SEARCH_SECTION, NB_SEARCH_SOURCE_SECTION, NbSearchConfigSchema, type NbSearchConfig } from '#/app/nbSearch/configSection';
import { resolveNbSearchCapturedConfig, resolveNbSearchConfig } from '#/app/nbSearch/donorConfig';
import { applyLocalCredentials, LocalCredentialError } from '#/app/nbSearch/localCredentials';
import { managedBinding } from '#/app/nbSearch/managedCredentials';
import { createHostedCapturedNbSearchRuntime } from '#/app/nbSearch/runtimeLauncher';
import { INbSearchService } from '#/app/nbSearch/nbSearch';
import { NbSearchService } from '#/app/nbSearch/nbSearchService';
import { INbSearchSourceStore, NbSearchSourceStore } from '#/app/nbSearch/sourceStore';
import { HostFileSystem } from '#/os/backends/node-local/hostFsService';
import { IHostFileSystem } from '#/os/interface/hostFileSystem';
import { FileStorageService } from '#/persistence/backends/node-fs/fileStorageService';
import { IFileSystemStorageService } from '#/persistence/interface/storage';

async function startStubServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void,
): Promise<{ readonly baseUrl: string; readonly close: () => Promise<void>; readonly requests: { method: string; url: string; headers: IncomingMessage['headers']; body: string }[] }> {
  const requests: { method: string; url: string; headers: IncomingMessage['headers']; body: string }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({ method: req.method ?? 'GET', url: req.url ?? '/', headers: req.headers, body });
      handler(req, res, body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${String(address.port)}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

describe('nb-search 0.6.0 integration (compat: tolerant, metadata, split URLs, probe)', () => {
  let home: string;
  let kikiHome: string;
  let disposables: DisposableStore;
  let ix: TestInstantiationService;
  let nbConfig: NbSearchConfig | undefined;
  let reuseLocal = true;
  let configChanges: Emitter<ConfigChangedEvent>;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'nb-search-060-local-'));
    kikiHome = await mkdtemp(join(tmpdir(), 'nb-search-060-kiki-'));
    vi.stubEnv('NB_SEARCH_HOME', home);
    vi.stubEnv('NB_SEARCH_CONFIG', undefined);
    nbConfig = undefined;
    reuseLocal = true;
    disposables = new DisposableStore();
    configChanges = disposables.add(new Emitter<ConfigChangedEvent>());
    ix = createServices(disposables, {
      additionalServices: (reg) => {
        reg.definePartialInstance(IConfigService, {
          ready: Promise.resolve(),
          onDidChangeConfiguration: configChanges.event,
          get: (<T,>(domain: string) => {
            if (domain === NB_SEARCH_SECTION) return nbConfig as T;
            if (domain === NB_SEARCH_SOURCE_SECTION) return { reuse_local_config: reuseLocal } as T;
            return undefined as T;
          }) as IConfigService['get'],
        });
        reg.defineInstance(IHostFileSystem, new HostFileSystem());
        reg.defineInstance(IFileSystemStorageService, new FileStorageService(kikiHome));
        reg.define(INbSearchSourceStore, NbSearchSourceStore);
        reg.define(INbSearchService, NbSearchService);
      },
    });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await disposables.dispose();
    await rm(home, { recursive: true, force: true });
    await rm(kikiHome, { recursive: true, force: true });
  });

  it('exposes all 34 built-in provider metadata entries including custom-http schema', async () => {
    const service = ix.get(INbSearchService);
    const caps = await service.capabilities();
    const metadata = caps.providers.metadata ?? [];
    expect(metadata.length).toBe(34);
    const ids = new Set(metadata.map((entry) => entry.provider_id));
    for (const id of ['keenable', 'tinyfish', 'parallel', 'perplexity', 'octen', 'brave', 'firecrawl', 'searxng', 'serper', 'nimble', 'you', 'linkup', 'deepseek', 'valyu', 'kagi', 'bocha', 'hackernews', 'wikipedia', 'custom-http']) {
      expect(ids.has(id)).toBe(true);
    }
    const custom = metadata.find((entry) => entry.provider_id === 'custom-http');
    expect(custom?.supports_split_base_urls).toBe(true);
    expect(custom?.option_json_schema).toBeDefined();
    const serper = metadata.find((entry) => entry.provider_id === 'serper');
    expect(serper?.supports_split_base_urls).toBe(true);
    expect(serper?.default_search_base_url).toBe('https://google.serper.dev');
    expect(serper?.default_fetch_base_url).toBe('https://scrape.serper.dev');
  });

  it('uses compat: tolerant for future unknown provider_id, lane, and fetch_chain entries with non-fatal warnings', async () => {
    await writeFile(join(home, 'config.json'), JSON.stringify({
      future_top_level_flag: true,
      provider_instances: {
        'future-engine.default': {
          provider_id: 'future-engine-v9',
          enabled: true,
          options: {},
        },
      },
      lanes: {
        'future-engine.search': {
          provider_instance_id: 'future-engine.default',
          operation_id: 'search',
          latency: 'fast',
          cost: 'free',
        },
      },
      defaults: {
        search_lane: 'future-engine.search',
        search_lane_fallbacks: ['nonexistent.lane', 'hackernews.search'],
        fetch_chain: [
          { input_kind: 'url', representation: 'markdown', pipelines: ['future.reader', 'direct.fetch'] },
        ],
      },
    }));

    const service = ix.get(INbSearchService);
    const caps = await service.capabilities();
    expect(caps.config_source?.availability).toBe('ready');
    expect(caps.config_source?.issues).not.toContain('EFFECTIVE_CONFIG_INVALID');
    expect(caps.search.default_lane).toBe('hackernews.search');
    const urlMarkdownChain = caps.fetch.chains.find((c) => c.input_kind === 'url' && c.representation === 'markdown');
    expect(urlMarkdownChain?.pipelines).toEqual(['direct.fetch']);

    const warningCodes = new Set((caps.warnings ?? []).map((w) => w.code));
    expect(warningCodes.has('UNKNOWN_CONFIG_FIELD')).toBe(true);
    expect(warningCodes.has('UNKNOWN_PROVIDER')).toBe(true);
    expect(warningCodes.has('UNKNOWN_PIPELINE')).toBe(true);
    expect(warningCodes.has('FALLBACK_SELECTED')).toBe(true);
    expect(caps.config_source?.warnings?.length).toBeGreaterThan(0);

    const status = await service.test();
    expect(status.search.available).toBe(true);
    expect(status.search.selection).toBe('hackernews.search');
    expect(status.fetch.available).toBe(true);
  });

  it('keeps strict config write validation for unknown lanes and unknown options on known providers', async () => {
    const service = ix.get(INbSearchService);
    expect(NbSearchConfigSchema.safeParse({
      provider_instances: { 'openai-compatible.default': { options: { token: 'YOUR_API_KEY' } } },
    }).success).toBe(false);
    await expect(service.validateConfiguration({
      defaults: { search_lane: 'unregistered.search' },
    }, false)).rejects.toThrow();
  });

  it('accepts split search_base_url/fetch_base_url, auth modes, and custom-http in schema and binding', () => {
    const patch = NbSearchConfigSchema.parse({
      defaults: {
        search_lane: 'exa.search',
        search_lane_fallbacks: ['keenable.search', 'duckduckgo.search'],
      },
      provider_instances: {
        'exa.default': {
          provider_id: 'exa',
          enabled: true,
          search_base_url: 'https://search.example.test',
          fetch_base_url: 'https://fetch.example.test',
          auth_mode: 'auto',
          search_auth_mode: 'x-api-key',
          fetch_auth_mode: 'bearer',
          options: {},
        },
        'custom.team': {
          provider_id: 'custom-http',
          enabled: true,
          base_url: 'https://api.example.test',
          options: {
            auth: { mode: 'bearer' },
            search: {
              method: 'POST',
              path: '/v1/search',
              body: { q: '{{query}}', limit: '{{limit}}' },
              response: { results_path: 'items', url_path: 'url', title_path: 'title', snippet_path: 'snippet' },
            },
          },
        },
      },
    });
    const env = { NB_SEARCH_HOME: home };
    const resolvedA = resolveNbSearchConfig(env, undefined, patch, 'strict');
    const resolvedB = resolveNbSearchConfig(env, undefined, {
      ...patch,
      provider_instances: {
        ...patch.provider_instances,
        'exa.default': { ...patch.provider_instances!['exa.default']!, fetch_base_url: 'https://fetch-other.example.test' },
      },
    }, 'strict');
    expect(resolvedA.provider_instances['exa.default']?.search_base_url).toBe('https://search.example.test');
    expect(resolvedA.provider_instances['exa.default']?.fetch_base_url).toBe('https://fetch.example.test');
    expect(resolvedA.provider_instances['exa.default']?.search_auth_mode).toBe('x-api-key');
    expect(resolvedA.provider_instances['exa.default']?.fetch_auth_mode).toBe('bearer');
    expect(resolvedA.defaults.search_lane_fallbacks).toEqual(['keenable.search', 'duckduckgo.search']);
    expect(managedBinding(resolvedA, 'exa.default', env)).not.toBe(managedBinding(resolvedB, 'exa.default', env));
  });

  it('probes a custom-http stub server cleanly, scrubs inline API keys on errors, and enforces SSRF safety by default', async () => {
    const stub = await startStubServer((req, res) => {
      if (req.url?.startsWith('/search')) {
        if (req.headers.authorization !== 'Bearer probe-secret-token-9999') {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: `Unauthorized token ${String(req.headers.authorization ?? '')}` }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          items: [
            { url: 'https://example.com/article', title: 'Example Stub Hit', snippet: 'Verified snippet' },
          ],
        }));
        return;
      }
      if (req.url?.startsWith('/fetch')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ title: 'Fetched Page', markdown: '# Hello from stub' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const service = ix.get(INbSearchService);

      const blocked = await service.probe({
        provider_id: 'custom-http',
        base_url: stub.baseUrl,
        options: {
          search: {
            method: 'GET',
            path: '/search',
            query: { q: '{{query}}' },
            response: { results_path: 'items', url_path: 'url', title_path: 'title', snippet_path: 'snippet' },
          },
        },
        operation: 'search',
      });
      expect(blocked.ok).toBe(false);
      expect(blocked.error_code).toBe('SSRF_BLOCKED');
      expect(stub.requests).toHaveLength(0);

      const blockedMetadataIp = await service.probe({
        provider_id: 'exa',
        base_url: 'http://169.254.169.254/latest',
        operation: 'search',
      });
      expect(blockedMetadataIp.ok).toBe(false);
      expect(blockedMetadataIp.error_code).toBe('SSRF_BLOCKED');

      const succeeded = await service.probe({
        provider_id: 'custom-http',
        base_url: stub.baseUrl,
        inline_api_key: 'probe-secret-token-9999',
        options: {
          allow_private_network: true,
          auth: { mode: 'bearer' },
          search: {
            method: 'GET',
            path: '/search',
            query: { q: '{{query}}' },
            response: { results_path: 'items', url_path: 'url', title_path: 'title', snippet_path: 'snippet' },
          },
        },
        operation: 'search',
        query: 'kiki test',
      });
      expect(succeeded.ok).toBe(true);
      expect(succeeded.status).toBe('succeeded');
      expect(succeeded.operation).toBe('search');
      expect(succeeded.provider_id).toBe('custom-http');
      expect(succeeded.result_count).toBe(1);
      expect(succeeded.preview).toBeUndefined();
      expect(succeeded.latency_ms).toBeGreaterThanOrEqual(0);
      expect(JSON.stringify(succeeded)).not.toContain('probe-secret-token-9999');
      expect(JSON.stringify(succeeded)).not.toContain('Example Stub Hit');

      const authFailed = await service.probe({
        provider_id: 'custom-http',
        base_url: stub.baseUrl,
        inline_api_key: 'wrong-secret-token-8888',
        options: {
          allow_private_network: true,
          auth: { mode: 'bearer' },
          search: {
            method: 'GET',
            path: '/search',
            query: { q: '{{query}}' },
            response: { results_path: 'items', url_path: 'url', title_path: 'title', snippet_path: 'snippet' },
          },
        },
        operation: 'search',
      });
      expect(authFailed.ok).toBe(false);
      expect(authFailed.status).toBe('failed');
      expect(JSON.stringify(authFailed)).not.toContain('wrong-secret-token-8888');

      const fetchOk = await service.probe({
        provider_id: 'custom-http',
        base_url: stub.baseUrl,
        options: {
          allow_private_network: true,
          fetch: {
            method: 'POST',
            path: '/fetch',
            body: { url: '{{url}}' },
            response: { content_path: 'markdown', title_path: 'title' },
          },
        },
        operation: 'fetch',
        url: 'https://example.com/doc',
      });
      expect(fetchOk.ok).toBe(true);
      expect(fetchOk.operation).toBe('fetch');
      expect(fetchOk.result_count).toBe(1);
      expect(fetchOk.preview).toBeUndefined();
    } finally {
      await stub.close();
    }
  });

  it('refuses to send saved credentials when a probe changes the endpoint, and binds split URLs on local credentials', async () => {
    process.env['NB_SEARCH_EXA_API_KEY'] = 'saved-exa-secret-1234';
    try {
      const service = ix.get(INbSearchService);
      const redirected = await service.probe({
        instance_id: 'exa.default',
        provider_id: 'exa',
        search_base_url: 'https://redirected.example.test',
        operation: 'search',
      });
      expect(redirected.ok).toBe(false);
      expect(redirected.error_code).toBe('CREDENTIAL_BINDING_CHANGED');

      const crossProvider = await service.probe({
        instance_id: 'exa.default',
        provider_id: 'tavily',
        operation: 'search',
      });
      expect(crossProvider.ok).toBe(false);
      expect(crossProvider.error_code).toBe('CREDENTIAL_BINDING_CHANGED');

      const crossSlot = await service.probe({
        provider_id: 'custom-http',
        credential_slot_id: 'exa.default',
        base_url: 'https://api.example.test',
        options: {
          auth: { mode: 'bearer' },
          search: { method: 'GET', path: '/search', query: { q: '{{query}}' }, response: { url_path: 'url' } },
        },
        operation: 'search',
      });
      expect(crossSlot.ok).toBe(false);
      expect(crossSlot.error_code).toBe('CREDENTIAL_BINDING_CHANGED');
    } finally {
      delete process.env['NB_SEARCH_EXA_API_KEY'];
    }

    const canonical = {
      provider_instances: {
        'exa.default': { provider_id: 'exa', enabled: true, credential_slot_id: 'exa.default' },
      },
      credential_slots: {
        'exa.default': { provider_id: 'exa', env: 'NB_SEARCH_EXA_API_KEY' },
      },
    };
    const secrets = {
      schema_version: '1' as const,
      values: { NB_SEARCH_EXA_API_KEY: 'imported-exa-secret' },
    };
    expect(() => applyLocalCredentials(
      { NB_SEARCH_HOME: home },
      secrets,
      canonical,
      {
        provider_instances: {
          'exa.default': { search_base_url: 'https://override-search.example.test' },
        },
      },
      'auto',
    )).toThrow(LocalCredentialError);
  });

  it('preserves explicit unavailable search defaults alongside unrelated unknown providers and rejects known fetch pipelines as search default', () => {
    const env = { NB_SEARCH_HOME: home };
    const withUnrelatedUnknown = resolveNbSearchCapturedConfig(
      env,
      {
        defaults: { search_lane: 'exa.search' },
        provider_instances: {
          'future.default': { provider_id: 'future-search-v9', enabled: true, options: {} },
        },
        lanes: {
          'future.search': { provider_instance_id: 'future.default', operation_id: 'search', latency: 'fast', cost: 'free' },
        },
      },
      undefined,
      'auto',
    );
    expect(withUnrelatedUnknown.config.defaults.search_lane).toBe('exa.search');
    expect(withUnrelatedUnknown.warnings.some((w) => w.code === 'UNKNOWN_PROVIDER')).toBe(true);

    const badDefault = resolveNbSearchCapturedConfig(
      env,
      {
        defaults: { search_lane: 'direct.fetch' },
        provider_instances: {
          'future.default': { provider_id: 'future-search-v9', enabled: true, options: {} },
        },
      },
      undefined,
      'auto',
    );
    expect(badDefault.compat).toBe('strict');
    expect(() => createHostedCapturedNbSearchRuntime(badDefault, env)).toThrow();
  });
});
