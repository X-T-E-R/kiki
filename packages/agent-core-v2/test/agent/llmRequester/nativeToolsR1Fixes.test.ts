import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { SyncDescriptor } from '#/_base/di/descriptors';
import { DisposableStore, toDisposable } from '#/_base/di/lifecycle';
import { TestInstantiationService, createServices } from '#/_base/di/test';
import { IConfigService, type ConfigOrigin } from '#/app/config/config';
import { AgentToolPolicyService } from '#/agent/toolPolicy/toolPolicyService';
import { IAgentToolPolicyService } from '#/agent/toolPolicy/toolPolicy';
import { IAgentProfileService, type ProfileData } from '#/agent/profile/profile';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IAgentToolExecutorService } from '#/agent/toolExecutor/toolExecutor';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { ISessionToolPolicy } from '#/session/sessionToolPolicy/sessionToolPolicy';
import { ISessionToolPolicyGate } from '#/session/sessionToolPolicyGate/sessionToolPolicyGate';
import { ISessionContext, makeSessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionDeliveryService } from '#/session/delivery/delivery';
import { ICapabilitySnapshotService } from '#/app/capabilitySnapshot/capabilitySnapshot';
import { CapabilitySnapshotService } from '#/app/capabilitySnapshot/capabilitySnapshotService';
import { IOptionalCapabilityPolicy } from '#/app/optionalCapability/policy';
import { admitOptionalCapability, type CapabilityChoice } from '#/app/optionalCapability/admit';
import { OPTIONAL_CAPABILITIES_SECTION } from '#/app/optionalCapability/configSection';
import { TOOLS_SECTION } from '#/agent/toolPolicy/configSection';
import { MEMORY_SECTION } from '#/app/memory/configSection';
import { SUBAGENT_SECTION } from '#/session/subagent/configSection';
import { MODELS_SECTION } from '#/app/kosongConfig/configSection';
import { IAgentMediaResolverService } from '#/agent/media/mediaResolver';
import { AgentMediaResolverService } from '#/agent/media/mediaResolverService';
import { ISessionMediaStore } from '#/agent/media/sessionMediaStore';
import { SessionMediaStoreService } from '#/agent/media/sessionMediaStoreService';
import { AgentStateService } from '#/agent/state/agentStateService';
import { IFileService } from '#/app/file/fileService';
import { IFlagService } from '#/app/flag/flag';
import { ITelemetryService } from '#/app/telemetry/telemetry';
import { IBlobStore } from '#/persistence/interface/blobStore';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { IFileSystemStorageService } from '#/persistence/interface/storage';
import { FileStorageService } from '#/persistence/backends/node-fs/fileStorageService';
import { JsonAtomicDocumentStore } from '#/persistence/backends/node-fs/atomicDocumentStore';
import { IAgentLLMRequesterService } from '#/agent/llmRequester/llmRequester';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentPromptService } from '#/agent/prompt/prompt';
import { IAgentUsageService } from '#/agent/usage/usage';
import { INbSearchService } from '#/app/nbSearch/nbSearch';
import { IAgentNbSearchCapabilitiesService } from '#/agent/tools/web-search/nbSearchCapabilitiesService';
import { IAgentContextInjectorService } from '#/agent/contextInjector/contextInjector';
import { IEventBus } from '#/app/event/eventBus';
import { EventBusService } from '#/app/event/eventBusService';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { ILogService } from '#/_base/log/log';
import { IAgentStateService } from '#/agent/state/agentState';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import { IAgentContextProjectorService } from '#/agent/contextProjector/contextProjector';
import { AgentContextProjectorService } from '#/agent/contextProjector/contextProjectorService';
import { IAgentTokenCountingService } from '#/agent/tokenCounting/tokenCounting';
import { IAgentToolSelectService } from '#/agent/toolSelect/toolSelect';
import { IAgentCognitionAnchorService } from '#/agent/cognition/cognitionAnchor';
import { IProviderService } from '#/kosong/provider/provider';
import { IAgentIdentity } from '#/app/agentIdentity/agentIdentity';
import { IRequestIdentityRegistry } from '#/session/requestIdentity/requestIdentityRegistry';
import { IRequestIdentityCatalog, RequestIdentityCatalog } from '#/app/requestIdentity/requestIdentityCatalog';
import { IModelCatalog } from '#/kosong/model/catalog';
import { IModelService } from '#/kosong/model/model';
import { IAppendLogStore } from '#/persistence/interface/appendLogStore';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { IAdhocEndpointVault, AdhocEndpointVault } from '#/session/adhocEndpoint/adhocEndpointVault';
import { contextWindowEpochKey } from '#/agent/fullCompaction/windowEpoch';
import { AgentLLMRequesterService } from '#/agent/llmRequester/llmRequesterService';
import { IProtocolAdapterRegistry } from '#/kosong/protocol/protocol';

import { appService, createTestAgent, permissionModeServices, type TestAgentContext } from '../../harness';
import { recordingTelemetry } from '../../app/telemetry/stubs';
import { stubBootstrap } from '../../app/bootstrap/stubs';
import { recordingWireLog, registerTestAgentWire, registerTestEventDispatcher } from '../../wire/stubs';
import { resolveToolPlan, type ToolPlan } from '#/agent/llmRequester/toolPlan';
import {
  fingerprintCanonicalMessage,
  matchesTurnCacheEnvelopeScope,
  verifyEnvelopePrefix,
  type TurnCacheEnvelope,
  type TurnCacheEnvelopeScope,
} from '#/agent/llmRequester/turnCacheEnvelope';
import {
  formatReasoningOrigin,
  projectMessagesForModelTarget,
} from '#/kosong/model/reasoningOrigin';
import { authPrincipalFingerprint } from '#/kosong/provider/bases/request-auth';
import { ModelRequesterImpl } from '#/kosong/model/modelRequesterImpl';
import { ProtocolAdapterRegistry } from '#/kosong/provider/protocolAdapterRegistry';
import { OpenAIResponsesChatProvider } from '#/kosong/provider/bases/openai/openai-responses';
import { GoogleGenAIChatProvider } from '#/kosong/provider/bases/google-genai/google-genai';
import { AnthropicChatProvider } from '#/kosong/provider/bases/anthropic/anthropic';
import { nativeToolsConfigSchema } from '@kiki/protocol';
import { PromptCacheWindow } from '#/agent/llmRequester/promptCacheWindow';
import { customPromptVariables } from '@kiki/agent-profiles/promptConfig';
import type { ResolvedPromptFieldOverrides } from '#/app/promptField/promptFieldRegistry';
import {
  computeNativeContentDigest,
  formatNativeReplayOrigin,
  readEffectiveMessageNativeFacts,
  type NativeFact,
  type NativeToolsConfig,
} from '#/kosong/protocol/nativeTools';
import { generate } from '#/kosong/contract/generate';
import type { ChatProvider, GenerateOptions } from '#/kosong/contract/provider';
import type { Model } from '#/kosong/model/catalog';
import type { ModelRequestInput, ModelRequestParams, ModelRequester } from '#/kosong/model/modelRequester';
import type { ModelRequestEvent } from '#/kosong/model/modelRequester';
import type { ModelCapability } from '#/kosong/contract/capability';
import type { ContentPart, Message } from '#/kosong/contract/message';
import type { Tool } from '#/kosong/contract/tool';
import type { ToolInfo } from '#/tool/toolContract';
import type { ContextMessage } from '#/agent/contextMemory/types';

const disposables = new DisposableStore();
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await disposables.clear();
  for (const close of cleanups.splice(0)) await close();
});

function makeCapabilities(overrides: Partial<ModelCapability> = {}): ModelCapability {
  return {
    image_in: true,
    video_in: false,
    audio_in: false,
    thinking: true,
    tool_use: true,
    max_context_tokens: 200_000,
    ...overrides,
  };
}

function makeModel(overrides: Partial<Model> = {}): Model {
  return {
    id: 'm-r1-fix',
    name: 'wire-model-r1-fix',
    aliases: [],
    protocol: 'openai_responses',
    baseUrl: 'https://example.test/v1',
    headers: {},
    capabilities: makeCapabilities(),
    maxContextSize: 200_000,
    alwaysThinking: false,
    providerName: 'p-r1-fix',
    authProvider: { getAuth: async () => ({ apiKey: 'YOUR_API_KEY' }) },
    imagePolicy: {
      acceptedTypes: new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']),
      convertUnsupported: 'off',
    },
    ...overrides,
  };
}

function textTool(name: string): Tool {
  return { name, description: `${name} local tool`, parameters: { type: 'object', properties: {} } };
}

interface RecordedHttp {
  readonly body: Record<string, unknown>;
  readonly headers: Record<string, string | string[] | undefined>;
}

interface HttpReply {
  readonly events?: readonly unknown[];
  readonly rawBody?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly status?: number;
}

function responseCompletedEvent(text: string, extraOutput: readonly Record<string, unknown>[] = []): Record<string, unknown> {
  return {
    type: 'response.completed',
    response: {
      id: `resp_${Math.random().toString(36).slice(2, 10)}`,
      status: 'completed',
      output: [
        ...extraOutput,
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] },
      ],
      usage: { input_tokens: 12, output_tokens: 7, total_tokens: 19 },
    },
  };
}

function webSearchEvents(id: string, query: string, text: string): unknown[] {
  const item = { type: 'web_search_call', id, status: 'completed', action: { type: 'search', query } };
  return [
    { type: 'response.output_item.done', output_index: 0, item },
    responseCompletedEvent(text, [item]),
  ];
}

async function startSseServer(
  responder: (index: number, body: Record<string, unknown>, request: IncomingMessage) => HttpReply,
): Promise<{ baseUrl: string; requests: RecordedHttp[]; close: () => Promise<void> }> {
  const requests: RecordedHttp[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => { raw += chunk; });
    request.on('end', () => {
      const body = raw.length > 0 ? JSON.parse(raw) as Record<string, unknown> : {};
      requests.push({ body, headers: { ...request.headers } });
      const reply = responder(requests.length - 1, body, request);
      const events = reply.events ?? [];
      response.writeHead(reply.status ?? 200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        ...reply.headers,
      });
      response.end(reply.rawBody ?? events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''));
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const close = async (): Promise<void> => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
  };
  cleanups.push(close);
  return { baseUrl, requests, close };
}

function functionToolNamesFromBody(body: Record<string, unknown>): string[] {
  const tools = body['tools'];
  if (!Array.isArray(tools)) return [];
  return tools
    .map((entry) => entry as Record<string, unknown>)
    .filter((entry) => entry['type'] === 'function')
    .map((entry) => String(entry['name']));
}

function toolTypesFromBody(body: Record<string, unknown>): string[] {
  const tools = body['tools'];
  if (!Array.isArray(tools)) return [];
  return tools.map((entry) => String((entry as Record<string, unknown>)['type']));
}

async function collectRequesterEvents(
  requester: ModelRequester,
  input: ModelRequestInput,
  params: ModelRequestParams & { readonly attribution: import('#/kosong/model/requestAdmission').RequestAttribution },
): Promise<ModelRequestEvent[]> {
  const events: ModelRequestEvent[] = [];
  for await (const event of requester.request(input, AbortSignal.timeout(10_000), params)) {
    events.push(event);
  }
  return events;
}

interface PolicyEnvOptions {
  readonly profile?: Partial<ProfileData>;
  readonly webAllowed?: boolean;
  readonly webSessionChoice?: CapabilityChoice;
  readonly globalTools?: { enabled?: string[]; disabled?: string[] };
  readonly workspaceDisabledTools?: readonly string[];
  readonly sessionDisabledTools?: readonly string[];
}

function createPolicyEnv(options: PolicyEnvOptions = {}) {
  const ix = disposables.add(new TestInstantiationService());
  const webAllowed = options.webAllowed ?? true;
  const data: ProfileData = {
    modelCapabilities: makeCapabilities(),
    thinkingLevel: 'off',
    systemPrompt: 'r1 policy test prompt',
    activeToolNames: undefined,
    ...options.profile,
  };
  ix.stub(IAgentProfileService, { data: () => data });
  ix.stub(IConfigService, {
    ready: Promise.resolve(),
    onDidSectionChange: (() => toDisposable(() => {})) as IConfigService['onDidSectionChange'],
    get: ((section: string) => {
      if (section === OPTIONAL_CAPABILITIES_SECTION) {
        return {
          defaults: { browser: false, computer: false, memory: true, thread: true, branch: true, web: true, send_message: false },
          web: { allowed: webAllowed },
        };
      }
      if (section === TOOLS_SECTION) return options.globalTools;
      if (section === MEMORY_SECTION) return { enabled: true, approval: 'auto' };
      if (section === SUBAGENT_SECTION) return undefined;
      return undefined;
    }) as IConfigService['get'],
    origins: (() => ({})) as IConfigService['origins'],
  });
  ix.stub(ISessionToolPolicy, { disabledTools: () => options.sessionDisabledTools ?? [] });
  ix.stub(ISessionToolPolicyGate, { disabledTools: options.workspaceDisabledTools ?? [] });
  ix.stub(IAgentToolExecutorService, { registerToolCallGuard: () => ({ dispose() {} }) });
  ix.stub(IAgentScopeContext, { agentId: 'main', parentAgentId: undefined, isBranch: false, scope: () => 'agents/main' });
  ix.stub(ISessionContext, { sessionId: 's-r1', workspaceId: 'w-r1' });
  ix.stub(ISessionDeliveryService, { effectiveMode: () => 'reply' });
  ix.stub(IAgentToolRegistryService, { list: () => [], resolve: () => undefined });
  const choice = options.webSessionChoice ?? 'inherit';
  ix.stub(IOptionalCapabilityPolicy, {
    admit: (id) => admitOptionalCapability(id, {
      allowed: id === 'web' ? webAllowed : true,
      hostLocked: false,
      defaultOn: true,
      sessionChoice: id === 'web' ? choice : 'inherit',
      workspaceHardOff: false,
      agentKind: 'main',
      toolsSource: undefined,
      declaredTools: undefined,
      taskTools: undefined,
      unresolved: false,
    }),
    choice: () => choice,
    globalState: () => ({ allowed: true, hostLocked: false, defaultOn: true, origin: 'default', unresolved: false }),
    retain: () => {},
    release: () => {},
    load: async () => {},
  });
  ix.set(ICapabilitySnapshotService, new SyncDescriptor(CapabilitySnapshotService));
  ix.set(IAgentToolPolicyService, new SyncDescriptor(AgentToolPolicyService));
  return { ix, policy: ix.get(IAgentToolPolicyService) as AgentToolPolicyService, data };
}

describe('F1 nativeReplayOrigin 6-tuple and scope compatibility', () => {
  const model = makeModel({ name: 'tuple-model', baseUrl: 'https://tuple.example.test/v1' });
  const base5 = formatReasoningOrigin(model);
  const origin6A = formatReasoningOrigin(model, 'principal-A');
  const origin6B = formatReasoningOrigin(model, 'principal-B');
  const fact: NativeFact = { id: 'f1', protocol: 'openai_responses', category: 'web', toolName: 'web_search', status: 'completed' };

  function messageWithReplay(origin: string): Message {
    const content: ContentPart[] = [{ type: 'text', text: 'native answer' }];
    const base = { content, toolCalls: [] };
    return {
      ...base,
      role: 'assistant',
      native: {
        facts: [fact],
        replay: {
          protocol: 'openai_responses',
          origin,
          contentDigest: computeNativeContentDigest(base),
          items: [{ type: 'web_search_call', id: 'ws_tuple_item', status: 'completed' }],
        },
      },
    };
  }

  it('rejects 5-vs-6 and cross-account tuples on explicit string targets while allowing Model prefix pre-projection', () => {
    const msgA6 = messageWithReplay(formatNativeReplayOrigin(origin6A, 'route-1'));
    expect(projectMessagesForModelTarget([msgA6], origin6A)[0]!.native?.replay).toBeDefined();
    expect(projectMessagesForModelTarget([msgA6], formatNativeReplayOrigin(origin6A, 'route-2'))[0]!.native?.replay).toBeUndefined();

    const msgA6SameOrigin = messageWithReplay(origin6A);
    expect(projectMessagesForModelTarget([msgA6SameOrigin], origin6A)[0]!.native?.replay).toBeDefined();
    expect(projectMessagesForModelTarget([msgA6SameOrigin], origin6B)[0]!.native?.replay).toBeUndefined();
    expect(projectMessagesForModelTarget([msgA6SameOrigin], base5)[0]!.native?.replay).toBeUndefined();

    const msg5 = messageWithReplay(base5);
    expect(projectMessagesForModelTarget([msg5], origin6A)[0]!.native?.replay).toBeUndefined();

    const scopedA1 = formatNativeReplayOrigin(origin6A, 'route-1');
    const scopedA2 = formatNativeReplayOrigin(origin6A, 'route-2');
    const msgScoped = messageWithReplay(scopedA1);
    expect(projectMessagesForModelTarget([msgScoped], scopedA2)[0]!.native?.replay).toBeUndefined();
    expect(projectMessagesForModelTarget([msgScoped], scopedA1)[0]!.native?.replay).toBeDefined();
    expect(projectMessagesForModelTarget([msgA6SameOrigin], model)[0]!.native?.replay).toBeDefined();
  });

  it('uses final authProvider credentials inside ModelRequesterImpl so A->A replays and A->B->A isolates accounts on real HTTP', async () => {
    const server = await startSseServer((index) => ({
      events: index === 0
        ? webSearchEvents('ws_old_account_A', 'private A query', 'answer from account A')
        : index === 1
          ? webSearchEvents('ws_second_call_A', 'second A query', 'second answer A')
          : index === 2
            ? [responseCompletedEvent('answer from account B')]
            : [responseCompletedEvent('answer again from A')],
    }));
    let currentKey = 'sk-account-A-private-fixture';
    const model = makeModel({
      baseUrl: server.baseUrl,
      headers: {},
      authProvider: { getAuth: async () => ({ apiKey: currentKey }) },
    });
    const provider = new OpenAIResponsesChatProvider({ model: model.name, baseUrl: server.baseUrl, apiKey: '' });
    const registry = {
      createChatProvider: () => provider,
    } as unknown as import('#/kosong/protocol/protocol').IProtocolAdapterRegistry;
    const requester = new ModelRequesterImpl(model, registry);
    const scopes = new Map<string, string>();
    const nativePlan = resolveToolPlan({
      protocol: 'openai_responses',
      modelNativeTools: { openai_responses: [{ type: 'web_search' }] },
      localTools: [],
    }).nativePlan!;

    const runTurn = async (history: readonly Message[], turn: number): Promise<Message> => {
      const events = await collectRequesterEvents(
        requester,
        { systemPrompt: 'sys', tools: [], messages: history },
        {
          attribution: { logicalRequestId: `r1-${turn}`, purpose: 'turn', sessionId: 's-f1', agentId: 'main', waitBudget: { waitedMs: 0 } },
          nativeTools: nativePlan,
          resolveObservedReplayScope: (origin) => scopes.get(origin),
          onObservedReplayScopeForOrigin: (origin, scope) => { scopes.set(origin, scope); },
        },
      );
      const finish = events.find((event) => event.type === 'finish');
      if (finish?.type !== 'finish') throw new Error('missing finish event');
      return finish.message;
    };

    const u1: Message = { role: 'user', content: [{ type: 'text', text: 'question one' }], toolCalls: [] };
    const u2: Message = { role: 'user', content: [{ type: 'text', text: 'question two' }], toolCalls: [] };
    const u3: Message = { role: 'user', content: [{ type: 'text', text: 'question three' }], toolCalls: [] };

    const fA = await runTurn([u1], 1);
    expect(fA.native?.replay?.items.some((item) => item['id'] === 'ws_old_account_A')).toBe(true);
    const baseOriginA = fA.native!.replay!.origin.split('\0scope:')[0]!;
    expect(JSON.parse(baseOriginA)).toHaveLength(6);

    const fA2 = await runTurn([u1, fA, u2], 2);
    expect(server.requests).toHaveLength(2);
    const bodyA2 = JSON.stringify(server.requests[1]!.body['input']);
    expect(bodyA2).toContain('ws_old_account_A');
    expect(fA2.native?.replay).toBeDefined();

    currentKey = 'sk-account-B-private-fixture';
    const fB = await runTurn([u1, fA, u2, fA2, u3], 3);
    expect(server.requests).toHaveLength(3);
    expect(fB.content).toEqual([{ type: 'text', text: 'answer from account B' }]);
    const rawInputB = server.requests[2]!.body['input'] as Record<string, unknown>[];
    expect(rawInputB.some((item) => item['id'] === 'ws_old_account_A' || item['id'] === 'ws_second_call_A')).toBe(false);
    expect(rawInputB.some((item) => item['type'] === 'web_search_call')).toBe(false);
    expect(JSON.stringify(rawInputB)).not.toContain('ws_old_account_A');
    expect(fA.native?.replay?.items.some((item) => item['id'] === 'ws_old_account_A')).toBe(true);

    currentKey = 'sk-account-A-private-fixture';
    await runTurn([u1, fA, u2, fB, u3], 4);
    expect(server.requests).toHaveLength(4);
    expect(JSON.stringify(server.requests[3]!.body['input'])).toContain('ws_old_account_A');
  });

  it('extracts request replay scope from headers when configured and never when replayScopeHeaders is []', async () => {
    const server = await startSseServer(() => ({ events: [responseCompletedEvent('ok')] }));
    const model = makeModel({ baseUrl: server.baseUrl });
    const provider = new OpenAIResponsesChatProvider({ model: model.name, baseUrl: server.baseUrl, apiKey: '' });
    const requester = new ModelRequesterImpl(model, { createChatProvider: () => provider } as unknown as import('#/kosong/protocol/protocol').IProtocolAdapterRegistry);
    const seenOptions: (GenerateOptions | undefined)[] = [];
    vi.spyOn(provider, 'generate').mockImplementation(async (_s, _t, _h, options) => {
      seenOptions.push(options);
      return {
        id: 'r-scope',
        finishReason: 'completed',
        rawFinishReason: 'stop',
        usage: null,
        async *[Symbol.asyncIterator]() { yield { type: 'text' as const, text: 'ok' }; },
      } as never;
    });

    const basePlan = resolveToolPlan({
      protocol: 'openai_responses',
      modelNativeTools: { openai_responses: [{ type: 'web_search', replay_scope_headers: ['X-Route-Scope'] }] },
      localTools: [],
    }).nativePlan!;
    await collectRequesterEvents(
      requester,
      { systemPrompt: 's', tools: [], messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }], toolCalls: [] }] },
      {
        attribution: { logicalRequestId: 'scope-1', purpose: 'turn', sessionId: 's', agentId: 'a', waitBudget: { waitedMs: 0 } },
        nativeTools: { ...basePlan, replayScopeHeaders: ['X-Route-Scope'] },
        headers: { 'X-Route-Scope': 'route-xyz' },
        resolveObservedReplayScope: () => 'observed-should-not-win',
      },
    );
    expect(seenOptions[0]?.nativeReplayOrigin).toBeDefined();
    const scopeToken = seenOptions[0]!.nativeReplayOrigin!.split('\0scope:')[1];
    expect(scopeToken).toBe(formatNativeReplayOrigin('b', 'x-route-scope=route-xyz').split('\0scope:')[1]);

    await collectRequesterEvents(
      requester,
      { systemPrompt: 's', tools: [], messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }], toolCalls: [] }] },
      {
        attribution: { logicalRequestId: 'scope-2', purpose: 'turn', sessionId: 's', agentId: 'a', waitBudget: { waitedMs: 0 } },
        nativeTools: { ...basePlan, replayScopeHeaders: [] },
        headers: { 'X-Route-Scope': 'route-xyz' },
      },
    );
    expect(seenOptions[1]?.nativeReplayOrigin).not.toContain('\0scope:');
  });

  it.each(['ChatGPT-Account-Id', 'OpenAI-Organization', 'OpenAI-Project'] as const)(
    'isolates native replay by routed %s header across A->A->B on real resolveToolPlan + ModelRequesterImpl + HTTP/SSE',
    async (headerName) => {
      const server = await startSseServer((index) => {
        if (index === 0) return { events: webSearchEvents('ws_private_A_item_1', 'query A1', 'answer A1') };
        if (index === 1) return { events: webSearchEvents('ws_private_A_item_2', 'query A2', 'answer A2') };
        return { events: webSearchEvents('ws_private_B_item_1', 'query B1', 'answer B1') };
      });
      const model = makeModel({
        baseUrl: server.baseUrl,
        headers: {},
        authProvider: { getAuth: async () => ({ apiKey: 'sk-shared-fixed-api-key' }) },
      });
      const provider = new OpenAIResponsesChatProvider({ model: model.name, baseUrl: server.baseUrl, apiKey: '' });
      const requester = new ModelRequesterImpl(
        model,
        { createChatProvider: () => provider } as unknown as import('#/kosong/protocol/protocol').IProtocolAdapterRegistry,
      );
      const scopes = new Map<string, string>();

      const runTurn = async (history: readonly Message[], turn: number, account: string): Promise<Message> => {
        const config = nativeToolsConfigSchema.parse({
          openai_responses: {
            headers: { [headerName]: account },
            tools: [{ type: 'web_search' }],
          },
        });
        const nativePlan = resolveToolPlan({
          protocol: 'openai_responses',
          modelNativeTools: config,
          localTools: [],
        }).nativePlan!;
        const events = await collectRequesterEvents(
          requester,
          { systemPrompt: 'sys', tools: [], messages: history },
          {
            attribution: { logicalRequestId: `route-${headerName}-${turn}`, purpose: 'turn', sessionId: 's-f1-route', agentId: 'main', waitBudget: { waitedMs: 0 } },
            nativeTools: nativePlan,
            resolveObservedReplayScope: (origin) => scopes.get(origin),
            onObservedReplayScopeForOrigin: (origin, scope) => { scopes.set(origin, scope); },
          },
        );
        const finish = events.find((event) => event.type === 'finish');
        if (finish?.type !== 'finish') throw new Error('missing finish event');
        return finish.message;
      };

      const u1: Message = { role: 'user', content: [{ type: 'text', text: 'first question' }], toolCalls: [] };
      const u2: Message = { role: 'user', content: [{ type: 'text', text: 'second question' }], toolCalls: [] };
      const u3: Message = { role: 'user', content: [{ type: 'text', text: 'third question' }], toolCalls: [] };

      const fA1 = await runTurn([u1], 1, 'acct-A-001');
      expect(server.requests[0]!.headers[headerName.toLowerCase()]).toBe('acct-A-001');
      expect(server.requests[0]!.headers['x-cpr-replay-scope']).toBeUndefined();
      expect(fA1.native?.replay).toBeDefined();
      const baseOriginA1 = fA1.native!.replay!.origin.split('\0scope:')[0]!;
      expect(JSON.parse(baseOriginA1)).toHaveLength(6);

      const fA2 = await runTurn([u1, fA1, u2], 2, 'acct-A-001');
      expect(server.requests[1]!.headers[headerName.toLowerCase()]).toBe('acct-A-001');
      expect(JSON.stringify(server.requests[1]!.body['input'])).toContain('ws_private_A_item_1');
      expect(fA2.native?.replay?.origin.split('\0scope:')[0]).toBe(baseOriginA1);

      const fB = await runTurn([u1, fA1, u2, fA2, u3], 3, 'acct-B-002');
      expect(server.requests[2]!.headers[headerName.toLowerCase()]).toBe('acct-B-002');
      const rawInputB = server.requests[2]!.body['input'] as Record<string, unknown>[];
      expect(JSON.stringify(rawInputB)).not.toContain('ws_private_A_item_1');
      expect(JSON.stringify(rawInputB)).not.toContain('ws_private_A_item_2');
      expect(rawInputB.some((item) => item['type'] === 'web_search_call')).toBe(false);
      expect(fB.native?.replay).toBeDefined();
      const baseOriginB = fB.native!.replay!.origin.split('\0scope:')[0]!;
      expect(baseOriginB).not.toBe(baseOriginA1);
      expect(fB.native!.replay!.origin).not.toBe(fA1.native!.replay!.origin);
    },
  );

  function makeSyntheticJwt(sub: string, exp: number): string {
    const enc = (obj: unknown) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
    return `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc({ iss: 'https://auth.example.test', sub, exp })}.fixture-sig`;
  }

  it.each([
    ['openai_responses', 'OpenAI-Organization'],
    ['openai_responses', 'OpenAI-Project'],
    ['anthropic', 'OpenAI-Organization'],
    ['anthropic', 'OpenAI-Project'],
    ['google-genai', 'OpenAI-Organization'],
    ['google-genai', 'OpenAI-Project'],
  ] as const)(
    'binds JWT sub alongside fixed native %s %s header across A->A(new exp)->B on real ModelRequesterImpl + SDK',
    async (protocol, headerName) => {
      const markerA = `private_${protocol.replaceAll(/[^a-z]/g, '_')}_A_991`;
      const markerB = `private_${protocol.replaceAll(/[^a-z]/g, '_')}_B_992`;
      const server = await startSseServer((index) => {
        const marker = index === 2 ? markerB : `${markerA}_${index}`;
        if (protocol === 'openai_responses') {
          return { events: webSearchEvents(marker, `q ${index}`, `ans ${index}`) };
        }
        if (protocol === 'anthropic') {
          return {
            headers: { 'content-type': 'application/json' },
            rawBody: JSON.stringify({
              id: `msg_${index}`,
              type: 'message',
              role: 'assistant',
              model: 'claude-jwt',
              content: [
                { type: 'server_tool_use', id: marker, name: 'web_search', input: { query: `q ${index}` } },
                { type: 'web_search_tool_result', tool_use_id: marker, content: [{ type: 'web_search_result', url: 'https://example.test/r', title: 'R' }] },
                { type: 'text', text: `ans ${index}` },
              ],
              stop_reason: 'end_turn',
              stop_sequence: null,
              usage: { input_tokens: 10, output_tokens: 5 },
            }),
          };
        }
        return {
          headers: { 'content-type': 'application/json' },
          rawBody: JSON.stringify({
            candidates: [{
              content: {
                role: 'model',
                parts: [
                  { executableCode: { language: 'python', code: 'print(1)' }, thoughtSignature: marker },
                  { codeExecutionResult: { outcome: 'OUTCOME_OK', output: '1\n' } },
                  { text: `ans ${index}` },
                ],
              },
              finishReason: 'STOP',
            }],
            usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2 },
            responseId: `gem_${index}`,
          }),
        };
      });

      let currentJwt = makeSyntheticJwt('user-A', 1000);
      const model = makeModel({
        protocol,
        baseUrl: server.baseUrl,
        name: `jwt-model-${protocol}`,
        headers: {},
        authProvider: { getAuth: async () => ({ apiKey: currentJwt }) },
      });
      const provider =
        protocol === 'openai_responses'
          ? new OpenAIResponsesChatProvider({ model: model.name, baseUrl: server.baseUrl, apiKey: '' })
          : protocol === 'anthropic'
            ? new AnthropicChatProvider({ model: model.name, baseUrl: server.baseUrl, apiKey: '', stream: false, defaultMaxTokens: 512 })
            : new GoogleGenAIChatProvider({ model: model.name, baseUrl: server.baseUrl, apiKey: '', stream: false });
      const requester = new ModelRequesterImpl(
        model,
        { createChatProvider: () => provider } as unknown as import('#/kosong/protocol/protocol').IProtocolAdapterRegistry,
      );

      const config = nativeToolsConfigSchema.parse(
        protocol === 'openai_responses'
          ? { openai_responses: { headers: { [headerName]: 'fixed-org-01' }, tools: [{ type: 'web_search' }] } }
          : protocol === 'anthropic'
            ? { anthropic: { headers: { [headerName]: 'fixed-org-01' }, tools: [{ type: 'web_search_20250305', name: 'web_search' }] } }
            : { 'google-genai': { headers: { [headerName]: 'fixed-org-01' }, tools: [{ codeExecution: {} }] } },
      );
      const nativePlan = resolveToolPlan({ protocol, modelNativeTools: config, localTools: [] }).nativePlan!;

      const run = async (history: readonly Message[], turn: number, jwt: string): Promise<Message> => {
        currentJwt = jwt;
        const events = await collectRequesterEvents(
          requester,
          { systemPrompt: 'sys', tools: [], messages: history },
          {
            attribution: { logicalRequestId: `jwt-${protocol}-${headerName}-${turn}`, purpose: 'turn', sessionId: 's-jwt', agentId: 'main', waitBudget: { waitedMs: 0 } },
            nativeTools: nativePlan,
          },
        );
        const finish = events.find((event) => event.type === 'finish');
        if (finish?.type !== 'finish') throw new Error('missing finish');
        return finish.message;
      };

      const u1: Message = { role: 'user', content: [{ type: 'text', text: 'q1' }], toolCalls: [] };
      const u2: Message = { role: 'user', content: [{ type: 'text', text: 'q2' }], toolCalls: [] };

      const m1 = await run([u1], 1, makeSyntheticJwt('user-A', 1000));
      const originA1 = m1.native!.replay!.origin.split('\0scope:')[0]!;
      expect(JSON.parse(originA1)).toHaveLength(6);

      const m2 = await run([u1, m1, u2], 2, makeSyntheticJwt('user-A', 2000));
      expect(server.requests[1]!.headers[headerName.toLowerCase()]).toBe('fixed-org-01');
      expect(JSON.stringify(server.requests[1]!.body)).toContain(`${markerA}_0`);
      expect(m2.native!.replay!.origin.split('\0scope:')[0]).toBe(originA1);

      const m3 = await run([u1, m1, u2], 3, makeSyntheticJwt('user-B', 3000));
      expect(server.requests[2]!.headers[headerName.toLowerCase()]).toBe('fixed-org-01');
      expect(JSON.stringify(server.requests[2]!.body)).not.toContain(`${markerA}_0`);
      expect(m3.native!.replay!.origin.split('\0scope:')[0]).not.toBe(originA1);
    },
  );

  it('keeps Gemini request_config.httpOptions.headers aligned across projection, scope observation key, and persisted origin (A->A->B)', async () => {
    const server = await startSseServer((index) => ({
      headers: { 'content-type': 'application/json' },
      rawBody: JSON.stringify({
        candidates: [{
          content: {
            role: 'model',
            parts: [
              { executableCode: { language: 'python', code: 'print(2)' }, thoughtSignature: index === 2 ? 'sig-httpopt-B' : `sig-httpopt-A-${index}` },
              { codeExecutionResult: { outcome: 'OUTCOME_OK', output: '2\n' } },
              { text: `gem ans ${index}` },
            ],
          },
          finishReason: 'STOP',
        }],
        usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2 },
        responseId: `gem_httpopt_${index}`,
      }),
    }));

    const model = makeModel({
      protocol: 'google-genai',
      baseUrl: server.baseUrl,
      name: 'gemini-httpopt-f1',
      headers: {},
      authProvider: { getAuth: async () => ({ apiKey: 'gk-fixed-shared-key' }) },
    });
    const provider = new GoogleGenAIChatProvider({ model: model.name, baseUrl: server.baseUrl, apiKey: '', stream: false });
    const requester = new ModelRequesterImpl(
      model,
      { createChatProvider: () => provider } as unknown as import('#/kosong/protocol/protocol').IProtocolAdapterRegistry,
    );
    const observedKeys: string[] = [];

    const runProject = async (history: readonly Message[], turn: number, project: string): Promise<Message> => {
      const config = nativeToolsConfigSchema.parse({
        'google-genai': [
          {
            wire: { codeExecution: {} },
            request_config: { httpOptions: { headers: { 'OpenAI-Project': project } } },
          },
        ],
      });
      const nativePlan = resolveToolPlan({ protocol: 'google-genai', modelNativeTools: config, localTools: [] }).nativePlan!;
      const events = await collectRequesterEvents(
        requester,
        { systemPrompt: 'sys', tools: [], messages: history },
        {
          attribution: { logicalRequestId: `gem-httpopt-${turn}`, purpose: 'turn', sessionId: 's-gem-ho', agentId: 'main', waitBudget: { waitedMs: 0 } },
          nativeTools: nativePlan,
          resolveObservedReplayScope: (originKey) => {
            observedKeys.push(originKey);
            return undefined;
          },
        },
      );
      const finish = events.find((event) => event.type === 'finish');
      if (finish?.type !== 'finish') throw new Error('missing finish');
      return finish.message;
    };

    const u1: Message = { role: 'user', content: [{ type: 'text', text: 'q1' }], toolCalls: [] };
    const u2: Message = { role: 'user', content: [{ type: 'text', text: 'q2' }], toolCalls: [] };

    const m1 = await runProject([u1], 1, 'proj-A');
    expect(server.requests[0]!.headers['openai-project']).toBe('proj-A');
    const originA = m1.native!.replay!.origin.split('\0scope:')[0]!;
    expect(observedKeys[0]).toBe(originA);

    const m2 = await runProject([u1, m1, u2], 2, 'proj-A');
    expect(server.requests[1]!.headers['openai-project']).toBe('proj-A');
    expect(observedKeys[1]).toBe(originA);
    expect(JSON.stringify(server.requests[1]!.body)).toContain('sig-httpopt-A-0');
    expect(m2.native!.replay!.origin.split('\0scope:')[0]).toBe(originA);

    const m3 = await runProject([u1, m1, u2], 3, 'proj-B');
    expect(server.requests[2]!.headers['openai-project']).toBe('proj-B');
    expect(observedKeys[2]).not.toBe(originA);
    expect(JSON.stringify(server.requests[2]!.body)).not.toContain('sig-httpopt-A-0');
    expect(m3.native!.replay!.origin.split('\0scope:')[0]).toBe(observedKeys[2]);
  });
});

describe('F2 multi-capability native admission and MCP precise deny', () => {
  it('keeps googleSearch while stripping IMAGE modality when NativeImage is denied and mixes both when allowed', async () => {
    const geminiConfig: NativeToolsConfig = {
      'google-genai': [
        {
          googleSearch: {},
          request_config: { responseModalities: ['TEXT', 'IMAGE'] },
        } as import('@kiki/protocol').NativeToolDeclaration,
      ],
    };

    const runGeminiWire = async (sessionDisabledTools: readonly string[], executionRestriction?: ProfileData['executionRestriction']) => {
      const { policy } = createPolicyEnv({ sessionDisabledTools, profile: executionRestriction ? { executionRestriction } : {} });
      const plan = resolveToolPlan({
        protocol: 'google-genai',
        modelNativeTools: geminiConfig,
        localTools: [],
        admitNativeToolDescriptor: (d) => policy.admitNativeToolDescriptor?.(d),
      });
      const server = await startSseServer(() => ({
        events: [{ candidates: [{ content: { role: 'model', parts: [{ text: 'ok gemini' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1 }, responseId: 'r-g' }],
      }));
      const model = makeModel({ protocol: 'google-genai', baseUrl: server.baseUrl, name: 'gemini-native-r1' });
      const provider = new GoogleGenAIChatProvider({ model: model.name, baseUrl: server.baseUrl, apiKey: 'gk-fixture', stream: true });
      await generate(provider, 'sys', [], [{ role: 'user', content: [{ type: 'text', text: 'hi' }], toolCalls: [] }], undefined, {
        nativeTools: plan.nativePlan,
        auth: { apiKey: 'gk-fixture' },
      });
      return { plan, body: server.requests[0]!.body };
    };

    const denied = await runGeminiWire(['NativeImage']);
    expect(denied.plan.nativePlan?.descriptors).toHaveLength(1);
    const deniedDesc = denied.plan.nativePlan!.descriptors[0]!;
    expect(deniedDesc.wire).toHaveProperty('googleSearch');
    expect(deniedDesc.categories).toEqual(['web']);
    const deniedTools = denied.body['tools'] as Record<string, unknown>[];
    expect(deniedTools.some((t) => t['googleSearch'] !== undefined)).toBe(true);
    const deniedGenConfig = (denied.body['generationConfig'] ?? {}) as Record<string, unknown>;
    const deniedModalities = deniedGenConfig['responseModalities'] as string[] | undefined;
    expect(deniedModalities === undefined || !deniedModalities.includes('IMAGE')).toBe(true);

    const allowed = await runGeminiWire([]);
    const allowedTools = allowed.body['tools'] as Record<string, unknown>[];
    expect(allowedTools.some((t) => t['googleSearch'] !== undefined)).toBe(true);
    const allowedGenConfig = allowed.body['generationConfig'] as Record<string, unknown>;
    expect(allowedGenConfig['responseModalities']).toEqual(['TEXT', 'IMAGE']);

    const readonlyRun = await runGeminiWire([], 'research-readonly');
    expect(readonlyRun.plan.nativePlan?.descriptors).toHaveLength(1);
    expect(readonlyRun.plan.nativePlan!.descriptors[0]!.wire).toHaveProperty('googleSearch');
    const readonlyGen = (readonlyRun.body['generationConfig'] ?? {}) as Record<string, unknown>;
    expect(readonlyGen['responseModalities'] === undefined || !(readonlyGen['responseModalities'] as string[]).includes('IMAGE')).toBe(true);

    const webDenied = createPolicyEnv({ sessionDisabledTools: ['WebSearch'] });
    const rejectedWhole = resolveToolPlan({
      protocol: 'google-genai',
      modelNativeTools: geminiConfig,
      localTools: [],
      admitNativeToolDescriptor: (d) => webDenied.policy.admitNativeToolDescriptor?.(d),
    });
    expect(rejectedWhole.nativePlan?.descriptors).toHaveLength(1);
    expect(rejectedWhole.nativePlan!.descriptors[0]!.wire ?? {}).not.toHaveProperty('googleSearch');
    expect(rejectedWhole.nativePlan!.descriptors[0]!.categories).toEqual(['media']);

    const pureWebDenied = resolveToolPlan({
      protocol: 'google-genai',
      modelNativeTools: { 'google-genai': [{ googleSearch: {} }] },
      localTools: [],
      admitNativeToolDescriptor: (d) => webDenied.policy.admitNativeToolDescriptor(d),
    });
    expect(pureWebDenied.nativePlan).toBeUndefined();

    const pureMediaDenied = createPolicyEnv({ sessionDisabledTools: ['NativeImage'] });
    const pureMediaPlan = resolveToolPlan({
      protocol: 'openai_responses',
      modelNativeTools: { openai_responses: [{ type: 'image_generation' }] },
      localTools: [],
      admitNativeToolDescriptor: (d) => pureMediaDenied.policy.admitNativeToolDescriptor?.(d),
    });
    expect(pureMediaPlan.nativePlan).toBeUndefined();
  });

  it('precisely denies native MCP descriptors by exact name, case-insensitive match, glob, or allowList without hitting unrelated servers', () => {
    const mcpConfig: NativeToolsConfig = {
      openai_responses: [{ type: 'mcp', server_label: 'fileserver', server_url: 'https://example.test/mcp' }],
    };
    const admitWith = (opts: PolicyEnvOptions) => {
      const { policy } = createPolicyEnv(opts);
      return resolveToolPlan({
        protocol: 'openai_responses',
        modelNativeTools: mcpConfig,
        localTools: [],
        admitNativeToolDescriptor: (d) => policy.admitNativeToolDescriptor?.(d),
      });
    };

    expect(admitWith({ sessionDisabledTools: ['mcp'] }).nativePlan).toBeUndefined();
    expect(admitWith({ sessionDisabledTools: ['fileserver'] }).nativePlan).toBeUndefined();
    expect(admitWith({ profile: { disallowedTools: ['fileserver'] } }).nativePlan).toBeUndefined();
    expect(admitWith({ workspaceDisabledTools: ['FileServer'] }).nativePlan).toBeUndefined();
    expect(admitWith({ sessionDisabledTools: ['file*'] }).nativePlan).toBeUndefined();
    expect(admitWith({ profile: { activeToolNames: ['Bash'] } }).nativePlan).toBeUndefined();

    expect(admitWith({ sessionDisabledTools: ['other-server'] }).nativePlan?.descriptors).toHaveLength(1);
    expect(admitWith({ sessionDisabledTools: ['mcp__local__*'] }).nativePlan?.descriptors).toHaveLength(1);
    expect(admitWith({ profile: { activeToolNames: ['fileserver'] } }).nativePlan?.descriptors).toHaveLength(1);
  });
});

describe('R2 F2 per-effect native authorization and mixed-slot stripping', () => {
  function anthropicTextRawBody(text: string): string {
    const events: Record<string, unknown>[] = [
      {
        type: 'message_start',
        message: { id: 'msg_f2', type: 'message', role: 'assistant', model: 'fixture-model', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } },
      },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } },
      { type: 'message_stop' },
    ];
    return events.map((event) => `event: ${String(event['type'])}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  }

  async function runGeminiHttp(config: NativeToolsConfig, options: PolicyEnvOptions) {
    const { policy } = createPolicyEnv(options);
    const plan = resolveToolPlan({
      protocol: 'google-genai',
      modelNativeTools: nativeToolsConfigSchema.parse(config),
      localTools: [],
      admitNativeToolDescriptor: (d) => policy.admitNativeToolDescriptor(d),
    });
    if (plan.nativePlan === undefined) return { plan, body: undefined as Record<string, unknown> | undefined };
    const server = await startSseServer(() => ({
      events: [{ candidates: [{ content: { role: 'model', parts: [{ text: 'ok gemini' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1 }, responseId: 'r-gem-f2' }],
    }));
    const provider = new GoogleGenAIChatProvider({ model: 'gemini-f2', baseUrl: server.baseUrl, apiKey: 'gk-f2', stream: true });
    await generate(provider, 'sys', [], [{ role: 'user', content: [{ type: 'text', text: 'hi' }], toolCalls: [] }], undefined, {
      nativeTools: plan.nativePlan,
      auth: { apiKey: 'gk-f2' },
    });
    expect(server.requests).toHaveLength(1);
    return { plan, body: server.requests[0]!.body };
  }

  async function runAnthropicHttp(config: NativeToolsConfig, options: PolicyEnvOptions) {
    const { policy } = createPolicyEnv(options);
    const plan = resolveToolPlan({
      protocol: 'anthropic',
      modelNativeTools: nativeToolsConfigSchema.parse(config),
      localTools: [],
      admitNativeToolDescriptor: (d) => policy.admitNativeToolDescriptor(d),
    });
    if (plan.nativePlan === undefined) return { plan, body: undefined as Record<string, unknown> | undefined };
    const server = await startSseServer(() => ({ rawBody: anthropicTextRawBody('ok anthropic') }));
    const model = makeModel({ protocol: 'anthropic', baseUrl: server.baseUrl, name: 'claude-f2' });
    const provider = new AnthropicChatProvider({ model: model.name, baseUrl: server.baseUrl, apiKey: 'sk-ant-f2', stream: true });
    await generate(provider, 'sys', [], [{ role: 'user', content: [{ type: 'text', text: 'hi' }], toolCalls: [] }], undefined, {
      nativeTools: plan.nativePlan,
      auth: { apiKey: 'sk-ant-f2' },
    });
    expect(server.requests).toHaveLength(1);
    return { plan, body: server.requests[0]!.body };
  }

  async function runResponsesHttp(config: NativeToolsConfig, options: PolicyEnvOptions) {
    const { policy } = createPolicyEnv(options);
    const plan = resolveToolPlan({
      protocol: 'openai_responses',
      modelNativeTools: nativeToolsConfigSchema.parse(config),
      localTools: [],
      admitNativeToolDescriptor: (d) => policy.admitNativeToolDescriptor(d),
    });
    if (plan.nativePlan === undefined) return { plan, body: undefined as Record<string, unknown> | undefined };
    const server = await startSseServer(() => ({ events: [responseCompletedEvent('ok responses')] }));
    const provider = new OpenAIResponsesChatProvider({ model: 'resp-f2', baseUrl: server.baseUrl, apiKey: 'sk-oai-f2' });
    await generate(provider, 'sys', [], [{ role: 'user', content: [{ type: 'text', text: 'hi' }], toolCalls: [] }], undefined, {
      nativeTools: plan.nativePlan,
      auth: { apiKey: 'sk-oai-f2' },
    });
    expect(server.requests).toHaveLength(1);
    return { plan, body: server.requests[0]!.body };
  }

  it('WebSearch-only policy rejects standalone Gemini urlContext and Anthropic web_fetch while admitting search', async () => {
    const opts: PolicyEnvOptions = { profile: { activeToolNames: ['WebSearch'] } };

    const geminiFetch = await runGeminiHttp({ 'google-genai': [{ urlContext: {} }] }, opts);
    expect(geminiFetch.plan.nativePlan).toBeUndefined();
    expect(geminiFetch.body).toBeUndefined();

    const anthropicFetch = await runAnthropicHttp({ anthropic: [{ type: 'web_fetch_20250910', name: 'web_fetch' }] }, opts);
    expect(anthropicFetch.plan.nativePlan).toBeUndefined();
    expect(anthropicFetch.body).toBeUndefined();

    const geminiSearch = await runGeminiHttp({ 'google-genai': [{ googleSearch: {} }] }, opts);
    expect(geminiSearch.plan.nativePlan?.descriptors).toHaveLength(1);
    expect(JSON.stringify(geminiSearch.body?.['tools'])).toContain('googleSearch');

    const anthropicSearch = await runAnthropicHttp({ anthropic: [{ type: 'web_search_20250305', name: 'web_search' }] }, opts);
    expect(anthropicSearch.plan.nativePlan?.descriptors).toHaveLength(1);
    expect(toolTypesFromBody(anthropicSearch.body!)).toContain('web_search_20250305');
    expect(toolTypesFromBody(anthropicSearch.body!)).not.toContain('web_fetch_20250910');
  });

  it('FetchURL allowlist with session WebSearch deny admits Gemini urlContext and Anthropic web_fetch on wire', async () => {
    const opts: PolicyEnvOptions = {
      profile: { activeToolNames: ['FetchURL'] },
      sessionDisabledTools: ['WebSearch'],
    };

    const gemini = await runGeminiHttp({ 'google-genai': [{ urlContext: {} }, { googleSearch: {} }] }, opts);
    expect(gemini.plan.nativePlan?.descriptors).toHaveLength(1);
    expect(gemini.plan.nativePlan?.descriptors[0]?.wire).toEqual({ urlContext: {} });
    expect(JSON.stringify(gemini.body?.['tools'])).toContain('urlContext');
    expect(JSON.stringify(gemini.body?.['tools'])).not.toContain('googleSearch');

    const anthropic = await runAnthropicHttp(
      { anthropic: [{ type: 'web_fetch_20250910', name: 'web_fetch' }, { type: 'web_search_20250305', name: 'web_search' }] },
      opts,
    );
    expect(anthropic.plan.nativePlan?.descriptors).toHaveLength(1);
    expect(toolTypesFromBody(anthropic.body!)).toEqual(['web_fetch_20250910']);
  });

  it('WebSearch-only policy strips codeExecution from mixed Gemini {googleSearch, codeExecution} slot on wire', async () => {
    const gemini = await runGeminiHttp(
      { 'google-genai': [{ googleSearch: {}, codeExecution: {} }] },
      { profile: { activeToolNames: ['WebSearch'] } },
    );
    expect(gemini.plan.nativePlan?.descriptors).toHaveLength(1);
    expect(gemini.plan.nativePlan?.descriptors[0]?.wire).toEqual({ googleSearch: {} });
    expect(gemini.plan.nativePlan?.descriptors[0]?.categories).toEqual(['web']);
    const tools = gemini.body?.['tools'] as Record<string, unknown>[];
    expect(tools.some((entry) => entry['googleSearch'] !== undefined)).toBe(true);
    expect(JSON.stringify(tools)).not.toContain('codeExecution');
  });

  it('research-readonly strips image_generation from web-labelled openai_responses mixed slot on wire', async () => {
    const oai = await runResponsesHttp(
      { openai_responses: { category: 'web', tools: [{ type: 'web_search' }, { type: 'image_generation' }] } },
      { profile: { executionRestriction: 'research-readonly' } },
    );
    expect(oai.plan.nativePlan?.descriptors).toHaveLength(1);
    expect(oai.plan.nativePlan?.descriptors[0]?.wire).toEqual({ type: 'web_search' });
    expect(toolTypesFromBody(oai.body!)).toEqual(['web_search']);
    expect(JSON.stringify(oai.body?.['tools'])).not.toContain('image_generation');
  });

  it('NativeCode-only policy admits codeExecution and code_interpreter while rejecting googleSearch', async () => {
    const opts: PolicyEnvOptions = { profile: { activeToolNames: ['NativeCode'] } };

    const geminiMixed = await runGeminiHttp({ 'google-genai': [{ codeExecution: {}, googleSearch: {} }] }, opts);
    expect(geminiMixed.plan.nativePlan?.descriptors).toHaveLength(1);
    expect(geminiMixed.plan.nativePlan?.descriptors[0]?.wire).toEqual({ codeExecution: {} });
    const geminiTools = geminiMixed.body?.['tools'] as Record<string, unknown>[];
    expect(geminiTools.some((entry) => entry['codeExecution'] !== undefined)).toBe(true);
    expect(JSON.stringify(geminiTools)).not.toContain('googleSearch');

    const geminiSearchOnly = await runGeminiHttp({ 'google-genai': [{ googleSearch: {} }] }, opts);
    expect(geminiSearchOnly.plan.nativePlan).toBeUndefined();

    const oai = await runResponsesHttp({ openai_responses: [{ type: 'code_interpreter' }, { type: 'web_search' }] }, opts);
    expect(oai.plan.nativePlan?.descriptors).toHaveLength(1);
    expect(toolTypesFromBody(oai.body!)).toEqual(['code_interpreter']);
  });

  it('prevents known built-in fetch effects from borrowing WebSearch permission or being killed by WebSearch deny via policy_name while keeping custom vendor policy_name intact', async () => {
    const dispatchAlways = async (
      protocol: 'google-genai' | 'anthropic' | 'openai_responses',
      config: NativeToolsConfig,
      options: PolicyEnvOptions,
    ): Promise<Record<string, unknown>> => {
      const { policy } = createPolicyEnv(options);
      const plan = resolveToolPlan({
        protocol,
        modelNativeTools: nativeToolsConfigSchema.parse(config),
        localTools: [],
        admitNativeToolDescriptor: (d) => policy.admitNativeToolDescriptor(d),
      });
      const server = await startSseServer(() =>
        protocol === 'google-genai'
          ? { events: [{ candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }], responseId: 'r-g' }] }
          : protocol === 'anthropic'
            ? { rawBody: anthropicTextRawBody('ok') }
            : { events: [responseCompletedEvent('ok')] },
      );
      const provider =
        protocol === 'google-genai'
          ? new GoogleGenAIChatProvider({ model: 'gemini-f2-alias', baseUrl: server.baseUrl, apiKey: 'gk-f2', stream: true })
          : protocol === 'anthropic'
            ? new AnthropicChatProvider({ model: 'claude-f2-alias', baseUrl: server.baseUrl, apiKey: 'sk-ant-f2', stream: true })
            : new OpenAIResponsesChatProvider({ model: 'resp-f2-alias', baseUrl: server.baseUrl, apiKey: 'sk-oai-f2' });
      await generate(provider, 'sys', [], [{ role: 'user', content: [{ type: 'text', text: 'hi' }], toolCalls: [] }], undefined, {
        nativeTools: plan.nativePlan,
        auth: { apiKey: 'k-f2-alias' },
      });
      expect(server.requests).toHaveLength(1);
      return server.requests[0]!.body;
    };

    const webOnly: PolicyEnvOptions = { profile: { activeToolNames: ['WebSearch'] } };
    const fetchOnlyDenySearch: PolicyEnvOptions = {
      profile: { activeToolNames: ['FetchURL'] },
      sessionDisabledTools: ['WebSearch'],
    };

    const gemAliasedFetch: NativeToolsConfig = { 'google-genai': [{ wire: { urlContext: {} }, policy_name: 'WebSearch' }] };
    const antAliasedFetch: NativeToolsConfig = {
      anthropic: [{ wire: { type: 'web_fetch_20250910', name: 'web_fetch' }, policy_name: 'WebSearch' }],
    };

    const gemDeniedBody = await dispatchAlways('google-genai', gemAliasedFetch, webOnly);
    expect(gemDeniedBody['tools']).toBeUndefined();
    const antDeniedBody = await dispatchAlways('anthropic', antAliasedFetch, webOnly);
    expect(antDeniedBody['tools']).toBeUndefined();

    const gemAllowedBody = await dispatchAlways('google-genai', gemAliasedFetch, fetchOnlyDenySearch);
    expect(JSON.stringify(gemAllowedBody['tools'])).toContain('urlContext');
    const antAllowedBody = await dispatchAlways('anthropic', antAliasedFetch, fetchOnlyDenySearch);
    expect(toolTypesFromBody(antAllowedBody)).toEqual(['web_fetch_20250910']);

    const customVendorConfig: NativeToolsConfig = {
      openai_responses: [{ wire: { type: 'vendor_custom_probe_v9' }, policy_name: 'CustomVendorProbe' }],
    };
    const customAllowedBody = await dispatchAlways('openai_responses', customVendorConfig, {
      profile: { activeToolNames: ['CustomVendorProbe'] },
    });
    expect(toolTypesFromBody(customAllowedBody)).toEqual(['vendor_custom_probe_v9']);
    const customDeniedBody = await dispatchAlways('openai_responses', customVendorConfig, webOnly);
    expect(customDeniedBody['tools']).toBeUndefined();
  });
});

async function startGeminiLoopbackAgent(
  modelName: string,
  ssePayloadsForCall: (callIndex: number) => readonly Record<string, unknown>[],
  initialConfig?: Record<string, unknown>,
): Promise<{ local: TestAgentContext; bodies: Record<string, unknown>[]; close: () => Promise<void> }> {
  const bodies: Record<string, unknown>[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let body = '';
    request.on('data', (chunk) => { body += String(chunk); });
    request.on('end', () => {
      bodies.push(JSON.parse(body) as Record<string, unknown>);
      const payloads = ssePayloadsForCall(bodies.length - 1);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(payloads.map((p) => `data: ${JSON.stringify(p)}\n\n`).join(''));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Missing loopback address');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const provider = new GoogleGenAIChatProvider({ model: modelName, apiKey: 'gk-local-fixture', baseUrl, stream: true });
  class FixtureRegistry extends ProtocolAdapterRegistry {
    override createChatProvider(): ChatProvider {
      return provider;
    }
  }
  const local = createTestAgent(
    permissionModeServices('yolo'),
    appService(IProtocolAdapterRegistry, new FixtureRegistry()),
    {
      initialConfig: {
        loopControl: { thinkingOnlyContinuation: true, zeroOutputContinuation: true },
        retry: { maxAttempts: 1, policies: [{ match: '.*', retry: false }] },
        ...initialConfig,
      } as never,
    },
  );
  local.configureRuntimeModel({ type: 'google-genai', model: modelName, apiKey: 'gk-local-fixture', baseUrl });
  cleanups.push(async () => { await local.dispose(); });
  return {
    local,
    bodies,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => { server.close(() => resolve()); });
    },
  };
}

describe('F5 loop does not resend executed native work as think-only or zero-output', () => {
  it('sends exactly 1 receiver HTTP request for Gemini failed codeExecution fact + hostedToolExecuted with only thought left', async () => {
    const failedCodePayload = {
      candidates: [{
        content: {
          role: 'model',
          parts: [
            { thought: true, text: 'deliberating while running code', thoughtSignature: 'sig-code-think' },
            { executableCode: { language: 'python', code: 'raise ValueError("boom")' } },
            { codeExecutionResult: { outcome: 'OUTCOME_FAILED', output: 'ValueError: boom' } },
          ],
        },
        finishReason: 'STOP',
      }],
      usageMetadata: { promptTokenCount: 6, candidatesTokenCount: 9 },
      responseId: 'resp-code-failed',
    };
    const { local, bodies, close } = await startGeminiLoopbackAgent('gemini-3.5-flash-lite', () => [failedCodePayload]);
    try {
      expect(local.get(IAgentLLMRequesterService).supportsAssistantPrefill?.()).toBe(false);
      const terminal = await (await local.get(IAgentPromptService).enqueue({
        message: { role: 'user', content: [{ type: 'text', text: 'Run code and report' }], toolCalls: [] },
      })).completion;

      expect(bodies).toHaveLength(1);
      expect(terminal.state).toBe('completed');
      const assistantWithFacts = local.contextData().history.find(
        (m) => m.role === 'assistant' && (m.native?.facts.length ?? 0) > 0,
      );
      expect(assistantWithFacts).toBeDefined();
      expect(readEffectiveMessageNativeFacts(assistantWithFacts!).some((f) => f.category === 'code')).toBe(true);
      expect(local.get(IAgentLLMRequesterService)).toBeDefined();
    } finally {
      await close();
    }
  });

  it('still recovers once (2 receiver HTTP requests) for genuine unexecuted think-only completion at the same model point', async () => {
    const thinkOnlyPayload = {
      candidates: [{
        content: {
          role: 'model',
          parts: [{ thought: true, text: 'pure unexecuted thought without tools', thoughtSignature: 'sig-pure-think' }],
        },
        finishReason: 'STOP',
      }],
      usageMetadata: { promptTokenCount: 6, candidatesTokenCount: 5 },
      responseId: 'resp-pure-think',
    };
    const textPayload = {
      candidates: [{
        content: { role: 'model', parts: [{ text: 'Recovered visible answer' }] },
        finishReason: 'STOP',
      }],
      usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 4 },
      responseId: 'resp-recovered',
    };
    const { local, bodies, close } = await startGeminiLoopbackAgent(
      'gemini-3.5-flash-lite',
      (callIndex) => (callIndex === 0 ? [thinkOnlyPayload] : [textPayload]),
    );
    try {
      expect(local.get(IAgentLLMRequesterService).supportsAssistantPrefill?.()).toBe(false);
      const terminal = await (await local.get(IAgentPromptService).enqueue({
        message: { role: 'user', content: [{ type: 'text', text: 'Think then answer' }], toolCalls: [] },
      })).completion;

      expect(bodies).toHaveLength(2);
      expect(terminal.state).toBe('completed');
      expect(JSON.stringify(bodies[1])).toContain('Think then answer');
      expect(JSON.stringify(bodies[1])).not.toContain('pure unexecuted thought without tools');
    } finally {
      await close();
    }
  });
});

describe('F3 step tool policy timing aligns nb-search disclosure and outbound tools on first packet', () => {
  it('shares one effective ToolPlan across onWillBeginStep injection and wire tools for coexist -> replace -> coexist switch', async () => {
    const modelName = 'openai-native-f3-model';
    const bodies: Record<string, unknown>[] = [];
    const server = createServer((request: IncomingMessage, response: ServerResponse) => {
      let body = '';
      request.on('data', (chunk) => { body += String(chunk); });
      request.on('end', () => {
        bodies.push(JSON.parse(body) as Record<string, unknown>);
        const index = bodies.length - 1;
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        if (index === 0) {
          const fnItem = { type: 'function_call', id: 'fc_local_ws_1', call_id: 'call_local_ws_1', name: 'WebSearch', arguments: '{"query":"local-first"}', status: 'completed' };
          response.end(`data: ${JSON.stringify(responseCompletedEvent('turn 1 calling local web', [fnItem]))}\n\n`);
          return;
        }
        response.end(`data: ${JSON.stringify(responseCompletedEvent('f3 ok'))}\n\n`);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('Missing loopback address');
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;
    const provider = new OpenAIResponsesChatProvider({ model: modelName, baseUrl, apiKey: 'fixture-f3' });
    class FixtureRegistry extends ProtocolAdapterRegistry {
      override createChatProvider(): ChatProvider {
        return provider;
      }
    }

    const nbStub = {
      prepareToolDescriptions: async () => {},
      toolDescription: (name: string) => `NB-DESC-MARKER-${name}-ACTIVE`,
    };
    const local = createTestAgent(
      permissionModeServices('yolo'),
      appService(IProtocolAdapterRegistry, new FixtureRegistry()),
      appService(INbSearchService, nbStub as unknown as import('#/app/nbSearch/nbSearch').INbSearchService),
    );
    local.configureRuntimeModel({ type: 'openai_responses', model: modelName, apiKey: 'fixture-f3', baseUrl });
    cleanups.push(async () => {
      await local.dispose();
      server.closeAllConnections();
      await new Promise<void>((resolve) => { server.close(() => resolve()); });
    });

    const setNativeSlot = async (localPolicy: 'replace' | 'coexist'): Promise<void> => {
      const config = local.get(IConfigService);
      const models = config.get<Record<string, Record<string, unknown>>>(MODELS_SECTION) ?? {};
      await config.replace(MODELS_SECTION, {
        ...models,
        [modelName]: {
          ...models[modelName],
          nativeTools: { openai_responses: [{ type: 'web_search', local_policy: localPolicy }] },
        },
      });
      local.notifyModelConfigChanged();
    };
    await setNativeSlot('coexist');

    const profile = local.get(IAgentProfileService);
    profile.update({
      modelAlias: modelName,
      thinkingLevel: 'off',
      activeToolNames: ['WebSearch', 'FetchURL', 'Bash'],
    });

    const registry = local.get(IAgentToolRegistryService);
    if (registry.resolve('WebSearch') === undefined) {
      registry.register({
        name: 'WebSearch',
        description: 'local WebSearch fixture',
        parameters: { type: 'object', properties: {} },
        foregroundPolicy: 'bounded_io',
        resolveExecution: () => ({ approvalRule: 'WebSearch', execute: async () => ({ output: 'fixture local web result' }) }),
      } as never);
    }
    if (registry.resolve('FetchURL') === undefined) {
      registry.register({
        name: 'FetchURL',
        description: 'local FetchURL fixture',
        parameters: { type: 'object', properties: {} },
        foregroundPolicy: 'bounded_io',
        resolveExecution: () => ({ approvalRule: 'FetchURL', execute: async () => ({ output: 'unused' }) }),
      } as never);
    }
    if (registry.resolve('Bash') === undefined) {
      registry.register({
        name: 'Bash',
        description: 'local Bash fixture',
        parameters: { type: 'object', properties: {} },
        foregroundPolicy: 'bounded_io',
        resolveExecution: () => ({ approvalRule: 'Bash', execute: async () => ({ output: 'unused' }) }),
      } as never);
    }

    local.get(IAgentContextInjectorService);
    local.get(IAgentNbSearchCapabilitiesService);
    local.get(IAgentLoopService);
    await local.get(IEventDispatcher).flush();
    const policy = local.get(IAgentToolPolicyService);
    expect(policy.isToolActive('WebSearch')).toBe(true);

    const webSnapshotTails = (body: Record<string, unknown>): string[] => {
      const marker = 'WebSearch capabilities (replaces any earlier WebSearch capability snapshot):';
      return JSON.stringify(body['input']).split(marker).slice(1).map((part) => part.slice(0, 160));
    };

    const firstTerminal = await (await local.get(IAgentPromptService).enqueue({
      message: { role: 'user', content: [{ type: 'text', text: 'first turn with coexist' }], toolCalls: [] },
    })).completion;
    expect(firstTerminal.state, JSON.stringify(firstTerminal)).toBe('completed');
    expect(bodies).toHaveLength(2);

    const turn1Step1 = bodies[0]!;
    expect(functionToolNamesFromBody(turn1Step1)).toContain('WebSearch');
    expect(functionToolNamesFromBody(turn1Step1)).toContain('Bash');
    expect(toolTypesFromBody(turn1Step1)).toContain('web_search');
    expect(webSnapshotTails(turn1Step1).at(-1)).toContain('NB-DESC-MARKER-WebSearch-ACTIVE');
    expect(policy.isLocalToolSuppressedByNative?.('WebSearch')).toBe(false);

    await setNativeSlot('replace');
    const secondTerminal = await (await local.get(IAgentPromptService).enqueue({
      message: { role: 'user', content: [{ type: 'text', text: 'second turn first packet after switch to replace' }], toolCalls: [] },
    })).completion;
    expect(secondTerminal.state).toBe('completed');
    expect(bodies).toHaveLength(3);

    const replaceFirstBody = bodies[2]!;
    expect(functionToolNamesFromBody(replaceFirstBody)).not.toContain('WebSearch');
    expect(functionToolNamesFromBody(replaceFirstBody)).toContain('Bash');
    expect(toolTypesFromBody(replaceFirstBody)).toContain('web_search');
    const replaceTails = webSnapshotTails(replaceFirstBody);
    expect(replaceTails.length).toBeGreaterThanOrEqual(2);
    expect(replaceTails.at(-1)).toContain('WebSearch is no longer active for this caller');
    expect(replaceTails.at(-1)).not.toContain('NB-DESC-MARKER-WebSearch-ACTIVE');
    const replaceInputItems = replaceFirstBody['input'] as Array<Record<string, unknown>>;
    expect(replaceInputItems.some((item) => item['type'] === 'function_call' && item['call_id'] === 'call_local_ws_1')).toBe(true);
    expect(replaceInputItems.some((item) => item['type'] === 'function_call_output' && item['call_id'] === 'call_local_ws_1' && JSON.stringify(item).includes('fixture local web result'))).toBe(true);
    expect(policy.isLocalToolSuppressedByNative?.('WebSearch')).toBe(true);

    await setNativeSlot('coexist');
    const thirdTerminal = await (await local.get(IAgentPromptService).enqueue({
      message: { role: 'user', content: [{ type: 'text', text: 'third turn first packet after switch back to coexist' }], toolCalls: [] },
    })).completion;
    expect(thirdTerminal.state).toBe('completed');
    expect(bodies).toHaveLength(4);

    const coexistFirstBody = bodies[3]!;
    expect(functionToolNamesFromBody(coexistFirstBody)).toContain('WebSearch');
    expect(toolTypesFromBody(coexistFirstBody)).toContain('web_search');
    const coexistTails = webSnapshotTails(coexistFirstBody);
    expect(coexistTails.length).toBeGreaterThanOrEqual(3);
    expect(coexistTails.at(-1)).toContain('NB-DESC-MARKER-WebSearch-ACTIVE');
    expect(policy.isLocalToolSuppressedByNative?.('WebSearch')).toBe(false);
  });
});

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const BMP_BYTES = Buffer.from(
  'Qk06AAAAAAAAADYAAAAoAAAAAQAAAAEAAAABABgAAAAAAAQAAAATCwAAEwsAAAAAAAAAAAAAAAD/AA==',
  'base64',
);

async function createRealDiskMediaEnv() {
  const homeDir = await mkdtemp(join(tmpdir(), 'kiki-r1-media-home-'));
  const sessionDir = join(homeDir, 'sessions', 's1');
  await mkdir(sessionDir, { recursive: true });
  cleanups.push(async () => { await rm(homeDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); });

  const blobBytes = new Map<string, Uint8Array>();
  const ix = createServices(disposables, {
    strict: true,
    additionalServices: (reg) => {
      reg.defineInstance(ISessionContext, makeSessionContext({
        sessionId: 's1',
        workspaceId: 'w1',
        sessionDir,
        sessionScope: join('sessions', 's1'),
        cwd: '/tmp',
      }));
      reg.defineInstance(IFileSystemStorageService, new FileStorageService(homeDir));
      reg.defineInstance(IBlobStore, {
        _serviceBrand: undefined,
        put: async (_scope, key, data) => { blobBytes.set(key, data); },
        putStream: async () => {},
        get: async (_scope, key) => blobBytes.get(key),
        getStream: async function* (_scope, key) { const data = blobBytes.get(key); if (data !== undefined) yield data; },
        has: async (_scope, key) => blobBytes.has(key),
        delete: async (_scope, key) => { blobBytes.delete(key); },
        list: async () => [],
      });
      reg.define(IAtomicDocumentStore, JsonAtomicDocumentStore);
      reg.define(ISessionMediaStore, SessionMediaStoreService);
    },
  });
  const store = ix.get(ISessionMediaStore);
  const filesStub: IFileService = {
    _serviceBrand: undefined,
    save: async () => { throw new Error('unused'); },
    delete: async () => {},
    get: async () => { throw new Error('not in file service; use session media store'); },
  };
  const blobs = ix.get(IBlobStore);
  const makeResolver = (): AgentMediaResolverService => new AgentMediaResolverService(
    filesStub,
    blobs,
    recordingTelemetry([]),
    new AgentStateService(),
    store,
    { enabled: () => true } as unknown as IFlagService,
  );
  return { store, makeResolver, sessionDir };
}

function makeReplayRequester(imageIn: boolean, convertUnsupported: 'off' | 'png' | 'auto' = 'off', accepted: string[] = ['image/png']): ModelRequester {
  return {
    model: makeModel({
      protocol: 'google-genai',
      providerType: 'google-genai',
      name: 'gemini-r1-media',
      capabilities: makeCapabilities({ image_in: imageIn }),
      imagePolicy: { acceptedTypes: new Set(accepted) as Model['imagePolicy']['acceptedTypes'], convertUnsupported },
    }),
  } as unknown as ModelRequester;
}

describe('F7 AgentMediaResolverService distinguishes lossless transport encoding from content replacement', () => {
  it('keeps native.replay with matching contentDigest and imageUrl.id for lossless disk PNG (including memo hit), then Gemini wire sends bytes+sig without kimi-file URI', async () => {
    const { store, makeResolver } = await createRealDiskMediaEnv();
    const fileId = `f_${randomUUID()}`;
    await store.materialize({
      fileId,
      size: PNG_BYTES.byteLength,
      name: `${fileId}.png`,
      mimeType: 'image/png',
      data: new Uint8Array(PNG_BYTES),
      stream: () => Readable.from([PNG_BYTES]),
    });
    expect(store.pathFor(fileId, '.png')).toBeDefined();

    const server = await startSseServer(() => ({
      events: [{ candidates: [{ content: { role: 'model', parts: [{ text: 'saw image' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2 }, responseId: 'r2' }],
    }));
    const authPrincipal = authPrincipalFingerprint({ apiKey: 'gk-fixture' }, undefined, 'gk-fixture');
    const origin = formatReasoningOrigin(
      { protocol: 'google-genai', providerType: 'google-genai', providerName: 'p-r1-fix', baseUrl: server.baseUrl, name: 'gemini-r1-media' },
      authPrincipal,
    );
    const content: ContentPart[] = [{ type: 'image_url', imageUrl: { url: `kimi-file://${fileId}`, mimeType: 'image/png' } }];
    const mediaFact: NativeFact = {
      id: 'fact-img-1',
      protocol: 'google-genai',
      category: 'media',
      toolName: 'image_generation',
      status: 'completed',
      fileIds: [fileId],
    };
    const buildOriginal = (): Message => ({
      role: 'assistant',
      content: structuredClone(content),
      toolCalls: [],
      native: {
        facts: [mediaFact],
        replay: {
          protocol: 'google-genai',
          origin,
          contentDigest: computeNativeContentDigest({ content, toolCalls: [] }),
          items: [{ inlineData: { mimeType: 'image/png' }, thoughtSignature: 'sig-png-1', kiki_file_id: fileId }],
        },
      },
    });

    const resolver = makeResolver();
    const requester = makeReplayRequester(true);
    const original = buildOriginal();
    const out = await resolver.resolve([original], requester);
    const resolvedMsg = out[0]!;
    expect(resolvedMsg).not.toBe(original);
    const part0 = resolvedMsg.content[0];
    expect(part0?.type).toBe('image_url');
    if (part0?.type !== 'image_url') throw new Error('expected image part');
    expect(part0.imageUrl.url).toBe(`data:image/png;base64,${PNG_BYTES.toString('base64')}`);
    expect(part0.imageUrl.id).toBe(fileId);
    expect(resolvedMsg.native?.replay).toBeDefined();
    expect(resolvedMsg.native?.replay?.origin).toBe(origin);
    expect(resolvedMsg.native?.replay?.contentDigest).toBe(
      computeNativeContentDigest({ content: resolvedMsg.content, toolCalls: resolvedMsg.toolCalls }),
    );
    expect(resolvedMsg.native?.replay?.items).toEqual(original.native!.replay!.items);

    expect(original.content[0]).toEqual({ type: 'image_url', imageUrl: { url: `kimi-file://${fileId}`, mimeType: 'image/png' } });
    expect(original.native?.replay?.contentDigest).toBe(computeNativeContentDigest({ content, toolCalls: [] }));

    const memoMsg = buildOriginal();
    const memoOut = await resolver.resolve([memoMsg], requester);
    const memoPart = memoOut[0]!.content[0];
    expect(memoPart?.type === 'image_url' && memoPart.imageUrl.id).toBe(fileId);
    expect(memoOut[0]!.native?.replay?.contentDigest).toBe(
      computeNativeContentDigest({ content: memoOut[0]!.content, toolCalls: memoOut[0]!.toolCalls }),
    );

    const provider = new GoogleGenAIChatProvider({ model: 'gemini-r1-media', baseUrl: server.baseUrl, apiKey: 'gk-fixture', stream: true });
    await generate(provider, 'sys', [], [resolvedMsg, { role: 'user', content: [{ type: 'text', text: 'again' }], toolCalls: [] }], undefined, {
      nativeReplayOrigin: origin,
      targetSupportsImageInput: true,
      auth: { apiKey: 'gk-fixture' },
    });
    expect(server.requests).toHaveLength(1);
    const rawBody = JSON.stringify(server.requests[0]!.body);
    expect(rawBody).not.toContain(`kimi-file://${fileId}`);
    const bodyContents = server.requests[0]!.body['contents'] as Array<{ role?: string; parts: Array<Record<string, unknown>> }>;
    const modelTurn = bodyContents.find((entry) => entry.role === 'model');
    expect(modelTurn).toBeDefined();
    const inlineParts = modelTurn!.parts.filter((p) => {
      const inline = (p['inlineData'] ?? p['inline_data']) as { data?: string } | undefined;
      return inline?.data === PNG_BYTES.toString('base64');
    });
    expect(inlineParts.length).toBeGreaterThan(0);
    expect(inlineParts[0]!['thoughtSignature']).toBe('sig-png-1');
    expect(modelTurn!.parts.some((p) => p['fileData'] !== undefined || p['file_data'] !== undefined)).toBe(false);
  });

  it('strips native.replay and keeps native.facts when media is transcoded, degraded, or poisoned', async () => {
    const { store, makeResolver } = await createRealDiskMediaEnv();
    const bmpId = `f_${randomUUID()}`;
    await store.materialize({
      fileId: bmpId,
      size: BMP_BYTES.byteLength,
      name: `${bmpId}.bmp`,
      mimeType: 'image/bmp',
      data: new Uint8Array(BMP_BYTES),
      stream: () => Readable.from([BMP_BYTES]),
    });

    const buildFor = (url: string): Message => {
      const content: ContentPart[] = [{ type: 'image_url', imageUrl: { url } }];
      const fact: NativeFact = { id: 'f-code-1', protocol: 'google-genai', category: 'code', toolName: 'codeExecution', status: 'completed' };
      return {
        role: 'assistant',
        content,
        toolCalls: [],
        native: {
          facts: [fact],
          replay: {
            protocol: 'google-genai',
            origin: 'origin-x',
            contentDigest: computeNativeContentDigest({ content, toolCalls: [] }),
            items: [{ text: 'private-replay-item' }],
          },
        },
      };
    };

    const bmpMessage = buildFor(`kimi-file://${bmpId}`);
    const transcoded = await makeResolver().resolve(
      [bmpMessage],
      makeReplayRequester(true, 'png', ['image/png']),
    );
    expect(transcoded[0]!.content[0]?.type).toBe('image_url');
    expect(transcoded[0]!.native?.replay).toBeUndefined();
    expect(transcoded[0]!.native?.facts).toEqual(bmpMessage.native!.facts);
    expect(bmpMessage.native?.replay).toBeDefined();

    const pngId = `f_${randomUUID()}`;
    await store.materialize({
      fileId: pngId,
      size: PNG_BYTES.byteLength,
      name: `${pngId}.png`,
      mimeType: 'image/png',
      data: new Uint8Array(PNG_BYTES),
      stream: () => Readable.from([PNG_BYTES]),
    });
    const degraded = await makeResolver().resolve(
      [buildFor(`kimi-file://${pngId}`)],
      makeReplayRequester(false),
    );
    expect(degraded[0]!.content[0]?.type).toBe('text');
    expect(degraded[0]!.native?.replay).toBeUndefined();
    expect(degraded[0]!.native?.facts).toHaveLength(1);

    const poisonedResolver = makeResolver();
    poisonedResolver.markMediaPoisoned([`kimi-file://${pngId}`]);
    const poisoned = await poisonedResolver.resolve(
      [buildFor(`kimi-file://${pngId}`)],
      makeReplayRequester(true),
    );
    expect(poisoned[0]!.content[0]?.type).toBe('text');
    expect(poisoned[0]!.native?.replay).toBeUndefined();
    expect(poisoned[0]!.native?.facts).toHaveLength(1);
  });
});

describe('R2 F9 hot replay_scope_headers toggle and empty-slot metadata budgets', () => {
  it('hot-switching replay_scope_headers to [] ignores cached scope, emits scope-less origin, and replays next same-origin item', async () => {
    const server = await startSseServer((index) => ({
      events: index === 0
        ? webSearchEvents('ws_private_0', 'first query', 'first answer')
        : index === 1
          ? webSearchEvents('ws_private_1', 'second query', 'second answer')
          : webSearchEvents('ws_private_2', 'third query', 'third answer'),
      headers: (index === 0 ? { 'x-cpr-replay-scope': 'fixture-A' } : index === 1 ? { 'x-cpr-replay-scope': 'fixture-B' } : {}) as Record<string, string>,
    }));
    const model = makeModel({
      baseUrl: server.baseUrl,
      headers: {},
      authProvider: { getAuth: async () => ({ apiKey: 'sk-hot-toggle-fixed' }) },
    });
    const provider = new OpenAIResponsesChatProvider({ model: model.name, baseUrl: server.baseUrl, apiKey: '' });
    const requester = new ModelRequesterImpl(
      model,
      { createChatProvider: () => provider } as unknown as import('#/kosong/protocol/protocol').IProtocolAdapterRegistry,
    );
    const scopes = new Map<string, string>();
    const resolveObserved = vi.fn((origin: string) => scopes.get(origin));
    const writeObserved = vi.fn((origin: string, scope: string) => { scopes.set(origin, scope); });

    const planOn = resolveToolPlan({
      protocol: 'openai_responses',
      modelNativeTools: nativeToolsConfigSchema.parse({ openai_responses: [{ type: 'web_search' }] }),
      localTools: [],
    }).nativePlan!;
    const planOff = resolveToolPlan({
      protocol: 'openai_responses',
      modelNativeTools: nativeToolsConfigSchema.parse({ openai_responses: [{ type: 'web_search' }], replay_scope_headers: [] }),
      localTools: [],
    }).nativePlan!;
    expect(planOn.replayScopeHeaders).toEqual(['x-cpr-replay-scope']);
    expect(planOff.replayScopeHeaders).toEqual([]);

    const runTurn = async (history: readonly Message[], turn: number, nativeTools: typeof planOn) => {
      const events = await collectRequesterEvents(
        requester,
        { systemPrompt: 'sys', tools: [], messages: history },
        {
          attribution: { logicalRequestId: `hot-f9-${turn}`, purpose: 'turn', sessionId: 's-f9-hot', agentId: 'main', waitBudget: { waitedMs: 0 } },
          nativeTools,
          resolveObservedReplayScope: resolveObserved,
          onObservedReplayScopeForOrigin: writeObserved,
        },
      );
      const finish = events.find((event) => event.type === 'finish');
      if (finish?.type !== 'finish') throw new Error('missing finish event');
      return finish;
    };

    const u1: Message = { role: 'user', content: [{ type: 'text', text: 'u1' }], toolCalls: [] };
    const u2: Message = { role: 'user', content: [{ type: 'text', text: 'u2' }], toolCalls: [] };
    const u3: Message = { role: 'user', content: [{ type: 'text', text: 'u3' }], toolCalls: [] };

    const f1 = await runTurn([u1], 1, planOn);
    expect(f1.observedReplayScope).toBe('x-cpr-replay-scope=fixture-A');
    expect(writeObserved).toHaveBeenCalledTimes(1);
    expect(scopes.size).toBe(1);
    const base6 = f1.message.native!.replay!.origin.split('\0scope:')[0]!;
    expect(scopes.get(base6)).toBe('x-cpr-replay-scope=fixture-A');
    expect(f1.message.native!.replay!.origin).toContain('\0scope:');

    const readsBeforeTurn2 = resolveObserved.mock.calls.length;
    const f2 = await runTurn([u1, f1.message, u2], 2, planOff);
    expect(resolveObserved.mock.calls.length).toBe(readsBeforeTurn2);
    expect(JSON.stringify(server.requests[1]!.body['input'])).not.toContain('ws_private_0');
    expect(f2.observedReplayScope).toBeUndefined();
    expect(f2.message.native?.replay).toBeDefined();
    expect(f2.message.native!.replay!.origin).not.toContain('\0scope:');
    expect(f2.message.native!.replay!.origin).toBe(base6);
    expect(f2.message.native!.replay!.items.some((item) => item['id'] === 'ws_private_1')).toBe(true);
    expect(writeObserved).toHaveBeenCalledTimes(1);
    expect(scopes.get(base6)).toBe('x-cpr-replay-scope=fixture-A');

    await runTurn([u1, f1.message, u2, f2.message, u3], 3, planOff);
    const input3 = JSON.stringify(server.requests[2]!.body['input']);
    expect(input3).toContain('ws_private_1');
    expect(input3).not.toContain('ws_private_0');
    expect(resolveObserved.mock.calls.length).toBe(readsBeforeTurn2);
  });

  it('keeps top-level replay_scope_headers [] and summary_limits on empty openai_responses slot over real generate HTTP', async () => {
    const stdoutText = `${'x'.repeat(700)}:UNIQUE_STDOUT_TAIL_77AA`;
    const priorCodeMsg: Message = {
      role: 'assistant',
      content: [{ type: 'text', text: 'prior gemini code run' }],
      toolCalls: [],
      native: {
        facts: [{
          id: 'fact-code-r2-f9',
          protocol: 'google-genai',
          category: 'code',
          toolName: 'codeExecution',
          status: 'completed',
          codeExecution: { language: 'python', code: 'print("x")', stdout: stdoutText, outcome: 'OUTCOME_OK' },
        }],
      },
    };
    const u1: Message = { role: 'user', content: [{ type: 'text', text: 'run code' }], toolCalls: [] };
    const u2: Message = { role: 'user', content: [{ type: 'text', text: 'summarize previous output' }], toolCalls: [] };

    const server = await startSseServer(() => ({
      events: [responseCompletedEvent('ok budget')],
      headers: { 'x-cpr-replay-scope': 'route-budget-header' },
    }));
    const provider = new OpenAIResponsesChatProvider({ model: 'gpt-budget-f9', baseUrl: server.baseUrl, apiKey: 'sk-budget' });

    const runGenerate = async (config: NativeToolsConfig) => {
      const before = server.requests.length;
      const plan = resolveToolPlan({ protocol: 'openai_responses', modelNativeTools: config, localTools: [] });
      const result = await generate(provider, 'sys', [], [u1, priorCodeMsg, u2], undefined, {
        nativeTools: plan.nativePlan,
        auth: { apiKey: 'sk-budget' },
      });
      expect(server.requests).toHaveLength(before + 1);
      return { plan, result, body: server.requests[before]!.body };
    };

    const emptyWithBudget = await runGenerate(nativeToolsConfigSchema.parse({
      openai_responses: [],
      replay_scope_headers: [],
      summary_limits: { max_stdout_chars: 0 },
      max_pause_turns: 0,
    }));
    expect(emptyWithBudget.plan.nativePlan).toBeDefined();
    expect(emptyWithBudget.plan.nativePlan?.descriptors).toEqual([]);
    expect(emptyWithBudget.plan.nativePlan?.replayScopeHeaders).toEqual([]);
    expect(emptyWithBudget.plan.nativePlan?.summaryLimits).toEqual({ max_stdout_chars: 0 });
    expect(emptyWithBudget.plan.nativePlan?.maxPauseTurns).toBe(0);
    expect(emptyWithBudget.body['tools'] ?? []).toEqual([]);
    const inputEmpty = JSON.stringify(emptyWithBudget.body['input']);
    expect(inputEmpty).toContain('UNIQUE_STDOUT_TAIL_77AA');
    expect(inputEmpty).toContain(stdoutText);
    expect(emptyWithBudget.result.observedReplayScope).toBeUndefined();

    const toolWithBudget = await runGenerate(nativeToolsConfigSchema.parse({
      openai_responses: [{ type: 'web_search' }],
      replay_scope_headers: [],
      summary_limits: { max_stdout_chars: 0 },
    }));
    expect(toolTypesFromBody(toolWithBudget.body)).toEqual(['web_search']);
    expect(JSON.stringify(toolWithBudget.body['input'])).toContain('UNIQUE_STDOUT_TAIL_77AA');
    expect(toolWithBudget.result.observedReplayScope).toBeUndefined();

    const emptyDefaultStdout = await runGenerate(nativeToolsConfigSchema.parse({
      openai_responses: [],
      replay_scope_headers: [],
    }));
    expect(emptyDefaultStdout.plan.nativePlan?.descriptors).toEqual([]);
    const inputClipped = JSON.stringify(emptyDefaultStdout.body['input']);
    expect(inputClipped).toContain('x'.repeat(600));
    expect(inputClipped).not.toContain('UNIQUE_STDOUT_TAIL_77AA');
    expect(emptyDefaultStdout.result.observedReplayScope).toBeUndefined();

    const emptyDefaultScope = await runGenerate(nativeToolsConfigSchema.parse({
      openai_responses: [],
      summary_limits: { max_stdout_chars: 0 },
    }));
    expect(emptyDefaultScope.plan.nativePlan?.descriptors).toEqual([]);
    expect(JSON.stringify(emptyDefaultScope.body['input'])).toContain('UNIQUE_STDOUT_TAIL_77AA');
    expect(emptyDefaultScope.result.observedReplayScope).toBe('x-cpr-replay-scope=route-budget-header');
  });
});

describe('F11 turn cache envelope fingerprints replay items and final ToolPlan', () => {
  it('changes fingerprint and verifyEnvelopePrefix only when native.replay.items[0].thoughtSignature changes, with deterministic key order', () => {
    const replayItem = { thought: true, text: 't', thoughtSignature: 'sig-alpha', extra: { b: 2, a: 1 } };
    const content: ContentPart[] = [{ type: 'text', text: 'body text' }];
    const makeMsg = (item: Record<string, unknown>): Message => ({
      role: 'assistant',
      content,
      toolCalls: [],
      native: {
        facts: [],
        replay: {
          protocol: 'google-genai',
          origin: 'origin-g',
          contentDigest: 'digest-fixed',
          items: [item],
        },
      },
    });
    const base = makeMsg(replayItem);
    const mutated = makeMsg({ ...replayItem, thoughtSignature: 'sig-beta' });
    const reordered = makeMsg({ extra: { a: 1, b: 2 }, thoughtSignature: 'sig-alpha', text: 't', thought: true });

    expect(fingerprintCanonicalMessage(mutated)).not.toBe(fingerprintCanonicalMessage(base));
    expect(fingerprintCanonicalMessage(reordered)).toBe(fingerprintCanonicalMessage(base));
    expect(mutated.native?.replay?.contentDigest).toBe(base.native?.replay?.contentDigest);
    expect(mutated.native?.replay?.origin).toBe(base.native?.replay?.origin);

    const scope = {
      sessionId: 's', agentId: 'a', windowEpoch: 0, modelAlias: 'm', modelId: 'm', modelName: 'm',
      protocol: 'google-genai' as const, providerName: 'p', endpointPresent: false, endpointKey: 'e',
      toolOverrideKey: 't', activeToolPolicyKey: 'k', principalKey: 'p',
    };
    const envelope: TurnCacheEnvelope = {
      id: 'env-1',
      scope,
      turnId: 1,
      step: 1,
      turnKey: 'turn-1',
      systemPrompt: 's',
      anchorApplied: false,
      tools: [],
      thinkingEffort: 'off',
      maxContextTokens: 1000,
      pluginProjectionStrategy: 'passthrough',
      unmarkedOpaquePolicy: 'retain',
      requestIdentityPolicy: { preset: 'none' } as TurnCacheEnvelope['requestIdentityPolicy'],
      prefixMessageCount: 1,
      prefixFingerprints: [fingerprintCanonicalMessage(base)],
      responseFingerprint: 'unused',
      transportGeneration: 0,
      settledAt: 0,
    };
    expect(verifyEnvelopePrefix(envelope, [base]).inputPrefixMatched).toBe(true);
    expect(verifyEnvelopePrefix(envelope, [mutated]).inputPrefixMatched).toBe(false);
    expect(matchesTurnCacheEnvelopeScope(envelope, scope)).toEqual({ ok: true });
    expect(matchesTurnCacheEnvelopeScope(envelope, { ...scope, activeToolPolicyKey: 'other-plan-key' })).toEqual({ ok: false, reason: 'tool_policy_changed' });
  });

  it('makes AgentLLMRequesterService return envelope_prefix_mismatch when only thoughtSignature changes in prefix replay items', async () => {
    const geminiSse = (text: string, sig: string): unknown[] => [
      {
        candidates: [{
          content: {
            role: 'model',
            parts: [
              { thought: true, text: `thought-${sig}`, thoughtSignature: sig },
              { executableCode: { language: 'python', code: 'print(1)' } },
              { codeExecutionResult: { outcome: 'OUTCOME_OK', output: '1' } },
              { text },
            ],
          },
          finishReason: 'STOP',
        }],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 4 },
        responseId: `r-${sig}`,
      },
    ];
    const server = await startSseServer((index) => ({
      events: geminiSse(`answer ${index}`, `sig-turn-${index + 1}`),
    }));
    const model = makeModel({
      protocol: 'google-genai',
      name: 'gemini-f11-cache',
      baseUrl: server.baseUrl,
      maxOutputSize: 8192,
      authProvider: { getAuth: async () => ({ apiKey: 'gk-f11' }) },
    });
    const provider = new GoogleGenAIChatProvider({ model: model.name, baseUrl: server.baseUrl, apiKey: 'gk-f11', stream: true });
    const baseRequester = new ModelRequesterImpl(model, { createChatProvider: () => provider } as unknown as import('#/kosong/protocol/protocol').IProtocolAdapterRegistry);

    const { service, ix } = createEnvelopeServiceHarness(model, baseRequester);

    const u1: Message = { role: 'user', content: [{ type: 'text', text: 'u1' }], toolCalls: [] };
    const u2: Message = { role: 'user', content: [{ type: 'text', text: 'u2' }], toolCalls: [] };
    const u3: Message = { role: 'user', content: [{ type: 'text', text: 'u3' }], toolCalls: [] };

    const t1 = await service.request({ source: { type: 'turn', turnId: 1, step: 1 }, messages: [u1] }, undefined, AbortSignal.timeout(10_000));
    expect(t1.message.native?.replay?.items.length ?? 0).toBeGreaterThan(0);
    expect(typeof t1.message.native!.replay!.items[0]!['thoughtSignature']).toBe('string');

    await service.request({ source: { type: 'turn', turnId: 2, step: 1 }, messages: [u1, t1.message, u2] }, undefined, AbortSignal.timeout(10_000));

    const control = await service.request(
      {
        source: { type: 'turn', turnId: 3, step: 1 },
        messages: [u1, t1.message, u2, u3],
        cacheInheritance: { mode: 'last_turn_envelope_exclusive' },
      },
      undefined,
      AbortSignal.timeout(10_000),
    );
    expect(control.cacheInheritanceStatus).toBe('warm_envelope');

    const origReplay = t1.message.native!.replay!;
    const mutatedMsg: Message = {
      ...t1.message,
      native: {
        facts: t1.message.native!.facts,
        replay: {
          ...origReplay,
          items: [{ ...origReplay.items[0]!, thoughtSignature: 'sig-tampered-only' }, ...origReplay.items.slice(1)],
        },
      },
    };
    expect(mutatedMsg.native!.replay!.origin).toBe(origReplay.origin);
    expect(mutatedMsg.native!.replay!.contentDigest).toBe(origReplay.contentDigest);
    expect(mutatedMsg.content).toBe(t1.message.content);

    const tampered = await service.request(
      {
        source: { type: 'turn', turnId: 4, step: 1 },
        messages: [u1, mutatedMsg, u2, u3],
        cacheInheritance: { mode: 'last_turn_envelope_exclusive' },
      },
      undefined,
      AbortSignal.timeout(10_000),
    );
    expect(tampered.cacheInheritanceStatus).toBe('envelope_prefix_mismatch');
    expect(ix).toBeDefined();
  });

  it('makes AgentLLMRequesterService invalidate envelope scope (envelope_scope_mismatch) when effective ToolPlan changes', async () => {
    const server = await startSseServer(() => ({ events: [responseCompletedEvent('plan ok')] }));
    const model = makeModel({
      baseUrl: server.baseUrl,
      nativeTools: { openai_responses: [{ type: 'web_search', local_policy: 'coexist' }] },
      effectiveNativeTools: { openai_responses: [{ type: 'web_search', local_policy: 'coexist' }] },
      authProvider: { getAuth: async () => ({ apiKey: 'sk-plan' }) },
    });
    const provider = new OpenAIResponsesChatProvider({ model: model.name, baseUrl: server.baseUrl, apiKey: '' });
    const baseRequester = new ModelRequesterImpl(model, { createChatProvider: () => provider } as unknown as import('#/kosong/protocol/protocol').IProtocolAdapterRegistry);
    const { service, setModel } = createEnvelopeServiceHarness(model, baseRequester);

    const cacheInheritance = { mode: 'last_turn_envelope_exclusive' as const };
    await service.request({ source: { type: 'turn', turnId: 1, step: 1 }, cacheInheritance }, undefined, AbortSignal.timeout(10_000));
    const warm = await service.request({ source: { type: 'turn', turnId: 2, step: 1 }, cacheInheritance }, undefined, AbortSignal.timeout(10_000));
    expect(warm.cacheInheritanceStatus).toBe('warm_envelope');

    setModel({
      ...model,
      nativeTools: { openai_responses: [{ type: 'web_search', local_policy: 'replace' }] },
      effectiveNativeTools: { openai_responses: [{ type: 'web_search', local_policy: 'replace' }] },
    });
    const changedPlan = await service.request({ source: { type: 'turn', turnId: 3, step: 1 }, cacheInheritance }, undefined, AbortSignal.timeout(10_000));
    expect(changedPlan.cacheInheritanceStatus).toBe('envelope_scope_mismatch');
  });

  it('matches read/write activeToolPolicyKey under constant non-empty tool.read.guidance and invalidates on guidance change', async () => {
    const server = await startSseServer(() => ({ events: [responseCompletedEvent('guidance ok')] }));
    const nativeSlot: NativeToolsConfig = { openai_responses: [{ type: 'web_search', local_policy: 'coexist' }] };
    const model = makeModel({
      baseUrl: server.baseUrl,
      nativeTools: nativeSlot,
      effectiveNativeTools: nativeSlot,
      authProvider: { getAuth: async () => ({ apiKey: 'sk-f11-guide' }) },
    });
    const provider = new OpenAIResponsesChatProvider({ model: model.name, baseUrl: server.baseUrl, apiKey: '' });
    const baseRequester = new ModelRequesterImpl(
      model,
      { createChatProvider: () => provider } as unknown as import('#/kosong/protocol/protocol').IProtocolAdapterRegistry,
    );
    const originalGuidance = 'Always cite exact file path and line numbers when reading.';
    let guidance = originalGuidance;
    const { ix, service } = createEnvelopeServiceHarness(model, baseRequester, {
      localToolNames: ['Read', 'WebSearch'],
      promptFieldValues: (): Record<string, string> => (guidance.length > 0 ? { 'tool.read.guidance': guidance } : {}),
    });
    const profileService = ix.get(IAgentProfileService);
    const rawLocalTools = [textTool('Read'), textTool('WebSearch')];

    const internals = service as unknown as {
      buildEnvelopeScope: (
        resolved: ReturnType<IAgentProfileService['resolveModelContext']>,
        targetModel: Model,
        bindingRevision: string | undefined,
        providerConfig: undefined,
        scopeLocalTools: readonly Tool[],
        scopeParams: { readonly toolChoice?: ModelRequestParams['toolChoice']; readonly requestParams?: Readonly<Record<string, unknown>> },
        promptFields?: ResolvedPromptFieldOverrides,
      ) => TurnCacheEnvelopeScope;
      toolsForRequest: (
        overrides: { source: { type: 'turn'; turnId: number; step: number } },
        promptFields: ResolvedPromptFieldOverrides,
        promptVariables: ReturnType<typeof customPromptVariables>,
        window: PromptCacheWindow,
      ) => readonly Tool[];
      resolveTurnToolPlan: (
        targetModel: Model,
        localTools: readonly Tool[],
        params: { readonly toolChoice?: ModelRequestParams['toolChoice']; readonly requestParams?: Readonly<Record<string, unknown>> },
        requireTextOnly: boolean,
      ) => ToolPlan;
      computeActiveToolPolicyKey: (profileData: ProfileData, localTools: readonly Tool[], planDigest: string) => string;
    };

    const computeReadScope = (): TurnCacheEnvelopeScope => internals.buildEnvelopeScope(
      profileService.resolveModelContext(),
      model,
      'bind-rev-f11',
      undefined,
      rawLocalTools,
      { requestParams: {} },
    );

    const promptFields = profileService.getPromptFieldSnapshot();
    const requestTools = internals.toolsForRequest(
      { source: { type: 'turn', turnId: 1, step: 1 } },
      promptFields,
      customPromptVariables(undefined),
      new PromptCacheWindow('f11-window'),
    );
    const requestToolPlan = internals.resolveTurnToolPlan(model, requestTools, { requestParams: {} }, false);
    const savedActiveToolPolicyKey = internals.computeActiveToolPolicyKey(
      profileService.data(),
      requestToolPlan.localTools,
      requestToolPlan.digest,
    );

    expect(requestTools.find((tool) => tool.name === 'Read')?.description).toContain(originalGuidance);
    expect(requestToolPlan.nativePlan?.descriptors.map((d) => d.rawType)).toContain('web_search');

    const readScope = computeReadScope();
    expect(readScope.activeToolPolicyKey).toBe(savedActiveToolPolicyKey);

    const savedEnvelope: TurnCacheEnvelope = {
      id: 'env-f11-guidance',
      scope: { ...readScope, activeToolPolicyKey: savedActiveToolPolicyKey },
      turnId: 1,
      step: 1,
      turnKey: 'turn-1',
      systemPrompt: 'envelope system prompt',
      anchorApplied: false,
      tools: requestTools,
      thinkingEffort: 'off',
      maxContextTokens: 200_000,
      pluginProjectionStrategy: 'passthrough',
      unmarkedOpaquePolicy: 'retain',
      requestIdentityPolicy: { preset: 'none' } as TurnCacheEnvelope['requestIdentityPolicy'],
      prefixMessageCount: 0,
      prefixFingerprints: [],
      responseFingerprint: 'fp',
      transportGeneration: 0,
      settledAt: Date.now(),
    };
    expect(matchesTurnCacheEnvelopeScope(savedEnvelope, computeReadScope())).toEqual({ ok: true });

    const cacheInheritance = { mode: 'last_turn_envelope_exclusive' as const };
    await service.request({ source: { type: 'turn', turnId: 1, step: 1 }, cacheInheritance }, undefined, AbortSignal.timeout(10_000));
    const warm = await service.request({ source: { type: 'turn', turnId: 2, step: 1 }, cacheInheritance }, undefined, AbortSignal.timeout(10_000));
    expect(warm.cacheInheritanceStatus).toBe('warm_envelope');

    guidance = 'Different guidance: summarize files instead of citing lines.';
    expect(matchesTurnCacheEnvelopeScope(savedEnvelope, computeReadScope())).toEqual({
      ok: false,
      reason: 'tool_policy_changed',
    });

    guidance = originalGuidance;
    expect(matchesTurnCacheEnvelopeScope(savedEnvelope, computeReadScope())).toEqual({ ok: true });
  });
});

function createEnvelopeServiceHarness(
  initialModel: Model,
  baseRequester: ModelRequester,
  options?: {
    readonly localToolNames?: readonly string[];
    readonly promptFieldValues?: () => Record<string, string>;
  },
) {
  const ix = disposables.add(new TestInstantiationService());
  let currentModel = initialModel;
  const setModel = (next: Model): void => { currentModel = next; };
  const localToolInfos = (options?.localToolNames ?? ['WebSearch', 'Bash']).map((name) => ({ ...textTool(name), source: 'builtin' as const }));
  const sessionId = 's-env';
  const agentId = 'main';
  const profileData: ProfileData = {
    modelCapabilities: initialModel.capabilities,
    thinkingLevel: 'off',
    systemPrompt: 'envelope system prompt',
    activeToolNames: undefined,
  };
  const requester: ModelRequester = {
    get model() { return currentModel; },
    request: (input, signal, params) => baseRequester.request(input, signal, params),
  };
  const identitySnapshot = {
    displayName: undefined,
    slug: undefined,
    outboundUserAgent: 'env-test-agent',
    thirdPartyUserAgent: undefined,
    requestHeaders: {},
    upstreamRequestHeaders: {},
  };

  ix.set(IEventBus, new SyncDescriptor(EventBusService));
  const resolvedEventBus = ix.get(IEventBus);
  ix.stub(IBootstrapService, {
    ...stubBootstrap('/tmp/kiki-native-envelope-test', {}),
    clientIdentity: { productName: 'test', version: '1.0.0', platform: 'test' },
    platform: 'linux',
    arch: 'x64',
    getEnv: () => undefined,
    args: { requestHeaders: identitySnapshot.requestHeaders },
    scope: () => 'store',
  } as never);
  ix.stub(IAgentContextMemoryService, { get: () => [] });
  ix.set(IAdhocEndpointVault, new SyncDescriptor(AdhocEndpointVault));
  ix.stub(ISessionContext, { sessionId, workspaceId: 'w-env' });
  ix.stub(ISessionMetadata, {
    read: async () => ({ id: sessionId, createdAt: 0, updatedAt: 0, archived: false, agents: { [agentId]: { type: 'main' } } }),
    getAgentExecutor: async () => undefined,
  });
  ix.stub(IAgentToolSelectService, {
    enabled: () => false,
    shapeTools: (entries: readonly ToolInfo[]) => entries,
    shapeHistory: (messages: readonly ContextMessage[]) => ({ messages }),
    resolveBridgeCall: (call: never) => call,
  });
  ix.stub(IAgentMediaResolverService, { resolve: async (messages: readonly Message[]) => messages });
  ix.set(IAgentContextProjectorService, new SyncDescriptor(AgentContextProjectorService));
  ix.stub(IAgentTokenCountingService, {
    get: () => ({ size: 0, measured: 0, estimated: 0 }),
    isCurrentContextMeasured: () => false,
    measured: () => undefined,
    requestSize: () => 100,
  });
  ix.stub(IAgentToolRegistryService, { list: () => localToolInfos, resolve: () => undefined });
  ix.stub(IAgentProfileService, {
    getRecipeModelSettings: () => undefined,
    getModelCapabilities: () => currentModel.capabilities,
    getRuntimeModel: () => currentModel,
    getRuntimeRequester: () => requester,
    resolveModelContext: () => ({
      modelAlias: currentModel.name,
      modelCapabilities: currentModel.capabilities,
      maxOutputSize: undefined,
      alwaysThinking: false,
      thinkingLevel: 'off',
      reservedContextSize: undefined,
      compactionTriggerRatio: undefined,
      compactionMaxAttempts: undefined,
      compactionSoftContextSize: undefined,
    }),
    resolveRequestParams: () => ({ cacheKey: sessionId }),
    getSystemPrompt: () => 'envelope system prompt',
    getPromptFieldSnapshot: () => ({ values: options?.promptFieldValues?.() ?? {}, fields: [] }),
    getCognitionSnapshot: () => ({ position: 'main', modelAlias: currentModel.name, revision: 0, contentRevision: 'fixture', bindingRevision: undefined }),
    getCognitionBinding: async () => ({ position: 'main', modelAlias: currentModel.name, revision: 0, contentRevision: 'fixture', bindingRevision: undefined }),
    refreshSystemPrompt: async () => undefined,
    preparePromptConfiguration: async () => false,
    hasProvider: () => true,
    data: () => profileData,
  });
  ix.stub(IAgentCognitionAnchorService, { project: async () => undefined });
  ix.stub(IAgentUsageService, { record: () => undefined, status: () => ({}) });
  ix.stub(IConfigService, {
    ready: Promise.resolve(),
    onDidSectionChange: (() => toDisposable(() => {})) as IConfigService['onDidSectionChange'],
    get: ((section: string) => {
      if (section === OPTIONAL_CAPABILITIES_SECTION) {
        return {
          defaults: { browser: false, computer: false, memory: true, thread: true, branch: true, web: true, send_message: false },
          web: { allowed: true },
        };
      }
      if (section === MEMORY_SECTION) return { enabled: true, approval: 'auto' };
      return undefined;
    }) as IConfigService['get'],
    origins: (() => ({})) as IConfigService['origins'],
  });
  ix.stub(IProviderService, {
    onDidChangeProviders: () => toDisposable(() => {}),
    onDidChangeDefaultProvider: () => toDisposable(() => {}),
  });
  ix.stub(IAgentIdentity, { resolved: async () => identitySnapshot, current: () => identitySnapshot });
  ix.stub(INbSearchService, {
    prepareToolDescriptions: async () => {},
    toolDescription: (name: string) => `dynamic-description-for-${name}`,
  });
  ix.stub(IOptionalCapabilityPolicy, {
    admit: (id) => admitOptionalCapability(id, {
      allowed: true,
      hostLocked: false,
      defaultOn: true,
      sessionChoice: 'inherit',
      workspaceHardOff: false,
      agentKind: 'main',
      toolsSource: undefined,
      declaredTools: undefined,
      taskTools: undefined,
      unresolved: false,
    }),
    choice: () => 'inherit',
    globalState: () => ({ allowed: true, hostLocked: false, defaultOn: true, origin: 'default', unresolved: false }),
    retain: () => {},
    release: () => {},
    load: async () => {},
  });
  ix.stub(ISessionToolPolicy, { disabledTools: () => [] });
  ix.stub(ISessionToolPolicyGate, { disabledTools: [] });
  ix.stub(ISessionDeliveryService, { effectiveMode: () => 'reply' });
  ix.stub(IAgentToolExecutorService, { registerToolCallGuard: () => ({ dispose() {} }) });
  ix.stub(IAgentScopeContext, { agentId, scope: () => `agents/${agentId}` });
  ix.stub(IRequestIdentityRegistry, {
    snapshot: async () => ({
      installationId: '00000000-0000-4000-8000-000000000001',
      sharedSessionId: '00000000-0000-4000-8000-000000000002',
      threadId: '00000000-0000-4000-8000-000000000002',
      agentSessionId: '00000000-0000-4000-8000-000000000003',
      logicalId: '00000000-0000-7000-8000-000000000004',
      turnIndex: 1,
      windowId: '00000000-0000-4000-8000-000000000002:0',
      setTurnState: () => undefined,
    }),
  } as never);
  ix.stub(ILogService, { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined });
  ix.stub(ITelemetryService, recordingTelemetry([]));
  const identityDocs = new Map<string, unknown>();
  ix.stub(IAtomicDocumentStore, {
    get: async <T>(_scope: string, key: string) => structuredClone(identityDocs.get(key)) as T | undefined,
    set: async (_scope: string, key: string, value: unknown) => {
      identityDocs.set(key, structuredClone(value));
    },
  });
  ix.set(IRequestIdentityCatalog, new SyncDescriptor(RequestIdentityCatalog));
  ix.stub(IModelCatalog, {
    _serviceBrand: undefined,
    get: () => currentModel,
    getRequester: () => requester,
    findByName: () => [],
  } as never);
  ix.stub(IModelService, { resolveId: () => undefined, get: () => undefined });
  ix.set(IAgentToolPolicyService, new SyncDescriptor(AgentToolPolicyService));
  ix.stub(ISessionMediaStore, {
    pathFor: () => undefined,
    resolveDisplayPath: async () => undefined,
    read: async () => undefined,
    open: async () => undefined,
    materialize: async () => undefined,
  } as never);
  ix.stub(IAppendLogStore, { append: () => {}, flush: async () => {} } as never);

  registerTestAgentWire(ix, 'wire/native-envelope-test', {
    log: recordingWireLog([]),
    eventBus: resolvedEventBus,
  });
  registerTestEventDispatcher(ix);
  ix.get(IAgentStateService).contributeState(contextWindowEpochKey);
  void ix.get(IEventDispatcher);

  ix.set(IAgentLLMRequesterService, new SyncDescriptor(AgentLLMRequesterService));
  return { ix, service: ix.get(IAgentLLMRequesterService), setModel };
}
