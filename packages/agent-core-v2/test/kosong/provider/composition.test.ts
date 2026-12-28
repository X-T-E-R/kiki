import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer, type RequestListener } from 'node:http';
import { release as osRelease } from 'node:os';
import { pathToFileURL } from 'node:url';
import { zstdDecompressSync } from 'node:zlib';
import { nativeSearchParameters, nativeFetchParameters } from '#/app/nbSearch/nativeInput';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import Anthropic, { APIError as AnthropicAPIError } from '@anthropic-ai/sdk';
import { ApiError as GoogleApiError } from '@google/genai';
import OpenAI from 'openai';
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import type { Response as OpenAIResponse, ResponseOutputMessage, ResponseOutputText, ResponseStreamEvent } from 'openai/resources/responses/responses';
import { generate, readGenerateFailureFacts } from '#/kosong/contract/generate';
import { fromErrorPayload, toErrorPayload } from '#/_base/errors/serialize';
import { safeProviderFailureDetails } from '#/kosong/contract/streamDiagnostics';
import { IAgentProfileService } from '#/agent/profile/profile';
import { projectDynamicToolSchemas } from '#/agent/llmRequester/dynamicToolProjection';
import { resolveRetryDelay } from '#/agent/stepRetry/retryPolicy';
import { IAgentTaskService } from '#/agent/task/task';
import { ITaskService } from '#/app/task/task';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { IProtocolAdapterRegistry } from '#/kosong/protocol/protocol';
import { createTestAgent, permissionModeServices, appService } from '../../harness';

import { isUnknownCapability } from '#/kosong/contract/capability';
import {
  APIConnectionError,
  APIProviderQuotaExhaustedError,
  APIProviderRateLimitError,
  APIStatusError,
  isRetryableGenerateError,
  isRetryableUncommittedStreamOverloadError,
  readProviderEventErrorCode,
  requestDeliveryProvenance,
} from '#/kosong/contract/errors';
import { TRUNCATED_AUDIO_OMITTED_TEXT, type Message } from '#/kosong/contract/message';
import type {
  ChatProvider,
  GenerateOptions,
  ResponseFormat,
  StreamedMessage,
  ToolChoice,
} from '#/kosong/contract/provider';
import '#/kosong/provider/bases/anthropic/index';
import {
  AnthropicChatProvider,
  resolveDefaultMaxTokens,
} from '#/kosong/provider/bases/anthropic/anthropic';
import {
  bindThreadMessageDigestKey,
  classifyAnthropicThreadError,
  hashThreadMessages,
} from '#/kosong/provider/bases/anthropic/anthropic-threads';
import '#/kosong/provider/bases/google-genai/index';
import { GoogleGenAIChatProvider, GoogleGenAIStreamedMessage } from '#/kosong/provider/bases/google-genai/google-genai';
import '#/kosong/provider/bases/openai/index';
import { OpenAIResponsesChatProvider, OpenAIResponsesStreamedMessage, mapAudioUrlToInputItem, usesOpenAIResponsesDeveloperRole } from '#/kosong/provider/bases/openai/openai-responses';
import { OpenAILegacyChatProvider, OpenAILegacyStreamedMessage } from '#/kosong/provider/bases/openai/openai-legacy';
import { ReasoningKeyDialect } from '#/kosong/provider/bases/openai/reasoning-key';
import {
  mergeProviderRequestAuth,
  mergeRequestHeaders,
  requestIdentityFetch,
} from '#/kosong/provider/bases/request-auth';
import { ProtocolAdapterRegistry } from '#/kosong/provider/protocolAdapterRegistry';
import { providerImagePolicy } from '#/kosong/provider/providerImagePolicy';
import { ModelRequesterImpl } from '#/kosong/model/modelRequesterImpl';
import { resolveAuthoredRequestIdentity } from '#/kosong/requestIdentity/requestIdentityPolicy';
import { projectRequestIdentity } from '#/kosong/requestIdentity/requestIdentityProjector';
import { codexTerminalToken } from '#/kosong/requestIdentity/requestIdentityProfile';
import {
  getProviderDefinition,
  getProviderDefinitions,
  hasProviderDefinition,
  registerProviderDefinition,
  resolveProviderEndpoint,
} from '#/kosong/provider/providerDefinition';
import '#/kosong/provider/providers/kimi/kimi.contrib';
import { KimiFiles } from '#/kosong/provider/providers/kimi/kimi-files';
import '#/kosong/provider/providers/standard.contrib';

registerProviderDefinition({
  id: 'header-vendor',
  baseProtocol: 'openai',
  traits: [
    {
      defaultHeaders: () => ({ 'x-shared': 'trait', 'x-trait-only': 'trait' }),
    },
  ],
});

registerProviderDefinition({
  id: 'cap-vendor',
  baseProtocol: 'openai',
  traits: [
    {
      capability: (modelName) =>
        modelName === 'special-model'
          ? {
              image_in: true,
              video_in: false,
              audio_in: false,
              thinking: false,
              tool_use: true,
              max_context_tokens: 0,
            }
          : undefined,
    },
  ],
});

const ENV_KEYS = [
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'KIMI_API_KEY',
  'KIMI_BASE_URL',
  'GOOGLE_API_KEY',
  'GEMINI_API_KEY',
  'VERTEXAI_API_KEY',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'GCLOUD_PROJECT',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GOOGLE_VERTEX_BASE_URL',
  'GOOGLE_GEMINI_BASE_URL',
  'GOOGLE_APPLICATION_CREDENTIALS',
] as const;

let envSnapshot: Record<string, string | undefined>;

beforeEach(() => {
  envSnapshot = {};
  for (const key of ENV_KEYS) {
    envSnapshot[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const key of ENV_KEYS) {
    const value = envSnapshot[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

async function captureRejectedFetch(run: () => Promise<unknown>): Promise<Request> {
  let captured: Request | undefined;
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    captured = new Request(input, init);
    return new Response(JSON.stringify({ error: { message: 'stop', type: 'invalid_request_error' } }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    });
  }));
  await run().catch(() => undefined);
  if (captured === undefined) throw new Error('fetch was not called');
  return captured;
}

describe('explicit tool choice wire encoding', () => {
  it.each(['anthropic', 'openai', 'openai_responses', 'google-genai'] as const)('encodes choices without changing the implicit first request on %s', async protocol => {
    const choices: readonly (ToolChoice | undefined)[] = [undefined, 'auto', 'none', 'required', { type: 'function', name: 'Lookup' }];
    for (const toolChoice of choices) {
      const request = await captureRejectedFetch(async () => {
        const options = { model: 'fixture-model', apiKey: 'YOUR_API_KEY', baseUrl: 'https://example.test/v1' };
        const provider = protocol === 'anthropic' ? new AnthropicChatProvider(options)
          : protocol === 'openai' ? new OpenAILegacyChatProvider(options)
          : protocol === 'openai_responses' ? new OpenAIResponsesChatProvider(options) : new GoogleGenAIChatProvider(options);
        return provider.generate('fixture system', [{ name: 'Lookup', description: 'Look up', parameters: { type: 'object', properties: {} } }], PROBE_HISTORY,
          { toolChoice, thinking: toolChoice === 'auto' ? { effort: 'high' } : undefined });
      });
      const body = await request.json() as Record<string, unknown>;
      if (protocol === 'google-genai') {
        expect(body['toolConfig']).toEqual(toolChoice === undefined ? undefined : {
          functionCallingConfig: typeof toolChoice === 'object'
            ? { mode: 'ANY', allowedFunctionNames: ['Lookup'] }
            : { mode: toolChoice === 'auto' ? 'AUTO' : toolChoice === 'none' ? 'NONE' : 'ANY' },
        });
      } else {
        const expected = toolChoice === undefined ? undefined : protocol === 'anthropic'
          ? typeof toolChoice === 'object' ? { type: 'tool', name: 'Lookup' } : { type: toolChoice === 'required' ? 'any' : toolChoice }
          : protocol === 'openai' && typeof toolChoice === 'object' ? { type: 'function', function: { name: 'Lookup' } } : toolChoice;
        expect(body['tool_choice']).toEqual(expected);
        if (protocol === 'anthropic' && toolChoice === 'auto') expect(body['thinking']).toMatchObject({ type: 'adaptive' });
      }
    }
  });

  it('omits Anthropic tool_choice without tools even when auto is explicitly requested', async () => {
    const request = await captureRejectedFetch(() => new AnthropicChatProvider({ model: 'fixture-model', apiKey: 'YOUR_API_KEY', baseUrl: 'https://example.test/v1' })
      .generate('', [], PROBE_HISTORY, { toolChoice: 'auto', thinking: { effort: 'high' } }));
    const body = await request.json() as Record<string, unknown>;
    expect(body).not.toHaveProperty('tools');
    expect(body).not.toHaveProperty('tool_choice');
    expect(body['thinking']).toMatchObject({ type: 'adaptive' });
  });

  it('keeps explicit auto beside budget thinking on the Anthropic wire', async () => {
    const request = await captureRejectedFetch(() => new AnthropicChatProvider({ model: 'fixture-model', apiKey: 'YOUR_API_KEY', baseUrl: 'https://example.test/v1', adaptiveThinking: false })
      .generate('', [{ name: 'Lookup', description: 'Look up', parameters: {} }], PROBE_HISTORY, { toolChoice: 'auto', thinking: { effort: 'high' } }));
    const body = await request.json() as Record<string, unknown>;
    expect(body['tool_choice']).toEqual({ type: 'auto' });
    expect(body['thinking']).toEqual({ type: 'enabled', budget_tokens: 32000 });
  });
});

describe('native web tool provider schemas', () => {
  it.each(['anthropic', 'openai', 'openai_responses'] as const)('serializes an object-root schema with all donor fields through %s', async (protocol) => {
    const tools = [
      { name: 'WebSearch', description: 'Search fixture', parameters: nativeSearchParameters() },
      { name: 'FetchURL', description: 'Fetch fixture', parameters: nativeFetchParameters() },
    ];
    const request = await captureRejectedFetch(async () => {
      const options = { model: 'fixture-model', apiKey: 'fixture-key', baseUrl: 'https://example.test/v1' };
      const provider = protocol === 'anthropic' ? new AnthropicChatProvider(options)
        : protocol === 'openai' ? new OpenAILegacyChatProvider(options) : new OpenAIResponsesChatProvider(options);
      return provider.generate('', tools, []);
    });
    const body = await request.json() as { tools: { input_schema?: Record<string, unknown>; parameters?: Record<string, unknown>; function?: { parameters: Record<string, unknown> } }[] };
    expect(body.tools).toHaveLength(2);
    for (const [index, tool] of body.tools.entries()) {
      const parameters = tool.input_schema ?? tool.function?.parameters ?? tool.parameters;
      expect(parameters).toStrictEqual(tools[index]!.parameters);
      expect(parameters).toMatchObject({ type: 'object', additionalProperties: false });
      for (const key of ['anyOf', 'oneOf', 'allOf']) expect(parameters).not.toHaveProperty(key);
      expect(parameters?.['properties']).toHaveProperty('action');
      expect(parameters?.['properties']).toHaveProperty('job_id');
      expect(parameters?.['properties']).toHaveProperty('execution');
    }
  });
});

const registry = new ProtocolAdapterRegistry();

describe('supportedProtocols (probe 4)', () => {
  it('is derived from the registered bases and contains neither kimi nor vertexai', () => {
    const protocols = registry.supportedProtocols();
    expect(protocols).toHaveLength(4);
    expect([...protocols].toSorted()).toEqual(
      ['anthropic', 'google-genai', 'openai', 'openai_responses'].toSorted(),
    );
    expect(protocols).not.toContain('kimi');
    expect(protocols).not.toContain('vertexai');
  });
});

describe('apiKey env suppression (probe 1)', () => {
  it('does not pick up OPENAI_API_KEY when composing kimi without any key', async () => {
    const provider = registry.createChatProvider({
      protocol: 'openai',
      providerType: 'kimi',
      modelName: 'kimi-k2',
    });
    await expect(provider.generate('sys', [], [])).rejects.toThrow(/apiKey is required/);

    process.env['OPENAI_API_KEY'] = 'sk-openai-must-not-leak';
    const withStrayEnv = registry.createChatProvider({
      protocol: 'openai',
      providerType: 'kimi',
      modelName: 'kimi-k2',
    });
    await expect(withStrayEnv.generate('sys', [], [])).rejects.toThrow(/apiKey is required/);
  });

  it('uses the KIMI_API_KEY env fallback when composing kimi', async () => {
    process.env['KIMI_API_KEY'] = 'sk-kimi-from-env';
    process.env['OPENAI_API_KEY'] = 'sk-openai-must-not-win';
    const provider = registry.createChatProvider({
      protocol: 'openai',
      providerType: 'kimi',
      modelName: 'kimi-k2',
      baseUrl: 'https://example.test/v1',
    });
    const request = await captureRejectedFetch(() => provider.generate('sys', [], PROBE_HISTORY));
    expect(request.headers.get('authorization')).toBe('Bearer sk-kimi-from-env');
  });

  it('keeps the base env fallback for plain openai (no endpoint declared)', async () => {
    const noKey = registry.createChatProvider({ protocol: 'openai', modelName: 'gpt-4o' });
    await expect(noKey.generate('sys', [], [])).rejects.toThrow(/apiKey is required/);

    process.env['OPENAI_API_KEY'] = 'sk-openai-env';
    const withKey = registry.createChatProvider({
      protocol: 'openai',
      modelName: 'gpt-4o',
      baseUrl: 'http://127.0.0.1:9/v1',
    });
    await expect(withKey.generate('sys', [], [])).rejects.toThrow(APIConnectionError);
  });

  it('prefers an explicit config apiKey over the env chain', async () => {
    process.env['KIMI_API_KEY'] = 'sk-kimi-from-env';
    const provider = registry.createChatProvider({
      protocol: 'openai',
      providerType: 'kimi',
      modelName: 'kimi-k2',
      apiKey: 'sk-explicit-config',
      baseUrl: 'https://example.test/v1',
    });
    const request = await captureRejectedFetch(() => provider.generate('sys', [], PROBE_HISTORY));
    expect(request.headers.get('authorization')).toBe('Bearer sk-explicit-config');
  });
});

describe('config defaultHeaders win (probe 2)', () => {
  it('merges trait headers under config headers via the trailing synthetic trait', async () => {
    const provider = registry.createChatProvider({
      protocol: 'openai',
      providerType: 'header-vendor',
      modelName: 'm',
      apiKey: 'sk-header-test',
      baseUrl: 'https://example.test/v1',
      defaultHeaders: { 'x-shared': 'config', 'x-config-only': 'config' },
    });
    const request = await captureRejectedFetch(() => provider.generate('sys', [], PROBE_HISTORY));
    expect(request.headers.get('x-shared')).toBe('config');
    expect(request.headers.get('x-trait-only')).toBe('trait');
    expect(request.headers.get('x-config-only')).toBe('config');
  });

  it('passes trait headers through when no config headers are set', async () => {
    const provider = registry.createChatProvider({
      protocol: 'openai',
      providerType: 'header-vendor',
      modelName: 'm',
      apiKey: 'sk-header-test',
      baseUrl: 'https://example.test/v1',
    });
    const request = await captureRejectedFetch(() => provider.generate('sys', [], PROBE_HISTORY));
    expect(request.headers.get('x-shared')).toBe('trait');
    expect(request.headers.get('x-trait-only')).toBe('trait');
    expect(request.headers.get('x-config-only')).toBeNull();
  });
});

describe('per-request header attribution', () => {
  it('strips reserved config/auth values and merges runtime headers last', () => {
    const auth = mergeProviderRequestAuth(
      {
        apiKey: 'request-token',
        headers: {
          'X-Kiki-Agent-Id': 'spoofed-agent',
          'x-auth-only': 'auth',
          'X-Shared': 'auth',
        },
      },
      {
        'x-kiki-session-id': 'session-1',
        'x-kiki-agent-id': 'agent-1',
        'x-shared': 'runtime',
      },
    );
    const headers = mergeRequestHeaders(
      {
        'X-Kiki-Subagent': 'spoofed-role',
        'x-default-only': 'default',
      },
      undefined,
      auth?.headers,
    );

    expect(auth?.apiKey).toBe('request-token');
    expect(headers).toEqual({
      'x-default-only': 'default',
      'x-auth-only': 'auth',
      'x-kiki-session-id': 'session-1',
      'x-kiki-agent-id': 'agent-1',
      'x-shared': 'runtime',
    });
  });

  it('forwards merged headers through the OpenAI per-request auth path', async () => {
    let capturedAuth: GenerateOptions['auth'];
    const provider = new OpenAILegacyChatProvider({
      model: 'gpt-4.1',
      stream: false,
      clientFactory: (auth) => {
        capturedAuth = auth;
        return {
          chat: {
            completions: {
              create: () => ({
                withResponse: () =>
                  Promise.resolve({
                    data: chatCompletionResponse(),
                    response: { headers: new Headers() },
                  }),
              }),
            },
          },
        } as never;
      },
    });

    await drain(
      await provider.generate('', [], [], {
        auth: {
          headers: {
            'X-Kiki-Agent-Id': 'spoofed-agent',
            'x-auth-only': 'auth',
          },
        },
        headers: {
          'x-kiki-session-id': 'session-1',
          'x-kiki-agent-id': 'agent-1',
        },
      }),
    );

    expect(capturedAuth?.headers).toEqual({
      'x-auth-only': 'auth',
      'x-kiki-session-id': 'session-1',
      'x-kiki-agent-id': 'agent-1',
    });
  });
});

describe('request identity final fetch projection', () => {
  const kimiWireFixture = JSON.parse(readFileSync(new URL('./fixtures/kimi-agent-session-wire.json', import.meta.url), 'utf8')) as
    Record<'anthropic' | 'openai_responses', Record<string, unknown>>;

  it('preserves the legacy raw-session cache input on OpenAI Chat wire', async () => {
    const provider = new OpenAILegacyChatProvider({
      model: 'gpt-4o',
      apiKey: 'sk-probe',
      baseUrl: 'https://api.example.test/v1',
    });
    const body = await captureOpenAIBody(provider, { cacheKey: 'raw-session-example' });
    expect(body['prompt_cache_key']).toBe('raw-session-example');
  });

  it.each([
    ['openai_responses clientFactory', () => new OpenAIResponsesChatProvider({
      model: 'gpt-5',
      clientFactory: () => ({ responses: { create: vi.fn() } }) as never,
    })],
    ['openai clientFactory', () => new OpenAILegacyChatProvider({
      model: 'gpt-4o',
      clientFactory: () => ({ chat: { completions: { create: vi.fn() } } }) as never,
    })],
    ['openai httpClient', () => new OpenAILegacyChatProvider({
      model: 'gpt-4o',
      apiKey: 'sk-probe',
      baseUrl: 'https://api.example.test/v1',
      httpClient: {},
    })],
  ] as const)('fails closed when %s bypasses final User-Agent suppression', async (_label, factory) => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('unexpected network call');
    }));
    try {
      const failure = await factory().generate('', [], PROBE_HISTORY, {
        requestIdentity: { suppressUserAgent: true },
      }).catch((error: unknown) => error);
      expect(failure).toMatchObject({ code: 'request_identity.unsupported' });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('captures the Codex turn-state response header for the current logical turn', async () => {
    const provider = new OpenAIResponsesChatProvider({ model: 'gpt-5', apiKey: 'sk-probe' });
    const client = sdkClient(provider) as { responses: { create: unknown } };
    client.responses.create = vi.fn().mockImplementation(() => {
      const promise = Promise.resolve(responsesEventStream()) as Promise<unknown> & {
        withResponse: () => Promise<{ data: unknown; response: Response }>;
      };
      promise.withResponse = async () => ({
        data: responsesEventStream(),
        response: new Response(null, { headers: { 'x-codex-turn-state': 'sticky-state' } }),
      });
      return promise;
    });
    let state: string | null = null;
    await drain(await provider.generate('', [], PROBE_HISTORY, {
      requestIdentity: {
        onResponseHeaders: (headers) => {
          state = headers.get('x-codex-turn-state');
        },
      },
    }));
    expect(state).toBe('sticky-state');
  });

  it('replays the header-captured Codex turn state within the turn and drops it on the next turn', async () => {
    const seen: (string | undefined)[] = [];
    const server = createServer((request, response) => {
      seen.push(request.headers['x-codex-turn-state'] as string | undefined);
      response.writeHead(200, {
        'content-type': 'text/event-stream',
        'x-codex-turn-state': 'sticky-state',
      });
      response.end(CODEX_SSE_RESPONSE);
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('server has no address');

    try {
      const provider = new OpenAIResponsesChatProvider({
        model: 'gpt-5',
        apiKey: 'sk-probe',
        baseUrl: `http://127.0.0.1:${String(address.port)}/v1`,
      });
      const turn: { turnState?: string } = {};
      const send = async (): Promise<void> => {
        const projection = projectRequestIdentity({
          policy: resolveAuthoredRequestIdentity({ preset: 'codex_compatible' }),
          protocol: 'openai_responses',
          model: 'gpt-5',
          rawSessionId: 'session-example',
          rawAgentId: 'main',
          isKimiProvider: false,
          snapshot: codexTurnSnapshot(turn),
          runtimeVersion: '1.0.0',
          platform: 'linux',
          arch: 'x64',
        });
        await drain(await provider.generate('sys', [], PROBE_HISTORY, {
          headers: projection.headers,
          requestIdentity: projection.wire,
        }));
      };

      await send();
      await send();
      turn.turnState = undefined;
      await send();

      expect(seen).toEqual([undefined, 'sticky-state', undefined]);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });

  it.each([
    ['Windows', 'win32'],
    ['Mac OS', 'darwin'],
    ['Linux', 'linux'],
  ] as const)('sends a donor-shaped Codex User-Agent for %s', (osType, platform) => {
    const projection = projectRequestIdentity({
      policy: resolveAuthoredRequestIdentity({ preset: 'codex_compatible' }),
      protocol: 'openai_responses',
      model: 'gpt-5',
      rawSessionId: 'session-example',
      rawAgentId: 'main',
      isKimiProvider: false,
      snapshot: codexTurnSnapshot({}),
      runtimeVersion: '1.0.0',
      platform,
      arch: 'x64',
    });
    expect(projection.headers?.['User-Agent']).toBe(
      `codex_cli_rs/1.0.0 (${osType} ${osRelease()}; x86_64) ${codexTerminalToken()}`,
    );
  });

  it('sends Codex canonical metadata and donor-shaped headers on Responses', async () => {
    const provider = new OpenAIResponsesChatProvider({
      model: 'gpt-5',
      apiKey: 'sk-probe',
      baseUrl: 'https://api.example.test/v1',
      defaultHeaders: { 'User-Agent': 'host/1.0' },
    });
    const metadata = {
      'x-codex-installation-id': '00000000-0000-4000-8000-000000000001',
      session_id: '00000000-0000-4000-8000-000000000002',
      thread_id: '00000000-0000-4000-8000-000000000002',
      turn_id: '00000000-0000-7000-8000-000000000004',
      'x-codex-window-id': '00000000-0000-4000-8000-000000000002:1',
    };
    const request = await captureRejectedFetch(() =>
      provider.generate('sys', [], PROBE_HISTORY, {
        cacheKey: metadata.session_id,
        headers: {
          'session-id': metadata.session_id,
          'thread-id': metadata.thread_id,
          'x-client-request-id': metadata.thread_id,
          originator: 'codex_cli_rs',
          'User-Agent': 'codex_cli_rs/1.0.0 (Linux 6.8.0; x86_64)',
        },
        requestIdentity: { responsesClientMetadata: metadata },
      }),
    );
    const body = await request.clone().json() as Record<string, unknown>;
    expect(request.headers.get('session-id')).toBe(metadata.session_id);
    expect(request.headers.get('x-client-request-id')).toBe(metadata.thread_id);
    expect(request.headers.get('user-agent')).toBe('codex_cli_rs/1.0.0 (Linux 6.8.0; x86_64)');
    expect(body['prompt_cache_key']).toBe(metadata.session_id);
    expect(body['client_metadata']).toEqual(metadata);
  });

  it.each([
    ['Kimi-family', true],
    ['third-party', false],
  ] as const)('sends Kimi Code donor identity on %s Responses', async (_kind, isKimiProvider) => {
    const projection = projectRequestIdentity({
      policy: resolveAuthoredRequestIdentity({ preset: 'kimi_code' }),
      protocol: 'openai_responses',
      model: 'example-model',
      rawSessionId: 'session-example',
      rawAgentId: 'agent-example',
      isKimiProvider,
      snapshot: {
        installationId: '00000000-0000-4000-8000-000000000001',
        sharedSessionId: '00000000-0000-4000-8000-000000000002',
        threadId: '00000000-0000-4000-8000-000000000003',
        agentSessionId: '11111111-1111-4111-8111-111111111111',
        logicalId: '00000000-0000-4000-8000-000000000005',
        turnIndex: 1,
        windowId: '00000000-0000-4000-8000-000000000003:1',
        setTurnState: () => undefined,
      },
      runtimeVersion: '1.2.3',
      platform: 'linux',
      arch: 'x64',
      hostRequestHeaders: {
        'X-Msh-Device-Name': 'example-host',
        'X-Msh-Device-Model': 'Example Model',
        'X-Msh-Os-Version': 'Example OS 1',
        'X-Msh-Device-Id': '00000000-0000-4000-8000-000000000009',
      },
    });
    const provider = new OpenAIResponsesChatProvider({
      model: 'example-model',
      apiKey: 'sk-probe',
      baseUrl: 'https://api.example.test/v1',
      defaultHeaders: { 'User-Agent': 'host/1.0' },
    });
    const request = await captureRejectedFetch(() =>
      provider.generate('sys', [], PROBE_HISTORY, {
        cacheKey: projection.cacheKey,
        headers: projection.headers,
        requestIdentity: projection.wire,
        maxCompletionTokens: 64,
      }),
    );
    const body = await request.clone().json() as Record<string, unknown>;
    expect(request.headers.get('user-agent')).toBe('kiki-cli/1.2.3');
    expect(body['prompt_cache_key']).toBe('session_11111111-1111-4111-8111-111111111111');
    expect(body).toEqual(kimiWireFixture.openai_responses);
    if (isKimiProvider) {
      expect(request.headers.get('x-msh-platform')).toBe('kimi_code_cli');
      expect(request.headers.get('x-msh-device-name')).toBe('example-host');
      expect(request.headers.get('x-msh-device-id')).toBe(
        '00000000-0000-4000-8000-000000000009',
      );
    } else {
      expect(request.headers.has('x-msh-platform')).toBe(false);
      expect(request.headers.has('x-msh-device-id')).toBe(false);
    }
    expect(request.headers.has('x-kiki-session-id')).toBe(false);
  });

  it('sends Kimi Code session affinity as Messages metadata and keeps cache_control', async () => {
    const projection = projectRequestIdentity({
      policy: resolveAuthoredRequestIdentity({ preset: 'kimi_code' }),
      protocol: 'anthropic',
      model: 'example-model',
      rawSessionId: 'session-example',
      rawAgentId: 'agent-example',
      isKimiProvider: true,
      snapshot: {
        installationId: '00000000-0000-4000-8000-000000000001',
        sharedSessionId: '00000000-0000-4000-8000-000000000002',
        threadId: '00000000-0000-4000-8000-000000000003',
        agentSessionId: '11111111-1111-4111-8111-111111111111',
        logicalId: '00000000-0000-4000-8000-000000000005',
        turnIndex: 1,
        windowId: '00000000-0000-4000-8000-000000000003:1',
        setTurnState: () => undefined,
      },
      runtimeVersion: '1.2.3',
      platform: 'linux',
      arch: 'x64',
    });
    const provider = new AnthropicChatProvider({
      model: 'example-model',
      apiKey: 'sk-probe',
      baseUrl: 'https://api.example.test',
    });
    const request = await captureRejectedFetch(() =>
      provider.generate('sys', [], PROBE_HISTORY, {
        cacheKey: projection.cacheKey,
        headers: projection.headers,
        requestIdentity: projection.wire,
        maxCompletionTokens: 64,
      }),
    );
    const body = await request.clone().json() as Record<string, unknown>;
    expect(request.headers.get('user-agent')).toBe('kiki-cli/1.2.3');
    expect(body['metadata']).toEqual({ user_id: 'session_11111111-1111-4111-8111-111111111111' });
    expect(body).toEqual(kimiWireFixture.anthropic);
    expect(body['system']).toEqual([
      expect.objectContaining({ cache_control: { type: 'ephemeral' } }),
    ]);
    expect(request.headers.has('x-kiki-session-id')).toBe(false);
  });

  it('sends Grok headers on Messages without session metadata and keeps cache_control', async () => {
    const provider = new AnthropicChatProvider({
      model: 'claude-sonnet-4-6',
      apiKey: 'sk-probe',
      baseUrl: 'https://api.example.test',
      defaultHeaders: { 'User-Agent': 'host/1.0' },
      metadata: { user_id: 'caller-supplied' },
    });
    const sessionId = '00000000-0000-4000-8000-000000000003';
    const request = await captureRejectedFetch(() =>
      provider.generate('sys', [], PROBE_HISTORY, {
        headers: {
          'x-grok-conv-id': sessionId,
          'x-grok-session-id': sessionId,
          'x-grok-req-id': '00000000-0000-4000-8000-000000000004',
          'x-grok-turn-idx': '1',
          'x-grok-agent-id': '00000000-0000-4000-8000-000000000001',
          'x-grok-client-identifier': 'grok-shell',
          'x-grok-client-version': '1.0.0',
          'x-grok-model-override': 'claude-sonnet-4-6',
          'User-Agent': 'grok-shell/1.0.0 (linux; x64)',
        },
        requestIdentity: { suppressMessagesMetadataUserId: true },
      }),
    );
    const body = await request.clone().json() as Record<string, unknown>;
    expect(request.headers.get('x-grok-conv-id')).toBe(sessionId);
    expect(request.headers.get('x-grok-session-id')).toBe(sessionId);
    expect(request.headers.get('user-agent')).toBe('grok-shell/1.0.0 (linux; x64)');
    expect(body).not.toHaveProperty('metadata');
    expect(body).not.toHaveProperty('prompt_cache_key');
    expect(body['system']).toEqual([
      expect.objectContaining({ cache_control: { type: 'ephemeral' } }),
    ]);
  });

  it('sends Grok session identity as the Responses prompt cache key', async () => {
    const provider = new OpenAIResponsesChatProvider({
      model: 'grok-code-fast-1',
      apiKey: 'sk-probe',
      baseUrl: 'https://api.example.test/v1',
    });
    const sessionId = '00000000-0000-4000-8000-000000000003';
    const request = await captureRejectedFetch(() =>
      provider.generate('sys', [], PROBE_HISTORY, {
        cacheKey: sessionId,
        headers: {
          'x-grok-conv-id': sessionId,
          'x-grok-session-id': sessionId,
          'x-grok-req-id': '00000000-0000-4000-8000-000000000004',
          'x-grok-turn-idx': '1',
          'x-grok-agent-id': '00000000-0000-4000-8000-000000000001',
        },
      }),
    );
    const body = await request.clone().json() as Record<string, unknown>;
    expect(request.headers.get('x-grok-conv-id')).toBe(sessionId);
    expect(body['prompt_cache_key']).toBe(sessionId);
    expect(body).not.toHaveProperty('client_metadata');
  });

  it.each([
    ['openai', () => new OpenAILegacyChatProvider({
      model: 'gpt-4o', apiKey: 'sk-probe', baseUrl: 'https://api.example.test/v1',
      defaultHeaders: { 'User-Agent': 'host/1.0', 'X-Msh-Device-Id': 'device', 'x-kiki-session-id': 'legacy' },
    })],
    ['kimi openai', () => registry.createChatProvider({
      protocol: 'openai', providerType: 'kimi', modelName: 'kimi-k2', apiKey: 'sk-probe',
      baseUrl: 'https://api.example.test/v1',
      defaultHeaders: { 'User-Agent': 'host/1.0', 'X-Msh-Device-Id': 'device', 'x-kiki-session-id': 'legacy' },
    })],
    ['openai_responses', () => new OpenAIResponsesChatProvider({
      model: 'gpt-5', apiKey: 'sk-probe', baseUrl: 'https://api.example.test/v1',
      defaultHeaders: { 'User-Agent': 'host/1.0', 'X-Msh-Device-Id': 'device', 'x-kiki-session-id': 'legacy' },
    })],
    ['anthropic', () => new AnthropicChatProvider({
      model: 'claude-sonnet-4-6', apiKey: 'sk-probe', baseUrl: 'https://api.example.test',
      defaultHeaders: { 'User-Agent': 'host/1.0', 'X-Msh-Device-Id': 'device', 'x-kiki-session-id': 'legacy' },
    })],
  ] as const)('removes all none-owned identity and User-Agent at final fetch for %s', async (_protocol, factory) => {
    const request = await captureRejectedFetch(() =>
      factory().generate('sys', [], PROBE_HISTORY, {
        cacheKey: 'caller-direct-cache-key',
        headers: { 'x-kiki-internal-suppress-request-identity': '1' },
        requestParams: {
          prompt_cache_key: 'caller-cache-key',
          client_metadata: 'caller-metadata',
        },
        requestIdentity: { suppressUserAgent: true, suppressIdentity: true },
      }),
    );
    const body = await request.clone().json() as Record<string, unknown>;
    expect(request.headers.has('user-agent')).toBe(false);
    expect(request.headers.has('x-kiki-internal-suppress-user-agent')).toBe(false);
    expect(request.headers.has('x-kiki-internal-suppress-request-identity')).toBe(false);
    expect(request.headers.has('x-kiki-session-id')).toBe(false);
    expect(request.headers.has('x-msh-device-id')).toBe(false);
    expect(request.headers.has('authorization') || request.headers.has('x-api-key')).toBe(true);
    expect(request.headers.get('content-type')).toContain('application/json');
    expect(body).not.toHaveProperty('prompt_cache_key');
    expect(body).not.toHaveProperty('client_metadata');
    expect(body).not.toHaveProperty('metadata');
    if (Array.isArray(body['system'])) {
      expect(body['system']).toEqual([
        expect.objectContaining({ cache_control: { type: 'ephemeral' } }),
      ]);
    }
  });

  it('suppresses only User-Agent when identity axes remain enabled', async () => {
    const provider = new OpenAIResponsesChatProvider({
      model: 'gpt-5',
      apiKey: 'sk-probe',
      baseUrl: 'https://api.example.test/v1',
      defaultHeaders: { 'User-Agent': 'host/1.0' },
    });
    const request = await captureRejectedFetch(() =>
      provider.generate('sys', [], PROBE_HISTORY, {
        headers: {
          'session-id': 'session-example',
          'thread-id': 'thread-example',
          'x-kiki-internal-suppress-user-agent': '1',
        },
        requestIdentity: { suppressUserAgent: true },
      }),
    );
    expect(request.headers.has('user-agent')).toBe(false);
    expect(request.headers.get('session-id')).toBe('session-example');
    expect(request.headers.get('thread-id')).toBe('thread-example');
  });

  it('applies Codex proxy defaults on non-chatgpt.com Responses endpoints without dropping max_output_tokens or forcing verbosity', async () => {
    const provider = new OpenAIResponsesChatProvider({
      model: 'gpt-5-codex',
      apiKey: 'sk-probe',
      baseUrl: 'https://proxy.example.test/v1',
    });
    const request = await captureRejectedFetch(() =>
      provider.generate('sys', [], PROBE_HISTORY, {
        requestIdentity: { responsesClientMetadata: { turn_id: 'turn-1' } },
        maxCompletionTokens: 512,
      }),
    );
    const body = await request.clone().json() as Record<string, unknown>;
    expect(body['include']).toEqual(['reasoning.encrypted_content']);
    expect(body).not.toHaveProperty('tool_choice');
    expect(body['parallel_tool_calls']).toBe(true);
    expect(body).not.toHaveProperty('tools');
    expect(body['max_output_tokens']).toBe(512);
    expect(body).not.toHaveProperty('text');
    expect(body).not.toHaveProperty('instructions');
    expect((body['input'] as unknown[])[0]).toEqual({
      type: 'message',
      role: 'developer',
      content: [{ type: 'input_text', text: 'sys' }],
    });
  });

  it('keeps the literal chatgpt.com codex endpoint behavior of forcing verbosity and dropping max_output_tokens', async () => {
    const provider = new OpenAIResponsesChatProvider({
      model: 'gpt-5-codex',
      apiKey: 'sk-probe',
      baseUrl: 'https://chatgpt.com/backend-api/codex',
    });
    const request = await captureRejectedFetch(() =>
      provider.generate('sys', [], PROBE_HISTORY, {
        requestIdentity: { responsesClientMetadata: { turn_id: 'turn-1' } },
        maxCompletionTokens: 512,
      }),
    );
    const body = await request.clone().json() as Record<string, unknown>;
    expect(body['text']).toEqual({ verbosity: 'low' });
    expect(body).not.toHaveProperty('max_output_tokens');
    expect(body['include']).toEqual(['reasoning.encrypted_content']);
    expect(body['instructions']).toBe('sys');
    expect((body['input'] as Record<string, unknown>[])[0]?.['role']).toBe('user');
  });

  it.each([
    ['gpt-6.3-astra', 'https://proxy.example.test/v1', true],
    ['openai/gpt-6.3-astra', 'https://proxy.example.test/v1', true],
    ['gpt-5.2-codex', 'https://api.openai.com/v1', true],
    ['o3', 'https://api.openai.com/v1', true],
    ['gpt-4o', 'https://api.openai.com/v1', false],
    ['gpt-6.3-astra', 'https://chatgpt.com/backend-api/codex', false],
    ['gpt-6.3-astra', 'https://chatgpt.com/backend-api/codex/', false],
  ] as const)('places systemPrompt in input[0] developer message instead of top-level instructions when appropriate (%s @ %s)', async (model, baseUrl, inDeveloperInput) => {
    const provider = new OpenAIResponsesChatProvider({ model, apiKey: 'sk-probe', baseUrl });
    const request = await captureRejectedFetch(() => provider.generate('system policy', [], PROBE_HISTORY));
    const body = await request.clone().json() as Record<string, unknown>;
    const input = body['input'] as Record<string, unknown>[];
    if (inDeveloperInput) {
      expect(body).not.toHaveProperty('instructions');
      expect(input[0]).toEqual({
        type: 'message',
        role: 'developer',
        content: [{ type: 'input_text', text: 'system policy' }],
      });
      expect(input[1]?.['role']).toBe('user');
    } else {
      expect(body['instructions']).toBe('system policy');
      expect(input[0]?.['role']).toBe('user');
    }
  });

  it('does not apply Codex proxy defaults without a Codex request identity', async () => {
    const provider = new OpenAIResponsesChatProvider({
      model: 'gpt-5-codex',
      apiKey: 'sk-probe',
      baseUrl: 'https://proxy.example.test/v1',
    });
    const request = await captureRejectedFetch(() =>
      provider.generate('sys', [], PROBE_HISTORY, { maxCompletionTokens: 512 }),
    );
    const body = await request.clone().json() as Record<string, unknown>;
    expect(body).not.toHaveProperty('include');
    expect(body).not.toHaveProperty('parallel_tool_calls');
    expect(body['max_output_tokens']).toBe(512);
  });

  it.each([
    ['gpt-5.2-codex', true],
    ['gpt-6.1-pro', true],
    ['gpt-6-codex', true],
    ['gpt-5-codex', true],
    ['gpt-4.1', true],
    ['o3', true],
    ['gpt-4o', false],
    ['gpt-7-codex', false],
  ] as const)('maps system to developer only for donor-role models: %s', (modelName, developer) => {
    expect(usesOpenAIResponsesDeveloperRole(modelName)).toBe(developer);
  });
});

describe('resolveAdapterIdentity', () => {
  it('resolves the (kimi, openai) pair registration: its traits plus the trailing synthetic trait', () => {
    const identity = registry.resolveAdapterIdentity('openai', 'kimi');
    expect(identity.baseId).toBe('openai');
    expect(identity.traits).toHaveLength(2);
  });

  it('resolves the (kimi, anthropic) pair registration: only its own traits', () => {
    const identity = registry.resolveAdapterIdentity('anthropic', 'kimi');
    expect(identity.baseId).toBe('anthropic');
    expect(identity.traits).toHaveLength(2);
  });

  it('resolves an unregistered (vendor, protocol) pair to no vendor traits', () => {
    const identity = registry.resolveAdapterIdentity('google-genai', 'kimi');
    expect(identity.baseId).toBe('google-genai');
    expect(identity.traits).toHaveLength(1);
  });

  it('resolves the unregistered-vendor branch: protocol itself as base, no vendor traits', () => {
    const identity = registry.resolveAdapterIdentity('openai', 'no-such-vendor');
    expect(identity.baseId).toBe('openai');
    expect(identity.traits).toHaveLength(1);
  });

  it('resolves the no-providerType branch identically', () => {
    const identity = registry.resolveAdapterIdentity('openai');
    expect(identity.baseId).toBe('openai');
    expect(identity.traits).toHaveLength(1);
  });
});

describe('resolveProviderBaseId', () => {
  it('returns the pair registration’s baseProtocol — the protocol itself by construction', () => {
    expect(registry.resolveProviderBaseId('openai', 'kimi')).toBe('openai');
    expect(registry.resolveProviderBaseId('anthropic', 'kimi')).toBe('anthropic');
  });

  it('returns the protocol itself otherwise', () => {
    expect(registry.resolveProviderBaseId('google-genai', 'kimi')).toBe('google-genai');
    expect(registry.resolveProviderBaseId('openai', 'no-such-vendor')).toBe('openai');
    expect(registry.resolveProviderBaseId('openai')).toBe('openai');
  });
});

describe('resolveCapability', () => {
  it('falls back to trait capability hooks before the base catalog', () => {
    const fromTrait = registry.resolveCapability('openai', 'special-model', 'cap-vendor');
    expect(fromTrait.image_in).toBe(true);
    const fromBase = registry.resolveCapability('openai', 'gpt-4o', 'cap-vendor');
    expect(fromBase.image_in).toBe(true);
  });

  it('falls back to the base catalog and then to UNKNOWN', () => {
    expect(registry.resolveCapability('openai', 'gpt-4o').image_in).toBe(true);
    expect(isUnknownCapability(registry.resolveCapability('openai', 'mystery-model'))).toBe(true);
    expect(registry.resolveCapability('anthropic', 'claude-opus-4-1').thinking).toBe(true);
  });

  it('kimi declares no vendor-level capability — the base catalog answers instead', () => {
    expect(isUnknownCapability(registry.resolveCapability('openai', 'kimi-for-coding', 'kimi'))).toBe(
      true,
    );
    expect(registry.resolveCapability('openai', 'gpt-4o', 'kimi').image_in).toBe(true);
  });
});

describe('explainCapability', () => {
  it('reports the trait level when a trait hook answers', () => {
    const { capability, source } = registry.explainCapability('openai', 'special-model', 'cap-vendor');
    expect(capability.image_in).toBe(true);
    expect(source.kind).toBe('builtin');
    expect(source.detail).toContain('trait');
  });

  it('reports the base catalog level', () => {
    const { capability, source } = registry.explainCapability('openai', 'gpt-4o');
    expect(capability.image_in).toBe(true);
    expect(source.kind).toBe('builtin');
    expect(source.detail).toContain('base');
  });

  it('reports none when nothing knows the model', () => {
    const { capability, source } = registry.explainCapability('openai', 'mystery-model');
    expect(isUnknownCapability(capability)).toBe(true);
    expect(source.kind).toBe('none');
  });
});

describe('createChatProvider', () => {
  it('composes kimi as the openai base with the upload capability bound', () => {
    const provider = registry.createChatProvider({
      protocol: 'openai',
      providerType: 'kimi',
      modelName: 'kimi-k2',
    });
    expect(provider.name).toBe('openai');
    expect(provider.modelName).toBe('kimi-k2');
    expect(typeof provider.uploadVideo).toBe('function');
  });

  it('composes plain openai without the upload capability', () => {
    const provider = registry.createChatProvider({ protocol: 'openai', modelName: 'gpt-4o' });
    expect(provider.name).toBe('openai');
    expect(provider.uploadVideo).toBeUndefined();
  });
});

describe('SDK-internal retry disabled (engine-owned step retry)', () => {
  it.each([
    { protocol: 'openai', modelName: 'gpt-4o' },
    { protocol: 'openai_responses', modelName: 'gpt-5' },
    { protocol: 'anthropic', modelName: 'claude-opus-4-6' },
  ] as const)('builds the $protocol SDK client with maxRetries 0', ({ protocol, modelName }) => {
    const provider = registry.createChatProvider({ protocol, modelName, apiKey: 'sk-probe' });
    expect((sdkClient(provider) as { maxRetries?: number }).maxRetries).toBe(0);
  });
});

describe('google-genai vertex mode (providerOptions)', () => {
  it('forwards vertexai + project + location from providerOptions to the base', () => {
    const provider = registry.createChatProvider({
      protocol: 'google-genai',
      modelName: 'gemini-2.5-flash',
      providerOptions: { vertexai: true, project: 'my-project', location: 'us-central1' },
    });
    expect(provider.name).toBe('google_genai');
    expect(Reflect.get(provider, '_vertexai')).toBe(true);
    expect(Reflect.get(provider, '_project')).toBe('my-project');
    expect(Reflect.get(provider, '_location')).toBe('us-central1');
  });

  it('stays in plain Gemini mode without the providerOptions flag', () => {
    const provider = registry.createChatProvider({
      protocol: 'google-genai',
      modelName: 'gemini-2.5-flash',
      apiKey: 'sk-probe',
    });
    expect(Reflect.get(provider, '_vertexai')).toBe(false);
    expect(Reflect.get(provider, '_project')).toBeUndefined();
    expect(Reflect.get(provider, '_location')).toBeUndefined();
  });

  it('allows a normal Google API key to reach the configured client seam', async () => {
    const factory = vi.fn(() => { throw new Error('google-client-seam'); });
    const provider = new GoogleGenAIChatProvider({ model: 'gemini-2.5-flash', clientFactory: factory });
    await expect(provider.generate('', [], PROBE_HISTORY, { auth: { apiKey: 'sk-google' } }))
      .rejects.toThrow('google-client-seam');
    expect(factory).toHaveBeenCalledOnce();
  });

  it('prefers VERTEXAI_API_KEY over GOOGLE_API_KEY through the definition endpoint chain', () => {
    process.env['VERTEXAI_API_KEY'] = 'vertex-env-key';
    process.env['GOOGLE_API_KEY'] = 'google-env-key';
    const provider = registry.createChatProvider({
      protocol: 'google-genai',
      providerType: 'google-genai',
      modelName: 'gemini-2.5-flash',
    });
    expect(Reflect.get(provider, '_apiKey')).toBe('vertex-env-key');
  });

  it('falls back to GOOGLE_API_KEY when no vertex key is set', () => {
    process.env['GOOGLE_API_KEY'] = 'google-env-key';
    const provider = registry.createChatProvider({
      protocol: 'google-genai',
      providerType: 'google-genai',
      modelName: 'gemini-2.5-flash',
    });
    expect(Reflect.get(provider, '_apiKey')).toBe('google-env-key');
  });

  it('reads VERTEXAI_API_KEY for the vertexai provider and ignores GOOGLE_API_KEY', () => {
    expect(getProviderDefinition('vertexai')?.baseProtocol).toBe('google-genai');
    expect(
      resolveProviderEndpoint('vertexai', {
        VERTEXAI_API_KEY: 'vertex-env-key',
        GOOGLE_API_KEY: 'google-env-key',
      }),
    ).toEqual({ apiKey: 'vertex-env-key' });
    expect(resolveProviderEndpoint('vertexai', { GOOGLE_API_KEY: 'google-env-key' })).toEqual({});
    expect(
      resolveProviderEndpoint('vertexai', {
        GOOGLE_VERTEX_BASE_URL: 'https://vertex.example.test',
      }),
    ).toEqual({ baseUrl: 'https://vertex.example.test' });
  });
});

describe('resolveProviderEndpoint', () => {
  it('resolves the kimi endpoint chain from process.env', () => {
    process.env['KIMI_API_KEY'] = 'sk-kimi-env';
    expect(resolveProviderEndpoint('kimi')).toEqual({
      apiKey: 'sk-kimi-env',
      baseUrl: 'https://api.moonshot.ai/v1',
    });
  });

  it('reads a caller-supplied env bag instead of process.env', () => {
    process.env['KIMI_API_KEY'] = 'sk-kimi-env';
    expect(resolveProviderEndpoint('kimi', { KIMI_BASE_URL: 'https://example.com/v1' })).toEqual({
      baseUrl: 'https://example.com/v1',
    });
  });

  it('aggregates the google-genai chain with the legacy vertex precedence', () => {
    expect(
      resolveProviderEndpoint('google-genai', {
        VERTEXAI_API_KEY: 'vertex-env-key',
        GOOGLE_API_KEY: 'google-env-key',
      }),
    ).toEqual({ apiKey: 'vertex-env-key' });
    expect(resolveProviderEndpoint('google-genai', { GOOGLE_API_KEY: 'google-env-key' })).toEqual({
      apiKey: 'google-env-key',
    });
    expect(
      resolveProviderEndpoint('google-genai', {
        GOOGLE_VERTEX_BASE_URL: 'https://vertex.example.test',
        GOOGLE_GEMINI_BASE_URL: 'https://gemini.example.test',
      }),
    ).toEqual({ baseUrl: 'https://vertex.example.test' });
    expect(
      resolveProviderEndpoint('google-genai', {
        GOOGLE_GEMINI_BASE_URL: 'https://gemini.example.test',
      }),
    ).toEqual({ baseUrl: 'https://gemini.example.test' });
  });

  it('returns {} for unregistered vendors', () => {
    expect(resolveProviderEndpoint('no-such-vendor')).toEqual({});
  });
});

describe('kimi provider definitions', () => {
  it('registers one definition per transport, with shared vendor-level facts', () => {
    const native = getProviderDefinition('kimi', 'openai');
    const anthropic = getProviderDefinition('kimi', 'anthropic');
    const responses = getProviderDefinition('kimi', 'openai_responses');
    expect(native?.baseProtocol).toBe('openai');
    expect(native?.traits).toHaveLength(1);
    expect(anthropic?.baseProtocol).toBe('anthropic');
    expect(anthropic?.traits).toHaveLength(1);
    expect(responses?.baseProtocol).toBe('openai_responses');
    expect(responses?.traits).toHaveLength(1);
    for (const definition of [native, anthropic, responses]) {
      expect(definition?.endpoint).toEqual({
        apiKeyEnv: 'KIMI_API_KEY',
        baseUrlEnv: 'KIMI_BASE_URL',
        defaultBaseUrl: 'https://api.moonshot.ai/v1',
      });
      expect(definition?.hostHeaders).toBe('full');
      expect(definition?.modelSource).toBe('oauth-catalog');
    }
  });

  it('answers id-level queries and reports unregistered pairs', () => {
    expect(getProviderDefinition('kimi')?.baseProtocol).toBe('openai');
    expect(getProviderDefinitions('kimi')).toHaveLength(3);
    expect(hasProviderDefinition('kimi')).toBe(true);
    expect(hasProviderDefinition('no-such-vendor')).toBe(false);
    expect(getProviderDefinition('kimi', 'google-genai')).toBeUndefined();
  });

  it('allows the same id on several protocols but rejects a duplicate (id, baseProtocol) pair', () => {
    registerProviderDefinition({ id: 'pair-vendor', baseProtocol: 'openai', traits: [] });
    registerProviderDefinition({ id: 'pair-vendor', baseProtocol: 'anthropic', traits: [] });
    expect(getProviderDefinition('pair-vendor', 'openai')).toBeDefined();
    expect(getProviderDefinition('pair-vendor', 'anthropic')).toBeDefined();
    expect(() =>
      registerProviderDefinition({ id: 'pair-vendor', baseProtocol: 'openai', traits: [] }),
    ).toThrow(/already registered/);
    expect(() =>
      registerProviderDefinition({ id: 'kimi', baseProtocol: 'openai', traits: [] }),
    ).toThrow(/already registered/);
  });
});

const PROBE_HISTORY: Message[] = [
  { role: 'user', content: [{ type: 'text', text: 'Hi' }], toolCalls: [] },
];

const THINK_HISTORY: Message[] = [
  {
    role: 'assistant',
    content: [{ type: 'think', think: 'earlier reasoning' }],
    toolCalls: [],
  },
  { role: 'user', content: [{ type: 'text', text: 'Hi' }], toolCalls: [] },
];

async function drain(stream: StreamedMessage): Promise<void> {
  for await (const part of stream) void part;
}

const VERTEX_KEY = 'vk-local-fixture';
const GEMINI_KEY = 'gk-local-fixture';
const ARGON_MODEL = 'gemini-4-argon';

type GoogleAuthCtor = {
  prototype: { getRequestHeaders: (url?: string | URL) => Promise<Headers> };
};

async function loadGoogleAuth(): Promise<GoogleAuthCtor> {
  const requireFromGenai = createRequire(import.meta.resolve('@google/genai'));
  const authModule = await import(pathToFileURL(requireFromGenai.resolve('google-auth-library')).href) as {
    GoogleAuth: GoogleAuthCtor;
  };
  return authModule.GoogleAuth;
}

function vertexSse(): Response {
  const body =
    'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n\n';
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function fetchBodyText(
  input: Parameters<typeof globalThis.fetch>[0],
  init: Parameters<typeof globalThis.fetch>[1],
): Promise<string | undefined> {
  if (input instanceof Request) return input.clone().text();
  const body = init?.body;
  if (typeof body === 'string') return Promise.resolve(body);
  if (body instanceof Uint8Array) return Promise.resolve(new TextDecoder().decode(body));
  return Promise.resolve(undefined);
}

function capturedFetch(
  onRequest: (url: URL, headers: Headers) => void,
): (
  input: Parameters<typeof globalThis.fetch>[0],
  init?: Parameters<typeof globalThis.fetch>[1],
) => Promise<Response> {
  return (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
    onRequest(url, headers);
    return Promise.resolve(vertexSse());
  };
}

function findThinkingConfig(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = findThinkingConfig(entry);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const direct = record['thinkingConfig'];
  if (typeof direct === 'object' && direct !== null && !Array.isArray(direct)) {
    return direct as Record<string, unknown>;
  }
  for (const entry of Object.values(record)) {
    const found = findThinkingConfig(entry);
    if (found !== undefined) return found;
  }
  return undefined;
}

describe('google-genai SDK route (intercepted fetch)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function interceptSdk(adcAuthorization?: string) {
    const seen: Array<{ url: URL; keyHeader: string | null; authorization: string | null }> = [];
    const authHeaders = vi.spyOn((await loadGoogleAuth()).prototype, 'getRequestHeaders');
    if (adcAuthorization === undefined) authHeaders.mockRejectedValue(new Error('adc-called'));
    else authHeaders.mockResolvedValue(new Headers({ authorization: adcAuthorization }));
    vi.stubGlobal(
      'fetch',
      capturedFetch((url, headers) => {
        seen.push({
          url,
          keyHeader: headers.get('x-goog-api-key'),
          authorization: headers.get('authorization'),
        });
      }),
    );
    return { seen, authHeaders };
  }

  function expectVertexKey(
    request: { url: URL; keyHeader: string | null; authorization: string | null },
    hostname: string,
    pathname: string,
  ) {
    expect(request.url.hostname).toBe(hostname);
    expect(request.url.pathname).toBe(pathname);
    expect(request.url.searchParams.get('alt')).toBe('sse');
    expect(request.url.hostname.includes('generativelanguage')).toBe(false);
    expect(request.url.href.includes(VERTEX_KEY)).toBe(false);
    expect(request.keyHeader).toBe(VERTEX_KEY);
    expect(request.authorization).toBeNull();
  }

  it('sends a Vertex API key on the v1 publisher path', async () => {
    const { seen, authHeaders } = await interceptSdk();
    const provider = new GoogleGenAIChatProvider({ model: ARGON_MODEL, vertexai: true });
    const stream = await provider.generate('', [], PROBE_HISTORY, { auth: { apiKey: VERTEX_KEY } });
    const parts = [];
    for await (const part of stream) parts.push(part);
    expect(parts).toContainEqual({ type: 'text', text: 'ok' });
    expect(seen).toHaveLength(1);
    expectVertexKey(
      seen[0]!,
      'aiplatform.googleapis.com',
      `/v1/publishers/google/models/${ARGON_MODEL}:streamGenerateContent`,
    );
    expect(seen[0]!.url.pathname.includes('/projects/')).toBe(false);
    expect(authHeaders).not.toHaveBeenCalled();
  });

  it('keeps a Gemini API key on generativelanguage v1beta', async () => {
    const seen: Array<{ url: URL; keyHeader: string | null }> = [];
    vi.stubGlobal(
      'fetch',
      capturedFetch((url, headers) => {
        seen.push({ url, keyHeader: headers.get('x-goog-api-key') });
      }),
    );
    const provider = new GoogleGenAIChatProvider({ model: 'gemini-2.5-flash' });
    const stream = await provider.generate('', [], PROBE_HISTORY, { auth: { apiKey: GEMINI_KEY } });
    for await (const part of stream) void part;
    expect(seen).toHaveLength(1);
    const request = seen[0]!;
    expect(request.url.hostname).toBe('generativelanguage.googleapis.com');
    expect(request.url.pathname).toBe('/v1beta/models/gemini-2.5-flash:streamGenerateContent');
    expect(request.url.pathname.includes('publishers/google')).toBe(false);
    expect(request.url.href.includes(GEMINI_KEY)).toBe(false);
    expect(request.keyHeader).toBe(GEMINI_KEY);
  });

  it('keeps Gemini on generativelanguage when GOOGLE_GENAI_USE_VERTEXAI is set', async () => {
    process.env['GOOGLE_GENAI_USE_VERTEXAI'] = 'true';
    const seen: Array<{ url: URL; keyHeader: string | null }> = [];
    vi.stubGlobal(
      'fetch',
      capturedFetch((url, headers) => {
        seen.push({ url, keyHeader: headers.get('x-goog-api-key') });
      }),
    );
    const provider = new GoogleGenAIChatProvider({ model: 'gemini-2.5-flash' });
    const stream = await provider.generate('', [], PROBE_HISTORY, { auth: { apiKey: GEMINI_KEY } });
    for await (const part of stream) void part;
    expect(seen[0]!.url.hostname).toBe('generativelanguage.googleapis.com');
    expect(seen[0]!.url.pathname).toBe('/v1beta/models/gemini-2.5-flash:streamGenerateContent');
    expect(seen[0]!.keyHeader).toBe(GEMINI_KEY);
  });

  it('sends a Vertex API key on the regional project resource', async () => {
    const { seen, authHeaders } = await interceptSdk();
    const provider = new GoogleGenAIChatProvider({
      model: ARGON_MODEL,
      apiKey: VERTEX_KEY,
      vertexai: true,
      project: 'example-project',
      location: 'us-central1',
    });
    const stream = await provider.generate('', [], PROBE_HISTORY, { auth: { apiKey: VERTEX_KEY } });
    for await (const part of stream) void part;
    expect(seen).toHaveLength(1);
    expectVertexKey(
      seen[0]!,
      'us-central1-aiplatform.googleapis.com',
      `/v1/projects/example-project/locations/us-central1/publishers/google/models/${ARGON_MODEL}:streamGenerateContent`,
    );
    expect(authHeaders).not.toHaveBeenCalled();
  });

  it('sends a Vertex API key on the global project resource', async () => {
    const { seen, authHeaders } = await interceptSdk();
    const provider = new GoogleGenAIChatProvider({
      model: ARGON_MODEL,
      vertexai: true,
      project: 'example-project',
      location: 'global',
    });
    const stream = await provider.generate('', [], PROBE_HISTORY, { auth: { apiKey: VERTEX_KEY } });
    for await (const part of stream) void part;
    expect(seen).toHaveLength(1);
    expectVertexKey(
      seen[0]!,
      'aiplatform.googleapis.com',
      `/v1/projects/example-project/locations/global/publishers/google/models/${ARGON_MODEL}:streamGenerateContent`,
    );
    expect(authHeaders).not.toHaveBeenCalled();
  });

  it('uses the multi-region rep host for a Vertex API key in us', async () => {
    const { seen, authHeaders } = await interceptSdk();
    const provider = new GoogleGenAIChatProvider({
      model: ARGON_MODEL,
      vertexai: true,
      project: 'example-project',
      location: 'us',
    });
    const stream = await provider.generate('', [], PROBE_HISTORY, { auth: { apiKey: VERTEX_KEY } });
    for await (const part of stream) void part;
    expectVertexKey(
      seen[0]!,
      'aiplatform.us.rep.googleapis.com',
      `/v1/projects/example-project/locations/us/publishers/google/models/${ARGON_MODEL}:streamGenerateContent`,
    );
    expect(authHeaders).not.toHaveBeenCalled();
  });

  it('uses the multi-region rep host for a Vertex API key in eu', async () => {
    const { seen, authHeaders } = await interceptSdk();
    const provider = new GoogleGenAIChatProvider({
      model: ARGON_MODEL,
      vertexai: true,
      project: 'example-project',
      location: 'eu',
    });
    const stream = await provider.generate('', [], PROBE_HISTORY, { auth: { apiKey: VERTEX_KEY } });
    for await (const part of stream) void part;
    expectVertexKey(
      seen[0]!,
      'aiplatform.eu.rep.googleapis.com',
      `/v1/projects/example-project/locations/eu/publishers/google/models/${ARGON_MODEL}:streamGenerateContent`,
    );
    expect(authHeaders).not.toHaveBeenCalled();
  });

  it('keeps a request API key when the constructor has project coordinates and no key', async () => {
    const { seen, authHeaders } = await interceptSdk();
    const provider = new GoogleGenAIChatProvider({
      model: ARGON_MODEL,
      vertexai: true,
      project: 'example-project',
      location: 'global',
    });
    const stream = await provider.generate('', [], PROBE_HISTORY, { auth: { apiKey: VERTEX_KEY } });
    for await (const part of stream) void part;
    expectVertexKey(
      seen[0]!,
      'aiplatform.googleapis.com',
      `/v1/projects/example-project/locations/global/publishers/google/models/${ARGON_MODEL}:streamGenerateContent`,
    );
    expect(authHeaders).not.toHaveBeenCalled();
  });

  it('sends a fully qualified model resource unchanged with the Vertex API key', async () => {
    const { seen, authHeaders } = await interceptSdk();
    const model = `projects/example-project/locations/global/publishers/google/models/${ARGON_MODEL}`;
    const provider = new GoogleGenAIChatProvider({
      model,
      apiKey: VERTEX_KEY,
      vertexai: true,
      project: 'example-project',
      location: 'global',
    });
    const stream = await provider.generate('', [], PROBE_HISTORY);
    for await (const part of stream) void part;
    expectVertexKey(
      seen[0]!,
      'aiplatform.googleapis.com',
      `/v1/${model}:streamGenerateContent`,
    );
    expect(seen[0]!.url.pathname.includes('/publishers/google/models/projects/')).toBe(false);
    expect(authHeaders).not.toHaveBeenCalled();
  });

  it('honors a caller base URL on the project resource and still sends the key', async () => {
    const { seen, authHeaders } = await interceptSdk();
    const provider = new GoogleGenAIChatProvider({
      model: ARGON_MODEL,
      apiKey: VERTEX_KEY,
      vertexai: true,
      project: 'example-project',
      location: 'us-central1',
      baseUrl: 'https://vertex.example.test',
    });
    const stream = await provider.generate('', [], PROBE_HISTORY);
    for await (const part of stream) void part;
    expectVertexKey(
      seen[0]!,
      'vertex.example.test',
      `/v1/projects/example-project/locations/us-central1/publishers/google/models/${ARGON_MODEL}:streamGenerateContent`,
    );
    expect(authHeaders).not.toHaveBeenCalled();
  });

  it('uses project ADC when project and location are set and no API key is present', async () => {
    const { seen, authHeaders } = await interceptSdk('Bearer local-adc-stub');
    const provider = new GoogleGenAIChatProvider({
      model: 'gemini-2.5-flash',
      vertexai: true,
      project: 'example-project',
      location: 'us-central1',
    });
    const stream = await provider.generate('', [], PROBE_HISTORY);
    for await (const part of stream) void part;
    expect(seen).toHaveLength(1);
    const request = seen[0]!;
    expect(request.url.hostname).toBe('us-central1-aiplatform.googleapis.com');
    expect(request.url.pathname).toBe(
      '/v1beta1/projects/example-project/locations/us-central1/publishers/google/models/gemini-2.5-flash:streamGenerateContent',
    );
    expect(request.url.href.includes(VERTEX_KEY)).toBe(false);
    expect(request.keyHeader).toBeNull();
    expect(request.authorization).toBe('Bearer local-adc-stub');
    expect(authHeaders).toHaveBeenCalled();
  });

  it('uses the SDK global host for project ADC', async () => {
    const { seen } = await interceptSdk('Bearer local-adc-stub');
    const provider = new GoogleGenAIChatProvider({
      model: 'gemini-2.5-flash',
      vertexai: true,
      project: 'example-project',
      location: 'global',
    });
    const stream = await provider.generate('', [], PROBE_HISTORY);
    for await (const part of stream) void part;
    expect(seen[0]!.url.hostname).toBe('aiplatform.googleapis.com');
    expect(seen[0]!.url.pathname).toBe(
      '/v1beta1/projects/example-project/locations/global/publishers/google/models/gemini-2.5-flash:streamGenerateContent',
    );
    expect(seen[0]!.keyHeader).toBeNull();
    expect(seen[0]!.authorization).toBe('Bearer local-adc-stub');
  });

  it('uses the multi-region rep host for project ADC in us', async () => {
    const { seen } = await interceptSdk('Bearer local-adc-stub');
    const provider = new GoogleGenAIChatProvider({
      model: 'gemini-2.5-flash',
      vertexai: true,
      project: 'example-project',
      location: 'us',
    });
    const stream = await provider.generate('', [], PROBE_HISTORY);
    for await (const part of stream) void part;
    expect(seen[0]!.url.hostname).toBe('aiplatform.us.rep.googleapis.com');
    expect(seen[0]!.url.pathname).toBe(
      '/v1beta1/projects/example-project/locations/us/publishers/google/models/gemini-2.5-flash:streamGenerateContent',
    );
    expect(seen[0]!.keyHeader).toBeNull();
    expect(seen[0]!.authorization).toBe('Bearer local-adc-stub');
  });

  it('uses the multi-region rep host for project ADC in eu', async () => {
    const { seen } = await interceptSdk('Bearer local-adc-stub');
    const provider = new GoogleGenAIChatProvider({
      model: 'gemini-2.5-flash',
      vertexai: true,
      project: 'example-project',
      location: 'eu',
    });
    const stream = await provider.generate('', [], PROBE_HISTORY);
    for await (const part of stream) void part;
    expect(seen[0]!.url.hostname).toBe('aiplatform.eu.rep.googleapis.com');
    expect(seen[0]!.url.pathname).toBe(
      '/v1beta1/projects/example-project/locations/eu/publishers/google/models/gemini-2.5-flash:streamGenerateContent',
    );
    expect(seen[0]!.keyHeader).toBeNull();
    expect(seen[0]!.authorization).toBe('Bearer local-adc-stub');
  });

  async function expectVertexRejected(
    options: ConstructorParameters<typeof GoogleGenAIChatProvider>[0],
    pattern: RegExp,
  ) {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const authHeaders = vi
      .spyOn((await loadGoogleAuth()).prototype, 'getRequestHeaders')
      .mockRejectedValue(new Error('adc-called'));
    const provider = new GoogleGenAIChatProvider(options);
    await expect(provider.generate('', [], PROBE_HISTORY, { auth: { apiKey: options.apiKey } })).rejects.toThrow(pattern);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(authHeaders).not.toHaveBeenCalled();
  }

  it('refuses a Vertex key route without calling fetch when no key and no project are set', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const authHeaders = vi
      .spyOn((await loadGoogleAuth()).prototype, 'getRequestHeaders')
      .mockRejectedValue(new Error('adc-called'));
    const provider = new GoogleGenAIChatProvider({ model: 'gemini-2.5-flash', vertexai: true });
    await expect(provider.generate('', [], PROBE_HISTORY)).rejects.toThrow(/apiKey is required for Vertex AI/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(authHeaders).not.toHaveBeenCalled();
  });

  it('rejects a Vertex project without a location', async () => {
    await expectVertexRejected(
      { model: ARGON_MODEL, vertexai: true, apiKey: VERTEX_KEY, project: 'example-project' },
      /project and location must both be set/,
    );
  });

  it('rejects a Vertex location without a project', async () => {
    await expectVertexRejected(
      { model: ARGON_MODEL, vertexai: true, apiKey: VERTEX_KEY, location: 'global' },
      /project and location must both be set/,
    );
  });

  it('rejects one Vertex coordinate when no API key is present', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const authHeaders = vi
      .spyOn((await loadGoogleAuth()).prototype, 'getRequestHeaders')
      .mockRejectedValue(new Error('adc-called'));
    const provider = new GoogleGenAIChatProvider({
      model: ARGON_MODEL,
      vertexai: true,
      project: 'example-project',
    });
    await expect(provider.generate('', [], PROBE_HISTORY)).rejects.toThrow(/project and location must both be set/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(authHeaders).not.toHaveBeenCalled();
  });

  it('sends a thinking level for Gemini 4 and keeps thought text', async () => {
    const bodies: string[] = [];
    vi.stubGlobal(
      'fetch',
      (input: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1]) => {
        return fetchBodyText(input, init).then((body) => {
          bodies.push(body ?? '');
          const payload = {
            candidates: [{
              content: { role: 'model', parts: [{ thought: true, text: 'step' }, { text: 'ok' }] },
              finishReason: 'STOP',
            }],
          };
          return new Response(`data: ${JSON.stringify(payload)}\n\n`, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          });
        });
      },
    );
    const provider = new GoogleGenAIChatProvider({ model: ARGON_MODEL, vertexai: true });
    const stream = await provider.generate('', [], PROBE_HISTORY, {
      auth: { apiKey: VERTEX_KEY },
      thinking: { effort: 'high' },
    });
    const parts = [];
    for await (const part of stream) parts.push(part);
    expect(parts).toContainEqual({ type: 'think', think: 'step' });
    expect(parts).toContainEqual({ type: 'text', text: 'ok' });
    const config = findThinkingConfig(JSON.parse(bodies[0] ?? '{}'));
    expect(config?.['thinkingLevel']).toBe('HIGH');
    expect(config?.['thinkingBudget']).toBeUndefined();
    expect(config?.['includeThoughts']).toBe(true);
  });

  it('sends a thinking level for a fully qualified Gemini 4 model', async () => {
    const bodies: string[] = [];
    vi.stubGlobal(
      'fetch',
      (input: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1]) =>
        fetchBodyText(input, init).then((body) => {
          bodies.push(body ?? '');
          return vertexSse();
        }),
    );
    const model = `projects/example-project/locations/global/publishers/google/models/${ARGON_MODEL}`;
    const provider = new GoogleGenAIChatProvider({
      model,
      vertexai: true,
      project: 'example-project',
      location: 'global',
    });
    const stream = await provider.generate('', [], PROBE_HISTORY, {
      auth: { apiKey: VERTEX_KEY },
      thinking: { effort: 'high' },
    });
    for await (const part of stream) void part;
    const config = findThinkingConfig(JSON.parse(bodies[0] ?? '{}'));
    expect(config?.['thinkingLevel']).toBe('HIGH');
    expect(config?.['thinkingBudget']).toBeUndefined();
  });

  it('sends LOW for Gemini 4 when thinking is off', async () => {
    const bodies: string[] = [];
    vi.stubGlobal(
      'fetch',
      (input: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1]) =>
        fetchBodyText(input, init).then((body) => {
          bodies.push(body ?? '');
          return vertexSse();
        }),
    );
    const provider = new GoogleGenAIChatProvider({ model: ARGON_MODEL, vertexai: true });
    const stream = await provider.generate('', [], PROBE_HISTORY, {
      auth: { apiKey: VERTEX_KEY },
      thinking: { effort: 'off' },
    });
    for await (const part of stream) void part;
    const config = findThinkingConfig(JSON.parse(bodies[0] ?? '{}'));
    expect(config?.['thinkingLevel']).toBe('LOW');
    expect(config?.['thinkingBudget']).toBeUndefined();
    expect(config?.['includeThoughts']).toBe(false);
  });

  it('keeps a thinking budget for gemini-2.5-flash', async () => {
    const bodies: string[] = [];
    vi.stubGlobal(
      'fetch',
      (input: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1]) =>
        fetchBodyText(input, init).then((body) => {
          bodies.push(body ?? '');
          return vertexSse();
        }),
    );
    const provider = new GoogleGenAIChatProvider({ model: 'gemini-2.5-flash' });
    const stream = await provider.generate('', [], PROBE_HISTORY, {
      auth: { apiKey: GEMINI_KEY },
      thinking: { effort: 'high' },
    });
    for await (const part of stream) void part;
    const config = findThinkingConfig(JSON.parse(bodies[0] ?? '{}'));
    expect(config?.['thinkingBudget']).toBe(32_000);
    expect(config?.['thinkingLevel']).toBeUndefined();
  });

  it('rejects a publishers model id when Vertex project and location are set', async () => {
    await expectVertexRejected(
      {
        model: `publishers/google/models/${ARGON_MODEL}`,
        vertexai: true,
        apiKey: VERTEX_KEY,
        project: 'example-project',
        location: 'global',
      },
      /publishers\/ model id cannot be combined/,
    );
  });
});

const CODEX_SSE_RESPONSE = [
  'event: response.created',
  'data: {"type":"response.created","response":{"id":"resp_probe","status":"in_progress"}}',
  '',
  'event: response.output_text.delta',
  'data: {"type":"response.output_text.delta","item_id":"item_1","output_index":0,"content_index":0,"delta":"Hello"}',
  '',
  'event: response.completed',
  'data: {"type":"response.completed","response":{"id":"resp_probe","status":"completed","usage":{"input_tokens":3,"output_tokens":1,"total_tokens":4},"output":[]}}',
  '',
  '',
].join('\n');

function codexTurnSnapshot(turn: { turnState?: string }) {
  const threadId = '00000000-0000-4000-8000-000000000003';
  return {
    installationId: '00000000-0000-4000-8000-000000000001',
    sharedSessionId: threadId,
    threadId,
    agentSessionId: '00000000-0000-4000-8000-000000000004',
    logicalId: '00000000-0000-7000-8000-000000000005',
    turnIndex: 1,
    windowId: `${threadId}:1`,
    turnState: turn.turnState,
    setTurnState: (value: string) => {
      turn.turnState = value;
    },
  };
}

function sdkClient(provider: ChatProvider): unknown {
  return Reflect.get(provider, '_client');
}

function isStreaming(provider: ChatProvider): boolean {
  return (Reflect.get(provider, '_stream') as boolean | undefined) !== false;
}

async function* openAIChunkStreamWithUsage(usage: Record<string, unknown>): AsyncIterable<unknown> {
  yield {
    id: 'chatcmpl-probe',
    choices: [{ index: 0, delta: { content: 'Hello' }, finish_reason: 'stop' }],
  };
  yield { id: 'chatcmpl-probe', choices: [], usage };
}

async function* anthropicEventStreamWithCacheUsage(): AsyncIterable<unknown> {
  yield {
    type: 'message_start',
    message: {
      id: 'msg_probe',
      usage: {
        input_tokens: 20,
        output_tokens: 1,
        cache_read_input_tokens: 80,
        cache_creation_input_tokens: 5,
      },
    },
  };
  yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } };
  yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello' } };
  yield { type: 'content_block_stop', index: 0 };
  yield { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } };
  yield { type: 'message_stop' };
}

async function* openAIChunkStream(): AsyncIterable<unknown> {
  yield {
    id: 'chatcmpl-probe',
    choices: [{ index: 0, delta: { content: 'Hello' }, finish_reason: 'stop' }],
  };
  yield {
    id: 'chatcmpl-probe',
    choices: [],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
  };
}

function chatCompletionResponse(): Record<string, unknown> {
  return {
    id: 'chatcmpl-probe',
    object: 'chat.completion',
    created: 1,
    model: 'probe',
    choices: [
      { index: 0, message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop' },
    ],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
  };
}

async function* anthropicEventStream(): AsyncIterable<unknown> {
  yield {
    type: 'message_start',
    message: { id: 'msg_probe', usage: { input_tokens: 3, output_tokens: 1 } },
  };
  yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } };
  yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello' } };
  yield { type: 'content_block_stop', index: 0 };
  yield { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } };
  yield { type: 'message_stop' };
}

async function* anthropicEventStreamWithStop(): AsyncIterable<unknown> {
  yield* anthropicEventStream();
}

async function* anthropicThinkingOnlyStopStream(): AsyncIterable<unknown> {
  yield {
    type: 'message_start',
    message: { id: 'msg_stop', usage: { input_tokens: 11, output_tokens: 3 } },
  };
  yield { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } };
  yield { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'private reasoning' } };
  yield { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-example' } };
  yield { type: 'content_block_stop', index: 0 };
  yield {
    type: 'error',
    error: { type: 'api_error', code: 'antigravity_thinking_only', message: 'clean eof after thinking' },
  };
}

async function* anthropicSignedThinkUnnamedErrorStream(): AsyncIterable<unknown> {
  yield {
    type: 'message_start',
    message: { id: 'msg_unnamed', usage: { input_tokens: 7, output_tokens: 2 } },
  };
  yield { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } };
  yield { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'kept thought' } };
  yield { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-kept' } };
  yield { type: 'content_block_stop', index: 0 };
  yield { type: 'error', error: { type: 'api_error', message: 'upstream reset' } };
}

async function* anthropicEventStreamWithoutUsage(terminal = true): AsyncIterable<unknown> {
  yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } };
  yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello' } };
  yield { type: 'content_block_stop', index: 0 };
  yield { type: 'message_delta', delta: { stop_reason: 'end_turn' } };
  if (terminal) yield { type: 'message_stop' };
}

function anthropicMessageResponse(): Record<string, unknown> {
  return {
    id: 'msg_probe',
    type: 'message',
    role: 'assistant',
    model: 'probe',
    content: [{ type: 'text', text: 'Hello' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 3, output_tokens: 1 },
  };
}

function anthropicMessageResponseWithCacheUsage(): Record<string, unknown> {
  return {
    ...anthropicMessageResponse(),
    usage: {
      input_tokens: 20,
      output_tokens: 1,
      cache_read_input_tokens: 80,
      cache_creation_input_tokens: 5,
    },
  };
}

async function* responsesEventStream(): AsyncIterable<unknown> {
  yield { type: 'response.created', response: { id: 'resp_probe' } };
  yield { type: 'response.output_text.delta', delta: 'Hello' };
  yield {
    type: 'response.completed',
    response: {
      id: 'resp_probe',
      status: 'completed',
      usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
    },
  };
}

async function captureOpenAIBody(
  provider: ChatProvider,
  options?: GenerateOptions,
  history: Message[] = PROBE_HISTORY,
): Promise<Record<string, unknown>> {
  let captured: Record<string, unknown> | undefined;
  const client = sdkClient(provider) as { chat: { completions: { create: unknown } } };
  client.chat.completions.create = vi.fn().mockImplementation((params: unknown) => {
    captured = params as Record<string, unknown>;
    return {
      withResponse: () =>
        Promise.resolve({
          data: isStreaming(provider) ? openAIChunkStream() : chatCompletionResponse(),
          response: { headers: new Headers() },
        }),
    };
  });
  await drain(await provider.generate('', [], history, options));
  if (captured === undefined) throw new Error('expected chat.completions.create to be called');
  return captured;
}

async function captureAnthropicBody(
  provider: ChatProvider,
  options?: GenerateOptions,
  history: Message[] = PROBE_HISTORY,
): Promise<{
  readonly params: Record<string, unknown>;
  readonly requestOptions: Record<string, unknown> | undefined;
  readonly via: 'beta' | 'standard';
}> {
  let capturedParams: Record<string, unknown> | undefined;
  let capturedRequestOptions: Record<string, unknown> | undefined;
  let via: 'beta' | 'standard' | undefined;
  const client = sdkClient(provider) as {
    messages: { create: unknown };
    beta: { messages: { create: unknown } };
  };
  const create = (channel: 'beta' | 'standard') =>
    vi.fn().mockImplementation((params: unknown, requestOptions: unknown) => {
      via = channel;
      capturedParams = params as Record<string, unknown>;
      capturedRequestOptions = requestOptions as Record<string, unknown> | undefined;
      return Promise.resolve(
        isStreaming(provider) ? anthropicEventStream() : anthropicMessageResponse(),
      );
    });
  client.messages.create = create('standard');
  client.beta.messages.create = create('beta');
  await drain(await provider.generate('', [], history, options));
  if (capturedParams === undefined || via === undefined) {
    throw new Error('expected messages.create to be called');
  }
  return { params: capturedParams, requestOptions: capturedRequestOptions, via };
}

async function captureGoogleBody(
  provider: ChatProvider,
  options?: GenerateOptions,
  history: Message[] = PROBE_HISTORY,
): Promise<Record<string, unknown>> {
  let captured: Record<string, unknown> | undefined;
  const client = sdkClient(provider) as { models: { generateContent: unknown } };
  client.models.generateContent = vi.fn().mockImplementation((params: unknown) => {
    captured = params as Record<string, unknown>;
    return Promise.resolve({
      candidates: [
        { content: { parts: [{ text: 'Hello' }], role: 'model' }, finishReason: 'STOP' },
      ],
      usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 },
      modelVersion: 'probe',
    });
  });
  await drain(await provider.generate('', [], history, options));
  if (captured === undefined) throw new Error('expected models.generateContent to be called');
  return captured;
}

async function captureResponsesBody(
  provider: ChatProvider,
  options?: GenerateOptions,
  history: Message[] = PROBE_HISTORY,
): Promise<Record<string, unknown>> {
  let captured: Record<string, unknown> | undefined;
  const client = sdkClient(provider) as { responses: { create: unknown } };
  client.responses.create = vi.fn().mockImplementation((params: unknown) => {
    captured = params as Record<string, unknown>;
    return Promise.resolve(responsesEventStream());
  });
  await drain(await provider.generate('', [], history, options));
  if (captured === undefined) throw new Error('expected responses.create to be called');
  return captured;
}

describe('provider usage reporting', () => {
  it('reads the usage-only chunk from an OpenAI-compatible stream', async () => {
    const provider = new OpenAILegacyChatProvider({
      model: 'example-model',
      apiKey: 'sk-probe',
      baseUrl: 'https://api.example.test/v1',
    });
    const client = sdkClient(provider) as { chat: { completions: { create: unknown } } };
    client.chat.completions.create = vi.fn().mockReturnValue({
      withResponse: () => Promise.resolve({
        data: openAIChunkStream(),
        response: { headers: new Headers() },
      }),
    });

    const stream = await provider.generate('', [], PROBE_HISTORY);
    await drain(stream);

    expect(stream.usage).toEqual({
      inputOther: 3,
      output: 1,
      inputCacheRead: 0,
      inputCacheCreation: 0,
    });
  });

  it('keeps Anthropic-compatible usage unknown when the stream omits usage events', async () => {
    const provider = new AnthropicChatProvider({
      model: 'example-model',
      apiKey: 'sk-probe',
      baseUrl: 'https://api.example.test',
    });
    const client = sdkClient(provider) as { messages: { create: unknown } };
    client.messages.create = vi.fn().mockResolvedValue(anthropicEventStreamWithoutUsage());

    const stream = await provider.generate('', [], PROBE_HISTORY);
    await drain(stream);

    expect(stream.usage).toBeNull();
  });

  it('reads prompt_tokens_details.cached_tokens without double-counting it as input', async () => {
    const provider = new OpenAILegacyChatProvider({
      model: 'example-model',
      apiKey: 'sk-probe',
      baseUrl: 'https://api.example.test/v1',
    });
    const client = sdkClient(provider) as { chat: { completions: { create: unknown } } };
    client.chat.completions.create = vi.fn().mockReturnValue({
      withResponse: () => Promise.resolve({
        data: openAIChunkStreamWithUsage({
          prompt_tokens: 100,
          completion_tokens: 10,
          total_tokens: 110,
          prompt_tokens_details: { cached_tokens: 80 },
        }),
        response: { headers: new Headers() },
      }),
    });

    const stream = await provider.generate('', [], PROBE_HISTORY);
    await drain(stream);

    expect(stream.usage).toEqual({
      inputOther: 20,
      output: 10,
      inputCacheRead: 80,
      inputCacheCreation: 0,
    });
  });

  it('reads the DeepSeek prompt_cache_hit_tokens field as cache read', async () => {
    const provider = new OpenAILegacyChatProvider({
      model: 'deepseek-chat',
      apiKey: 'sk-probe',
      baseUrl: 'https://api.example.test/v1',
    });
    const client = sdkClient(provider) as { chat: { completions: { create: unknown } } };
    client.chat.completions.create = vi.fn().mockReturnValue({
      withResponse: () => Promise.resolve({
        data: openAIChunkStreamWithUsage({
          prompt_tokens: 100,
          completion_tokens: 10,
          total_tokens: 110,
          prompt_cache_hit_tokens: 80,
          prompt_cache_miss_tokens: 20,
        }),
        response: { headers: new Headers() },
      }),
    });

    const stream = await provider.generate('', [], PROBE_HISTORY);
    await drain(stream);

    expect(stream.usage).toEqual({
      inputOther: 20,
      output: 10,
      inputCacheRead: 80,
      inputCacheCreation: 0,
    });
  });

  it('reports Anthropic cache_read_input_tokens and cache_creation_input_tokens from a stream', async () => {
    const provider = new AnthropicChatProvider({
      model: 'example-model',
      apiKey: 'sk-probe',
      baseUrl: 'https://api.example.test',
    });
    const client = sdkClient(provider) as { messages: { create: unknown } };
    client.messages.create = vi.fn().mockResolvedValue(anthropicEventStreamWithCacheUsage());

    const stream = await provider.generate('', [], PROBE_HISTORY);
    await drain(stream);

    expect(stream.usage).toEqual({
      inputOther: 20,
      output: 1,
      inputCacheRead: 80,
      inputCacheCreation: 5,
    });
  });

  it('reports Anthropic cache tokens from a non-streaming response', async () => {
    const provider = new AnthropicChatProvider({
      model: 'example-model',
      apiKey: 'sk-probe',
      baseUrl: 'https://api.example.test',
      stream: false,
    });
    const client = sdkClient(provider) as { messages: { create: unknown } };
    client.messages.create = vi.fn().mockResolvedValue(anthropicMessageResponseWithCacheUsage());

    const stream = await provider.generate('', [], PROBE_HISTORY);
    await drain(stream);

    expect(stream.usage).toEqual({
      inputOther: 20,
      output: 1,
      inputCacheRead: 80,
      inputCacheCreation: 5,
    });
  });
});

describe('per-turn intent wire encoding (behavior probes)', () => {
  it('encodes cacheKey + thinking + budget on the Kimi wire as prompt_cache_key + expanded thinking, never reasoning_effort', async () => {
    const provider = registry.createChatProvider({
      protocol: 'openai',
      providerType: 'kimi',
      modelName: 'kimi-k2',
      apiKey: 'sk-probe',
    });

    const body = await captureOpenAIBody(provider, {
      cacheKey: 'session-probe',
      thinking: { effort: 'high', keep: 'all' },
      maxCompletionTokens: 5000,
    });

    expect(body['prompt_cache_key']).toBe('session-probe');
    expect(body['thinking']).toEqual({ type: 'enabled', effort: 'high', keep: 'all' });
    expect(body['stream_options']).toEqual({ include_usage: true });
    expect(body).not.toHaveProperty('extra_body');
    expect(body['max_completion_tokens']).toBe(5000);
    expect(body).not.toHaveProperty('max_tokens');
    expect(body).not.toHaveProperty('reasoning_effort');
  });

  it('encodes cacheKey on plain OpenAI as the native prompt_cache_key', async () => {
    const provider = registry.createChatProvider({
      protocol: 'openai',
      modelName: 'gpt-4o',
      apiKey: 'sk-probe',
    });

    const body = await captureOpenAIBody(provider, { cacheKey: 'session-probe' });

    expect(body['prompt_cache_key']).toBe('session-probe');
    expect(body['stream_options']).toEqual({ include_usage: true });
  });

  it('encodes cacheKey on Anthropic as metadata.user_id', async () => {
    const provider = registry.createChatProvider({
      protocol: 'anthropic',
      modelName: 'claude-opus-4-6',
      apiKey: 'sk-probe',
    });

    const { params, via } = await captureAnthropicBody(provider, { cacheKey: 'session-probe' });

    expect(via).toBe('standard');
    expect(params['metadata']).toEqual({ user_id: 'session-probe' });
  });

  it('encodes thinking for Kimi over the Anthropic transport through the pair trait only', async () => {
    const provider = registry.createChatProvider({
      protocol: 'anthropic',
      providerType: 'kimi',
      modelName: 'kimi-for-coding',
      apiKey: 'sk-probe',
    });

    const { params, requestOptions, via } = await captureAnthropicBody(provider, {
      thinking: { effort: 'high' },
    });

    expect(via).toBe('standard');
    expect(params['thinking']).toEqual({ type: 'enabled' });
    expect(params['output_config']).toEqual({ effort: 'high' });
    expect(requestOptions).toBeUndefined();
  });
});

describe('reasoning-only assistant history projection', () => {
  it('adds empty content on the OpenAI Chat Completions wire without dropping reasoning', async () => {
    const provider = new OpenAILegacyChatProvider({
      model: 'deepseek-v4-flash',
      apiKey: 'sk-probe',
      stream: false,
    });

    const body = await captureOpenAIBody(provider, undefined, THINK_HISTORY);
    const messages = body['messages'] as Array<Record<string, unknown>>;

    expect(messages[0]).toEqual({
      role: 'assistant',
      content: '',
      reasoning_content: 'earlier reasoning',
    });
  });

  it('keeps unsigned thinking on the Kimi Anthropic wire', async () => {
    const provider = registry.createChatProvider({
      protocol: 'anthropic',
      providerType: 'kimi',
      modelName: 'kimi-for-coding',
      apiKey: 'sk-probe',
    });

    const { params } = await captureAnthropicBody(provider, undefined, THINK_HISTORY);
    const messages = params['messages'] as Array<Record<string, unknown>>;

    expect(messages[0]).toEqual({
      role: 'assistant',
      content: [{ type: 'thinking', thinking: 'earlier reasoning' }],
    });
  });

  it('keeps redacted thinking data beside a signature on the Anthropic wire', async () => {
    const provider = new AnthropicChatProvider({
      model: 'example-model',
      apiKey: 'sk-probe',
      stream: false,
    });
    const history: Message[] = [
      {
        role: 'assistant',
        content: [{ type: 'think', think: '', redacted: 'redacted-example', encrypted: 'sig-kept' }],
        toolCalls: [],
      },
      { role: 'user', content: [{ type: 'text', text: 'Hi' }], toolCalls: [] },
    ];

    const { params } = await captureAnthropicBody(provider, undefined, history);
    const messages = params['messages'] as Array<Record<string, unknown>>;

    expect(messages[0]).toEqual({
      role: 'assistant',
      content: [
        { type: 'redacted_thinking', data: 'redacted-example' },
        { type: 'thinking', thinking: '', signature: 'sig-kept' },
      ],
    });
  });

  it('keeps unsigned thinking on the Google GenAI wire', async () => {
    const provider = new GoogleGenAIChatProvider({
      model: 'gemini-2.5-flash',
      apiKey: 'sk-probe',
      stream: false,
    });

    const body = await captureGoogleBody(provider, undefined, THINK_HISTORY);
    const contents = body['contents'] as Array<Record<string, unknown>>;

    expect(contents[0]).toEqual({
      role: 'model',
      parts: [{ text: 'earlier reasoning', thought: true }],
    });
  });
});

describe('Anthropic signed reasoning multi-turn round trip', () => {
  it('returns a signed thinking block and resends it unchanged on the follow-up request', async () => {
    const requests: Record<string, unknown>[] = [];
    const responses = [
      {
        id: 'msg_signed_first', type: 'message', role: 'assistant', model: 'example-model',
        content: [
          { type: 'thinking', thinking: 'private reasoning', signature: 'signature-fixture' },
          { type: 'text', text: 'first answer' },
        ],
        stop_reason: 'end_turn', usage: { input_tokens: 4, output_tokens: 3 },
      },
      {
        id: 'msg_signed_second', type: 'message', role: 'assistant', model: 'example-model',
        content: [{ type: 'text', text: 'follow-up answer' }],
        stop_reason: 'end_turn', usage: { input_tokens: 7, output_tokens: 2 },
      },
    ];
    const provider = new AnthropicChatProvider({
      model: 'example-model',
      apiKey: 'YOUR_API_KEY',
      stream: false,
      clientFactory: () => new Anthropic({
        apiKey: 'YOUR_API_KEY',
        maxRetries: 0,
        fetch: async (input, init) => {
          const requestIndex = requests.length;
          requests.push(JSON.parse(await new Request(input, init).text()) as Record<string, unknown>);
          return new Response(JSON.stringify(responses[requestIndex]), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      }),
    });
    const history: Message[] = [{ role: 'user', content: [{ type: 'text', text: 'first question' }], toolCalls: [] }];
    const first = await generate(provider, 'system instructions', [], history, undefined, { maxCompletionTokens: 1024 });
    history.push(first.message, { role: 'user', content: [{ type: 'text', text: 'follow-up' }], toolCalls: [] });
    const second = await generate(provider, 'system instructions', [], history, undefined, { maxCompletionTokens: 1024 });

    expect(first.message.content).toEqual([
      { type: 'think', think: 'private reasoning', encrypted: 'signature-fixture' },
      { type: 'text', text: 'first answer' },
    ]);
    const turns = requests[1]?.['messages'] as Array<Record<string, unknown>>;
    expect(turns[1]).toEqual({
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'private reasoning', signature: 'signature-fixture' },
        { type: 'text', text: 'first answer' },
      ],
    });
    expect(second.message.content).toEqual([{ type: 'text', text: 'follow-up answer' }]);
    expect(history[1]).toEqual(first.message);
  });
});

describe('tool-call-only assistant history projection (issue #3017)', () => {
  it('emits content: null for an assistant message carrying only tool_calls', async () => {
    const provider = new OpenAILegacyChatProvider({
      model: 'gpt-4.1',
      apiKey: 'sk-probe',
      stream: false,
    });

    const history: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'Add 2 and 3' }], toolCalls: [] },
      {
        role: 'assistant',
        content: [],
        toolCalls: [
          { type: 'function', id: 'call_abc123', name: 'add', arguments: '{"a": 2, "b": 3}' },
        ],
      },
      {
        role: 'tool',
        content: [{ type: 'text', text: '5' }],
        toolCallId: 'call_abc123',
        toolCalls: [],
      },
    ];

    const body = await captureOpenAIBody(provider, undefined, history);
    const messages = body['messages'] as Array<Record<string, unknown>>;

    expect(messages).toEqual([
      { role: 'user', content: 'Add 2 and 3' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            type: 'function',
            id: 'call_abc123',
            function: { name: 'add', arguments: '{"a": 2, "b": 3}' },
          },
        ],
      },
      { role: 'tool', content: '5', tool_call_id: 'call_abc123' },
    ]);
  });
});

describe('quota-exhausted classification through the real composition (behavior probes)', () => {
  const MOONSHOT_QUOTA_BODY = {
    type: 'error',
    error: {
      type: 'exceeded_current_quota_error',
      message:
        'Your account is suspended due to insufficient balance, please recharge your account',
    },
  };

  const MOONSHOT_WORDING_ONLY_QUOTA_BODY = {
    type: 'error',
    error: {
      type: 'rate_limit_error',
      message:
        'Your account is suspended due to insufficient balance, please recharge your account',
    },
  };

  function mockQuota429Client(provider: ChatProvider, body: Record<string, unknown> = MOONSHOT_QUOTA_BODY): void {
    const client = sdkClient(provider) as {
      messages: { create: unknown };
      beta: { messages: { create: unknown } };
    };
    const reject = vi.fn().mockImplementation(() => {
      throw AnthropicAPIError.generate(
        429,
        body,
        'Too many requests',
        new Headers(),
      );
    });
    client.messages.create = reject;
    client.beta.messages.create = reject;
  }

  it('fails fast on a Moonshot quota 429 over the (kimi, anthropic) composition', async () => {
    const provider = registry.createChatProvider({
      protocol: 'anthropic',
      providerType: 'kimi',
      modelName: 'kimi-for-coding',
      apiKey: 'sk-probe',
    });
    mockQuota429Client(provider, MOONSHOT_WORDING_ONLY_QUOTA_BODY);

    const caught = await provider.generate('', [], PROBE_HISTORY).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(caught).toBeInstanceOf(APIProviderQuotaExhaustedError);
    expect(isRetryableGenerateError(caught)).toBe(false);
  });

  it('keeps a wording-only 429 a retryable rate limit on a plain anthropic composition while failing fast on structured quota codes', async () => {
    const provider = registry.createChatProvider({
      protocol: 'anthropic',
      modelName: 'claude-opus-4-6',
      apiKey: 'sk-probe',
    });
    mockQuota429Client(provider, MOONSHOT_WORDING_ONLY_QUOTA_BODY);

    const caughtWording = await provider.generate('', [], PROBE_HISTORY).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(caughtWording).toBeInstanceOf(APIProviderRateLimitError);
    expect(caughtWording).not.toBeInstanceOf(APIProviderQuotaExhaustedError);
    expect(isRetryableGenerateError(caughtWording)).toBe(true);

    mockQuota429Client(provider, MOONSHOT_QUOTA_BODY);
    const caughtStructured = await provider.generate('', [], PROBE_HISTORY).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(caughtStructured).toBeInstanceOf(APIProviderQuotaExhaustedError);
    expect(isRetryableGenerateError(caughtStructured)).toBe(false);
  });
});

describe('reasoning dialect (behavior probes)', () => {
  it('yields think parts from the `reasoning` wire field', async () => {
    const provider = registry.createChatProvider({
      protocol: 'openai',
      providerType: 'kimi',
      modelName: 'kimi-k2',
      apiKey: 'sk-probe',
    });

    const client = sdkClient(provider) as { chat: { completions: { create: unknown } } };
    client.chat.completions.create = vi.fn().mockImplementation(() => {
      async function* chunks(): AsyncIterable<unknown> {
        yield { id: 'chatcmpl-probe', choices: [{ index: 0, delta: { reasoning: 'hmm' } }] };
        yield {
          id: 'chatcmpl-probe',
          choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }],
        };
      }
      return {
        withResponse: () =>
          Promise.resolve({ data: chunks(), response: { headers: new Headers() } }),
      };
    });

    const parts: unknown[] = [];
    for await (const part of await provider.generate('', [], PROBE_HISTORY)) {
      parts.push(part);
    }
    expect(parts).toEqual([
      { type: 'think', think: 'hmm', hidden: undefined, reasoningKey: 'reasoning' },
      { type: 'text', text: 'ok' },
    ]);
  });

  it('echoes thinking under `reasoning` after the endpoint spoke it', async () => {
    const provider = registry.createChatProvider({
      protocol: 'openai',
      providerType: 'kimi',
      modelName: 'kimi-k2',
      apiKey: 'sk-probe',
    });

    const captured: Array<Record<string, unknown>> = [];
    const client = sdkClient(provider) as { chat: { completions: { create: unknown } } };
    client.chat.completions.create = vi.fn().mockImplementation((params: unknown) => {
      captured.push(params as Record<string, unknown>);
      async function* chunks(): AsyncIterable<unknown> {
        yield { id: 'chatcmpl-probe', choices: [{ index: 0, delta: { reasoning: 'hmm' } }] };
        yield {
          id: 'chatcmpl-probe',
          choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }],
        };
      }
      return {
        withResponse: () =>
          Promise.resolve({ data: chunks(), response: { headers: new Headers() } }),
      };
    });

    await drain(await provider.generate('', [], PROBE_HISTORY));

    await drain(await provider.generate('', [], THINK_HISTORY));

    const messages = captured[1]?.['messages'] as Array<Record<string, unknown>>;
    expect(messages[0]).toMatchObject({ reasoning: 'earlier reasoning' });
    expect(messages[0]).not.toHaveProperty('reasoning_content');
  });

  it('kimi composition defaults to reasoning_content before any detection', async () => {
    const provider = registry.createChatProvider({
      protocol: 'openai',
      providerType: 'kimi',
      modelName: 'kimi-k2',
      apiKey: 'sk-probe',
    });

    const body = await captureOpenAIBody(provider, undefined, THINK_HISTORY);

    const messages = body['messages'] as Array<Record<string, unknown>>;
    expect(messages[0]).toMatchObject({ reasoning_content: 'earlier reasoning' });
  });

  it('an explicit reasoningKey pins the dialect against detection', async () => {
    const provider = new OpenAILegacyChatProvider({
      model: 'gpt-4.1',
      apiKey: 'sk-probe',
      stream: false,
      reasoningKey: 'custom_key',
    });

    const captured: Array<Record<string, unknown>> = [];
    const client = sdkClient(provider) as { chat: { completions: { create: unknown } } };
    client.chat.completions.create = vi.fn().mockImplementation((params: unknown) => {
      captured.push(params as Record<string, unknown>);
      return {
        withResponse: () =>
          Promise.resolve({
            data: {
              id: 'chatcmpl-probe',
              choices: [
                {
                  index: 0,
                  message: { role: 'assistant', content: 'ok', reasoning: 'hmm' },
                  finish_reason: 'stop',
                },
              ],
            },
            response: { headers: new Headers() },
          }),
      };
    });

    const firstParts: unknown[] = [];
    for await (const part of await provider.generate('', [], PROBE_HISTORY)) {
      firstParts.push(part);
    }
    expect(firstParts).toEqual([{ type: 'text', text: 'ok' }]);

    await drain(await provider.generate('', [], THINK_HISTORY));

    const messages = captured[1]?.['messages'] as Array<Record<string, unknown>>;
    expect(messages[0]).toMatchObject({ custom_key: 'earlier reasoning' });
  });
});

const CONTACT_SCHEMA = {
  type: 'object',
  properties: { name: { type: 'string' } },
  required: ['name'],
  additionalProperties: false,
};

const JSON_SCHEMA_FORMAT: ResponseFormat = {
  type: 'json_schema',
  jsonSchema: { name: 'contact', schema: CONTACT_SCHEMA, strict: true },
};

describe('responseFormat wire encoding (per base)', () => {
  it('maps json_schema to the OpenAI Chat Completions response_format', async () => {
    const provider = new OpenAILegacyChatProvider({
      model: 'gpt-4.1',
      apiKey: 'sk-probe',
      stream: false,
    });

    const body = await captureOpenAIBody(provider, { responseFormat: JSON_SCHEMA_FORMAT });

    expect(body['response_format']).toEqual({
      type: 'json_schema',
      json_schema: {
        name: 'contact',
        schema: CONTACT_SCHEMA,
        strict: true,
        description: undefined,
      },
    });
  });

  it('keeps response_format intact through the Kimi buildParams pipeline', async () => {
    const provider = registry.createChatProvider({
      protocol: 'openai',
      providerType: 'kimi',
      modelName: 'kimi-k2',
      apiKey: 'sk-probe',
    });

    const body = await captureOpenAIBody(provider, { responseFormat: JSON_SCHEMA_FORMAT });

    expect(body['response_format']).toEqual({
      type: 'json_schema',
      json_schema: {
        name: 'contact',
        schema: CONTACT_SCHEMA,
        strict: true,
        description: undefined,
      },
    });
  });

  it('maps json_schema to Anthropic output_config.format, merged over the per-turn effort', async () => {
    const provider = new AnthropicChatProvider({
      model: 'claude-opus-4-6',
      apiKey: 'sk-probe',
      stream: false,
    });

    const { params } = await captureAnthropicBody(provider, {
      thinking: { effort: 'medium' },
      responseFormat: JSON_SCHEMA_FORMAT,
    });

    expect(params['output_config']).toEqual({
      effort: 'medium',
      format: { type: 'json_schema', schema: CONTACT_SCHEMA },
    });
  });

  it('rejects json_object for Anthropic because the provider requires a schema', async () => {
    const provider = new AnthropicChatProvider({
      model: 'claude-opus-4-6',
      apiKey: 'sk-probe',
      stream: false,
    });

    await expect(
      provider.generate('', [], PROBE_HISTORY, { responseFormat: { type: 'json_object' } }),
    ).rejects.toThrow('Anthropic provider requires a JSON schema for structured response output.');
  });

  it('maps json_schema to the Google GenAI response config', async () => {
    const provider = new GoogleGenAIChatProvider({
      model: 'gemini-2.5-flash',
      apiKey: 'sk-probe',
      stream: false,
    });

    const body = await captureGoogleBody(provider, { responseFormat: JSON_SCHEMA_FORMAT });
    const config = body['config'] as Record<string, unknown>;

    expect(config['responseMimeType']).toBe('application/json');
    expect(config['responseJsonSchema']).toEqual(CONTACT_SCHEMA);
  });

  it('maps json_schema to the OpenAI Responses text.format', async () => {
    const provider = new OpenAIResponsesChatProvider({ model: 'gpt-4.1', apiKey: 'sk-probe' });

    const body = await captureResponsesBody(provider, { responseFormat: JSON_SCHEMA_FORMAT });

    expect(body['text']).toEqual({
      format: {
        type: 'json_schema',
        name: 'contact',
        schema: CONTACT_SCHEMA,
        strict: true,
        description: undefined,
      },
    });
  });
});

describe.each([false, true])('Anthropic tool signatures with stream=%s', (stream) => {
  it.each(['gemini-4-carbon', 'gemini/gemini-4-argon', 'GeMiNi-4-hydrogen', 'opaque-model'])('preserves %s tool signatures through JSON history and omits them on Claude replay', async (model) => {
    const bodies: Array<{ messages: Array<{ role: string; content: Array<{ type: string; signature?: string }> }> }> = [];
    const signature = 'tool-signature-fixture';
    const makeProvider = (target: string) => new AnthropicChatProvider({
      model: target, pricingModel: target === 'opaque-model' ? 'google/gemini-4-carbon' : undefined,
      apiKey: 'YOUR_API_KEY', stream, defaultMaxTokens: 1024,
      clientFactory: () => new Anthropic({ apiKey: 'YOUR_API_KEY', maxRetries: 0,
        fetch: async (input, init) => {
          bodies.push(JSON.parse(await new Request(input, init).text()));
          const block = { type: 'tool_use', id: 'call-signature', name: 'Read', signature, input: { path: 'fixture.txt' } };
          if (!stream) return new Response(JSON.stringify({ ...anthropicMessageResponse(), stop_reason: 'tool_use', content: [block] }),
            { headers: { 'content-type': 'application/json' } });
          const events = [
            { type: 'message_start', message: { id: 'msg-signature', usage: { input_tokens: 1, output_tokens: 0 } } },
            { type: 'content_block_start', index: 0, content_block: { ...block, input: {} } },
            { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"fixture.txt"}' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'not-a-thinking-block' } },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 1 } },
            { type: 'message_stop' },
          ];
          return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
            { headers: { 'content-type': 'text/event-stream' } });
        },
      }),
    });
    const history: Message[] = [{ role: 'user', content: [{ type: 'text', text: 'Read the fixture.' }], toolCalls: [] }];
    const result = await generate(makeProvider(model), '', [], history);
    expect(result.message.content).toEqual([]);
    expect(result.message.toolCalls).toEqual([expect.objectContaining({
      name: 'Read', arguments: '{"path":"fixture.txt"}', extras: { anthropic_tool_signature: signature },
    })]);
    const saved: Message = JSON.parse(JSON.stringify(result.message));
    const replay = [...history, saved, { role: 'tool' as const, content: [{ type: 'text' as const, text: 'fixture data' }],
      toolCallId: saved.toolCalls[0]!.id, toolCalls: [] }];
    for (const target of [model, 'claude-sonnet-4-5']) {
      await generate(makeProvider(target), '', [], replay);
      const toolUse = bodies.at(-1)?.messages.flatMap(message => message.content).find(block => block.type === 'tool_use');
      if (target === model) expect(toolUse?.signature).toBe(signature);
      else expect(toolUse).not.toHaveProperty('signature');
    }
    expect(saved.toolCalls[0]?.extras).toEqual({ anthropic_tool_signature: signature });
  });

  it.each(['', 42, null])('ignores an invalid tool signature %s on receipt and replay', async (signature) => {
    const provider = new AnthropicChatProvider({ model: 'gemini-4-carbon', apiKey: 'YOUR_API_KEY', stream, defaultMaxTokens: 1024,
      clientFactory: () => new Anthropic({ apiKey: 'YOUR_API_KEY', maxRetries: 0,
        fetch: async (input, init) => {
          const body = JSON.parse(await new Request(input, init).text()) as { messages: Array<{ content: Array<{ type: string; signature?: unknown }> }> };
          expect(body.messages.flatMap(message => message.content).find(block => block.type === 'tool_use')).not.toHaveProperty('signature');
          const block = { type: 'tool_use', id: 'call-fixture', name: 'Read', input: {}, signature };
          if (!stream) return new Response(JSON.stringify({ ...anthropicMessageResponse(), stop_reason: 'tool_use', content: [block] }),
            { headers: { 'content-type': 'application/json' } });
          const events = [{ type: 'message_start', message: { id: 'msg-fixture', usage: { input_tokens: 1, output_tokens: 0 } } },
            { type: 'content_block_start', index: 0, content_block: block },
            { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 1 } }, { type: 'message_stop' }];
          return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
            { headers: { 'content-type': 'text/event-stream' } });
        },
      }),
    });
    const result = await generate(provider, '', [], [{ role: 'assistant', content: [], toolCalls: [{
      type: 'function', id: 'call-fixture', name: 'Read', arguments: '{}', extras: { anthropic_tool_signature: signature },
    }] }]);
    expect(result.message.toolCalls[0]?.extras).toBeUndefined();
  });
});

describe('Anthropic request tail structure', () => {
  const user: Message = { role: 'user', content: [{ type: 'text', text: 'go' }], toolCalls: [] };
  const thinking: Message = { role: 'assistant', content: [{ type: 'think', think: 'thought', encrypted: 'signature-fixture' }], toolCalls: [] };
  const prefill: Message = { role: 'assistant', content: [{ type: 'text', text: 'partial answer' }], toolCalls: [] };
  const toolCall: Message = { role: 'assistant', content: [], toolCalls: [{ type: 'function', id: 'call-fixture', name: 'Read', arguments: '{}' }] };
  const toolResult: Message = { role: 'tool', content: [{ type: 'text', text: 'result' }], toolCallId: 'call-fixture', toolCalls: [] };

  it.each(['claude-sonnet-4-5', 'gemini-4-carbon'])('keeps selected schemas and extension updates after tool results without changing system blocks: %s', async (model) => {
    type Body = { system: unknown; messages: Array<{ role: string; content: Array<{ type: string; text?: string; tool_use_id?: string }> }> };
    const sent: Body[] = [];
    const provider = new AnthropicChatProvider({
      model, apiKey: 'YOUR_API_KEY', stream: false, defaultMaxTokens: 1024,
      clientFactory: () => new Anthropic({ apiKey: 'YOUR_API_KEY', maxRetries: 0,
        fetch: async (input, init) => {
          sent.push(JSON.parse(await new Request(input, init).text()));
          return new Response(JSON.stringify(anthropicMessageResponse()), { headers: { 'content-type': 'application/json' } });
        },
      }),
    });
    const before = [user, prefill, user];
    await drain(await provider.generate('stable system', [], before));
    const schemas: Message = { role: 'system', content: [], toolCalls: [], tools: [
      { name: 'plugin__records__read', description: 'Read a record', parameters: { type: 'object' } },
    ] };
    const after = [...before, { ...toolCall, toolCalls: [{ ...toolCall.toolCalls[0]!, name: 'SelectTools' }] }, toolResult, schemas,
      { role: 'user' as const, content: [{ type: 'text' as const, text: '<system-reminder>Updated extension state</system-reminder>' }], toolCalls: [] }];
    await drain(await provider.generate('stable system', [], [...projectDynamicToolSchemas(after, 'anthropic', false)]));
    expect(JSON.stringify(sent[1]?.system)).toBe(JSON.stringify(sent[0]?.system));
    expect(JSON.stringify(sent[1]?.system)).not.toContain('dynamic_tool_schemas');
    expect(JSON.stringify(sent[1]?.messages.slice(0, 2))).toBe(JSON.stringify(sent[0]?.messages.slice(0, 2)));
    expect(sent[1]?.messages.map((message) => message.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user']);
    expect(sent[1]?.messages.at(-1)?.content.map((part) => part.type)).toEqual(['tool_result', 'text', 'text']);
    expect(sent[1]?.messages.at(-1)?.content[0]?.tool_use_id).toBe('call-fixture');
    expect(sent[1]?.messages.at(-1)?.content[1]?.text).toBe(`<dynamic_tool_schemas>${JSON.stringify(schemas.tools)}</dynamic_tool_schemas>`);
    expect(sent[1]?.messages.at(-1)?.content[2]?.text).toBe('<system-reminder>Updated extension state</system-reminder>');
    expect(schemas.content).toEqual([]);
  });

  it.each(['claude-sonnet-4-5', 'gemini-4-carbon', 'gemini/gemini-4-argon', 'GeMiNi-4-hydrogen', 'opaque-gemini'])('merges tool results and following steering into one user turn: %s', async (model) => {
    let sent: { messages: Array<{ role: string; content: Array<{ type: string; text?: string }> }> } | undefined;
    const provider = new AnthropicChatProvider({
      model, pricingModel: model === 'opaque-gemini' ? 'google/gemini-4-carbon' : undefined,
      apiKey: 'YOUR_API_KEY', stream: false,
      clientFactory: () => new Anthropic({ apiKey: 'YOUR_API_KEY', maxRetries: 0,
        fetch: async (input, init) => {
          sent = JSON.parse(await new Request(input, init).text());
          return new Response(JSON.stringify(anthropicMessageResponse()), { status: 200, headers: { 'content-type': 'application/json' } });
        },
      }),
    });
    const history: Message[] = [user, {
      ...toolCall, toolCalls: [...toolCall.toolCalls, { type: 'function', id: 'call-second', name: 'Read', arguments: '{}' }],
    }, toolResult, { ...toolResult, toolCallId: 'call-second' },
    { role: 'user', content: [{ type: 'text', text: 'steered user message' }], toolCalls: [] },
    { role: 'system', content: [{ type: 'text', text: 'model steering' }], toolCalls: [] }];
    await drain(await provider.generate('', [], history, { maxCompletionTokens: 1024 }));
    expect(sent?.messages.map(message => message.role)).toEqual(['user', 'assistant', 'user']);
    expect(sent?.messages[2]?.content.map(part => part.type)).toEqual(['tool_result', 'tool_result', 'text', 'text']);
    expect(sent?.messages.at(-1)?.content.filter(part => part.type === 'text').map(part => part.text)).toEqual(['steered user message', '<system>model steering</system>']);
  });

  it.each([
    { shape: 'thinking-only assistant', history: [user, thinking], roles: ['user', 'assistant'], tailTypes: ['thinking'] },
    { shape: 'nonempty assistant prefill', history: [user, prefill], roles: ['user', 'assistant'], tailTypes: ['text'] },
    { shape: 'empty trailing user', history: [user, prefill, { role: 'user', content: [], toolCalls: [] }], roles: ['user', 'assistant', 'user'], tailTypes: [] },
    { shape: 'normal tool result', history: [user, toolCall, toolResult], roles: ['user', 'assistant', 'user'], tailTypes: ['tool_result'] },
  ] satisfies Array<{ shape: string; history: Message[]; roles: string[]; tailTypes: string[] }>)('serializes $shape without rewriting its role', async ({ history, roles, tailTypes }) => {
    let sent: { messages: Array<{ role: string; content: Array<{ type: string; tool_use_id?: string }> }> } | undefined;
    const provider = new AnthropicChatProvider({
      model: 'gemini-3.8-flash', apiKey: 'YOUR_API_KEY', stream: false,
      clientFactory: () => new Anthropic({
        apiKey: 'YOUR_API_KEY', maxRetries: 0,
        fetch: async (input, init) => {
          sent = JSON.parse(await new Request(input, init).text()) as { messages: Array<{ role: string; content: Array<{ type: string; tool_use_id?: string }> }> };
          return new Response(JSON.stringify(anthropicMessageResponse()), { status: 200, headers: { 'content-type': 'application/json' } });
        },
      }),
    });
    await drain(await provider.generate('', [], structuredClone(history), { maxCompletionTokens: 1024 }));
    expect(sent?.messages.map((message) => message.role)).toEqual(roles);
    expect(sent?.messages.at(-1)?.content.map((part) => part.type)).toEqual(tailTypes);
    if (tailTypes[0] === 'tool_result') expect(sent?.messages.at(-1)?.content[0]?.tool_use_id).toBe('call-fixture');
    expect(history[0]).toEqual(user);
  });
});

describe('Anthropic thinking keep (context-management overlay)', () => {
  it('overlays the clear-thinking edit and forces the beta endpoint when keep is set', async () => {
    const provider = new AnthropicChatProvider({
      model: 'claude-opus-4-6',
      apiKey: 'sk-probe',
      stream: false,
    });

    const { params, via } = await captureAnthropicBody(provider, {
      thinking: { effort: 'high', keep: 'all' },
    });

    expect(via).toBe('beta');
    expect(params['context_management']).toEqual({
      edits: [{ type: 'clear_thinking_20251015', keep: 'all' }],
    });
    expect(params['betas']).toContain('context-management-2025-06-27');
  });

  it('never duplicates the edit or the beta across turns on the same provider', async () => {
    const provider = new AnthropicChatProvider({
      model: 'claude-opus-4-6',
      apiKey: 'sk-probe',
      stream: false,
    });
    const keepAll: GenerateOptions = { thinking: { effort: 'high', keep: 'all' } };

    const first = await captureAnthropicBody(provider, keepAll);
    const second = await captureAnthropicBody(provider, keepAll);

    for (const { params } of [first, second]) {
      const edits = (params['context_management'] as { edits: unknown[] }).edits;
      expect(edits).toEqual([{ type: 'clear_thinking_20251015', keep: 'all' }]);
      const betas = params['betas'] as string[];
      expect(betas.filter((beta) => beta === 'context-management-2025-06-27')).toHaveLength(1);
    }
  });

  it('sends no context-management and stays on the standard endpoint without keep', async () => {
    const provider = new AnthropicChatProvider({
      model: 'claude-opus-4-6',
      apiKey: 'sk-probe',
      stream: false,
    });

    const { params, via } = await captureAnthropicBody(provider, {
      thinking: { effort: 'high' },
    });

    expect(via).toBe('standard');
    expect(params).not.toHaveProperty('context_management');
    expect(params).not.toHaveProperty('betas');
  });
});

describe('model generation wire consistency', () => {
  it('sends typed service tier ahead of raw conflicts in Chat and Responses', async () => {
    const options: GenerateOptions = { serviceTier: 'priority', requestParams: { service_tier: 'flex', extra_field: true } };
    const chat = await captureOpenAIBody(new OpenAILegacyChatProvider({ model: 'example-model', apiKey: 'fixture-key' }), options);
    const responses = await captureResponsesBody(new OpenAIResponsesChatProvider({ model: 'example-model', apiKey: 'fixture-key' }), options);
    expect(chat['service_tier']).toBe('priority');
    expect(responses['service_tier']).toBe('priority');
    expect(chat['extra_field']).toBe(true);
  });

  it.each([1025, 8192, 64000])('fits budget thinking strictly beneath the final %s-token cap', async (cap) => {
    const provider = new AnthropicChatProvider({ model: 'claude-sonnet-4-5', apiKey: 'fixture-key', stream: false, adaptiveThinking: false });
    const { params } = await captureAnthropicBody(provider, { thinking: { effort: 'high' }, maxCompletionTokens: cap });
    expect(params['max_tokens']).toBe(cap);
    expect(params['thinking']).toEqual({ type: 'enabled', budget_tokens: Math.min(32000, cap - 1) });
    const remaining = await captureAnthropicBody(provider, { thinking: { effort: 'high' }, maxCompletionTokens: 8192, maxContextTokens: 10000, usedContextTokens: 8000 });
    expect(remaining.params['max_tokens']).toBe(2000);
    expect(remaining.params['thinking']).toEqual({ type: 'enabled', budget_tokens: 1999 });
  });

  it.each([1, 1024])('rejects an impossible budget at cap %s rather than raising the user cap', async (cap) => {
    const provider = new AnthropicChatProvider({ model: 'claude-sonnet-4-5', apiKey: 'fixture-key', stream: false, adaptiveThinking: false });
    await expect(provider.generate('', [], [], { thinking: { effort: 'high' }, maxCompletionTokens: cap })).rejects.toThrow('requires max_tokens greater than 1024');
  });

  it('keeps legal adaptive, off and Kimi hook semantics outside budget coordination', async () => {
    const adaptive = new AnthropicChatProvider({ model: 'claude-opus-4-6', apiKey: 'fixture-key', stream: false });
    const off = new AnthropicChatProvider({ model: 'claude-sonnet-4-5', apiKey: 'fixture-key', stream: false, adaptiveThinking: false });
    const kimi = registry.createChatProvider({ protocol: 'anthropic', providerType: 'kimi', modelName: 'kimi-k2', apiKey: 'fixture-key' });
    expect((await captureAnthropicBody(adaptive, { thinking: { effort: 'high' }, maxCompletionTokens: 1024 })).params['thinking']).toEqual({ type: 'adaptive', display: 'summarized' });
    expect((await captureAnthropicBody(off, { thinking: { effort: 'off' }, maxCompletionTokens: 1024 })).params['thinking']).toEqual({ type: 'disabled' });
    expect((await captureAnthropicBody(kimi, { thinking: { effort: 'high' }, maxCompletionTokens: 1024 })).params['thinking']).toEqual({ type: 'enabled' });
  });
});

describe('Anthropic max-tokens profile', () => {
  it('returns per-version Messages-API caps for known Claude models', () => {
    expect(resolveDefaultMaxTokens('claude-fable-5')).toBe(128000);
    expect(resolveDefaultMaxTokens('claude-opus-4-8')).toBe(128000);
    expect(resolveDefaultMaxTokens('claude-opus-4-7')).toBe(128000);
    expect(resolveDefaultMaxTokens('claude-opus-4-6')).toBe(128000);
    expect(resolveDefaultMaxTokens('claude-opus-4-5-20251101')).toBe(64000);
    expect(resolveDefaultMaxTokens('claude-sonnet-4-6')).toBe(128000);
    expect(resolveDefaultMaxTokens('claude-haiku-4-5')).toBe(64000);
  });

  it('matches dotted version separators', () => {
    expect(resolveDefaultMaxTokens('claude-opus-4.8')).toBe(128000);
    expect(resolveDefaultMaxTokens('claude-opus-4.7')).toBe(128000);
    expect(resolveDefaultMaxTokens('claude-sonnet-4.6')).toBe(128000);
  });

  it('falls back to the nearest lower catalogued minor for unknown minors', () => {
    expect(resolveDefaultMaxTokens('claude-opus-4-9')).toBe(128000);
    expect(resolveDefaultMaxTokens('claude-opus-4-10')).toBe(128000);
    expect(resolveDefaultMaxTokens('claude-sonnet-4-9')).toBe(128000);
    expect(resolveDefaultMaxTokens('claude-haiku-4-9')).toBe(64000);
    expect(resolveDefaultMaxTokens('claude-opus-4-3')).toBe(32000);
  });

  it('honors a lower override, clamps an override above the ceiling, and defaults unknown models to 128000', () => {
    expect(resolveDefaultMaxTokens('claude-opus-4-7', 200)).toBe(200);
    expect(resolveDefaultMaxTokens('claude-opus-4-7', 999999)).toBe(128000);
    expect(resolveDefaultMaxTokens('unknown-model', 12345)).toBe(12345);
    expect(resolveDefaultMaxTokens('totally-unknown-model')).toBe(128000);
  });

  it('sends the profile default as max_tokens when no explicit defaultMaxTokens is set', async () => {
    const provider = new AnthropicChatProvider({
      model: 'claude-opus-4-7',
      apiKey: 'sk-probe',
      stream: false,
    });

    const { params } = await captureAnthropicBody(provider);

    expect(params['max_tokens']).toBe(128000);
  });

  it('sends an explicit defaultMaxTokens unclamped, even above the model ceiling', async () => {
    const provider = new AnthropicChatProvider({
      model: 'claude-opus-4-7',
      apiKey: 'sk-probe',
      stream: false,
      defaultMaxTokens: 999999,
    });

    const { params } = await captureAnthropicBody(provider);

    expect(params['max_tokens']).toBe(999999);
  });

  it('clamps the per-turn budget against the model ceiling', async () => {
    const provider = new AnthropicChatProvider({
      model: 'claude-opus-4-7',
      apiKey: 'sk-probe',
      stream: false,
    });

    const within = await captureAnthropicBody(provider, { maxCompletionTokens: 5000 });
    expect(within.params['max_tokens']).toBe(5000);
    const above = await captureAnthropicBody(provider, { maxCompletionTokens: 999999 });
    expect(above.params['max_tokens']).toBe(128000);
  });

  it('applies a profile and remaining-context cap beneath an explicit constructor default', async () => {
    const provider = new AnthropicChatProvider({
      model: 'claude-opus-4-7',
      apiKey: 'sk-probe',
      stream: false,
      defaultMaxTokens: 999999,
    });

    const { params } = await captureAnthropicBody(provider, { maxCompletionTokens: 12000, maxContextTokens: 20000, usedContextTokens: 12000 });

    expect(params['max_tokens']).toBe(8000);
    const profile = await captureAnthropicBody(provider, { maxCompletionTokens: 5000 });
    expect(profile.params['max_tokens']).toBe(5000);
  });
});

describe('OpenAI reasoning_effort path (issue #1616)', () => {
  it('auto-enables reasoning_effort=medium from think-part history when no withThinking hook exists', async () => {
    const provider = new OpenAILegacyChatProvider({
      model: 'gpt-4.1',
      apiKey: 'sk-probe',
      stream: false,
    });

    const body = await captureOpenAIBody(provider, undefined, THINK_HISTORY);

    expect(body['reasoning_effort']).toBe('medium');
  });

  it('maps an explicit concrete effort to reasoning_effort', async () => {
    const provider = new OpenAILegacyChatProvider({
      model: 'gpt-4.1',
      apiKey: 'sk-probe',
      stream: false,
    });

    const body = await captureOpenAIBody(provider, { thinking: { effort: 'high' } });

    expect(body['reasoning_effort']).toBe('high');
  });

  it('suppresses the auto-enable on an explicit off, even with think-part history', async () => {
    const provider = new OpenAILegacyChatProvider({
      model: 'gpt-4.1',
      apiKey: 'sk-probe',
      stream: false,
    });

    const body = await captureOpenAIBody(provider, { thinking: { effort: 'off' } }, THINK_HISTORY);

    expect(body).not.toHaveProperty('reasoning_effort');
  });

  it('encodes an explicit off as the configured offEffort for models that reason by default', async () => {
    const provider = new OpenAILegacyChatProvider({
      model: 'grok-4',
      apiKey: 'sk-probe',
      stream: false,
      offEffort: 'none',
    });

    const body = await captureOpenAIBody(provider, { thinking: { effort: 'off' } }, THINK_HISTORY);

    expect(body['reasoning_effort']).toBe('none');
  });

  it('encodes an explicit off as the configured offEffort on the Responses wire', async () => {
    const provider = new OpenAIResponsesChatProvider({
      model: 'grok-4',
      apiKey: 'sk-probe',
      offEffort: 'none',
    });

    const body = await captureResponsesBody(provider, { thinking: { effort: 'off' } });

    expect(body['reasoning']).toEqual({ effort: 'none', summary: 'auto' });
  });

  it('maps the local persistent tier to the Responses wire effort disabled', async () => {
    const provider = new OpenAIResponsesChatProvider({
      model: 'gpt-5.5',
      apiKey: 'sk-probe',
    });

    const body = await captureResponsesBody(provider, { thinking: { effort: 'persistent' } });

    expect(body['reasoning']).toEqual({ effort: 'disabled', summary: 'auto' });
  });

  it.each(['xhigh', 'ultra', 'none'] as const)('passes the %s effort through verbatim on the Responses wire', async effort => {
    const provider = new OpenAIResponsesChatProvider({
      model: 'gpt-5.5',
      apiKey: 'sk-probe',
    });

    const body = await captureResponsesBody(provider, { thinking: { effort } });

    expect(body['reasoning']).toEqual({ effort, summary: 'auto' });
  });

  it('disables the auto-enable entirely once a withThinking hook exists (load-bearing)', async () => {
    const provider = new OpenAILegacyChatProvider({
      model: 'gpt-4.1',
      apiKey: 'sk-probe',
      stream: false,
      hooks: { withThinking: () => undefined },
    });

    const scanned = await captureOpenAIBody(provider, undefined, THINK_HISTORY);
    expect(scanned).not.toHaveProperty('reasoning_effort');

    const explicit = await captureOpenAIBody(provider, { thinking: { effort: 'low' } });
    expect(explicit['reasoning_effort']).toBe('low');
  });
});

describe('gateway draining over real HTTP', () => {
  it.each(['anthropic', 'openai', 'openai_responses', 'google-genai'] as const)('keeps the exponential delay floor after a 503 on %s', async protocol => {
    let requests = 0;
    const server = createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        requests++;
        response.writeHead(503, { 'content-type': 'application/json', 'retry-after': '1' });
        response.end('{"error":"server_draining"}');
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('Missing fixture address');
    const options = { model: 'fixture-model', apiKey: 'YOUR_API_KEY', baseUrl: `http://127.0.0.1:${address.port}/v1` };
    const provider = protocol === 'anthropic' ? new AnthropicChatProvider(options)
      : protocol === 'openai' ? new OpenAILegacyChatProvider(options)
        : protocol === 'openai_responses' ? new OpenAIResponsesChatProvider(options) : new GoogleGenAIChatProvider(options);
    try {
      const failure = await provider.generate('', [], PROBE_HISTORY).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(APIStatusError);
      expect(failure).toHaveProperty('statusCode', 503);
      if (protocol !== 'google-genai') expect(failure).toHaveProperty('retryAfterMs', 1_000);
      expect(isRetryableGenerateError(failure)).toBe(true);
      const delays = [0, 1, 2, 3].map(attempt => resolveRetryDelay(failure, attempt));
      expect(delays.reduce((total, delay) => total + delay, 0)).toBeGreaterThanOrEqual(30_000);
      expect(delays.reduce((total, delay) => total + delay, 0)).toBeLessThanOrEqual(37_500);
      expect(requests).toBe(1);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

describe('429 wire behavior over real HTTP (no hidden SDK retry)', () => {
  async function with429Server(
    body: Record<string, unknown>,
    run: (port: number, requestCount: () => number) => Promise<void>,
  ): Promise<void> {
    let count = 0;
    const server = createServer((_req, res) => {
      count += 1;
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '5' });
      res.end(JSON.stringify(body));
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    try {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        throw new Error('server has no address');
      }
      await run(address.port, () => count);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  }

  it.each([
    {
      protocol: 'openai',
      modelName: 'gpt-4o',
      baseUrlPath: '/v1',
      body: { error: { message: 'slow down', type: 'rate_limit_error' } },
    },
    {
      protocol: 'openai_responses',
      modelName: 'gpt-5',
      baseUrlPath: '/v1',
      body: { error: { message: 'slow down', type: 'rate_limit_error' } },
    },
    {
      protocol: 'anthropic',
      modelName: 'claude-opus-4-6',
      baseUrlPath: '',
      body: { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } },
    },
    {
      protocol: 'google-genai',
      modelName: 'gemini-2.5-flash',
      baseUrlPath: '',
      body: {
        error: {
          code: 429,
          message: 'Resource exhausted',
          status: 'RESOURCE_EXHAUSTED',
          details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '5s' }],
        },
      },
    },
  ] as const)(
    'the first 429 reaches the caller after exactly one request with the 5s server delay ($protocol)',
    async ({ protocol, modelName, baseUrlPath, body }) => {
      await with429Server(body, async (port, requestCount) => {
        const provider = registry.createChatProvider({
          protocol,
          modelName,
          apiKey: 'sk-probe',
          baseUrl: `http://127.0.0.1:${String(port)}${baseUrlPath}`,
        });
        const rejected: unknown = await provider.generate('sys', [], PROBE_HISTORY).then(
          () => {
            throw new Error('expected generate to reject');
          },
          (error: unknown) => error,
        );
        expect(rejected).toBeInstanceOf(APIProviderRateLimitError);
        expect((rejected as APIStatusError).retryAfterMs).toBe(5000);
        expect(requestCount()).toBe(1);
      });
    },
  );
});

describe('provider-aware accepted image mimes', () => {
  const HEIC_BYTES = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63]);
  const historyWith = (url: string): Message[] => [
    {
      role: 'user',
      content: [{ type: 'image_url', imageUrl: { url } }],
      toolCalls: [],
    },
  ];

  it('lowers a HEIC image for a Kimi model over the Anthropic protocol', async () => {
    const url = `data:image/heic;base64,${HEIC_BYTES.toString('base64')}`;
    const provider = registry.createChatProvider({
      protocol: 'anthropic',
      providerType: 'kimi',
      modelName: 'kimi-k2',
      apiKey: 'sk-probe',
      baseUrl: 'https://api.example.test',
    });
    const request = await captureRejectedFetch(() => provider.generate('sys', [], historyWith(url)));
    const body = await request.clone().json() as { messages: Array<{ content: Array<Record<string, unknown>> }> };

    expect(body.messages[0]!.content[0]).toMatchObject({
      type: 'image',
      source: { type: 'base64', data: HEIC_BYTES.toString('base64'), media_type: 'image/heic' },
    });
  });

  it('still rejects that image for a vendor that only takes the baseline formats', async () => {
    const url = `data:image/heic;base64,${HEIC_BYTES.toString('base64')}`;
    const provider = registry.createChatProvider({
      protocol: 'anthropic',
      providerType: 'header-vendor',
      modelName: 'plain-model',
      apiKey: 'sk-probe',
      baseUrl: 'https://api.example.test',
    });

    await expect(
      provider.generate('sys', [], historyWith(url)),
    ).rejects.toThrow(/Unsupported media type for base64 image: image\/heic/);
  });

  it.each(['anthropic', 'openai', 'openai_responses', 'google-genai'] as const)(
    'serializes only the compressed image payload to %s, never the immutable originalFileId reference',
    async (protocol) => {
      const compressed = Buffer.from('compressed-bytes');
      const url = `data:image/png;base64,${compressed.toString('base64')}`;
      const history: Message[] = [
        {
          role: 'user',
          content: [{
            type: 'image_url',
            imageUrl: { url, originalFileId: `blobref:main:${'a'.repeat(64)}`, mimeType: 'image/png' },
          }],
          toolCalls: [],
        },
      ];
      const options = { model: 'fixture-model', apiKey: 'YOUR_API_KEY', baseUrl: 'https://example.test/v1' };
      const provider = protocol === 'anthropic' ? new AnthropicChatProvider(options)
        : protocol === 'openai' ? new OpenAILegacyChatProvider(options)
        : protocol === 'openai_responses' ? new OpenAIResponsesChatProvider(options) : new GoogleGenAIChatProvider(options);
      const request = await captureRejectedFetch(() => provider.generate('sys', [], history));
      const raw = await request.clone().text();
      expect(raw).not.toContain('originalFileId');
      expect(raw).not.toContain('blobref');
      expect(raw).toContain(compressed.toString('base64'));
    },
  );
});

describe('Anthropic audio_url passthrough and audioIn capability gating', () => {
  const SAMPLE_B64 = Buffer.from('RIFF\u0004\u0000\u0000\u0000WAVE').toString('base64');
  const AUDIO_HISTORY = (url: string): Message[] => [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Listen to this.' },
        { type: 'audio_url', audioUrl: { url } },
      ],
      toolCalls: [],
    },
    {
      role: 'assistant',
      content: [],
      toolCalls: [{ type: 'function', id: 'toolu_audio_1', name: 'ReadMediaFile', arguments: '{}' }],
    },
    {
      role: 'tool',
      toolCallId: 'toolu_audio_1',
      content: [
        { type: 'text', text: 'Loaded audio.' },
        { type: 'audio_url', audioUrl: { url } },
      ],
      toolCalls: [],
    },
  ];

  it('converts audio_url in both user messages and tool_result blocks when audioIn is enabled via capabilities', async () => {
    const url = `data:audio/mpeg;base64,${SAMPLE_B64}`;
    const provider = registry.createChatProvider({
      protocol: 'anthropic',
      providerType: 'anthropic',
      modelName: 'gemini-4-neon',
      apiKey: 'sk-probe',
      baseUrl: 'https://api.example.test',
      capabilities: {
        image_in: true,
        video_in: true,
        audio_in: true,
        thinking: true,
        tool_use: true,
        max_context_tokens: 1_000_000,
      },
    });
    const request = await captureRejectedFetch(() => provider.generate('sys', [], AUDIO_HISTORY(url)));
    const body = await request.clone().json() as {
      messages: Array<{ content: Array<Record<string, unknown>> }>;
    };

    expect(body.messages[0]!.content).toEqual([
      { type: 'text', text: 'Listen to this.' },
      { type: 'audio', source: { type: 'base64', media_type: 'audio/mpeg', data: SAMPLE_B64 } },
    ]);
    expect(body.messages[2]!.content[0]).toMatchObject({
      type: 'tool_result',
      tool_use_id: 'toolu_audio_1',
      content: [
        { type: 'text', text: 'Loaded audio.' },
        { type: 'audio', source: { type: 'base64', media_type: 'audio/mpeg', data: SAMPLE_B64 } },
      ],
    });
  });

  it('converts remote audio URLs to url source blocks when audioIn is true', async () => {
    const remoteUrl = 'https://example.test/sample.mp3';
    const provider = new AnthropicChatProvider({
      model: 'gemini-4-neon',
      apiKey: 'sk-probe',
      baseUrl: 'https://api.example.test',
      audioIn: true,
    });
    const request = await captureRejectedFetch(() => provider.generate('sys', [], AUDIO_HISTORY(remoteUrl)));
    const body = await request.clone().json() as {
      messages: Array<{ content: Array<Record<string, unknown>> }>;
    };

    expect(body.messages[0]!.content[1]).toEqual({
      type: 'audio',
      source: { type: 'url', url: remoteUrl },
    });
    expect(body.messages[2]!.content[0]).toMatchObject({
      type: 'tool_result',
      content: [
        { type: 'text', text: 'Loaded audio.' },
        { type: 'audio', source: { type: 'url', url: remoteUrl } },
      ],
    });
  });

  it.each([
    ['audio/mpeg', 'audio/mpeg'],
    ['audio/wav', 'audio/wav'],
    ['audio/mp4', 'audio/mp4'],
    ['audio/ogg', 'audio/ogg'],
    ['audio/flac', 'audio/flac'],
    ['audio/aac', 'audio/aac'],
    ['audio/opus', 'audio/opus'],
    ['audio/webm', 'audio/webm'],
    ['audio/x-ms-wma', 'audio/x-ms-wma'],
    ['audio/x-wav', 'audio/wav'],
    ['audio/wave', 'audio/wav'],
    ['audio/mp3', 'audio/mpeg'],
    ['audio/x-m4a', 'audio/mp4'],
    ['audio/ogg;codecs=opus', 'audio/ogg'],
  ])('accepts %s and normalizes media_type to %s when audioIn is true', async (inputMime, expectedMime) => {
    const provider = new AnthropicChatProvider({
      model: 'gemini-4-neon',
      apiKey: 'sk-probe',
      baseUrl: 'https://api.example.test',
      audioIn: true,
    });
    const request = await captureRejectedFetch(() => provider.generate('sys', [], [
      {
        role: 'user',
        content: [{ type: 'audio_url', audioUrl: { url: `data:${inputMime};base64,${SAMPLE_B64}` } }],
        toolCalls: [],
      },
    ]));
    const body = await request.clone().json() as {
      messages: Array<{ content: Array<Record<string, unknown>> }>;
    };

    expect(body.messages[0]!.content[0]).toEqual({
      type: 'audio',
      source: { type: 'base64', media_type: expectedMime, data: SAMPLE_B64 },
    });
  });

  it.each([
    { label: 'audioIn explicitly false', audioIn: false as boolean | undefined },
    { label: 'audioIn omitted (default for official claude models)', audioIn: undefined as boolean | undefined },
  ])('degrades audio_url to omitted placeholder in user and tool_result blocks when $label', async ({ audioIn }) => {
    const url = `data:audio/wav;base64,${SAMPLE_B64}`;
    const provider = registry.createChatProvider({
      protocol: 'anthropic',
      providerType: 'anthropic',
      modelName: 'claude-sonnet-4-6',
      apiKey: 'sk-probe',
      baseUrl: 'https://api.example.test',
      capabilities: audioIn === undefined
        ? undefined
        : {
            image_in: true,
            video_in: false,
            audio_in: audioIn,
            thinking: true,
            tool_use: true,
            max_context_tokens: 200_000,
          },
    });
    const request = await captureRejectedFetch(() => provider.generate('sys', [], [
      {
        role: 'user',
        content: [
          { type: 'audio_url', audioUrl: { url } },
          { type: 'audio_url', audioUrl: { url } },
        ],
        toolCalls: [],
      },
      {
        role: 'assistant',
        content: [],
        toolCalls: [{ type: 'function', id: 'toolu_audio_2', name: 'ReadMediaFile', arguments: '{}' }],
      },
      {
        role: 'tool',
        toolCallId: 'toolu_audio_2',
        content: [
          { type: 'audio_url', audioUrl: { url } },
          { type: 'audio_url', audioUrl: { url } },
        ],
        toolCalls: [],
      },
    ]));
    const body = await request.clone().json() as {
      messages: Array<{ content: Array<Record<string, unknown>> }>;
    };

    expect(body.messages[0]!.content).toEqual([
      { type: 'text', text: '(audio omitted: not supported by this provider)' },
    ]);
    expect(body.messages[2]!.content[0]).toMatchObject({
      type: 'tool_result',
      tool_use_id: 'toolu_audio_2',
      content: [{ type: 'text', text: '(audio omitted: not supported by this provider)' }],
    });
  });

  it('rejects malformed data URLs and unsupported audio MIME types when audioIn is true', async () => {
    const provider = new AnthropicChatProvider({
      model: 'gemini-4-neon',
      apiKey: 'sk-probe',
      baseUrl: 'https://api.example.test',
      audioIn: true,
    });

    await expect(
      provider.generate('sys', [], [
        { role: 'user', content: [{ type: 'audio_url', audioUrl: { url: 'data:audio/wav,not-base64' } }], toolCalls: [] },
      ]),
    ).rejects.toThrow(/Invalid data URL for audio/);

    await expect(
      provider.generate('sys', [], [
        { role: 'user', content: [{ type: 'audio_url', audioUrl: { url: `data:audio/silk;base64,${SAMPLE_B64}` } }], toolCalls: [] },
      ]),
    ).rejects.toThrow(/Unsupported media type for base64 audio: audio\/silk/);
  });

  it('forwards model.capabilities.audio_in from ModelRequesterImpl into AnthropicChatProvider', async () => {
    const url = `data:audio/mpeg;base64,${SAMPLE_B64}`;
    const runFor = async (audioIn: boolean) => {
      const requester = new ModelRequesterImpl(
        {
          id: audioIn ? 'audio-anthropic' : 'plain-anthropic',
          name: audioIn ? 'gemini-4-neon' : 'claude-sonnet-4-6',
          aliases: [],
          protocol: 'anthropic',
          providerType: 'anthropic',
          providerName: 'example-provider',
          baseUrl: 'https://api.example.test',
          headers: {},
          capabilities: {
            image_in: true,
            video_in: audioIn,
            audio_in: audioIn,
            thinking: true,
            tool_use: true,
            max_context_tokens: 200_000,
          },
          maxContextSize: 200_000,
          alwaysThinking: false,
          imagePolicy: {
            acceptedTypes: providerImagePolicy('anthropic').acceptedMimes,
            convertUnsupported: 'off',
          },
          authProvider: {
            canRefresh: false,
            getAuth: async () => ({ apiKey: 'sk-probe' }),
          },
        },
        registry,
      );
      const request = await captureRejectedFetch(async () => {
        for await (const event of requester.request(
          { systemPrompt: 'sys', tools: [], messages: AUDIO_HISTORY(url) },
          undefined,
          { attribution: { logicalRequestId: 'audio-probe', purpose: 'connectivity_probe', waitBudget: { waitedMs: 0 } } },
        )) {
          void event;
        }
      });
      return await request.clone().json() as {
        messages: Array<{ content: Array<Record<string, unknown>> }>;
      };
    };

    const enabledBody = await runFor(true);
    expect(enabledBody.messages[0]!.content[1]).toEqual({
      type: 'audio',
      source: { type: 'base64', media_type: 'audio/mpeg', data: SAMPLE_B64 },
    });
    expect(enabledBody.messages[2]!.content[0]).toMatchObject({
      type: 'tool_result',
      content: [
        { type: 'text', text: 'Loaded audio.' },
        { type: 'audio', source: { type: 'base64', media_type: 'audio/mpeg', data: SAMPLE_B64 } },
      ],
    });

    const disabledBody = await runFor(false);
    expect(disabledBody.messages[0]!.content[1]).toEqual({
      type: 'text',
      text: '(audio omitted: not supported by this provider)',
    });
    expect(disabledBody.messages[2]!.content[0]).toMatchObject({
      type: 'tool_result',
      content: [
        { type: 'text', text: 'Loaded audio.' },
        { type: 'text', text: '(audio omitted: not supported by this provider)' },
      ],
    });
  });
});

describe('outbound transport', () => {
  const destination = 'https://api.example.test/v1';
  const auth = { apiKey: 'sk-configured' };

  it.each(['openai', 'openai_responses', 'anthropic'] as const)(
    'checks the final SDK request URL and disables redirects for %s', async (protocol) => {
      const request = await captureRejectedFetch(() => {
        const provider = registry.createChatProvider({
          protocol, modelName: 'fixture-model', baseUrl: destination,
        });
        return provider.generate('', [], PROBE_HISTORY, { auth });
      });
      expect(request.url).toMatch(/^https:\/\/api\.example\.test\/v1\//);
      expect(request.redirect).toBe('error');
      expect(request.headers.get('authorization') ?? request.headers.get('x-api-key'))
        .toContain('sk-configured');
    },
  );

  it('does not follow an actual HTTP redirect carrying the configured key', async () => {
    let redirectedCount = 0;
    const redirected = createServer((_req, res) => {
      redirectedCount += 1;
      res.writeHead(204);
      res.end();
    });
    await new Promise<void>((resolve) => redirected.listen(0, '127.0.0.1', resolve));
    const redirectPort = (redirected.address() as { port: number }).port;
    let sourceKey: string | undefined;
    const origin = createServer((req, res) => {
      sourceKey = req.headers.authorization;
      res.writeHead(302, { Location: `http://127.0.0.1:${redirectPort}/stolen` });
      res.end();
    });
    try {
      await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', resolve));
      const source = `http://127.0.0.1:${(origin.address() as { port: number }).port}/v1`;
      await expect(requestIdentityFetch(`${source}/models`, {
        headers: { Authorization: `Bearer ${auth.apiKey}` },
      })).rejects.toThrow();
      expect(sourceKey).toBe('Bearer sk-configured');
      expect(redirectedCount).toBe(0);
    } finally {
      await Promise.all([origin, redirected].map(async (server) => {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }));
    }
  });

  it('uses the configured key for Kimi video upload', async () => {
    const files = new KimiFiles({ baseUrl: destination });
    const request = await captureRejectedFetch(() => files.uploadVideo({
      mimeType: 'video/mp4', data: new Uint8Array([0, 0, 0, 0]), filename: 'sample.mp4',
    }, { auth }));
    expect(request.url).toMatch(/^https:\/\/api\.example\.test\/v1\//);
    expect(request.redirect).toBe('error');
  });
});


function finalizedResponse(output: OpenAIResponse['output'], status: OpenAIResponse['status']): OpenAIResponse {
  return {
    id: 'resp_finalized', created_at: 1, object: 'response', model: 'gpt-5', output, output_text: '', status,
    error: null, incomplete_details: null, instructions: null, metadata: null, access_programs: null,
    parallel_tool_calls: true, temperature: null, top_p: null, tool_choice: 'auto', tools: [],
    usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
  };
}

function finalizedTextEvents(texts: string[][], mode: 'prefilled' | 'delta' | 'mixed'): ResponseStreamEvent[] {
  const events: ResponseStreamEvent[] = [{ type: 'response.created', sequence_number: 0, response: finalizedResponse([], 'in_progress') }];
  const output: ResponseOutputMessage[] = [];
  for (const [output_index, values] of texts.entries()) {
    const item_id = `msg_finalized_${output_index}`;
    const content: ResponseOutputText[] = values.map(text => ({ type: 'output_text', text, annotations: [], logprobs: [] }));
    const item: ResponseOutputMessage = { id: item_id, type: 'message', role: 'assistant', status: 'completed', content };
    output.push(item);
    events.push({ type: 'response.output_item.added', sequence_number: 0, output_index, item: { ...item, status: 'in_progress', content: [] } });
    for (const [content_index, part] of content.entries()) {
      const initial = mode === 'prefilled' ? part.text : mode === 'mixed' ? part.text.slice(0, 2) : '';
      events.push({ type: 'response.content_part.added', sequence_number: 0, item_id, output_index, content_index, part: { ...part, text: initial } });
      if (mode !== 'prefilled') {
        events.push({ type: 'response.output_text.delta', sequence_number: 0, item_id, output_index, content_index, delta: part.text.slice(initial.length), logprobs: [] });
      }
      events.push(
        { type: 'response.output_text.done', sequence_number: 0, item_id, output_index, content_index, text: part.text, logprobs: [] },
        { type: 'response.content_part.done', sequence_number: 0, item_id, output_index, content_index, part },
      );
    }
    events.push({ type: 'response.output_item.done', sequence_number: 0, output_index, item });
  }
  events.push({ type: 'response.completed', sequence_number: 0, response: finalizedResponse(output, 'completed') });
  return events.map((event, sequence_number) => ({ ...event, sequence_number }));
}

function finalizedFixtureClient(events: ResponseStreamEvent[]): OpenAI {
  const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event, (key, value) => key === 'output_text' ? undefined : value)}\n\n`).join('');
  return new OpenAI({
    apiKey: 'fixture-only', baseURL: 'https://example.test/v1', maxRetries: 0,
    fetch: async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  });
}

function generateFinalizedFixture(events: ResponseStreamEvent[]) {
  const provider = new OpenAIResponsesChatProvider({
    apiKey: 'fixture-only', model: 'gpt-5', clientFactory: () => finalizedFixtureClient(events),
  });
  return generate(provider, 'synthetic fixture', [], []);
}

function finalizedOutputText(response: OpenAIResponse): string {
  return response.output.flatMap(item => item.type === 'message'
    ? item.content.flatMap(part => part.type === 'output_text' ? [part.text] : [])
    : []).join('');
}

describe('Responses hosted search', () => {
  const web = { type: 'web_search' as const, filters: { allowed_domains: ['example.test'] } };
  const x = { type: 'x_search' as const, from_date: '2026-01-01' };
  const lookup = { name: 'Lookup', description: 'Local lookup', parameters: { type: 'object' } };

  it.each(['plain', 'codex', 'proxy'])('keeps hosted-only declarations and omits empty tools on %s', async target => {
    const baseUrl = target === 'codex' ? 'https://chatgpt.com/backend-api/codex' : 'https://example.test/v1';
    const provider = new OpenAIResponsesChatProvider({ apiKey: 'fixture-only', model: 'fixture', baseUrl });
    const requestIdentity = target === 'proxy' ? { responsesClientMetadata: {} } : undefined;
    const hosted = await captureRejectedFetch(() => provider.generate('', [], PROBE_HISTORY, {
      requestIdentity, toolChoice: 'none', requestParams: { tools: [x, web, { type: 'x_search' }] },
    }));
    expect(await hosted.json()).toMatchObject({ tools: [x, web], tool_choice: 'none' });
    const empty = await captureRejectedFetch(() => provider.generate('', [], PROBE_HISTORY, { requestIdentity }));
    expect(await empty.json()).not.toHaveProperty('tools');
  });

  it('keeps the local function on an exact hosted name collision', async () => {
    const provider = new OpenAIResponsesChatProvider({ apiKey: 'fixture-only', model: 'fixture', baseUrl: 'https://example.test/v1' });
    const request = await captureRejectedFetch(() => provider.generate('', [{ ...lookup, name: 'web_search' }], PROBE_HISTORY, { requestParams: { tools: [web, x] } }));
    expect(await request.json()).toMatchObject({ tools: [{ type: 'function', name: 'web_search' }, x] });
  });

  it('consumes hosted lifecycles over SSE without dispatching them or replaying output-only state as local calls', async () => {
    const webCall = { type: 'web_search_call', id: 'ws_1', status: 'completed', action: { type: 'search', query: 'query', sources: [] } };
    const xCall = { type: 'custom_tool_call', id: 'xs_1', call_id: 'xs_call_1', name: 'x_semantic_search', status: 'completed', input: '{"query":"query"}' };
    const call = { type: 'function_call', id: 'fc_1', call_id: 'local_1', name: 'Lookup', status: 'completed', arguments: '{"n":1}' };
    const answer = { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Found it', annotations: [] }] };
    const events = [
      { type: 'response.output_item.added', output_index: 0, item: { type: webCall.type, id: webCall.id, status: 'in_progress' } },
      ...['in_progress', 'searching', 'completed'].map(status => ({ type: `response.web_search_call.${status}`, item_id: webCall.id, output_index: 0 })),
      { type: 'response.output_item.done', output_index: 0, item: webCall },
      { type: 'response.output_item.added', output_index: 1, item: { ...xCall, status: 'in_progress', input: '' } },
      { type: 'response.custom_tool_call_input.delta', item_id: xCall.id, output_index: 1, delta: xCall.input },
      { type: 'response.custom_tool_call_input.done', item_id: xCall.id, output_index: 1, input: xCall.input },
      { type: 'response.output_item.done', output_index: 1, item: xCall },
      { type: 'response.output_text.delta', output_index: 2, item_id: answer.id, delta: 'Found' },
      { type: 'response.output_item.done', output_index: 2, item: answer },
      { type: 'response.output_item.added', output_index: 3, item: { ...call, status: 'in_progress', arguments: '' } },
      { type: 'response.function_call_arguments.delta', item_id: call.id, output_index: 3, delta: '{"n":' },
      { type: 'response.output_item.done', output_index: 3, item: call },
      { type: 'response.completed', response: { id: 'resp_search', status: 'completed', output: [webCall, xCall, answer, call] } },
    ];
    const bodies: Record<string, unknown>[] = [];
    const provider = new OpenAIResponsesChatProvider({
      model: 'grok-4.7', apiKey: 'fixture-only', clientFactory: () => new OpenAI({
        apiKey: 'fixture-only', baseURL: 'https://example.test/v1', maxRetries: 0,
        fetch: async (url, init) => {
          bodies.push(await new Request(url, init).json() as Record<string, unknown>);
          const stream = bodies.length === 1 ? events : [{ type: 'response.completed', response: { id: 'resp_next', status: 'completed', output: [webCall, xCall, answer] } }];
          return new Response(stream.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
        },
      }),
    });
    const options = { requestParams: { tools: [web, x, { type: 'web_search' as const }], store: true, temperature: 0.2 } };
    const dispatched: string[] = [];
    const onToolCall = (tool: { name: string }) => { dispatched.push(tool.name); };
    const first = await generate(provider, '', [lookup], PROBE_HISTORY, { onToolCall }, options);
    expect(first.message.content).toEqual([{ type: 'text', text: 'Found it' }]);
    expect(first.message.toolCalls).toEqual([{ type: 'function', id: call.call_id, name: call.name, arguments: call.arguments }]);
    expect(first.diagnostics).toMatchObject({ endSource: 'terminal', terminalToolCalls: 1, emittedToolHeaders: 1 });
    const second = await generate(provider, '', [lookup], [...PROBE_HISTORY, first.message,
      { role: 'tool', toolCallId: call.call_id, content: [{ type: 'text', text: 'result' }], toolCalls: [] },
    ], { onToolCall }, options);
    expect(dispatched).toEqual(['Lookup']);
    expect(second.message).toMatchObject({ role: 'assistant', content: [{ type: 'text', text: 'Found it' }], toolCalls: [] });
    expect(second.completionAuthority).toBe('normal');
    for (const body of bodies) expect(body).toMatchObject({ store: false, temperature: 0.2, tools: [{ type: 'function', ...lookup, strict: false }, web, x] });
    expect(bodies[1]?.['input']).toEqual([
      ...(bodies[0]!['input'] as unknown[]),
      webCall,
      { type: 'custom_tool_call', id: 'xs_1', call_id: 'xs_call_1', name: 'x_semantic_search', input: xCall.input },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Found it', annotations: [] }] },
      { type: 'function_call', name: call.name, call_id: call.call_id, arguments: call.arguments },
      { type: 'function_call_output', call_id: call.call_id, output: [{ type: 'input_text', text: 'result' }] },
    ]);
  });
});

describe('Responses committed hosted search', () => {
  it('replays committed searches across token refreshes while isolating thread, model and account headers', async () => {
    const web = { type: 'web_search_call', id: 'ws_1', status: 'completed', action: { type: 'search', query: 'q' } };
    const x = { type: 'custom_tool_call', id: 'xs_1', call_id: 'call_x', name: 'x_search', input: '{"query":"q"}' };
    const answer = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Answer', annotations: [] }] };
    const inputs: unknown[][] = [];
    const provider = (model: string) => new OpenAIResponsesChatProvider({
      model, clientFactory: auth => new OpenAI({
        apiKey: auth.apiKey, baseURL: 'https://example.test/v1', maxRetries: 0,
        fetch: async (url, init) => {
          inputs.push((await new Request(url, init).json() as { input: unknown[] }).input);
          const output = [{ ...web, metadata: 'output-only' }, { ...x, created_by: 'server', status: 'completed' }, answer];
          return new Response(`data: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp', status: 'completed', output } })}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
        },
      }),
    });
    const options = { threadScopeKey: 'session-1\0main', auth: { apiKey: 'fixture-first' }, headers: { 'openai-organization': 'org-a', 'x-client-request-id': 'req-1' } };
    const first = await generate(provider('grok-4.7'), '', [], PROBE_HISTORY, undefined, options);
    expect(JSON.stringify(first.message)).not.toContain('fixture-first');
    expect(JSON.stringify(first.message)).not.toContain('output-only');
    const mixedMessage: Message = {
      ...structuredClone(first.message),
      responsesHostedSearch: [
        ...(first.message.responsesHostedSearch ?? []),
        { origin: 'any', call: { type: 'web_search_call', id: 'ws_future', status: 'completed', action: { type: 'future_action' } } },
      ],
    };
    const history: Message[] = [...PROBE_HISTORY, mixedMessage, { role: 'user', content: [{ type: 'text', text: 'Sources?' }], toolCalls: [] }];
    await generate(provider('grok-4.7'), '', [], history, undefined, { ...options, auth: { apiKey: 'fixture-refreshed' }, headers: { 'openai-organization': 'org-a', 'x-client-request-id': 'req-2' } });
    expect(inputs[1]).toEqual([...inputs[0]!, web, x, answer, { role: 'user', content: [{ type: 'input_text', text: 'Sources?' }], type: 'message' }]);
    await generate(provider('grok-4.7'), '', [], history, undefined, { ...options, threadScopeKey: 'session-2\0main' });
    await generate(provider('grok-4.7'), '', [], history, undefined, { ...options, headers: { 'openai-organization': 'org-b' } });
    await generate(provider('different'), '', [], history, undefined, options);
    for (const input of inputs.slice(2)) expect(input).toEqual([...inputs[0]!, answer, inputs[1]!.at(-1)]);
  });
});

describe('Responses finalized text', () => {
  it.each(['prefilled', 'delta', 'mixed'] as const)('matches the official SDK final response for %s content', async mode => {
    const events = finalizedTextEvents([['Contract fixture text']], mode);
    const official = await finalizedFixtureClient(events).responses.stream({ model: 'gpt-5', input: 'synthetic fixture' }).finalResponse();
    expect(finalizedOutputText(official)).toBe('Contract fixture text');
    const result = await generateFinalizedFixture(events);
    expect(result.message.content).toEqual([{ type: 'text', text: finalizedOutputText(official) }]);
    expect(result.message.toolCalls).toEqual([]);
    expect(result.id).toBe('resp_finalized');
    expect(result.finishReason).toBe('completed');
    expect(result.rawFinishReason).toBe('completed');
    expect(result.usage).toEqual({ inputOther: 3, output: 2, inputCacheRead: 0, inputCacheCreation: 0 });
    expect(result.diagnostics).toMatchObject({
      endSource: 'terminal', terminalStatus: 'completed', terminalTextParts: 1,
      terminalTextChars: 'Contract fixture text'.length, terminalToolCalls: 0,
      emittedTextChars: 'Contract fixture text'.length, emittedToolHeaders: 0,
      eventCount: events.length, textDeltaCount: mode === 'prefilled' ? 0 : 1,
      textDoneCount: 1, contentPartAddedCount: 1, outputItemAddedCount: 1, outputItemDoneCount: 1,
      terminalEventCount: 1, errorEventCount: 0,
    });
  });

  it('isolates finalized text by output item and content identity', async () => {
    const events = finalizedTextEvents([['First', 'Second'], ['Third']], 'delta');
    const official = await finalizedFixtureClient(events).responses.stream({ model: 'gpt-5', input: 'synthetic fixture' }).finalResponse();
    const result = await generateFinalizedFixture(events);
    expect(finalizedOutputText(official)).toBe('FirstSecondThird');
    expect(result.message.content).toEqual([{ type: 'text', text: 'FirstSecondThird' }]);
  });

  it('recovers a missing text suffix from an identified final snapshot without repeating emitted text', async () => {
    const events = finalizedTextEvents([['Hello world']], 'delta');
    const delta = events.find(event => event.type === 'response.output_text.delta');
    if (delta?.type !== 'response.output_text.delta') throw new Error('expected text delta fixture');
    delta.delta = 'Hello';
    const result = await generateFinalizedFixture(events);
    expect(result.message.content).toEqual([{ type: 'text', text: 'Hello world' }]);
  });

  it('rejects final text inconsistent with an already emitted delta', async () => {
    const events = finalizedTextEvents([['Hello world']], 'delta');
    const delta = events.find(event => event.type === 'response.output_text.delta');
    if (delta?.type !== 'response.output_text.delta') throw new Error('expected text delta fixture');
    delta.delta = 'Conflicting';
    await expect(generateFinalizedFixture(events)).rejects.toThrow('final text does not match the streamed text deltas');
  });

  it('preserves function-call identity and final arguments with no argument deltas', async () => {
    const item = { id: 'fc_finalized', type: 'function_call' as const, call_id: 'call_finalized', name: 'fixture_tool', arguments: '{"value":1}', status: 'completed' as const };
    const events: ResponseStreamEvent[] = [
      { type: 'response.created', sequence_number: 0, response: finalizedResponse([], 'in_progress') },
      { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...item, arguments: '', status: 'in_progress' } },
      { type: 'response.function_call_arguments.done', sequence_number: 2, output_index: 0, item_id: item.id, arguments: item.arguments },
      { type: 'response.output_item.done', sequence_number: 3, output_index: 0, item },
      { type: 'response.completed', sequence_number: 4, response: finalizedResponse([item], 'completed') },
    ];
    const result = await generateFinalizedFixture(events);
    expect(result.message.toolCalls).toEqual([{ type: 'function', id: 'call_finalized', name: 'fixture_tool', arguments: '{"value":1}', extras: undefined }]);
    expect(result.message.content).toEqual([]);
    expect(result.finishReason).toBe('completed');
    expect(result.usage?.output).toBe(2);
    expect(result.diagnostics).toMatchObject({ terminalTextParts: 0, terminalTextChars: 0, terminalToolCalls: 1, emittedTextChars: 0, emittedToolHeaders: 1 });
  });

  it('accepts completed reasoning-only responses without inventing text', async () => {
    const item = { id: 'rs_finalized', type: 'reasoning' as const, summary: [] };
    const events: ResponseStreamEvent[] = [
      { type: 'response.created', sequence_number: 0, response: finalizedResponse([], 'in_progress') },
      { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item },
      { type: 'response.output_item.done', sequence_number: 2, output_index: 0, item },
      { type: 'response.completed', sequence_number: 3, response: finalizedResponse([item], 'completed') },
    ];
    const result = await generateFinalizedFixture(events);
    expect(result.message.content).toEqual([{ type: 'think', think: '' }]);
    expect(result.message.toolCalls).toEqual([]);
    expect(result.finishReason).toBe('completed');
    expect(result.usage?.output).toBe(2);
  });
});

function diagnosticFixtureProvider(events: readonly unknown[], convertError?: ConstructorParameters<typeof OpenAIResponsesChatProvider>[0]['convertError'], tailFailure?: Error) {
  const body = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('');
  let sent = false;
  const responseBody = tailFailure === undefined ? body : new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) controller.error(tailFailure);
      else { sent = true; controller.enqueue(new TextEncoder().encode(body)); }
    },
  }, { highWaterMark: 0 });
  return new OpenAIResponsesChatProvider({
    apiKey: 'fixture-only', model: 'gpt-5', convertError,
    clientFactory: () => new OpenAI({
      apiKey: 'fixture-only', baseURL: 'https://example.test/v1', maxRetries: 0,
      fetch: async () => new Response(responseBody, { status: 200, headers: {
        'content-type': 'text/event-stream', 'x-request-id': 'request-fixture', 'x-trace-id': 'trace-fixture',
        authorization: 'Bearer header-secret',
      } }),
    }),
  });
}

async function diagnosticFailure(events: readonly unknown[]) {
  try {
    await generate(diagnosticFixtureProvider(events), 'synthetic fixture', [], []);
  } catch (error) {
    return toErrorPayload(error);
  }
  throw new Error('expected diagnostic fixture failure');
}

describe('Responses terminal output contract', () => {
  it.each(['empty-output', 'empty-content', 'unknown-output'] as const)('keeps %s distinct from lost text even with four output tokens', async mode => {
    const output: OpenAIResponse['output'] = mode === 'empty-content'
      ? [{ id: 'msg_empty', type: 'message', role: 'assistant', status: 'completed', content: [] }]
      : [];
    const completed = finalizedResponse(output, 'completed');
    const response = { ...completed, usage: { ...completed.usage, output_tokens: 4, total_tokens: 7 } };
    const { output: _output, ...withoutOutput } = response;
    const provider = diagnosticFixtureProvider([{ type: 'response.completed', response: mode === 'unknown-output' ? withoutOutput : response }]);
    const generateSpy = vi.spyOn(provider, 'generate');
    const result = await generate(provider, 'synthetic fixture', [], []);
    expect(generateSpy).toHaveBeenCalledTimes(1);
    expect(result.message).toEqual({ role: 'assistant', content: [], toolCalls: [] });
    expect(result.finishReason).toBe('completed');
    expect(result.rawFinishReason).toBe('completed');
    expect(result.completionAuthority).toBe(mode === 'unknown-output' ? undefined : 'normal');
    expect(result.usage).toEqual({ inputOther: 3, output: 4, inputCacheRead: 0, inputCacheCreation: 0 });
    expect(result.diagnostics).toMatchObject({
      endSource: 'terminal', terminalStatus: 'completed', terminalEventCount: 1,
      terminalTextParts: mode === 'unknown-output' ? null : 0,
      terminalTextChars: mode === 'unknown-output' ? null : 0,
      emittedTextChars: 0, emittedToolHeaders: 0,
    });
  });

  it('recovers promised text from the completed snapshot when all text deltas are absent', async () => {
    const output: OpenAIResponse['output'] = [{
      id: 'msg_snapshot', type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: 'Snapshot answer', annotations: [], logprobs: [] }],
    }];
    const result = await generate(diagnosticFixtureProvider([
      { type: 'response.completed', response: finalizedResponse(output, 'completed') },
    ]), 'synthetic fixture', [], []);
    expect(result.message.content).toEqual([{ type: 'text', text: 'Snapshot answer' }]);
    expect(result.completionAuthority).toBe('normal');
    expect(result.diagnostics).toMatchObject({
      endSource: 'terminal', terminalTextParts: 1, terminalTextChars: 'Snapshot answer'.length,
      textDeltaCount: 0, emittedTextChars: 'Snapshot answer'.length,
    });
  });

  it.each(['missing-text', 'empty-response-object', 'missing-terminal'] as const)('rejects %s rather than committing an empty success', async mode => {
    const events = mode === 'missing-terminal' ? [] : [{
      type: 'response.completed', response: mode === 'empty-response-object' ? {} : {
        ...finalizedResponse([], 'completed'),
        output: [{ id: 'msg_malformed', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text' }] }],
      },
    }];
    const error = await generate(diagnosticFixtureProvider(events), 'synthetic fixture', [], []).catch((error: unknown) => error);
    const payload = toErrorPayload(error);
    expect(payload.name).toBe(mode === 'empty-response-object' ? 'APIEmptyResponseError' : mode === 'missing-terminal' ? 'APIConnectionError' : 'ChatProviderError');
    expect(isRetryableGenerateError(error)).toBe(true);
    expect(readGenerateFailureFacts(error)).toBeUndefined();
    expect(payload.details?.['streamDiagnostics']).toMatchObject({
      endSource: mode === 'missing-terminal' ? 'eof' : mode === 'missing-text' ? 'local_error' : 'terminal',
      terminalStatus: mode === 'missing-terminal' ? null : 'completed',
      terminalTextChars: null, emittedTextChars: 0, emittedToolHeaders: 0,
      terminalEventCount: mode === 'missing-terminal' ? 0 : 1,
    });
  });
});

describe('Responses safe stream diagnostics', () => {
  it.each(['empty', 'reasoning'] as const)('retains the real %s counts on normal completion', async mode => {
    const output: OpenAIResponse['output'] = mode === 'empty' ? [] : [{ id: 'rs_fixture', type: 'reasoning', summary: [] }];
    const events = mode === 'empty' ? [] : [{ type: 'response.output_item.done', output_index: 0, item: output[0] }];
    const result = await generate(diagnosticFixtureProvider([...events, { type: 'response.completed', response: finalizedResponse(output, 'completed') }]), 'synthetic fixture', [], []);
    expect(result.finishReason).toBe('completed');
    expect(result.rawFinishReason).toBe('completed');
    expect(result.message.content).toEqual(mode === 'empty' ? [] : [{ type: 'think', think: '' }]);
    expect(result.message.toolCalls).toEqual([]);
    expect(result.usage).toEqual({ inputOther: 3, output: 2, inputCacheRead: 0, inputCacheCreation: 0 });
    expect(result.diagnostics).toMatchObject({
      endSource: 'terminal', terminalStatus: 'completed', terminalTextParts: 0, terminalTextChars: 0,
      terminalToolCalls: 0, emittedTextChars: 0, emittedToolHeaders: 0, terminalEventCount: 1, errorEventCount: 0,
    });
  });

  it('rejects EOF even after a text delta instead of accepting a truncated answer', async () => {
    const error = await generate(diagnosticFixtureProvider([{ type: 'response.output_text.delta', delta: 'partial' }]), 'synthetic fixture', [], []).catch((error: unknown) => error);
    expect(isRetryableGenerateError(error)).toBe(false);
    const payload = toErrorPayload(error);
    expect(payload.name).toBe('APIConnectionError');
    expect(payload.details?.['streamDiagnostics']).toMatchObject({ endSource: 'eof', emittedTextChars: 7, terminalEventCount: 0 });
  });

  it.each(['incomplete', 'max_output_tokens'] as const)('still rejects no-text output on %s', async reason => {
    const response = { ...finalizedResponse([], 'incomplete'), incomplete_details: reason === 'incomplete' ? null : { reason } };
    const error = await generate(diagnosticFixtureProvider([{ type: 'response.incomplete', response }]), 'synthetic fixture', [], []).catch((error: unknown) => error);
    expect(isRetryableGenerateError(error)).toBe(true);
    const payload = toErrorPayload(error);
    expect(payload.name).toBe('APIEmptyResponseError');
    expect(payload.details).toMatchObject({ finishReason: reason === 'incomplete' ? 'other' : 'truncated', streamDiagnostics: { endSource: 'terminal', terminalStatus: 'incomplete', terminalTextChars: 0 } });
  });

  it('does not accept a completed body carried by an incomplete event', async () => {
    const payload = await diagnosticFailure([{ type: 'response.incomplete', response: finalizedResponse([], 'completed') }]);
    expect(payload.name).toBe('APIEmptyResponseError');
    expect(payload.details).toMatchObject({ finishReason: 'completed', streamDiagnostics: { terminalStatus: 'incomplete' } });
  });

  it('commits a normally completed response when the HTTP body fails only after its terminal event', async () => {
    const provider = diagnosticFixtureProvider(finalizedTextEvents([['complete answer']], 'delta'), undefined, new TypeError('terminated'));
    const result = await generate(provider, 'synthetic fixture', [], []);
    expect(result.message.content).toEqual([{ type: 'text', text: 'complete answer' }]);
    expect(result.completionAuthority).toBe('normal');
    expect(result.usage?.output).toBe(2);
    expect(result.diagnostics).toMatchObject({ endSource: 'terminal', terminalStatus: 'completed', terminalEventCount: 1 });
  });

  it.each(['incomplete', 'cancelled'] as const)('does not suppress %s when the HTTP body fails after a terminal event', async mode => {
    const controller = new AbortController();
    const events = mode === 'incomplete'
      ? [{ type: 'response.incomplete', response: finalizedResponse([], 'incomplete') }]
      : finalizedTextEvents([['complete answer']], 'delta');
    const provider = diagnosticFixtureProvider(events, undefined, new TypeError('terminated'));
    const error = await generate(provider, 'synthetic fixture', [], [], {
      onMessagePart: () => { if (mode === 'cancelled') controller.abort(); },
    }, { signal: controller.signal }).catch((error: unknown) => error);
    expect(toErrorPayload(error)).toMatchObject(mode === 'cancelled'
      ? { name: 'AbortError', details: { streamDiagnostics: { endSource: 'cancelled' } } }
      : { name: 'APIConnectionError', details: { streamDiagnostics: { endSource: 'sdk_error', terminalStatus: 'incomplete' } } });
  });

  it.each(['error', 'sdk-error'] as const)('does not hide an explicit %s after a completed event', async mode => {
    const payload = await diagnosticFailure([
      { type: 'response.completed', response: finalizedResponse([], 'completed') },
      mode === 'error' ? { type: 'error', code: 'stream_failed', message: 'fixture failure' }
        : { error: { type: 'internal_server_error', code: 'stream_failed', message: 'fixture failure' } },
    ]);
    expect(payload.name).toBe(mode === 'error' ? 'ChatProviderError' : 'APIStatusError');
    if (mode === 'sdk-error') expect(payload.details).toMatchObject({ statusCode: 500, upstreamErrorType: 'internal_server_error' });
    expect(payload.details?.['streamDiagnostics']).toMatchObject({
      endSource: mode === 'error' ? 'event_error' : 'sdk_error', errorEventCount: mode === 'error' ? 1 : 0,
    });
  });

  it('keeps unknown terminal counts distinct from zero when EOF has no terminal event', async () => {
    const payload = await diagnosticFailure([]);
    expect(payload.name).toBe('APIConnectionError');
    expect(payload.details?.['streamDiagnostics']).toMatchObject({
      endSource: 'eof', terminalStatus: null,
      terminalTextParts: null, terminalTextChars: null, terminalToolCalls: null,
    });
  });

  it('accepts an explicitly completed empty response even when terminal statistics are unknown', async () => {
    const { output: _output, ...withoutOutput } = finalizedResponse([], 'completed');
    const provider = diagnosticFixtureProvider([{ type: 'response.completed', response: withoutOutput }]);
    const generateSpy = vi.spyOn(provider, 'generate');
    const result = await generate(provider, 'synthetic fixture', [], []);
    expect(generateSpy).toHaveBeenCalledTimes(1);
    expect(result.message).toEqual({ role: 'assistant', content: [], toolCalls: [] });
    expect(result.finishReason).toBe('completed');
    expect(result.rawFinishReason).toBe('completed');
    expect(result.usage).toEqual({ inputOther: 3, output: 2, inputCacheRead: 0, inputCacheCreation: 0 });
    expect(result.diagnostics).toMatchObject({
      endSource: 'terminal', terminalStatus: 'completed', terminalEventCount: 1,
      terminalTextParts: null, terminalTextChars: null, terminalToolCalls: null,
    });
  });

  it.each(['error', 'response.failed'] as const)('retains direct %s classification and safe event identifiers', async type => {
    const response = finalizedResponse([], 'failed');
    const event = type === 'error'
      ? { type, code: 'stream_failed', message: 'fixture failure', param: 'tools[0].name', reason: 'schema_mismatch',
          request_id: 'event-request', api_key: 'body-secret', text: 'private body', sequence_number: 4 }
      : { type, response: { ...response, error: { type: 'internal_server_error', code: 'stream_failed', message: 'fixture failure',
          thinking: 'private reasoning', details: [{ reason: 'worker_unavailable', domain: 'example.test' }] } } };
    const payload = await diagnosticFailure([event]);
    expect(payload).toMatchObject({ name: type === 'error' ? 'ChatProviderError' : 'APIStatusError', code: 'provider.api_error' });
    if (type === 'response.failed') expect(payload.details).toMatchObject({ statusCode: 500, upstreamErrorType: 'internal_server_error' });
    expect(payload.details).toMatchObject({
      errorSource: 'provider_event', upstreamErrorCode: 'stream_failed',
      streamDiagnostics: { endSource: 'event_error', errorEventCount: 1, eventCount: 1, emittedTextChars: 0 },
    });
    expect(payload.details?.['streamDiagnostics']).toMatchObject(type === 'error'
      ? { terminalStatus: null, terminalTextChars: null, terminalEventCount: 0 }
      : { terminalStatus: 'failed', terminalTextChars: 0, terminalEventCount: 1 });
    expect(JSON.stringify(payload)).not.toMatch(/body-secret|private body|private reasoning|header-secret/);
    expect(payload.details?.['upstreamDetails']).toEqual(type === 'error'
      ? { param: 'tools[0].name', reason: 'schema_mismatch' }
      : { details: [{ reason: 'worker_unavailable', domain: 'example.test' }] });
    expect(fromErrorPayload(payload).details).toEqual(payload.details);
  });

  it('distinguishes an SDK SSE exception before the converter receives an event', async () => {
    const payload = await diagnosticFailure([{ error: {
      type: 'internal_server_error', code: 'stream_failed', message: 'fixture SDK failure', api_key: 'sdk-secret', text: 'private SDK body',
    } }]);
    expect(payload.details).toMatchObject({
      errorSource: 'provider_event', upstreamErrorType: 'internal_server_error', upstreamErrorCode: 'stream_failed',
      requestId: 'request-fixture', traceId: 'trace-fixture',
      streamDiagnostics: { endSource: 'sdk_error', eventCount: 0, errorEventCount: 0, terminalTextChars: null },
    });
    expect(JSON.stringify(payload)).not.toMatch(/sdk-secret|private SDK body|header-secret/);
    expect(safeProviderFailureDetails(payload.details)).toEqual({
      errorSource: 'provider_event', upstreamErrorType: 'internal_server_error', upstreamErrorCode: 'stream_failed',
      requestId: 'request-fixture', traceId: 'trace-fixture', streamDiagnostics: payload.details?.['streamDiagnostics'],
      responsesTransport: { transport: 'sse', webSocketCapabilities: false, webSocketCapabilityVersion: null, webSocketConnectionAgeMs: null },
    });
  });

  it('keeps event request IDs when status classification has no SDK request ID', async () => {
    const payload = await diagnosticFailure([{ type: 'error', code: 'rate_limit_exceeded', message: 'fixture limit', request_id: 'event-request' }]);
    expect(payload).toMatchObject({ name: 'APIProviderRateLimitError', code: 'provider.rate_limit', details: { requestId: 'event-request', upstreamErrorCode: 'rate_limit_exceeded' } });
  });

  it('marks a local text mismatch without exposing either text value', async () => {
    const events = finalizedTextEvents([['private final text']], 'delta');
    const delta = events.find(event => event.type === 'response.output_text.delta');
    if (delta?.type !== 'response.output_text.delta') throw new Error('expected delta');
    delta.delta = 'private different text';
    const payload = await diagnosticFailure(events);
    expect(payload.message).toBe('OpenAI Responses final text does not match the streamed text deltas.');
    expect(payload.details?.['streamDiagnostics']).toMatchObject({ endSource: 'local_error', emittedTextChars: delta.delta.length, terminalTextChars: null });
    expect(JSON.stringify(payload)).not.toMatch(/private final text|private different text/);
  });

  it('preserves hook precedence and existing rate-limit classification', async () => {
    const hooked = new APIProviderRateLimitError('hook fixture', 'hook-request');
    const provider = diagnosticFixtureProvider([{ type: 'error', code: 'stream_failed', message: 'fixture failure' }], () => hooked);
    let failure: unknown;
    try { await generate(provider, 'synthetic fixture', [], []); } catch (error) { failure = error; }
    expect(failure).toBe(hooked);
    expect(toErrorPayload(failure)).toMatchObject({
      name: 'APIProviderRateLimitError', code: 'provider.rate_limit',
      details: { streamDiagnostics: { endSource: 'event_error' }, errorSource: 'provider_event', requestId: 'hook-request' },
    });
  });

  it('records cancellation instead of a normal empty terminal and keeps AbortError semantics', async () => {
    const controller = new AbortController();
    const events = finalizedTextEvents([['private cancellation text']], 'delta');
    let failure: unknown;
    try {
      await generate(diagnosticFixtureProvider(events), 'synthetic fixture', [], [], {
        onMessagePart: () => { controller.abort(); },
      }, { signal: controller.signal });
    } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(DOMException);
    expect((failure as Error).name).toBe('AbortError');
    const payload = toErrorPayload(failure);
    expect(payload.details?.['streamDiagnostics']).toMatchObject({
      endSource: 'cancelled', terminalStatus: null, terminalTextChars: null,
      emittedTextChars: 'private cancellation text'.length, terminalEventCount: 0,
    });
    expect(JSON.stringify(payload)).not.toContain('private cancellation text');
    expect(fromErrorPayload(payload).details).toEqual(payload.details);
  });

  it('filters untrusted extra fields using the shared room projection', async () => {
    const payload = await diagnosticFailure([{ type: 'response.incomplete', response: finalizedResponse([], 'incomplete') }]);
    const safe = safeProviderFailureDetails({
      ...payload.details, requestId: 'sk-secret-value', traceId: 'Authorization: Bearer secret', headers: { authorization: 'secret' }, body: 'private body',
      streamDiagnostics: { ...(payload.details?.['streamDiagnostics'] as object), text: 'private text', thinking: 'private thinking', arbitrary: 'secret' },
    });
    expect(safe).toEqual({ streamDiagnostics: payload.details?.['streamDiagnostics'] });
    expect(safeProviderFailureDetails({ streamDiagnostics: { ...(payload.details?.['streamDiagnostics'] as object), terminalTextChars: -1 } })).toEqual({});
    expect(JSON.stringify(safe)).not.toMatch(/private|secret|headers|body|thinking/);
  });
});


describe('incomplete provider tool streams through the agent loop', () => {
  it.each([
    ['openai', true], ['anthropic', true], ['google-genai', true],
    ['openai', false], ['anthropic', false], ['google-genai', false],
  ] as const)('never executes an incomplete %s tool call with partial retry=%s', async (protocol, retryPartialResponses) => {
    let requests = 0;
    const requestBodies: string[] = [];
    const events: Record<string, unknown>[] = protocol === 'openai'
      ? [{ id: 'fixture', object: 'chat.completion.chunk', created: 0, model: 'fixture', choices: [{ index: 0, delta: {
        tool_calls: [{ index: 0, id: 'call_lookup', type: 'function', function: { name: 'Lookup', arguments: '{}' } }],
      }, finish_reason: null }] }]
      : protocol === 'anthropic'
        ? [{ type: 'message_start', message: { id: 'fixture', usage: { input_tokens: 1, output_tokens: 0 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'call_lookup', name: 'Lookup', input: {} } }]
        : [{ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'Lookup', args: {} } }] } }] }];
    const completed: Record<string, unknown>[] = protocol === 'openai'
      ? [{ id: 'recovered', object: 'chat.completion.chunk', created: 0, model: 'fixture', choices: [{ index: 0, delta: { content: 'Recovered answer.' }, finish_reason: 'stop' }] }]
      : protocol === 'anthropic'
        ? [{ type: 'message_start', message: { id: 'recovered', usage: { input_tokens: 1, output_tokens: 0 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'Recovered answer.' } },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
          { type: 'message_stop' }]
        : [{ candidates: [{ content: { role: 'model', parts: [{ text: 'Recovered answer.' }] }, finishReason: 'STOP' }] }];
    const server = createServer((request, response) => {
      const fixture = requests++ === 0 ? events : completed;
      request.setEncoding('utf8');
      let body = '';
      request.on('data', (chunk: string) => { body += chunk; });
      request.on('end', () => {
        requestBodies.push(body);
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(fixture.map(event => `${typeof event['type'] === 'string' ? `event: ${event['type']}\n` : ''}data: ${JSON.stringify(event)}\n\n`).join(''));
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('fixture server has no address');
    const options = { model: 'fixture', apiKey: 'YOUR_API_KEY', baseUrl: `http://127.0.0.1:${address.port}/v1` };
    const provider = protocol === 'openai' ? new OpenAILegacyChatProvider(options)
      : protocol === 'anthropic' ? new AnthropicChatProvider(options) : new GoogleGenAIChatProvider(options);
    class FixtureRegistry extends ProtocolAdapterRegistry {
      override createChatProvider(): ChatProvider { return provider; }
    }
    const ctx = createTestAgent(permissionModeServices('yolo'), appService(IProtocolAdapterRegistry, new FixtureRegistry()), {
      initialConfig: { retry: { retryPartialResponses, policies: [{ match: 'APIConnectionError', backoff: 1 }] } },
    });
    const execute = vi.fn(async () => ({ output: 'must not run' }));
    try {
      ctx.get(IAgentProfileService).update({ activeToolNames: ['Lookup'] });
      ctx.get(IAgentToolRegistryService).register({ name: 'Lookup', foregroundPolicy: 'instant', description: 'Fixture lookup', parameters: { type: 'object', properties: {} },
        resolveExecution: () => ({ approvalRule: 'Lookup', execute }) });
      await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Run the fixture lookup.' }] });
      await ctx.untilTurnEnd();
      expect(execute).not.toHaveBeenCalled();
      expect(requests).toBe(retryPartialResponses ? 2 : 1);
      if (retryPartialResponses) expect(requestBodies[1]).not.toContain('call_lookup');
      expect(ctx.contextData().history.flatMap(message => message.toolCalls)).toEqual([]);
      const wire = ctx.allEvents.filter(entry => entry.type === '[wire]');
      expect(wire.find(entry => entry.event === 'turn.ended')?.args).toMatchObject({ reason: retryPartialResponses ? 'completed' : 'failed' });
      expect(wire.filter(entry => entry.event === 'turn.step.retrying')).toHaveLength(retryPartialResponses ? 1 : 0);
    } finally {
      await ctx.dispose();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

describe('Responses completed silence through the agent loop', () => {
  it.each(['empty', 'reasoning', 'unknown-statistics'] as const)('finishes after a tool result and %s completion without retrying', async mode => {
    const call = { id: 'fc_lookup', type: 'function_call' as const, call_id: 'call_lookup', name: 'Lookup', arguments: '{}', status: 'completed' as const };
    const reasoning = { id: 'rs_lookup', type: 'reasoning' as const, summary: [] };
    const finalResponse = finalizedResponse(mode === 'reasoning' ? [reasoning] : [], 'completed');
    const { output: _output, ...withoutOutput } = finalResponse;
    const fixtures = [
      [{ type: 'response.output_item.added', output_index: 0, item: call }, { type: 'response.completed', response: finalizedResponse([call], 'completed') }],
      [...(mode === 'reasoning' ? [{ type: 'response.output_item.done', output_index: 0, item: reasoning }] : []), { type: 'response.completed', response: mode === 'unknown-statistics' ? withoutOutput : finalResponse }],
    ];
    let requests = 0;
    const provider = new OpenAIResponsesChatProvider({
      apiKey: 'fixture-only', model: 'gpt-5',
      clientFactory: () => new OpenAI({
        apiKey: 'fixture-only', baseURL: 'https://example.test/v1', maxRetries: 0,
        fetch: async () => {
          const events = fixtures[requests++];
          if (events === undefined) throw new Error('unexpected fixture retry');
          return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
        },
      }),
    });
    class FixtureRegistry extends ProtocolAdapterRegistry {
      override createChatProvider(): ChatProvider { return provider; }
    }
    const ctx = createTestAgent(permissionModeServices('yolo'), appService(IProtocolAdapterRegistry, new FixtureRegistry()));
    const execute = vi.fn(async () => ({ output: 'lookup-result' }));
    try {
      ctx.get(IAgentProfileService).update({ activeToolNames: ['Lookup'] });
      ctx.get(IAgentToolRegistryService).register({
        name: 'Lookup', foregroundPolicy: 'instant', description: 'Fixture lookup', parameters: { type: 'object', properties: {}, additionalProperties: false },
        resolveExecution: () => ({ approvalRule: 'Lookup', execute }),
      });
      await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Check; stay silent when nothing changed.' }] });
      await ctx.untilTurnEnd();
      expect(requests).toBe(2);
      expect(execute).toHaveBeenCalledTimes(1);
      const wire = ctx.allEvents.filter(entry => entry.type === '[wire]');
      expect(wire.find(entry => entry.event === 'turn.ended')?.args).toMatchObject({ reason: 'completed' });
      expect(wire.filter(entry => entry.event === 'turn.step.retrying')).toEqual([]);
      const loopEvents = wire.filter(entry => entry.event === 'context.append_loop_event').map(entry => (entry.args as { event: Record<string, unknown> }).event);
      expect(loopEvents).toContainEqual(expect.objectContaining({ type: 'tool.result', toolCallId: 'call_lookup', result: { output: 'lookup-result' } }));
      expect(loopEvents.filter(event => event['type'] === 'step.end')).toMatchObject([
        { finishReason: 'tool_use', providerFinishReason: 'completed' },
        { finishReason: 'end_turn', providerFinishReason: 'completed', rawFinishReason: 'completed', usage: { inputOther: 3, output: 2 } },
      ]);
      expect(loopEvents.filter(event => event['type'] === 'content.part').some(event => (event['part'] as { type: string }).type === 'text')).toBe(false);
      expect(wire.filter(entry => entry.event === 'usage.record')).toHaveLength(2);
    } finally {
      await ctx.dispose();
    }
  });
});

describe('completion authority from the provider protocol', () => {
  it('claims normal authority only for a Messages message_stop with a normal stop reason', async () => {
    const provider = new AnthropicChatProvider({ model: 'example-model', apiKey: 'sk-probe', baseUrl: 'https://api.example.test' });
    const client = sdkClient(provider) as { messages: { create: unknown } };
    client.messages.create = vi.fn().mockResolvedValue(anthropicEventStreamWithStop());

    const stream = await provider.generate('', [], PROBE_HISTORY);
    await drain(stream);

    expect(stream.completionAuthority).toBe('normal');
  });

  it('rejects an incomplete stream even when message_delta supplied a normal stop reason', async () => {
    const provider = new AnthropicChatProvider({ model: 'example-model', apiKey: 'sk-probe', baseUrl: 'https://api.example.test' });
    const client = sdkClient(provider) as { messages: { create: unknown } };
    client.messages.create = vi.fn().mockResolvedValue(anthropicEventStreamWithoutUsage(false));

    const stream = await provider.generate('', [], PROBE_HISTORY);
    await expect(drain(stream)).rejects.toMatchObject({ code: 'provider.connection_error', message: expect.stringContaining('message_stop') });

    expect(stream.finishReason).toBe('completed');
    expect(stream.completionAuthority).toBeUndefined();
  });

  it('keeps the provider event code exact and exposes thinking facts without claiming a normal completion', async () => {
    const provider = new AnthropicChatProvider({ model: 'example-model', apiKey: 'sk-probe', baseUrl: 'https://api.example.test' });
    const client = sdkClient(provider) as { messages: { create: unknown } };
    client.messages.create = vi.fn().mockResolvedValue(anthropicThinkingOnlyStopStream());

    const failure = await generate(provider, '', [], PROBE_HISTORY).catch((error: unknown) => error);

    expect(readProviderEventErrorCode(failure)).toBe('antigravity_thinking_only');
    expect(toErrorPayload(failure).details).toMatchObject({
      errorSource: 'provider_event',
      upstreamErrorCode: 'antigravity_thinking_only',
    });
    expect(safeProviderFailureDetails(toErrorPayload(failure).details)).toMatchObject({
      errorSource: 'provider_event',
      upstreamErrorCode: 'antigravity_thinking_only',
    });
    const facts = readGenerateFailureFacts(failure);
    expect(facts?.message.content).toEqual([
      { type: 'think', think: 'private reasoning', encrypted: 'sig-example' },
    ]);
    expect(facts?.message.toolCalls).toEqual([]);
    expect(facts?.usage).toMatchObject({ inputOther: 11, output: 3 });
  });

  it('preserves signed thinking for an unnamed api_error without inventing a machine code', async () => {
    const provider = new AnthropicChatProvider({ model: 'example-model', apiKey: 'sk-probe', baseUrl: 'https://api.example.test' });
    const client = sdkClient(provider) as { messages: { create: unknown } };
    client.messages.create = vi.fn().mockResolvedValue(anthropicSignedThinkUnnamedErrorStream());

    const stream = await provider.generate('', [], PROBE_HISTORY);
    await drain(stream);

    expect(stream.finishReason).toBe('completed');
    expect(stream.completionAuthority).toBeUndefined();
  });

  it('retries Anthropic streams that emit empty block starts before an api_error event and stops unconditionally retrying once substantive output was emitted', async () => {
    const emptyStartEvents = [
      { type: 'message_start', message: { id: 'msg_empty_think', usage: { input_tokens: 10, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
      { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
      { type: 'content_block_start', index: 2, content_block: { type: 'redacted_thinking', data: '' } },
      { type: 'error', error: { type: 'api_error', message: 'unknown error, 100 (1000)' } },
    ];
    const provider = new AnthropicChatProvider({ model: 'example-model', apiKey: 'sk-probe', baseUrl: 'https://api.example.test' });
    const client = sdkClient(provider) as { messages: { create: unknown } };
    client.messages.create = vi.fn().mockResolvedValue((async function* () {
      for (const evt of emptyStartEvents) yield evt;
    })());

    const emitted: unknown[] = [];
    const emptyFailure = await generate(provider, '', [], PROBE_HISTORY, {
      onMessagePart: (part) => { emitted.push(part); },
    }).catch((error: unknown) => error);
    expect(emitted).toEqual([]);
    expect(requestDeliveryProvenance(emptyFailure)).toBeUndefined();
    expect(toErrorPayload(emptyFailure).details).not.toHaveProperty('request_output');
    expect(isRetryableGenerateError(emptyFailure)).toBe(true);
    expect(isRetryableUncommittedStreamOverloadError(emptyFailure)).toBe(true);

    client.messages.create = vi.fn().mockResolvedValue((async function* () {
      yield { type: 'message_start', message: { id: 'msg_partial_text', usage: { input_tokens: 10, output_tokens: 2 } } };
      yield { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } };
      yield { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'real reasoning' } };
      yield { type: 'error', error: { type: 'api_error', message: 'unknown error, 100 (1000)' } };
    })());
    const partialEmitted: unknown[] = [];
    const partialFailure = await generate(provider, '', [], PROBE_HISTORY, {
      onMessagePart: (part) => { partialEmitted.push(part); },
    }).catch((error: unknown) => error);
    expect(partialEmitted).toEqual([{ type: 'think', think: 'real reasoning' }]);
    expect(requestDeliveryProvenance(partialFailure)).toBe('executed');
    expect(toErrorPayload(partialFailure).details).toMatchObject({ request_output: 'observed' });
    expect(isRetryableGenerateError(partialFailure)).toBe(false);

    for (const mode of ['empty-thinking', 'non-empty-text'] as const) {
      let requests = 0;
      const attempt1 = mode === 'empty-thinking'
        ? emptyStartEvents
        : [
            { type: 'message_start', message: { id: 'msg_partial', usage: { input_tokens: 10, output_tokens: 2 } } },
            { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial answer' } },
            { type: 'error', error: { type: 'api_error', message: 'unknown error, 100 (1000)' } },
          ];
      const attempt2 = [
        { type: 'message_start', message: { id: 'msg_recovered', usage: { input_tokens: 10, output_tokens: 3 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Recovered answer.' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
        { type: 'message_stop' },
      ];
      const server = createServer((request, response) => {
        const fixture = requests++ === 0 ? attempt1 : attempt2;
        request.resume();
        request.on('end', () => {
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          response.end(fixture.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
        });
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('fixture server has no address');
      const liveProvider = new AnthropicChatProvider({ model: 'fixture', apiKey: 'YOUR_API_KEY', baseUrl: `http://127.0.0.1:${address.port}/v1` });
      class FixtureRegistry extends ProtocolAdapterRegistry {
        override createChatProvider(): ChatProvider { return liveProvider; }
      }
      const ctx = createTestAgent(permissionModeServices('yolo'), appService(IProtocolAdapterRegistry, new FixtureRegistry()), {
        initialConfig: { retry: { retryPartialResponses: false, policies: [{ match: '.*', backoff: 1 }] } },
      });
      try {
        await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Reply cleanly.' }] });
        await ctx.untilTurnEnd();
        const wire = ctx.allEvents.filter(entry => entry.type === '[wire]');
        if (mode === 'empty-thinking') {
          expect(requests).toBe(2);
          expect(wire.find(entry => entry.event === 'turn.ended')?.args).toMatchObject({ reason: 'completed' });
          expect(wire.filter(entry => entry.event === 'turn.step.retrying')).toHaveLength(1);
        } else {
          expect(requests).toBe(1);
          expect(wire.find(entry => entry.event === 'turn.ended')?.args).toMatchObject({ reason: 'failed' });
          expect(wire.filter(entry => entry.event === 'turn.step.retrying')).toHaveLength(0);
        }
      } finally {
        await ctx.dispose();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    }
  });

  it.each([
    { name: 'google STOP', authority: 'normal', build: () => new GoogleGenAIStreamedMessage({ candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] }, false, undefined) },
    { name: 'google SAFETY', authority: undefined, build: () => new GoogleGenAIStreamedMessage({ candidates: [{ content: { parts: [] }, finishReason: 'SAFETY' }] }, false, undefined) },
    { name: 'google blocked prompt', authority: undefined, build: () => new GoogleGenAIStreamedMessage({ promptFeedback: { blockReason: 'SAFETY' }, candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] }, false, undefined) },
    { name: 'chat stop', authority: 'normal', build: () => new OpenAILegacyStreamedMessage({ id: 'c1', created: 0, model: 'example', object: 'chat.completion', choices: [{ index: 0, logprobs: null, message: { role: 'assistant', content: 'ok', refusal: null }, finish_reason: 'stop' }] }, false, new ReasoningKeyDialect(undefined), null) },
    { name: 'chat length', authority: undefined, build: () => new OpenAILegacyStreamedMessage({ id: 'c2', created: 0, model: 'example', object: 'chat.completion', choices: [{ index: 0, logprobs: null, message: { role: 'assistant', content: 'ok', refusal: null }, finish_reason: 'length' }] }, false, new ReasoningKeyDialect(undefined), null) },
    { name: 'chat refusal', authority: undefined, build: () => new OpenAILegacyStreamedMessage({ id: 'c3', created: 0, model: 'example', object: 'chat.completion', choices: [{ index: 0, logprobs: null, message: { role: 'assistant', content: '', refusal: 'no' }, finish_reason: 'stop' }] }, false, new ReasoningKeyDialect(undefined), null) },
    { name: 'responses completed', authority: 'normal', build: () => new OpenAIResponsesStreamedMessage({ id: 'r1', status: 'completed', output: [] }, false) },
    { name: 'responses incomplete', authority: undefined, build: () => new OpenAIResponsesStreamedMessage({ id: 'r2', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] }, false) },
  ])('derives authority from the real finish evidence ($name)', async ({ authority, build }) => {
    const stream = build();
    await drain(stream);
    expect(stream.completionAuthority).toBe(authority);
  });

  it('cancels the SDK transport a stream owns instead of waiting for another chunk', async () => {
    const sdkController = new AbortController();
    const provider = new AnthropicChatProvider({ model: 'example-model', apiKey: 'sk-probe', baseUrl: 'https://api.example.test' });
    const client = sdkClient(provider) as { messages: { create: unknown } };
    const held = new Promise<void>(() => {});
    client.messages.create = vi.fn().mockResolvedValue({
      controller: sdkController,
      async *[Symbol.asyncIterator]() {
        yield { type: 'message_start', message: { id: 'msg_hold', usage: { input_tokens: 1, output_tokens: 0 } } };
        await held;
      },
    });

    const stream = await provider.generate('', [], PROBE_HISTORY);
    void (async () => { for await (const _part of stream) void _part; })().catch(() => undefined);
    await vi.waitFor(() => expect(client.messages.create).toHaveBeenCalledOnce());
    expect(sdkController.signal.aborted).toBe(false);
    await stream.cancel?.();
    expect(sdkController.signal.aborted).toBe(true);
  });

  it('aborts a real Anthropic SDK request against a silent upstream and closes its socket', async () => {
    let closed!: () => void;
    const socketClosed = new Promise<void>((resolve) => { closed = resolve; });
    const server = createServer((request, response) => {
      request.resume();
      response.on('close', closed);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_live', usage: { input_tokens: 5, output_tokens: 1 } } })}\n\n`);
      response.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'still reasoning' } })}\n\n`);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('provider did not bind');
    const provider = new AnthropicChatProvider({ model: 'example-model', apiKey: 'sk-probe', baseUrl: `http://127.0.0.1:${address.port}` });
    const controller = new AbortController();
    const parts: string[] = [];
    try {
      const consuming = generate(provider, '', [], PROBE_HISTORY, {
        onMessagePart: (part) => { parts.push(part.type); },
      }, { signal: controller.signal });
      const rejected = expect(consuming).rejects.toMatchObject({ name: 'AbortError' });
      await vi.waitFor(() => expect(parts.length).toBeGreaterThan(0));
      const abortedAt = performance.now();
      controller.abort();
      await rejected;
      await Promise.race([socketClosed, new Promise((_resolve, reject) => setTimeout(() => reject(new Error('upstream socket stayed open')), 1000))]);
      expect(performance.now() - abortedAt).toBeLessThanOrEqual(1000);
      const settled = parts.length;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(parts.length).toBe(settled);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});


describe('native Google machine failure contract', () => {
  it.each(['thinking-only', 'grounding', 'safety', 'partial'] as const)('keeps the ErrorInfo reason and guards local %s facts', async mode => {
    const code = 'antigravity_thinking_only';
    const stream = new GoogleGenAIStreamedMessage((async function* () {
      yield { candidates: [{ content: { parts: [{ thought: true, text: 'private Google thought', thoughtSignature: 'signature-fixture' }] },
        groundingMetadata: mode === 'grounding' ? { webSearchQueries: ['fixture'] } : undefined,
        safetyRatings: mode === 'safety' ? [{ blocked: true }] : undefined,
        finishReason: mode === 'partial' ? 'MAX_TOKENS' : undefined,
      }], usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 2 } };
      throw new GoogleApiError({ status: 502, message: JSON.stringify({ error: { code: 502, status: 'UNAVAILABLE', details: [
        { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', domain: 'sub2api.antigravity', reason: code },
      ] } }) });
    })(), true);
    const provider: ChatProvider = { name: 'google-genai', modelName: 'example-model', thinkingEffort: null, generate: async () => stream };
    const failure = await generate(provider, '', [], PROBE_HISTORY).catch((error: unknown) => error);
    expect(toErrorPayload(failure).details).toMatchObject({ errorSource: 'provider_event', upstreamErrorCode: code, statusCode: 502 });
    const facts = readGenerateFailureFacts(failure);
    if (mode === 'thinking-only') {
      expect(facts?.message.content).toEqual([{ type: 'think', think: 'private Google thought', encrypted: 'signature-fixture' }]);
      expect(facts?.usage).toMatchObject({ inputOther: 7, output: 2 });
    } else expect(facts).toBeUndefined();
  });
});


describe('user stop through the real agent and Anthropic SDK', () => {
  it('settles the current response promptly and preserves detached child work', async () => {
    let calls = 0;
    let closed!: () => void;
    const socketClosed = new Promise<void>(resolve => { closed = resolve; });
    const server = createServer((request, response) => {
      calls += 1;
      request.resume();
      response.on('close', closed);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_stop_fixture', usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`);
      response.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'waiting for user stop' } })}\n\n`);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('fixture did not bind');
    const provider = new AnthropicChatProvider({ model: 'example-model', apiKey: 'YOUR_API_KEY', baseUrl: `http://127.0.0.1:${address.port}` });
    class FixtureRegistry extends ProtocolAdapterRegistry {
      override createChatProvider(): ChatProvider { return provider; }
    }
    const ctx = createTestAgent(permissionModeServices('yolo'), appService(IProtocolAdapterRegistry, new FixtureRegistry()));
    const child = ctx.get(ITaskService).defer();
    const tasks = ctx.get(IAgentTaskService);
    const tracked = tasks.track(child, { description: 'detached child fixture', detached: true,
      toInfo: base => ({ ...base, kind: 'agent', agentId: 'child-fixture' }) });
    try {
      await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Wait until stopped.' }] });
      await vi.waitFor(() => expect(ctx.allEvents.some(entry => entry.event === 'thinking.delta')).toBe(true));
      const start = performance.now();
      await ctx.rpc.cancel({});
      expect(performance.now() - start).toBeLessThanOrEqual(200);
      await ctx.untilTurnEnd();
      await socketClosed;
      expect(performance.now() - start).toBeLessThanOrEqual(1000);
      expect(ctx.allEvents.find(entry => entry.event === 'turn.ended')?.args).toMatchObject({ reason: 'cancelled' });
      expect(calls).toBe(1);
      expect(tasks.list().find(task => task.taskId === tracked.taskId)).toMatchObject({ status: 'running', detached: true });
      expect(child.state).toBe('pending');
      const partCount = ctx.allEvents.filter(entry => entry.event === 'thinking.delta').length;
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(ctx.allEvents.filter(entry => entry.event === 'thinking.delta')).toHaveLength(partCount);
      await ctx.rpc.cancel({});
      expect(calls).toBe(1);
    } finally {
      child.resolve(undefined);
      await ctx.dispose();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});


describe('Google SDK SSE transport contract', () => {
  const success = {
    responseId: 'google-fixture',
    candidates: [{ content: { role: 'model', parts: [{ text: '你好 fixture' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 2 },
  };
  const terminal = { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Fixture rate limit', details: [
    { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', domain: 'sub2api.gateway', reason: 'GATEWAY_STREAM_TERMINAL_ERROR' },
    { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '17.250s' },
  ] } };
  const sse = (body: unknown): string => `data: ${JSON.stringify(body)}\r\n\r\n`;

  async function fixture(
    respond: RequestListener,
    run: (baseUrl: string) => Promise<void>,
  ): Promise<void> {
    const server = createServer(respond);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('Missing fixture address');
      await run(`http://127.0.0.1:${address.port}`);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => { resolve(); }));
    }
  }

  it.each(['esm', 'cjs'] as const)('throws the real SDK ApiError before converting an SSE error (%s)', async mode => {
    const sdk = mode === 'esm' ? await import('@google/genai') : createRequire(import.meta.url)('@google/genai') as typeof import('@google/genai');
    await fixture((request, response) => {
      request.resume();
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(`: keep-alive\n\n${sse(terminal)}`);
    }, async baseUrl => {
      const client = new sdk.GoogleGenAI({ apiKey: 'YOUR_API_KEY', httpOptions: { baseUrl } });
      const stream = await client.models.generateContentStream({ model: 'gemini-fixture', contents: 'Fixture prompt' });
      const failure: unknown = await (async () => { for await (const part of stream) void part; })().catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(sdk.ApiError);
      expect(failure).toMatchObject({ status: 429, message: expect.stringContaining('RESOURCE_EXHAUSTED') });
    });
  });

  it('keeps the global dispatcher, auth headers and SDK no-timeout transport on a quiet stream', async () => {
    const original = getGlobalDispatcher();
    const agent = new Agent({ headersTimeout: 20, bodyTimeout: 20 });
    const dispatch = vi.spyOn(agent, 'dispatch');
    setGlobalDispatcher(agent);
    try {
      await fixture((request, response) => {
        request.resume();
        expect(request.headers['x-goog-api-key']).toBe('fixture-runtime-key');
        expect(request.headers['x-fixture-auth']).toBe('fixture-header');
        setTimeout(() => {
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          response.write(': keep-alive\n\n');
          setTimeout(() => response.end(sse(success)), 80);
        }, 80);
      }, async baseUrl => {
        const provider = new GoogleGenAIChatProvider({ model: 'gemini-fixture', apiKey: 'YOUR_API_KEY', baseUrl });
        const result = await generate(provider, '', [], PROBE_HISTORY, undefined, {
          auth: { apiKey: 'fixture-runtime-key', headers: { 'x-fixture-auth': 'fixture-header' } },
        });
        expect(result.finishReason).toBe('completed');
        expect(dispatch).toHaveBeenCalledOnce();
        expect(dispatch.mock.calls[0]?.[0]).toMatchObject({ headersTimeout: 0, bodyTimeout: 0 });
      });
    } finally {
      setGlobalDispatcher(original);
      await agent.close();
    }
  });

  it.each(['coalesced', 'split', 'after-stop', 'vertex'] as const)('keeps preceding output and a terminal error (%s)', async mode => {
    const first = { ...success, candidates: [{ content: success.candidates[0]!.content }] };
    const wire = Buffer.from(`: keep-alive\r\n\r\n${sse(mode === 'after-stop' ? success : first)}${sse(terminal)}`);
    await fixture((request, response) => {
      request.resume();
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      if (mode === 'split') {
        let offset = 0;
        const send = (): void => {
          if (offset === wire.length) { response.end(); return; }
          response.write(wire.subarray(offset, ++offset));
          setImmediate(send);
        };
        send();
      } else response.end(wire);
    }, async baseUrl => {
      const provider = new GoogleGenAIChatProvider({ model: 'gemini-fixture', apiKey: 'YOUR_API_KEY', baseUrl, vertexai: mode === 'vertex' });
      const parts: unknown[] = [];
      const failure: unknown = await generate(provider, '', [], PROBE_HISTORY, {
        onMessagePart: part => { parts.push(part); },
      }).catch((error: unknown) => error);
      expect(parts).toEqual([{ type: 'text', text: '你好 fixture' }]);
      expect(failure).toMatchObject({ statusCode: 429, retryAfterMs: 17250 });
      const details = toErrorPayload(failure).details;
      expect(details).toMatchObject({ errorSource: 'provider_event', upstreamErrorCode: 'gateway_stream_terminal_error' });
      expect(details).not.toHaveProperty('retry');
      expect(details?.['execution']).toBeUndefined();
      expect(isRetryableGenerateError(failure)).toBe(false);
    });
  });

  it.each([true, false])('keeps successful Google data, STOP and usage (stream=%s)', async stream => {
    await fixture((request, response) => {
      request.resume();
      response.writeHead(200, { 'content-type': stream ? 'text/event-stream' : 'application/json' });
      response.end(stream ? `: keep-alive\r\n\r\n${sse(success)}` : JSON.stringify(success));
    }, async baseUrl => {
      const provider = new GoogleGenAIChatProvider({ model: 'gemini-fixture', apiKey: 'YOUR_API_KEY', baseUrl, stream });
      const result = await generate(provider, '', [], PROBE_HISTORY);
      expect(result).toMatchObject({ id: 'google-fixture', finishReason: 'completed', rawFinishReason: 'STOP', completionAuthority: 'normal',
        usage: { inputOther: 7, output: 2 }, message: { content: [{ type: 'text', text: '你好 fixture' }] } });
    });
  });

  it.each([true, false])('keeps an uncommitted HTTP 429 retryable (stream=%s)', async stream => {
    await fixture((request, response) => {
      request.resume();
      response.writeHead(429, { 'content-type': 'application/json' });
      response.end(JSON.stringify(terminal));
    }, async baseUrl => {
      const provider = new GoogleGenAIChatProvider({ model: 'gemini-fixture', apiKey: 'YOUR_API_KEY', baseUrl, stream });
      const failure: unknown = await provider.generate('', [], PROBE_HISTORY).catch((error: unknown) => error);
      expect(failure).toMatchObject({ statusCode: 429, retryAfterMs: 17250 });
      expect(toErrorPayload(failure).details?.['upstreamErrorCode']).toBeUndefined();
      expect(toErrorPayload(failure).details?.['execution']).toBeUndefined();
      expect(isRetryableGenerateError(failure)).toBe(true);
    });
  });

  it('keeps comment-only EOF as a connection failure, not completion or a marked error', async () => {
    await fixture((request, response) => {
      request.resume();
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(': keep-alive\n\n');
    }, async baseUrl => {
      const provider = new GoogleGenAIChatProvider({ model: 'gemini-fixture', apiKey: 'YOUR_API_KEY', baseUrl });
      const failure: unknown = await generate(provider, '', [], PROBE_HISTORY).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(APIConnectionError);
      expect(toErrorPayload(failure).details?.['upstreamErrorCode']).toBeUndefined();
      expect(isRetryableGenerateError(failure)).toBe(true);
    });
  });

  it.each(['signal', 'cancel', 'before-headers'] as const)('cancels a silent SDK request and releases its socket (%s)', async mode => {
    let ready!: () => void;
    const received = new Promise<void>(resolve => { ready = resolve; });
    let closed!: () => void;
    const socketClosed = new Promise<void>(resolve => { closed = resolve; });
    await fixture((request, response) => {
      request.resume();
      response.on('close', closed);
      if (mode !== 'before-headers') {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.write(': keep-alive\n\n');
      }
      ready();
    }, async baseUrl => {
      const provider = new GoogleGenAIChatProvider({ model: 'gemini-fixture', apiKey: 'YOUR_API_KEY', baseUrl });
      const controller = new AbortController();
      if (mode === 'before-headers') {
        const pending = provider.generate('', [], PROBE_HISTORY, { signal: controller.signal });
        const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
        await received;
        controller.abort();
        await rejected;
      } else {
        const stream = await provider.generate('', [], PROBE_HISTORY, { signal: controller.signal });
        const rejected = expect(drain(stream)).rejects.toMatchObject({ name: 'AbortError' });
        await received;
        if (mode === 'signal') controller.abort();
        else await stream.cancel?.();
        await rejected;
      }
      await socketClosed;
    });
  });

  it('releases an open transport when the gateway sends its terminal event', async () => {
    let closed!: () => void;
    const socketClosed = new Promise<void>(resolve => { closed = resolve; });
    await fixture((request, response) => {
      request.resume();
      response.on('close', closed);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(sse(terminal));
    }, async baseUrl => {
      const provider = new GoogleGenAIChatProvider({ model: 'gemini-fixture', apiKey: 'YOUR_API_KEY', baseUrl });
      await expect(generate(provider, '', [], PROBE_HISTORY)).rejects.toMatchObject({ statusCode: 429, retryAfterMs: 17250 });
      await socketClosed;
    });
  });
});

describe('Anthropic Message Threads (message-threads-2026-08-12)', () => {
  interface RecordedRequest {
    readonly url: string;
    readonly headers: Headers;
    readonly body: Record<string, unknown>;
  }

  function anthropicSse(events: readonly Record<string, unknown>[]): Response {
    const body = events
      .map((evt) => `event: ${String(evt['type'])}\ndata: ${JSON.stringify(evt)}\n\n`)
      .join('');
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  }

  function okStreamResponse(
    id: string,
    text = 'Reply',
    options?: {
      readonly stopReason?: string;
      readonly fallbackIteration?: boolean;
      readonly toolUse?: { readonly id: string; readonly name: string; readonly inputJson: string };
      readonly omitMessageStop?: boolean;
    },
  ): Response {
    const events: Record<string, unknown>[] = [
      {
        type: 'message_start',
        message: {
          id,
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [],
          usage: {
            input_tokens: 10,
            output_tokens: 0,
            ...(options?.fallbackIteration === true
              ? { iterations: [{ type: 'fallback_message', input_tokens: 10, output_tokens: 5 }] }
              : undefined),
          },
        },
      },
    ];
    let index = 0;
    if (text.length > 0) {
      events.push(
        { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index, delta: { type: 'text_delta', text } },
        { type: 'content_block_stop', index },
      );
      index += 1;
    }
    if (options?.toolUse !== undefined) {
      events.push(
        {
          type: 'content_block_start',
          index,
          content_block: {
            type: 'tool_use',
            id: options.toolUse.id,
            name: options.toolUse.name,
            input: {},
          },
        },
        {
          type: 'content_block_delta',
          index,
          delta: { type: 'input_json_delta', partial_json: options.toolUse.inputJson },
        },
        { type: 'content_block_stop', index },
      );
    }
    events.push({
      type: 'message_delta',
      delta: { stop_reason: options?.stopReason ?? 'end_turn' },
      usage: { output_tokens: 5 },
    });
    if (options?.omitMessageStop !== true) {
      events.push({ type: 'message_stop' });
    }
    return anthropicSse(events);
  }

  function okJsonResponse(id: string, text = 'Reply', stopReason = 'end_turn'): Response {
    return Response.json({
      id,
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-6',
      stop_reason: stopReason,
      content: [{ type: 'text', text }],
      usage: { input_tokens: 10, output_tokens: 5 },
    });
  }

  function threadErrorResponse(
    status: number,
    message: string,
    errorCode?: string,
  ): Response {
    return Response.json(
      {
        type: 'error',
        error: {
          type: status === 404 ? 'not_found_error' : 'invalid_request_error',
          message,
          ...(errorCode !== undefined ? { details: { error_code: errorCode } } : undefined),
        },
      },
      { status },
    );
  }

  function userMsg(text: string): Message {
    return { role: 'user', content: [{ type: 'text', text }], toolCalls: [] };
  }

  const sampleTool = {
    name: 'lookup',
    description: 'Look up a fact',
    parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
  };

  function stubAnthropicFetch(responses: Array<() => Response>): RecordedRequest[] {
    const recorded: RecordedRequest[] = [];
    vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const request = new Request(input, init);
      const body = JSON.parse(await request.clone().text()) as Record<string, unknown>;
      recorded.push({ url: request.url, headers: request.headers, body });
      const next = responses.shift();
      if (next === undefined) throw new Error('Unexpected extra fetch call');
      return next();
    });
    return recorded;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('defaults anthropicMessageThreads to off when omitted', async () => {
    const recorded = stubAnthropicFetch([
      () => okStreamResponse('msg_default_off', 'Stateless reply'),
    ]);
    const provider = new AnthropicChatProvider({
      model: 'claude-sonnet-4-6',
      apiKey: 'YOUR_API_KEY',
      baseUrl: 'https://api.example.test',
    });

    await generate(provider, 'Be terse.', [sampleTool], [userMsg('Hello')], undefined, {
      threadScopeKey: 'sess-default-off\0main',
    });

    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.body).not.toHaveProperty('thread');
    expect(recorded[0]!.headers.get('anthropic-beta') ?? '').not.toContain('message-threads-2026-08-12');
  });

  it.each([
    { baseUrl: undefined, endpoint: 'https://api.anthropic.com', threaded: true },
    { baseUrl: 'https://api.anthropic.com/', endpoint: 'https://api.anthropic.com', threaded: true },
    { baseUrl: 'https://proxy.example.test', endpoint: 'https://proxy.example.test', threaded: false },
    { baseUrl: 'https://api.anthropic.com/gateway', endpoint: 'https://api.anthropic.com/gateway', threaded: false },
  ])('scopes message threads to the configured endpoint $baseUrl', async ({ baseUrl, endpoint, threaded }) => {
    const recorded = stubAnthropicFetch([
      () => okStreamResponse('msg_first', 'Hello'),
      () => okStreamResponse('msg_tool', '', {
        stopReason: 'tool_use', toolUse: { id: 'toolu_lookup', name: 'lookup', inputJson: '{"q":"fixture"}' },
      }),
      () => okStreamResponse('msg_final', 'Done'),
    ]);
    const provider = new AnthropicChatProvider({
      model: 'claude-sonnet-4-6', apiKey: 'YOUR_API_KEY', baseUrl,
      anthropicMessageThreads: { mode: 'auto' },
    });
    const options = { threadScopeKey: 'sess-endpoint\0main' };
    const history = [userMsg('Original question')];
    const initial = await generate(provider, 'Use the tool.', [sampleTool], history, undefined, options);
    history.push(initial.message, userMsg('Look up a fact'));
    const tool = await generate(provider, 'Use the tool.', [sampleTool], history, undefined, options);
    history.push(tool.message, {
      role: 'tool', content: [{ type: 'text', text: 'Fixture result' }],
      toolCallId: tool.message.toolCalls[0]!.id, toolCalls: [],
    });
    await generate(provider, 'Use the tool.', [sampleTool], history, undefined, options);

    expect(recorded).toHaveLength(3);
    expect(recorded.map(({ url }) => url.split('?')[0])).toEqual(Array.from({ length: 3 }, () => `${endpoint}/v1/messages`));
    const [first, second, last] = recorded;
    const result = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_lookup' }] };
    if (threaded) {
      expect(first!.body['thread']).toEqual({ type: 'create' });
      expect(second!.body['thread']).toEqual({ type: 'continue', previous_message_id: 'msg_first' });
      expect(last!.body['thread']).toEqual({ type: 'continue', previous_message_id: 'msg_tool' });
      expect(last!.body['messages']).toMatchObject([result]);
    } else {
      for (const request of recorded) {
        expect(request.body).not.toHaveProperty('thread');
        expect(request.headers.get('anthropic-beta') ?? '').not.toContain('message-threads-2026-08-12');
      }
      expect(last!.body).toMatchObject({
        system: first!.body['system'], tools: first!.body['tools'],
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'Original question' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'Hello' }] },
          { role: 'user', content: [{ type: 'text', text: 'Look up a fact' }] },
          { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_lookup', name: 'lookup', input: { q: 'fixture' } }] },
          result,
        ],
      });
    }
  });

  it('creates a thread on turn 1, continues with delta messages omitting system/tools on turn 2, and preserves createBetas', async () => {
    const recorded = stubAnthropicFetch([
      () => okStreamResponse('msg_1', 'First reply'),
      () => okStreamResponse('msg_2', 'Second reply'),
    ]);
    const provider = new AnthropicChatProvider({
      model: 'claude-sonnet-4-6',
      apiKey: 'YOUR_API_KEY',
      baseUrl: 'https://api.anthropic.com',
      anthropicMessageThreads: { mode: 'auto' },
    });

    const history: Message[] = [userMsg('Hello')];
    const r1 = await generate(provider, 'Be terse.', [sampleTool], history, undefined, {
      threadScopeKey: 'sess-1\0main',
      headers: { 'anthropic-beta': 'fine-grained-tool-streaming-2025-05-14' },
    });
    history.push(r1.message, userMsg('Follow up'));
    const r2 = await generate(provider, 'Be terse.', [sampleTool], history, undefined, {
      threadScopeKey: 'sess-1\0main',
      headers: { 'anthropic-beta': 'fine-grained-tool-streaming-2025-05-14' },
    });

    expect(r2.message.content).toEqual([{ type: 'text', text: 'Second reply' }]);
    expect(recorded).toHaveLength(2);
    expect(recorded[0]!.body['thread']).toEqual({ type: 'create' });
    expect(recorded[0]!.body['system']).toBeDefined();
    expect(recorded[0]!.body['tools']).toBeDefined();
    expect(recorded[0]!.headers.get('anthropic-beta')).toContain('message-threads-2026-08-12');
    expect(recorded[0]!.headers.get('anthropic-beta')).toContain('fine-grained-tool-streaming-2025-05-14');

    expect(recorded[1]!.body['thread']).toEqual({ type: 'continue', previous_message_id: 'msg_1' });
    expect(recorded[1]!.body).not.toHaveProperty('system');
    expect(recorded[1]!.body).not.toHaveProperty('tools');
    expect(recorded[1]!.body['messages']).toEqual([
      {
        role: 'user',
        content: [{ type: 'text', text: 'Follow up', cache_control: { type: 'ephemeral' } }],
      },
    ]);
    expect(recorded[1]!.headers.get('anthropic-beta')).toBe(recorded[0]!.headers.get('anthropic-beta'));
  });

  it('isolates thread state across concurrent agents sharing one AnthropicChatProvider', async () => {
    const recorded = stubAnthropicFetch([
      () => okStreamResponse('msg_main_1', 'Main 1'),
      () => okStreamResponse('msg_sub_1', 'Sub 1'),
      () => okStreamResponse('msg_main_2', 'Main 2'),
      () => okStreamResponse('msg_sub_2', 'Sub 2'),
    ]);
    const provider = new AnthropicChatProvider({
      model: 'claude-sonnet-4-6',
      apiKey: 'YOUR_API_KEY',
      baseUrl: 'https://api.anthropic.com',
      anthropicMessageThreads: { mode: 'auto' },
    });

    const mainHistory: Message[] = [userMsg('Main start')];
    const subHistory: Message[] = [userMsg('Sub start')];

    const m1 = await generate(provider, 'Sys', [], mainHistory, undefined, {
      threadScopeKey: 'sess-shared\0main',
      cacheKey: 'shared-session-cache-key',
    });
    const s1 = await generate(provider, 'Sys', [], subHistory, undefined, {
      threadScopeKey: 'sess-shared\0subagent-1',
      cacheKey: 'shared-session-cache-key',
    });

    mainHistory.push(m1.message, userMsg('Main next'));
    subHistory.push(s1.message, userMsg('Sub next'));

    await generate(provider, 'Sys', [], mainHistory, undefined, {
      threadScopeKey: 'sess-shared\0main',
      cacheKey: 'shared-session-cache-key',
    });
    await generate(provider, 'Sys', [], subHistory, undefined, {
      threadScopeKey: 'sess-shared\0subagent-1',
      cacheKey: 'shared-session-cache-key',
    });

    expect(recorded.map((entry) => entry.body['thread'])).toEqual([
      { type: 'create' },
      { type: 'create' },
      { type: 'continue', previous_message_id: 'msg_main_1' },
      { type: 'continue', previous_message_id: 'msg_sub_1' },
    ]);
  });

  it('starts a new create thread when prefix history, system prompt, or tools change', async () => {
    const recorded = stubAnthropicFetch([
      () => okStreamResponse('msg_1', 'A1'),
      () => okStreamResponse('msg_2', 'A2'),
      () => okStreamResponse('msg_3', 'A3'),
    ]);
    const provider = new AnthropicChatProvider({
      model: 'claude-sonnet-4-6',
      apiKey: 'YOUR_API_KEY',
      baseUrl: 'https://api.anthropic.com',
      anthropicMessageThreads: { mode: 'auto' },
    });

    const history: Message[] = [userMsg('U1')];
    const r1 = await generate(provider, 'Sys v1', [sampleTool], history, undefined, {
      threadScopeKey: 'sess-change\0main',
    });
    const mutated: Message[] = [userMsg('U1 edited'), r1.message, userMsg('U2')];
    const r2 = await generate(provider, 'Sys v1', [sampleTool], mutated, undefined, {
      threadScopeKey: 'sess-change\0main',
    });
    mutated.push(r2.message, userMsg('U3'));
    await generate(provider, 'Sys v2', [sampleTool], mutated, undefined, {
      threadScopeKey: 'sess-change\0main',
    });

    expect(recorded.map((entry) => entry.body['thread'])).toEqual([
      { type: 'create' },
      { type: 'create' },
      { type: 'create' },
    ]);
    expect(recorded[1]!.body['system']).toBeDefined();
    expect(recorded[2]!.body['system']).toEqual([
      { type: 'text', text: 'Sys v2', cache_control: { type: 'ephemeral' } },
    ]);
  });

  it('does not commit thread state on incomplete stream, refusal, fallback_message, or max_tokens-truncated tool_use', async () => {
    const recorded = stubAnthropicFetch([
      () => okStreamResponse('msg_partial', 'Cut off', { omitMessageStop: true }),
      () => okStreamResponse('msg_refusal', 'No.', { stopReason: 'refusal' }),
      () => okStreamResponse('msg_fallback', 'Fallback answer', { fallbackIteration: true }),
      () =>
        okStreamResponse('msg_trunc_tool', '', {
          stopReason: 'max_tokens',
          toolUse: { id: 'toolu_1', name: 'lookup', inputJson: '{"q":"ok"}' },
        }),
      () => okStreamResponse('msg_clean', 'Final clean'),
    ]);
    const provider = new AnthropicChatProvider({
      model: 'claude-sonnet-4-6',
      apiKey: 'YOUR_API_KEY',
      baseUrl: 'https://api.anthropic.com',
      anthropicMessageThreads: { mode: 'auto' },
    });
    const scope = { threadScopeKey: 'sess-nocommit\0main' };

    await expect(generate(provider, 'Sys', [], [userMsg('1')], undefined, scope)).rejects.toBeInstanceOf(
      APIConnectionError,
    );
    const refusal = await generate(provider, 'Sys', [], [userMsg('2')], undefined, scope);
    const fallback = await generate(
      provider,
      'Sys',
      [],
      [userMsg('2'), refusal.message, userMsg('3')],
      undefined,
      scope,
    );
    const truncTool = await generate(
      provider,
      'Sys',
      [sampleTool],
      [userMsg('2'), refusal.message, userMsg('3'), fallback.message, userMsg('4')],
      undefined,
      scope,
    );
    await generate(
      provider,
      'Sys',
      [sampleTool],
      [userMsg('2'), refusal.message, userMsg('3'), fallback.message, userMsg('4'), truncTool.message, userMsg('5')],
      undefined,
      scope,
    );

    expect(recorded.map((entry) => entry.body['thread'])).toEqual([
      { type: 'create' },
      { type: 'create' },
      { type: 'create' },
      { type: 'create' },
      { type: 'create' },
    ]);
  });

  it('continues with empty messages after pause_turn', async () => {
    const recorded = stubAnthropicFetch([
      () => okStreamResponse('msg_pause', 'Working...', { stopReason: 'pause_turn' }),
      () => okStreamResponse('msg_done', 'Finished!'),
    ]);
    const provider = new AnthropicChatProvider({
      model: 'claude-sonnet-4-6',
      apiKey: 'YOUR_API_KEY',
      baseUrl: 'https://api.anthropic.com',
      anthropicMessageThreads: { mode: 'auto' },
    });
    const history: Message[] = [userMsg('Long task')];
    const r1 = await generate(provider, 'Sys', [], history, undefined, {
      threadScopeKey: 'sess-pause\0main',
    });
    history.push(r1.message);
    const r2 = await generate(provider, 'Sys', [], history, undefined, {
      threadScopeKey: 'sess-pause\0main',
    });

    expect(r2.message.content).toEqual([{ type: 'text', text: 'Finished!' }]);
    expect(recorded[1]!.body['thread']).toEqual({ type: 'continue', previous_message_id: 'msg_pause' });
    expect(recorded[1]!.body['messages']).toEqual([]);
  });

  it.each([
    [404, 'thread_not_found'],
    [400, 'thread_already_continued'],
    [400, 'thread_continue_in_flight'],
    [400, 'thread_fingerprint_mismatch'],
  ] as const)(
    'transparently replays continue as full create on HTTP %i %s within one generate call',
    async (status, code) => {
      const recorded = stubAnthropicFetch([
        () => okStreamResponse('msg_1', 'First'),
        () => threadErrorResponse(status, `Thread rejected: ${code}`, code),
        () => okStreamResponse('msg_replayed', 'Recovered'),
      ]);
      const provider = new AnthropicChatProvider({
        model: 'claude-sonnet-4-6',
        apiKey: 'YOUR_API_KEY',
        baseUrl: 'https://api.anthropic.com',
        anthropicMessageThreads: { mode: 'auto' },
      });
      const history: Message[] = [userMsg('One')];
      const r1 = await generate(provider, 'Sys', [sampleTool], history, undefined, {
        threadScopeKey: `sess-replay-${code}\0main`,
      });
      history.push(r1.message, userMsg('Two'));
      const r2 = await generate(provider, 'Sys', [sampleTool], history, undefined, {
        threadScopeKey: `sess-replay-${code}\0main`,
      });

      expect(r2.message.content).toEqual([{ type: 'text', text: 'Recovered' }]);
      expect(recorded).toHaveLength(3);
      expect(recorded[1]!.body['thread']).toEqual({ type: 'continue', previous_message_id: 'msg_1' });
      expect(recorded[2]!.body['thread']).toEqual({ type: 'create' });
      expect(recorded[2]!.body['system']).toBeDefined();
      expect(recorded[2]!.body['tools']).toBeDefined();
      expect((recorded[2]!.body['messages'] as unknown[]).length).toBe(3);
    },
  );

  it('disables threads for the target and retries unthreaded when the first continue after a thread_not_found replay returns thread_not_found again', async () => {
    const recorded = stubAnthropicFetch([
      () => okStreamResponse('msg_1', 'One'),
      () => threadErrorResponse(404, 'Lost thread 1', 'thread_not_found'),
      () => okStreamResponse('msg_2', 'Two'),
      () => threadErrorResponse(404, 'Lost thread 2', 'thread_not_found'),
      () => okStreamResponse('msg_3', 'Three'),
      () => okStreamResponse('msg_4', 'Four'),
    ]);
    const provider = new AnthropicChatProvider({
      model: 'claude-sonnet-4-6',
      apiKey: 'YOUR_API_KEY',
      baseUrl: 'https://api.anthropic.com',
      anthropicMessageThreads: { mode: 'auto' },
    });
    const history: Message[] = [userMsg('U1')];
    const r1 = await generate(provider, 'Sys', [], history, undefined, {
      threadScopeKey: 'sess-double-lost\0main',
    });
    history.push(r1.message, userMsg('U2'));
    const r2 = await generate(provider, 'Sys', [], history, undefined, {
      threadScopeKey: 'sess-double-lost\0main',
    });
    history.push(r2.message, userMsg('U3'));
    const r3 = await generate(provider, 'Sys', [], history, undefined, {
      threadScopeKey: 'sess-double-lost\0main',
    });
    history.push(r3.message, userMsg('U4'));
    await generate(provider, 'Sys', [], history, undefined, {
      threadScopeKey: 'sess-double-lost\0main',
    });

    expect(recorded.map((entry) => entry.body['thread'])).toEqual([
      { type: 'create' },
      { type: 'continue', previous_message_id: 'msg_1' },
      { type: 'create' },
      { type: 'continue', previous_message_id: 'msg_2' },
      undefined,
      undefined,
    ]);
    expect(recorded[4]!.headers.get('anthropic-beta') ?? '').not.toContain('message-threads-2026-08-12');
    expect(recorded[5]!.headers.get('anthropic-beta') ?? '').not.toContain('message-threads-2026-08-12');
  });

  it.each([
    ['thread_unsupported_request', () => threadErrorResponse(400, 'Cannot thread', 'thread_unsupported_request')],
    ['unknown thread field', () => threadErrorResponse(400, 'thread: Extra inputs are not permitted')],
    ['rejected anthropic-beta', () => threadErrorResponse(400, "Unexpected value 'message-threads-2026-08-12' for the 'anthropic-beta' header")],
  ] as const)(
    'falls back to unthreaded and caches unsupported target on %s until TTL expires',
    async (_label, errorFactory) => {
      let nowMs = 1_000;
      const recorded = stubAnthropicFetch([
        errorFactory,
        () => okStreamResponse('msg_fallback_1', 'Unthreaded 1'),
        () => okStreamResponse('msg_fallback_2', 'Unthreaded 2'),
        () => okStreamResponse('msg_after_ttl', 'Threaded again'),
      ]);
      const provider = new AnthropicChatProvider({
        model: 'claude-sonnet-4-6',
        apiKey: 'YOUR_API_KEY',
        baseUrl: 'https://api.anthropic.com',
        anthropicMessageThreads: { mode: 'auto' },
        threadTrackerOptions: { unsupportedTtlMs: 60_000, now: () => nowMs },
      });

      const r1 = await generate(provider, 'Sys', [], [userMsg('A')], undefined, {
        threadScopeKey: 'sess-unsup\0main',
      });
      expect(r1.message.content).toEqual([{ type: 'text', text: 'Unthreaded 1' }]);

      await generate(provider, 'Sys', [], [userMsg('B')], undefined, {
        threadScopeKey: 'sess-unsup\0sub',
      });

      nowMs += 61_000;
      await generate(provider, 'Sys', [], [userMsg('C')], undefined, {
        threadScopeKey: 'sess-unsup\0sub2',
      });

      expect(recorded).toHaveLength(4);
      expect(recorded[0]!.body['thread']).toEqual({ type: 'create' });
      expect(recorded[1]!.body).not.toHaveProperty('thread');
      expect(recorded[1]!.headers.get('anthropic-beta') ?? '').not.toContain('message-threads-2026-08-12');
      expect(recorded[2]!.body).not.toHaveProperty('thread');
      expect(recorded[2]!.headers.get('anthropic-beta') ?? '').not.toContain('message-threads-2026-08-12');
      expect(recorded[3]!.body['thread']).toEqual({ type: 'create' });
      expect(recorded[3]!.headers.get('anthropic-beta')).toContain('message-threads-2026-08-12');
    },
  );

  it('respects anthropicMessageThreads mode off and supports non-streaming + betaApi threads', async () => {
    const recorded = stubAnthropicFetch([
      () => okJsonResponse('msg_off', 'Plain'),
      () => okJsonResponse('msg_beta_1', 'Beta 1'),
      () => okJsonResponse('msg_beta_2', 'Beta 2'),
    ]);
    const disabled = new AnthropicChatProvider({
      model: 'claude-sonnet-4-6',
      apiKey: 'YOUR_API_KEY',
      baseUrl: 'https://api.anthropic.com',
      defaultMaxTokens: 1024,
      stream: false,
      anthropicMessageThreads: { mode: 'off' },
    });
    await generate(disabled, 'Sys', [], [userMsg('No thread')], undefined, {
      threadScopeKey: 'sess-off\0main',
    });
    expect(recorded[0]!.body).not.toHaveProperty('thread');
    expect(recorded[0]!.headers.get('anthropic-beta') ?? '').not.toContain('message-threads-2026-08-12');

    const betaProvider = new AnthropicChatProvider({
      model: 'claude-sonnet-4-6',
      apiKey: 'YOUR_API_KEY',
      baseUrl: 'https://api.anthropic.com',
      defaultMaxTokens: 1024,
      stream: false,
      betaApi: true,
      anthropicMessageThreads: { mode: 'auto' },
    });
    const history: Message[] = [userMsg('Hi')];
    const b1 = await generate(betaProvider, 'Sys', [], history, undefined, {
      threadScopeKey: 'sess-beta\0main',
    });
    history.push(b1.message, userMsg('Again'));
    await generate(betaProvider, 'Sys', [], history, undefined, {
      threadScopeKey: 'sess-beta\0main',
    });

    expect(recorded[1]!.body['thread']).toEqual({ type: 'create' });
    expect(recorded[1]!.headers.get('anthropic-beta')).toContain('message-threads-2026-08-12');
    expect(recorded[2]!.body['thread']).toEqual({ type: 'continue', previous_message_id: 'msg_beta_1' });
    expect(recorded[2]!.headers.get('anthropic-beta')).toContain('message-threads-2026-08-12');
  });

  it('keeps at most 4 cache_control breakpoints across multi-turn continues and full replays', async () => {
    const countCacheControls = (value: unknown): number => {
      if (Array.isArray(value)) return value.reduce((sum, item) => sum + countCacheControls(item), 0);
      if (typeof value !== 'object' || value === null) return 0;
      let total = 0;
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        if (key === 'cache_control' && entry !== undefined) total += 1;
        else total += countCacheControls(entry);
      }
      return total;
    };

    const recorded = stubAnthropicFetch([
      () => okStreamResponse('msg_1', 'A1'),
      () => okStreamResponse('msg_2', 'A2'),
      () => okStreamResponse('msg_3', 'A3'),
      () => okStreamResponse('msg_4', 'A4'),
      () => threadErrorResponse(404, 'Expired', 'thread_not_found'),
      () => okStreamResponse('msg_5', 'A5'),
    ]);
    const provider = new AnthropicChatProvider({
      model: 'claude-sonnet-4-6',
      apiKey: 'YOUR_API_KEY',
      baseUrl: 'https://api.anthropic.com',
      anthropicMessageThreads: { mode: 'auto' },
    });

    const history: Message[] = [];
    for (const label of ['U1', 'U2', 'U3', 'U4', 'U5']) {
      history.push(userMsg(label));
      const reply = await generate(provider, 'System', [sampleTool], history, undefined, {
        threadScopeKey: 'sess-cc\0main',
      });
      history.push(reply.message);
    }

    expect(recorded).toHaveLength(6);
    for (const entry of recorded) {
      expect(countCacheControls(entry.body)).toBeLessThanOrEqual(4);
    }
    const replayedMessages = recorded[5]!.body['messages'] as Array<{
      content: Array<Record<string, unknown>>;
    }>;
    expect(replayedMessages).toHaveLength(9);
    for (let i = 0; i < replayedMessages.length - 1; i += 1) {
      expect(countCacheControls(replayedMessages[i])).toBe(0);
    }
    expect(countCacheControls(replayedMessages.at(-1))).toBe(1);
  });

  it('caches per-message hashes by object identity without re-walking large payloads and ignores vacuous assistant whitespace', () => {
    let mediaReads = 0;
    const largeBase64 = 'A'.repeat(256 * 1024);
    const mediaBlock = {
      type: 'video',
      source: {
        type: 'base64',
        media_type: 'video/mp4',
        get data(): string {
          mediaReads += 1;
          return largeBase64;
        },
      },
    };
    const userMessage = { role: 'user', content: [mediaBlock] };
    const firstHash = hashThreadMessages([userMessage]);
    const secondHash = hashThreadMessages([userMessage]);
    expect(firstHash).toBe(secondHash);
    expect(mediaReads).toBe(1);

    const stableSourceKey = {};
    const convertedTurn1 = bindThreadMessageDigestKey(
      { role: 'user', content: [mediaBlock] },
      stableSourceKey,
    );
    const convertedTurn2 = bindThreadMessageDigestKey(
      { role: 'user', content: [mediaBlock] },
      stableSourceKey,
    );
    expect(hashThreadMessages([convertedTurn1])).toBe(firstHash);
    expect(hashThreadMessages([convertedTurn2])).toBe(firstHash);
    expect(mediaReads).toBe(2);

    const stringContentHash = hashThreadMessages([{ role: 'user', content: 'hello' }]);
    const blockContentHash = hashThreadMessages([
      {
        role: 'user',
        content: [{ type: 'text', text: 'hello', cache_control: { type: 'ephemeral' } }],
      },
    ]);
    expect(stringContentHash).toBe(blockContentHash);

    const assistantWithWhitespace = hashThreadMessages([
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'plan', signature: 'sig_1' },
          { type: 'text', text: '\n\n' },
          { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'a.ts' } },
        ],
      },
    ]);
    const assistantWithoutWhitespace = hashThreadMessages([
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'plan', signature: 'sig_1' },
          { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'a.ts' } },
        ],
      },
    ]);
    expect(assistantWithWhitespace).toBe(assistantWithoutWhitespace);

    const editedTextHash = hashThreadMessages([
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'plan', signature: 'sig_1' },
          { type: 'text', text: 'edited' },
          { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'a.ts' } },
        ],
      },
    ]);
    expect(editedTextHash).not.toBe(assistantWithoutWhitespace);
  });

  it('invokes onRequestSent once per generate even across thread_not_found replay and unthreaded fallback', async () => {
    stubAnthropicFetch([
      () => okStreamResponse('msg_1', 'A1'),
      () => threadErrorResponse(404, 'Lost', 'thread_not_found'),
      () => okStreamResponse('msg_2', 'A2'),
      () => threadErrorResponse(400, 'Unsupported', 'thread_unsupported_request'),
      () => okStreamResponse('msg_3', 'A3'),
    ]);
    const provider = new AnthropicChatProvider({
      model: 'claude-sonnet-4-6',
      apiKey: 'YOUR_API_KEY',
      baseUrl: 'https://api.anthropic.com',
      anthropicMessageThreads: { mode: 'auto' },
    });

    const history: Message[] = [userMsg('U1')];
    const onSent1 = vi.fn();
    const r1 = await generate(provider, 'Sys', [], history, undefined, {
      threadScopeKey: 'sess-sent\0main',
      onRequestSent: onSent1,
    });
    expect(onSent1).toHaveBeenCalledTimes(1);

    history.push(r1.message, userMsg('U2'));
    const onSent2 = vi.fn();
    const r2 = await generate(provider, 'Sys', [], history, undefined, {
      threadScopeKey: 'sess-sent\0main',
      onRequestSent: onSent2,
    });
    expect(onSent2).toHaveBeenCalledTimes(1);

    history.push(r2.message, userMsg('U3'));
    const onSent3 = vi.fn();
    await generate(provider, 'Sys', [], history, undefined, {
      threadScopeKey: 'sess-sent\0main',
      onRequestSent: onSent3,
    });
    expect(onSent3).toHaveBeenCalledTimes(1);
  });

  it('composes dcz dictionary compression cleanly across create, continue, 404 thread_not_found replay, and subsequent continue', async () => {
    const DCZ_MAGIC = Buffer.from([0x5e, 0x2a, 0x4d, 0x18, 0x20, 0x00, 0x00, 0x00]);
    const baseUrl = 'https://api.anthropic.com';
    const dictionaries = new Map<string, Buffer>();
    const observed: Array<{
      encoding: string | null;
      dictStore: string | null;
      beta: string | null;
      body: Record<string, unknown>;
    }> = [];
    let callIndex = 0;

    vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const request = new Request(input, init);
      const rawBytes = Buffer.from(await request.arrayBuffer());
      const encoding = request.headers.get('content-encoding');
      const dictStore = request.headers.get('x-dict-store');
      let jsonBytes: Buffer;
      if (encoding === 'zstd') {
        jsonBytes = Buffer.from(zstdDecompressSync(rawBytes));
      } else if (encoding === 'dcz') {
        expect(rawBytes.subarray(0, 8).equals(DCZ_MAGIC)).toBe(true);
        const dictHash = rawBytes.subarray(8, 40).toString('hex');
        const dictionary = dictionaries.get(dictHash);
        expect(dictionary).toBeDefined();
        jsonBytes = Buffer.from(zstdDecompressSync(rawBytes.subarray(40), { dictionary }));
      } else {
        jsonBytes = rawBytes;
      }
      const bodyHash = createHash('sha256').update(jsonBytes).digest('hex');
      if (dictStore === '1') {
        dictionaries.set(bodyHash, jsonBytes);
      }
      const body = JSON.parse(jsonBytes.toString('utf8')) as Record<string, unknown>;
      observed.push({
        encoding,
        dictStore,
        beta: request.headers.get('anthropic-beta'),
        body,
      });

      const current = callIndex;
      callIndex += 1;
      if (current === 2) {
        return new Response(
          JSON.stringify({
            type: 'error',
            error: {
              type: 'not_found_error',
              message: 'Thread expired',
              details: { error_code: 'thread_not_found' },
            },
          }),
          {
            status: 404,
            headers: { 'content-type': 'application/json' },
          },
        );
      }
      const responseId =
        current === 0 ? 'msg_dcz_1' : current === 1 ? 'msg_dcz_2' : current === 3 ? 'msg_dcz_3' : 'msg_dcz_4';
      const replyText = `Reply-${current}`;
      const sse = [
        `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: responseId, type: 'message', role: 'assistant', content: [], model: 'claude-sonnet-4-6', stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: replyText } })}\n\n`,
        `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
      ].join('');
      const responseHeaders: Record<string, string> = { 'content-type': 'text/event-stream' };
      if (dictStore === '1') {
        responseHeaders['x-dict-stored'] = bodyHash;
      }
      return new Response(sse, { status: 200, headers: responseHeaders });
    });

    const provider = new AnthropicChatProvider({
      model: 'claude-sonnet-4-6',
      apiKey: 'YOUR_API_KEY',
      baseUrl,
      anthropicMessageThreads: { mode: 'auto' },
      requestCompression: {
        encoding: 'zstd',
        dictionary: true,
        targets: [baseUrl],
        minBytes: 128,
      },
    });
    const largePrompt = 'shared-context-block '.repeat(120);
    const history: Message[] = [userMsg(`Turn 1 ${largePrompt}`)];

    const r1 = await generate(provider, largePrompt, [sampleTool], history, undefined, {
      threadScopeKey: 'sess-dcz\0main',
    });
    history.push(r1.message, userMsg('Turn 2 tiny delta'));

    const r2 = await generate(provider, largePrompt, [sampleTool], history, undefined, {
      threadScopeKey: 'sess-dcz\0main',
    });
    history.push(r2.message, userMsg('Turn 3 triggers 404 replay'));

    const r3 = await generate(provider, largePrompt, [sampleTool], history, undefined, {
      threadScopeKey: 'sess-dcz\0main',
    });
    history.push(r3.message, userMsg('Turn 4 continues after replay'));

    await generate(provider, largePrompt, [sampleTool], history, undefined, {
      threadScopeKey: 'sess-dcz\0main',
    });

    expect(observed).toHaveLength(5);
    expect(observed[0]!.encoding).toBe('zstd');
    expect(observed[0]!.dictStore).toBe('1');
    expect(observed[0]!.body['thread']).toEqual({ type: 'create' });

    expect(observed[1]!.body['thread']).toEqual({
      type: 'continue',
      previous_message_id: 'msg_dcz_1',
    });
    expect(observed[1]!.body['messages']).toHaveLength(1);

    expect(observed[2]!.body['thread']).toEqual({
      type: 'continue',
      previous_message_id: 'msg_dcz_2',
    });

    expect(observed[3]!.encoding).toBe('dcz');
    expect(observed[3]!.dictStore).toBe('1');
    expect(observed[3]!.beta).toContain('message-threads-2026-08-12');
    expect(observed[3]!.body['thread']).toEqual({ type: 'create' });
    expect(observed[3]!.body['messages']).toHaveLength(5);

    expect(observed[4]!.body['thread']).toEqual({
      type: 'continue',
      previous_message_id: 'msg_dcz_3',
    });
    expect(observed[4]!.body['messages']).toHaveLength(1);
  });

  it.each([
    [
      'Gemini orphaned function response',
      'INVALID_ARGUMENT: Please ensure that function response turn comes immediately after a function call turn.',
      undefined,
    ],
    [
      'Anthropic unexpected tool_use_id without code',
      'messages.0.content.0: unexpected `tool_use_id` found in `tool_result` blocks: toolu_1.',
      undefined,
    ],
    [
      'Anthropic unexpected tool_use_id with invalid_request_error code',
      'messages.0.content.0: unexpected `tool_use_id` found in `tool_result` blocks: toolu_1.',
      'invalid_request_error',
    ],
    [
      'Alternating role phrasing',
      'Messages must alternate between user and assistant.',
      undefined,
    ],
  ] as const)(
    'disables threads and retries full unthreaded history when the endpoint ignores thread on step 1 and fails step 2 continue with %s',
    async (_label, errorMessage, errorCode) => {
      const recorded = stubAnthropicFetch([
        () =>
          okStreamResponse('msg_step1', '', {
            stopReason: 'tool_use',
            toolUse: { id: 'toolu_1', name: 'lookup', inputJson: '{"q":"status"}' },
          }),
        () => threadErrorResponse(400, errorMessage, errorCode),
        () => okStreamResponse('msg_step2_ok', 'Recovered full history'),
        () => okStreamResponse('msg_step3_ok', 'Still unthreaded'),
      ]);
      const provider = new AnthropicChatProvider({
        model: 'claude-sonnet-4-6',
        apiKey: 'YOUR_API_KEY',
        baseUrl: 'https://api.anthropic.com',
        anthropicMessageThreads: { mode: 'auto' },
      });

      const history: Message[] = [userMsg('Check status')];
      const r1 = await generate(provider, 'Sys', [sampleTool], history, undefined, {
        threadScopeKey: 'sess-proxy-ignore\0main',
      });
      history.push(r1.message, {
        role: 'tool',
        toolCallId: 'toolu_1',
        content: [{ type: 'text', text: 'ok' }],
        toolCalls: [],
      });
      const r2 = await generate(provider, 'Sys', [sampleTool], history, undefined, {
        threadScopeKey: 'sess-proxy-ignore\0main',
      });
      history.push(r2.message, userMsg('Next question'));
      const r3 = await generate(provider, 'Sys', [sampleTool], history, undefined, {
        threadScopeKey: 'sess-proxy-ignore\0main',
      });

      expect(r2.message.content).toEqual([{ type: 'text', text: 'Recovered full history' }]);
      expect(r3.message.content).toEqual([{ type: 'text', text: 'Still unthreaded' }]);
      expect(recorded).toHaveLength(4);
      expect(recorded[0]!.body['thread']).toEqual({ type: 'create' });
      expect(recorded[1]!.body['thread']).toEqual({ type: 'continue', previous_message_id: 'msg_step1' });
      expect(recorded[2]!.body).not.toHaveProperty('thread');
      expect(recorded[2]!.headers.get('anthropic-beta') ?? '').not.toContain('message-threads-2026-08-12');
      expect((recorded[2]!.body['messages'] as unknown[]).length).toBe(3);
      expect(recorded[2]!.body['system']).toBeDefined();
      expect(recorded[2]!.body['tools']).toBeDefined();
      expect(recorded[3]!.body).not.toHaveProperty('thread');
      expect(recorded[3]!.headers.get('anthropic-beta') ?? '').not.toContain('message-threads-2026-08-12');
    },
  );

  it('does not trigger orphaned-delta fallback on create requests', async () => {
    const recorded = stubAnthropicFetch([
      () =>
        threadErrorResponse(
          400,
          'messages.0.content.0: unexpected `tool_use_id` found in `tool_result` blocks: toolu_1.',
          'invalid_request_error',
        ),
    ]);
    const provider = new AnthropicChatProvider({
      model: 'claude-sonnet-4-6',
      apiKey: 'YOUR_API_KEY',
      baseUrl: 'https://api.anthropic.com',
      anthropicMessageThreads: { mode: 'auto' },
    });
    await expect(
      generate(provider, 'Sys', [sampleTool], [userMsg('Check status')], undefined, {
        threadScopeKey: 'sess-create-err\0main',
      }),
    ).rejects.toThrow(/unexpected `tool_use_id`/);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.body['thread']).toEqual({ type: 'create' });
    expect(classifyAnthropicThreadError(new Error('non-api'), 'create')).toEqual({ kind: 'passthrough' });
  });
});

describe('Responses native input_audio wire encoding', () => {
  const VALID_B64 = Buffer.from('RIFF-fixture-audio-bytes').toString('base64');

  it.each([
    ['audio/wav', 'audio/wav'],
    ['audio/mpeg', 'audio/mpeg'],
    ['audio/mp4', 'audio/mp4'],
    ['audio/webm', 'audio/webm'],
    ['audio/ogg', 'audio/ogg'],
    ['audio/x-wav', 'audio/wav'],
    ['audio/wave', 'audio/wav'],
    ['audio/vnd.wave', 'audio/wav'],
    ['audio/mp3', 'audio/mpeg'],
    ['audio/m4a', 'audio/mp4'],
    ['audio/x-m4a', 'audio/mp4'],
    ['AUDIO/WAV', 'audio/wav'],
  ])('maps %s to the canonical input_audio container %s', (inputMime, canonicalMime) => {
    expect(mapAudioUrlToInputItem(`data:${inputMime};base64,${VALID_B64}`)).toEqual({
      type: 'input_audio',
      audio_url: `data:${canonicalMime};base64,${VALID_B64}`,
    });
  });

  it.each([
    `data:audio/wav;base64,${VALID_B64.slice(0, -3)}`,
    `data:audio/wav;base64,${VALID_B64.slice(0, 2)}=`,
    `data:audio/wav;base64,${VALID_B64}A`,
    `data:audio/wav;base64,${VALID_B64.slice(0, -2)}!!`,
    `data:audio/wav;base64,${VALID_B64}extra=padding`,
    'data:audio/wav;base64,',
    `data:audio/flac;base64,${VALID_B64}`,
    `data:audio/aac;base64,${VALID_B64}`,
    `data:audio/opus;base64,${VALID_B64}`,
    `data:audio/wav,${VALID_B64}`,
    `https://files.example.test/audio.wav`,
    `kimi-file://audio/file-abc123`,
    'data:;base64,AAAA',
  ])('rejects unsendable audio url %s', (url) => {
    expect(mapAudioUrlToInputItem(url)).toBeNull();
  });

  function audioHistory(url: string): Message[] {
    return [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'transcribe this' },
          { type: 'audio_url', audioUrl: { url } },
        ],
        toolCalls: [],
      },
    ];
  }

  it('serializes a user-message audio part as a native input_audio block in place', async () => {
    const provider = new OpenAIResponsesChatProvider({ model: 'gpt-5-codex', apiKey: 'sk-probe', audioIn: true });
    const body = await captureResponsesBody(provider, undefined, audioHistory(`data:audio/mpeg;base64,${VALID_B64}`));
    const input = body['input'] as Array<Record<string, unknown>>;
    const content = input.at(-1)!['content'] as Array<Record<string, unknown>>;
    expect(content).toEqual([
      { type: 'input_text', text: 'transcribe this' },
      { type: 'input_audio', audio_url: `data:audio/mpeg;base64,${VALID_B64}` },
    ]);
  });

  it('omits audio with an explicit placeholder when audioIn is disabled', async () => {
    const provider = new OpenAIResponsesChatProvider({ model: 'gpt-5-codex', apiKey: 'sk-probe', audioIn: false });
    const body = await captureResponsesBody(provider, undefined, audioHistory(`data:audio/mpeg;base64,${VALID_B64}`));
    const input = body['input'] as Array<Record<string, unknown>>;
    const content = input.at(-1)!['content'] as Array<Record<string, unknown>>;
    expect(content).toEqual([
      { type: 'input_text', text: 'transcribe this' },
      { type: 'input_text', text: '(audio omitted: unsupported or unsendable audio source)' },
    ]);
    expect(JSON.stringify(content)).not.toContain('input_audio');
  });

  it('omits audio by default when audioIn is not explicitly enabled', async () => {
    const provider = new OpenAIResponsesChatProvider({ model: 'gpt-5-codex', apiKey: 'sk-probe' });
    const body = await captureResponsesBody(provider, undefined, audioHistory(`data:audio/mpeg;base64,${VALID_B64}`));
    const input = body['input'] as Array<Record<string, unknown>>;
    const content = input.at(-1)!['content'] as Array<Record<string, unknown>>;
    expect(content).toEqual([
      { type: 'input_text', text: 'transcribe this' },
      { type: 'input_text', text: '(audio omitted: unsupported or unsendable audio source)' },
    ]);
    expect(JSON.stringify(content)).not.toContain('input_audio');
  });

  it.each([
    ['length % 4 = 2 unpadded', 'QUJDQUJDQQ'],
    ['length % 4 = 3 unpadded', 'QUJDQUJDQUE'],
  ])('rejects non-canonical RFC 4648 base64 with %s', (_label, base64) => {
    expect(mapAudioUrlToInputItem(`data:audio/wav;base64,${base64}`)).toBeNull();
  });

  it('omits unsupported audio containers with a placeholder instead of forging a MIME', async () => {
    const provider = new OpenAIResponsesChatProvider({ model: 'gpt-5-codex', apiKey: 'sk-probe', audioIn: true });
    const body = await captureResponsesBody(provider, undefined, audioHistory(`data:audio/flac;base64,${VALID_B64}`));
    const input = body['input'] as Array<Record<string, unknown>>;
    const content = input.at(-1)!['content'] as Array<Record<string, unknown>>;
    expect(content.at(-1)).toEqual({ type: 'input_text', text: '(audio omitted: unsupported or unsendable audio source)' });
  });

  it('keeps function_call_output audio in place with call_id and ordering', async () => {
    const provider = new OpenAIResponsesChatProvider({ model: 'gpt-5-codex', apiKey: 'sk-probe', audioIn: true });
    const wavUrl = `data:audio/wav;base64,${VALID_B64}`;
    const mp3Url = `data:audio/mp3;base64,${VALID_B64}`;
    const history: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'process both clips' }], toolCalls: [] },
      {
        role: 'assistant',
        content: [],
        toolCalls: [
          { type: 'function', id: 'call_first', name: 'ReadMediaFile', arguments: '{"path":"first.wav"}' },
          { type: 'function', id: 'call_second', name: 'ReadMediaFile', arguments: '{"path":"second.mp3"}' },
        ],
      },
      {
        role: 'tool',
        toolCallId: 'call_first',
        content: [
          { type: 'text', text: 'first clip transcript: ' },
          { type: 'audio_url', audioUrl: { url: wavUrl } },
          { type: 'text', text: 'end of first' },
        ],
        toolCalls: [],
      },
      {
        role: 'tool',
        toolCallId: 'call_second',
        content: [{ type: 'audio_url', audioUrl: { url: mp3Url } }],
        toolCalls: [],
      },
    ];
    const body = await captureResponsesBody(provider, undefined, history);
    const input = body['input'] as Array<Record<string, unknown>>;
    const outputs = input.filter((item) => item['type'] === 'function_call_output');
    expect(outputs.map((item) => item['call_id'])).toEqual(['call_first', 'call_second']);
    expect(outputs[0]!['output']).toEqual([
      { type: 'input_text', text: 'first clip transcript: ' },
      { type: 'input_audio', audio_url: `data:audio/wav;base64,${VALID_B64}` },
      { type: 'input_text', text: 'end of first' },
    ]);
    expect(outputs[1]!['output']).toEqual([
      { type: 'input_audio', audio_url: `data:audio/mpeg;base64,${VALID_B64}` },
    ]);
    expect(JSON.stringify(body)).not.toContain('input_file');
  });

  it('keeps video parts omitted without forging input_video', async () => {
    const provider = new OpenAIResponsesChatProvider({ model: 'gpt-5-codex', apiKey: 'sk-probe', audioIn: true });
    const history: Message[] = [
      {
        role: 'user',
        content: [
          { type: 'video_url', videoUrl: { url: `data:video/mp4;base64,${VALID_B64}` } },
        ],
        toolCalls: [],
      },
    ];
    const body = await captureResponsesBody(provider, undefined, history);
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('input_video');
    expect(serialized).toContain('(video omitted: not supported by this provider)');
  });

  it('substitutes truncated audio with the omission placeholder in user and tool messages even when audioIn is enabled', async () => {
    const provider = new OpenAIResponsesChatProvider({ model: 'gpt-5-codex', apiKey: 'sk-probe', audioIn: true });
    const validMpegUrl = `data:audio/mpeg;base64,${VALID_B64}`;
    const history: Message[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'transcribe this' },
          { type: 'audio_url', audioUrl: { url: validMpegUrl, truncated: true } },
        ],
        toolCalls: [],
      },
      {
        role: 'assistant',
        content: [],
        toolCalls: [{ type: 'function', id: 'call_audio', name: 'ReadMediaFile', arguments: '{"path":"clip.mp3"}' }],
      },
      {
        role: 'tool',
        toolCallId: 'call_audio',
        content: [
          { type: 'text', text: 'clip transcript: ' },
          { type: 'audio_url', audioUrl: { url: validMpegUrl, truncated: true } },
        ],
        toolCalls: [],
      },
    ];
    const body = await captureResponsesBody(provider, undefined, history);
    const input = body['input'] as Array<Record<string, unknown>>;
    const userContent = input.find((item) => item['type'] === 'message' && item['role'] === 'user')!['content'] as Array<Record<string, unknown>>;
    expect(userContent).toEqual([
      { type: 'input_text', text: 'transcribe this' },
      { type: 'input_text', text: TRUNCATED_AUDIO_OMITTED_TEXT },
    ]);
    const toolOutput = input.find((item) => item['type'] === 'function_call_output')!['output'] as Array<Record<string, unknown>>;
    expect(toolOutput).toEqual([
      { type: 'input_text', text: 'clip transcript: ' },
      { type: 'input_text', text: TRUNCATED_AUDIO_OMITTED_TEXT },
    ]);
    expect(JSON.stringify(body)).not.toContain('input_audio');
  });

  it('substitutes truncated audio with the omission placeholder in extract_text pending media even when audioIn is disabled', async () => {
    const provider = new OpenAIResponsesChatProvider({
      model: 'gpt-5-codex',
      apiKey: 'sk-probe',
      audioIn: false,
      toolMessageConversion: 'extract_text',
    });
    const validMpegUrl = `data:audio/mpeg;base64,${VALID_B64}`;
    const history: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'inspect the clip' }], toolCalls: [] },
      {
        role: 'assistant',
        content: [],
        toolCalls: [{ type: 'function', id: 'call_audio', name: 'ReadMediaFile', arguments: '{"path":"clip.mp3"}' }],
      },
      {
        role: 'tool',
        toolCallId: 'call_audio',
        content: [
          { type: 'text', text: 'clip transcript: done' },
          { type: 'audio_url', audioUrl: { url: validMpegUrl, truncated: true } },
        ],
        toolCalls: [],
      },
    ];
    const body = await captureResponsesBody(provider, undefined, history);
    const input = body['input'] as Array<Record<string, unknown>>;
    const toolOutput = input.find((item) => item['type'] === 'function_call_output')!['output'];
    expect(toolOutput).toBe('clip transcript: done');
    const syntheticUser = input.find((item) => item['type'] === 'message' && item['role'] === 'user' &&
      Array.isArray(item['content']) && (item['content'] as Array<Record<string, unknown>>).length > 1);
    expect(syntheticUser).toBeDefined();
    expect(syntheticUser!['content']).toEqual([
      { type: 'input_text', text: 'Attached media from tool result:' },
      { type: 'input_text', text: TRUNCATED_AUDIO_OMITTED_TEXT },
    ]);
    expect(JSON.stringify(body)).not.toContain('input_audio');
  });
});
