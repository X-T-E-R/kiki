import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SyncDescriptor } from '#/_base/di/descriptors';
import { DisposableStore, toDisposable } from '#/_base/di/lifecycle';
import { TestInstantiationService } from '#/_base/di/test';
import { IConfigService, type ConfigOrigin } from '#/app/config/config';
import { parseAgentFileText } from '@kiki/agent-profiles/agentFile';
import { SHIPPED_AGENT_PROFILE_TEMPLATES } from '#/app/shippedAgentProfiles/shippedAgentProfiles';
import { GENERIC_SUBAGENT_PROFILE } from '#/session/subagent/genericProfile';
import { findInactiveToolPatterns } from '#/agent/toolPolicy/evaluate';
import { AgentToolPolicyService } from '#/agent/toolPolicy/toolPolicyService';
import { IAgentToolPolicyService } from '#/agent/toolPolicy/toolPolicy';
import { AgentNbSearchCapabilitiesService, IAgentNbSearchCapabilitiesService, NB_SEARCH_CAPABILITIES_VARIANT, type NbSearchCapabilitiesDisclosure } from '#/agent/tools/web-search/nbSearchCapabilitiesService';
import { IAgentContextInjectorService, type ContextInjectionProvider } from '#/agent/contextInjector/contextInjector';
import { IAgentProfileService, type ProfileData } from '#/agent/profile/profile';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IAgentToolExecutorService } from '#/agent/toolExecutor/toolExecutor';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { buildDaemonFileUrl, parseDaemonFileUrl } from '#/agent/media/mediaRef';
import { ISessionToolPolicy } from '#/session/sessionToolPolicy/sessionToolPolicy';
import { ISessionToolPolicyGate } from '#/session/sessionToolPolicyGate/sessionToolPolicyGate';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionDeliveryService } from '#/session/delivery/delivery';
import { ICapabilitySnapshotService } from '#/app/capabilitySnapshot/capabilitySnapshot';
import { CapabilitySnapshotService } from '#/app/capabilitySnapshot/capabilitySnapshotService';
import { IOptionalCapabilityPolicy } from '#/app/optionalCapability/policy';
import { admitOptionalCapability, type CapabilityChoice, type OptionalCapabilityId } from '#/app/optionalCapability/admit';
import { OPTIONAL_CAPABILITIES_SECTION } from '#/app/optionalCapability/configSection';
import { TOOLS_SECTION } from '#/agent/toolPolicy/configSection';
import { MEMORY_SECTION } from '#/app/memory/configSection';
import { SUBAGENT_SECTION } from '#/session/subagent/configSection';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IModelService } from '#/kosong/model/model';
import { IProviderService } from '#/kosong/provider/provider';
import { IAgentIdentity } from '#/app/agentIdentity/agentIdentity';
import { IAgentMediaResolverService } from '#/agent/media/mediaResolver';
import { AgentMediaResolverService } from '#/agent/media/mediaResolverService';
import { ISessionMediaStore } from '#/agent/media/sessionMediaStore';
import { IAgentCognitionAnchorService } from '#/agent/cognition/cognitionAnchor';
import { IAgentUsageService } from '#/agent/usage/usage';
import { IAgentTokenCountingService } from '#/agent/tokenCounting/tokenCounting';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import { IAgentContextProjectorService } from '#/agent/contextProjector/contextProjector';
import { IAgentToolSelectService } from '#/agent/toolSelect/toolSelect';
import { ILogService } from '#/_base/log/log';
import { ITelemetryService } from '#/app/telemetry/telemetry';
import { IEventBus } from '#/app/event/eventBus';
import { EventBusService } from '#/app/event/eventBusService';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { IAppendLogStore } from '#/persistence/interface/appendLogStore';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { IBlobStore } from '#/persistence/interface/blobStore';
import { IFileService } from '#/app/file/fileService';
import { isFileId } from '#/app/file/fileService';
import { IFlagService } from '#/app/flag/flag';
import { IAgentStateService } from '#/agent/state/agentState';
import { IRequestIdentityRegistry } from '#/session/requestIdentity/requestIdentityRegistry';
import { IRequestIdentityCatalog, RequestIdentityCatalog } from '#/app/requestIdentity/requestIdentityCatalog';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { IAdhocEndpointVault, AdhocEndpointVault } from '#/session/adhocEndpoint/adhocEndpointVault';
import { contextWindowEpochKey } from '#/agent/fullCompaction/windowEpoch';
import { IAgentLLMRequesterService, type AgentLLMRequestFinish } from '#/agent/llmRequester/llmRequester';
import { AgentLLMRequesterService } from '#/agent/llmRequester/llmRequesterService';
import { resolveToolPlan, type ToolPlan } from '#/agent/llmRequester/toolPlan';
import {
  applyMediaReplacements,
  fingerprintCanonicalMessage,
  matchesTurnCacheEnvelopeScope,
  verifyEnvelopePrefix,
  type TurnCacheEnvelope,
} from '#/agent/llmRequester/turnCacheEnvelope';
import {
  project,
  projectStrict,
} from '#/agent/contextProjector/projection';
import {
  captureMediaStripSnapshot,
  degradeOlderAudioVideoParts,
  degradeOlderMediaParts,
  omitUnsupportedAudio,
  stripMediaPartsBySnapshot,
} from '#/agent/contextProjector/mediaProjection';
import { projectCurrentMemory, memoryHandoffMessages, type MemoryProjectionView } from '#/app/memory/memoryProjection';
import {
  formatReasoningOrigin,
  projectMessagesForModelTarget,
} from '#/kosong/model/reasoningOrigin';
import { ModelRequesterImpl } from '#/kosong/model/modelRequesterImpl';
import { ProtocolAdapterRegistry } from '#/kosong/provider/protocolAdapterRegistry';
import type { IProtocolAdapterRegistry } from '#/kosong/protocol/protocol';
import type { Model } from '#/kosong/model/catalog';
import type { ModelRequestInput, ModelRequestParams, ModelRequester } from '#/kosong/model/modelRequester';
import { computeNativeContentDigest, formatNativeReplayOrigin, type NativeFact, type NativeToolDescriptor } from '#/kosong/protocol/nativeTools';
import { emptyUsage } from '#/kosong/contract/usage';
import type { ChatProvider, GenerateOptions, StreamedMessage } from '#/kosong/contract/provider';
import type { ContentPart, Message } from '#/kosong/contract/message';
import type { Tool } from '#/kosong/contract/tool';
import type { ModelCapability } from '#/kosong/contract/capability';
import type { ContextMessage } from '#/agent/contextMemory/types';
import { INbSearchService } from '#/app/nbSearch/nbSearch';
import { recordingTelemetry } from '../../app/telemetry/stubs';
import { stubBootstrap } from '../../app/bootstrap/stubs';
import { recordingWireLog, registerTestAgentWire, registerTestEventDispatcher } from '../../wire/stubs';

import { IModelCatalog } from '#/kosong/model/catalog';
import { OpenAIResponsesChatProvider } from '#/kosong/provider/bases/openai/openai-responses';
import { AgentContextProjectorService } from '#/agent/contextProjector/contextProjectorService';
import type { ToolInfo } from '#/tool/toolContract';
import type { ContextInjectionContext } from '#/agent/contextInjector/contextInjector';

const disposables = new DisposableStore();
const servers: Array<() => Promise<void>> = [];
const tempDirs: string[] = [];

afterEach(async () => {
  await disposables.clear();
  for (const close of servers.splice(0)) await close();
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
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
    id: 'm-native-test',
    name: 'wire-model-native-test',
    aliases: [],
    protocol: 'openai_responses',
    baseUrl: 'https://example.test/v1',
    headers: {},
    capabilities: makeCapabilities(),
    maxContextSize: 200_000,
    alwaysThinking: false,
    providerName: 'p-native-test',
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

function toolInfo(name: string): ToolInfo {
  return { name, description: `${name} local tool`, parameters: { type: 'object', properties: {} }, source: 'builtin' } as unknown as ToolInfo;
}

const nativeSearchFact: NativeFact = {
  id: 'ws_fact_1',
  protocol: 'openai_responses',
  category: 'web',
  toolName: 'web_search',
  status: 'completed',
  query: 'native tools test',
};

function makeAssistantWithNative(text: string, origin: string, scope?: string, id = 'ws_item_1'): Message {
  const base: Message = {
    role: 'assistant',
    content: text.length > 0 ? [{ type: 'text', text }] : [],
    toolCalls: [],
    native: { facts: [nativeSearchFact] },
  };
  return {
    ...base,
    native: {
      facts: [nativeSearchFact],
      replay: {
        protocol: 'openai_responses',
        origin: scope !== undefined ? formatNativeReplayOrigin(origin, scope) : origin,
        contentDigest: computeNativeContentDigest(base),
        items: [{ type: 'web_search_call', id, status: 'completed', action: { type: 'search', query: 'native tools test' } }],
      },
    },
  };
}

interface RecordedRequest {
  readonly body: Record<string, unknown>;
  readonly headers: Record<string, string | string[] | undefined>;
}

interface SseReply {
  readonly events?: readonly unknown[];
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
  responder: (index: number, body: Record<string, unknown>) => SseReply,
): Promise<{ baseUrl: string; requests: RecordedRequest[]; close: () => Promise<void> }> {
  const requests: RecordedRequest[] = [];
  const server = createServer((request: IncomingMessage, response) => {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => { raw += chunk; });
    request.on('end', () => {
      const body = raw.length > 0 ? JSON.parse(raw) as Record<string, unknown> : {};
      requests.push({ body, headers: { ...request.headers } });
      const reply = responder(requests.length - 1, body);
      const events = reply.events ?? [responseCompletedEvent('ok')];
      response.writeHead(reply.status ?? 200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        ...reply.headers,
      });
      response.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''));
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const close = async (): Promise<void> => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
  };
  servers.push(close);
  return { baseUrl, requests, close };
}

async function collectRequesterEvents(
  requester: ModelRequester,
  input: ModelRequestInput,
  params: ModelRequestParams & { readonly attribution: import('#/kosong/model/requestAdmission').RequestAttribution },
): Promise<import('#/kosong/model/modelRequester').ModelRequestEvent[]> {
  const events: import('#/kosong/model/modelRequester').ModelRequestEvent[] = [];
  for await (const event of requester.request(input, AbortSignal.timeout(5_000), params)) {
    events.push(event);
  }
  return events;
}

function toolTypesFromBody(body: Record<string, unknown>): string[] {
  const tools = body['tools'];
  if (!Array.isArray(tools)) return [];
  return tools.map((entry) => String((entry as Record<string, unknown>)['type']));
}

function functionToolNamesFromBody(body: Record<string, unknown>): string[] {
  const tools = body['tools'];
  if (!Array.isArray(tools)) return [];
  return tools
    .map((entry) => entry as Record<string, unknown>)
    .filter((entry) => entry['type'] === 'function')
    .map((entry) => String(entry['name']));
}

function nativeDescriptorsFor(
  protocol: 'openai_responses' | 'anthropic' | 'google-genai',
  slot: import('@kiki/protocol').NativeToolSlot,
): NativeToolDescriptor[] {
  const plan = resolveToolPlan({
    protocol,
    modelNativeTools: { [protocol]: slot } as import('#/kosong/protocol/nativeTools').NativeToolsConfig,
    localTools: [],
  });
  return [...(plan.nativePlan?.descriptors ?? [])];
}

function findDescriptor(
  protocol: 'openai_responses' | 'anthropic' | 'google-genai',
  slot: import('@kiki/protocol').NativeToolSlot,
  predicate?: (descriptor: NativeToolDescriptor) => boolean,
): NativeToolDescriptor {
  const descriptors = nativeDescriptorsFor(protocol, slot).filter(predicate ?? (() => true));
  if (descriptors[0] === undefined) throw new Error('Expected native descriptor fixture to compile');
  return descriptors[0];
}

interface PolicyEnvOptions {
  readonly profile?: Partial<ProfileData>;
  readonly webAllowed?: boolean;
  readonly webDefaultOn?: boolean;
  readonly webSessionChoice?: CapabilityChoice;
  readonly withOptionalPolicy?: boolean;
  readonly globalTools?: { enabled?: string[]; disabled?: string[]; restored?: string[] };
  readonly subagentAllowedTools?: readonly string[];
  readonly workspaceDisabledTools?: readonly string[];
  readonly sessionDisabledTools?: readonly string[];
  readonly agentId?: string;
  readonly parentAgentId?: string;
}

function createPolicyEnv(options: PolicyEnvOptions = {}) {
  const ix = disposables.add(new TestInstantiationService());
  const webAllowed = options.webAllowed ?? true;
  const webDefaultOn = options.webDefaultOn ?? true;
  const data: ProfileData = {
    modelCapabilities: makeCapabilities(),
    thinkingLevel: 'off',
    systemPrompt: 'policy test prompt',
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
          defaults: { browser: false, computer: false, memory: true, thread: true, branch: true, web: webDefaultOn, send_message: false },
          web: { allowed: webAllowed },
        };
      }
      if (section === TOOLS_SECTION) return options.globalTools;
      if (section === MEMORY_SECTION) return { enabled: true, approval: 'auto' };
      if (section === SUBAGENT_SECTION) {
        return options.subagentAllowedTools !== undefined ? { allowedTools: options.subagentAllowedTools } : undefined;
      }
      return undefined;
    }) as IConfigService['get'],
    origins: ((section: string) => {
      if (section === OPTIONAL_CAPABILITIES_SECTION && !webAllowed) return { 'web.allowed': 'home' as ConfigOrigin };
      return {};
    }) as IConfigService['origins'],
  });
  ix.stub(ISessionToolPolicy, { disabledTools: () => options.sessionDisabledTools ?? [] });
  ix.stub(ISessionToolPolicyGate, { disabledTools: options.workspaceDisabledTools ?? [] });
  ix.stub(IAgentToolExecutorService, { registerToolCallGuard: () => ({ dispose() {} }) });
  ix.stub(IAgentScopeContext, {
    agentId: options.agentId ?? 'main',
    parentAgentId: options.parentAgentId,
    isBranch: false,
    scope: () => 'agents/main',
  });
  ix.stub(ISessionContext, { sessionId: 's-pol', workspaceId: 'w-pol' });
  ix.stub(ISessionDeliveryService, { effectiveMode: () => 'reply' });
  ix.stub(IAgentToolRegistryService, { list: () => [], resolve: () => undefined });
  if (options.withOptionalPolicy !== false) {
    const choice = options.webSessionChoice ?? 'inherit';
    ix.stub(IOptionalCapabilityPolicy, {
      admit: (id, req) => admitOptionalCapability(id, {
        allowed: id === 'web' ? webAllowed : true,
        hostLocked: false,
        defaultOn: id === 'web' ? webDefaultOn : true,
        sessionChoice: id === 'web' ? choice : 'inherit',
        workspaceHardOff: false,
        agentKind: 'main',
        toolsSource: undefined,
        declaredTools: undefined,
        taskTools: undefined,
        unresolved: false,
      }),
      choice: (_sessionId, id) => (id === 'web' ? choice : 'inherit'),
      globalState: (id) => ({
        allowed: id === 'web' ? webAllowed : true,
        hostLocked: false,
        defaultOn: id === 'web' ? webDefaultOn : true,
        origin: 'default',
        unresolved: false,
      }),
      retain: () => {},
      release: () => {},
      load: async () => {},
    });
  }
  ix.set(ICapabilitySnapshotService, new SyncDescriptor(CapabilitySnapshotService));
  ix.set(IAgentToolPolicyService, new SyncDescriptor(AgentToolPolicyService));
  const policy = ix.get(IAgentToolPolicyService) as AgentToolPolicyService;
  const capabilities = ix.get(ICapabilitySnapshotService);
  return { ix, policy, capabilities, data };
}

describe('Auxiliary ModelRequesterImpl native tool isolation and native passthrough', () => {
  it('sends zero native tools on loopback HTTP for connectivity_probe, permission_review, and session_title by default', async () => {
    const server = await startSseServer(() => ({ events: [responseCompletedEvent('aux done')] }));
    const nativeSlot: import('@kiki/protocol').NativeToolsConfig = { openai_responses: [{ type: 'web_search' }] };
    const model = makeModel({
      baseUrl: server.baseUrl,
      requestParams: { tools: [{ type: 'web_search' }, { type: 'x_search' }], seed: 42 },
      nativeTools: nativeSlot,
      effectiveNativeTools: nativeSlot,
    });
    const registry = disposables.add(new ProtocolAdapterRegistry());
    vi.spyOn(registry, 'createChatProvider').mockReturnValue(
      new OpenAIResponsesChatProvider({ model: model.name, baseUrl: server.baseUrl, apiKey: 'YOUR_API_KEY' }),
    );
    const requester = new ModelRequesterImpl(model, registry);
    const input: ModelRequestInput = {
      systemPrompt: 'auxiliary system instruction marker',
      tools: [],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'title this' }], toolCalls: [] }],
    };

    const attributions: import('#/kosong/model/requestAdmission').RequestAttribution[] = [
      { logicalRequestId: 'aux-probe', purpose: 'connectivity_probe', waitBudget: { waitedMs: 0 } },
      { logicalRequestId: 'aux-perm', purpose: 'permission_review', sessionId: 's1', agentId: 'main', waitBudget: { waitedMs: 0 } },
      { logicalRequestId: 'aux-title', purpose: 'session_title', sessionId: 's1', agentId: 'main', waitBudget: { waitedMs: 0 } },
    ];
    for (const attribution of attributions) {
      const events = await collectRequesterEvents(requester, input, { attribution });
      const finish = events.find((event) => event.type === 'finish');
      expect(finish?.type).toBe('finish');
    }

    expect(server.requests).toHaveLength(3);
    for (const record of server.requests) {
      expect(record.body['tools']).toBeUndefined();
      expect(record.body['seed']).toBe(42);
      expect(JSON.stringify(record.body['input'])).toContain('title this');
      const hasSystem = record.body['instructions'] === input.systemPrompt || JSON.stringify(record.body['input']).includes(input.systemPrompt);
      expect(hasSystem).toBe(true);
      expect(String(record.headers['authorization'])).toContain('YOUR_API_KEY');
    }

    const explicitPlan = resolveToolPlan({
      protocol: 'openai_responses',
      modelNativeTools: nativeSlot,
      localTools: [],
    });
    expect(explicitPlan.nativePlan).toBeDefined();
    await collectRequesterEvents(requester, input, {
      attribution: { logicalRequestId: 'aux-explicit', purpose: 'permission_review', sessionId: 's1', agentId: 'main', waitBudget: { waitedMs: 0 } },
      nativeTools: explicitPlan.nativePlan,
      requestParams: { tools: [{ type: 'web_search' }] },
    });
    expect(server.requests).toHaveLength(4);
    expect(toolTypesFromBody(server.requests[3]!.body)).toContain('web_search');
  });

  it('passes native GenerateOptions fields through and forwards serverToolUsage and observedReplayScope events', async () => {
    const capturedGenerateOptions: (GenerateOptions | undefined)[] = [];
    const streamUsage = { ...emptyUsage(), output: 3 };
    const stream: StreamedMessage = {
      id: 'resp_native_stub',
      usage: streamUsage,
      finishReason: 'completed',
      rawFinishReason: 'stop',
      serverToolUsage: { webSearchCalls: 2 },
      observedReplayScope: 'x-cpr-replay-scope=gateway-42',
      async *[Symbol.asyncIterator]() {
        yield { type: 'text' as const, text: 'native stream text' };
      },
    };
    const chatProvider: ChatProvider = {
      name: 'stub-native-responses',
      modelName: 'wire-model-native-test',
      thinkingEffort: null,
      generate: async (_systemPrompt, _tools, _history, options) => {
        capturedGenerateOptions.push(options);
        return stream;
      },
    };
    const model = makeModel({
      requestParams: { tools: [{ type: 'web_search' }], seed: 7 },
      nativeTools: { openai_responses: [{ type: 'web_search' }] },
    });
    const registryStub = { createChatProvider: () => chatProvider } as unknown as IProtocolAdapterRegistry;
    const requester = new ModelRequesterImpl(model, registryStub);

    const materializer = vi.fn(async () => ({
      fileId: 'f_mat',
      url: 'kimi-file://f_mat',
      mimeType: 'image/png',
      size: 1,
      name: 'm.png',
    }));
    const scopeObserver = vi.fn();
    const plan = resolveToolPlan({
      protocol: 'openai_responses',
      modelNativeTools: { openai_responses: [{ type: 'web_search' }] },
      localTools: [],
    });

    const events = await collectRequesterEvents(
      requester,
      { systemPrompt: 's', tools: [], messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }], toolCalls: [] }] },
      {
        attribution: { logicalRequestId: 'req-passthrough', purpose: 'turn', sessionId: 's1', agentId: 'main', waitBudget: { waitedMs: 0 } },
        nativeTools: plan.nativePlan,
        nativeReplayOrigin: 'origin-base\0scope:prev',
        materializeNativeMedia: materializer,
        onObservedReplayScope: scopeObserver,
        targetSupportsImageInput: true,
      },
    );

    expect(capturedGenerateOptions).toHaveLength(1);
    const options = capturedGenerateOptions[0]!;
    expect(options.nativeTools).toBe(plan.nativePlan);
    expect(options.nativeReplayOrigin).toBeDefined();
    const nativeOriginParts = JSON.parse(options.nativeReplayOrigin!.split('\0scope:')[0]!) as string[];
    const expectedModelTuple = JSON.parse(formatReasoningOrigin(model)) as string[];
    expect(nativeOriginParts).toHaveLength(6);
    expect(nativeOriginParts.slice(0, 5)).toEqual(expectedModelTuple);
    expect(nativeOriginParts[5]).not.toBe('anonymous');
    expect(nativeOriginParts[5]!.length).toBeGreaterThan(0);
    expect(options.materializeNativeMedia).toBe(materializer);
    expect(options.targetSupportsImageInput).toBe(true);
    expect(options.onObservedReplayScope).toBeDefined();
    expect(scopeObserver).toHaveBeenCalledWith('x-cpr-replay-scope=gateway-42');
    expect(options.requestParams?.['tools']).toBeUndefined();
    expect(options.requestParams?.['seed']).toBe(7);

    const usageEvent = events.find((event) => event.type === 'usage');
    const finishEvent = events.find((event) => event.type === 'finish');
    expect(usageEvent?.type === 'usage' && usageEvent.serverToolUsage).toEqual({ webSearchCalls: 2 });
    expect(finishEvent?.type === 'finish' && finishEvent.serverToolUsage).toEqual({ webSearchCalls: 2 });
    expect(finishEvent?.type === 'finish' && finishEvent.observedReplayScope).toBe('x-cpr-replay-scope=gateway-42');
  });
});

describe('resolveToolPlan localPolicy and protocol gates', () => {
  it('supports coexist with standard OpenAI WebSearch while suppressing exact wire-name and explicit conflicts', () => {
    const webNative = { type: 'web_search' };
    const coexistPlan = resolveToolPlan({
      protocol: 'openai_responses',
      modelNativeTools: { openai_responses: [webNative] },
      localTools: [textTool('WebSearch'), textTool('FetchURL'), textTool('Bash'), textTool('web_search')],
    });
    expect(coexistPlan.localTools.map((tool) => tool.name)).toEqual(['WebSearch', 'FetchURL', 'Bash']);
    expect(coexistPlan.suppressedLocalToolNames).toContain('web_search');
    expect(coexistPlan.nativePlan?.descriptors).toHaveLength(1);

    const kiroPlan = resolveToolPlan({
      protocol: 'openai_responses',
      modelNativeTools: {
        openai_responses: [{ type: 'web_search', local_policy: 'coexist', conflict_names: ['WEBSEARCH', 'FetchURL'] }],
      },
      localTools: [textTool('WebSearch'), textTool('FetchURL'), textTool('Bash')],
    });
    expect(kiroPlan.localTools.map((tool) => tool.name)).toEqual(['Bash']);
    expect(kiroPlan.suppressedLocalToolNames.map((name) => name.toLowerCase())).toEqual(expect.arrayContaining(['websearch', 'fetchurl']));
  });

  it('supports replace with default conflicts, explicit conflicts, and never auto-suppresses Bash for code', () => {
    const webReplace = resolveToolPlan({
      protocol: 'openai_responses',
      modelNativeTools: { openai_responses: [{ type: 'web_search', local_policy: 'replace' }] },
      localTools: [textTool('WebSearch'), textTool('FetchURL'), textTool('Bash')],
    });
    expect(webReplace.localTools.map((tool) => tool.name)).toEqual(['FetchURL', 'Bash']);
    expect(webReplace.suppressedLocalToolNames).toEqual(['WebSearch']);

    const explicitReplace = resolveToolPlan({
      protocol: 'openai_responses',
      modelNativeTools: { openai_responses: [{ type: 'web_search', local_policy: 'replace', conflict_names: ['FetchURL'] }] },
      localTools: [textTool('WebSearch'), textTool('FetchURL'), textTool('Bash')],
    });
    expect(explicitReplace.localTools.map((tool) => tool.name)).toEqual(['WebSearch', 'Bash']);

    const codeReplace = resolveToolPlan({
      protocol: 'anthropic',
      modelNativeTools: { anthropic: [{ type: 'code_execution_20250825', name: 'code_execution', local_policy: 'replace' }] },
      localTools: [textTool('Bash'), textTool('Read')],
    });
    expect(codeReplace.localTools.map((tool) => tool.name)).toEqual(['Bash', 'Read']);
  });

  it('supports exclusive_native by suppressing every local tool while keeping native tools', () => {
    const plan = resolveToolPlan({
      protocol: 'google-genai',
      modelNativeTools: {
        'google-genai': [
          { googleSearch: {}, local_policy: 'exclusive_native' },
          { codeExecution: {}, local_policy: 'exclusive_native' },
        ],
      },
      localTools: [textTool('WebSearch'), textTool('Bash'), textTool('Read')],
    });
    expect(plan.localTools).toEqual([]);
    expect(plan.suppressedLocalToolNames).toEqual(['WebSearch', 'Bash', 'Read']);
    expect(plan.nativePlan?.descriptors.map((d) => d.category)).toEqual(['web', 'code']);
  });

  it('supports skip_when_client_tools_present skipping when client tools exist and injecting when none survive', () => {
    const config: import('#/kosong/protocol/nativeTools').NativeToolsConfig = {
      openai_responses: [{ type: 'web_search', local_policy: 'skip_when_client_tools_present' }],
    };
    const withClient = resolveToolPlan({
      protocol: 'openai_responses',
      modelNativeTools: config,
      localTools: [textTool('Bash')],
    });
    expect(withClient.nativePlan).toBeUndefined();
    expect(withClient.localTools.map((tool) => tool.name)).toEqual(['Bash']);

    const withoutClient = resolveToolPlan({
      protocol: 'openai_responses',
      modelNativeTools: config,
      localTools: [],
    });
    expect(withoutClient.nativePlan?.descriptors).toHaveLength(1);

    const skippedByReplace = resolveToolPlan({
      protocol: 'openai_responses',
      modelNativeTools: {
        openai_responses: [
          { type: 'web_search', local_policy: 'replace' },
          { type: 'web_search_20250311', local_policy: 'skip_when_client_tools_present' },
        ],
      },
      localTools: [textTool('WebSearch')],
    });
    expect(skippedByReplace.localTools).toEqual([]);
    expect(skippedByReplace.nativePlan?.descriptors).toHaveLength(2);
  });

  it('bypasses native plan for non-native protocols, requireTextOnly, readonly compaction, and toolChoice none', () => {
    const config = { openai_responses: [{ type: 'web_search' }] };
    const nonNative = resolveToolPlan({ protocol: 'openai', modelNativeTools: config, localTools: [textTool('Bash')] });
    expect(nonNative.nativePlan).toBeUndefined();
    expect(nonNative.localTools).toHaveLength(1);

    const textOnly = resolveToolPlan({
      protocol: 'openai_responses',
      modelNativeTools: config,
      localTools: [textTool('Bash')],
      requireTextOnly: true,
    });
    expect(textOnly.nativePlan).toBeUndefined();
    expect(textOnly.localTools).toEqual([]);
    expect(textOnly.suppressedLocalToolNames).toEqual([]);

    const compaction = resolveToolPlan({
      protocol: 'openai_responses',
      modelNativeTools: config,
      localTools: [textTool('Bash')],
      isReadonlyCompaction: true,
    });
    expect(compaction.nativePlan).toBeUndefined();
    expect(compaction.localTools.map((tool) => tool.name)).toEqual(['Bash']);

    const noneChoice = resolveToolPlan({
      protocol: 'openai_responses',
      modelNativeTools: config,
      localTools: [textTool('Bash')],
      toolChoice: 'none',
    });
    expect(noneChoice.nativePlan).toBeUndefined();
    expect(noneChoice.localTools.map((tool) => tool.name)).toEqual(['Bash']);
  });

  it('keeps explicit top-level and slot metadata on empty, skipped, text-only, and choice-none native plans only', () => {
    const topMeta = {
      openai_responses: [] as import('@kiki/protocol').NativeToolDeclaration[],
      replay_scope_headers: [] as string[],
      summary_limits: { max_stdout_chars: 0 },
      max_pause_turns: 0,
    };
    const emptySlot = resolveToolPlan({ protocol: 'openai_responses', modelNativeTools: topMeta, localTools: [textTool('Bash')] });
    expect(emptySlot.nativePlan).toBeDefined();
    expect(emptySlot.nativePlan?.descriptors).toEqual([]);
    expect(emptySlot.nativePlan?.replayScopeHeaders).toEqual([]);
    expect(emptySlot.nativePlan?.summaryLimits).toEqual({ max_stdout_chars: 0 });
    expect(emptySlot.nativePlan?.maxPauseTurns).toBe(0);

    for (const gate of [{ requireTextOnly: true }, { isReadonlyCompaction: true }, { toolChoice: 'none' as const }]) {
      const gated = resolveToolPlan({ protocol: 'openai_responses', modelNativeTools: topMeta, localTools: [textTool('Bash')], ...gate });
      expect(gated.nativePlan).toBeDefined();
      expect(gated.nativePlan?.descriptors).toEqual([]);
      expect(gated.nativePlan?.replayScopeHeaders).toEqual([]);
      expect(gated.nativePlan?.summaryLimits).toEqual({ max_stdout_chars: 0 });
    }

    const nonNative = resolveToolPlan({ protocol: 'openai', modelNativeTools: topMeta, localTools: [textTool('Bash')] });
    expect(nonNative.nativePlan).toBeUndefined();

    const skipWithClient = resolveToolPlan({
      protocol: 'openai_responses',
      modelNativeTools: {
        openai_responses: { tools: [{ type: 'web_search', local_policy: 'skip_when_client_tools_present' }], replay_scope_headers: ['X-Slot-Scope'] },
        summary_limits: { max_sources: 3 },
      },
      localTools: [textTool('Bash')],
    });
    expect(skipWithClient.nativePlan?.descriptors).toEqual([]);
    expect(skipWithClient.nativePlan?.replayScopeHeaders).toEqual(['X-Slot-Scope']);
    expect(skipWithClient.nativePlan?.summaryLimits).toEqual({ max_sources: 3 });

    const withToolMeta = resolveToolPlan({
      protocol: 'openai_responses',
      modelNativeTools: { openai_responses: [{ type: 'web_search' }], replay_scope_headers: [], summary_limits: { max_stdout_chars: 0 } },
      localTools: [],
    });
    expect(withToolMeta.nativePlan?.descriptors).toHaveLength(1);
    expect(withToolMeta.nativePlan?.replayScopeHeaders).toEqual([]);
    expect(withToolMeta.nativePlan?.summaryLimits).toEqual({ max_stdout_chars: 0 });
  });

  it('computes a deterministic digest sensitive to native plan and surviving local tools', () => {
    const base = resolveToolPlan({
      protocol: 'openai_responses',
      modelNativeTools: { openai_responses: [{ type: 'web_search' }] },
      localTools: [textTool('Bash')],
    });
    const same = resolveToolPlan({
      protocol: 'openai_responses',
      modelNativeTools: { openai_responses: [{ type: 'web_search' }] },
      localTools: [textTool('Bash')],
    });
    expect(same.digest).toBe(base.digest);
    const changed = resolveToolPlan({
      protocol: 'openai_responses',
      modelNativeTools: { openai_responses: [{ type: 'web_search' }, { type: 'x_search' }] },
      localTools: [textTool('Bash')],
    });
    expect(changed.digest).not.toBe(base.digest);
  });
});

describe('AgentToolPolicyService native cross-layer admission and local suppression tracking', () => {
  const webSearchDesc = () => findDescriptor('openai_responses', [{ type: 'web_search' }]);
  const xSearchDesc = () => findDescriptor('openai_responses', [{ type: 'x_search' }]);
  const codeDesc = () => findDescriptor('openai_responses', [{ type: 'code_interpreter' }]);
  const imageDesc = () => findDescriptor('openai_responses', [{ type: 'image_generation' }]);

  it('blocks native web search and local WebSearch when optional web capability is off', () => {
    const { policy, capabilities } = createPolicyEnv({ webAllowed: false });
    expect(policy.isNativeToolAllowed?.(webSearchDesc())).toBe(false);
    expect(policy.isNativeToolAllowed?.(xSearchDesc())).toBe(false);
    expect(policy.isToolActive('WebSearch')).toBe(false);
    expect(capabilities.toolAvailable('WebSearch', 'w-pol', 's-pol')).toBe(false);
    expect(capabilities.toolAvailable('FetchURL', 'w-pol', 's-pol')).toBe(false);
  });

  it('blocks native web search via config web.allowed=false even without optional policy service', () => {
    const { policy, capabilities } = createPolicyEnv({ webAllowed: false, withOptionalPolicy: false });
    expect(policy.isNativeToolAllowed?.(webSearchDesc())).toBe(false);
    expect(capabilities.toolAvailable('WebSearch', 'w-pol', 's-pol')).toBe(false);
  });

  it('allows session-off web choice to block native web tools while host web remains allowed', () => {
    const { policy } = createPolicyEnv({ webAllowed: true, webSessionChoice: 'off' });
    expect(policy.isNativeToolAllowed?.(webSearchDesc())).toBe(false);
  });

  it('allows native web search under research-readonly and denies code, media, files, mcp, and uncategorized tools', () => {
    const { policy } = createPolicyEnv({ profile: { executionRestriction: 'research-readonly' } });
    expect(policy.isNativeToolAllowed?.(webSearchDesc())).toBe(true);
    expect(policy.isNativeToolAllowed?.(codeDesc())).toBe(false);
    expect(policy.isNativeToolAllowed?.(imageDesc())).toBe(false);
    const mcpDesc = findDescriptor('openai_responses', [{ type: 'mcp', server_label: 'docs-mcp', server_url: 'https://example.test/mcp' }]);
    expect(policy.isNativeToolAllowed?.(mcpDesc)).toBe(false);
    const uncategorized = findDescriptor('openai_responses', [{ type: 'custom_unknown_native_slot' }]);
    expect(policy.isNativeToolAllowed?.(uncategorized)).toBe(false);
    expect(policy.isToolActive('Bash')).toBe(false);
  });

  it('applies deny union across profile, workspace, global, and session layers using matchNames', () => {
    expect(createPolicyEnv({ profile: { disallowedTools: ['WebSearch'] } }).policy.isNativeToolAllowed?.(webSearchDesc())).toBe(false);
    expect(createPolicyEnv({ profile: { disallowedTools: ['WebSearch'] } }).policy.isNativeToolAllowed?.(xSearchDesc())).toBe(false);
    const onlyRawTypeDenied = createPolicyEnv({ profile: { disallowedTools: ['web_search'] } });
    expect(onlyRawTypeDenied.policy.isNativeToolAllowed?.(webSearchDesc())).toBe(false);
    expect(onlyRawTypeDenied.policy.isNativeToolAllowed?.(xSearchDesc())).toBe(true);
    expect(createPolicyEnv({ workspaceDisabledTools: ['NativeImage'] }).policy.isNativeToolAllowed?.(imageDesc())).toBe(false);
    expect(createPolicyEnv({ globalTools: { disabled: ['code_interpreter'] } }).policy.isNativeToolAllowed?.(codeDesc())).toBe(false);
    expect(createPolicyEnv({ sessionDisabledTools: ['WebSearch'] }).policy.isNativeToolAllowed?.(webSearchDesc())).toBe(false);
    expect(createPolicyEnv({ sessionDisabledTools: ['WebSearch'] }).policy.isNativeToolAllowed?.(imageDesc())).toBe(true);
  });

  it('applies disabledToolGroups web and shell rules and keeps NativeImage independent of fsWrite and media plugins', () => {
    expect(createPolicyEnv({ profile: { disabledToolGroups: ['web'] } }).policy.isNativeToolAllowed?.(webSearchDesc())).toBe(false);
    expect(createPolicyEnv({ profile: { disabledToolGroups: ['web'], activeToolNames: ['WebSearch'] } }).policy.isNativeToolAllowed?.(webSearchDesc())).toBe(true);

    expect(createPolicyEnv({ profile: { disabledToolGroups: ['shell'] } }).policy.isNativeToolAllowed?.(codeDesc())).toBe(false);
    expect(createPolicyEnv({ profile: { disabledToolGroups: ['shell'], activeToolNames: ['NativeCode'] } }).policy.isNativeToolAllowed?.(codeDesc())).toBe(true);
    expect(createPolicyEnv({ profile: { disabledToolGroups: ['shell'], activeToolNames: ['code_interpreter'] } }).policy.isNativeToolAllowed?.(codeDesc())).toBe(true);

    const mediaEnv = createPolicyEnv({
      profile: { disabledToolGroups: ['fsWrite', 'fsRead'] },
      globalTools: { enabled: ['NativeImage'] },
    });
    expect(mediaEnv.policy.isNativeToolAllowed?.(imageDesc())).toBe(true);
  });

  it('applies allow intersection across profile.tools, toolAllowPolicies, global.enabled, and subagent.allowedTools', () => {
    expect(createPolicyEnv().policy.isNativeToolAllowed?.(webSearchDesc())).toBe(true);
    expect(createPolicyEnv({ profile: { activeToolNames: [] } }).policy.isNativeToolAllowed?.(webSearchDesc())).toBe(false);
    const nested = createPolicyEnv({ profile: { activeToolNames: ['*'], toolAllowPolicies: [['web_search']] } });
    expect(nested.policy.isNativeToolAllowed?.(webSearchDesc())).toBe(true);
    expect(nested.policy.isNativeToolAllowed?.(xSearchDesc())).toBe(false);

    const crossLayer = createPolicyEnv({
      profile: { activeToolNames: ['WebSearch'] },
      globalTools: { enabled: ['FetchURL'] },
    });
    expect(crossLayer.policy.isNativeToolAllowed?.(webSearchDesc())).toBe(false);

    const subagent = createPolicyEnv({
      profile: { activeToolNames: ['*'] },
      subagentAllowedTools: ['WebSearch'],
      parentAgentId: 'parent-1',
      agentId: 'child-1',
    });
    expect(subagent.policy.isNativeToolAllowed?.(webSearchDesc())).toBe(true);
    expect(subagent.policy.isNativeToolAllowed?.(imageDesc())).toBe(false);
  });

  it('tracks native-suppressed local tools case-insensitively without changing isToolActive', () => {
    const { policy } = createPolicyEnv();
    expect(policy.isLocalToolSuppressedByNative?.('WebSearch')).toBe(false);
    policy.setNativeSuppressedLocalTools?.(['WebSearch']);
    expect(policy.isLocalToolSuppressedByNative?.('WebSearch')).toBe(true);
    expect(policy.isLocalToolSuppressedByNative?.('websearch')).toBe(true);
    expect(policy.isLocalToolSuppressedByNative?.('FetchURL')).toBe(false);
    expect(policy.isToolActive('WebSearch')).toBe(true);
    policy.setNativeSuppressedLocalTools?.([]);
    expect(policy.isLocalToolSuppressedByNative?.('WebSearch')).toBe(false);
  });

  it('retracts and restores WebSearch disclosure in AgentNbSearchCapabilitiesService when suppression changes', async () => {
    const { ix, policy } = createPolicyEnv();
    const entries = new Map<string, (ctx: ContextInjectionContext<NbSearchCapabilitiesDisclosure>) => unknown>();
    ix.stub(IAgentContextInjectorService, {
      register: (<D>(name: string, provider: ContextInjectionProvider<D>) => {
        if (name === NB_SEARCH_CAPABILITIES_VARIANT) {
          entries.set(name, (ctx) => provider(ctx as ContextInjectionContext<D>));
        }
        return { dispose() {} };
      }) as IAgentContextInjectorService['register'],
    });
    ix.stub(INbSearchService, {
      prepareToolDescriptions: async () => {},
      toolDescription: (name: string) => `snapshot-for-${name}`,
    });
    ix.stub(ILogService, { warn: () => {}, info: () => {}, error: () => {} });
    ix.set(IAgentNbSearchCapabilitiesService, new SyncDescriptor(AgentNbSearchCapabilitiesService));
    ix.get(IAgentNbSearchCapabilitiesService);

    const run = entries.get(NB_SEARCH_CAPABILITIES_VARIANT);
    expect(run).toBeDefined();
    const baseCtx: ContextInjectionContext<NbSearchCapabilitiesDisclosure> = {
      injectedPositions: [],
      lastInjectedAt: null,
      isNewTurn: true,
    };
    const first = await Promise.resolve(run!(baseCtx)) as { content?: string; disclosure?: NbSearchCapabilitiesDisclosure } | undefined;
    expect(first?.disclosure?.search).toBe('snapshot-for-WebSearch');
    expect(first?.disclosure?.fetch).toBe('snapshot-for-FetchURL');

    policy.setNativeSuppressedLocalTools?.(['WebSearch']);
    const second = await Promise.resolve(run!({ ...baseCtx, lastDisclosure: first?.disclosure })) as { content?: string; disclosure?: NbSearchCapabilitiesDisclosure } | undefined;
    expect(typeof second?.content).toBe('string');
    expect(second?.content).toContain('WebSearch is no longer active for this caller');
    expect(second?.content).not.toContain('FetchURL is no longer active');
    expect(second?.disclosure?.search).toBeUndefined();
    expect(second?.disclosure?.fetch).toBe('snapshot-for-FetchURL');

    policy.setNativeSuppressedLocalTools?.([]);
    const third = await Promise.resolve(run!({ ...baseCtx, lastDisclosure: second?.disclosure })) as { content?: string; disclosure?: NbSearchCapabilitiesDisclosure } | undefined;
    expect(third?.disclosure?.search).toBe('snapshot-for-WebSearch');
    expect(typeof third?.content).toBe('string');
  });
});

async function readStreamBytes(stream: NodeJS.ReadableStream): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk instanceof Uint8Array ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks);
}

async function createTempMediaStore() {
  const dir = await mkdtemp(join(tmpdir(), 'kiki-native-media-test-'));
  tempDirs.push(dir);
  const records = new Map<string, { name: string; mimeType: string; path: string; size: number }>();
  const calls: import('#/agent/media/sessionMediaStore').SessionMediaMaterializeInput[] = [];
  const store: ISessionMediaStore = {
    _serviceBrand: undefined,
    pathFor: (fileId, ext) => join(dir, `${fileId}${ext}`),
    resolveDisplayPath: async (fileId) => records.get(fileId)?.path,
    read: async (fileId) => {
      const record = records.get(fileId);
      if (record === undefined) return undefined;
      return { data: new Uint8Array(await readFile(record.path)), name: record.name };
    },
    open: async (fileId) => {
      const record = records.get(fileId);
      if (record === undefined) return undefined;
      return {
        name: record.name,
        mediaType: record.mimeType,
        size: record.size,
        stream: async function* () {
          yield new Uint8Array(await readFile(record.path));
        },
      };
    },
    materialize: async (input) => {
      calls.push(input);
      if (!isFileId(input.fileId)) return undefined;
      const ext = extname(input.name) || '.bin';
      const path = join(dir, `${input.fileId}${ext}`);
      const bytes = input.data ?? (await readStreamBytes(input.stream()));
      await writeFile(path, bytes);
      records.set(input.fileId, { name: input.name, mimeType: input.mimeType, path, size: bytes.byteLength });
      return path;
    },
  };
  return { store, dir, records, calls };
}

interface FullHarnessOptions {
  readonly model?: Partial<Model>;
  readonly nativeTools?: import('#/kosong/protocol/nativeTools').NativeToolsConfig;
  readonly legacyTools?: { type: 'web_search' | 'x_search' }[];
  readonly localTools?: readonly string[];
  readonly contextMessages?: readonly ContextMessage[];
  readonly profile?: Partial<ProfileData>;
  readonly webAllowed?: boolean;
  readonly workspaceDisabledTools?: readonly string[];
  readonly sessionDisabledTools?: readonly string[];
  readonly globalDisabled?: readonly string[];
  readonly systemPrompt?: string;
  readonly sseResponder?: (index: number, body: Record<string, unknown>) => SseReply;
}

async function createFullHarness(options: FullHarnessOptions = {}) {
  const server = await startSseServer(options.sseResponder ?? (() => ({ events: [responseCompletedEvent('ok')] })));
  const model = makeModel({
    baseUrl: server.baseUrl,
    nativeTools: options.nativeTools,
    effectiveNativeTools: options.nativeTools,
    requestParams: options.legacyTools !== undefined ? { tools: options.legacyTools } : undefined,
    ...options.model,
  });
  const ix = disposables.add(new TestInstantiationService());
  const sessionId = 's-full';
  const workspaceId = 'w-full';
  const agentId = 'main';
  const localNames = options.localTools ?? ['WebSearch', 'FetchURL', 'Bash', 'Read'];
  const localToolInfos = localNames.map(toolInfo);
  const systemPrompt = options.systemPrompt ?? 'Full loopback system prompt for native tool verification';
  const profileData: ProfileData = {
    modelCapabilities: model.capabilities,
    thinkingLevel: 'off',
    systemPrompt,
    activeToolNames: undefined,
    ...options.profile,
  };
  const profile: Partial<IAgentProfileService> = {
    getRecipeModelSettings: () => undefined,
    getModelCapabilities: () => model.capabilities,
    getRuntimeModel: () => model,
    getRuntimeRequester: () => requester,
    resolveModelContext: () => ({
      modelAlias: 'm',
      modelCapabilities: model.capabilities,
      maxOutputSize: model.maxOutputSize,
      alwaysThinking: undefined,
      thinkingLevel: 'off',
      reservedContextSize: undefined,
      compactionTriggerRatio: undefined,
      compactionMaxAttempts: undefined,
      compactionSoftContextSize: undefined,
    }),
    resolveRequestParams: () => ({ cacheKey: sessionId }),
    getSystemPrompt: () => systemPrompt,
    getPromptFieldSnapshot: () => ({ values: {}, fields: [] }),
    getCognitionSnapshot: () => ({ position: 'main', modelAlias: 'm', revision: 0, contentRevision: 'fixture', bindingRevision: undefined }),
    getCognitionBinding: async () => ({ position: 'main', modelAlias: 'm', revision: 0, contentRevision: 'fixture', bindingRevision: undefined }),
    refreshSystemPrompt: async () => undefined,
    preparePromptConfiguration: async () => false,
    hasProvider: () => true,
    data: () => profileData,
  };
  const identitySnapshot = {
    displayName: undefined,
    slug: undefined,
    outboundUserAgent: 'native-test-agent',
    thirdPartyUserAgent: undefined,
    requestHeaders: { 'x-host-marker': 'host-1' },
    upstreamRequestHeaders: { 'x-host-marker': 'host-1' },
  };
  ix.set(IEventBus, new SyncDescriptor(EventBusService));
  const resolvedEventBus = ix.get(IEventBus);

  const registry = disposables.add(new ProtocolAdapterRegistry());
  vi.spyOn(registry, 'createChatProvider').mockReturnValue(
    new OpenAIResponsesChatProvider({ model: model.name, baseUrl: server.baseUrl, apiKey: 'YOUR_API_KEY' }),
  );
  const baseRequester = new ModelRequesterImpl(model, registry);
  const capturedModelRequests: { input: ModelRequestInput; params: ModelRequestParams }[] = [];
  const originalRequest = baseRequester.request.bind(baseRequester);
  const requester: ModelRequester = {
    model: baseRequester.model,
    request: (input, signal, params) => {
      capturedModelRequests.push({ input, params });
      return originalRequest(input, signal, params);
    },
  };

  ix.stub(IBootstrapService, {
    ...stubBootstrap('/tmp/kiki-native-plan-test', {}),
    clientIdentity: { productName: 'test', version: '1.0.0', platform: 'test' },
    platform: 'linux',
    arch: 'x64',
    getEnv: () => undefined,
    args: { requestHeaders: identitySnapshot.requestHeaders },
    scope: () => 'store',
  } as never);
  ix.stub(IAgentContextMemoryService, { get: () => options.contextMessages ?? [{ role: 'user', content: [{ type: 'text', text: 'default user prompt' }], toolCalls: [] }] });
  ix.set(IAdhocEndpointVault, new SyncDescriptor(AdhocEndpointVault));
  ix.stub(ISessionContext, { sessionId, workspaceId });
  ix.stub(ISessionMetadata, {
    read: async () => ({
      id: sessionId,
      createdAt: 0,
      updatedAt: 0,
      archived: false,
      agents: { [agentId]: { type: 'main' } },
    }),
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
  ix.stub(IAgentToolRegistryService, {
    list: () => localToolInfos,
    resolve: () => undefined,
  });
  ix.stub(IAgentProfileService, profile);
  ix.stub(IAgentCognitionAnchorService, { project: async () => undefined });
  ix.stub(IAgentUsageService, { record: () => undefined, status: () => ({}) });
  ix.stub(IConfigService, {
    ready: Promise.resolve(),
    onDidSectionChange: (() => toDisposable(() => {})) as IConfigService['onDidSectionChange'],
    get: ((section: string) => {
      if (section === OPTIONAL_CAPABILITIES_SECTION) {
        return {
          defaults: { browser: false, computer: false, memory: true, thread: true, branch: true, web: true, send_message: false },
          web: { allowed: options.webAllowed ?? true },
        };
      }
      if (section === TOOLS_SECTION) return options.globalDisabled !== undefined ? { disabled: options.globalDisabled } : undefined;
      if (section === MEMORY_SECTION) return { enabled: true, approval: 'auto' };
      if (section === 'prompt') return undefined;
      if (section === 'providers') return undefined;
      return undefined;
    }) as IConfigService['get'],
    origins: (() => (options.webAllowed ?? true ? {} : { 'web.allowed': 'home' })) as IConfigService['origins'],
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
  const webAllowed = options.webAllowed ?? true;
  ix.stub(IOptionalCapabilityPolicy, {
    admit: (id) => admitOptionalCapability(id, {
      allowed: id === 'web' ? webAllowed : true,
      hostLocked: false,
      defaultOn: id === 'web' ? true : true,
      sessionChoice: 'inherit',
      workspaceHardOff: false,
      agentKind: 'main',
      toolsSource: undefined,
      declaredTools: undefined,
      taskTools: undefined,
      unresolved: false,
    }),
    choice: () => 'inherit',
    globalState: (id) => ({ allowed: id === 'web' ? webAllowed : true, hostLocked: false, defaultOn: true, origin: 'default', unresolved: false }),
    retain: () => {},
    release: () => {},
    load: async () => {},
  });
  ix.stub(ISessionToolPolicy, { disabledTools: () => options.sessionDisabledTools ?? [] });
  ix.stub(ISessionToolPolicyGate, { disabledTools: options.workspaceDisabledTools ?? [] });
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
    get: () => model,
    getRequester: () => requester,
    findByName: () => [],
  } as never);
  ix.stub(IModelService, { resolveId: () => undefined, get: () => undefined });
  ix.set(IAgentToolPolicyService, new SyncDescriptor(AgentToolPolicyService));
  const mediaStore = await createTempMediaStore();
  ix.stub(ISessionMediaStore, mediaStore.store);

  registerTestAgentWire(ix, 'wire/native-plan-test', {
    log: recordingWireLog([]),
    eventBus: resolvedEventBus,
  });
  registerTestEventDispatcher(ix);
  ix.get(IAgentStateService).contributeState(contextWindowEpochKey);
  ix.stub(IAppendLogStore, { append: () => {}, flush: async () => {} } as never);
  void ix.get(IEventDispatcher);

  ix.set(IAgentLLMRequesterService, new SyncDescriptor(AgentLLMRequesterService));
  const service = ix.get(IAgentLLMRequesterService);
  const policy = ix.get(IAgentToolPolicyService);

  return { ix, service, policy, requester, capturedModelRequests, server, mediaStore, model, profileData };
}

async function captureNbDisclosure(
  ix: TestInstantiationService,
  lastDisclosure?: NbSearchCapabilitiesDisclosure,
): Promise<{ content?: string; disclosure?: NbSearchCapabilitiesDisclosure } | undefined> {
  const captured = new Map<string, (ctx: ContextInjectionContext<NbSearchCapabilitiesDisclosure>) => unknown>();
  ix.stub(IAgentContextInjectorService, {
    register: (<D>(name: string, provider: ContextInjectionProvider<D>) => {
      if (name === NB_SEARCH_CAPABILITIES_VARIANT) {
        captured.set(name, (ctx) => provider(ctx as ContextInjectionContext<D>));
      }
      return { dispose() {} };
    }) as IAgentContextInjectorService['register'],
  });
  ix.stub(ILogService, { warn: () => undefined, info: () => undefined, error: () => undefined });
  ix.set(IAgentNbSearchCapabilitiesService, new SyncDescriptor(AgentNbSearchCapabilitiesService));
  ix.get(IAgentNbSearchCapabilitiesService);
  const run = captured.get(NB_SEARCH_CAPABILITIES_VARIANT);
  if (run === undefined) return undefined;
  return await Promise.resolve(run({ injectedPositions: [], lastInjectedAt: null, isNewTurn: true, lastDisclosure })) as
    | { content?: string; disclosure?: NbSearchCapabilitiesDisclosure }
    | undefined;
}

describe('AgentLLMRequesterService unified ToolPlan end-to-end over loopback SSE', () => {
  it('coexist sends both local WebSearch and native web_search on the wire', async () => {
    const harness = await createFullHarness({
      nativeTools: { openai_responses: [{ type: 'web_search' }] },
      localTools: ['WebSearch', 'Bash'],
    });
    const finish = await harness.service.request({ source: { type: 'turn', turnId: 1, step: 1 } }, undefined, AbortSignal.timeout(5_000));
    expect(finish.message.content).toEqual([{ type: 'text', text: 'ok' }]);
    expect(harness.server.requests).toHaveLength(1);
    const body = harness.server.requests[0]!.body;
    expect(functionToolNamesFromBody(body).toSorted()).toEqual(['Bash', 'WebSearch']);
    expect(toolTypesFromBody(body)).toContain('web_search');
    expect(harness.capturedModelRequests[0]!.params.nativeTools?.descriptors.map((d) => d.rawType)).toEqual(['web_search']);
    expect(harness.capturedModelRequests[0]!.params.targetSupportsImageInput).toBe(true);
    expect(JSON.stringify(body)).toContain('Full loopback system prompt for native tool verification');
  });

  it('replace suppresses WebSearch without mutating history tool_use/tool_result and retracts nb-search disclosure', async () => {
    const priorHistory: ContextMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'search earlier' }], toolCalls: [] },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'calling local web search' }],
        toolCalls: [{ type: 'function', id: 'tc_local_ws', name: 'WebSearch', arguments: '{"query":"prior topic"}' }],
      },
      { role: 'tool', content: [{ type: 'text', text: 'prior search result body' }], toolCalls: [], toolCallId: 'tc_local_ws' },
    ];
    const harness = await createFullHarness({
      nativeTools: { openai_responses: [{ type: 'web_search', local_policy: 'replace' }] },
      localTools: ['WebSearch', 'Bash'],
      contextMessages: priorHistory,
    });

    const beforeDisclosure = await captureNbDisclosure(harness.ix);
    expect(beforeDisclosure?.disclosure?.search).toBe('dynamic-description-for-WebSearch');

    const first = await harness.service.request({ source: { type: 'turn', turnId: 1, step: 1 } }, undefined, AbortSignal.timeout(5_000));
    expect(first.message.content).toEqual([{ type: 'text', text: 'ok' }]);

    const body = harness.server.requests[0]!.body;
    expect(functionToolNamesFromBody(body)).toEqual(['Bash']);
    expect(functionToolNamesFromBody(body)).not.toContain('WebSearch');
    expect(toolTypesFromBody(body)).toContain('web_search');

    const inputItems = body['input'] as Record<string, unknown>[];
    expect(inputItems.some((item) => item['type'] === 'function_call' && item['name'] === 'WebSearch' && item['call_id'] === 'tc_local_ws')).toBe(true);
    expect(inputItems.some((item) => item['type'] === 'function_call_output' && item['call_id'] === 'tc_local_ws')).toBe(true);
    expect(priorHistory[1]!.toolCalls[0]!.name).toBe('WebSearch');
    expect(harness.policy.isToolActive('WebSearch')).toBe(true);

    const afterDisclosure = await captureNbDisclosure(harness.ix, beforeDisclosure?.disclosure);
    expect(afterDisclosure?.content).toContain('WebSearch is no longer active for this caller');
    expect(afterDisclosure?.disclosure?.search).toBeUndefined();
    expect(afterDisclosure?.disclosure?.fetch).toBe('dynamic-description-for-FetchURL');

    await harness.service.request({ source: { type: 'operation', requestKind: 'plain_operation' }, tools: [textTool('WebSearch'), textTool('Bash')] }, undefined, AbortSignal.timeout(5_000));
  });

  it('exclusive_native omits all client tools on the wire while keeping native tools', async () => {
    const harness = await createFullHarness({
      nativeTools: { openai_responses: [{ type: 'web_search', local_policy: 'exclusive_native' }] },
      localTools: ['WebSearch', 'Bash', 'Read'],
    });
    await harness.service.request({ source: { type: 'turn', turnId: 1, step: 1 } }, undefined, AbortSignal.timeout(5_000));
    const body = harness.server.requests[0]!.body;
    expect(functionToolNamesFromBody(body)).toEqual([]);
    expect(toolTypesFromBody(body)).toEqual(['web_search']);
    expect(harness.capturedModelRequests[0]!.input.tools).toEqual([]);
  });

  it('skip_when_client_tools_present skips native tool when client tools exist and injects when none exist', async () => {
    const config: import('#/kosong/protocol/nativeTools').NativeToolsConfig = {
      openai_responses: [{ type: 'web_search', local_policy: 'skip_when_client_tools_present' }],
    };
    const withClients = await createFullHarness({ nativeTools: config, localTools: ['Bash', 'Read'] });
    await withClients.service.request({ source: { type: 'turn', turnId: 1, step: 1 } }, undefined, AbortSignal.timeout(5_000));
    expect(withClients.capturedModelRequests[0]!.params.nativeTools).toBeUndefined();
    expect(toolTypesFromBody(withClients.server.requests[0]!.body)).not.toContain('web_search');
    expect(functionToolNamesFromBody(withClients.server.requests[0]!.body).toSorted()).toEqual(['Bash', 'Read']);

    const withoutClients = await createFullHarness({ nativeTools: config, localTools: [] });
    await withoutClients.service.request({ source: { type: 'turn', turnId: 1, step: 1 }, tools: [] }, undefined, AbortSignal.timeout(5_000));
    expect(withoutClients.capturedModelRequests[0]!.params.nativeTools?.descriptors.map((d) => d.rawType)).toEqual(['web_search']);
    expect(toolTypesFromBody(withoutClients.server.requests[0]!.body)).toContain('web_search');
  });

  it('blocks native web_search on the wire through LLMRequester when optional web capability is off', async () => {
    const harness = await createFullHarness({
      nativeTools: { openai_responses: [{ type: 'web_search' }] },
      webAllowed: false,
      localTools: ['Bash'],
    });
    await harness.service.request({ source: { type: 'turn', turnId: 1, step: 1 } }, undefined, AbortSignal.timeout(5_000));
    const body = harness.server.requests[0]!.body;
    expect(toolTypesFromBody(body)).not.toContain('web_search');
    expect(harness.capturedModelRequests[0]!.params.nativeTools).toBeUndefined();
    expect(functionToolNamesFromBody(body)).toEqual(['Bash']);
  });

  it('propagates serverToolUsage, native facts/replay, and observedReplayScope across turns on loopback SSE', async () => {
    const scopeA = 'scope-alpha';
    const scopeB = 'scope-beta';
    const responses: SseReply[] = [
      { headers: { 'x-cpr-replay-scope': scopeA }, events: webSearchEvents('ws_turn_one', 'first query', 'answer one') },
      { headers: { 'x-cpr-replay-scope': scopeB }, events: webSearchEvents('ws_turn_two', 'second query', 'answer two') },
      { events: [responseCompletedEvent('answer three')] },
    ];
    const harness = await createFullHarness({
      nativeTools: { openai_responses: [{ type: 'web_search' }] },
      localTools: [],
      sseResponder: (index) => responses[Math.min(index, responses.length - 1)]!,
    });
    const signal = AbortSignal.timeout(5_000);
    const user1: ContextMessage = { role: 'user', content: [{ type: 'text', text: 'first user question' }], toolCalls: [] };
    const user2: ContextMessage = { role: 'user', content: [{ type: 'text', text: 'second user question' }], toolCalls: [] };
    const user3: ContextMessage = { role: 'user', content: [{ type: 'text', text: 'third user question' }], toolCalls: [] };

    const f1 = await harness.service.request({ source: { type: 'turn', turnId: 1, step: 1 } }, undefined, signal);
    expect(f1.serverToolUsage?.webSearchCalls).toBeGreaterThanOrEqual(1);
    expect(f1.message.native?.facts.length ?? 0).toBeGreaterThan(0);
    expect(f1.message.native?.replay).toBeDefined();
    const f1ReplayOrigin = f1.message.native!.replay!.origin;
    const f1BaseOrigin = f1ReplayOrigin.split('\0scope:')[0]!;
    expect(f1ReplayOrigin).toBe(formatNativeReplayOrigin(f1BaseOrigin, `x-cpr-replay-scope=${scopeA}`));
    expect(JSON.parse(f1BaseOrigin)).toHaveLength(6);
    expect(f1.message.native?.replay?.items.some((item) => item['type'] === 'web_search_call' && item['id'] === 'ws_turn_one')).toBe(true);

    const body1 = harness.server.requests[0]!.body;
    expect(toolTypesFromBody(body1)).toContain('web_search');
    expect(functionToolNamesFromBody(body1)).toEqual([]);

    const f2 = await harness.service.request(
      { source: { type: 'turn', turnId: 2, step: 1 }, messages: [user1, f1.message, user2] },
      undefined,
      signal,
    );
    expect(f2.message.native?.replay?.origin).toBe(formatNativeReplayOrigin(f1BaseOrigin, `x-cpr-replay-scope=${scopeB}`));
    expect(harness.capturedModelRequests[1]!.params.nativeReplayOrigin).toBeUndefined();
    expect(typeof harness.capturedModelRequests[1]!.params.resolveObservedReplayScope).toBe('function');
    const input2 = harness.server.requests[1]!.body['input'] as Record<string, unknown>[];
    const wsIds2 = input2.filter((item) => item['type'] === 'web_search_call').map((item) => item['id']);
    expect(wsIds2).toContain('ws_turn_one');

    const f3 = await harness.service.request(
      { source: { type: 'turn', turnId: 3, step: 1 }, messages: [user1, f1.message, user2, f2.message, user3] },
      undefined,
      signal,
    );
    expect(f3.message.content).toEqual([{ type: 'text', text: 'answer three' }]);
    expect(harness.capturedModelRequests[2]!.params.resolveObservedReplayScope?.(f1BaseOrigin)).toBe(`x-cpr-replay-scope=${scopeB}`);
    const input3 = harness.server.requests[2]!.body['input'] as Record<string, unknown>[];
    const wsIds3 = input3.filter((item) => item['type'] === 'web_search_call').map((item) => item['id']);
    expect(wsIds3).toContain('ws_turn_two');
    expect(wsIds3).not.toContain('ws_turn_one');
    expect(JSON.stringify(input3)).toContain('first query');
    expect(f1.message.native?.replay?.origin).toBe(f1ReplayOrigin);
  });

  it('materializes native generated media into the session media store with valid fileId and daemon URL', async () => {
    const harness = await createFullHarness({
      nativeTools: { openai_responses: [{ type: 'image_generation' }] },
      localTools: [],
    });
    await harness.service.request({ source: { type: 'turn', turnId: 1, step: 1 } }, undefined, AbortSignal.timeout(5_000));
    const materialize = harness.capturedModelRequests[0]!.params.materializeNativeMedia;
    expect(materialize).toBeDefined();

    const pngBytes = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
    const result = await materialize!({ data: pngBytes, mimeType: 'image/png', name: 'gen.png', providerItemId: 'ig_1' });
    expect(isFileId(result.fileId)).toBe(true);
    expect(result.url).toBe(buildDaemonFileUrl(result.fileId));
    expect(parseDaemonFileUrl(result.url)?.fileId).toBe(result.fileId);
    expect(result.providerItemId).toBe('ig_1');
    expect(result.mimeType).toBe('image/png');
    expect(result.size).toBe(pngBytes.byteLength);
    expect(harness.mediaStore.calls).toHaveLength(1);

    const stored = await harness.mediaStore.store.read(result.fileId);
    expect(stored).toBeDefined();
    expect(Buffer.from(stored!.data).equals(Buffer.from(pngBytes))).toBe(true);

    const noImageHarness = await createFullHarness({
      model: { capabilities: makeCapabilities({ image_in: false }) },
      localTools: ['Bash'],
    });
    await noImageHarness.service.request({ source: { type: 'turn', turnId: 1, step: 1 } }, undefined, AbortSignal.timeout(5_000));
    expect(noImageHarness.capturedModelRequests[0]!.params.targetSupportsImageInput).toBe(false);
  });
});

function nativeForContent(
  content: readonly ContentPart[],
  facts: readonly NativeFact[] = [nativeSearchFact],
  origin = formatReasoningOrigin(makeModel()),
): NonNullable<Message['native']> {
  const base = { content: [...content], toolCalls: [] };
  return {
    facts,
    replay: {
      protocol: 'openai_responses',
      origin: formatNativeReplayOrigin(origin, 'x-cpr-replay-scope=unit-scope'),
      contentDigest: computeNativeContentDigest(base),
      items: [{ type: 'web_search_call', id: 'ws_unit_fixture', status: 'completed', action: { type: 'search', query: 'unit fixture' } }],
    },
  };
}

describe('Message.native projection and persistence invariants', () => {
  const originModel = makeModel({ name: 'origin-model-x', baseUrl: 'https://origin.example.test/v1', providerName: 'origin-prov' });
  const originBase = formatReasoningOrigin(originModel);

  it('projectMessagesForModelTarget preserves native on same origin and keeps facts while stripping replay across model or protocol', () => {
    const msg = makeAssistantWithNative('answer with native', originBase);
    const sameInput = [msg];
    const sameTarget = projectMessagesForModelTarget(sameInput, originModel);
    expect(sameTarget).toBe(sameInput);
    expect(sameTarget[0]).toBe(msg);
    expect(sameTarget[0]!.native?.replay).toBeDefined();

    const crossModel = projectMessagesForModelTarget([msg], makeModel({ name: 'different-model-y', baseUrl: 'https://other.example.test/v1' }));
    expect(crossModel).toHaveLength(1);
    expect(crossModel[0]).not.toBe(msg);
    expect(crossModel[0]!.native?.replay).toBeUndefined();
    expect(crossModel[0]!.native?.facts).toEqual([nativeSearchFact]);
    expect(crossModel[0]!.content).toEqual(msg.content);
    expect(msg.native?.replay).toBeDefined();

    const crossProtocol = projectMessagesForModelTarget(
      [{ ...msg, responsesNativeOutput: { origin: originBase, items: [{ type: 'web_search_call', id: 'ws_cross' }] } }],
      makeModel({ protocol: 'anthropic', name: 'origin-model-x', baseUrl: originModel.baseUrl, providerName: 'origin-prov' }),
    );
    expect(crossProtocol).toHaveLength(1);
    expect(crossProtocol[0]!.native?.replay).toBeUndefined();
    expect(crossProtocol[0]!.native?.facts).toEqual([nativeSearchFact]);
    expect(crossProtocol[0]!.responsesNativeOutput).toBeUndefined();
    expect(msg.responsesNativeOutput).toBeUndefined();
  });

  it('projectMessagesForModelTarget separates replay scopes via formatNativeReplayOrigin and matches base origin', () => {
    const s1Origin = formatNativeReplayOrigin(originBase, 'x-cpr-replay-scope=s1');
    const s2Origin = formatNativeReplayOrigin(originBase, 'x-cpr-replay-scope=s2');
    expect(s1Origin).not.toBe(s2Origin);
    expect(s1Origin.split('\0scope:')[0]).toBe(originBase);
    expect(s2Origin.split('\0scope:')[0]).toBe(originBase);

    const scopedMsg: Message = {
      role: 'assistant',
      content: [{ type: 'text', text: 'scoped' }],
      toolCalls: [],
      native: {
        facts: [nativeSearchFact],
        replay: {
          protocol: 'openai_responses',
          origin: s1Origin,
          contentDigest: computeNativeContentDigest({ content: [{ type: 'text', text: 'scoped' }], toolCalls: [] }),
          items: [{ type: 'web_search_call', id: 'ws_scoped' }],
        },
      },
    };
    const sameBase = projectMessagesForModelTarget([scopedMsg], originBase);
    expect(sameBase[0]).toBe(scopedMsg);
    const otherBase = projectMessagesForModelTarget([scopedMsg], formatReasoningOrigin(makeModel({ name: 'other-model-z' })));
    expect(otherBase[0]!.native?.replay).toBeUndefined();
    expect(otherBase[0]!.native?.facts).toEqual([nativeSearchFact]);
  });

  it('projectMessagesForModelTarget never drops native facts when opaque reasoning mutation empties content', () => {
    const emptyOpaque: ContentPart = { type: 'think', think: '', encrypted: 'enc-blob-1', reasoningOrigin: originBase };
    const replay = nativeForContent([emptyOpaque]).replay!;
    const withFacts: Message = {
      role: 'assistant',
      content: [emptyOpaque],
      toolCalls: [],
      native: { facts: [nativeSearchFact], replay },
    };
    const target = makeModel({ name: 'target-model-unrelated' });
    const out = projectMessagesForModelTarget([withFacts], target);
    expect(out).toHaveLength(1);
    expect(out[0]!.content).toEqual([]);
    expect(out[0]!.native?.replay).toBeUndefined();
    expect(out[0]!.native?.facts).toEqual([nativeSearchFact]);
    expect(withFacts.native?.replay).toBeDefined();
    expect((withFacts.content[0] as { encrypted?: string }).encrypted).toBe('enc-blob-1');

    const withoutFacts: Message = { ...withFacts, native: { facts: [], replay } };
    expect(projectMessagesForModelTarget([withoutFacts], target)).toEqual([]);

    const textThink: Message = {
      role: 'assistant',
      content: [{ type: 'think', think: 'visible thought', encrypted: 'enc-blob-2', reasoningOrigin: originBase }],
      toolCalls: [],
      native: { facts: [nativeSearchFact], replay },
    };
    const textOut = projectMessagesForModelTarget([textThink], target);
    expect(textOut).toHaveLength(1);
    expect(textOut[0]!.content).toHaveLength(1);
    expect(textOut[0]!.content[0]).toMatchObject({ type: 'think', think: 'visible thought' });
    expect((textOut[0]!.content[0] as { encrypted?: string }).encrypted).toBeUndefined();
    expect(textOut[0]!.native?.replay).toBeUndefined();
    expect(textOut[0]!.native?.facts).toEqual([nativeSearchFact]);
  });

  it('projectMessagesForModelTarget handles empty-content assistant with replay-only, facts-only, or neither', () => {
    const onlyReplay = nativeForContent([], [], originBase).replay!;
    const replayOnlyMsg: Message = { role: 'assistant', content: [], toolCalls: [], native: { facts: [], replay: onlyReplay } };
    const keepSame = projectMessagesForModelTarget([replayOnlyMsg], originModel);
    expect(keepSame[0]).toBe(replayOnlyMsg);
    const crossModel = projectMessagesForModelTarget([replayOnlyMsg], makeModel({ name: 'another-model' }));
    expect(crossModel).toHaveLength(1);
    expect(crossModel[0]!.native).toBeUndefined();

    const factsOnlyMsg: Message = { role: 'assistant', content: [], toolCalls: [], native: { facts: [nativeSearchFact] } };
    expect(projectMessagesForModelTarget([factsOnlyMsg], makeModel({ name: 'another-model' }))[0]!.native?.facts).toEqual([nativeSearchFact]);

    const bareEmpty: Message = { role: 'assistant', content: [], toolCalls: [], native: { facts: [] } };
    const bareOut = projectMessagesForModelTarget([bareEmpty], originModel);
    expect(bareOut).toHaveLength(1);
    expect(bareOut[0]).toBe(bareEmpty);
  });

  it('fingerprintCanonicalMessage is cache-sound and sensitive to native, replay, hosted search, and native output', () => {
    const sharedPart = { type: 'text' as const, text: 'shared-part-text' };
    const base: Message = { role: 'assistant', content: [sharedPart], toolCalls: [] };
    const otherFact: NativeFact = { ...nativeSearchFact, id: 'ws_fact_2', query: 'different query' };
    const replay = nativeForContent([sharedPart]).replay!;

    const m0: Message = { ...base };
    const m1: Message = { ...base, native: { facts: [nativeSearchFact] } };
    const m2: Message = { ...base, native: { facts: [nativeSearchFact], replay } };
    const m3: Message = { ...base, responsesNativeOutput: { origin: 'o', items: [{ type: 'web_search_call', id: 'ws_c' }] } };
    const m4: Message = { ...base, responsesHostedSearch: [{ origin: 'o', call: { type: 'web_search_call', id: 'ws_c' } }] };
    const m5: Message = { ...base, native: { facts: [otherFact] } };

    const variants = [m0, m1, m2, m3, m4, m5];
    const digests = variants.map((m) => fingerprintCanonicalMessage(m));
    expect(new Set(digests).size).toBe(variants.length);

    expect(fingerprintCanonicalMessage({ ...m1, content: [sharedPart] })).toBe(digests[1]);
    expect(fingerprintCanonicalMessage({ ...m1, native: { facts: [otherFact] } })).not.toBe(digests[1]);
    const replayOtherScope: Message = {
      ...m1,
      native: {
        facts: [nativeSearchFact],
        replay: { ...replay, origin: formatNativeReplayOrigin(originBase, 'x-cpr-replay-scope=other') },
      },
    };
    expect(fingerprintCanonicalMessage(replayOtherScope)).not.toBe(digests[2]);
    expect(fingerprintCanonicalMessage(replayOtherScope)).not.toBe(digests[1]);

    const partA = { type: 'text' as const, text: 'part-a' };
    const partB = { type: 'text' as const, text: 'part-b' };
    const mp0: Message = { role: 'assistant', content: [partA, partB], toolCalls: [] };
    const mp1: Message = { ...mp0, native: { facts: [nativeSearchFact] } };
    expect(fingerprintCanonicalMessage(mp1)).not.toBe(fingerprintCanonicalMessage(mp0));
    expect(fingerprintCanonicalMessage(mp1)).toBe(fingerprintCanonicalMessage({ ...mp1 }));
  });

  it('applyMediaReplacements strips native replay and responsesNativeOutput while keeping facts', () => {
    const content: ContentPart[] = [
      { type: 'image_url', imageUrl: { url: 'https://cdn.example.com/pic.png', id: 'img-pic' } },
      { type: 'text', text: 'keep me' },
    ];
    const msg: Message = {
      role: 'assistant',
      content,
      toolCalls: [],
      native: nativeForContent(content),
      responsesNativeOutput: { origin: 'o', items: [{ type: 'image_generation_call', id: 'ig_x' }] },
    };
    const input = [msg];
    const out = applyMediaReplacements(input, [{ messageIndex: 0, partIndex: 0, text: '[image replaced]' }]);
    expect(out).not.toBe(input);
    expect(out[0]!.content).toEqual([
      { type: 'text', text: '[image replaced]' },
      { type: 'text', text: 'keep me' },
    ]);
    expect(out[0]!.native?.replay).toBeUndefined();
    expect(out[0]!.native?.facts).toEqual([nativeSearchFact]);
    expect(out[0]!.responsesNativeOutput).toBeUndefined();
    expect(msg.native?.replay).toBeDefined();
    expect(msg.content[0]!.type).toBe('image_url');

    const untouched = applyMediaReplacements(input, [{ messageIndex: 0, partIndex: 1, text: 'text is not media' }]);
    expect(untouched).toBe(input);
  });

  it('project keeps empty-content assistant with native facts and toWireMessage strips replay only when content mutates', () => {
    const user: ContextMessage = { role: 'user', content: [{ type: 'text', text: 'hi there' }], toolCalls: [] };
    const emptyWithFacts: ContextMessage = {
      role: 'assistant',
      content: [],
      toolCalls: [],
      native: nativeForContent([]),
    };
    const projected = project([user, emptyWithFacts]);
    const assistantOut = projected.filter((m) => m.role === 'assistant');
    expect(assistantOut).toHaveLength(1);
    expect(assistantOut[0]!.content).toEqual([]);
    expect(assistantOut[0]!.native?.facts).toEqual([nativeSearchFact]);
    expect(assistantOut[0]!.native?.replay).toBeDefined();

    const emptyTextWithFacts: ContextMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: '   ' }],
      toolCalls: [],
      native: nativeForContent([{ type: 'text', text: '   ' }]),
    };
    const projectedWhitespace = project([user, emptyTextWithFacts]);
    const wsAssistant = projectedWhitespace.filter((m) => m.role === 'assistant');
    expect(wsAssistant).toHaveLength(1);
    expect(wsAssistant[0]!.native?.facts).toEqual([nativeSearchFact]);
    expect(wsAssistant[0]!.native?.replay).toBeUndefined();
    expect(emptyTextWithFacts.native?.replay).toBeDefined();

    const vacuousBare: ContextMessage = { role: 'assistant', content: [{ type: 'text', text: '   ' }], toolCalls: [] };
    expect(project([user, vacuousBare]).filter((m) => m.role === 'assistant')).toEqual([]);
  });

  it('projectStrict merges consecutive assistant facts and drops replay while unmerged assistant keeps native', () => {
    const user: ContextMessage = { role: 'user', content: [{ type: 'text', text: 'merge test' }], toolCalls: [] };
    const factA: NativeFact = { ...nativeSearchFact, id: 'ws_merge_a' };
    const factB: NativeFact = { ...nativeSearchFact, id: 'ws_merge_b' };
    const a: ContextMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: 'alpha' }],
      toolCalls: [],
      native: nativeForContent([{ type: 'text', text: 'alpha' }], [factA]),
    };
    const b: ContextMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: 'beta' }],
      toolCalls: [],
      native: nativeForContent([{ type: 'text', text: 'beta' }], [factB]),
    };

    const single = projectStrict([user, a]);
    const singleAssistant = single.find((m) => m.role === 'assistant');
    expect(singleAssistant?.native?.replay).toBeDefined();
    expect(singleAssistant?.native?.facts).toEqual([factA]);

    const merged = projectStrict([user, a, b]);
    const mergedAssistants = merged.filter((m) => m.role === 'assistant');
    expect(mergedAssistants).toHaveLength(1);
    expect(mergedAssistants[0]!.native?.facts).toEqual([factA, factB]);
    expect(mergedAssistants[0]!.native?.replay).toBeUndefined();
    expect(mergedAssistants[0]!.content).toEqual([
      { type: 'text', text: 'alpha' },
      { type: 'text', text: 'beta' },
    ]);
    expect(a.native?.replay).toBeDefined();
    expect(b.native?.replay).toBeDefined();
  });

  it('projectStrict dedupe strips replay on deduped assistant but preserves facts and leaves first call native intact', () => {
    const call = { type: 'function' as const, id: 'tc_dup', name: 'Bash', arguments: '{}' };
    const user: ContextMessage = { role: 'user', content: [{ type: 'text', text: 'run duplicate calls' }], toolCalls: [] };
    const f1: NativeFact = { ...nativeSearchFact, id: 'ws_dedupe_1' };
    const f2: NativeFact = { ...nativeSearchFact, id: 'ws_dedupe_2' };
    const a1: ContextMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: 'first call' }],
      toolCalls: [call],
      native: nativeForContent([{ type: 'text', text: 'first call' }], [f1]),
    };
    const t1: ContextMessage = { role: 'tool', toolCallId: 'tc_dup', content: [{ type: 'text', text: 'tool output' }], toolCalls: [] };
    const a2: ContextMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: 'second call text' }],
      toolCalls: [call],
      native: nativeForContent([{ type: 'text', text: 'second call text' }], [f2]),
      responsesNativeOutput: { origin: 'o', items: [{ type: 'function_call', call_id: 'tc_dup' }] },
    };

    const out = projectStrict([user, a1, t1, a2]);
    const totalDupCalls = out.reduce((count, m) => count + m.toolCalls.filter((c) => c.id === 'tc_dup').length, 0);
    expect(totalDupCalls).toBe(1);
    const secondOut = out.find((m) => m.content.some((p) => p.type === 'text' && p.text === 'second call text'));
    expect(secondOut).toBeDefined();
    expect(secondOut!.toolCalls).toEqual([]);
    expect(secondOut!.native?.replay).toBeUndefined();
    expect(secondOut!.native?.facts).toEqual([f2]);
    expect(secondOut!.responsesNativeOutput).toBeUndefined();

    const firstOut = out.find((m) => m.role === 'assistant' && m.toolCalls.some((c) => c.id === 'tc_dup'));
    expect(firstOut?.native?.replay).toBeDefined();
    expect(a2.native?.replay).toBeDefined();
    expect(a2.toolCalls).toHaveLength(1);
  });

  it('mediaProjection snapshot strip, omitUnsupportedAudio, and degrade functions drop replay and keep facts only on mutated media', () => {
    const imgPart1: ContentPart = { type: 'image_url', imageUrl: { url: 'https://cdn.example.com/old-a.png', id: 'img-a' } };
    const imgPart2: ContentPart = { type: 'image_url', imageUrl: { url: 'https://cdn.example.com/old-b.png', id: 'img-b' } };
    const ctx1: ContextMessage = { role: 'user', content: [{ type: 'text', text: 'old turn user' }], toolCalls: [], source: { turnId: 1 } };
    const ctx2: ContextMessage = {
      role: 'assistant',
      content: [imgPart1],
      toolCalls: [],
      native: nativeForContent([imgPart1]),
      source: { turnId: 1 },
    };
    const ctx3: ContextMessage = { role: 'user', content: [{ type: 'text', text: 'current turn user' }], toolCalls: [], source: { turnId: 2 } };
    const snap = captureMediaStripSnapshot([ctx1, ctx2, ctx3]);
    expect(snap.partCount).toBe(1);

    const wireProtected: Message = { role: 'assistant', content: [imgPart2], toolCalls: [], native: nativeForContent([imgPart2]) };
    const stripped = stripMediaPartsBySnapshot([ctx2, wireProtected], snap);
    expect(stripped[0]).not.toBe(ctx2);
    expect(stripped[0]!.content[0]!.type).toBe('text');
    expect(stripped[0]!.native?.replay).toBeUndefined();
    expect(stripped[0]!.native?.facts).toEqual([nativeSearchFact]);
    expect(stripped[1]).toBe(wireProtected);
    expect(stripped[1]!.native?.replay).toBeDefined();
    expect(ctx2.native?.replay).toBeDefined();

    const audioPart: ContentPart = { type: 'audio_url', audioUrl: { url: 'https://cdn.example.com/clip.mp3' } };
    const audioMsg: Message = { role: 'assistant', content: [audioPart], toolCalls: [], native: nativeForContent([audioPart]) };
    const audioOut = omitUnsupportedAudio([audioMsg, wireProtected]);
    expect(audioOut[0]!.content[0]!.type).toBe('text');
    expect(audioOut[0]!.native?.replay).toBeUndefined();
    expect(audioOut[0]!.native?.facts).toEqual([nativeSearchFact]);
    expect(audioOut[1]).toBe(wireProtected);

    const makeImgMsg = (url: string, id: string): Message => {
      const part: ContentPart = { type: 'image_url', imageUrl: { url, id } };
      return { role: 'assistant', content: [part], toolCalls: [], native: nativeForContent([part]), responsesNativeOutput: { origin: 'o', items: [{ type: 'x' }] } };
    };
    const im1 = makeImgMsg('https://cdn.example.com/1.png', 'im1');
    const im2 = makeImgMsg('https://cdn.example.com/2.png', 'im2');
    const im3 = makeImgMsg('https://cdn.example.com/3.png', 'im3');
    const degraded = degradeOlderMediaParts([im1, im2, im3], 1);
    expect(degraded[0]).not.toBe(im1);
    expect(degraded[0]!.native?.replay).toBeUndefined();
    expect(degraded[0]!.native?.facts).toEqual([nativeSearchFact]);
    expect(degraded[0]!.responsesNativeOutput).toBeUndefined();
    expect(degraded[1]!.native?.replay).toBeUndefined();
    expect(degraded[1]!.native?.facts).toEqual([nativeSearchFact]);
    expect(degraded[2]).toBe(im3);
    expect(degraded[2]!.native?.replay).toBeDefined();

    const protectedSet = new Set<ContentPart>([im1.content[0]!]);
    const protectedDegrade = degradeOlderMediaParts([im1, im2], 0, undefined, protectedSet);
    expect(protectedDegrade[0]).toBe(im1);
    expect(protectedDegrade[0]!.native?.replay).toBeDefined();
    expect(protectedDegrade[1]!.native?.replay).toBeUndefined();

    const videoPart: ContentPart = { type: 'video_url', videoUrl: { url: 'https://cdn.example.com/v.mp4' } };
    const av1: Message = { role: 'assistant', content: [audioPart], toolCalls: [], native: nativeForContent([audioPart]) };
    const av2: Message = { role: 'assistant', content: [videoPart], toolCalls: [], native: nativeForContent([videoPart]) };
    const av3: Message = { role: 'assistant', content: [audioPart], toolCalls: [], native: nativeForContent([audioPart]) };
    const avOut = degradeOlderAudioVideoParts([av1, av2, av3], 1);
    expect(avOut[0]!.native?.replay).toBeUndefined();
    expect(avOut[0]!.native?.facts).toEqual([nativeSearchFact]);
    expect(avOut[1]!.native?.replay).toBeUndefined();
    expect(avOut[1]!.native?.facts).toEqual([nativeSearchFact]);
    expect(avOut[2]).toBe(av3);
    expect(avOut[2]!.native?.replay).toBeDefined();
  });

  it('AgentMediaResolverService.resolve poisoned media replacement clears replay and native output while preserving facts and clean messages', async () => {
    const ix = disposables.add(new TestInstantiationService());
    ix.stub(IFileService, {} as never);
    ix.stub(IBlobStore, {} as never);
    ix.stub(ITelemetryService, recordingTelemetry([]));
    const stateMaps = new Map<unknown, Map<unknown, unknown>>();
    ix.stub(IAgentStateService, {
      contributeState: () => ({ dispose() {} }),
      get: (key: unknown) => {
        if (!stateMaps.has(key)) stateMaps.set(key, new Map());
        return stateMaps.get(key)!;
      },
      set: (key: unknown, value: unknown) => {
        stateMaps.set(key, value as Map<unknown, unknown>);
      },
    } as never);
    const tempMedia = await createTempMediaStore();
    ix.stub(ISessionMediaStore, tempMedia.store);
    ix.stub(IFlagService, { enabled: () => false } as never);

    ix.set(IAgentMediaResolverService, new SyncDescriptor(AgentMediaResolverService));
    const resolver = ix.get(IAgentMediaResolverService);
    const poisonPart: ContentPart = { type: 'image_url', imageUrl: { url: 'https://cdn.example.com/poison.png' } };
    const cleanPart: ContentPart = { type: 'image_url', imageUrl: { url: 'https://cdn.example.com/clean.png' } };
    const poisonMsg: Message = {
      role: 'assistant',
      content: [poisonPart],
      toolCalls: [],
      native: nativeForContent([poisonPart]),
      responsesNativeOutput: { origin: 'o', items: [{ type: 'image_generation_call', id: 'ig_p' }] },
    };
    const cleanMsg: Message = { role: 'assistant', content: [cleanPart], toolCalls: [], native: nativeForContent([cleanPart]) };
    const fakeRequester: ModelRequester = {
      model: makeModel(),
      request: () => {
        throw new Error('media resolve should not call model requester');
      },
    };

    const out = await resolver.resolve(
      [poisonMsg, cleanMsg],
      fakeRequester,
      undefined,
      undefined,
      new Set(['https://cdn.example.com/poison.png']),
    );
    expect(out[0]).not.toBe(poisonMsg);
    expect(out[0]!.content[0]!.type).toBe('text');
    expect(out[0]!.native?.replay).toBeUndefined();
    expect(out[0]!.native?.facts).toEqual([nativeSearchFact]);
    expect(out[0]!.responsesNativeOutput).toBeUndefined();
    expect(poisonMsg.native?.replay).toBeDefined();
    expect(out[1]).toBe(cleanMsg);
    expect(out[1]!.native?.replay).toBeDefined();
  });

  it('memoryHandoffMessages and projectCurrentMemory strip native replay and responsesNativeOutput from rewritten MemoryWrite calls', () => {
    const writeArgs = JSON.stringify({ action: 'update', id: 'm_1', body: 'sensitive full memory body' });
    const a1: ContextMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: 'writing memory' }],
      toolCalls: [{ type: 'function', id: 'tc_mem_1', name: 'MemoryWrite', arguments: writeArgs }],
      native: nativeForContent([{ type: 'text', text: 'writing memory' }]),
      responsesNativeOutput: { origin: 'o', items: [{ type: 'function_call', call_id: 'tc_mem_1', name: 'MemoryWrite', arguments: writeArgs }] },
    };
    const t1: ContextMessage = {
      role: 'tool',
      toolCallId: 'tc_mem_1',
      content: [{ type: 'text', text: JSON.stringify([{ id: 'm_1', revision: 'r2', scope: { kind: 'global' } }]) }],
      toolCalls: [],
    };

    const handoff = memoryHandoffMessages([a1, t1]);
    const handoffA = handoff[0]!;
    expect(handoffA.toolCalls[0]!.name).toBe('MemoryWrite');
    expect(handoffA.toolCalls[0]!.arguments).toContain('memory_content_omitted');
    expect(handoffA.toolCalls[0]!.arguments).not.toContain('sensitive full memory body');
    expect(handoffA.native?.replay).toBeUndefined();
    expect(handoffA.native?.facts).toEqual([nativeSearchFact]);
    expect(handoffA.responsesNativeOutput).toBeUndefined();

    const view: MemoryProjectionView = { generation: '1', entries: [], scopes: [{ kind: 'global' }] };
    const current = projectCurrentMemory([a1, t1], view);
    const currentA = current[0]!;
    expect(currentA.toolCalls[0]!.arguments).toContain('memory_content_omitted');
    expect(currentA.toolCalls[0]!.arguments).not.toContain('sensitive full memory body');
    expect(currentA.native?.replay).toBeUndefined();
    expect(currentA.native?.facts).toEqual([nativeSearchFact]);
    expect(currentA.responsesNativeOutput).toBeUndefined();

    const nonWriteAssistant: ContextMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: 'ordinary text' }],
      toolCalls: [{ type: 'function', id: 'tc_bash_1', name: 'Bash', arguments: '{"command":"ls"}' }],
      native: nativeForContent([{ type: 'text', text: 'ordinary text' }]),
    };
    const handoffNonWrite = memoryHandoffMessages([nonWriteAssistant]);
    expect(handoffNonWrite[0]).toBe(nonWriteAssistant);
    expect(handoffNonWrite[0]!.native?.replay).toBeDefined();

    expect(a1.native?.replay).toBeDefined();
    expect(a1.responsesNativeOutput).toBeDefined();
    expect(a1.toolCalls[0]!.arguments).toBe(writeArgs);
  });
});

describe('R1 slice B native admission and replay item cache boundaries', () => {
  it('admits native MCP descriptors through admitNativeToolDescriptor with exact, case-insensitive, glob and allowList rules', () => {
    const mcpSlot: import('@kiki/protocol').NativeToolSlot = [
      { type: 'mcp', server_label: 'fileserver', server_url: 'https://example.test/mcp' } as import('@kiki/protocol').NativeToolDeclaration,
    ];
    const mcpDesc = findDescriptor('openai_responses', mcpSlot, (d) => d.category === 'mcp');

    const deniedByExact = createPolicyEnv({ sessionDisabledTools: ['fileserver'] }).policy;
    expect(deniedByExact.admitNativeToolDescriptor?.(mcpDesc)).toBeUndefined();
    expect(deniedByExact.isNativeToolAllowed(mcpDesc)).toBe(false);

    const deniedPlan = resolveToolPlan({
      protocol: 'openai_responses',
      modelNativeTools: { openai_responses: mcpSlot },
      localTools: [],
      admitNativeToolDescriptor: (d) => deniedByExact.admitNativeToolDescriptor?.(d),
    });
    expect(deniedPlan.nativePlan).toBeUndefined();

    expect(createPolicyEnv({ sessionDisabledTools: ['FILESERVER'] }).policy.admitNativeToolDescriptor?.(mcpDesc)).toBeUndefined();
    expect(createPolicyEnv({ sessionDisabledTools: ['file*'] }).policy.admitNativeToolDescriptor?.(mcpDesc)).toBeUndefined();
    expect(createPolicyEnv({ profile: { disallowedTools: ['mcp__fileserver__*', 'fileserver'] } }).policy.admitNativeToolDescriptor?.(mcpDesc)).toBeUndefined();

    expect(createPolicyEnv({ sessionDisabledTools: ['file'] }).policy.admitNativeToolDescriptor?.(mcpDesc)).toBe(mcpDesc);
    expect(createPolicyEnv({ sessionDisabledTools: ['fileserver-extra'] }).policy.admitNativeToolDescriptor?.(mcpDesc)).toBe(mcpDesc);

    const allowListEnv = createPolicyEnv({ profile: { activeToolNames: ['fileserver'] } });
    expect(allowListEnv.policy.admitNativeToolDescriptor?.(mcpDesc)).toBe(mcpDesc);
    const allowedPlan = resolveToolPlan({
      protocol: 'openai_responses',
      modelNativeTools: { openai_responses: mcpSlot },
      localTools: [],
      admitNativeToolDescriptor: (d) => allowListEnv.policy.admitNativeToolDescriptor?.(d),
    });
    expect(allowedPlan.nativePlan?.descriptors).toEqual([mcpDesc]);

    const wrongAllowList = createPolicyEnv({ profile: { activeToolNames: ['mcp__other__*'] } });
    expect(wrongAllowList.policy.admitNativeToolDescriptor?.(mcpDesc)).toBeUndefined();
  });

  it('fails verifyEnvelopePrefix and cache inheritance scope only when replay items or active ToolPlan digest change', () => {
    const content: ContentPart[] = [{ type: 'text', text: 'gemini answer' }];
    const replayItem = { thought: true, text: 'reasoning', thoughtSignature: 'sig-r1-original' };
    const base: Message = {
      role: 'assistant',
      content,
      toolCalls: [],
      native: {
        facts: [],
        replay: {
          protocol: 'google-genai',
          origin: 'origin-gemini-r1',
          contentDigest: computeNativeContentDigest({ content, toolCalls: [] }),
          items: [replayItem],
        },
      },
    };
    const itemMutated: Message = {
      ...base,
      native: {
        facts: [],
        replay: {
          ...base.native!.replay!,
          items: [{ ...replayItem, thoughtSignature: 'sig-r1-tampered' }],
        },
      },
    };
    const scope = {
      sessionId: 's-env-r1', agentId: 'main', windowEpoch: 0, modelAlias: 'm', modelId: 'm', modelName: 'm',
      protocol: 'google-genai' as const, providerName: 'p', endpointPresent: false, endpointKey: 'e',
      toolOverrideKey: 't', activeToolPolicyKey: 'plan-digest-1', principalKey: 'pk',
    };
    const envelope: TurnCacheEnvelope = {
      id: 'env-r1',
      scope,
      turnId: 1,
      step: 1,
      turnKey: 'turn-1',
      systemPrompt: 'sys',
      anchorApplied: false,
      tools: [],
      thinkingEffort: 'off',
      maxContextTokens: 200_000,
      pluginProjectionStrategy: 'passthrough',
      unmarkedOpaquePolicy: 'retain',
      requestIdentityPolicy: { preset: 'none' } as TurnCacheEnvelope['requestIdentityPolicy'],
      prefixMessageCount: 1,
      prefixFingerprints: [fingerprintCanonicalMessage(base)],
      responseFingerprint: 'resp-fp',
      transportGeneration: 0,
      settledAt: 0,
    };

    expect(verifyEnvelopePrefix(envelope, [base]).inputPrefixMatched).toBe(true);
    expect(verifyEnvelopePrefix(envelope, [itemMutated]).inputPrefixMatched).toBe(false);
    expect(itemMutated.native?.replay?.origin).toBe(base.native?.replay?.origin);
    expect(itemMutated.native?.replay?.contentDigest).toBe(base.native?.replay?.contentDigest);
    expect(matchesTurnCacheEnvelopeScope(envelope, scope)).toEqual({ ok: true });
    expect(matchesTurnCacheEnvelopeScope(envelope, { ...scope, activeToolPolicyKey: 'plan-digest-2' })).toEqual({
      ok: false,
      reason: 'tool_policy_changed',
    });
  });

  describe('shipped default profile native__* and remote MCP admission', () => {
    const shippedTools = (id: 'agent' | 'general' | 'explore'): readonly string[] => {
      const template = SHIPPED_AGENT_PROFILE_TEMPLATES.find((entry) => entry.id === id);
      if (template === undefined) throw new Error(`missing shipped template ${id}`);
      const parsed = parseAgentFileText({ path: `builtin/${template.fileName}`, source: 'user', text: template.text });
      if (parsed.tools === undefined) throw new Error(`missing tools in shipped template ${id}`);
      return parsed.tools;
    };

    const responsesTools = {
      webSearch: findDescriptor('openai_responses', [{ type: 'web_search' }], (d) => d.rawType === 'web_search'),
      image: findDescriptor(
        'openai_responses',
        [{ wire: { type: 'image_generation' }, local_policy: 'exclusive_native' }],
        (d) => d.category === 'media',
      ),
      code: findDescriptor('openai_responses', [{ type: 'code_interpreter' }], (d) => d.category === 'code'),
      files: findDescriptor('openai_responses', [{ type: 'file_search' }], (d) => d.category === 'files'),
      mcpFileserver: findDescriptor(
        'openai_responses',
        [{ type: 'mcp', server_label: 'fileserver', server_url: 'https://example.test/mcp' }],
        (d) => d.category === 'mcp',
      ),
      custom: findDescriptor(
        'openai_responses',
        [{ wire: { type: 'vendor_custom_probe_v3' }, policy_name: 'VendorCustom' }],
        (d) => d.rawType === 'vendor_custom_probe_v3',
      ),
    };
    const anthropicFetch = findDescriptor(
      'anthropic',
      [{ type: 'web_fetch_20250910', name: 'web_fetch' }],
      (d) => d.rawType === 'web_fetch_20250910',
    );
    const anthropicMcp = findDescriptor(
      'anthropic',
      [{ type: 'mcp', server_label: 'docs', server_url: 'https://docs.example.test/mcp' }],
      (d) => d.category === 'mcp',
    );

    it('admits all native tool categories and exclusive_native image_generation on shipped agent.md while honoring native__* and MCP denies', () => {
      const agentTools = shippedTools('agent');
      expect(agentTools).toContain('native__*');
      expect(agentTools).toContain('mcp__*');
      expect(agentTools).not.toContain('*');
      expect(findInactiveToolPatterns(agentTools)).toEqual([]);

      const { policy } = createPolicyEnv({ profile: { activeToolNames: agentTools } });
      expect(policy.admitNativeToolDescriptor(responsesTools.webSearch)).toBe(responsesTools.webSearch);
      expect(policy.admitNativeToolDescriptor(responsesTools.image)).toBe(responsesTools.image);
      expect(policy.admitNativeToolDescriptor(responsesTools.code)).toBe(responsesTools.code);
      expect(policy.admitNativeToolDescriptor(responsesTools.files)).toBe(responsesTools.files);
      expect(policy.admitNativeToolDescriptor(responsesTools.mcpFileserver)).toBe(responsesTools.mcpFileserver);
      expect(policy.admitNativeToolDescriptor(responsesTools.custom)).toBe(responsesTools.custom);
      expect(policy.admitNativeToolDescriptor(anthropicMcp)).toBe(anthropicMcp);

      const exclusivePlan = resolveToolPlan({
        protocol: 'openai_responses',
        modelNativeTools: {
          openai_responses: [{ wire: { type: 'image_generation' }, local_policy: 'exclusive_native' }],
        },
        localTools: [textTool('Read'), textTool('Skill'), textTool('WebSearch')],
        admitNativeToolDescriptor: (d) => policy.admitNativeToolDescriptor(d),
      });
      expect(exclusivePlan.localTools).toEqual([]);
      expect(exclusivePlan.nativePlan?.descriptors.map((d) => d.rawType)).toEqual(['image_generation']);

      const denyAllNative = createPolicyEnv({
        profile: { activeToolNames: agentTools, disallowedTools: ['native__*'] },
      }).policy;
      expect(denyAllNative.admitNativeToolDescriptor(responsesTools.webSearch)).toBeUndefined();
      expect(denyAllNative.admitNativeToolDescriptor(responsesTools.image)).toBeUndefined();
      expect(denyAllNative.admitNativeToolDescriptor(responsesTools.code)).toBeUndefined();
      expect(denyAllNative.admitNativeToolDescriptor(responsesTools.files)).toBeUndefined();
      expect(denyAllNative.admitNativeToolDescriptor(responsesTools.mcpFileserver)).toBeUndefined();
      expect(denyAllNative.admitNativeToolDescriptor(responsesTools.custom)).toBeUndefined();

      const denyImageOnly = createPolicyEnv({
        profile: { activeToolNames: agentTools, disallowedTools: ['NativeImage'] },
      }).policy;
      expect(denyImageOnly.admitNativeToolDescriptor(responsesTools.image)).toBeUndefined();
      expect(denyImageOnly.admitNativeToolDescriptor(responsesTools.code)).toBe(responsesTools.code);
      expect(denyImageOnly.admitNativeToolDescriptor(responsesTools.webSearch)).toBe(responsesTools.webSearch);

      expect(
        createPolicyEnv({ profile: { activeToolNames: agentTools, disallowedTools: ['mcp__*'] } })
          .policy.admitNativeToolDescriptor(responsesTools.mcpFileserver),
      ).toBeUndefined();
      expect(
        createPolicyEnv({ profile: { activeToolNames: agentTools, disallowedTools: ['mcp__fileserver__*'] } })
          .policy.admitNativeToolDescriptor(responsesTools.mcpFileserver),
      ).toBeUndefined();
      expect(
        createPolicyEnv({ profile: { activeToolNames: agentTools, disallowedTools: ['mcp__other__*'] } })
          .policy.admitNativeToolDescriptor(responsesTools.mcpFileserver),
      ).toBe(responsesTools.mcpFileserver);

      const shellGroupOff = createPolicyEnv({
        profile: { activeToolNames: agentTools, disabledToolGroups: ['shell'] },
      }).policy;
      expect(shellGroupOff.admitNativeToolDescriptor(responsesTools.code)).toBeUndefined();
      expect(shellGroupOff.admitNativeToolDescriptor(responsesTools.image)).toBe(responsesTools.image);

      const readonlyAgent = createPolicyEnv({
        profile: { activeToolNames: agentTools, executionRestriction: 'research-readonly' },
      }).policy;
      expect(readonlyAgent.admitNativeToolDescriptor(responsesTools.webSearch)).toBe(responsesTools.webSearch);
      expect(readonlyAgent.admitNativeToolDescriptor(responsesTools.image)).toBeUndefined();
      expect(readonlyAgent.admitNativeToolDescriptor(responsesTools.code)).toBeUndefined();
      expect(readonlyAgent.admitNativeToolDescriptor(responsesTools.files)).toBeUndefined();
      expect(readonlyAgent.admitNativeToolDescriptor(responsesTools.mcpFileserver)).toBeUndefined();
      expect(readonlyAgent.admitNativeToolDescriptor(responsesTools.custom)).toBeUndefined();

      const webOff = createPolicyEnv({
        profile: { activeToolNames: agentTools },
        webAllowed: false,
      }).policy;
      expect(webOff.admitNativeToolDescriptor(responsesTools.webSearch)).toBeUndefined();
      expect(webOff.admitNativeToolDescriptor(responsesTools.image)).toBe(responsesTools.image);
    });

    it('admits non-MCP native tools on shipped general.md and GENERIC_SUBAGENT_PROFILE under default empty subagent allowedTools while denying remote MCP', () => {
      const generalTools = shippedTools('general');
      expect(generalTools).toContain('native__*');
      expect(generalTools).not.toContain('mcp__*');
      expect(generalTools).not.toContain('*');
      expect(findInactiveToolPatterns(generalTools)).toEqual([]);
      expect(GENERIC_SUBAGENT_PROFILE.tools).toContain('native__*');

      for (const tools of [generalTools, GENERIC_SUBAGENT_PROFILE.tools ?? []]) {
        const { policy } = createPolicyEnv({
          profile: { activeToolNames: tools },
          parentAgentId: 'main',
          agentId: 'sub-general',
          subagentAllowedTools: [],
        });
        expect(policy.admitNativeToolDescriptor(responsesTools.webSearch)).toBe(responsesTools.webSearch);
        expect(policy.admitNativeToolDescriptor(responsesTools.image)).toBe(responsesTools.image);
        expect(policy.admitNativeToolDescriptor(responsesTools.code)).toBe(responsesTools.code);
        expect(policy.admitNativeToolDescriptor(responsesTools.files)).toBe(responsesTools.files);
        expect(policy.admitNativeToolDescriptor(responsesTools.custom)).toBe(responsesTools.custom);
        expect(policy.admitNativeToolDescriptor(responsesTools.mcpFileserver)).toBeUndefined();
        expect(policy.admitNativeToolDescriptor(anthropicMcp)).toBeUndefined();
      }

      const restrictedSubagent = createPolicyEnv({
        profile: { activeToolNames: generalTools },
        parentAgentId: 'main',
        agentId: 'sub-general-restricted',
        subagentAllowedTools: ['WebSearch'],
      }).policy;
      expect(restrictedSubagent.admitNativeToolDescriptor(responsesTools.webSearch)).toBe(responsesTools.webSearch);
      expect(restrictedSubagent.admitNativeToolDescriptor(responsesTools.image)).toBeUndefined();
    });

    it('keeps shipped explore.md scoped to web search/fetch and denies image, code, files, remote MCP, and custom native tools', () => {
      const exploreTools = shippedTools('explore');
      expect(exploreTools).not.toContain('native__*');
      expect(exploreTools).not.toContain('mcp__*');
      expect(exploreTools).not.toContain('*');

      const { policy } = createPolicyEnv({
        profile: { activeToolNames: exploreTools },
        parentAgentId: 'main',
        agentId: 'sub-explore',
        subagentAllowedTools: [],
      });
      expect(policy.admitNativeToolDescriptor(responsesTools.webSearch)).toBe(responsesTools.webSearch);
      expect(policy.admitNativeToolDescriptor(anthropicFetch)).toBe(anthropicFetch);
      expect(policy.admitNativeToolDescriptor(responsesTools.image)).toBeUndefined();
      expect(policy.admitNativeToolDescriptor(responsesTools.code)).toBeUndefined();
      expect(policy.admitNativeToolDescriptor(responsesTools.files)).toBeUndefined();
      expect(policy.admitNativeToolDescriptor(responsesTools.mcpFileserver)).toBeUndefined();
      expect(policy.admitNativeToolDescriptor(responsesTools.custom)).toBeUndefined();
    });

    it('matches narrow mcp__<server>__* allowlists for remote MCP native tools without leaking across servers', () => {
      const fileserverOnly = createPolicyEnv({
        profile: { activeToolNames: ['mcp__fileserver__*'] },
      }).policy;
      expect(fileserverOnly.admitNativeToolDescriptor(responsesTools.mcpFileserver)).toBe(responsesTools.mcpFileserver);
      expect(fileserverOnly.admitNativeToolDescriptor(anthropicMcp)).toBeUndefined();
      expect(fileserverOnly.admitNativeToolDescriptor(responsesTools.image)).toBeUndefined();

      const otherOnly = createPolicyEnv({
        profile: { activeToolNames: ['mcp__other__*'] },
      }).policy;
      expect(otherOnly.admitNativeToolDescriptor(responsesTools.mcpFileserver)).toBeUndefined();
    });

    it('isolates remote MCP admission from native__*, local builtin names, and sibling-prefix mcp__<server>__* collisions', () => {
      const agentTools = shippedTools('agent');
      const generalTools = shippedTools('general');
      const exploreTools = shippedTools('explore');

      const mcpNativeDocs = findDescriptor(
        'openai_responses',
        [{ type: 'mcp', server_label: 'native__docs', server_url: 'https://example.test/mcp-native' }],
        (d) => d.category === 'mcp',
      );
      const mcpRead = findDescriptor(
        'openai_responses',
        [{ type: 'mcp', server_label: 'read', server_url: 'https://example.test/mcp-read' }],
        (d) => d.category === 'mcp',
      );
      const mcpWebSearch = findDescriptor(
        'openai_responses',
        [{ type: 'mcp', server_label: 'websearch', server_url: 'https://example.test/mcp-websearch' }],
        (d) => d.category === 'mcp',
      );
      const mcpOther = findDescriptor(
        'openai_responses',
        [{ type: 'mcp', server_label: 'other', server_url: 'https://example.test/mcp-other' }],
        (d) => d.category === 'mcp',
      );
      const mcpOtherDocs = findDescriptor(
        'openai_responses',
        [{ type: 'mcp', server_label: 'other__docs', server_url: 'https://example.test/mcp-other-docs' }],
        (d) => d.category === 'mcp',
      );
      const mcpPrefixedOtherDocs = findDescriptor(
        'openai_responses',
        [{ type: 'mcp', server_label: 'mcp__other__docs', server_url: 'https://example.test/mcp-prefixed-other-docs' }],
        (d) => d.category === 'mcp',
      );
      const mcpFileserverDocs = findDescriptor(
        'openai_responses',
        [{ type: 'mcp', server_label: 'fileserver__docs', server_url: 'https://example.test/mcp-fs-docs' }],
        (d) => d.category === 'mcp',
      );
      const mcpPrefixedFileserverDocs = findDescriptor(
        'openai_responses',
        [{ type: 'mcp', server_label: 'mcp__fileserver__docs', server_url: 'https://example.test/mcp-prefixed-fs-docs' }],
        (d) => d.category === 'mcp',
      );

      const nativeOnly = createPolicyEnv({ profile: { activeToolNames: ['native__*'] } }).policy;
      expect(nativeOnly.admitNativeToolDescriptor(mcpNativeDocs)).toBeUndefined();
      expect(nativeOnly.admitNativeToolDescriptor(mcpRead)).toBeUndefined();
      expect(nativeOnly.admitNativeToolDescriptor(mcpWebSearch)).toBeUndefined();
      expect(nativeOnly.admitNativeToolDescriptor(responsesTools.image)).toBe(responsesTools.image);

      const nativeOnlyPlan = resolveToolPlan({
        protocol: 'openai_responses',
        modelNativeTools: {
          openai_responses: [
            { type: 'mcp', server_label: 'native__docs', server_url: 'https://example.test/mcp-native' },
          ],
        },
        localTools: [],
        admitNativeToolDescriptor: (d) => nativeOnly.admitNativeToolDescriptor(d),
      });
      expect(nativeOnlyPlan.nativePlan).toBeUndefined();

      for (const tools of [generalTools, exploreTools]) {
        const subPolicy = createPolicyEnv({
          profile: { activeToolNames: tools },
          parentAgentId: 'main',
          agentId: 'sub-collision',
          subagentAllowedTools: [],
        }).policy;
        expect(subPolicy.admitNativeToolDescriptor(mcpNativeDocs)).toBeUndefined();
        expect(subPolicy.admitNativeToolDescriptor(mcpRead)).toBeUndefined();
        expect(subPolicy.admitNativeToolDescriptor(mcpWebSearch)).toBeUndefined();
      }

      const agentPolicy = createPolicyEnv({ profile: { activeToolNames: agentTools } }).policy;
      expect(agentPolicy.admitNativeToolDescriptor(mcpNativeDocs)).toBe(mcpNativeDocs);
      expect(agentPolicy.admitNativeToolDescriptor(mcpRead)).toBe(mcpRead);
      expect(agentPolicy.admitNativeToolDescriptor(mcpWebSearch)).toBe(mcpWebSearch);

      const otherAllow = createPolicyEnv({ profile: { activeToolNames: ['mcp__other__*'] } }).policy;
      expect(otherAllow.admitNativeToolDescriptor(mcpOther)).toBe(mcpOther);
      expect(otherAllow.admitNativeToolDescriptor(responsesTools.mcpFileserver)).toBeUndefined();
      expect(otherAllow.admitNativeToolDescriptor(mcpOtherDocs)).toBeUndefined();
      expect(otherAllow.admitNativeToolDescriptor(mcpPrefixedOtherDocs)).toBeUndefined();

      const fileserverAllow = createPolicyEnv({ profile: { activeToolNames: ['mcp__fileserver__*'] } }).policy;
      expect(fileserverAllow.admitNativeToolDescriptor(responsesTools.mcpFileserver)).toBe(responsesTools.mcpFileserver);
      expect(fileserverAllow.admitNativeToolDescriptor(mcpOther)).toBeUndefined();
      expect(fileserverAllow.admitNativeToolDescriptor(mcpFileserverDocs)).toBeUndefined();
      expect(fileserverAllow.admitNativeToolDescriptor(mcpPrefixedFileserverDocs)).toBeUndefined();

      const singleToolAllow = createPolicyEnv({ profile: { activeToolNames: ['mcp__other__docs'] } }).policy;
      expect(singleToolAllow.admitNativeToolDescriptor(mcpPrefixedOtherDocs)).toBeUndefined();
      expect(singleToolAllow.admitNativeToolDescriptor(mcpOtherDocs)).toBeUndefined();

      const exactOtherDocsAllow = createPolicyEnv({ profile: { activeToolNames: ['mcp__other__docs__*'] } }).policy;
      expect(exactOtherDocsAllow.admitNativeToolDescriptor(mcpOtherDocs)).toBe(mcpOtherDocs);
      expect(exactOtherDocsAllow.admitNativeToolDescriptor(mcpOther)).toBeUndefined();
      expect(exactOtherDocsAllow.admitNativeToolDescriptor(mcpPrefixedOtherDocs)).toBeUndefined();

      const denyOtherOnly = createPolicyEnv({
        profile: { activeToolNames: agentTools, disallowedTools: ['mcp__other__*'] },
      }).policy;
      expect(denyOtherOnly.admitNativeToolDescriptor(mcpOther)).toBeUndefined();
      expect(denyOtherOnly.admitNativeToolDescriptor(mcpOtherDocs)).toBe(mcpOtherDocs);
      expect(denyOtherOnly.admitNativeToolDescriptor(mcpPrefixedOtherDocs)).toBe(mcpPrefixedOtherDocs);
      expect(denyOtherOnly.admitNativeToolDescriptor(responsesTools.mcpFileserver)).toBe(responsesTools.mcpFileserver);

      const denyAllMcp = createPolicyEnv({
        profile: { activeToolNames: agentTools, disallowedTools: ['mcp__*'] },
      }).policy;
      expect(denyAllMcp.admitNativeToolDescriptor(mcpOther)).toBeUndefined();
      expect(denyAllMcp.admitNativeToolDescriptor(mcpOtherDocs)).toBeUndefined();
      expect(denyAllMcp.admitNativeToolDescriptor(mcpPrefixedOtherDocs)).toBeUndefined();

      const exactDeniedLabels = ['fileserver', 'native__docs', 'mcp__other__docs'];
      const denyVariants = [
        createPolicyEnv({ profile: { activeToolNames: agentTools }, globalTools: { disabled: exactDeniedLabels } }).policy,
        createPolicyEnv({ profile: { activeToolNames: agentTools }, sessionDisabledTools: exactDeniedLabels }).policy,
        createPolicyEnv({ profile: { activeToolNames: agentTools }, workspaceDisabledTools: exactDeniedLabels }).policy,
        createPolicyEnv({ profile: { activeToolNames: agentTools, disallowedTools: exactDeniedLabels } }).policy,
      ];
      for (const policy of denyVariants) {
        expect(policy.admitNativeToolDescriptor(responsesTools.mcpFileserver)).toBeUndefined();
        expect(policy.admitNativeToolDescriptor(mcpNativeDocs)).toBeUndefined();
        expect(policy.admitNativeToolDescriptor(mcpPrefixedOtherDocs)).toBeUndefined();
        expect(policy.admitNativeToolDescriptor(mcpOther)).toBe(mcpOther);
        expect(policy.admitNativeToolDescriptor(mcpOtherDocs)).toBe(mcpOtherDocs);
      }

      const exactDeniedPlan = resolveToolPlan({
        protocol: 'openai_responses',
        modelNativeTools: {
          openai_responses: [
            { type: 'mcp', server_label: 'fileserver', server_url: 'https://example.test/mcp-fs' },
            { type: 'mcp', server_label: 'native__docs', server_url: 'https://example.test/mcp-native' },
            { type: 'mcp', server_label: 'mcp__other__docs', server_url: 'https://example.test/mcp-prefixed' },
            { type: 'mcp', server_label: 'other', server_url: 'https://example.test/mcp-other' },
          ],
        },
        localTools: [],
        admitNativeToolDescriptor: (d) => denyVariants[0]!.admitNativeToolDescriptor(d),
      });
      expect(exactDeniedPlan.nativePlan?.descriptors.map((d) => d.mcpServerLabel)).toEqual(['other']);
    });

    it('prevents versioned native protocol names in allowlists from granting same-named MCP servers while preserving explicit mcp__<server>__* grants', () => {
      const agentTools = shippedTools('agent');
      const mixedAnthropicSlot: import('@kiki/protocol').NativeToolSlot = [
        { type: 'web_search_20250305', name: 'web_search' },
        { type: 'mcp_toolset', mcp_server_name: 'web_search_20250305' },
        { type: 'mcp_toolset', mcp_server_name: 'web_fetch_20250910' },
      ];

      const versionedSearchOnly = createPolicyEnv({
        profile: { activeToolNames: agentTools },
        globalTools: { enabled: ['web_search_20250305'] },
      }).policy;
      const versionedPlan = resolveToolPlan({
        protocol: 'anthropic',
        modelNativeTools: { anthropic: mixedAnthropicSlot },
        localTools: [],
        admitNativeToolDescriptor: (d) => versionedSearchOnly.admitNativeToolDescriptor(d),
      });
      expect(versionedPlan.nativePlan?.descriptors.map((d) => d.rawType)).toEqual(['web_search_20250305']);

      const versionedFetchOnly = createPolicyEnv({
        profile: { activeToolNames: ['web_fetch_20250910'] },
      }).policy;
      const mcpFetchToolset = findDescriptor(
        'anthropic',
        [{ type: 'mcp_toolset', mcp_server_name: 'web_fetch_20250910' }],
        (d) => d.rawType === 'mcp_toolset',
      );
      expect(versionedFetchOnly.admitNativeToolDescriptor(mcpFetchToolset)).toBeUndefined();

      const explicitScopedMcp = createPolicyEnv({
        profile: { activeToolNames: agentTools },
        globalTools: { enabled: ['mcp__web_search_20250305__*'] },
      }).policy;
      const explicitScopedPlan = resolveToolPlan({
        protocol: 'anthropic',
        modelNativeTools: { anthropic: mixedAnthropicSlot },
        localTools: [],
        admitNativeToolDescriptor: (d) => explicitScopedMcp.admitNativeToolDescriptor(d),
      });
      expect(explicitScopedPlan.nativePlan?.descriptors.map((d) => d.rawType)).toEqual(['mcp_toolset']);
      expect(explicitScopedPlan.nativePlan?.descriptors.map((d) => d.mcpServerLabel)).toEqual(['web_search_20250305']);

      const nonCollidingExactLabel = createPolicyEnv({
        profile: { activeToolNames: ['fileserver'] },
      }).policy;
      expect(nonCollidingExactLabel.admitNativeToolDescriptor(responsesTools.mcpFileserver)).toBe(responsesTools.mcpFileserver);
    });

    it('classifies Anthropic mcp and mcp_toolset before web/code name checks while keeping web_search_20250305 on research-readonly', () => {
      const agentTools = shippedTools('agent');
      const generalTools = shippedTools('general');
      const exploreTools = shippedTools('explore');

      const anthropicMcpWebSearch = findDescriptor(
        'anthropic',
        [{ type: 'mcp', server_label: 'web_search', server_url: 'https://mcp.example.test/web' }],
        (d) => d.rawType === 'mcp',
      );
      expect(anthropicMcpWebSearch.category).toBe('mcp');
      expect(anthropicMcpWebSearch.categories).toEqual(['mcp']);
      expect(anthropicMcpWebSearch.mcpServerLabel).toBe('web_search');

      const anthropicMcpToolset = findDescriptor(
        'anthropic',
        [{ type: 'mcp_toolset', mcp_server_name: 'documents' }],
        (d) => d.rawType === 'mcp_toolset',
      );
      expect(anthropicMcpToolset.category).toBe('mcp');
      expect(anthropicMcpToolset.categories).toEqual(['mcp']);
      expect(anthropicMcpToolset.mcpServerLabel).toBe('documents');

      const anthropicGenuineWebSearch = findDescriptor(
        'anthropic',
        [{ type: 'web_search_20250305', name: 'web_search' }],
        (d) => d.rawType === 'web_search_20250305',
      );
      expect(anthropicGenuineWebSearch.category).toBe('web');
      expect(anthropicGenuineWebSearch.mcpServerLabel).toBeUndefined();

      const readonlyAgent = createPolicyEnv({
        profile: { activeToolNames: agentTools, executionRestriction: 'research-readonly' },
      }).policy;
      expect(readonlyAgent.admitNativeToolDescriptor(anthropicMcpWebSearch)).toBeUndefined();
      expect(readonlyAgent.admitNativeToolDescriptor(anthropicMcpToolset)).toBeUndefined();
      expect(readonlyAgent.admitNativeToolDescriptor(anthropicGenuineWebSearch)).toBe(anthropicGenuineWebSearch);

      const nativeOnly = createPolicyEnv({ profile: { activeToolNames: ['native__*'] } }).policy;
      expect(nativeOnly.admitNativeToolDescriptor(anthropicMcpWebSearch)).toBeUndefined();
      expect(nativeOnly.admitNativeToolDescriptor(anthropicMcpToolset)).toBeUndefined();
      expect(nativeOnly.admitNativeToolDescriptor(anthropicGenuineWebSearch)).toBe(anthropicGenuineWebSearch);

      for (const tools of [generalTools, exploreTools]) {
        const policy = createPolicyEnv({
          profile: { activeToolNames: tools },
          parentAgentId: 'main',
          agentId: 'sub-anthropic-mcp',
          subagentAllowedTools: [],
        }).policy;
        expect(policy.admitNativeToolDescriptor(anthropicMcpWebSearch)).toBeUndefined();
        expect(policy.admitNativeToolDescriptor(anthropicMcpToolset)).toBeUndefined();
        expect(policy.admitNativeToolDescriptor(anthropicGenuineWebSearch)).toBe(anthropicGenuineWebSearch);
      }

      const agentDenyMcp = createPolicyEnv({
        profile: { activeToolNames: agentTools, disallowedTools: ['mcp__*'] },
      }).policy;
      expect(agentDenyMcp.admitNativeToolDescriptor(anthropicMcpWebSearch)).toBeUndefined();
      expect(agentDenyMcp.admitNativeToolDescriptor(anthropicMcpToolset)).toBeUndefined();
      expect(agentDenyMcp.admitNativeToolDescriptor(anthropicGenuineWebSearch)).toBe(anthropicGenuineWebSearch);

      const agentPolicy = createPolicyEnv({ profile: { activeToolNames: agentTools } }).policy;
      expect(agentPolicy.admitNativeToolDescriptor(anthropicMcpWebSearch)).toBe(anthropicMcpWebSearch);
      expect(agentPolicy.admitNativeToolDescriptor(anthropicMcpToolset)).toBe(anthropicMcpToolset);

      const docsOnly = createPolicyEnv({ profile: { activeToolNames: ['mcp__documents__*'] } }).policy;
      expect(docsOnly.admitNativeToolDescriptor(anthropicMcpToolset)).toBe(anthropicMcpToolset);
      expect(docsOnly.admitNativeToolDescriptor(anthropicMcpWebSearch)).toBeUndefined();

      const agentDenyDocs = createPolicyEnv({
        profile: { activeToolNames: agentTools, disallowedTools: ['mcp__documents__*'] },
      }).policy;
      expect(agentDenyDocs.admitNativeToolDescriptor(anthropicMcpToolset)).toBeUndefined();
      expect(agentDenyDocs.admitNativeToolDescriptor(anthropicMcpWebSearch)).toBe(anthropicMcpWebSearch);

      const toolsetPlan = resolveToolPlan({
        protocol: 'anthropic',
        modelNativeTools: {
          anthropic: [
            { type: 'mcp', server_label: 'web_search', server_url: 'https://mcp.example.test/web' },
            { type: 'mcp_toolset', mcp_server_name: 'documents' },
            { type: 'web_search_20250305', name: 'web_search' },
          ],
        },
        localTools: [],
        admitNativeToolDescriptor: (d) => readonlyAgent.admitNativeToolDescriptor(d),
      });
      expect(toolsetPlan.nativePlan?.descriptors.map((d) => d.rawType)).toEqual(['web_search_20250305']);
    });
  });
});
