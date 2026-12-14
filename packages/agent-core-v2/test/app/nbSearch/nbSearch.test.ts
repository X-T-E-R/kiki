import { resolveAgentProfileRoute } from '@kiki/agent-profiles/agentProfileRoute';
import { appService, createTestAgent, InMemoryWireRecordPersistence, sessionServices } from '../../harness';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import { capabilityDeltaParts } from '#/agent/contextInjector/capabilityDelta';
import { ISessionAgentProfileCatalog } from '#/session/sessionAgentProfileCatalog/sessionAgentProfileCatalog';
import { normalizeAgentProfile } from '#/app/agentProfileCatalog/agentProfileCatalog';
import { ISubagentTool } from '#/agent/tools/agent/agent';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { SyncDescriptor } from '#/_base/di/descriptors';

import {
  fetchInputSchema,
  searchInputSchema,
  type CapabilityEnvelope,
  type FetchCancelEnvelope,
  type FetchEnvelope,
  type FetchGetEnvelope,
  type FetchReadEnvelope,
  type FetchRunAsyncEnvelope,
  type FetchRunSyncEnvelope,
  type HttpRequest,
  type NbSearchRuntime,
  type SearchCancelEnvelope,
  type SearchEnvelope,
  type SearchGetEnvelope,
  type SearchInput,
  type SearchReadEnvelope,
  type SearchRunAsyncEnvelope,
  type SearchRunSyncEnvelope,
} from '@nb-corp/nb-search';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { IAgentRuntimeService } from '#/agent/runtimeBinding/agentRuntime';
import { FetchURLTool } from '#/agent/tools/fetch-url/fetchUrlTool';
import { ISessionWorkspaceContext } from '#/session/workspaceContext/workspaceContext';
import { IFetchURLTool } from '#/agent/tools/fetch-url/fetch-url';
import { IWebSearchTool } from '#/agent/tools/web-search/web-search';
import { WebSearchTool } from '#/agent/tools/web-search/webSearchTool';
import { DisposableStore } from '#/_base/di/lifecycle';
import { createServices, type TestInstantiationService } from '#/_base/di/test';
import { Emitter, Event } from '#/_base/event';
import { ErrorCodes } from '#/errors';
import { IConfigService, type ConfigChangedEvent } from '#/app/config/config';
import { NB_SEARCH_SECTION, NB_SEARCH_SOURCE_SECTION } from '#/app/nbSearch/configSection';
import { INbSearchService, type NbSearchTestStatus } from '#/app/nbSearch/nbSearch';
import { parseNativeFetchInput, parseNativeSearchInput, type NativeFetchInput, type NativeSearchInput } from '#/app/nbSearch/nativeInput';
import { NbSearchService } from '#/app/nbSearch/nbSearchService';
import { INbSearchSourceStore, NbSearchSourceStore } from '#/app/nbSearch/sourceStore';
import { IHostFileSystem } from '#/os/interface/hostFileSystem';
import { HostFileSystem } from '#/os/backends/node-local/hostFsService';
import { applyLocalCredentials } from '#/app/nbSearch/localCredentials';
import { NbSearchCredentialFileStore } from '#/app/nbSearch/credentialFileStore';
import { resolveNbSearchConfig, resolveNbSearchCapturedConfig, nbSearchConfigRevision } from '#/app/nbSearch/donorConfig';
import { managedBinding, NbSearchManagedCredentials } from '#/app/nbSearch/managedCredentials';
import { copyNbSearchEnvironment } from '#/app/nbSearch/environment';
import { IFileSystemStorageService, StorageError, StorageErrors } from '#/persistence/interface/storage';
import { FileStorageService } from '#/persistence/backends/node-fs/fileStorageService';
import {
  DEFAULT_TOOL_RESULT_MAX_RETAINED_CHARS,
  type ExecutableToolContext,
  type ExecutableToolResult,
  type ToolExecution,
} from '#/tool/toolContract';

const { createRuntimeMock } = vi.hoisted(() => ({ createRuntimeMock: vi.fn() }));

vi.mock('@nb-corp/nb-search', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nb-corp/nb-search')>()),
  createCapturedNbSearchRuntime: (captured: import('@nb-corp/nb-search').ResolvedConfiguration, options: import('@nb-corp/nb-search').CreateNbSearchRuntimeOptions) => createRuntimeMock({ ...options, config: captured.config, captured }),
}));

const CAPABILITIES: CapabilityEnvelope = {
  schema_version: '3.0',
  revision: 'config-test',
  providers: { descriptors: [], instances: [] },
  search: {
    default_lane: 'exa.search',
    lanes: [
      {
        id: 'exa.search',
        output: { channel: 'results', schema_id: 'nb-search.results@1' },
        execution_modes: ['sync'],
        availability: 'ready',
        issues: [],
        latency: 'fast',
        cost: 'cheap',
      },
    ],
    presets: [],
    limits: { max_queries: 64, max_results: 100, max_timeout_ms: 3_600_000, max_inline_bytes: 65_536 },
  },
  fetch: {
    default_representation: 'markdown',
    inputs: [{ kind: 'url', enabled: true, max_bytes: 2_097_152 }],
    chains: [
      { input_kind: 'url', representation: 'markdown', pipelines: ['direct.fetch', 'jina.reader'] },
    ],
    pipelines: [
      {
        id: 'direct.fetch',
        input_kinds: ['url'],
        media_types: ['text/html', 'text/plain'],
        representations: ['markdown', 'text'],
        execution_modes: ['sync', 'async'],
        egress: 'url',
        stages: [{ id: 'direct-http', role: 'acquire' }],
        availability: 'ready',
        issues: [],
        latency: 'fast',
        cost: 'free',
      },
      {
        id: 'jina.reader',
        input_kinds: ['url'],
        media_types: ['text/html'],
        representations: ['markdown', 'text'],
        execution_modes: ['sync', 'async'],
        egress: 'url',
        stages: [{ id: 'jina-reader', role: 'reader' }],
        availability: 'unavailable',
        issues: [{ code: 'LANE_NOT_CONFIGURED' }],
        latency: 'medium',
        cost: 'free',
      },
    ],
    limits: {
      max_source_bytes: 2_097_152,
      max_response_bytes: 2_097_152,
      max_content_chars: 200_000,
      max_redirects: 5,
      max_timeout_ms: 60_000,
      max_inline_bytes: 65_536,
    },
  },
  jobs: { result_ttl_seconds: 259_200, cancel_supported: true },
};

function searchEnvelope(status: SearchRunSyncEnvelope['status']): SearchRunSyncEnvelope {
  const results = status === 'empty' || status === 'failed' ? [] : [
    {
      title: 'Example',
      url: 'https://example.com/result',
      snippet: 'Example snippet',
      site_name: 'Example Site',
      published_at: '2026-09-04',
      evidence_groups: ['exa'],
      provenance: [
        {
          lane: 'exa.search',
          provider_instance_id: 'exa.default',
          query_index: 0,
          rank: 1,
          original_url: 'https://example.com/result',
          evidence_groups: ['exa'],
        },
      ],
    },
  ];
  return {
    schema_version: '3.0',
    action: 'run',
    execution: 'sync',
    selection: { source: 'default', lanes: ['exa.search'] },
    status,
    output: {
      channel: 'results',
      schema_id: 'nb-search.results@1',
      status,
      lanes: ['exa.search'],
      results,
      lane_outcomes: [],
      merge_summary: {
        input_rows: results.length,
        canonical_dedup: results.length,
        independent_evidence_groups: results.length,
        result_count: results.length,
      },
      hints: [],
    },
    hints: [],
  };
}

function typedSearchEnvelope(
  status: SearchRunSyncEnvelope['status'] = 'succeeded',
): SearchRunSyncEnvelope {
  return {
    schema_version: '3.0',
    action: 'run',
    execution: 'sync',
    selection: { source: 'default', lanes: ['context7.docs'] },
    status,
    output: {
      channel: 'typed',
      lane: 'context7.docs',
      schema_id: 'nb-search.docs-context@1',
      status,
      data: {
        library: { id: '/example/library', title: 'Example Library' },
        content: '### Example\n\nTyped documentation content.',
        sources: [{ url: 'https://example.com/docs', title: 'Example docs' }],
      },
      lane_outcomes: [],
      hints: [],
    },
    hints: [],
  };
}

function fetchEnvelope(status: FetchRunSyncEnvelope['status'], content = 'BODY'): FetchRunSyncEnvelope {
  return {
    schema_version: '3.0',
    mode: 'fetch',
    action: 'run',
    execution: 'sync',
    selection: { source: 'default' },
    status,
    lane_outcomes: [],
    documents: content.length === 0 ? [] : [
      {
        url: 'https://example.com',
        final_url: 'https://example.com',
        content,
        content_type: 'text/html',
        media_type: 'text/html',
        representation: 'markdown',
        format: 'text',
        byte_length: content.length,
        truncated: status === 'partial',
        warnings: [],
        source_lane: 'direct.fetch',
      },
    ],
    hints: [],
  };
}

function testStatus(): NbSearchTestStatus {
  return {
    revision: 'config-test',
    search: { configured: true, available: true, selection: 'exa.search', issues: [] },
    fetch: {
      configured: true,
      available: true,
      selection: 'direct.fetch -> jina.reader',
      issues: ['LANE_NOT_CONFIGURED'],
    },
  };
}

function stubService(overrides: Partial<INbSearchService> = {}): INbSearchService {
  return {
    _serviceBrand: undefined,
    search: vi.fn().mockResolvedValue(searchEnvelope('succeeded')),
    fetch: vi.fn().mockResolvedValue(fetchEnvelope('succeeded')),
    capabilities: vi.fn().mockResolvedValue(CAPABILITIES),
    prepareToolDescriptions: vi.fn().mockResolvedValue(undefined),
    resolveFetchFile: vi.fn().mockResolvedValue(undefined),
    captureFetchFileIdentity: vi.fn().mockResolvedValue({ dev: '1', ino: '1' }),
    toolDescription: () => 'Fixture capability snapshot',
    test: vi.fn().mockResolvedValue(testStatus()),
    probe: vi.fn().mockResolvedValue({ ok: true, operation: 'search', provider_id: 'exa', latency_ms: 1, status: 'succeeded', result_count: 1 }),
    keyUsage: vi.fn().mockResolvedValue({ provider_instance_id: 'exa.default', provider_id: 'exa', balance_supported: false, keys: [] }),
    validateConfiguration: vi.fn().mockResolvedValue(undefined),
    quotaSources: vi.fn().mockResolvedValue([]),
    readManagedCredential: vi.fn().mockResolvedValue(undefined),
    writeManagedCredential: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

async function execute(execution: ToolExecution | Promise<ToolExecution>, signal: AbortSignal): Promise<ExecutableToolResult> {
  const resolved = await execution;
  if (resolved.isError === true) return resolved;
  const context: ExecutableToolContext = { turnId: 0, toolCallId: 'call_test', signal };
  return resolved.execute(context);
}

const toolSchemaAjv = new Ajv({ strict: false, allErrors: true });
addFormats(toolSchemaAjv);

function expectToolParametersToAccept(parameters: Record<string, unknown>, input: unknown): void {
  const validate = toolSchemaAjv.compile(parameters);
  expect(validate(input), JSON.stringify(validate.errors)).toBe(true);
}

const SEARCH_JOB_ID = '123e4567-e89b-42d3-a456-426614174000';
const FETCH_JOB_ID = '223e4567-e89b-42d3-a456-426614174000';
const JOB_CREATED_AT = '2026-09-04T00:00:00.000Z';
const JOB_UPDATED_AT = '2026-09-04T00:00:01.000Z';

const SEARCH_INPUT_CASES = [
  { name: 'minimal run', input: { query: 'example query' } },
  {
    name: 'array query with lanes and limits',
    input: {
      action: 'run',
      query: ['first query', 'second query'],
      lanes: ['exa.search', 'context7.docs'],
      freshness: 'pd',
      timeout_ms: 1_000,
      max_results: 25,
    },
  },
  { name: 'preset run', input: { action: 'run', query: 'preset query', preset: 'research' } },
  {
    name: 'async run with idempotency',
    input: { action: 'run', query: 'async query', execution: 'async', idempotency_key: 'search-async-1' },
  },
  { name: 'get job', input: { action: 'get', job_id: SEARCH_JOB_ID } },
  { name: 'read job', input: { action: 'read', job_id: SEARCH_JOB_ID, cursor: 'cursor-1', page_size: 20 } },
  { name: 'cancel job', input: { action: 'cancel', job_id: SEARCH_JOB_ID } },
] as const satisfies readonly { name: string; input: NativeSearchInput }[];

const FETCH_INPUT_CASES = [
  { name: 'minimal url shorthand', input: { url: 'https://example.com' } },
  {
    name: 'url source with omitted action',
    input: {
      source: {
        kind: 'url',
        url: 'https://example.com/raw.c',
      },
      representation: 'text',
      max_content_chars: 200_000,
    },
  },
  {
    name: 'url shorthand with execution controls',
    input: {
      url: 'https://example.com/article',
      pipeline: 'direct.fetch',
      representation: 'text',
      execution: 'async',
      idempotency_key: 'fetch-url-1',
      timeout_ms: 1_000,
      max_content_chars: 5_000,
    },
  },
  {
    name: 'inline text source',
    input: {
      action: 'run',
      source: {
        kind: 'inline_text',
        content: '<p>Inline body</p>',
        media_type: 'text/html',
        base_url: 'https://example.com/base',
      },
      pipeline: 'direct.fetch',
      representation: 'markdown',
      execution: 'sync',
      timeout_ms: 1_000,
      max_content_chars: 5_000,
    },
  },
  {
    name: 'inline text source with omitted action',
    input: {
      source: {
        kind: 'inline_text',
        content: 'Inline plain body',
        media_type: 'text/plain',
      },
      representation: 'text',
    },
  },
  {
    name: 'inline bytes source',
    input: {
      action: 'run',
      source: {
        kind: 'inline_bytes',
        content_base64: 'SGVsbG8=',
        media_type: 'text/plain',
        filename: 'example.txt',
      },
      pipeline: 'direct.fetch',
      representation: 'text',
      execution: 'async',
      idempotency_key: 'fetch-bytes-1',
      timeout_ms: 1_000,
      max_content_chars: 5_000,
    },
  },
  { name: 'get job', input: { action: 'get', job_id: FETCH_JOB_ID } },
  { name: 'read job', input: { action: 'read', job_id: FETCH_JOB_ID, cursor: 'cursor-1', page_size: 20 } },
  { name: 'cancel job', input: { action: 'cancel', job_id: FETCH_JOB_ID } },
] as const satisfies readonly { name: string; input: NativeFetchInput }[];

function searchEnvelopeForInput(input: SearchInput): SearchEnvelope {
  if (input.action === 'run' && input.execution === 'async') {
    const envelope: SearchRunAsyncEnvelope = {
      schema_version: '3.0',
      action: 'run',
      execution: 'async',
      status: 'queued',
      job: { job_id: SEARCH_JOB_ID, state: 'queued', created_at: JOB_CREATED_AT },
      poll_after_ms: 250,
      hints: [],
    };
    return envelope;
  }
  if (input.action === 'run') return searchEnvelope('succeeded');
  if (input.action === 'get') {
    const envelope: SearchGetEnvelope = {
      schema_version: '3.0',
      action: 'get',
      job_id: SEARCH_JOB_ID,
      state: 'running',
      cancel_requested: false,
      created_at: JOB_CREATED_AT,
      updated_at: JOB_UPDATED_AT,
      poll_after_ms: 250,
    };
    return envelope;
  }
  if (input.action === 'read') {
    const envelope: SearchReadEnvelope = {
      schema_version: '3.0',
      action: 'read',
      job_id: SEARCH_JOB_ID,
      state: 'succeeded',
      chunks: [{ index: 0, offset: 0, byte_length: 3, data_base64: 'YWJj' }],
      next_cursor: 'cursor-next',
    };
    return envelope;
  }
  const envelope: SearchCancelEnvelope = {
    schema_version: '3.0',
    action: 'cancel',
    job_id: SEARCH_JOB_ID,
    state: 'cancelled',
    cancel_requested: true,
  };
  return envelope;
}

function fetchEnvelopeForInput(input: { action: 'run' | 'get' | 'read' | 'cancel'; execution?: 'sync' | 'async' }): FetchEnvelope {
  if (input.action === 'run' && input.execution === 'async') {
    const envelope: FetchRunAsyncEnvelope = {
      schema_version: '3.0',
      mode: 'fetch',
      action: 'run',
      execution: 'async',
      status: 'queued',
      schema_id: 'nb-search.fetch@1',
      job: { job_id: FETCH_JOB_ID, state: 'queued', created_at: JOB_CREATED_AT },
      poll_after_ms: 250,
      hints: [],
    };
    return envelope;
  }
  if (input.action === 'run') return fetchEnvelope('succeeded', 'INLINE BODY');
  if (input.action === 'get') {
    const envelope: FetchGetEnvelope = {
      schema_version: '3.0',
      mode: 'fetch',
      action: 'get',
      job_id: FETCH_JOB_ID,
      state: 'running',
      cancel_requested: false,
      created_at: JOB_CREATED_AT,
      updated_at: JOB_UPDATED_AT,
      poll_after_ms: 250,
    };
    return envelope;
  }
  if (input.action === 'read') {
    const envelope: FetchReadEnvelope = {
      schema_version: '3.0',
      mode: 'fetch',
      action: 'read',
      job_id: FETCH_JOB_ID,
      state: 'succeeded',
      chunks: [{ index: 0, offset: 0, byte_length: 3, data_base64: 'YWJj' }],
      next_cursor: 'cursor-next',
    };
    return envelope;
  }
  const envelope: FetchCancelEnvelope = {
    schema_version: '3.0',
    mode: 'fetch',
    action: 'cancel',
    job_id: FETCH_JOB_ID,
    state: 'cancelled',
    cancel_requested: true,
  };
  return envelope;
}

describe('local CLI credential bindings', () => {
  const env = { NB_SEARCH_HOME: '/fixture/nb-search' };
  const binding = { instance: 'exa.default', provider: 'exa', slot: 'exa.default', env: 'NB_SEARCH_EXA_API_KEY', base_url: null };
  const secrets = { schema_version: '1' as const, values: { NB_SEARCH_EXA_API_KEY: 'fixture-cli-key' }, bindings: { NB_SEARCH_EXA_API_KEY: [binding] } };

  it('imports only canonical credential names and leaves the source env untouched', () => {
    const result = applyLocalCredentials(env, { ...secrets, values: { ...secrets.values, NB_SEARCH_CONFIG: '/fixture/injected.json', UNRELATED: 'fixture-extra' } }, {}, { execution: { max_concurrency: 3 } });
    expect(result.env['NB_SEARCH_EXA_API_KEY']).toBe('fixture-cli-key');
    expect(result.env['NB_SEARCH_CONFIG']).toBeUndefined();
    expect(result.env['UNRELATED']).toBeUndefined();
    expect(Object.hasOwn(env, 'NB_SEARCH_EXA_API_KEY')).toBe(false);
    expect(result.usedLocalCredentials).toBe(true);
  });

  it.each(['fixture-daemon-key', ''])('keeps explicit daemon env precedence including an empty value (%s)', (value) => {
    const result = applyLocalCredentials({ ...env, NB_SEARCH_EXA_API_KEY: value }, secrets, {}, {});
    expect(result.env['NB_SEARCH_EXA_API_KEY']).toBe(value);
    expect(result.usedLocalCredentials).toBe(false);
  });

  it.each([true, false])('rejects Kiki endpoint changes with binding metadata=%s', (withBindings) => {
    expect(() => applyLocalCredentials(env, withBindings ? secrets : { schema_version: '1', values: secrets.values }, {}, {
      provider_instances: { 'exa.default': { base_url: 'https://example.test/redirect' } },
    })).toThrow('LOCAL_CREDENTIAL_BINDING_MISMATCH');
  });

  it('rejects moving a credential to a different slot or adding a consuming instance', () => {
    expect(() => applyLocalCredentials(env, secrets, {}, {
      credential_slots: { team: { provider_id: 'exa', env: 'NB_SEARCH_EXA_API_KEY' } },
      provider_instances: { 'exa.default': { credential_slot_id: 'team' } },
    })).toThrow('LOCAL_CREDENTIAL_BINDING_MISMATCH');
    expect(() => applyLocalCredentials(env, secrets, {}, {
      provider_instances: { team: { provider_id: 'exa', credential_slot_id: 'exa.default', enabled: true, options: {} } },
    })).toThrow('LOCAL_CREDENTIAL_BINDING_MISMATCH');
  });

  it('rejects mismatched imported metadata and non-home canonical paths', () => {
    expect(() => applyLocalCredentials(env, { ...secrets, bindings: { NB_SEARCH_EXA_API_KEY: [{ ...binding, provider: 'tavily' }] } }, {}, {})).toThrow('LOCAL_CREDENTIAL_BINDING_MISMATCH');
    expect(() => applyLocalCredentials({ ...env, NB_SEARCH_CONFIG: '/fixture/custom.json' }, secrets, {}, {})).toThrow('LOCAL_CREDENTIAL_BINDING_MISMATCH');
  });

  it('rejects secret values that alter canonical options or routing paths', () => {
    expect(() => applyLocalCredentials(env, { schema_version: '1', values: { NB_SEARCH_LOG_LEVEL: 'debug' } }, {
      credential_slots: { 'exa.default': { provider_id: 'exa', env: 'NB_SEARCH_LOG_LEVEL' } },
    }, {})).toThrow('LOCAL_CREDENTIAL_CONFIG_OVERRIDE');
    expect(() => applyLocalCredentials(env, { schema_version: '1', values: { NB_SEARCH_CONFIG: '/fixture/other.json' } }, {
      credential_slots: { 'exa.default': { provider_id: 'exa', env: 'NB_SEARCH_CONFIG' } },
    }, {})).toThrow('LOCAL_CREDENTIAL_CONFIG_OVERRIDE');
  });

  it('does not change the configuration revision when importing credential-only values', () => {
    const initial = resolveNbSearchConfig(env, {}, { defaults: { search_lane: 'exa.search' } });
    const result = applyLocalCredentials(env, secrets, {}, { defaults: { search_lane: 'exa.search' } });
    expect(nbSearchConfigRevision(result.config)).toBe(nbSearchConfigRevision(initial));
  });
});

describe('NbSearchSourceStore', () => {
  let disposables: DisposableStore;
  let ix: TestInstantiationService;
  const stat = vi.fn();
  const write = vi.fn();

  beforeEach(() => {
    disposables = new DisposableStore();
    stat.mockReset();
    write.mockReset();
    for (const key of Object.keys(process.env)) if (key.toUpperCase().startsWith('NB_SEARCH_')) vi.stubEnv(key, undefined);
    vi.stubEnv('NB_SEARCH_HOME', '/fixture/nb-search');
    ix = createServices(disposables, {
      additionalServices: (reg) => {
        reg.definePartialInstance(IHostFileSystem, { stat });
        reg.definePartialInstance(IFileSystemStorageService, { pathFor: () => undefined, write, size: async () => undefined });
        reg.define(INbSearchSourceStore, NbSearchSourceStore);
      },
    });
  });

  afterEach(async () => {
    await disposables.dispose();
    vi.unstubAllEnvs();
  });

  it('fails closed when storage cannot provide a real isolated configuration path', async () => {
    const source = await ix.get(INbSearchSourceStore).withSource(false, undefined, (value) => value);
    expect(source.status).toMatchObject({ reuse_local_config: false, local_config: 'ignored', availability: 'unavailable', issues: ['ISOLATED_STORAGE_UNAVAILABLE'] });
    expect(write).not.toHaveBeenCalled();
    expect(stat).not.toHaveBeenCalled();
  });

  it('never reads local config or credentials when reuse is disabled', async () => {
    ix.get(IFileSystemStorageService).pathFor = (_scope, key) => `/fixture/cache/nb-search/${key}`;
    write.mockResolvedValue(undefined);
    const fs = ix.get(IHostFileSystem);
    fs.lstat = vi.fn();
    fs.readBytes = vi.fn();
    const source = await ix.get(INbSearchSourceStore).withSource(false, undefined, (value) => value);
    expect(source.status).toMatchObject({ availability: 'ready', local_config: 'ignored', local_credentials: 'ignored', credential_source: 'environment' });
    expect(stat).not.toHaveBeenCalled();
    expect(fs.lstat).not.toHaveBeenCalled();
    expect(fs.readBytes).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(source.env['NB_SEARCH_CONFIG']).toBe('/fixture/cache/nb-search/config.json');
    expect(source.resolved?.config).toBe(source.config);
    expect(source.resolved?.config_revision).toBe(source.expectedRevision);
  });

  it('keeps concurrent source stores on the same filesystem isolated', async () => {
    const root = resolve('.tmp');
    await mkdir(root, { recursive: true });
    const fixture = await mkdtemp(join(root, 'nb-search-source-concurrency-'));
    const firstStorage = new FileStorageService(fixture);
    const secondStorage = new FileStorageService(fixture);
    const first = new NbSearchSourceStore(firstStorage, {} as IHostFileSystem);
    const second = new NbSearchSourceStore(secondStorage, {} as IHostFileSystem);
    try {
      const sources = await Promise.all(Array.from({ length: 20 }, (_, index) => (index % 2 === 0 ? first : second)
        .withSource(false, undefined, (value) => value)));
      expect(sources.every((source) => source.status.availability === 'ready')).toBe(true);
      expect(new Set(sources.map((source) => source.resolved)).size).toBe(20);
      expect(new Set(sources.map((source) => source.resolved?.config)).size).toBe(20);
      expect(new Set(sources.map((source) => source.env['NB_SEARCH_CONFIG'])).size).toBe(1);
      expect(new Set(sources.map((source) => source.env['NB_SEARCH_HOME'])).size).toBe(1);
      expect(new Set(sources.map((source) => source.env['NB_SEARCH_JOBS_ROOT'])).size).toBe(1);
    } finally {
      await Promise.all([firstStorage.close(), secondStorage.close()]);
      await rm(fixture, { recursive: true, force: true });
    }
  });

  it('does not expose credential-bearing readers to JSON reflection calls', async () => {
    const service = ix.get(INbSearchSourceStore);
    expect(Reflect.get(service, 'resolve')).toBeUndefined();
    expect(Reflect.get(service, 'withLocalCredentials')).toBeUndefined();
    await expect(Reflect.apply(service.withSource, service, [true, undefined, null])).rejects.toMatchObject({ code: 'request.invalid' });
    expect(stat).not.toHaveBeenCalled();
  });

  it('ignores an incompatible local configuration without retaining values', async () => {
    stat.mockResolvedValue({ isFile: true, isDirectory: false, size: 2 });
    ix.get(IFileSystemStorageService).pathFor = (_scope, key) => `/fixture/cache/nb-search/${key}`;
    write.mockResolvedValue(undefined);
    const lock = vi.spyOn(NbSearchCredentialFileStore.prototype, 'assertUnlocked').mockResolvedValue();
    const read = vi.spyOn(NbSearchCredentialFileStore.prototype, 'read').mockImplementation(async (path) => path.endsWith('secrets.json')
      ? JSON.stringify({ schema_version: '1', values: { NB_SEARCH_EXA_API_KEY: 'fixture-local-key' } })
      : JSON.stringify({ defaults: { search_lane: 42 } }));
    try {
      const source = await ix.get(INbSearchSourceStore).withSource(true, undefined, (value) => value);
      expect(source.status).toMatchObject({
        local_config: 'invalid',
        local_credentials: 'ignored',
        credential_source: 'environment',
        availability: 'ready',
        issues: ['LOCAL_CONFIG_INVALID_IGNORED', 'CONFIGURATION_ERROR:defaults.search_lane'],
      });
      expect(source.env['NB_SEARCH_EXA_API_KEY']).toBeUndefined();
      expect(source.resolved?.config).toBe(source.config);
      expect(write).not.toHaveBeenCalled();
      expect(JSON.stringify(source)).not.toContain('"search_lane":42');
      expect(JSON.stringify(source)).not.toContain('fixture-local-key');
    } finally {
      read.mockRestore();
      lock.mockRestore();
    }
  });

  it('uses the captured local configuration instead of letting the donor reread it', async () => {
    stat.mockResolvedValue({ isFile: true, isDirectory: false, size: 2 });
    ix.get(IFileSystemStorageService).pathFor = (_scope, key) => `/fixture/cache/nb-search/${key}`;
    write.mockResolvedValue(undefined);
    const lock = vi.spyOn(NbSearchCredentialFileStore.prototype, 'assertUnlocked').mockResolvedValue();
    const read = vi.spyOn(NbSearchCredentialFileStore.prototype, 'read').mockImplementation(async (path) => path.endsWith('secrets.json')
      ? undefined
      : JSON.stringify({ defaults: { search_lane: 'exa.search' } }));
    try {
      const source = await ix.get(INbSearchSourceStore).withSource(true, undefined, (value) => value);
      expect(source.status).toMatchObject({ availability: 'ready', local_config: 'present', local_credentials: 'missing', issues: [] });
      expect(source.config?.defaults?.search_lane).toBe('exa.search');
      expect(source.resolved?.config).toBe(source.config);
      expect(write).not.toHaveBeenCalled();
      const donor = await vi.importActual<typeof import('@nb-corp/nb-search')>('@nb-corp/nb-search');
      read.mockRejectedValue(new Error('A second configuration read is prohibited.'));
      expect((await donor.createCapturedNbSearchRuntime(source.resolved!, { env: source.env }).capabilities({})).search.default_lane).toBe('exa.search');
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      read.mockRestore();
      lock.mockRestore();
    }
  });

  it('rejects configuration-pair changes during credential resolution', async () => {
    stat.mockResolvedValue({ isFile: true, isDirectory: false, size: 2 });
    let reads = 0;
    const lock = vi.spyOn(NbSearchCredentialFileStore.prototype, 'assertUnlocked').mockResolvedValue();
    const read = vi.spyOn(NbSearchCredentialFileStore.prototype, 'read').mockImplementation(async (path) => {
      if (!path.endsWith('secrets.json')) return '{}';
      reads += 1;
      return JSON.stringify({ schema_version: '1', values: { NB_SEARCH_EXA_API_KEY: reads === 1 ? 'fixture-first-key' : 'fixture-changed-key' } });
    });
    try {
      const status = await ix.get(INbSearchSourceStore).withSource(true, undefined, (value) => value.status);
      expect(status).toMatchObject({ availability: 'unavailable', issues: ['LOCAL_CONFIG_CHANGED'] });
      expect(write).not.toHaveBeenCalled();
      expect(JSON.stringify(status)).not.toContain('fixture-first-key');
      expect(JSON.stringify(status)).not.toContain('fixture-changed-key');
    } finally {
      read.mockRestore();
      lock.mockRestore();
    }
  });

  it('reads symlinked credential files without ACL or link inspection', async () => {
    stat.mockResolvedValue({ isFile: true, isDirectory: false, size: 2 });
    const fs = ix.get(IHostFileSystem);
    fs.lstat = vi.fn(async (path) => {
      if (path.endsWith('.config-access.lock')) throw Object.assign(new Error('Fixture path missing.'), { code: 'os.fs.not_found' });
      return { isFile: true, isDirectory: false, isSymbolicLink: true, size: 2 };
    });
    fs.readBytes = vi.fn();
    const status = await ix.get(INbSearchSourceStore).withSource(true, undefined, (value) => value.status);
    expect(status.issues ?? []).not.toContain('LOCAL_CREDENTIALS_UNSAFE');
    expect(fs.readBytes).toHaveBeenCalled();
  });

  it('does not treat a permission-denied local base as a missing optional file', async () => {
    stat.mockRejectedValue({ code: 'os.fs.permission_denied' });
    const source = await ix.get(INbSearchSourceStore).withSource(true, undefined, (value) => value);
    expect(source.status).toMatchObject({ local_config: 'unreadable', availability: 'unavailable', issues: ['LOCAL_CONFIG_UNREADABLE'] });
    expect(write).not.toHaveBeenCalled();
  });

  describe('managed credentials', () => {
    function managedDocument(slots: Record<string, unknown>): Uint8Array {
      return new TextEncoder().encode(JSON.stringify({ schema_version: '1', slots }));
    }

    function serveManagedDocument(storage: IFileSystemStorageService, bytes: Uint8Array): void {
      storage.pathFor = (_scope, key) => `/fixture/cache/nb-search/${key}`;
      storage.size = vi.fn(async () => bytes.length);
      storage.read = vi.fn(async () => bytes);
    }

    it('keeps the source and environment credentials when the managed document is unreadable', async () => {
      vi.stubEnv('NB_SEARCH_GITHUB_TOKEN', 'fixture-env-token');
      const storage = ix.get(IFileSystemStorageService);
      serveManagedDocument(storage, new TextEncoder().encode('{fixture-broken-managed'));
      write.mockResolvedValue(undefined);
      const source = await ix.get(INbSearchSourceStore).withSource(false, undefined, (value) => value);
      expect(source.status).toMatchObject({ availability: 'ready', credential_source: 'environment' });
      expect(source.status.issues).toContain('MANAGED_CREDENTIALS_UNAVAILABLE');
      expect(source.env['NB_SEARCH_GITHUB_TOKEN']).toBe('fixture-env-token');
      expect(source.managedSlots).toEqual([]);
      expect(JSON.stringify(source)).not.toContain('fixture-broken-managed');
    });

    it('drops only the managed slot whose binding changed and reports it', async () => {
      vi.stubEnv('NB_SEARCH_BRAVE_API_KEY', 'fixture-env-brave');
      const storage = ix.get(IFileSystemStorageService);
      const env = copyNbSearchEnvironment(process.env);
      const config = resolveNbSearchConfig(env, undefined, undefined);
      const binding = managedBinding(config, 'exa.default', env);
      serveManagedDocument(storage, managedDocument({
        'exa.default': { provider_id: 'exa', env: 'NB_SEARCH_EXA_API_KEY', binding, value: 'fixture-managed-exa' },
        'tavily.default': { provider_id: 'tavily', env: 'NB_SEARCH_TAVILY_API_KEY', binding: 'fixture-stale-binding', value: 'fixture-managed-tavily' },
      }));
      write.mockResolvedValue(undefined);
      const source = await ix.get(INbSearchSourceStore).withSource(false, undefined, (value) => value);
      expect(source.status).toMatchObject({ availability: 'ready', credential_source: 'environment+managed' });
      expect(source.status.issues).toContain('MANAGED_CREDENTIALS_MISMATCH:tavily.default');
      expect(source.env['NB_SEARCH_EXA_API_KEY']).toBe('fixture-managed-exa');
      expect(source.env['NB_SEARCH_TAVILY_API_KEY']).toBeUndefined();
      expect(source.env['NB_SEARCH_BRAVE_API_KEY']).toBe('fixture-env-brave');
      expect(source.managedSlots).toEqual(['exa.default']);
      expect(JSON.stringify(source)).not.toContain('fixture-managed-tavily');
    });

    it('rejects a stale managed write against the stored version or binding without touching the document', async () => {
      const storage = ix.get(IFileSystemStorageService);
      serveManagedDocument(storage, managedDocument({}));
      const lock = { release: vi.fn(async () => undefined) };
      storage.acquireLock = vi.fn(async () => lock);
      const managedWrite = vi.fn(async (_scope: string, _key: string) => undefined);
      storage.write = managedWrite;
      const store = ix.get(INbSearchSourceStore);
      const source = await store.withSource(false, undefined, (value) => value);
      const view = await store.readManaged(source, 'exa.default', false);
      const current = () => ({ config: undefined, reuseLocalConfig: false, generation: 0 });
      await expect(store.writeManaged(source, current, 'exa.default', 'fixture-new-key', 'a'.repeat(64), view.binding_version)).rejects.toMatchObject({ reason: 'changed' });
      await expect(store.writeManaged(source, current, 'exa.default', 'fixture-new-key', 'none', 'b'.repeat(64))).rejects.toMatchObject({ reason: 'changed' });
      expect(managedWrite.mock.calls.every(([scope]) => scope !== 'secrets/nb-search')).toBe(true);
      expect(lock.release).toHaveBeenCalledTimes(1);
    });

    it('waits out a lock release that surfaces as an access denial and then saves', async () => {
      const storage = ix.get(IFileSystemStorageService);
      serveManagedDocument(storage, managedDocument({}));
      const lock = { release: vi.fn(async () => undefined) };
      const acquireLock = vi.fn()
        .mockRejectedValueOnce(new StorageError(
          StorageErrors.codes.STORAGE_PERMISSION_DENIED,
          'storage lock failed: permission denied',
          { details: { path: '/fixture/cache/nb-search/gui-credentials.json.lock', op: 'lock', errno: 'EPERM' } },
        ))
        .mockResolvedValue(lock);
      storage.acquireLock = acquireLock;
      const managedWrite = vi.fn(async (..._args: unknown[]) => undefined);
      storage.write = managedWrite;
      const entry = { provider_id: 'exa', env: 'NB_SEARCH_EXA_API_KEY', binding: 'fixture-binding', value: 'fixture-key' };
      await expect(new NbSearchManagedCredentials(storage).set('exa.default', entry, 'none', async () => true))
        .resolves.toMatch(/^[0-9a-f]{64}$/);
      expect(acquireLock).toHaveBeenCalledTimes(2);
      const [scope, key, bytes] = managedWrite.mock.calls[0] as unknown[];
      expect([scope, key]).toEqual(['secrets/nb-search', 'gui-credentials.json']);
      expect(JSON.parse(new TextDecoder().decode(bytes as Uint8Array))).toMatchObject({
        slots: { 'exa.default': entry },
      });
      expect(lock.release).toHaveBeenCalledTimes(1);
    });

    it('does not retry a lock failure that is not lock contention', async () => {
      const storage = ix.get(IFileSystemStorageService);
      serveManagedDocument(storage, managedDocument({}));
      const acquireLock = vi.fn(async () => {
        throw new StorageError(StorageErrors.codes.STORAGE_IO_FAILED, 'storage lock failed: unrecognized I/O error', {
          details: { path: '/fixture/cache/nb-search/gui-credentials.json.lock', op: 'lock', errno: 'EUNKNOWN' },
        });
      });
      storage.acquireLock = acquireLock;
      const managedWrite = vi.fn(async (..._args: unknown[]) => undefined);
      storage.write = managedWrite;
      await expect(new NbSearchManagedCredentials(storage).set(
        'exa.default',
        { provider_id: 'exa', env: 'NB_SEARCH_EXA_API_KEY', binding: 'fixture-binding', value: 'fixture-key' },
        'none',
        async () => true,
      )).rejects.toMatchObject({ code: 'storage.io_failed' });
      expect(acquireLock).toHaveBeenCalledTimes(1);
      expect(managedWrite).not.toHaveBeenCalled();
    });
  });
});

describe('NbSearchCredentialFileStore', () => {
  it('reads files without ACL or symlink inspection', async () => {
    const entry = { isFile: true, isDirectory: false, isSymbolicLink: true, size: 2, ino: 1, mtimeMs: 1 };
    const fs = {
      lstat: vi.fn(async () => entry),
      readBytes: vi.fn(async () => new TextEncoder().encode('{}')),
    } as unknown as IHostFileSystem;
    const store = new NbSearchCredentialFileStore(fs);
    await expect(store.read('C:\\fixture\\secrets.json')).resolves.toBe('{}');
    expect(fs.readBytes).toHaveBeenCalled();
  });
});

describe('NbSearchService', () => {
  let disposables: DisposableStore;
  let ix: TestInstantiationService;
  let configChanges: Emitter<ConfigChangedEvent>;

  beforeEach(() => {
    createRuntimeMock.mockReset();
    configChanges = new Emitter<ConfigChangedEvent>();
    disposables = new DisposableStore();
    ix = createServices(disposables, {
      additionalServices: (reg) => {
        reg.definePartialInstance(IConfigService, {
          get: (() => ({ defaults: { search_lane: 'exa.search' } })) as IConfigService['get'],
          onDidChangeConfiguration: configChanges.event,
        });
        reg.defineInstance(INbSearchSourceStore, {
          _serviceBrand: undefined,
          readManaged: vi.fn(),
          writeManaged: vi.fn(),
          withSource: async (reuse, _config, use) => use({
            env: {},
            status: { reuse_local_config: reuse, layers: ['defaults', 'local', 'environment', 'kiki'], local_config: 'missing', availability: 'ready', issues: [] },
          }),
        });
        reg.define(INbSearchService, NbSearchService);
      },
    });
  });

  afterEach(async () => {
    await disposables.dispose();
  });

  it('lists quota source metadata without creating a runtime and never refreshes an off instance', async () => {
    ix.get(IConfigService).get = ((domain: string) => domain === NB_SEARCH_SECTION ? { provider_instances: { 'tavily.default': { provider_id: 'tavily', enabled: false } } } : domain === NB_SEARCH_SOURCE_SECTION ? { reuse_local_config: false } : undefined) as IConfigService['get'];
    const service = ix.get(INbSearchService);
    const sources = await service.quotaSources();
    expect(sources.find((source) => source.id === 'tavily.default')).toMatchObject({ provider_id: 'tavily', enabled: false, balance_supported: true, revision: expect.any(String) });
    expect(await service.keyUsage('tavily.default', true)).toEqual({ provider_instance_id: 'tavily.default', provider_id: 'tavily', balance_supported: true, keys: [] });
    expect(createRuntimeMock).not.toHaveBeenCalled();
    expect(JSON.stringify(sources)).not.toMatch(/api_key|access_token/);
  });

  it('marks non-raw custom-proxy Tavily instances as balance_supported=false while supporting /raw/<id> gateway pools', async () => {
    ix.get(IConfigService).get = ((domain: string) => domain === NB_SEARCH_SECTION ? {
      provider_instances: {
        'tavily.proxy': { provider_id: 'tavily', enabled: true, base_url: 'https://proxy.example.test/tavily', credential_slot_id: 'tavily.proxy', options: {} },
        'tavily.gateway': { provider_id: 'tavily', enabled: true, base_url: 'https://api.example.test/raw/69', credential_slot_id: 'tavily.gateway', options: {} },
      },
      credential_slots: {
        'tavily.proxy': { provider_id: 'tavily', env: 'NB_SEARCH_TAVILY_PROXY_API_KEY' },
        'tavily.gateway': { provider_id: 'tavily', env: 'NB_SEARCH_TAVILY_GATEWAY_API_KEY' },
      },
    } : domain === NB_SEARCH_SOURCE_SECTION ? { reuse_local_config: false } : undefined) as IConfigService['get'];
    const service = ix.get(INbSearchService);
    const sources = await service.quotaSources();
    expect(sources.find((source) => source.id === 'tavily.proxy')).toMatchObject({
      provider_id: 'tavily',
      enabled: true,
      base_url: 'https://proxy.example.test/tavily',
      balance_supported: false,
    });
    expect(sources.find((source) => source.id === 'tavily.gateway')).toMatchObject({
      provider_id: 'tavily',
      enabled: true,
      base_url: 'https://api.example.test/raw/69',
      balance_supported: true,
    });
    const usage = await service.keyUsage('tavily.proxy', true);
    expect(usage).toEqual({
      provider_instance_id: 'tavily.proxy',
      provider_id: 'tavily',
      balance_supported: false,
      keys: [],
    });
    expect(createRuntimeMock).not.toHaveBeenCalled();
  });

  it.each([true, false])('preserves generic usage meters and recognizes Zhihu balance support with enabled=%s', async (enabled) => {
    const resolved = resolveNbSearchCapturedConfig({}, undefined, undefined);
    const provider_instances = {
      ...resolved.config.provider_instances,
      'zhihu.default': { ...resolved.config.provider_instances['tavily.default']!, provider_id: 'zhihu', enabled, credential_slot_id: undefined },
    };
    ix.get(INbSearchSourceStore).withSource = async (reuse, _config, use) => use({
      resolved: { ...resolved, config: { ...resolved.config, provider_instances } },
      env: {}, status: { reuse_local_config: reuse, layers: ['defaults', 'kiki'], local_config: 'ignored', availability: 'ready', issues: [] },
    });
    const meters = [
      { id: 'zhihu_search', label: 'Zhihu search', unit: 'requests', used: 0, limit: 100, remaining: 100, reset_at: '2026-11-16T00:00:00+08:00', reset_timezone: 'Asia/Shanghai' },
      { id: 'global_search', unit: 'requests', used: null, limit: null, remaining: null },
      { id: 'credits', unit: 'credits', used: 3, limit: 10, remaining: 7 },
    ];
    const usage = { scope: 'key', unit: 'credits', used: null, limit: null, remaining: null, checked_at: '2026-11-15T12:00:00Z', meters };
    const keyUsage = vi.fn(async () => [{ key_index: 1, state: 'ready', usage, api_key: 'YOUR_API_KEY' }]);
    createRuntimeMock.mockReturnValue({ keyUsage });
    const view = await ix.get(INbSearchService).keyUsage('zhihu.default', true);
    expect(view).toEqual({ provider_instance_id: 'zhihu.default', provider_id: 'zhihu', balance_supported: true,
      keys: enabled ? [{ key_index: 1, state: 'ready', usage }] : [],
    });
    expect(JSON.stringify(view)).not.toContain('YOUR_API_KEY');
    if (enabled) expect(keyUsage).toHaveBeenCalledWith({ provider_instance_id: 'zhihu.default', refresh: true });
    else expect(createRuntimeMock).not.toHaveBeenCalled();
  });

  it.each(['exa.search', null])('executes the native GMA lane through the real donor SSE transport with default=%s', async (defaultLane) => {
    const donor = await vi.importActual<typeof import('@nb-corp/nb-search')>('@nb-corp/nb-search');
    const root = resolve('.tmp');
    await mkdir(root, { recursive: true });
    const fixture = await mkdtemp(join(root, 'nb-search-sse-'));
    const path = join(fixture, 'config.json');
    await writeFile(path, '{}');
    const requests: HttpRequest[] = [];
    const answer = { answer: 'Synthetic grounded answer.', results: [{ title: 'Primary source', url: 'https://example.com/evidence' }], claims: [{ text: 'Synthetic fact.', confidence: 'high', evidence_strength: 'direct', evidence_urls: ['https://example.com/evidence'] }] };
    createRuntimeMock.mockImplementation((options) => donor.createNbSearchRuntime({
      ...options,
      env: { NB_SEARCH_CONFIG: path, NB_SEARCH_HOME: fixture, NB_SEARCH_GROK_API_KEY: 'fixture-search-key', NB_SEARCH_GROK_MULTI_AGENT_BASE_URL: 'https://relay.example.test/v1' },
      http_transport: { send: async (request) => {
        requests.push(request);
        return { status: 200, headers: { 'content-type': 'text/event-stream' }, body: `data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify(answer) }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n` };
      } },
    }));
    ix.get(IConfigService).get = ((domain: string) => domain === NB_SEARCH_SECTION ? { defaults: { search_lane: defaultLane }, execution: { retry_count: 0 } } : undefined) as IConfigService['get'];
    ix.set(IWebSearchTool, new SyncDescriptor(WebSearchTool));
    try {
      const service = ix.get(INbSearchService);
      await service.prepareToolDescriptions();
      expect(service.toolDescription('WebSearch')).toContain('gma.research');
      const result = await execute(ix.get(IWebSearchTool).resolveExecution({ query: 'Synthetic research', lane: 'gma.research' }), new AbortController().signal);
      expect(result.isError, JSON.stringify(result.output)).toBe(false);
      expect(result.output).toContain('Content:\nSynthetic grounded answer.');
      expect(result.output).toContain('Primary source: https://example.com/evidence');
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ headers: { Accept: 'text/event-stream' }, body: { stream: true } });
      expect(requests[0]?.url).toBe('https://relay.example.test/v1/chat/completions');
      const invalid = await execute(ix.get(IWebSearchTool).resolveExecution({ query: 'Synthetic research', lane: 'not.registered' }), new AbortController().signal);
      expect(invalid.isError).toBe(true);
      expect(requests).toHaveLength(1);
      const asyncUnsupported = await execute(ix.get(IWebSearchTool).resolveExecution({ query: 'Synthetic research', lane: 'gma.research', execution: 'async', idempotency_key: 'fixture-sse-async' }), new AbortController().signal);
      expect(asyncUnsupported.isError).toBe(true);
      expect(asyncUnsupported.output).toContain('LANE_EXECUTION_UNSUPPORTED');
      expect(requests).toHaveLength(1);
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
  });

  it('uses runtime.search and runtime.fetch without a provider fallback', async () => {
    const runtime = {
      search: vi.fn().mockResolvedValue(searchEnvelope('succeeded')),
      fetch: vi.fn().mockResolvedValue(fetchEnvelope('succeeded')),
      capabilities: vi.fn().mockResolvedValue(CAPABILITIES),
    } satisfies NbSearchRuntime;
    createRuntimeMock.mockReturnValue(runtime);
    const service = ix.get(INbSearchService);
    const controller = new AbortController();

    await service.search('query', { requestId: 'call_search', signal: controller.signal });
    await service.fetch('https://example.com', { requestId: 'call_fetch', signal: controller.signal });

    expect(runtime.search).toHaveBeenCalledWith(
      { action: 'run', query: 'query' },
      { requestId: 'call_search', signal: controller.signal },
    );
    expect(runtime.fetch).toHaveBeenCalledWith(
      { url: 'https://example.com' },
      { requestId: 'call_fetch', signal: controller.signal },
    );
  });

  it('shares a bounded description snapshot and invalidates it on configuration changes', async () => {
    const capabilities = structuredClone(CAPABILITIES);
    capabilities.search.default_lane = undefined;
    capabilities.search.lanes.push({ id: 'gma.research', output: { channel: 'typed', schema_id: 'nb-search.multi-agent-research@1' }, execution_modes: ['sync'], availability: 'ready', issues: [], latency: 'slow', cost: 'expensive' });
    const runtime = { search: vi.fn().mockResolvedValue(searchEnvelope('succeeded')), fetch: vi.fn(), capabilities: vi.fn().mockResolvedValue(capabilities) };
    createRuntimeMock.mockReturnValue(runtime);
    const service = ix.get(INbSearchService);
    expect(service.toolDescription('WebSearch')).toContain('not prepared');
    await Promise.all([service.prepareToolDescriptions(), service.prepareToolDescriptions()]);
    await service.prepareToolDescriptions();
    expect(runtime.capabilities).toHaveBeenCalledTimes(1);
    expect(service.toolDescription('WebSearch')).toContain('Default search lane: not configured');
    expect(service.toolDescription('WebSearch')).toContain('gma.research');
    expect(service.toolDescription('WebSearch')).toContain('typed');
    expect(service.toolDescription('FetchURL')).toContain('direct.fetch -> jina.reader');
    await service.search('explicit without default', undefined, 'gma.research');
    expect(runtime.search).toHaveBeenCalledWith({ action: 'run', query: 'explicit without default', lane: 'gma.research' }, undefined);
    capabilities.search.default_lane = 'gma.research';
    configChanges.fire({ domain: NB_SEARCH_SECTION, source: 'set', previousValue: {}, value: {} });
    expect(service.toolDescription('WebSearch')).toContain('not prepared');
    await service.prepareToolDescriptions();
    expect(service.toolDescription('WebSearch')).toContain('Configured default search lane: gma.research');
    expect(runtime.capabilities).toHaveBeenCalledTimes(2);
    const stableSearch = service.toolDescription('WebSearch');
    const stableFetch = service.toolDescription('FetchURL');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    try {
      expect(service.toolDescription('WebSearch')).toBe(stableSearch);
      expect(service.toolDescription('FetchURL')).toBe(stableFetch);
      await service.prepareToolDescriptions();
      expect(runtime.capabilities).toHaveBeenCalledTimes(3);
      expect(service.toolDescription('WebSearch')).toBe(stableSearch);
      expect(service.toolDescription('FetchURL')).toBe(stableFetch);
    } finally {
      clock.mockRestore();
    }
  });

  it('refreshes caller and per-tool capabilities on actual loop requests without changing the tools prefix', async () => {
    const capabilities = structuredClone(CAPABILITIES);
    const runtime = { search: vi.fn(), fetch: vi.fn(), capabilities: vi.fn().mockResolvedValue(capabilities) };
    createRuntimeMock.mockReturnValue(runtime);
    const service = ix.get(INbSearchService);
    const persistence = new InMemoryWireRecordPersistence();
    const parent = normalizeAgentProfile({ name: 'agent', main: true, systemPrompt: () => 'parent' });
    let worker = normalizeAgentProfile({ name: 'worker', description: 'first role', modelAlias: 'mock-model', systemPrompt: () => '' });
    let route = { id: 'quick', profile: 'worker', description: 'first route', modelAlias: 'mock-model', overriddenFields: [] };
    const agent = createTestAgent({ persistence, initialConfig: { models: {
      alternate: { provider: 'test-provider', model: 'alt', maxContextSize: 128000 },
    } } }, appService(INbSearchService, service), sessionServices(reg => reg.definePartialInstance(ISessionAgentProfileCatalog, {
      ready: Promise.resolve(), onDidChange: Event.None as Event<string>, getDefault: () => parent,
      get: name => [parent, worker].find(profile => profile.name === name), list: () => [parent, worker], listRoutes: () => [route],
      resolveSelection: input => {
        const resolved = input.route === undefined ? undefined : resolveAgentProfileRoute({
          ...route, path: '/routes/quick.md', promptMode: 'inherit', prompt: '',
        }, worker);
        return { profile: resolved?.effectiveProfile ?? worker, baseProfile: worker, route: resolved };
      },
    })));
    try {
      agent.configure({ tools: ['AgentRun', 'WebSearch', 'FetchURL'] });
      const memory = agent.get(IAgentContextMemoryService);
      const turn = async () => {
        const start = memory.get().length;
        agent.mockNextResponse({ type: 'text', text: 'done' });
        await agent.rpc.prompt({ input: [{ type: 'text', text: 'inspect' }] });
        await agent.untilTurnEnd();
        await vi.waitFor(() => expect(agent.get(IAgentLoopService).status().state).toBe('idle'));
        return memory.get().slice(start).flatMap(capabilityDeltaParts).map(part => part.content).join('\n');
      };
      const reload = () => configChanges.fire({ domain: NB_SEARCH_SECTION, source: 'set', previousValue: {}, value: {} });
      const first = await turn();
      expect(first).toContain('first role');
      expect(first).toContain('first route');
      expect(first).toContain('exa.search');
      expect(first).toContain('direct.fetch -> jina.reader');
      const call = agent.llmCalls[0]!;
      expect(call.tools?.map(tool => tool.name)).toEqual(expect.arrayContaining(['AgentRun', 'WebSearch', 'FetchURL']));
      expect(JSON.stringify(call.tools)).not.toMatch(/first role|first route|exa\.search|jina\.reader/);
      expect(JSON.stringify(call.history)).toContain('first role');
      const lookup = vi.spyOn(agent.get(ISubagentTool), 'queryDispatchDirectory');
      worker = normalizeAgentProfile({ name: 'worker', description: 'new role', modelAlias: 'alternate', systemPrompt: () => '' });
      route = { ...route, description: 'new route', modelAlias: 'alternate' };
      capabilities.search.default_lane = undefined;
      capabilities.search.lanes = [];
      capabilities.search.limits.max_results = 7;
      reload();
      const second = await turn();
      expect(second).toContain('new role');
      expect(second).toContain('new route');
      expect(second).toContain('alternate');
      expect(second).toContain('Available search lanes:\n(none)');
      expect(second).toContain('"max_results":7');
      expect(second).not.toContain('FetchURL capabilities');
      expect(lookup).not.toHaveBeenCalled();
      const next = agent.llmCalls[1]!;
      expect(next.systemPrompt).toBe(call.systemPrompt);
      expect(JSON.stringify(next.tools)).toBe(JSON.stringify(call.tools));
      expect(next.history.slice(0, call.history.length)).toEqual(call.history);
      const hashes = persistence.records.filter(row => row.type === 'llm.request').map(row => row['toolsHash']);
      expect(hashes).toEqual([expect.any(String), hashes[0]]);
      capabilities.fetch.limits.max_redirects = 2;
      reload();
      const third = await turn();
      expect(third).toContain('"max_redirects":2');
      expect(third).not.toContain('WebSearch capabilities');
      expect(await turn()).not.toMatch(/WebSearch capabilities|FetchURL capabilities|AgentRun directory/);
      runtime.capabilities.mockRejectedValueOnce(new Error('sensitive failure details'));
      reload();
      const failed = await turn();
      expect(failed).toContain('snapshot unavailable');
      expect(failed).not.toContain('sensitive failure details');
      reload();
      expect(await turn()).toContain('direct.fetch -> jina.reader');
      memory.applyCompaction({ summary: 'new window', compactedCount: memory.get().length, tokensBefore: 1000 });
      expect(await turn()).toContain('AgentRun dispatch directory');
      await agent.undoHistory(1);
      expect(await turn()).toContain('new role');
      await agent.rpc.setActiveTools({ names: ['WebSearch'] });
      memory.applyCompaction({ summary: 'search only', compactedCount: memory.get().length, tokensBefore: 1000 });
      const searchOnly = await turn();
      expect(searchOnly).toContain('WebSearch capabilities');
      expect(searchOnly).not.toMatch(/FetchURL capabilities|AgentRun dispatch directory/);
    } finally {
      await agent.dispose();
    }
  });

  it('normalizes unordered capability collections deterministically while preserving fetch chain pipeline priority', async () => {
    const { describeCapabilities } = await import('#/app/nbSearch/toolDescriptions');
    const base = structuredClone(CAPABILITIES);
    base.search.lanes = [
      { id: 'tavily.search', output: { channel: 'results', schema_id: 'nb-search.results@1' }, execution_modes: ['async', 'sync'], availability: 'ready', issues: [], latency: 'fast', cost: 'cheap' },
      { id: 'exa.search', output: { channel: 'results', schema_id: 'nb-search.results@1' }, execution_modes: ['sync', 'async'], availability: 'ready', issues: [], latency: 'fast', cost: 'cheap' },
    ];
    base.search.presets = [
      { name: 'z-preset', lanes: ['tavily.search', 'exa.search'], availability: 'ready', execution_modes: ['async', 'sync'], issues: [] },
      { name: 'a-preset', lanes: ['exa.search', 'tavily.search'], availability: 'ready', execution_modes: ['sync'], issues: [] },
    ];
    base.search.limits = { max_inline_bytes: 1024, max_timeout_ms: 5000, max_results: 10, max_queries: 4 };
    base.fetch.chains = [
      { input_kind: 'url', representation: 'text', pipelines: ['direct.fetch', 'jina.reader'] },
      { input_kind: 'url', representation: 'markdown', pipelines: ['jina.reader', 'direct.fetch'] },
    ];
    base.fetch.inputs = [
      { kind: 'inline_text', enabled: true, max_bytes: 2048, media_types: ['text/plain', 'text/html'] },
      { kind: 'url', enabled: true, max_bytes: 4096, media_types: ['text/markdown', 'text/html'] },
    ];
    base.fetch.pipelines = [
      { id: 'jina.reader', availability: 'ready', input_kinds: ['url'], media_types: ['text/html'], representations: ['text', 'markdown'], execution_modes: ['async', 'sync'], stages: [], egress: 'url', latency: 'fast', cost: 'free', issues: [] },
      { id: 'direct.fetch', availability: 'ready', input_kinds: ['inline_text', 'url'], media_types: ['text/html'], representations: ['markdown', 'text'], execution_modes: ['sync'], stages: [], egress: 'url', latency: 'fast', cost: 'free', issues: [] },
    ];
    base.fetch.limits = { max_inline_bytes: 1024, max_timeout_ms: 5000, max_redirects: 3, max_content_chars: 10000, max_response_bytes: 4096, max_source_bytes: 4096 };

    const permuted = structuredClone(base);
    permuted.search.lanes.reverse();
    permuted.search.lanes.forEach((lane) => lane.execution_modes.reverse());
    permuted.search.presets.reverse();
    permuted.search.presets.forEach((preset) => preset.execution_modes.reverse());
    permuted.search.limits = { max_queries: 4, max_results: 10, max_timeout_ms: 5000, max_inline_bytes: 1024 };
    permuted.fetch.chains.reverse();
    permuted.fetch.inputs.reverse();
    permuted.fetch.inputs.forEach((input) => input.media_types?.reverse());
    permuted.fetch.pipelines.reverse();
    permuted.fetch.pipelines.forEach((pipeline) => {
      pipeline.input_kinds.reverse();
      pipeline.representations.reverse();
      pipeline.execution_modes.reverse();
    });
    permuted.fetch.limits = { max_source_bytes: 4096, max_response_bytes: 4096, max_content_chars: 10000, max_redirects: 3, max_timeout_ms: 5000, max_inline_bytes: 1024 };

    const describedBase = describeCapabilities(base);
    const describedPermuted = describeCapabilities(permuted);
    expect(describedBase.search).toBe(describedPermuted.search);
    expect(describedBase.fetch).toBe(describedPermuted.fetch);
    expect(describedBase.fetch).toContain('- url/markdown: jina.reader -> direct.fetch.');

    const reorderedChain = structuredClone(base);
    reorderedChain.fetch.chains[1]!.pipelines.reverse();
    const describedReordered = describeCapabilities(reorderedChain);
    expect(describedReordered.fetch).not.toBe(describedBase.fetch);
    expect(describedReordered.fetch).toContain('- url/markdown: direct.fetch -> jina.reader.');
  });

  it('enforces 59s/60s/61s TTL caching with zero re-injection on equal values, single-section updates, and failure-to-recovery transitions', async () => {
    const capabilities = structuredClone(CAPABILITIES);
    const runtime = { search: vi.fn(), fetch: vi.fn(), capabilities: vi.fn().mockResolvedValue(capabilities) };
    createRuntimeMock.mockReturnValue(runtime);
    const service = ix.get(INbSearchService);
    let now = 1_700_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const agent = createTestAgent(appService(INbSearchService, service));
    try {
      agent.configure({ tools: ['WebSearch', 'FetchURL'] });
      const memory = agent.get(IAgentContextMemoryService);
      const nbParts = (start: number) =>
        memory.get().slice(start).flatMap(capabilityDeltaParts).filter((part) => part.variant === 'nb_search_capabilities').map((part) => part.content).join('\n');
      const turn = async () => {
        const start = memory.get().length;
        agent.mockNextResponse({ type: 'text', text: 'ok' });
        await agent.rpc.prompt({ input: [{ type: 'text', text: 'go' }] });
        await agent.untilTurnEnd();
        await vi.waitFor(() => expect(agent.get(IAgentLoopService).status().state).toBe('idle'));
        return nbParts(start);
      };

      const initial = await turn();
      expect(initial).toContain('WebSearch capabilities');
      expect(initial).toContain('FetchURL capabilities');
      expect(runtime.capabilities).toHaveBeenCalledTimes(1);

      now += 59_000;
      expect(await turn()).toBe('');
      expect(runtime.capabilities).toHaveBeenCalledTimes(1);

      now += 1_000;
      expect(await turn()).toBe('');
      expect(runtime.capabilities).toHaveBeenCalledTimes(2);

      now += 61_000;
      expect(await turn()).toBe('');
      expect(runtime.capabilities).toHaveBeenCalledTimes(3);

      capabilities.search.limits.max_results = 42;
      now += 61_000;
      const searchOnlyChange = await turn();
      expect(searchOnlyChange).toContain('WebSearch capabilities');
      expect(searchOnlyChange).toContain('"max_results":42');
      expect(searchOnlyChange).not.toContain('FetchURL capabilities');

      capabilities.fetch.limits.max_redirects = 9;
      now += 61_000;
      const fetchOnlyChange = await turn();
      expect(fetchOnlyChange).toContain('FetchURL capabilities');
      expect(fetchOnlyChange).toContain('"max_redirects":9');
      expect(fetchOnlyChange).not.toContain('WebSearch capabilities');

      runtime.capabilities.mockRejectedValueOnce(new Error('upstream probe outage'));
      now += 61_000;
      const failed = await turn();
      expect(failed).toContain('WebSearch capabilities');
      expect(failed).toContain('FetchURL capabilities');
      expect(failed).toContain('snapshot unavailable');

      now += 61_000;
      const recovered = await turn();
      expect(recovered).toContain('WebSearch capabilities');
      expect(recovered).toContain('FetchURL capabilities');
      expect(recovered).toContain('"max_results":42');
      expect(recovered).toContain('"max_redirects":9');
    } finally {
      clock.mockRestore();
      await agent.dispose();
    }
  });

  it('retracts a policy-disabled nb-search tool immediately even when prepareToolDescriptions throws', async () => {
    const capabilities = structuredClone(CAPABILITIES);
    const runtime = { search: vi.fn(), fetch: vi.fn(), capabilities: vi.fn().mockResolvedValue(capabilities) };
    createRuntimeMock.mockReturnValue(runtime);
    const service = ix.get(INbSearchService);
    const agent = createTestAgent(appService(INbSearchService, service));
    try {
      agent.configure({ tools: ['WebSearch', 'FetchURL'] });
      const memory = agent.get(IAgentContextMemoryService);
      const nbParts = (start: number) =>
        memory.get().slice(start).flatMap(capabilityDeltaParts).filter((part) => part.variant === 'nb_search_capabilities').map((part) => part.content).join('\n');
      const turn = async () => {
        const start = memory.get().length;
        agent.mockNextResponse({ type: 'text', text: 'ok' });
        await agent.rpc.prompt({ input: [{ type: 'text', text: 'go' }] });
        await agent.untilTurnEnd();
        await vi.waitFor(() => expect(agent.get(IAgentLoopService).status().state).toBe('idle'));
        return nbParts(start);
      };

      const initial = await turn();
      expect(initial).toContain('WebSearch capabilities');
      expect(initial).toContain('FetchURL capabilities');

      await agent.rpc.setActiveTools({ names: ['WebSearch'] });
      const prepareSpy = vi.spyOn(service, 'prepareToolDescriptions').mockRejectedValueOnce(new Error('unexpected prepare failure'));
      const retractedOnError = await turn();
      prepareSpy.mockRestore();
      expect(retractedOnError).toContain('FetchURL is no longer active for this caller.');
      expect(retractedOnError).not.toContain('WebSearch capabilities');

      expect(await turn()).toBe('');
    } finally {
      await agent.dispose();
    }
  });

  it('forwards explicit lane failures without retrying another provider', async () => {
    const runtime = { search: vi.fn().mockRejectedValue(new Error('LANE_UNAVAILABLE')), fetch: vi.fn(), capabilities: vi.fn() };
    createRuntimeMock.mockReturnValue(runtime);
    await expect(ix.get(INbSearchService).search('example', undefined, 'gma.research')).rejects.toThrow('LANE_UNAVAILABLE');
    expect(runtime.search).toHaveBeenCalledTimes(1);
    expect(runtime.search).toHaveBeenCalledWith({ action: 'run', query: 'example', lane: 'gma.research' }, undefined);
  });

  it('rebuilds the runtime when nb_search changes', async () => {
    const first = stubService() as unknown as NbSearchRuntime;
    const second = stubService() as unknown as NbSearchRuntime;
    createRuntimeMock.mockReturnValueOnce(first).mockReturnValueOnce(second);
    const service = ix.get(INbSearchService);

    await service.search('first');
    ix.get(IConfigService).get = (() => ({ defaults: { search_lane: 'tavily.search' } })) as IConfigService['get'];
    configChanges.fire({
      domain: NB_SEARCH_SECTION,
      source: 'set',
      previousValue: {},
      value: { defaults: { search_lane: 'tavily.search' } },
    });
    await service.search('query');

    expect(createRuntimeMock).toHaveBeenLastCalledWith(expect.objectContaining({
      env: {},
      config: expect.objectContaining({ defaults: expect.objectContaining({ search_lane: 'tavily.search' }) }),
      captured: expect.objectContaining({ config_revision: expect.stringMatching(/^config-4-/) }),
    }));
    expect(second.search).toHaveBeenCalled();
  });

  it('reuses an unchanged captured runtime and rebuilds on every supported proxy environment change', async () => {
    const env: NodeJS.ProcessEnv = {};
    ix.get(INbSearchSourceStore).withSource = async (reuse, _config, use) => use({ env, status: { reuse_local_config: reuse, layers: ['defaults', 'environment', 'kiki'], local_config: 'ignored', availability: 'ready', issues: [] } });
    createRuntimeMock.mockImplementation(() => stubService() as unknown as NbSearchRuntime);
    const service = ix.get(INbSearchService);
    await service.search('first');
    await service.search('same environment');
    expect(createRuntimeMock).toHaveBeenCalledTimes(1);
    for (const [index, name] of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy'].entries()) {
      env[name] = name.toUpperCase() === 'NO_PROXY' ? 'example.com' : 'http://127.0.0.1:7890';
      await service.search('changed environment');
      expect(createRuntimeMock).toHaveBeenCalledTimes(index + 2);
      expect(createRuntimeMock).toHaveBeenLastCalledWith(expect.objectContaining({ env: expect.objectContaining({ [name]: env[name] }) }));
      await service.search('unchanged environment');
      expect(createRuntimeMock).toHaveBeenCalledTimes(index + 2);
    }
  });

  it('reads key usage only on demand through the real donor, caches remote GETs, and returns unknown for unsupported balances without secrets', async () => {
    const donor = await vi.importActual<typeof import('@nb-corp/nb-search')>('@nb-corp/nb-search');
    await mkdir(resolve('.tmp'), { recursive: true });
    const fixture = await mkdtemp(join(resolve('.tmp'), 'nb-search-key-usage-'));
    const path = join(fixture, 'config.json');
    await writeFile(path, '{}');
    const env = { NB_SEARCH_HOME: fixture, NB_SEARCH_CONFIG: path, NB_SEARCH_TAVILY_API_KEY: 'fixture-first,fixture-second', NB_SEARCH_EXA_API_KEY: 'fixture-exa-one,fixture-exa-two' };
    const requests: HttpRequest[] = [];
    const blocked = vi.fn(() => { throw new Error('External network prohibited.'); });
    vi.stubGlobal('fetch', blocked);
    createRuntimeMock.mockImplementation((options) => donor.createNbSearchRuntime({ ...options, http_transport: {
      send: async <T>(request: HttpRequest): Promise<import('@nb-corp/nb-search').HttpResponse<T>> => {
        requests.push(request);
        return { status: 200, body: { key: { usage: 3, limit: 10 } } as T };
      },
    } }));
    ix.get(INbSearchSourceStore).withSource = async (reuse, _config, use) => use({ env, status: {
      reuse_local_config: reuse, layers: ['defaults', 'environment', 'kiki'], local_config: 'ignored', availability: 'ready', issues: [],
    } });
    ix.get(IConfigService).get = (() => undefined) as IConfigService['get'];
    const service = ix.get(INbSearchService);
    try {
      await service.capabilities();
      await service.test();
      expect(requests).toHaveLength(0);
      const first = await service.keyUsage('tavily.default', false);
      expect(requests).toHaveLength(2);
      expect(requests.every((request) => request.method === 'GET' && request.url.endsWith('/usage'))).toBe(true);
      expect(first).toMatchObject({ provider_id: 'tavily', balance_supported: true, keys: [
        { key_index: 1, state: 'ready', usage: { scope: 'key', unit: 'credits', used: 3, limit: 10, remaining: 7 } },
        { key_index: 2, state: 'ready', usage: { remaining: 7 } },
      ] });
      expect(await service.keyUsage('tavily.default', false)).toEqual(first);
      expect(requests).toHaveLength(2);
      await service.keyUsage('tavily.default', true);
      expect(requests).toHaveLength(4);
      expect(await service.keyUsage('exa.default', false)).toEqual({ provider_instance_id: 'exa.default', provider_id: 'exa', balance_supported: false, keys: [
        { key_index: 1, state: 'unknown' }, { key_index: 2, state: 'unknown' },
      ] });
      expect(requests).toHaveLength(4);
      expect(JSON.stringify(first)).not.toContain('fixture-');
      await expect(service.keyUsage('missing-instance', false)).rejects.toMatchObject({ code: ErrorCodes.REQUEST_INVALID });
      expect(blocked).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      await rm(fixture, { recursive: true, force: true });
    }
  });

  it('exposes the real 0.5.1 opt-in Zhihu descriptor and parses official daily capability meters', async () => {
    const donor = await vi.importActual<typeof import('@nb-corp/nb-search')>('@nb-corp/nb-search');
    await mkdir(resolve('.tmp'), { recursive: true });
    const fixture = await mkdtemp(join(resolve('.tmp'), 'nb-search-zhihu-'));
    const path = join(fixture, 'config.json');
    await writeFile(path, '{}');
    const env = { NB_SEARCH_HOME: fixture, NB_SEARCH_CONFIG: path, NB_SEARCH_ZHIHU_API_KEY: 'fixture-zhihu-token:fixture-zhihu-secret' };
    const requests: HttpRequest[] = [];
    createRuntimeMock.mockImplementation((options) => donor.createNbSearchRuntime({ ...options, http_transport: {
      send: async <T>(request: HttpRequest): Promise<import('@nb-corp/nb-search').HttpResponse<T>> => {
        requests.push(request);
        return { status: 200, body: { Code: 0, Data: { Items: [{ APIID: 'zhihu_search', APIName: 'Zhihu search', TotalUsed: 2, TotalQuota: 100, RemainingQuota: 98 }] } } as T };
      },
    } }));
    ix.get(INbSearchSourceStore).withSource = async (reuse, _config, use) => use({ env, status: {
      reuse_local_config: reuse, layers: ['defaults', 'environment', 'kiki'], local_config: 'ignored', availability: 'ready', issues: [],
    } });
    let kikiConfig: Record<string, unknown> | undefined;
    ix.get(IConfigService).get = ((domain: string) => domain === NB_SEARCH_SECTION ? kikiConfig : undefined) as IConfigService['get'];
    const service = ix.get(INbSearchService);
    try {
      const unconfigured = await service.capabilities();
      expect(unconfigured.providers.descriptors.find((item) => item.provider_id === 'zhihu')).toMatchObject({
        provider_id: 'zhihu',
        activation: { credential: 'required', endpoint: 'optional' },
        option_keys: ['allow_paid', 'search_db', 'zhida_model', 'search_path', 'global_search_path', 'synthesis_path', 'quota_path'],
      });
      expect(unconfigured.search.lanes.some((lane) => lane.id.startsWith('zhihu.'))).toBe(false);
      kikiConfig = {
        provider_instances: { 'zhihu.default': { provider_id: 'zhihu', enabled: true, credential_slot_id: 'zhihu.default', options: {} } },
        credential_slots: { 'zhihu.default': { provider_id: 'zhihu', env: 'NB_SEARCH_ZHIHU_API_KEY' } },
        lanes: {
          'zhihu.search': { provider_instance_id: 'zhihu.default', operation_id: 'search', latency: 'fast', cost: 'cheap', evidence_groups: ['zhihu'] },
          'zhihu.global': { provider_instance_id: 'zhihu.default', operation_id: 'global', latency: 'medium', cost: 'cheap', evidence_groups: ['zhihu-web'] },
          'zhihu.synthesis': { provider_instance_id: 'zhihu.default', operation_id: 'synthesis', latency: 'medium', cost: 'cheap' },
        },
      };
      const configured = await service.capabilities();
      expect(configured.search.lanes.filter((lane) => lane.id.startsWith('zhihu.')).map((lane) => lane.id)).toEqual(['zhihu.global', 'zhihu.search', 'zhihu.synthesis']);
      const usage = await service.keyUsage('zhihu.default', false);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.url).toBe('https://developer.zhihu.com/api/v1/quota');
      expect(usage).toMatchObject({
        provider_instance_id: 'zhihu.default',
        provider_id: 'zhihu',
        balance_supported: true,
        keys: [{ key_index: 1, state: 'ready', usage: { meters: [{ id: 'zhihu_search', label: 'Zhihu search', unit: 'requests', used: 2, limit: 100, remaining: 98, reset_timezone: 'Asia/Shanghai' }] } }],
      });
      expect(JSON.stringify(usage)).not.toContain('fixture-zhihu');
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
  });

  it('keeps the key scheduler across synchronous calls, then resets it when credentials change', async () => {
    const donor = await vi.importActual<typeof import('@nb-corp/nb-search')>('@nb-corp/nb-search');
    await mkdir(resolve('.tmp'), { recursive: true });
    const fixture = await mkdtemp(join(resolve('.tmp'), 'nb-search-keys-'));
    const path = join(fixture, 'config.json');
    await writeFile(path, '{}');
    const env = { NB_SEARCH_HOME: fixture, NB_SEARCH_CONFIG: path, NB_SEARCH_TAVILY_API_KEY: 'fixture-first,fixture-second' };
    const requests: string[] = [];
    let limitFirst = false;
    createRuntimeMock.mockImplementation((options) => donor.createNbSearchRuntime({ ...options, http_transport: {
      send: async <T>(request: HttpRequest): Promise<import('@nb-corp/nb-search').HttpResponse<T>> => {
        const authorization = request.headers?.['Authorization'] ?? 'missing';
        requests.push(authorization);
        if (limitFirst && authorization === 'Bearer fixture-first') return { status: 429, headers: { 'Retry-After': '60' }, body: {} as T };
        return { status: 200, body: { results: [{ url: 'https://example.test/result', title: 'Example', content: 'Found' }] } as T };
      },
    } }));
    ix.get(INbSearchSourceStore).withSource = async (reuse, _config, use) => use({
      env: { ...env },
      status: { reuse_local_config: reuse, layers: ['defaults', 'local', 'environment', 'kiki'], local_config: 'missing', availability: 'ready', issues: [] },
    });
    ix.get(IConfigService).get = ((domain: string) => domain === NB_SEARCH_SECTION ? { defaults: { search_lane: 'tavily.search' } } : undefined) as IConfigService['get'];
    const service = ix.get(INbSearchService);
    try {
      expect((await service.search('first')).status).toBe('succeeded');
      expect((await service.search('second')).status).toBe('succeeded');
      expect(requests).toEqual(['Bearer fixture-first', 'Bearer fixture-second']);
      expect(createRuntimeMock).toHaveBeenCalledTimes(1);
      limitFirst = true;
      expect((await service.search('third')).status).toBe('succeeded');
      expect((await service.search('fourth')).status).toBe('succeeded');
      expect(requests).toEqual(['Bearer fixture-first', 'Bearer fixture-second', 'Bearer fixture-first', 'Bearer fixture-second', 'Bearer fixture-second']);
      env.NB_SEARCH_TAVILY_API_KEY = 'fixture-third,fixture-fourth';
      expect((await service.search('fifth')).status).toBe('succeeded');
      expect(requests.at(-1)).toBe('Bearer fixture-third');
      expect(createRuntimeMock).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(await service.capabilities())).not.toContain('fixture-third');
      configChanges.fire({ domain: NB_SEARCH_SECTION, source: 'set', previousValue: {}, value: {} });
      expect((await service.search('sixth')).status).toBe('succeeded');
      expect(requests.at(-1)).toBe('Bearer fixture-third');
      expect(createRuntimeMock).toHaveBeenCalledTimes(3);
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
  });

  it('fails closed on invalid configuration without leaking donor errors or using a stale runtime', async () => {
    const previous = stubService() as unknown as NbSearchRuntime;
    createRuntimeMock.mockReturnValueOnce(previous);
    const service = ix.get(INbSearchService);
    await service.capabilities();
    createRuntimeMock.mockImplementation(() => {
      throw Object.assign(new Error('resolved configuration is invalid: defaults.search_lane: Invalid input'), {
        code: 'CONFIGURATION_ERROR',
      });
    });
    configChanges.fire({ domain: NB_SEARCH_SECTION, source: 'set', previousValue: {}, value: {} });
    const capabilities = await service.capabilities();
    expect(capabilities.config_source).toMatchObject({
      availability: 'unavailable',
      issues: ['EFFECTIVE_CONFIG_INVALID', 'CONFIGURATION_ERROR:defaults.search_lane'],
    });
    expect(capabilities.search.lanes).toEqual([]);
    expect(JSON.stringify(capabilities)).not.toContain('fixture-private-key');
    await expect(service.search('query')).rejects.toMatchObject({ code: 'config.invalid' });
    await expect(service.fetch('https://example.test')).rejects.not.toThrow('fixture-private-key');
    expect(previous.search).not.toHaveBeenCalled();
    expect(previous.fetch).not.toHaveBeenCalled();
    createRuntimeMock.mockReturnValue(previous);
    expect((await service.capabilities()).config_source?.availability).toBe('ready');
  });

  it('rejects a donor revision mismatch before any credential-bearing operation', async () => {
    const runtime = stubService() as unknown as NbSearchRuntime;
    createRuntimeMock.mockReturnValue(runtime);
    ix.get(INbSearchSourceStore).withSource = async (reuse, _config, use) => use({
      env: {}, expectedRevision: 'different-resolver-revision',
      status: { reuse_local_config: reuse, layers: ['defaults', 'local', 'environment', 'kiki'], local_config: 'present', availability: 'ready', issues: [] },
    });
    const service = ix.get(INbSearchService);
    expect(Reflect.get(service, 'createRuntime')).toBeUndefined();
    expect(Reflect.get(service, 'currentRuntime')).toBeUndefined();
    expect(Reflect.get(service, 'requireRuntime')).toBeUndefined();
    expect((await service.capabilities()).config_source?.issues).toEqual(['LOCAL_CONFIG_RESOLVER_MISMATCH']);
    await expect(service.search('query')).rejects.toMatchObject({ code: 'config.invalid' });
    expect(runtime.search).not.toHaveBeenCalled();
  });

  it('reports fallback issues while the fetch chain remains available', async () => {
    createRuntimeMock.mockReturnValue({
      search: vi.fn(),
      fetch: vi.fn(),
      capabilities: vi.fn().mockResolvedValue(CAPABILITIES),
    } satisfies NbSearchRuntime);
    const status = await ix.get(INbSearchService).test();

    expect(status.search).toEqual({
      configured: true,
      available: true,
      selection: 'exa.search',
      issues: [],
    });
    expect(status.fetch).toEqual({
      configured: true,
      available: true,
      selection: 'direct.fetch -> jina.reader',
      issues: ['LANE_NOT_CONFIGURED'],
    });
  });

  it('reports a ready typed default lane as available', async () => {
    const capabilities = structuredClone(CAPABILITIES);
    capabilities.search.default_lane = 'context7.docs';
    capabilities.search.lanes = [{
      id: 'context7.docs',
      output: { channel: 'typed', schema_id: 'nb-search.docs-context@1' },
      execution_modes: ['sync'],
      availability: 'ready',
      issues: [],
      latency: 'medium',
      cost: 'cheap',
    }];
    createRuntimeMock.mockReturnValue({
      search: vi.fn(),
      fetch: vi.fn(),
      capabilities: vi.fn().mockResolvedValue(capabilities),
    } satisfies NbSearchRuntime);

    await expect(ix.get(INbSearchService).test()).resolves.toMatchObject({
      search: {
        configured: true,
        available: true,
        selection: 'context7.docs',
        issues: [],
      },
    });
  });

  it('reports the fetch chain unavailable when no pipeline can run', async () => {
    const capabilities = structuredClone(CAPABILITIES);
    for (const pipeline of capabilities.fetch.pipelines) {
      pipeline.availability = 'unavailable';
      pipeline.execution_modes = [];
    }
    createRuntimeMock.mockReturnValue({
      search: vi.fn(),
      fetch: vi.fn(),
      capabilities: vi.fn().mockResolvedValue(capabilities),
    } satisfies NbSearchRuntime);

    await expect(ix.get(INbSearchService).test()).resolves.toMatchObject({
      fetch: {
        configured: true,
        available: false,
        issues: ['LANE_NOT_CONFIGURED', 'FETCH_CHAIN_UNAVAILABLE'],
      },
    });
  });
});

describe('nb-search tool adapters', () => {
  let disposables: DisposableStore;
  let ix: TestInstantiationService;
  let service: INbSearchService;

  beforeEach(() => {
    disposables = new DisposableStore();
    service = stubService();
    ix = createServices(disposables, {
      additionalServices: (reg) => {
        reg.defineInstance(INbSearchService, service);
        reg.definePartialInstance(IAgentRuntimeService, {});
        reg.definePartialInstance(ISessionWorkspaceContext, { workDir: '/workspace', additionalDirs: [] });
        reg.define(IWebSearchTool, WebSearchTool);
        reg.define(IFetchURLTool, FetchURLTool);
      },
    });
  });

  afterEach(async () => {
    await disposables.dispose();
  });

  it('exposes an optional lane and forwards an explicit GMA selection', async () => {
    const tool = ix.get(IWebSearchTool);
    expect(tool.parameters).toMatchObject({ type: 'object', properties: { lane: { type: 'string' }, action: { enum: ['run', 'get', 'read', 'cancel'] } } });
    expect(tool.parameters).not.toHaveProperty('anyOf');
    expect(tool.parameters).not.toHaveProperty('oneOf');
    const controller = new AbortController();
    const input = { query: 'example', lane: 'gma.research' } satisfies NativeSearchInput;
    await execute(tool.resolveExecution(input), controller.signal);
    expect(service.search).toHaveBeenCalledWith(
      { action: 'run', query: 'example', lane: 'gma.research' },
      { requestId: 'call_test', signal: controller.signal },
    );
  });

  it('renders GMA answer and results without duplicating its full JSON', async () => {
    const envelope = typedSearchEnvelope();
    if (envelope.output?.channel !== 'typed') throw new Error('expected typed output');
    envelope.output.data = { answer: 'Grounded answer.', results: [{ title: 'Evidence', url: 'https://example.com/evidence' }] };
    service.search = vi.fn().mockResolvedValue(envelope);
    const result = await execute(ix.get(IWebSearchTool).resolveExecution({ query: 'example' }), new AbortController().signal);
    expect(result.output).toContain('Content:\nGrounded answer.');
    expect(result.output).toContain('Evidence: https://example.com/evidence');
    expect(result.output).not.toContain('Data:');
    expect(result.output).toContain('not independently verified');
  });

  it.each(SEARCH_INPUT_CASES)('validates and forwards the complete search contract: $name', async ({ input }) => {
    const tool = ix.get(IWebSearchTool);
    expectToolParametersToAccept(tool.parameters, input);
    const expected = searchInputSchema.parse({ ...input, action: 'action' in input ? input.action : 'run' });
    expect(parseNativeSearchInput(input)).toStrictEqual(expected);
    const signal = new AbortController().signal;
    service.search = vi.fn().mockImplementation(async (received: unknown) => searchEnvelopeForInput(received as SearchInput));

    const execution = await tool.resolveExecution(input);
    const result = await execute(execution, signal);
    expect(result.isError).toBe(expected.action === 'cancel');
    expect(service.search).toHaveBeenCalledTimes(1);
    expect(service.search).toHaveBeenCalledWith(expected, { requestId: 'call_test', signal });
    if (typeof result.output !== 'string') throw new Error('expected text output');
    const output = result.output;
    if ((expected.action === 'run' && expected.execution === 'async') || expected.action === 'get') {
      expect(output).toContain(`"job_id": "${SEARCH_JOB_ID}"`);
      expect(output).toContain('"poll_after_ms": 250');
    }
    if (expected.action === 'read') {
      expect(output).toContain('"data_base64": "YWJj"');
      expect(output).toContain('"next_cursor": "cursor-next"');
    }
    if (expected.action === 'cancel') {
      expect(output).toContain(`"job_id": "${SEARCH_JOB_ID}"`);
      expect(output).toContain('"state": "cancelled"');
    }
  });

  it.each(FETCH_INPUT_CASES)('validates and forwards the complete fetch contract: $name', async ({ input }) => {
    const tool = ix.get(IFetchURLTool);
    expectToolParametersToAccept(tool.parameters, input);
    const expected = fetchInputSchema.parse('action' in input ? input : 'source' in input ? { ...input, action: 'run' } : input);
    expect(parseNativeFetchInput(input)).toStrictEqual(expected);
    const signal = new AbortController().signal;
    service.fetch = vi.fn().mockImplementation(async (received: unknown) => fetchEnvelopeForInput(received as {
      action: 'run' | 'get' | 'read' | 'cancel';
      execution?: 'sync' | 'async';
    }));

    const execution = await tool.resolveExecution(input);
    const result = await execute(execution, signal);
    expect(result.isError).toBe(expected.action === 'cancel');
    expect(service.fetch).toHaveBeenCalledTimes(1);
    const forwarded = expected.action === 'run' && expected.source.kind === 'url' ? { ...expected, source: { ...expected.source, url: new URL(expected.source.url).href } } : expected;
    expect(service.fetch).toHaveBeenCalledWith(forwarded, { requestId: 'call_test', signal });
    if (typeof result.output !== 'string') throw new Error('expected text output');
    const output = result.output;
    if ((expected.action === 'run' && expected.execution === 'async') || expected.action === 'get') {
      expect(output).toContain(`"job_id": "${FETCH_JOB_ID}"`);
      expect(output).toContain('"poll_after_ms": 250');
    }
    if (expected.action === 'read') {
      expect(output).toContain('"data_base64": "YWJj"');
      expect(output).toContain('"next_cursor": "cursor-next"');
    }
    if (expected.action === 'cancel') {
      expect(output).toContain(`"job_id": "${FETCH_JOB_ID}"`);
      expect(output).toContain('"state": "cancelled"');
    }
  });

  it.each([
    ['mixed lane and lanes', { action: 'run', query: 'example', lane: 'exa.search', lanes: ['context7.docs'] }],
    ['async without idempotency', { action: 'run', query: 'example', execution: 'async' }],
    ['unknown field', { action: 'run', query: 'example', unexpected: true }],
  ])('rejects donor-invalid search input %s before calling the service', async (_name, input) => {
    const tool = ix.get(IWebSearchTool);
    const candidate = input as NativeSearchInput;
    expect(() => parseNativeSearchInput(candidate)).toThrow();
    const execution = await tool.resolveExecution(candidate);
    expect(execution).toMatchObject({ isError: true });
    expect(service.search).not.toHaveBeenCalled();
  });

  it('leaves an unregistered lane rejection to the runtime', async () => {
    const tool = ix.get(IWebSearchTool);
    const input = { action: 'run', query: 'example', lane: 'not.registered' } satisfies NativeSearchInput;
    expectToolParametersToAccept(tool.parameters, input);
    const expected = parseNativeSearchInput(input);
    const signal = new AbortController().signal;
    service.search = vi.fn().mockRejectedValue(new Error('LANE_NOT_REGISTERED'));

    const result = await execute(tool.resolveExecution(input), signal);
    expect(result.isError).toBe(true);
    expect(service.search).toHaveBeenCalledWith(expected, { requestId: 'call_test', signal });
  });

  it.each([
    ['sync idempotency key', { url: 'https://example.com', execution: 'sync', idempotency_key: 'sync-key' }],
    ['source async without idempotency key', { source: { kind: 'url', url: 'https://example.com' }, execution: 'async' }],
    ['mixed url shorthand and source', { url: 'https://example.com', source: { kind: 'url', url: 'https://example.com' } }],
    ['get without job_id', { action: 'get' }],
    ['unknown field', { url: 'https://example.com', unexpected: true }],
  ])('rejects donor-invalid fetch input %s before calling the service', async (_name, input) => {
    const tool = ix.get(IFetchURLTool);
    const candidate = input as NativeFetchInput;
    expect(() => parseNativeFetchInput(candidate)).toThrow();
    const execution = await tool.resolveExecution(candidate);
    expect(execution).toMatchObject({ isError: true });
    expect(service.fetch).not.toHaveBeenCalled();
  });

  it('keeps the WebSearch schema and display while forwarding cancellation', async () => {
    const controller = new AbortController();
    const tool = ix.get(IWebSearchTool);
    const execution = tool.resolveExecution({ query: 'example query' });
    const result = await execute(execution, controller.signal);

    expect(result.isError).toBe(false);
    expect(execution).toMatchObject({ display: { kind: 'search', query: 'example query' } });
    expect(service.search).toHaveBeenCalledWith({ action: 'run', query: 'example query' }, {
      requestId: 'call_test',
      signal: controller.signal,
    });
    expect(result.output).toContain('Title: Example');
    expect(result.output).toContain('URL: https://example.com/result');
  });

  it.each(['failed', 'timed_out', 'cancelled'] as const)(
    'does not report %s search output as success',
    async (status) => {
      service.search = vi.fn().mockResolvedValue(searchEnvelope(status));
      const result = await execute(
        ix.get(IWebSearchTool).resolveExecution({ query: 'example query' }),
        new AbortController().signal,
      );
      expect(result.isError).toBe(true);
    },
  );

  it('reports an empty results response as a normal successful search', async () => {
    service.search = vi.fn().mockResolvedValue(searchEnvelope('empty'));
    const result = await execute(
      ix.get(IWebSearchTool).resolveExecution({ query: 'example query' }),
      new AbortController().signal,
    );

    expect(result).toMatchObject({ isError: false, output: 'No search results found.' });
  });

  it('keeps partial results with warnings without failing when results are non-empty', async () => {
    service.search = vi.fn().mockResolvedValue(searchEnvelope('partial'));
    const result = await execute(
      ix.get(IWebSearchTool).resolveExecution({ query: 'example query' }),
      new AbortController().signal,
    );

    expect(result.isError).toBe(false);
    expect(result.output).toContain('Title: Example');
    expect(result.output).toContain('Search completed partially');
  });

  it('marks partial search results as error when zero usable results were returned', async () => {
    const emptyPartial = searchEnvelope('partial');
    if (emptyPartial.output?.channel !== 'results') throw new Error('expected results output');
    emptyPartial.output.results = [];
    service.search = vi.fn().mockResolvedValue(emptyPartial);
    const result = await execute(
      ix.get(IWebSearchTool).resolveExecution({ query: 'example query' }),
      new AbortController().signal,
    );

    expect(result.isError).toBe(true);
    expect(result.output).toContain('Search completed partially');
  });

  it('treats multi-lane partial WebSearch envelopes with usable results as non-error while preserving warnings', async () => {
    const partialWithResults = searchEnvelope('partial');
    if (partialWithResults.output?.channel !== 'results') throw new Error('expected results output');
    partialWithResults.output.lanes = ['exa.search', 'github.repositories'];
    partialWithResults.output.lane_outcomes = [
      { lane: 'exa.search', state: 'succeeded', ok: true, duration_ms: 120, result_count: 1, warnings: [] },
      {
        lane: 'github.repositories',
        state: 'failed',
        ok: false,
        duration_ms: 80,
        result_count: 0,
        warnings: [],
        error: { code: 'PROVIDER_RATE_LIMIT', message: 'GitHub rate limit hit', retryable: true },
      },
    ];
    service.search = vi.fn().mockResolvedValue(partialWithResults);

    const usable = await execute(
      ix.get(IWebSearchTool).resolveExecution({ query: ['query one', 'query two'], preset: 'code-and-docs' }),
      new AbortController().signal,
    );
    expect(usable.isError).toBe(false);
    expect(usable.output).toContain('"status": "partial"');
    expect(usable.output).toContain('GitHub rate limit hit');

    const emptyMultiLane = searchEnvelope('partial');
    if (emptyMultiLane.output?.channel !== 'results') throw new Error('expected results output');
    emptyMultiLane.output.results = [];
    service.search = vi.fn().mockResolvedValue(emptyMultiLane);
    const emptyPartial = await execute(
      ix.get(IWebSearchTool).resolveExecution({ query: ['query one', 'query two'], preset: 'code-and-docs' }),
      new AbortController().signal,
    );
    expect(emptyPartial.isError).toBe(true);

    const emptyTypedPartial = typedSearchEnvelope('partial');
    if (emptyTypedPartial.output?.channel !== 'typed') throw new Error('expected typed output');
    emptyTypedPartial.output.data = {
      library: { id: '/example/library', title: 'Example Library' },
      content: '',
      sources: [],
    };
    service.search = vi.fn().mockResolvedValue(emptyTypedPartial);
    const emptyTypedEnvelopeResult = await execute(
      ix.get(IWebSearchTool).resolveExecution({ query: ['example library'], lane: 'context7.docs' }),
      new AbortController().signal,
    );
    expect(emptyTypedEnvelopeResult.isError).toBe(true);

    service.search = vi.fn().mockResolvedValue(typedSearchEnvelope('partial'));
    const usableTypedEnvelopeResult = await execute(
      ix.get(IWebSearchTool).resolveExecution({ query: ['example library'], lane: 'context7.docs' }),
      new AbortController().signal,
    );
    expect(usableTypedEnvelopeResult.isError).toBe(false);
  });

  it('renders a succeeded typed lane with schema, sources, content, and JSON', async () => {
    service.search = vi.fn().mockResolvedValue(typedSearchEnvelope());
    const result = await execute(
      ix.get(IWebSearchTool).resolveExecution({ query: 'example library' }),
      new AbortController().signal,
    );

    expect(result.isError).toBe(false);
    expect(result.output).toContain('Schema: nb-search.docs-context@1');
    expect(result.output).toContain('Source lane: context7.docs');
    expect(result.output).toContain('Example docs: https://example.com/docs');
    expect(result.output).toContain('Typed documentation content.');
    expect(result.output).toContain('Metadata:');
    expect(result.output).toContain('Example Library');
    expect(result.output).not.toContain('Data:');
  });

  it('bounds large typed output through the tool accumulator', async () => {
    const envelope = typedSearchEnvelope();
    if (envelope.output?.channel !== 'typed') throw new Error('expected typed output');
    envelope.output.data = {
      content: 'x'.repeat(DEFAULT_TOOL_RESULT_MAX_RETAINED_CHARS + 1),
      sources: [],
    };
    service.search = vi.fn().mockResolvedValue(envelope);
    const result = await execute(
      ix.get(IWebSearchTool).resolveExecution({ query: 'example library' }),
      new AbortController().signal,
    );

    expect(result.isError).toBe(false);
    if (typeof result.output !== 'string') throw new Error('expected text output');
    expect(result.output.length).toBeLessThanOrEqual(DEFAULT_TOOL_RESULT_MAX_RETAINED_CHARS);
    expect(result.spill).toBeDefined();
  });

  it('keeps typed partial data with warnings without failing when payload is usable', async () => {
    service.search = vi.fn().mockResolvedValue(typedSearchEnvelope('partial'));
    const result = await execute(
      ix.get(IWebSearchTool).resolveExecution({ query: 'example library' }),
      new AbortController().signal,
    );

    expect(result.isError).toBe(false);
    expect(result.output).toContain('Schema: nb-search.docs-context@1');
    expect(result.output).toContain('Search completed partially');

    const emptyTyped = typedSearchEnvelope('partial');
    if (emptyTyped.output?.channel !== 'typed') throw new Error('expected typed output');
    emptyTyped.output.data = {
      library: { id: '/example/library', title: 'Example Library' },
      content: '   ',
      sources: [],
    };
    service.search = vi.fn().mockResolvedValue(emptyTyped);
    const emptyResult = await execute(
      ix.get(IWebSearchTool).resolveExecution({ query: 'example library' }),
      new AbortController().signal,
    );
    expect(emptyResult.isError).toBe(true);
  });

  it('uses the default fetch chain and preserves extracted output wording', async () => {
    const controller = new AbortController();
    const tool = ix.get(IFetchURLTool);
    const execution = await tool.resolveExecution({ url: 'https://example.com' });
    const result = await execute(execution, controller.signal);

    expect(result.isError).toBe(false);
    expect(execution).toMatchObject({ display: { kind: 'url_fetch', url: 'https://example.com/' } });
    expect(service.fetch).toHaveBeenCalledWith({ action: 'run', source: { kind: 'url', url: 'https://example.com/' } }, {
      requestId: 'call_test',
      signal: controller.signal,
    });
    expect(result.output).toBe(
      'The returned content is the main text extracted from the page. ' +
        'If you use it in your answer, cite this page as a markdown link, e.g. [title](url).\n\nBODY',
    );
  });

  it('reports successful truncation and deduplicates donor warnings without claiming a full body', async () => {
    const response = fetchEnvelope('succeeded', 'TRUNCATED BODY');
    const warning = { code: 'FETCH_CONTENT_CHARS_LIMIT', message: 'Content limit reached.', data: { max_content_chars: 14 } };
    response.documents[0] = { ...response.documents[0]!, content_type: 'text/plain', truncated: true, warnings: [warning] };
    response.hints = [warning, { code: 'FETCH_BYTES_LIMIT', message: 'Byte limit reached.', data: { max_bytes: 20 } }];
    service.fetch = vi.fn().mockResolvedValue(response);
    const result = await execute(ix.get(IFetchURLTool).resolveExecution({ url: 'https://example.com' }), new AbortController().signal);
    expect(result.isError).toBe(false);
    expect(result.output).toContain('truncated');
    expect(result.output).toContain('incomplete');
    expect(result.output).not.toContain('full response body');
    expect((result.output as string).split('FETCH_CONTENT_CHARS_LIMIT')).toHaveLength(2);
    expect(result.output).toContain('FETCH_BYTES_LIMIT');
    expect(result.output).toContain('max_content_chars');
    expect((result.output as string).split('TRUNCATED BODY')).toHaveLength(2);
  });

  it.each(['partial', 'empty', 'failed', 'timed_out', 'cancelled'] as const)(
    'does not report %s fetch output as success',
    async (status) => {
      service.fetch = vi.fn().mockResolvedValue(fetchEnvelope(status, status === 'empty' ? '' : 'BODY'));
      const result = await execute(
        ix.get(IFetchURLTool).resolveExecution({ url: 'https://example.com' }),
        new AbortController().signal,
      );
      expect(result.isError).toBe(true);
    },
  );

  it('throws when the caller aborts during the runtime operation', async () => {
    const controller = new AbortController();
    service.fetch = vi.fn().mockImplementation(async () => {
      controller.abort(new Error('Aborted by the user'));
      return fetchEnvelope('cancelled', '');
    });

    await expect(
      execute(ix.get(IFetchURLTool).resolveExecution({ url: 'https://example.com' }), controller.signal),
    ).rejects.toThrow('Aborted by the user');
  });
});

describe('NbSearch local CLI credential lane safety', () => {
  let disposables: DisposableStore;
  let ix: TestInstantiationService;
  let fixture: string;

  beforeEach(async () => {
    createRuntimeMock.mockReset();
    await mkdir(resolve('.tmp'), { recursive: true });
    fixture = await mkdtemp(join(resolve('.tmp'), 'nb-cli-safety-'));
    for (const key of Object.keys(process.env)) if (key.toUpperCase().startsWith('NB_SEARCH_')) vi.stubEnv(key, undefined);
    vi.stubEnv('NB_SEARCH_HOME', fixture);
    disposables = new DisposableStore();
    ix = createServices(disposables, {
      additionalServices: (reg) => {
        reg.definePartialInstance(IHostFileSystem, new HostFileSystem());
        reg.definePartialInstance(IFileSystemStorageService, {
          pathFor: (_scope, key) => join(fixture, 'cache', key),
          write: async () => undefined,
          size: async () => undefined,
        });
        reg.definePartialInstance(IConfigService, {
          ready: Promise.resolve(),
          onDidChangeConfiguration: Event.None as IConfigService['onDidChangeConfiguration'],
          get: ((domain: string) => domain === NB_SEARCH_SOURCE_SECTION
            ? { reuse_local_config: true }
            : domain === NB_SEARCH_SECTION ? {} : undefined) as IConfigService['get'],
        });
        reg.define(INbSearchSourceStore, NbSearchSourceStore);
        reg.define(INbSearchService, NbSearchService);
      },
    });
  });

  afterEach(async () => {
    await disposables.dispose();
    vi.unstubAllEnvs();
    await rm(fixture, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });

  function acceptRuntimeOnRevision(): void {
    createRuntimeMock.mockImplementation((options: { env: NodeJS.ProcessEnv; config: unknown }) => ({
      search: vi.fn(),
      fetch: vi.fn(),
      capabilities: vi.fn(async () => ({
        ...CAPABILITIES,
        revision: nbSearchConfigRevision(resolveNbSearchConfig(options.env, options.config as never, undefined)),
      })),
    }));
  }

  it('passes an imported CLI credential to the donor lane environment', async () => {
    await writeFile(join(fixture, 'config.json'), '{}');
    await writeFile(join(fixture, 'secrets.json'), JSON.stringify({ schema_version: '1', values: { NB_SEARCH_EXA_API_KEY: 'fixture-cli-key' } }));
    acceptRuntimeOnRevision();
    const capabilities = await ix.get(INbSearchService).capabilities();
    expect(capabilities.config_source).toMatchObject({ availability: 'ready', local_credentials: 'present', credential_source: 'environment+local' });
    expect(createRuntimeMock).toHaveBeenCalledTimes(1);
    const passed = createRuntimeMock.mock.calls[0]?.[0] as { env: NodeJS.ProcessEnv };
    expect(passed.env['NB_SEARCH_EXA_API_KEY']).toBe('fixture-cli-key');
  });

  it('ignores a corrupt CLI credential file and never substitutes a managed or env account', async () => {
    const storage = ix.get(IFileSystemStorageService);
    const env = copyNbSearchEnvironment(process.env);
    const config = resolveNbSearchConfig(env, undefined, undefined);
    const binding = managedBinding(config, 'exa.default', env);
    const managed = new TextEncoder().encode(JSON.stringify({
      schema_version: '1',
      slots: { 'exa.default': { provider_id: 'exa', env: 'NB_SEARCH_EXA_API_KEY', binding, value: 'fixture-managed-exa' } },
    }));
    storage.size = vi.fn(async () => managed.length);
    storage.read = vi.fn(async () => managed);
    vi.stubEnv('NB_SEARCH_EXA_API_KEY', undefined);
    await writeFile(join(fixture, 'config.json'), '{}');
    await writeFile(join(fixture, 'secrets.json'), '{fixture-private-invalid');
    acceptRuntimeOnRevision();
    const capabilities = await ix.get(INbSearchService).capabilities();
    expect(capabilities.config_source).toMatchObject({ availability: 'ready', local_credentials: 'invalid', issues: ['LOCAL_CREDENTIALS_INVALID'] });
    expect(JSON.stringify(capabilities)).not.toContain('fixture-private-invalid');
    expect(JSON.stringify(capabilities)).not.toContain('fixture-managed-exa');
    expect(createRuntimeMock).toHaveBeenCalledTimes(1);
    const passed = createRuntimeMock.mock.calls[0]?.[0] as { env: NodeJS.ProcessEnv };
    expect(passed.env['NB_SEARCH_EXA_API_KEY']).toBeUndefined();
  });
});

describe('NbSearchSourceStore single-key provider inheritance', () => {
  let disposables: DisposableStore;
  let fixture: string;

  beforeEach(async () => {
    await mkdir(resolve('.tmp'), { recursive: true });
    fixture = await mkdtemp(join(resolve('.tmp'), 'nb-inherit-'));
    for (const key of Object.keys(process.env)) if (key.toUpperCase().startsWith('NB_SEARCH_')) vi.stubEnv(key, undefined);
    disposables = new DisposableStore();
  });

  afterEach(async () => {
    await disposables.dispose();
    vi.unstubAllEnvs();
    await rm(fixture, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });

  it('inherits same-origin provider/credential key for exa.gateway and tavily.gateway without leaking to third-party origins', async () => {
    const kikiConfigData: Record<string, unknown> = {
      providers: {
        gateway: { type: 'anthropic', baseUrl: 'https://api.example.test/v1', credentialId: 'gateway' },
      },
      credentials: {
        gateway: { kind: 'api_key', apiKey: 'sk-gateway-shared-key-123' },
      },
    };
    const nbPatch = {
      credential_slots: {
        'exa.gateway': { provider_id: 'exa', env: 'NB_SEARCH_EXA_GATEWAY_API_KEY' },
        'tavily.gateway': { provider_id: 'tavily', env: 'NB_SEARCH_TAVILY_GATEWAY_API_KEY' },
      },
      provider_instances: {
        'exa.gateway': { provider_id: 'exa', enabled: true, base_url: 'https://api.example.test/raw/68', credential_slot_id: 'exa.gateway', options: {} },
        'tavily.gateway': { provider_id: 'tavily', enabled: true, base_url: 'https://api.example.test/raw/69', credential_slot_id: 'tavily.gateway', options: {} },
      },
    } as never;

    const ix = createServices(disposables, {
      additionalServices: (reg) => {
        reg.definePartialInstance(IHostFileSystem, new HostFileSystem());
        reg.definePartialInstance(IFileSystemStorageService, {
          pathFor: (_scope, key) => join(fixture, 'cache', key),
          write: async () => undefined,
          size: async () => undefined,
          read: async () => undefined,
        });
        reg.definePartialInstance(IConfigService, {
          ready: Promise.resolve(),
          onDidChangeConfiguration: Event.None as IConfigService['onDidChangeConfiguration'],
          get: ((domain: string) => kikiConfigData[domain]) as IConfigService['get'],
        });
        reg.define(INbSearchSourceStore, NbSearchSourceStore);
      },
    });

    const store = ix.get(INbSearchSourceStore);
    const source = await store.withSource(false, nbPatch, (value) => value);

    expect(source.env['NB_SEARCH_EXA_GATEWAY_API_KEY']).toBe('sk-gateway-shared-key-123');
    expect(source.env['NB_SEARCH_TAVILY_GATEWAY_API_KEY']).toBe('sk-gateway-shared-key-123');
    expect(source.env['NB_SEARCH_EXA_API_KEY']).toBeUndefined();
    expect(source.status.credential_source).toBe('environment+managed');

    const exaView = await store.readManaged(source, 'exa.gateway', true);
    expect(exaView.active).toBe(true);
    expect(exaView.source).toBe('managed');
    expect(exaView.value).toBeUndefined();

    const tavilyView = await store.readManaged(source, 'tavily.gateway', false);
    expect(tavilyView.active).toBe(true);
    expect(tavilyView.source).toBe('managed');
    expect(tavilyView.value).toBeUndefined();

    const defaultExaView = await store.readManaged(source, 'exa.default', true);
    expect(defaultExaView.active).toBe(false);
    expect(defaultExaView.source).toBe('none');
  });

  it('prefers explicit nb_search env or managed override over inherited provider key', async () => {
    vi.stubEnv('NB_SEARCH_EXA_GATEWAY_API_KEY', 'explicit-env-exa-key');
    const ix = createServices(disposables, {
      additionalServices: (reg) => {
        reg.definePartialInstance(IHostFileSystem, new HostFileSystem());
        reg.definePartialInstance(IFileSystemStorageService, {
          pathFor: (_scope, key) => join(fixture, 'cache', key),
          write: async () => undefined,
          size: async () => undefined,
          read: async () => undefined,
        });
        reg.definePartialInstance(IConfigService, {
          ready: Promise.resolve(),
          onDidChangeConfiguration: Event.None as IConfigService['onDidChangeConfiguration'],
          get: ((domain: string) => domain === 'providers'
            ? { gateway: { type: 'anthropic', baseUrl: 'https://api.example.test/v1', apiKey: 'sk-gateway-shared-key-123' } }
            : undefined) as IConfigService['get'],
        });
        reg.define(INbSearchSourceStore, NbSearchSourceStore);
      },
    });
    const nbPatch = {
      credential_slots: {
        'exa.gateway': { provider_id: 'exa', env: 'NB_SEARCH_EXA_GATEWAY_API_KEY' },
      },
      provider_instances: {
        'exa.gateway': { provider_id: 'exa', enabled: true, base_url: 'https://api.example.test/raw/68', credential_slot_id: 'exa.gateway', options: {} },
      },
    } as never;
    const store = ix.get(INbSearchSourceStore);
    const source = await store.withSource(false, nbPatch, (value) => value);
    expect(source.env['NB_SEARCH_EXA_GATEWAY_API_KEY']).toBe('explicit-env-exa-key');
    const view = await store.readManaged(source, 'exa.gateway', true);
    expect(view.source).toBe('environment');
    expect(view.value).toBe('explicit-env-exa-key');
  });

  it('fails closed when another instance shares the same env variable with a different or missing origin', async () => {
    const ix = createServices(disposables, {
      additionalServices: (reg) => {
        reg.definePartialInstance(IHostFileSystem, new HostFileSystem());
        reg.definePartialInstance(IFileSystemStorageService, {
          pathFor: (_scope, key) => join(fixture, 'cache', key),
          write: async () => undefined,
          size: async () => undefined,
          read: async () => undefined,
        });
        reg.definePartialInstance(IConfigService, {
          ready: Promise.resolve(),
          onDidChangeConfiguration: Event.None as IConfigService['onDidChangeConfiguration'],
          get: ((domain: string) => domain === 'providers'
            ? { gateway: { type: 'anthropic', baseUrl: 'https://api.example.test/v1', apiKey: 'sk-gateway-shared-key-123' } }
            : undefined) as IConfigService['get'],
        });
        reg.define(INbSearchSourceStore, NbSearchSourceStore);
      },
    });
    const nbPatch = {
      credential_slots: {
        'exa.shared': { provider_id: 'exa', env: 'NB_SEARCH_SHARED_KEY' },
        'exa.no_origin': { provider_id: 'exa', env: 'NB_SEARCH_NO_ORIGIN_KEY' },
      },
      provider_instances: {
        'exa.gateway': { provider_id: 'exa', enabled: true, base_url: 'https://api.example.test/raw/68', credential_slot_id: 'exa.shared', options: {} },
        'exa.other': { provider_id: 'exa', enabled: true, base_url: 'https://api.other.test/v1', credential_slot_id: 'exa.shared', options: {} },
        'exa.unknown': { provider_id: 'exa', enabled: true, credential_slot_id: 'exa.no_origin', options: {} },
      },
    } as never;
    const store = ix.get(INbSearchSourceStore);
    const source = await store.withSource(false, nbPatch, (value) => value);
    expect(source.env['NB_SEARCH_SHARED_KEY']).toBeUndefined();
    expect(source.env['NB_SEARCH_NO_ORIGIN_KEY']).toBeUndefined();
  });

  it('never reveals inherited key through a second same-origin slot sharing the same env variable', async () => {
    const ix = createServices(disposables, {
      additionalServices: (reg) => {
        reg.definePartialInstance(IHostFileSystem, new HostFileSystem());
        reg.definePartialInstance(IFileSystemStorageService, {
          pathFor: (_scope, key) => join(fixture, 'cache', key),
          write: async () => undefined,
          size: async () => undefined,
          read: async () => undefined,
        });
        reg.definePartialInstance(IConfigService, {
          ready: Promise.resolve(),
          onDidChangeConfiguration: Event.None as IConfigService['onDidChangeConfiguration'],
          get: ((domain: string) => domain === 'providers'
            ? { gateway: { type: 'anthropic', baseUrl: 'https://api.example.test/v1', apiKey: 'sk-gateway-alias-secret' } }
            : undefined) as IConfigService['get'],
        });
        reg.define(INbSearchSourceStore, NbSearchSourceStore);
      },
    });
    const nbPatch = {
      credential_slots: {
        'exa.slotA': { provider_id: 'exa', env: 'NB_SEARCH_GATEWAY_ALIAS_KEY' },
        'tavily.slotB': { provider_id: 'tavily', env: 'NB_SEARCH_GATEWAY_ALIAS_KEY' },
      },
      provider_instances: {
        'exa.gateway': { provider_id: 'exa', enabled: true, base_url: 'https://api.example.test/raw/68', credential_slot_id: 'exa.slotA', options: {} },
        'tavily.gateway': { provider_id: 'tavily', enabled: true, base_url: 'https://api.example.test/raw/69', credential_slot_id: 'tavily.slotB', options: {} },
      },
    } as never;
    const store = ix.get(INbSearchSourceStore);
    const source = await store.withSource(false, nbPatch, (value) => value);
    expect(source.env['NB_SEARCH_GATEWAY_ALIAS_KEY']).toBe('sk-gateway-alias-secret');
    const aliasView = await store.readManaged(source, 'tavily.gateway', true);
    expect(aliasView.active).toBe(true);
    expect(aliasView.source).toBe('managed');
    expect(aliasView.value).toBeUndefined();
  });

  it('fails closed on a named provider suffix without falling through to a sibling same-origin provider', async () => {
    const ix = createServices(disposables, {
      additionalServices: (reg) => {
        reg.definePartialInstance(IHostFileSystem, new HostFileSystem());
        reg.definePartialInstance(IFileSystemStorageService, {
          pathFor: (_scope, key) => join(fixture, 'cache', key),
          write: async () => undefined,
          size: async () => undefined,
          read: async () => undefined,
        });
        reg.definePartialInstance(IConfigService, {
          ready: Promise.resolve(),
          onDidChangeConfiguration: Event.None as IConfigService['onDidChangeConfiguration'],
          get: ((domain: string) => domain === 'providers'
            ? {
                gateway: { type: 'anthropic', baseUrl: 'https://api.example.test/v1' },
                sibling: { type: 'anthropic', baseUrl: 'https://api.example.test/v1', apiKey: 'sk-sibling-secret-do-not-steal' },
              }
            : undefined) as IConfigService['get'],
        });
        reg.define(INbSearchSourceStore, NbSearchSourceStore);
      },
    });
    const nbPatch = {
      credential_slots: {
        'exa.gateway': { provider_id: 'exa', env: 'NB_SEARCH_EXA_GATEWAY_API_KEY' },
        'exa.missing': { provider_id: 'exa', env: 'NB_SEARCH_EXA_MISSING_API_KEY' },
      },
      provider_instances: {
        'exa.gateway': { provider_id: 'exa', enabled: true, base_url: 'https://api.example.test/raw/68', credential_slot_id: 'exa.gateway', options: {} },
        'exa.missing': { provider_id: 'exa', enabled: true, base_url: 'https://api.example.test/raw/68', credential_slot_id: 'exa.missing', options: {} },
      },
    } as never;
    const store = ix.get(INbSearchSourceStore);
    const source = await store.withSource(false, nbPatch, (value) => value);
    expect(source.env['NB_SEARCH_EXA_GATEWAY_API_KEY']).toBeUndefined();
    expect(source.env['NB_SEARCH_EXA_MISSING_API_KEY']).toBeUndefined();
  });

  it('inherits same-origin provider key cleanly without stale mismatch warning when gui-credentials base_url fingerprint drifts, and surfaces zero-secret mismatch hints otherwise', async () => {
    const storedSecret = 'sk-old-gui-secret-never-leak';
    const staleDoc = Buffer.from(JSON.stringify({
      schema_version: '1',
      slots: {
        'exa.gateway': { provider_id: 'exa', env: 'NB_SEARCH_EXA_GATEWAY_API_KEY', binding: 'stale-old-base-url-fingerprint', value: storedSecret },
        'exa.standalone': { provider_id: 'exa', env: 'NB_SEARCH_EXA_STANDALONE_API_KEY', binding: 'stale-standalone-fingerprint', value: storedSecret },
      },
    }), 'utf8');
    const ix = createServices(disposables, {
      additionalServices: (reg) => {
        reg.definePartialInstance(IHostFileSystem, new HostFileSystem());
        reg.definePartialInstance(IFileSystemStorageService, {
          pathFor: (_scope, key) => join(fixture, 'cache', key),
          write: async () => undefined,
          size: async (_scope, key) => key === 'gui-credentials.json' ? staleDoc.byteLength : undefined,
          read: async (_scope, key) => key === 'gui-credentials.json' ? staleDoc : undefined,
        });
        reg.definePartialInstance(IConfigService, {
          ready: Promise.resolve(),
          onDidChangeConfiguration: Event.None as IConfigService['onDidChangeConfiguration'],
          get: ((domain: string) => domain === 'providers'
            ? { gateway: { type: 'anthropic', baseUrl: 'https://direct.example.test/v1', apiKey: 'sk-live-gateway-key' } }
            : undefined) as IConfigService['get'],
        });
        reg.define(INbSearchSourceStore, NbSearchSourceStore);
      },
    });
    const nbPatch = {
      credential_slots: {
        'exa.gateway': { provider_id: 'exa', env: 'NB_SEARCH_EXA_GATEWAY_API_KEY' },
        'exa.standalone': { provider_id: 'exa', env: 'NB_SEARCH_EXA_STANDALONE_API_KEY' },
      },
      provider_instances: {
        'exa.gateway': { provider_id: 'exa', enabled: true, base_url: 'https://direct.example.test/raw/68', credential_slot_id: 'exa.gateway', options: {} },
        'exa.standalone': { provider_id: 'exa', enabled: true, base_url: 'https://other.example.test/raw/99', credential_slot_id: 'exa.standalone', options: {} },
      },
    } as never;
    const store = ix.get(INbSearchSourceStore);
    const source = await store.withSource(false, nbPatch, (value) => value);
    expect(source.env['NB_SEARCH_EXA_GATEWAY_API_KEY']).toBe('sk-live-gateway-key');
    expect(source.env['NB_SEARCH_EXA_STANDALONE_API_KEY']).toBeUndefined();
    expect(source.status.issues).not.toContain('MANAGED_CREDENTIALS_MISMATCH:exa.gateway');
    expect(source.status.issues).toContain('MANAGED_CREDENTIALS_MISMATCH:exa.standalone');

    const { describeCapabilities } = await import('#/app/nbSearch/toolDescriptions');
    const described = describeCapabilities({
      schema_version: '3.0',
      revision: 'rev-1',
      config_source: source.status,
      providers: { descriptors: [], instances: [] },
      search: { lanes: [], presets: [], limits: { max_queries: 1, max_results: 1, max_timeout_ms: 1000, max_inline_bytes: 1024 } },
      fetch: { default_representation: 'markdown', inputs: [], chains: [], pipelines: [], limits: { max_source_bytes: 1024, max_response_bytes: 1024, max_content_chars: 1024, max_redirects: 1, max_timeout_ms: 1000, max_inline_bytes: 1024 } },
      jobs: { result_ttl_seconds: 60, cancel_supported: true },
    });
    expect(described.search).toContain('exa.standalone');
    expect(described.search).not.toContain('exa.gateway');
    expect(described.search).not.toContain(storedSecret);
    expect(described.search).not.toContain('sk-live-gateway-key');
  });

  it('surfaces managed credential mismatch hints on PRESET_UNAVAILABLE and in test() readiness issues', async () => {
    const unavailableCaps = structuredClone(CAPABILITIES);
    for (const lane of unavailableCaps.search.lanes) {
      lane.availability = 'unavailable';
      lane.execution_modes = [];
      lane.issues = [{ code: 'LANE_NOT_CONFIGURED' }];
    }
    createRuntimeMock.mockImplementation((arg: { readonly captured?: { readonly config_revision: string } }) => ({
      search: vi.fn().mockResolvedValue({
        error: { code: 'PRESET_UNAVAILABLE', message: 'preset custom_exa has no ready lanes' },
      }),
      fetch: vi.fn(),
      capabilities: vi.fn().mockResolvedValue({ ...unavailableCaps, revision: arg.captured?.config_revision ?? unavailableCaps.revision }),
    }) satisfies NbSearchRuntime);
    vi.stubEnv('NB_SEARCH_HOME', join(fixture, 'nb-search'));
    vi.stubEnv('NB_SEARCH_EXA_API_KEY', '');
    const staleDoc = Buffer.from(JSON.stringify({
      schema_version: '1',
      slots: {
        'exa.default': { provider_id: 'exa', env: 'NB_SEARCH_EXA_API_KEY', binding: 'stale-old-binding', value: 'sk-stale-secret' },
      },
    }), 'utf8');
    const ix = createServices(disposables, {
      additionalServices: (reg) => {
        reg.definePartialInstance(IHostFileSystem, new HostFileSystem());
        reg.definePartialInstance(IFileSystemStorageService, {
          pathFor: (_scope, key) => join(fixture, 'cache', key),
          write: async () => undefined,
          size: async (_scope, key) => key === 'gui-credentials.json' ? staleDoc.byteLength : undefined,
          read: async (_scope, key) => key === 'gui-credentials.json' ? staleDoc : undefined,
        });
        reg.definePartialInstance(IConfigService, {
          ready: Promise.resolve(),
          onDidChangeConfiguration: Event.None as IConfigService['onDidChangeConfiguration'],
          get: ((domain: string) => domain === NB_SEARCH_SOURCE_SECTION
            ? { reuse_local_config: false }
            : undefined) as IConfigService['get'],
        });
        reg.define(INbSearchSourceStore, NbSearchSourceStore);
        reg.define(INbSearchService, NbSearchService);
      },
    });
    const service = ix.get(INbSearchService);
    const status = await service.test();
    expect(status.search.available).toBe(false);
    expect(status.search.issues).toContain('MANAGED_CREDENTIALS_MISMATCH:exa.default');

    const result = await service.search({ action: 'run', query: ['kiki'], preset: 'custom_exa' });
    expect('error' in result && result.error !== undefined).toBe(true);
    if ('error' in result && result.error !== undefined) {
      expect(result.error.code).toBe('PRESET_UNAVAILABLE');
      expect(result.error.message).toContain('exa.default');
      expect(result.error.message).not.toContain('sk-stale-secret');
    }
  });
});

describe('rawGatewayQuota pool deduplication and channel matching', () => {
  afterEach(async () => {
    const { clearRawGatewayQuotaUnsupportedCache } = await import('#/app/nbSearch/rawGatewayQuota');
    clearRawGatewayQuotaUnsupportedCache();
  });

  it('issues one pool query across multiple downstream keys and returns one pool entry', async () => {
    const { fetchRawGatewayKeyUsage, parseRawGatewayRoute } = await import('#/app/nbSearch/rawGatewayQuota');
    const route = parseRawGatewayRoute('https://api.example.test/prefix/raw/69');
    expect(route).toEqual({ origin: 'https://api.example.test', channelId: '69' });

    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      object: 'list',
      generated_at: '2026-11-26T00:00:00Z',
      data: [{
        channel_id: 69,
        channel_name: 'Search Pool',
        quota_summary: { total_used: 25, total_limit: 100, total_remaining: 75, currency: 'credits' },
      }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const result = await fetchRawGatewayKeyUsage({
      instanceId: 'tavily.gateway',
      providerId: 'tavily',
      route: route!,
      keys: ['sk-key-1', 'sk-key-2', 'sk-key-3'],
      fetchImpl: fetchMock as typeof fetch,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.balance_supported).toBe(true);
    expect(result.keys).toHaveLength(1);
    expect(result.keys[0]?.usage?.remaining).toBe(75);
  });

  it('does not fall back to data[0] when gateway ignores channel_id filter', async () => {
    const { fetchRawGatewayKeyUsage, parseRawGatewayRoute } = await import('#/app/nbSearch/rawGatewayQuota');
    const route = parseRawGatewayRoute('https://api.example.test/raw/69')!;

    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      object: 'list',
      generated_at: '2026-11-26T00:00:00Z',
      data: [{
        channel_id: 42,
        channel_name: 'Wrong Channel',
        quota_summary: { total_used: 1, total_limit: 999, total_remaining: 998, currency: 'credits' },
      }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const result = await fetchRawGatewayKeyUsage({
      instanceId: 'tavily.gateway',
      providerId: 'tavily',
      route,
      keys: ['sk-key-1'],
      fetchImpl: fetchMock as typeof fetch,
    });

    expect(result.keys).toHaveLength(1);
    expect(result.keys[0]?.usage).toBeUndefined();
    expect(result.keys[0]?.usage_error).toBe('unavailable');
  });

  it('falls back to a later valid key when the first key returns 401 and stops once pool quota succeeds', async () => {
    const { fetchRawGatewayKeyUsage, parseRawGatewayRoute } = await import('#/app/nbSearch/rawGatewayQuota');
    const route = parseRawGatewayRoute('https://api.example.test/raw/69')!;

    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'invalid_api_key' } }), { status: 401, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        object: 'list',
        data: [{ channel_id: 69, quota_summary: { total_used: 10, total_limit: 50, total_remaining: 40 } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const result = await fetchRawGatewayKeyUsage({
      instanceId: 'exa.gateway',
      providerId: 'exa',
      route,
      keys: ['sk-dead', 'sk-good', 'sk-unused'],
      fetchImpl: fetchMock as typeof fetch,
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.keys).toHaveLength(1);
    expect(result.keys[0]?.usage?.remaining).toBe(40);
  });

  it('blocks private, loopback, CGNAT, link-local, trailing-dot, and IPv4-mapped IPv6 raw gateway hosts', async () => {
    const { parseRawGatewayRoute } = await import('#/app/nbSearch/rawGatewayQuota');

    for (const blocked of [
      'http://localhost./raw/1',
      'http://sub.localhost./raw/1',
      'http://127.0.0.1/raw/1',
      'http://100.64.0.1/raw/1',
      'http://169.254.169.254/raw/1',
      'http://[::]/raw/1',
      'http://[::1]/raw/1',
      'http://[::ffff:127.0.0.1]/raw/1',
      'http://[::ffff:10.0.0.1]/raw/1',
      'http://[::ffff:169.254.169.254]/raw/1',
      'http://[::ffff:7f00:1]/raw/1',
      'http://[0:0:0:0:0:ffff:127.0.0.1]/raw/1',
      'http://[::ffff:192.168.1.1]/raw/1',
      'http://[fe81::1]/raw/1',
      'http://[febf::1]/raw/1',
      'http://[fec0::1]/raw/1',
      'http://[fc00::1]/raw/1',
      'http://[fd12::1]/raw/1',
      'http://[64:ff9b::10.0.0.1]/raw/1',
      'http://[2002:7f00:1::]/raw/1',
    ]) {
      expect(parseRawGatewayRoute(blocked), blocked).toBeUndefined();
    }

    expect(parseRawGatewayRoute('https://api.example.test/raw/42')).toEqual({
      origin: 'https://api.example.test',
      channelId: '42',
    });
    expect(parseRawGatewayRoute('https://93.184.216.34/raw/42')).toEqual({
      origin: 'https://93.184.216.34',
      channelId: '42',
    });
    expect(parseRawGatewayRoute('https://[2606:4700:4700::1111]/raw/42')).toEqual({
      origin: 'https://[2606:4700:4700::1111]',
      channelId: '42',
    });
    expect(parseRawGatewayRoute('http://[::ffff:93.184.216.34]/raw/42')).toEqual({
      origin: 'http://[::ffff:5db8:d822]',
      channelId: '42',
    });
  });
});
