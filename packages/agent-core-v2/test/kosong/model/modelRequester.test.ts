import { createServer } from 'node:http';
import { text } from 'node:stream/consumers';

import { describe, expect, it, vi } from 'vitest';
import { AnthropicChatProvider } from '#/kosong/provider/bases/anthropic/anthropic';
import { TestInstantiationService } from '#/_base/di/test';
import { SyncDescriptor } from '#/_base/di/descriptors';
import { IConfigService } from '#/app/config/config';
import { IRequestGovernance } from '#/app/requestGovernance/requestGovernance';
import { RequestGovernanceService } from '#/app/requestGovernance/requestGovernanceService';
import { StubConfigService } from '../stubs';
import type OpenAI from 'openai';
import { OpenAIResponsesChatProvider } from '#/kosong/provider/bases/openai/openai-responses';
import { OpenAILegacyChatProvider } from '#/kosong/provider/bases/openai/openai-legacy';
import { ProtocolAdapterRegistry } from '#/kosong/provider/protocolAdapterRegistry';

import { attachErrorDetails, isError2 } from '#/_base/errors/errors';
import { toErrorPayload } from '#/_base/errors/serialize';
import type { LLMStreamTapObserver } from '#/kosong/contract/extensionHooks';
import { APIStatusError, createAbortError } from '#/kosong/contract/errors';
import type { DynamicProviderContribution, DynamicProtocolBaseContribution } from '#/kosong/protocol/extensionRegistry';
import type { ProtocolBaseDefinition } from '#/kosong/protocol/protocolBase';
import type { Message, StreamedMessagePart } from '#/kosong/contract/message';
import type {
  ChatProvider,
  GenerateOptions,
  StreamedMessage,
} from '#/kosong/contract/provider';
import type { Tool } from '#/kosong/contract/tool';
import type { ResponsesRequestTransport } from '#/kosong/contract/responsesTransport';
import { emptyUsage, type TokenUsage } from '#/kosong/contract/usage';
import { ProtocolErrors } from '#/kosong/protocol/errors';
import type { IProtocolAdapterRegistry } from '#/kosong/protocol/protocol';
import type { Model } from '#/kosong/model/catalog';
import type { ModelRequestEvent, ModelRequestInput, ModelRequestParams } from '#/kosong/model/modelRequester';
import { effectiveMaxCompletionTokens } from '#/kosong/model/modelRequester';
import { buildStreamTiming, ModelRequesterImpl as ProductionModelRequester } from '#/kosong/model/modelRequesterImpl';

class ModelRequesterImpl extends ProductionModelRequester {
  override request(input: ModelRequestInput, signal?: AbortSignal, params?: ModelRequestParams): AsyncIterable<ModelRequestEvent> {
    return super.request(input, signal, { ...params, attribution: params?.attribution ?? {
      logicalRequestId: 'fixture-request', sessionId: 'fixture-session', agentId: 'main', purpose: 'test', waitBudget: { waitedMs: 0 },
    } });
  }
}

class FakeChatProvider implements ChatProvider {
  readonly name = 'fake-base';
  readonly modelName = 'fake-model';
  readonly thinkingEffort = null;

  uploadImage?: ChatProvider['uploadImage'];
  uploadVideo?: ChatProvider['uploadVideo'];

  readonly calls: Array<{
    systemPrompt: string;
    tools: Tool[];
    history: unknown;
    options?: GenerateOptions;
  }> = [];

  handler: (callIndex: number) => Promise<StreamedMessage> = () =>
    Promise.resolve(streamOf([{ type: 'text', text: 'hello' }]));

  async generate(
    systemPrompt: string,
    tools: Tool[],
    history: Message[],
    options?: GenerateOptions,
  ): Promise<StreamedMessage> {
    this.calls.push({ systemPrompt, tools, history, options });
    options?.onRequestStart?.();
    options?.onRequestSent?.();
    const stream = await this.handler(this.calls.length - 1);
    return stream;
  }
}

function streamOf(
  parts: readonly StreamedMessagePart[],
  options: {
    readonly usage?: TokenUsage;
    readonly finishReason?: StreamedMessage['finishReason'];
    readonly rawFinishReason?: string | null;
    readonly id?: string | null;
    readonly traceId?: string | null;
  } = {},
): StreamedMessage {
  return {
    id: options.id ?? 'msg-1',
    usage: options.usage ?? emptyUsage(),
    finishReason: options.finishReason ?? 'completed',
    rawFinishReason: options.rawFinishReason ?? 'stop',
    traceId: options.traceId ?? null,
    async *[Symbol.asyncIterator]() {
      for (const part of parts) {
        yield part;
      }
    },
  };
}

function registryReturning(provider: ChatProvider): IProtocolAdapterRegistry {
  return {
    _serviceBrand: undefined,
    supportedProtocols: () => [],
    resolveAdapterIdentity: () => {
      throw new Error('not needed');
    },
    resolveProviderBaseId: () => {
      throw new Error('not needed');
    },
    resolveCapability: () => {
      throw new Error('not needed');
    },
    createChatProvider: () => provider,
  } as unknown as IProtocolAdapterRegistry;
}

function modelWith(authProvider: Model['authProvider']): Model {
  return {
    id: 'm1',
    name: 'fake-model',
    aliases: [],
    protocol: 'openai',
    headers: {},
    capabilities: {
      image_in: false,
      video_in: false,
      audio_in: false,
      thinking: false,
      tool_use: true,
      max_context_tokens: 128000,
    },
    maxContextSize: 128000,
    alwaysThinking: false,
    providerType: 'fake',
    providerName: 'fake',
    imagePolicy: {
      acceptedTypes: new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']),
      convertUnsupported: 'off',
    },
    authProvider,
  };
}

const staticAuth = (apiKey?: string): Model['authProvider'] => ({
  canRefresh: false,
  getAuth: () =>
    Promise.resolve(apiKey === undefined ? undefined : { apiKey }),
});

async function collect(stream: AsyncIterable<ModelRequestEvent>): Promise<ModelRequestEvent[]> {
  const events: ModelRequestEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

const INPUT = { systemPrompt: 'sys', tools: [], messages: [] };

function promiseGate<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('ModelRequesterImpl request execution', () => {
  it('rejects buffered old parts after abort instead of draining them into a later consumer', async () => {
    const provider = new FakeChatProvider();
    provider.handler = async () => streamOf(Array.from({ length: 200 }, (_, index) => ({ type: 'text', text: String(index) })));
    const release = vi.fn();
    const controller = new AbortController();
    const requester = new ModelRequesterImpl(modelWith(staticAuth()), registryReturning(provider), {
      acquire: async () => ({ release }),
    });
    const iterator = requester.request(INPUT, controller.signal)[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toMatchObject({ type: 'part' });
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
    controller.abort();
    await expect(iterator.next()).rejects.toMatchObject({ name: 'AbortError' });
    await iterator.return!();
    expect(provider.calls).toHaveLength(1);
  });

  it('redacts gateway error details and causes without changing retry metadata or model output', async () => {
    const apiKey = 'synthetic-gateway-secret';
    const provider = new FakeChatProvider();
    const error = new APIStatusError(429, `Rejected ${apiKey}`, apiKey, 2500);
    error.cause = new Error(`Upstream: ${apiKey}`);
    attachErrorDetails(error, { upstream_retryable: false, diagnostics: [{ text: apiKey }] });
    provider.handler = async (index) => {
      if (index === 0) throw error;
      return streamOf([{ type: 'text', text: apiKey }]);
    };
    const requester = new ModelRequesterImpl(modelWith({
      canRefresh: false,
      getAuth: async () => ({ apiKey, gateway: { auth: 'key', baseUrl: 'https://example.test', revision: 'rev', protocol: 'openai' } }),
    }), registryReturning(provider));
    await expect(collect(requester.request(INPUT))).rejects.toBe(error);
    const payload = toErrorPayload(error);
    expect(payload).toMatchObject({ code: 'provider.rate_limit', details: { statusCode: 429, retryAfterMs: 2500, upstream_retryable: false }, cause: { message: expect.stringContaining('Upstream') } });
    expect(JSON.stringify([payload, error, error.stack])).not.toContain(apiKey);
    const events = await collect(requester.request(INPUT));
    expect(events).toContainEqual(expect.objectContaining({ type: 'part', part: { type: 'text', text: apiKey } }));
  });

  it('does not refresh or replay an unauthorized request when retry is never', async () => {
    const provider = new FakeChatProvider();
    const error = new APIStatusError(401, 'fixture auth failure');
    provider.handler = async () => { throw error; };
    const getAuth = vi.fn(async () => ({ apiKey: 'example-key' }));
    const requester = new ModelRequesterImpl(modelWith({ canRefresh: true, getAuth }), registryReturning(provider));
    await expect(collect(requester.request(INPUT, undefined, { retry: 'never' }))).rejects.toBe(error);
    expect(getAuth).toHaveBeenCalledOnce();
    expect(provider.calls).toHaveLength(1);
  });

  it('does not refresh or replay an unauthorized request after cancellation', async () => {
    const provider = new FakeChatProvider();
    const entered = promiseGate<void>();
    const finish = promiseGate<StreamedMessage>();
    provider.handler = () => { entered.resolve(); return finish.promise; };
    const getAuth = vi.fn(async () => ({ apiKey: 'example-key' }));
    const requester = new ModelRequesterImpl(modelWith({ canRefresh: true, getAuth }), registryReturning(provider));
    const controller = new AbortController();
    const result = collect(requester.request(INPUT, controller.signal));
    const rejected = expect(result).rejects.toMatchObject({ name: 'AbortError' });
    await entered.promise;
    controller.abort();
    finish.reject(new APIStatusError(401, 'cancelled request'));
    await rejected;
    expect(getAuth).toHaveBeenCalledOnce();
    expect(provider.calls).toHaveLength(1);
  });

  it.each(['openai', 'openai_responses'] as const)('omits speculative %s output fields and preserves real ceilings on the wire', async (protocol) => {
    const payloads: Record<string, unknown>[] = [];
    const client = {
      chat: { completions: { create: (params: Record<string, unknown>) => {
        payloads.push(params);
        return { withResponse: async () => ({
          response: new Response(),
          data: { id: 'chat-1', choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] },
        }) };
      } } },
      responses: { create: async (params: Record<string, unknown>) => {
        payloads.push(params);
        return { async *[Symbol.asyncIterator]() {
          yield { type: 'response.output_text.delta', delta: 'ok' };
          yield { type: 'response.completed', response: { id: 'response-1', status: 'completed', output: [] } };
        } };
      } },
    } as unknown as OpenAI;
    const provider = protocol === 'openai'
      ? new OpenAILegacyChatProvider({ apiKey: '', model: 'example-model', stream: false, clientFactory: () => client })
      : new OpenAIResponsesChatProvider({ apiKey: '', model: 'example-model', clientFactory: () => client });
    const model = { ...modelWith(staticAuth()), protocol };
    const requester = new ModelRequesterImpl(model, registryReturning(provider));
    await collect(requester.request(INPUT));
    await collect(new ModelRequesterImpl({ ...model, maxContextSize: 0 }, registryReturning(provider)).request(INPUT));
    await collect(requester.request(INPUT, undefined, { maxCompletionTokens: 600 }));
    await collect(new ModelRequesterImpl({ ...model, maxOutputSize: 800 }, registryReturning(provider)).request(INPUT));
    await collect(requester.request(INPUT, undefined, { usedContextTokens: 127500, usedContextTokensTrusted: true }));
    await collect(requester.request(INPUT, undefined, { usedContextTokens: 127500, usedContextTokensTrusted: false }));
    await collect(requester.request(INPUT, undefined, { maxContextTokens: 900, usedContextTokens: 700, usedContextTokensTrusted: true }));
    const largeWindow = { ...model, maxContextSize: 300000 };
    await collect(new ModelRequesterImpl(largeWindow, registryReturning(provider)).request(INPUT, undefined, { maxCompletionTokens: 200000 }));
    await collect(new ModelRequesterImpl({ ...largeWindow, maxOutputSize: 150000 }, registryReturning(provider)).request(INPUT, undefined, { maxCompletionTokens: 200000 }));
    await collect(new ModelRequesterImpl(largeWindow, registryReturning(provider)).request(INPUT, undefined, {
      maxCompletionTokens: 200000, usedContextTokens: 250000, usedContextTokensTrusted: true,
    }));
    const field = protocol === 'openai' ? 'max_tokens' : 'max_output_tokens';
    expect(payloads.map((payload) => payload[field])).toEqual([undefined, undefined, 600, 800, 500, undefined, 200, 200000, 150000, 50000]);
    for (const index of [0, 1, 5]) {
      expect(payloads[index]).not.toHaveProperty('max_tokens');
      expect(payloads[index]).not.toHaveProperty('max_completion_tokens');
      expect(payloads[index]).not.toHaveProperty('max_output_tokens');
    }
  });
  it('uses model tier as a default beneath resolved request overrides without leaking to another model', async () => {
    const provider = new FakeChatProvider();
    const model = modelWith(staticAuth());
    const priority = new ModelRequesterImpl({ ...model, serviceTier: 'priority' }, registryReturning(provider));
    await collect(priority.request(INPUT, undefined, { serviceTier: 'flex', requestParams: { service_tier: 'default' } }));
    await collect(priority.request(INPUT));
    const ordinary = new ModelRequesterImpl(model, registryReturning(provider));
    await collect(ordinary.request(INPUT));
    await collect(ordinary.request(INPUT, undefined, { serviceTier: 'flex' }));
    expect(provider.calls.map((call) => call.options?.serviceTier)).toEqual(['flex', 'priority', undefined, 'flex']);
  });

  it('applies configured zero, API default, false extras and output preference to direct and profiled requests', async () => {
    const provider = new FakeChatProvider();
    const requester = new ModelRequesterImpl({
      ...modelWith(staticAuth()), maxCompletionTokens: 16384, maxOutputSize: 32768,
      requestParams: { temperature: 0.7, top_p: 0.8, feature_enabled: false },
      generationParameters: { temperature: 0, topP: { kind: 'api_default' }, maxCompletionTokens: 16384 },
    }, registryReturning(provider));
    await collect(requester.request(INPUT));
    await collect(requester.request(INPUT, undefined, { maxCompletionTokens: 12000, usedContextTokens: 118000 }));
    expect(provider.calls[0]?.options).toMatchObject({
      sampling: { temperature: 0, topP: undefined }, maxCompletionTokens: 16384,
      requestParams: { feature_enabled: false, temperature: 0.7 },
    });
    expect(provider.calls[0]?.options?.requestParams).not.toHaveProperty('top_p');
    expect(provider.calls[1]?.options?.maxCompletionTokens).toBe(10000);
    await collect(requester.request(INPUT, undefined, { requestParams: { top_p: 0.3 } }));
    expect(provider.calls[2]?.options?.requestParams?.['top_p']).toBe(0.3);
    await expect(collect(requester.request(INPUT, undefined, { usedContextTokens: 128000 })))
      .rejects.toThrow('no remaining context');
    expect(provider.calls).toHaveLength(3);
  });

  it('does not turn an unconfigured output preference into the full context size', async () => {
    const provider = new FakeChatProvider();
    const requester = new ModelRequesterImpl(modelWith(staticAuth()), registryReturning(provider));
    await collect(requester.request(INPUT));
    expect(provider.calls[0]?.options?.maxCompletionTokens).toBeUndefined();
    await collect(requester.request(INPUT, undefined, { usedContextTokens: 0 }));
    expect(provider.calls[1]?.options?.maxCompletionTokens).toBeUndefined();
    await collect(requester.request(INPUT, undefined, { maxContextTokens: 20000, usedContextTokens: 18000 }));
    expect(provider.calls[2]?.options?.maxCompletionTokens).toBe(2000);
  });

  it('lets unknown windows and unverified estimates reach the provider but rejects a measured full window', async () => {
    const provider = new FakeChatProvider();
    const requester = new ModelRequesterImpl(modelWith(staticAuth()), registryReturning(provider));
    await collect(requester.request(INPUT, undefined, {
      maxContextTokens: 0, usedContextTokens: 20, maxCompletionTokens: 500,
    }));
    expect(provider.calls[0]?.options?.maxCompletionTokens).toBe(500);

    await collect(requester.request(INPUT, undefined, {
      maxContextTokens: 2000, usedContextTokens: 21000,
      usedContextTokensTrusted: false, maxCompletionTokens: 500,
    }));
    expect(provider.calls[1]?.options?.maxCompletionTokens).toBe(500);
    expect(provider.calls[1]?.options?.usedContextTokens).toBeUndefined();
    expect(provider.calls[1]?.options?.maxContextTokens).toBe(2000);

    await expect(collect(requester.request(INPUT, undefined, {
      maxContextTokens: 2000, usedContextTokens: 2000,
      usedContextTokensTrusted: true, maxCompletionTokens: 500,
    }))).rejects.toThrow('no remaining context');
    expect(provider.calls).toHaveLength(2);
  });

  it('sends resolved sampling and tier while clamping the final Responses output to remaining context', async () => {
    let payload: unknown;
    const provider = new OpenAIResponsesChatProvider({
      apiKey: '', model: 'example-model', baseUrl: 'https://example.test/v1',
      clientFactory: () => ({ responses: { create: async (params: unknown) => {
        payload = params;
        return { async *[Symbol.asyncIterator]() {
          yield { type: 'response.output_text.delta', delta: 'ok' };
          yield { type: 'response.completed', response: { id: 'response-1', status: 'completed', output: [] } };
        } };
      } } }) as unknown as OpenAI,
    });
    const requester = new ModelRequesterImpl({
      ...modelWith(staticAuth()), protocol: 'openai_responses', serviceTier: 'priority',
      requestParams: { tools: [{ type: 'web_search' }, { type: 'x_search' }] },
    }, registryReturning(provider));
    await collect(requester.request(INPUT, undefined, {
      serviceTier: 'flex', sampling: { temperature: 0.4, topP: 0.8 },
      maxCompletionTokens: 500, maxContextTokens: 1200, usedContextTokens: 1000,
      requestParams: { temperature: 0.9, max_output_tokens: 999999, seed: 42 },
    }));
    expect(payload).toMatchObject({
      model: 'example-model', service_tier: 'flex', temperature: 0.4, top_p: 0.8,
      max_output_tokens: 200, seed: 42, tools: [{ type: 'web_search' }, { type: 'x_search' }],
    });
  });

  it('keeps hosted search declarations off other protocols when a model changes protocol', async () => {
    const provider = new FakeChatProvider();
    const requester = new ModelRequesterImpl({
      ...modelWith(staticAuth()), protocol: 'openai', requestParams: { seed: 42, tools: [{ type: 'web_search' }] },
    }, registryReturning(provider));
    await collect(requester.request(INPUT));
    expect(provider.calls[0]?.options?.requestParams).toEqual({ seed: 42 });
  });

  it('shapes ChatGPT Codex Responses requests without carrying public API output limits', async () => {
    const payloads: Record<string, unknown>[] = [];
    const provider = new OpenAIResponsesChatProvider({
      apiKey: '', model: 'gpt-5.5', baseUrl: 'https://chatgpt.com/backend-api/codex',
      clientFactory: () => ({ responses: { create: async (params: unknown) => {
        payloads.push(params as Record<string, unknown>);
        return { async *[Symbol.asyncIterator]() {
          yield { type: 'response.output_text.delta', delta: 'ok' };
          yield { type: 'response.completed', response: { id: 'response-1', status: 'completed', output: [] } };
        } };
      } } }) as unknown as OpenAI,
    });
    const requester = new ModelRequesterImpl(modelWith(staticAuth('test-token')), registryReturning(provider));
    await collect(requester.request(INPUT, undefined, { maxCompletionTokens: 512 }));
    expect(payloads[0]).toMatchObject({
      model: 'gpt-5.5', instructions: 'sys', text: { verbosity: 'low' },
      include: ['reasoning.encrypted_content'], parallel_tool_calls: true,
      store: false, stream: true,
    });
    expect(payloads[0]).not.toHaveProperty('max_output_tokens');
    expect(payloads[0]).not.toHaveProperty('tools');
    expect(payloads[0]).not.toHaveProperty('tool_choice');
    await collect(requester.request({ ...INPUT, tools: [{ name: 'probe', description: 'Probe', parameters: {} }] }));
    expect(payloads[1]?.['tools']).toEqual([{
      type: 'function', name: 'probe', description: 'Probe', parameters: {}, strict: false,
    }]);
    expect(payloads[1]?.['tool_choice']).toBe('auto');
  });

  it('passes configured static keys through the normal auth path', async () => {
    const provider = new FakeChatProvider();
    const requester = new ModelRequesterImpl(modelWith(staticAuth('sk-old')), registryReturning(provider));
    await collect(requester.request(INPUT));
    expect(provider.calls[0]?.options?.auth).toEqual({ apiKey: 'sk-old' });
  });

  it('maps ModelRequestParams onto GenerateOptions 1:1', async () => {
    const provider = new FakeChatProvider();
    const requester = new ModelRequesterImpl(modelWith(staticAuth('sk-1')), registryReturning(provider));
    const signal = AbortSignal.timeout(1000);
    const responsesTransport: ResponsesRequestTransport = {
      request: async () => ({ async *[Symbol.asyncIterator]() {} }),
      commitResponse: vi.fn(),
      close: vi.fn(),
    };

    await collect(
      requester.request(
        { ...INPUT, responseFormat: { type: 'json_object' } },
        signal,
        {
          cacheKey: 'session-1',
          serviceTier: 'priority',
          headers: {
            'x-kiki-session-id': 'session-1',
            'x-kiki-agent-id': 'agent-1',
          },
          requestParams: {
            seed: 42,
            enabled: true,
            'X-Kiki-Agent-Id': 'spoofed-agent',
          },
          sampling: { temperature: 0.5, topP: 0.9 },
          thinkingEffort: 'high',
          thinkingKeep: 'all',
          maxCompletionTokens: 1024,
          usedContextTokens: 5000,
          maxContextTokens: 128000,
          requestIdentity: {
            responsesClientMetadata: { turn_id: '00000000-0000-7000-8000-000000000004' },
          },
          responsesTransport,
        },
      ),
    );

    expect(provider.calls).toHaveLength(1);
    const options = provider.calls[0]!.options;
    expect(options?.signal?.aborted).toBe(signal.aborted);
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    expect(options?.auth).toEqual({ apiKey: 'sk-1' });
    expect(options?.cacheKey).toBe('session-1');
    expect(options?.serviceTier).toBe('priority');
    expect(options?.headers).toEqual({
      'x-kiki-session-id': 'session-1',
      'x-kiki-agent-id': 'agent-1',
    });
    expect(options?.requestParams).toEqual({ seed: 42, enabled: true });
    expect(options?.sampling).toEqual({ temperature: 0.5, topP: 0.9 });
    expect(options?.thinking).toEqual({ effort: 'high', keep: 'all' });
    expect(options?.maxCompletionTokens).toBe(1024);
    expect(options?.usedContextTokens).toBe(5000);
    expect(options?.maxContextTokens).toBe(128000);
    expect(options?.responseFormat).toEqual({ type: 'json_object' });
    expect(options?.requestIdentity?.responsesClientMetadata).toEqual({
      turn_id: '00000000-0000-7000-8000-000000000004',
    });
    expect(options?.responsesTransport).toBe(responsesTransport);
  });

  it('omits the thinking intent when no effort is requested', async () => {
    const provider = new FakeChatProvider();
    const requester = new ModelRequesterImpl(modelWith(staticAuth()), registryReturning(provider));
    await collect(requester.request(INPUT));
    expect(provider.calls[0]?.options?.thinking).toBeUndefined();
    expect(provider.calls[0]?.options?.auth).toBeUndefined();
  });

  it('streams part, usage, finish, and timing events', async () => {
    const provider = new FakeChatProvider();
    provider.handler = () =>
      Promise.resolve(
        streamOf([{ type: 'text', text: 'hi' }], {
          usage: { ...emptyUsage(), output: 7 },
          id: 'msg-42',
          traceId: 'trace-1',
        }),
      );
    const traceIds: Array<string | null> = [];
    const requester = new ModelRequesterImpl(modelWith(staticAuth()), registryReturning(provider));
    const events = await collect(
      requester.request(INPUT, undefined, { onTraceId: (id) => traceIds.push(id) }),
    );

    const types = events.map((e) => e.type);
    expect(types).toEqual(['part', 'usage', 'finish', 'timing']);
    const usage = events.find((e) => e.type === 'usage');
    expect(usage).toMatchObject({ usage: { output: 7 }, model: 'fake-model' });
    const finish = events.find((e) => e.type === 'finish');
    expect(finish).toMatchObject({ id: 'msg-42', traceId: 'trace-1', providerFinishReason: 'completed' });
    const timing = events.find((e) => e.type === 'timing');
    expect(timing).toMatchObject({
      requestBuildMs: expect.any(Number),
      serverDecodeMs: expect.any(Number),
      clientConsumeMs: expect.any(Number),
    });
    expect(traceIds).toEqual(['trace-1']);
  });

  it('assigns distinct response instances to a pre-output auth rejection and its replay', async () => {
    const provider = new FakeChatProvider();
    provider.handler = (index) => index === 0
      ? Promise.reject(new APIStatusError(401, 'fixture unauthorized'))
      : Promise.resolve(streamOf([
        { type: 'think', think: 'second attempt item' },
        { type: 'think', think: 'second attempt summary' },
        { type: 'text', text: 'fixture final' },
      ]));
    const requester = new ModelRequesterImpl(modelWith({ canRefresh: true, getAuth: () => Promise.resolve({ apiKey: 'fixture-token' }) }), registryReturning(provider));
    const events = await collect(requester.request(INPUT));
    const parts = events.filter((event) => event.type === 'part');
    const discarded = events.filter((event) => event.type === 'attempt.discarded');
    expect(parts).toHaveLength(3);
    expect(discarded).toEqual([{ type: 'attempt.discarded', responseInstanceId: expect.any(String) }]);
    expect(parts[0]!.responseInstanceId).toEqual(expect.any(String));
    expect(discarded[0]!.responseInstanceId).not.toBe(parts[0]!.responseInstanceId);
    expect(events.indexOf(discarded[0]!)).toBeLessThan(events.indexOf(parts[0]!));
    expect(new Set(parts.map((part) => part.responseInstanceId)).size).toBe(1);
    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[0]!.history).toEqual(INPUT.messages);
    expect(provider.calls[1]!.history).toEqual(INPUT.messages);
  });

  it('replays once after a forced token refresh on 401', async () => {
    const provider = new FakeChatProvider();
    provider.handler = (callIndex) =>
      callIndex === 0
        ? Promise.reject(new APIStatusError(401, 'unauthorized'))
        : Promise.resolve(streamOf([{ type: 'text', text: 'ok' }]));
    const authCalls: Array<{ force?: boolean }> = [];
    const requester = new ModelRequesterImpl(
      modelWith({
        canRefresh: true,
        getAuth: (options) => {
          authCalls.push(options ?? {});
          return Promise.resolve({ apiKey: authCalls.length === 1 ? 'tok-1' : 'tok-2' });
        },
      }),
      registryReturning(provider),
    );

    const identity = {
      responsesClientMetadata: { turn_id: '00000000-0000-7000-8000-000000000004' },
    };
    const params = {
      cacheKey: '00000000-0000-4000-8000-000000000002',
      headers: { 'x-grok-req-id': '00000000-0000-4000-8000-000000000004' },
      requestIdentity: identity,
    };
    const events = await collect(requester.request(INPUT, undefined, params));
    expect(events.some((e) => e.type === 'finish')).toBe(true);
    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[0]?.options?.auth).toEqual({ apiKey: 'tok-1' });
    expect(provider.calls[1]?.options?.auth).toEqual({ apiKey: 'tok-2' });
    expect(provider.calls[0]?.options?.requestIdentity).toBe(identity);
    expect(provider.calls[1]?.options?.requestIdentity).toBe(identity);
    expect(provider.calls[0]?.options?.headers).toEqual(provider.calls[1]?.options?.headers);
    expect(provider.calls[0]?.options?.cacheKey).toBe(provider.calls[1]?.options?.cacheKey);
    expect(authCalls).toEqual([{}, { force: true }]);
  });

  it.each([false, undefined])('respects an HTTP 401 retryable=%s through the real Messages SDK before forcing auth refresh', async (retryable) => {
    const requests: Array<{ body: string; apiKey: string | undefined }> = [];
    const server = createServer((request, response) => {
      text(request).then(body => {
        requests.push({ body, apiKey: request.headers['x-api-key'] as string | undefined });
        response.writeHead(401, { 'Content-Type': 'application/json', Connection: 'close' });
        response.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'Example auth rejection', retryable } }));
      }).catch(error => response.destroy(error));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('No loopback port');
      const provider = new AnthropicChatProvider({ model: 'example-model', apiKey: 'YOUR_API_KEY', baseUrl: `http://127.0.0.1:${address.port}` });
      const getAuth = vi.fn(async (options?: { force?: boolean }) => ({ apiKey: options?.force ? 'example-refreshed-key' : 'example-initial-key' }));
      const requester = new ModelRequesterImpl(modelWith({ canRefresh: true, getAuth }), registryReturning(provider));
      const events: ModelRequestEvent[] = [];
      const failure = await (async () => {
        for await (const event of requester.request({
          ...INPUT,
          messages: [{ role: 'user', content: [{ type: 'text', text: 'Complete the task.' }], toolCalls: [] }],
        })) events.push(event);
      })().catch((error: unknown) => error);
      expect(failure).toMatchObject({ code: 'provider.auth_error', details: { statusCode: 401 } });
      if (retryable === false) {
        expect(toErrorPayload(failure).details).toMatchObject({ upstream_retryable: false });
        expect(requests).toHaveLength(1);
        expect(requests[0]?.apiKey).toBe('example-initial-key');
        expect(getAuth.mock.calls).toEqual([[]]);
        expect(events).toEqual([]);
      } else {
        expect(requests).toHaveLength(2);
        expect(requests[1]?.body).toBe(requests[0]?.body);
        expect(requests.map((request) => request.apiKey)).toEqual(['example-initial-key', 'example-refreshed-key']);
        expect(getAuth.mock.calls).toEqual([[], [{ force: true }]]);
        expect(events).toEqual([{ type: 'attempt.discarded', responseInstanceId: expect.any(String) }]);
      }
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error === undefined ? resolve() : reject(error)));
    }
  });

  it('surfaces a replay-surviving 401 as provider.auth_error', async () => {
    const provider = new FakeChatProvider();
    provider.handler = () => Promise.reject(new APIStatusError(401, 'account rejected'));
    const requester = new ModelRequesterImpl(
      modelWith({
        canRefresh: true,
        getAuth: () => Promise.resolve({ apiKey: 'tok' }),
      }),
      registryReturning(provider),
    );

    const failure = await collect(requester.request(INPUT)).catch((error: unknown) => error);
    expect(isError2(failure)).toBe(true);
    expect((failure as { code: string }).code).toBe(ProtocolErrors.codes.PROVIDER_AUTH_ERROR);
    expect((failure as Error).message).toContain('account rejected');
    expect(provider.calls).toHaveLength(2);
  });

  it('does not replay 401s against a non-refreshable auth provider', async () => {
    const provider = new FakeChatProvider();
    provider.handler = () => Promise.reject(new APIStatusError(401, 'bad key'));
    const requester = new ModelRequesterImpl(
      modelWith(staticAuth('sk-bad')),
      registryReturning(provider),
    );

    const failure = await collect(requester.request(INPUT)).catch((error: unknown) => error);
    expect((failure as { code: string }).code).toBe(ProtocolErrors.codes.PROVIDER_AUTH_ERROR);
    expect(provider.calls).toHaveLength(1);
  });

  it('translates other provider failures and rethrows aborts untouched', async () => {
    const provider = new FakeChatProvider();
    provider.handler = () => Promise.reject(new APIStatusError(500, 'boom'));
    const requester = new ModelRequesterImpl(modelWith(staticAuth()), registryReturning(provider));
    const failure = await collect(requester.request(INPUT)).catch((error: unknown) => error);
    expect((failure as { code: string }).code).toBe(ProtocolErrors.codes.PROVIDER_API_ERROR);

    const abort = createAbortError();
    provider.handler = () => Promise.reject(abort);
    const aborted = await collect(requester.request(INPUT)).catch((error: unknown) => error);
    expect(aborted).toBe(abort);
  });

  it('uploads images through the existing single OAuth refresh and keeps old providers inline', async () => {
    const provider = new FakeChatProvider();
    const getAuth = vi.fn(async (options?: { force?: boolean }) => ({ apiKey: options?.force ? 'fresh-token' : 'old-token' }));
    const requester = new ModelRequesterImpl(modelWith({ canRefresh: true, getAuth }), registryReturning(provider));
    const input = { data: new Uint8Array([1, 2, 3]), mimeType: 'image/png' };
    expect(await requester.uploadImage(input)).toBeUndefined();
    provider.uploadImage = vi.fn<NonNullable<ChatProvider['uploadImage']>>(async (_input, options) => {
      if (options?.auth?.apiKey === 'old-token') throw new APIStatusError(401, 'expired token');
      return { type: 'image_url', imageUrl: { url: 'ms://file-fixture', id: 'file-fixture' } };
    });
    const signal = new AbortController().signal;
    const headers = { 'x-kiki-internal-suppress-request-identity': '1' };
    expect(await requester.uploadImage(input, { signal, cachedFileId: 'file-cached', headers })).toEqual({
      type: 'image_url', imageUrl: { url: 'ms://file-fixture', id: 'file-fixture' },
    });
    expect(getAuth.mock.calls).toEqual([[], [{ force: true }]]);
    expect(provider.uploadImage).toHaveBeenCalledTimes(2);
    expect(provider.uploadImage).toHaveBeenLastCalledWith(input, { signal, auth: { apiKey: 'fresh-token' }, cachedFileId: 'file-cached', headers });
  });

  it('uploadVideo presence is the capability declaration', async () => {
    const provider = new FakeChatProvider();
    const requester = new ModelRequesterImpl(
      modelWith(staticAuth('sk-1')),
      registryReturning(provider),
    );
    expect(requester.supportsVideoUpload()).toBe(false);
    await expect(requester.uploadVideo('file-id')).rejects.toThrow(/does not support video upload/);

    const uploadCalls: Array<GenerateOptions | undefined> = [];
    provider.uploadVideo = (_input, options) => {
      uploadCalls.push(options);
      return Promise.resolve({ type: 'video_url', videoUrl: { url: 'https://cdn.example.test/v.mp4' } });
    };
    expect(requester.supportsVideoUpload()).toBe(true);
    const part = await requester.uploadVideo('file-id');
    expect(part).toEqual({ type: 'video_url', videoUrl: { url: 'https://cdn.example.test/v.mp4' } });
    expect(uploadCalls[0]?.auth).toEqual({ apiKey: 'sk-1' });
  });
});

describe('effectiveMaxCompletionTokens', () => {
  it('reads the folded budget back from the params', () => {
    expect(effectiveMaxCompletionTokens(undefined)).toBeUndefined();
    expect(effectiveMaxCompletionTokens({})).toBeUndefined();
    expect(effectiveMaxCompletionTokens({ maxCompletionTokens: 512 })).toBe(512);
  });
});

describe('buildStreamTiming', () => {
  it('returns base TTFT and stream duration only', () => {
    expect(buildStreamTiming(100, undefined, 250, 400, undefined)).toEqual({
      firstTokenLatencyMs: 150,
      streamDurationMs: 150,
    });
  });

  it('splits TTFT across the request-sent boundary', () => {
    expect(buildStreamTiming(100, 180, 250, 400, undefined)).toEqual({
      firstTokenLatencyMs: 150,
      streamDurationMs: 150,
      requestBuildMs: 80,
      serverFirstTokenMs: 70,
    });
  });

  it('adds decode stats when present', () => {
    expect(
      buildStreamTiming(100, 120, 250, 400, { serverDecodeMs: 90, clientConsumeMs: 60 }),
    ).toEqual({
      firstTokenLatencyMs: 150,
      streamDurationMs: 150,
      requestBuildMs: 20,
      serverFirstTokenMs: 130,
      serverDecodeMs: 90,
      clientConsumeMs: 60,
    });
  });
});


describe('ModelRequesterImpl attempt admission', () => {
  it('releases each attempt once before tool work and reacquires OAuth replay with the same logical identity', async () => {
    const provider = new FakeChatProvider();
    provider.handler = async (index) => {
      if (index === 0) throw new APIStatusError(401, 'expired');
      return streamOf([{ type: 'text', text: 'ready for tools' }]);
    };
    const attempts: import('#/kosong/model/requestAdmission').RequestAttempt[] = [];
    const release = vi.fn();
    const requester = new ModelRequesterImpl(modelWith({ canRefresh: true, getAuth: async () => ({ apiKey: 'example-key' }) }), registryReturning(provider), {
      acquire: async (attempt) => { attempts.push(attempt); return { release }; },
    });
    await collect(requester.request(INPUT));
    expect(attempts).toHaveLength(2);
    expect(attempts[0]!.logicalRequestId).toBe(attempts[1]!.logicalRequestId);
    expect(attempts[0]!.attemptId).not.toBe(attempts[1]!.attemptId);
    expect(release).toHaveBeenCalledTimes(2);
    const tool = vi.fn(() => expect(release).toHaveBeenCalledTimes(2));
    tool();
  });

  it.each(['end', 'error', 'abort', 'consumer-return'] as const)('holds the permit through controlled stream cleanup: %s', async (outcome) => {
    const provider = new FakeChatProvider();
    let finish!: () => void;
    const held = new Promise<void>((resolve) => { finish = resolve; });
    let started!: () => void;
    const streaming = new Promise<void>((resolve) => { started = resolve; });
    let cleaned = false;
    provider.handler = async () => ({
      ...streamOf([]),
      async *[Symbol.asyncIterator]() {
        try {
          yield { type: 'text' as const, text: 'partial' };
          started();
          const signal = provider.calls[0]!.options!.signal!;
          await new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => resolve(), { once: true });
            void held.then(resolve);
          });
          if (outcome === 'error') throw new APIStatusError(500, 'failed');
        } finally { cleaned = true; }
      },
    });
    const release = vi.fn(() => expect(cleaned).toBe(true));
    const acquire = vi.fn(async () => ({ release }));
    const requester = new ModelRequesterImpl(modelWith(staticAuth()), registryReturning(provider), { acquire });
    const controller = new AbortController();
    if (outcome === 'consumer-return') {
      const iterator = requester.request(INPUT, controller.signal)[Symbol.asyncIterator]();
      await iterator.next(); await streaming;
      expect(release).not.toHaveBeenCalled();
      await iterator.return!();
      await expect(iterator.next()).resolves.toMatchObject({ done: true });
    } else {
      const result = collect(requester.request(INPUT, controller.signal));
      const expected = outcome === 'end' ? expect(result).resolves.toBeDefined() : expect(result).rejects.toBeDefined();
      await streaming;
      expect(release).not.toHaveBeenCalled();
      if (outcome === 'abort') controller.abort(); else finish();
      await expected;
    }
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it.each(['off', 'rotate', 'throw', 'cancel'] as const)('resolves live Responses selection after admission and releases it: %s', async mode => {
    const provider = new FakeChatProvider();
    const stale: ResponsesRequestTransport = { request: async () => { throw new Error('Stale transport.'); }, commitResponse() {}, close() {} };
    const fresh: ResponsesRequestTransport = { ...stale };
    const controller = new AbortController();
    let admitted = false;
    const release = vi.fn();
    const resolveResponsesTransport = vi.fn(() => {
      expect(admitted).toBe(true);
      if (mode === 'throw') throw createAbortError();
      return mode === 'off' ? undefined : { transport: fresh, config: { targets: ['https://example.test'] } };
    });
    const requester = new ModelRequesterImpl(modelWith(staticAuth()), registryReturning(provider), {
      acquire: async () => { admitted = true; if (mode === 'cancel') controller.abort(); return { release }; },
    });
    const result = collect(requester.request(INPUT, controller.signal, { responsesTransport: stale, resolveResponsesTransport }));
    if (mode === 'throw' || mode === 'cancel') await expect(result).rejects.toBeDefined();
    else {
      await result;
      expect(provider.calls[0]?.options?.responsesTransport).toBe(mode === 'off' ? undefined : fresh);
      expect(provider.calls[0]?.options?.responsesWebSocket).toEqual(mode === 'off' ? undefined : { targets: ['https://example.test'] });
    }
    expect(resolveResponsesTransport).toHaveBeenCalledTimes(mode === 'cancel' ? 0 : 1);
    expect(provider.calls).toHaveLength(mode === 'throw' || mode === 'cancel' ? 0 : 1);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('checks cancellation after admission before invoking a provider', async () => {
    const provider = new FakeChatProvider();
    const controller = new AbortController();
    const release = vi.fn();
    const requester = new ModelRequesterImpl(modelWith(staticAuth()), registryReturning(provider), {
      acquire: async () => { controller.abort(); return { release }; },
    });
    await expect(collect(requester.request(INPUT, controller.signal))).rejects.toBeDefined();
    expect(provider.calls).toHaveLength(0);
    expect(release).toHaveBeenCalledTimes(1);
  });
});


it('limits actual native provider streams from two sessions to two, and never sends cancelled queued requests', async () => {
  const ix = new TestInstantiationService();
  ix.set(IConfigService, new StubConfigService({ requestGovernance: { rules: [{ id: 'cap', maxConcurrent: 2 }] } }));
  ix.set(IRequestGovernance, new SyncDescriptor(RequestGovernanceService));
  const governor = ix.get(IRequestGovernance);
  const provider = new FakeChatProvider();
  let liveStreams = 0;
  let peak = 0;
  let finish!: () => void;
  let held = new Promise<void>((resolve) => { finish = resolve; });
  provider.handler = async () => {
    liveStreams += 1;
    peak = Math.max(peak, liveStreams);
    return { ...streamOf([]), async *[Symbol.asyncIterator]() {
      try {
        await held;
        yield { type: 'text' as const, text: 'complete' };
      } finally { liveStreams -= 1; }
    } };
  };
  const requester = new ModelRequesterImpl(modelWith(staticAuth()), registryReturning(provider), governor);
  const attribution = (sessionId: string) => ({ logicalRequestId: `logical-${sessionId}`, sessionId, agentId: 'main', purpose: 'turn', waitBudget: { waitedMs: 0 } });
  try {
    const work = Array.from({ length: 40 }, (_, index) => collect(requester.request(INPUT, undefined, { attribution: attribution(index % 2 === 0 ? 'session-a' : 'session-b') })));
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    expect(provider.calls).toHaveLength(2);
    expect(governor.snapshot()).toMatchObject({ active: 2, queued: 38 });
    const cancelled = new AbortController();
    const result = collect(requester.request(INPUT, cancelled.signal, { attribution: attribution('session-c') }));
    const rejection = expect(result).rejects.toBeDefined();
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    expect(governor.snapshot().queued).toBe(39);
    cancelled.abort(); await rejection;
    held = Promise.resolve(); finish();
    await Promise.all(work);
    expect(provider.calls).toHaveLength(40);
    expect(peak).toBe(2);
    expect(liveStreams).toBe(0);
    expect(governor.snapshot()).toMatchObject({ active: 0, queued: 0 });
  } finally { await ix.dispose(); }
});

it('requires an explicit requester owner at runtime instead of inferring system ownership', () => {
  const requester = new ProductionModelRequester(modelWith(staticAuth()), registryReturning(new FakeChatProvider()));
  const missing = requester.request as unknown as (input: typeof INPUT) => unknown;
  expect(() => missing.call(requester, INPUT)).toThrow(/explicit session or system attribution/);
});

it('queues a session-owned auxiliary model request behind that session main slot', async () => {
  const ix = new TestInstantiationService();
  ix.set(IConfigService, new StubConfigService({ requestGovernance: { rules: [{ id: 'session-cap', scope: 'each_session', maxConcurrent: 1 }] } }));
  ix.set(IRequestGovernance, new SyncDescriptor(RequestGovernanceService));
  const governor = ix.get(IRequestGovernance);
  const provider = new FakeChatProvider();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  provider.handler = async (index) => {
    if (index === 0) await gate;
    return streamOf([{ type: 'text', text: 'done' }]);
  };
  const requester = new ProductionModelRequester(modelWith(staticAuth()), registryReturning(provider), governor);
  const owner = { logicalRequestId: 'main', sessionId: 's1', agentId: 'main', purpose: 'turn', waitBudget: { waitedMs: 0 } };
  try {
    const main = collect(requester.request(INPUT, undefined, { attribution: owner }));
    await vi.waitFor(() => expect(provider.calls).toHaveLength(1));
    const auxiliary = collect(requester.request(INPUT, undefined, { attribution: { ...owner, logicalRequestId: 'title', purpose: 'session_title' } }));
    await vi.waitFor(() => expect(governor.snapshot().queued).toBe(1));
    expect(provider.calls).toHaveLength(1);
    release();
    await Promise.all([main, auxiliary]);
    expect(provider.calls).toHaveLength(2);
    expect(governor.snapshot()).toMatchObject({ active: 0, queued: 0 });
  } finally { release(); await ix.dispose(); }
});

it('does not force-refresh or replay a production Responses 401 received after partial output', async () => {
  const getAuth = vi.fn(async (_options?: { force?: boolean }) => ({ apiKey: 'YOUR_API_KEY' }));
  let calls = 0;
  const provider = new OpenAIResponsesChatProvider({
    model: 'synthetic', baseUrl: 'https://example.test/v1', apiKey: 'YOUR_API_KEY',
    requestCompression: { encoding: 'gzip', targets: ['https://example.test/v1'] },
    convertError: () => new APIStatusError(401, 'synthetic revoked after partial output'),
    clientFactory: () => ({ responses: { create: async () => {
      calls += 1;
      return { async *[Symbol.asyncIterator]() {
        yield { type: 'response.created', response: { id: 'resp_partial', status: 'in_progress', output: [] } };
        yield { type: 'response.output_text.delta', item_id: 'msg_partial', output_index: 0, content_index: 0, delta: 'partial' };
        yield { type: 'error', code: 'authentication_error', message: 'synthetic revoked after partial output' };
      } };
    } } }) as unknown as OpenAI,
  });
  const requester = new ModelRequesterImpl(modelWith({ canRefresh: true, getAuth }), registryReturning(provider));
  await expect(collect(requester.request(INPUT))).rejects.toMatchObject({ statusCode: 401, message: 'synthetic revoked after partial output' });
  expect(calls).toBe(1);
  expect(getAuth).toHaveBeenCalledTimes(1);
  expect(getAuth).not.toHaveBeenCalledWith({ force: true });
});

describe('ModelRequesterImpl extension request guards', () => {
  it('rejects disabling thinking when the request history has a signed think part', async () => {
    const provider = new FakeChatProvider();
    const requester = new ModelRequesterImpl(modelWith(staticAuth()), registryReturning(provider));
    const signedHistory: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'question' }], toolCalls: [] },
      { role: 'assistant', content: [{ type: 'think', think: 'private reasoning', encrypted: 'signature-fixture' }], toolCalls: [] },
    ];
    const patch: NonNullable<ModelRequestParams['preBaselinePatch']> = { thinkingEffort: 'off' };

    await expect(collect(requester.request({ ...INPUT, messages: signedHistory }, undefined, { preBaselinePatch: patch })))
      .rejects.toMatchObject({ code: 'THINKING_DISABLE_WITH_SIGNED_HISTORY' });
    expect(provider.calls).toHaveLength(0);
  });

  it.each(['thought_signature_b64', 'anthropic_tool_signature'])('protects signed tool history carried in %s', async (key) => {
    const provider = new FakeChatProvider();
    const requester = new ModelRequesterImpl(modelWith(staticAuth()), registryReturning(provider));
    const messages: Message[] = [{ role: 'assistant', content: [], toolCalls: [{
      type: 'function', id: 'call-fixture', name: 'SaveWork', arguments: '{}', extras: { [key]: 'signature-fixture' },
    }] }];
    await expect(collect(requester.request({ ...INPUT, messages }, undefined, { preBaselinePatch: { thinkingEffort: 'off' } })))
      .rejects.toMatchObject({ code: 'THINKING_DISABLE_WITH_SIGNED_HISTORY' });
    expect(provider.calls).toHaveLength(0);
  });

  it.each([
    { name: 'reserved headers', patch: { extraHeaders: { 'X-Kiki-Agent-Id': 'spoofed' } }, code: 'RESERVED_HEADER_FORBIDDEN' },
    { name: 'history replacement', patch: { messages: [] }, code: 'MESSAGE_HISTORY_MUTATION_FORBIDDEN' },
    { name: 'tool replacement', patch: { tools: [] }, code: 'TOOL_ORDER_MUTATION_FORBIDDEN' },
    { name: 'encrypted thinking replacement', patch: { encrypted: 'changed' }, code: 'THINKING_SIGNATURE_MUTATION_FORBIDDEN' },
    { name: 'redacted thinking replacement', patch: { redacted: 'changed' }, code: 'THINKING_SIGNATURE_MUTATION_FORBIDDEN' },
    { name: 'tool extras replacement', patch: { extras: { thought_signature_b64: 'changed' } }, code: 'THINKING_SIGNATURE_MUTATION_FORBIDDEN' },
    { name: 'vendor Anthropic tool signature replacement', patch: { deterministicVendorFields: { extension: { anthropic_tool_signature: 'changed' } } }, code: 'THINKING_SIGNATURE_MUTATION_FORBIDDEN' },
    { name: 'vendor Gemini signature replacement', patch: { deterministicVendorFields: { extension: { thought_signature_b64: 'changed' } } }, code: 'THINKING_SIGNATURE_MUTATION_FORBIDDEN' },
    { name: 'vendor native input replacement', patch: { deterministicVendorFields: { input: [] } }, code: 'MESSAGE_HISTORY_MUTATION_FORBIDDEN' },
    { name: 'vendor nested transport headers', patch: { deterministicVendorFields: { httpOptions: { headers: { 'X-Client-Request-Id': 'changed' } } } }, code: 'MESSAGE_HISTORY_MUTATION_FORBIDDEN' },
  ])('rejects $name before provider execution', async ({ patch, code }) => {
    const provider = new FakeChatProvider();
    const requester = new ModelRequesterImpl(modelWith(staticAuth()), registryReturning(provider));

    await expect(collect(requester.request(INPUT, undefined, {
      preBaselinePatch: patch as unknown as NonNullable<ModelRequestParams['preBaselinePatch']>,
    }))).rejects.toMatchObject({ code });
    expect(provider.calls).toHaveLength(0);
  });

  it('aborts synchronously from a stream tap with plugin recovery details', async () => {
    const provider = new FakeChatProvider();
    provider.handler = async () => streamOf([
      { type: 'text', text: 'intercepted' },
      { type: 'text', text: 'must not reach the tap' },
    ]);
    const requester = new ModelRequesterImpl(modelWith(staticAuth()), registryReturning(provider));
    const observed: Readonly<StreamedMessagePart>[] = [];
    const tap: LLMStreamTapObserver = (part, control) => {
      observed.push(part);
      control.abortForRecovery({ pluginId: 'example.plugin', code: 'recover_request', detail: 'refresh signed context' });
      return undefined;
    };
    const streamTaps: NonNullable<ModelRequestParams['streamTaps']> = [tap];

    const failure = await collect(requester.request(INPUT, undefined, { streamTaps })).catch((error: unknown) => error);

    expect(failure).toMatchObject({
      code: 'STREAM_TAP_RECOVERY_ABORT',
      details: { pluginId: 'example.plugin', code: 'recover_request', detail: 'refresh signed context' },
    });
    expect(observed).toEqual([{ type: 'text', text: 'intercepted' }]);
    expect(provider.calls).toHaveLength(1);
  });
});

describe('stream tap cancellation failure', () => {
  it('keeps the recovery abort error when provider cancellation rejects and skips finish/commit', async () => {
    const provider = new FakeChatProvider();
    const cancel = vi.fn(async () => { throw new Error('provider cancellation failed'); });
    const commitMessage = vi.fn();
    const stream: StreamedMessage = {
      ...streamOf([{ type: 'text', text: 'intercepted' }, { type: 'text', text: 'unreachable' }]),
      cancel,
      commitMessage,
    };
    provider.handler = async () => stream;
    const requester = new ModelRequesterImpl(modelWith(staticAuth()), registryReturning(provider));
    const tap: LLMStreamTapObserver = (_part, control) => {
      control.abortForRecovery({ pluginId: 'example.plugin', code: 'recover_request', detail: 'rebuild request context' });
      return undefined;
    };
    const streamTaps: NonNullable<ModelRequestParams['streamTaps']> = [tap];
    const events: ModelRequestEvent[] = [];
    const failure = await (async () => {
      for await (const event of requester.request(INPUT, undefined, { streamTaps })) events.push(event);
    })().catch((error: unknown) => error);

    expect(failure).toMatchObject({
      code: 'STREAM_TAP_RECOVERY_ABORT',
      details: { pluginId: 'example.plugin', code: 'recover_request', detail: 'rebuild request context' },
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(events.some((event) => event.type === 'finish')).toBe(false);
    expect(commitMessage).not.toHaveBeenCalled();
  });
});

describe('dynamic protocol adapter generations', () => {
  it('isolates dynamic provider and custom base registrations between registry instances', async () => {
    const appOne = new ProtocolAdapterRegistry();
    const appTwo = new ProtocolAdapterRegistry();
    const pluginId = 'example.plugin';
    const providerId = 'example.isolated-provider';
    const baseId = 'example.isolated-base';
    const config = { protocol: 'openai' as const, providerType: providerId, modelName: 'fixture-model' };
    const providerOne = new FakeChatProvider();
    const providerTwo = new FakeChatProvider();
    const register = (registry: ProtocolAdapterRegistry, provider: FakeChatProvider) => {
      const definition: ProtocolBaseDefinition = { id: baseId, createChatProvider: () => provider };
      registry.registerDynamicProtocolBase({ pluginId, generation: 1, definition });
      registry.registerDynamicProvider({
        pluginId,
        generation: 1,
        providerId,
        baseProtocol: 'openai',
        adapterBaseId: baseId,
        traits: [],
      });
    };
    try {
      register(appOne, providerOne);
      register(appTwo, providerTwo);

      expect(appOne.generationOfProvider(providerId, 'openai')).toBe(1);
      expect(appTwo.generationOfProvider(providerId, 'openai')).toBe(1);
      expect(appOne.resolveAdapterIdentity('openai', providerId).baseId).toBe(baseId);
      expect(appTwo.resolveAdapterIdentity('openai', providerId).baseId).toBe(baseId);
      expect(appOne.createChatProvider(config)).toBe(providerOne);
      expect(appTwo.createChatProvider(config)).toBe(providerTwo);
    } finally {
      await Promise.all([appOne.dispose(), appTwo.dispose()]);
    }
  });

  it('routes custom bases, preserves generation two after stale disposal, and requires requester rebinding on replacement or withdrawal', async () => {
    const registry = new ProtocolAdapterRegistry();
    const pluginId = 'example.plugin';
    const providerId = 'example.dynamic-provider';
    const baseId = 'example.dynamic-base';
    const baseGenerations: number[] = [];
    const register = (generation: number, provider: FakeChatProvider) => {
      const definition: ProtocolBaseDefinition = {
        id: baseId,
        createChatProvider: ({ config }) => {
          expect(config.providerType).toBe(providerId);
          baseGenerations.push(generation);
          return provider;
        },
      };
      const baseContribution: DynamicProtocolBaseContribution = { pluginId, generation, definition };
      const baseHandle = registry.registerDynamicProtocolBase(baseContribution);
      const providerContribution: DynamicProviderContribution = {
        pluginId,
        generation,
        providerId,
        baseProtocol: 'openai',
        adapterBaseId: baseId,
        traits: [],
      };
      const providerHandle = registry.registerDynamicProvider(providerContribution);
      return { baseHandle, providerHandle };
    };
    const config = { protocol: 'openai' as const, providerType: providerId, modelName: 'fixture-model' };
    const firstProvider = new FakeChatProvider();
    firstProvider.handler = async () => streamOf([{ type: 'text', text: 'generation one' }]);
    const firstHandles = register(1, firstProvider);
    try {
      expect(registry.resolveAdapterIdentity('openai', providerId).baseId).toBe(baseId);
      expect(registry.createChatProvider(config)).toBe(firstProvider);

      const model = { ...modelWith(staticAuth()), providerType: providerId };
      const oldRequester = new ModelRequesterImpl(model, registry);
      const firstEvents = await collect(oldRequester.request(INPUT));
      expect(firstEvents.find((event) => event.type === 'finish')).toMatchObject({
        message: { content: [{ type: 'text', text: 'generation one' }] },
      });

      const secondProvider = new FakeChatProvider();
      secondProvider.handler = async () => streamOf([{ type: 'text', text: 'generation two' }]);
      const secondHandles = register(2, secondProvider);
      await firstHandles.providerHandle.dispose();
      await firstHandles.baseHandle.dispose();
      expect(registry.generationOfProvider(providerId, 'openai')).toBe(2);
      expect(registry.createChatProvider(config)).toBe(secondProvider);

      const staleFailure = await collect(oldRequester.request(INPUT)).catch((error: unknown) => error);
      expect(staleFailure).toMatchObject({ message: expect.stringMatching(/rebind required/i) });
      expect(firstProvider.calls).toHaveLength(1);
      expect(secondProvider.calls).toHaveLength(0);

      const reboundRequester = new ModelRequesterImpl(model, registry);
      const secondEvents = await collect(reboundRequester.request(INPUT));
      expect(secondEvents.find((event) => event.type === 'finish')).toMatchObject({
        message: { content: [{ type: 'text', text: 'generation two' }] },
      });
      expect(secondProvider.calls).toHaveLength(1);

      await secondHandles.providerHandle.dispose();
      await secondHandles.baseHandle.dispose();
      expect(registry.generationOfProvider(providerId, 'openai')).toBe(0);
      const withdrawnFailure = await collect(reboundRequester.request(INPUT)).catch((error: unknown) => error);
      expect(withdrawnFailure).toMatchObject({ message: expect.stringMatching(/rebind required/i) });
      expect(firstProvider.calls).toHaveLength(1);
      expect(secondProvider.calls).toHaveLength(1);
      expect(baseGenerations).toEqual([1, 1, 2, 2]);
    } finally {
      await registry.dispose();
    }
  });
});

describe('opaque reasoning target provenance (#76)', () => {
  it.each([
    [undefined, 9000],
    [true, 9000],
    [true, 1999],
    [false, 9000],
  ])('treats the used-context count as unknown once incompatible reasoning is removed (trusted: %s, used: %s)', async (trusted, used) => {
    const provider = new FakeChatProvider();
    const history: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'hello' }], toolCalls: [] },
      { role: 'assistant', content: [{ type: 'think', think: '', encrypted: 'legacy-signature' }], toolCalls: [] },
    ];
    await collect(new ModelRequesterImpl(modelWith(staticAuth()), registryReturning(provider)).request(
      { ...INPUT, messages: history },
      undefined,
      {
        unmarkedOpaquePolicy: 'omit', maxContextTokens: 2000, usedContextTokens: used,
        usedContextTokensTrusted: trusted, maxCompletionTokens: 500,
      },
    ));
    expect(provider.calls[0]?.history).toEqual([history[0]]);
    expect(provider.calls[0]?.options?.maxCompletionTokens).toBe(500);
    expect(provider.calls[0]?.options?.usedContextTokens).toBeUndefined();
    expect(history[1]?.content).toEqual([{ type: 'think', think: '', encrypted: 'legacy-signature' }]);
  });

  it.each([[undefined], [true], [false]])('keeps an explicit output limit under the model window once the used-context count is unknown (trusted: %s)', async (trusted) => {
    const provider = new FakeChatProvider();
    const history: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'hello' }], toolCalls: [] },
      { role: 'assistant', content: [{ type: 'think', think: '', encrypted: 'legacy-signature' }], toolCalls: [] },
    ];
    await collect(new ModelRequesterImpl(modelWith(staticAuth()), registryReturning(provider)).request(
      { ...INPUT, messages: history },
      undefined,
      {
        unmarkedOpaquePolicy: 'omit', maxContextTokens: 2000, usedContextTokens: 9000,
        usedContextTokensTrusted: trusted, maxCompletionTokens: 3000,
      },
    ));
    expect(provider.calls[0]?.options?.maxCompletionTokens).toBe(2000);
    expect(provider.calls[0]?.options?.usedContextTokens).toBeUndefined();
  });

  it('does not invent an output limit when none was requested and the used-context count is unknown', async () => {
    const provider = new FakeChatProvider();
    const history: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'hello' }], toolCalls: [] },
      { role: 'assistant', content: [{ type: 'think', think: '', encrypted: 'legacy-signature' }], toolCalls: [] },
    ];
    await collect(new ModelRequesterImpl(modelWith(staticAuth()), registryReturning(provider)).request(
      { ...INPUT, messages: history },
      undefined,
      { unmarkedOpaquePolicy: 'omit', maxContextTokens: 2000, usedContextTokens: 9000, usedContextTokensTrusted: false },
    ));
    expect(provider.calls[0]?.options?.maxCompletionTokens).toBeUndefined();
  });

  it('stamps reasoningOrigin without secrets, replays on same/alias/effort-changed targets, omits across model/endpoint/protocol switches while preserving canonical history and tool signatures, and replays again on switch-back', async () => {
    const { formatReasoningOrigin, normalizeReasoningEndpoint } = await import('#/kosong/model/reasoningOrigin');
    const anthropicClaude = {
      ...modelWith(staticAuth()),
      id: 'claude-primary-alias',
      name: 'claude-sonnet-4-6',
      protocol: 'anthropic' as const,
      providerType: 'anthropic',
      providerName: 'corp-anthropic',
      baseUrl: 'https://user:SECRET_TOKEN@api.example.test/v1/',
      preferredThinkingEffort: 'medium',
    };
    const anthropicClaudeAltAliasEffort = {
      ...anthropicClaude,
      id: 'claude-secondary-alias',
      preferredThinkingEffort: 'high',
      baseUrl: 'https://api.example.test/v1',
    };
    const anthropicOtherModel = {
      ...anthropicClaude,
      id: 'claude-opus-alias',
      name: 'claude-opus-4-6',
    };
    const openaiTarget = {
      ...anthropicClaude,
      id: 'gpt-responses',
      name: 'gpt-5',
      protocol: 'openai_responses' as const,
      providerType: 'openai_responses',
      providerName: 'corp-openai',
      baseUrl: 'https://openai.example.test/v1',
      maxCompletionTokens: 4_096,
      maxContextSize: 100_000,
    };

    expect(normalizeReasoningEndpoint(anthropicClaude.baseUrl)).toBe('https://api.example.test/v1');
    const originA = formatReasoningOrigin(anthropicClaude);
    expect(originA).not.toContain('SECRET_TOKEN');
    expect(formatReasoningOrigin(anthropicClaudeAltAliasEffort)).toBe(originA);
    expect(formatReasoningOrigin(anthropicOtherModel)).not.toBe(originA);

    const providerA = new FakeChatProvider();
    providerA.handler = async () =>
      streamOf([
        { type: 'think', think: 'deliberate plan', encrypted: 'sig-claude-turn1' },
        { type: 'think', think: '', redacted: 'redacted-claude-turn1' },
        { type: 'text', text: 'Calling tool.' },
        {
          type: 'function',
          id: 'call_1',
          name: 'Read',
          arguments: '{"path":"a.ts"}',
          extras: { anthropic_tool_signature: 'tool-sig-keep', thought_signature_b64: 'gemini-tool-sig-keep' },
        },
      ]);
    const requesterA = new ModelRequesterImpl(anthropicClaude, registryReturning(providerA));
    const turn1Events = await collect(requesterA.request(INPUT));
    const finishA = turn1Events.find((event) => event.type === 'finish');
    expect(finishA?.type).toBe('finish');
    const canonicalAssistant = (finishA as Extract<typeof finishA, { type: 'finish' }>).message;
    expect(canonicalAssistant.content).toEqual([
      { type: 'think', think: 'deliberate plan', encrypted: 'sig-claude-turn1', reasoningOrigin: originA },
      { type: 'think', think: '', redacted: 'redacted-claude-turn1', reasoningOrigin: originA },
      { type: 'text', text: 'Calling tool.' },
    ]);
    const canonicalSnapshot = structuredClone(canonicalAssistant);

    const initialUser: Message = { role: 'user', content: [{ type: 'text', text: 'Inspect a.ts' }], toolCalls: [] };
    const historyWithTurn1: Message[] = [
      initialUser,
      canonicalAssistant,
      { role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: 'file body' }], toolCalls: [] },
      { role: 'user', content: [{ type: 'text', text: 'Next step' }], toolCalls: [] },
    ];

    const providerSameTarget = new FakeChatProvider();
    const requesterAliasEffort = new ModelRequesterImpl(
      anthropicClaudeAltAliasEffort,
      registryReturning(providerSameTarget),
    );
    await collect(requesterAliasEffort.request({ ...INPUT, messages: historyWithTurn1 }));
    expect((providerSameTarget.calls[0]?.history as Message[] | undefined)?.[1]?.content).toEqual(canonicalSnapshot.content);

    const providerOtherModel = new FakeChatProvider();
    const requesterOtherModel = new ModelRequesterImpl(
      anthropicOtherModel,
      registryReturning(providerOtherModel),
    );
    await collect(requesterOtherModel.request({ ...INPUT, messages: historyWithTurn1 }));
    const otherModelHistory = providerOtherModel.calls[0]?.history as Message[] | undefined;
    expect(otherModelHistory?.[1]?.content).toEqual([
      { type: 'think', think: 'deliberate plan', reasoningKey: undefined, hidden: undefined },
      { type: 'text', text: 'Calling tool.' },
    ]);
    expect(otherModelHistory?.[1]?.toolCalls[0]?.extras).toEqual({
      anthropic_tool_signature: 'tool-sig-keep',
      thought_signature_b64: 'gemini-tool-sig-keep',
    });

    const attribution = {
      logicalRequestId: 'fixture-request',
      sessionId: 'fixture-session',
      agentId: 'main',
      purpose: 'test',
      waitBudget: { waitedMs: 0 },
    } as const;
    const providerOpenAI = new FakeChatProvider();
    providerOpenAI.handler = async () =>
      streamOf([
        { type: 'think', think: '', encrypted: 'enc-openai-turn2' },
      ]);
    const requesterOpenAI = new ModelRequesterImpl(openaiTarget, registryReturning(providerOpenAI));
    const turn2Events = await collect(
      requesterOpenAI.request(
        { ...INPUT, messages: historyWithTurn1 },
        undefined,
        {
          attribution,
          usedContextTokens: 99_500,
        },
      ),
    );
    expect(providerOpenAI.calls[0]?.options?.maxCompletionTokens).toBe(4_096);
    expect(providerOpenAI.calls[0]?.options?.usedContextTokens).toBeUndefined();
    const turn2Assistant = (
      turn2Events.find((event) => event.type === 'finish') as Extract<
        (typeof turn2Events)[number],
        { type: 'finish' }
      >
    ).message;
    expect(turn2Assistant.content).toEqual([
      {
        type: 'think',
        think: '',
        encrypted: 'enc-openai-turn2',
        reasoningOrigin: formatReasoningOrigin(openaiTarget),
      },
    ]);

    expect(canonicalAssistant).toEqual(canonicalSnapshot);

    const historyAfterTurn2: Message[] = [
      ...historyWithTurn1,
      turn2Assistant,
      { role: 'user', content: [{ type: 'text', text: 'Back to Claude' }], toolCalls: [] },
    ];
    const providerBackToA = new FakeChatProvider();
    const requesterBackToA = new ModelRequesterImpl(anthropicClaude, registryReturning(providerBackToA));
    await collect(requesterBackToA.request({ ...INPUT, messages: historyAfterTurn2 }));
    const sentBackHistory = providerBackToA.calls[0]!.history as Message[];
    expect(sentBackHistory[1]?.content).toEqual(canonicalSnapshot.content);
    expect(sentBackHistory.some((msg) => msg.content.some((part) => part.type === 'think' && part.encrypted === 'enc-openai-turn2'))).toBe(false);
    expect(sentBackHistory.every((msg) => !(msg.role === 'assistant' && msg.content.length === 0 && msg.toolCalls.length === 0))).toBe(true);

    const unmarkedHistory: Message[] = [
      initialUser,
      {
        role: 'assistant',
        content: [{ type: 'think', think: 'legacy reasoning', encrypted: 'legacy-sig' }],
        toolCalls: [],
      },
    ];
    const providerLegacyOmit = new FakeChatProvider();
    await collect(
      new ModelRequesterImpl(openaiTarget, registryReturning(providerLegacyOmit)).request(
        { ...INPUT, messages: unmarkedHistory },
        undefined,
        { attribution, unmarkedOpaquePolicy: 'omit' },
      ),
    );
    expect((providerLegacyOmit.calls[0]?.history as Message[] | undefined)?.[1]?.content).toEqual([
      { type: 'think', think: 'legacy reasoning', reasoningKey: undefined, hidden: undefined },
    ]);
  });
});
