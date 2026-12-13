import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DisposableStore, toDisposable, type IDisposable } from '#/_base/di/lifecycle';
import { createServices, type ServiceRegistration, type TestInstantiationService } from '#/_base/di/test';
import { OrderedHookSlot } from '#/hooks';
import { IEventBus } from '#/app/event/eventBus';
import type { Event2, Event2Class } from '#/app/event/event2';
import { IFlagService } from '#/app/flag/flag';
import type { ModelCapability } from '#/kosong/contract/capability';
import type { ToolCall } from '#/kosong/contract/message';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import { ContextSpliced } from '#/agent/contextMemory/contextEvents';
import { computeUndoCut, type UndoCut } from '#/agent/contextMemory/contextOps';
import type { ContextMessage } from '#/agent/contextMemory/types';
import type { MessageDelivery } from '#/agent/contextMemory/messageDelivery';
import type { LoopRecordedEvent } from '#/agent/contextMemory/loopEventFold';
import { IAgentContextInjectorService } from '#/agent/contextInjector/contextInjector';
import { AgentContextInjectorService } from '#/agent/contextInjector/contextInjectorService';
import { capabilitySourceMessage } from '#/agent/contextInjector/capabilityDelta';
import { CompactionCompleted } from '#/agent/fullCompaction/compactionOps';
import {
  IAgentLoopService,
  type AfterStepContext,
  type BeforeStepContext,
  type EnqueueReceipt,
  type LoopRunResult,
  type StepEnqueueOptions,
  type Turn,
} from '#/agent/loop/loop';
import { TurnStarted } from '#/agent/loop/turnEvents';
import type { StepRequest } from '#/agent/loop/stepRequest';
import { IAgentProfileService, type ProfileModelContext } from '#/agent/profile/profile';
import { IConfigService } from '#/app/config/config';
import { ISessionToolPolicy } from '#/session/sessionToolPolicy/sessionToolPolicy';
import { ISessionToolPolicyGate } from '#/session/sessionToolPolicyGate/sessionToolPolicyGate';
import { AgentToolPolicyService } from '#/agent/toolPolicy/toolPolicyService';
import { IAgentToolPolicyService } from '#/agent/toolPolicy/toolPolicy';
import { IAgentScopeContext, makeAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IAgentSystemReminderService } from '#/agent/systemReminder/systemReminder';
import { AgentSystemReminderService } from '#/agent/systemReminder/systemReminderService';
import type {
  ExecutableTool,
  ToolDisclosure,
  ToolExecution,
} from '#/tool/toolContract';
import { IAgentToolExecutorService, type ToolExecutionResult } from '#/agent/toolExecutor/toolExecutor';
import { AgentToolExecutorService } from '#/agent/toolExecutor/toolExecutorService';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { AgentToolRegistryService } from '#/agent/toolRegistry/toolRegistryService';
import { DEFERRED_TOOLS_ANNOUNCEMENT_MAX_CHARS_ENV, DYNAMIC_TOOL_SCHEMA_VARIANT, LOADABLE_TOOLS_VARIANT } from '#/agent/toolSelect/dynamicTools';
import { TOOL_SELECT_FLAG_ID } from '#/agent/toolSelect/flag';
import { IAgentToolSelectService, CALL_TOOL_NAME, SELECT_TOOLS_TOOL_NAME } from '#/agent/toolSelect/toolSelect';
import { IAgentToolSelectAnnouncementsService } from '#/agent/toolSelect/toolSelectAnnouncements';
import { AgentToolSelectAnnouncementsService } from '#/agent/toolSelect/toolSelectAnnouncementsService';
import { IAgentToolSelectSchemasService } from '#/agent/toolSelect/toolSelectSchemas';
import { AgentToolSelectSchemasService } from '#/agent/toolSelect/toolSelectSchemasService';
import { AgentToolSelectService } from '#/agent/toolSelect/toolSelectService';
import { SelectToolsTool } from '#/agent/tools/select-tools/selectToolsTool';
import { CallTool } from '#/agent/tools/select-tools/callTool';
import { ITelemetryService } from '#/app/telemetry/telemetry';
import { IWireService } from '#/wire/wire';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { registerLogServices } from '../../_base/log/stubs';
import { recordingTelemetry } from '../../app/telemetry/stubs';
import { registerStateServices } from '../../state/stubs';
import { stubToolExecutor, stubWire } from '../loop/stubs';
import { registerToolResultTruncationServices } from '../toolResultTruncation/stubs';

const MCP_ALPHA = 'mcp__srv__alpha';
const MCP_BETA = 'mcp__srv__beta';
const MCP_GAMMA = 'mcp__srv__gamma';
const MCP_GONE = 'mcp__srv__gone';
const USER_DEFERRED = 'dashboard_create';
const USER_INLINE = 'echo_inline';
const REQUIRED_PAYLOAD_PARAMETERS = {
  type: 'object',
  required: ['payload'],
  properties: { payload: { type: 'string' } },
  additionalProperties: false,
};

let disposables: DisposableStore;
let capabilities: ModelCapability;
let flagEnabled: boolean;
let activeToolNames: ReadonlySet<string> | undefined;
let disclosureToolActive: boolean;
let providerType: string;
let policyChecks = 0;

beforeEach(() => {
  policyChecks = 0;
  disposables = new DisposableStore();
  capabilities = makeCapabilities({ tool_use: true, dynamically_loaded_tools: true });
  flagEnabled = false;
  activeToolNames = undefined;
  disclosureToolActive = true;
  providerType = 'openai';
});

afterEach(() => disposables.dispose());

function makeCapabilities(overrides: {
  readonly tool_use?: boolean;
  readonly dynamically_loaded_tools?: boolean;
} = {}): ModelCapability {
  return {
    image_in: false,
    video_in: false,
    audio_in: false,
    thinking: false,
    tool_use: overrides.tool_use ?? false,
    max_context_tokens: 128_000,
    dynamically_loaded_tools: overrides.dynamically_loaded_tools,
  };
}

function modelContext(): ProfileModelContext {
  return {
    modelAlias: 'fixture', modelCapabilities: capabilities, thinkingLevel: 'off',
    maxOutputSize: undefined, alwaysThinking: undefined, reservedContextSize: undefined,
    compactionTriggerRatio: undefined, compactionMaxAttempts: undefined,
    compactionSoftContextSize: undefined,
  };
}

function toolCall(id: string, name: string, args: unknown = {}): ToolCall {
  return { type: 'function', id, name, arguments: JSON.stringify(args) };
}

function userMessage(text: string): ContextMessage {
  return { role: 'user', content: [{ type: 'text', text }], toolCalls: [] };
}

function schemaMessage(...names: string[]): ContextMessage {
  return {
    role: 'system',
    content: [],
    toolCalls: [],
    tools: names.map((name) => ({
      name,
      description: `${name} desc`,
      parameters: { type: 'object', additionalProperties: true },
    })),
    origin: { kind: 'injection', variant: DYNAMIC_TOOL_SCHEMA_VARIANT },
  };
}

class StubMcpTool implements ExecutableTool<Record<string, unknown>> {
  readonly foregroundPolicy = 'instant' as const;
  readonly description: string;
  calls = 0;
  readonly parameters: Record<string, unknown>;

  constructor(
    readonly name: string,
    private readonly output: string = 'mcp ok',
    parameters?: Record<string, unknown>,
  ) {
    this.description = `${name} desc`;
    this.parameters = parameters ?? {
      type: 'object',
      additionalProperties: true,
    };
  }

  resolveExecution(): ToolExecution {
    return {
      approvalRule: this.name,
      execute: async () => {
        this.calls += 1;
        return { output: this.output };
      },
    };
  }
}

class EchoTool implements ExecutableTool<Record<string, unknown>> {
  readonly foregroundPolicy = 'instant' as const;
  readonly description = 'Echo input text.';
  readonly parameters: Record<string, unknown> = { type: 'object', additionalProperties: true };
  calls = 0;

  constructor(readonly name = 'Echo') {}

  resolveExecution(): ToolExecution {
    return {
      approvalRule: this.name,
      execute: async () => {
        this.calls += 1;
        return { output: 'echo ok' };
      },
    };
  }
}

class RecordingEventBus implements IEventBus {
  readonly _serviceBrand = undefined;
  private readonly typedHandlers = new Map<string, Array<(event: Event2) => void>>();
  private readonly allHandlers: Array<(event: Event2) => void> = [];
  readonly published: Event2[] = [];

  publish(event: Event2): void {
    this.published.push(event);
    for (const handler of this.allHandlers) handler(event);
    for (const handler of this.typedHandlers.get(event.type) ?? []) handler(event);
  }

  subscribe(
    typeOrHandler: string | Event2Class | ((event: Event2) => void),
    maybeHandler?: (event: Event2) => void,
  ) {
    if (typeof typeOrHandler === 'function' && !('type' in typeOrHandler)) {
      const handler = typeOrHandler as (event: Event2) => void;
      this.allHandlers.push(handler);
      return toDisposable(() => {
        const index = this.allHandlers.indexOf(handler);
        if (index >= 0) this.allHandlers.splice(index, 1);
      });
    }
    const type = typeof typeOrHandler === 'string' ? typeOrHandler : (typeOrHandler as Event2Class).type;
    const list = this.typedHandlers.get(type) ?? [];
    const handler = maybeHandler!;
    list.push(handler);
    this.typedHandlers.set(type, list);
    return toDisposable(() => {
      const index = list.indexOf(handler);
      if (index >= 0) list.splice(index, 1);
    });
  }
}

class FakeLoopService implements IAgentLoopService {
  readonly _serviceBrand = undefined;

  readonly hooks: IAgentLoopService['hooks'] = {
    onWillBeginStep: new OrderedHookSlot<BeforeStepContext>(),
    onDidAppendToolResult: new OrderedHookSlot(),
    onDidFinishStep: new OrderedHookSlot<AfterStepContext>(),
  };

  cancelFromUser(): void {}

  async recoverPersistence(): Promise<boolean> { return true; }

  enqueue(_request: StepRequest, _options?: StepEnqueueOptions): EnqueueReceipt {
    throw new Error('unused in this suite');
  }

  async run(): Promise<LoopRunResult> {
    throw new Error('unused in this suite');
  }

  status() {
    return { state: 'idle' as const, pendingTurnIds: [], hasPendingRequests: false };
  }

  cancel(_turnId?: number, _reason?: unknown): boolean {
    throw new Error('unused in this suite');
  }

  tryAcquireQuiescence(): IDisposable | undefined {
    return toDisposable(() => {});
  }

  atStepBoundary(run: (boundary: import('#/agent/loop/loop').StepBoundary | undefined) => Promise<void>): Promise<void> {
    return run(undefined);
  }

  hasPendingRequests(): boolean {
    return false;
  }

  async settled(): Promise<void> {}

  registerLoopErrorHandler(): IDisposable {
    throw new Error('unused in this suite');
  }
}

class FakeContextMemory implements IAgentContextMemoryService {
  readonly _serviceBrand = undefined;
  readonly history: ContextMessage[] = [];
  readonly appended: ContextMessage[] = [];

  get(): readonly ContextMessage[] {
    return this.history;
  }

  append(...messages: readonly ContextMessage[]): void {
    this.appended.push(...messages);
  }

  appendObservable(message: ContextMessage): void {
    this.appended.push(message);
  }

  appendManaged(message: ContextMessage, _delivery: MessageDelivery): void {
    this.appended.push(message);
  }

  appendLoopEvent(_event: LoopRecordedEvent): void {
    throw new Error('unused in this suite');
  }

  publishTrailingRemoval(): boolean {
    return false;
  }

  readonly hooks: IAgentContextMemoryService['hooks'] = {
    onDidClear: { register: () => ({ dispose() {} }), delete: () => false, run: async () => {} },
  };

  clear(): Promise<void> {
    this.history.length = 0;
    this.appended.length = 0;
    return Promise.resolve();
  }

  undo(): UndoCut {
    throw new Error('unused in this suite');
  }

  async undoAndReplace(
    count: number,
    replacementPrompt: import('#/agent/prompt/promptService').PromptEnqueuedPayload,
  ): Promise<UndoCut> {
    const cut = computeUndoCut(this.history, count);
    if (cut.cutIndex >= 0 && cut.removedCount >= count) {
      this.history.splice(cut.cutIndex, this.history.length - cut.cutIndex, replacementPrompt.message);
    }
    return cut;
  }

  applyCompaction(): never {
    throw new Error('unused in this suite');
  }

  landAppended(): void {
    this.history.push(...this.appended);
    this.appended.length = 0;
  }

  landAnnouncement(content: string): void {
    this.history.push({
      role: 'user',
      content: [{ type: 'text', text: `<system-reminder>\n${content.trim()}\n</system-reminder>` }],
      toolCalls: [],
      origin: { kind: 'system_trigger', name: LOADABLE_TOOLS_VARIANT },
    });
  }
}

interface Harness {
  readonly ix: TestInstantiationService;
  readonly sut: IAgentToolSelectService;
  readonly registry: IAgentToolRegistryService;
  readonly contextMemory: FakeContextMemory;
  readonly loop: FakeLoopService;
  readonly eventBus: RecordingEventBus;
}

function registerSharedServices(
  reg: ServiceRegistration,
  contextMemory: FakeContextMemory,
  loop: FakeLoopService,
  eventBus: RecordingEventBus,
): void {
  registerStateServices(reg);
  reg.defineInstance(IEventBus, eventBus);
  reg.defineInstance(IAgentLoopService, loop);
  reg.defineInstance(IAgentContextMemoryService, contextMemory);
  reg.definePartialInstance(IAgentProfileService, {
    getModelCapabilities: () => capabilities,
    getRecipeModelSettings: () => undefined,
    getRuntimeRequester: () => ({ model: { protocol: 'openai', providerType } }) as ReturnType<IAgentProfileService['getRuntimeRequester']>,
    resolveModelContext: modelContext,
  });
  reg.definePartialInstance(IAgentToolPolicyService, {
    isToolActive: (name: string) => {
      policyChecks += 1;
      return activeToolNames === undefined || activeToolNames.has(name);
    },
    isToolActiveForDisclosure: () => disclosureToolActive,
  });
  reg.definePartialInstance(IFlagService, {
    enabled: (id: string) => (id === TOOL_SELECT_FLAG_ID ? flagEnabled : false),
  });
  reg.defineInstance(IWireService, stubWire());
  reg.defineInstance(IEventDispatcher, {
    _serviceBrand: undefined,
    hooks: { onDidRestore: new OrderedHookSlot() },
    dispatch: async (event: Event2) => {
      eventBus.publish(event);
    },
  } as unknown as IEventDispatcher);
  reg.define(IAgentContextInjectorService, AgentContextInjectorService);
  reg.define(IAgentToolRegistryService, AgentToolRegistryService);
  reg.define(IAgentToolSelectService, AgentToolSelectService);
  reg.define(IAgentToolSelectAnnouncementsService, AgentToolSelectAnnouncementsService);
  reg.define(IAgentToolSelectSchemasService, AgentToolSelectSchemasService);
  reg.define(IAgentSystemReminderService, AgentSystemReminderService);
  registerLogServices(reg);
}

function mountAnnouncements(ix: TestInstantiationService): void {
  ix.get(IAgentToolSelectAnnouncementsService);
  ix.get(IAgentToolSelectSchemasService);
}

function createHarness(configure?: (reg: ServiceRegistration) => void): Harness {
  const contextMemory = new FakeContextMemory();
  const loop = new FakeLoopService();
  const eventBus = new RecordingEventBus();
  const ix = createServices(disposables, {
    additionalServices: (reg) => {
      registerSharedServices(reg, contextMemory, loop, eventBus);
      reg.defineInstance(IAgentToolExecutorService, stubToolExecutor());
      configure?.(reg);
    },
    strict: true,
  });
  mountAnnouncements(ix);
  return {
    ix,
    sut: ix.get(IAgentToolSelectService),
    registry: ix.get(IAgentToolRegistryService),
    contextMemory,
    loop,
    eventBus,
  };
}

interface ExecutorHarness extends Harness {
  readonly executor: IAgentToolExecutorService;
}

function createExecutorHarness(): ExecutorHarness {
  const contextMemory = new FakeContextMemory();
  const loop = new FakeLoopService();
  const eventBus = new RecordingEventBus();
  const ix = createServices(disposables, {
    additionalServices: (reg) => {
      registerSharedServices(reg, contextMemory, loop, eventBus);
      reg.defineInstance(ITelemetryService, recordingTelemetry([]));
      reg.defineInstance(IAgentScopeContext, makeAgentScopeContext({ agentId: 'main', agentScope: '' }));
      reg.define(IAgentToolExecutorService, AgentToolExecutorService);
      registerToolResultTruncationServices(reg);
    },
    strict: true,
  });
  mountAnnouncements(ix);
  return {
    ix,
    sut: ix.get(IAgentToolSelectService),
    registry: ix.get(IAgentToolRegistryService),
    executor: ix.get(IAgentToolExecutorService),
    contextMemory,
    loop,
    eventBus,
  };
}

function registerMcp(h: Harness, tool: StubMcpTool): IDisposable {
  const registration = h.registry.register(tool, { source: 'mcp' });
  disposables.add(registration);
  return registration;
}

function registerBuiltin(h: Harness, tool: EchoTool): void {
  disposables.add(h.registry.register(tool, { source: 'builtin' }));
}

function registerUser(
  h: Harness,
  tool: EchoTool,
  disclosure?: ToolDisclosure,
): IDisposable {
  const registration = h.registry.register(tool, { source: 'user', disclosure });
  disposables.add(registration);
  return registration;
}

function announcementText(message: ContextMessage): string {
  return message.content.map((part) => (part.type === 'text' ? part.text : '')).join('');
}

function isNewAnnouncement(message: ContextMessage): boolean {
  return capabilitySourceMessage(message, LOADABLE_TOOLS_VARIANT) !== undefined;
}

async function announce(h: Harness, step = 1): Promise<string | undefined> {
  const before = h.contextMemory.appended.length;
  await h.loop.hooks.onWillBeginStep.run({
    turnId: 1,
    step,
    firstStepOfTurn: step === 1,
    signal: new AbortController().signal,
  });
  const announcement = h.contextMemory.appended.slice(before).find(isNewAnnouncement);
  h.contextMemory.landAppended();
  if (announcement === undefined) return undefined;
  return announcementText(announcement);
}

async function announceAfterCompaction(h: Harness): Promise<string | undefined> {
  h.eventBus.publish(
    new ContextSpliced({
      start: 0,
      deleteCount: 1,
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'Compacted summary.' }],
          toolCalls: [],
          origin: { kind: 'compaction_summary' },
        },
      ],
    }),
  );
  return announce(h, 99);
}

async function declareSchemas(h: Harness, step = 1): Promise<ContextMessage | undefined> {
  const before = h.contextMemory.appended.length;
  await h.loop.hooks.onWillBeginStep.run({
    turnId: 1,
    step,
    firstStepOfTurn: step === 1,
    signal: new AbortController().signal,
  });
  const fresh = h.contextMemory.appended.splice(before);
  const declared = fresh.find(
    (message) =>
      message.origin?.kind === 'injection' &&
      message.origin.variant === DYNAMIC_TOOL_SCHEMA_VARIANT,
  );
  if (declared !== undefined) h.contextMemory.history.push(declared);
  return declared;
}

async function execute(
  h: ExecutorHarness,
  call: ToolCall,
): Promise<readonly ToolExecutionResult[]> {
  const results: ToolExecutionResult[] = [];
  for await (const result of h.executor.execute([call], {
    signal: new AbortController().signal,
    turnId: 1,
  })) {
    results.push(result);
  }
  return results;
}

describe('AgentToolSelectService gate', () => {
  it('opens when tool_use and the flag are on for an OpenAI model', () => {
    flagEnabled = true;
    const { sut } = createHarness();
    expect(sut.enabled()).toBe(true);
  });

  it('opens without dynamically_loaded_tools when the provider supports message schemas', () => {
    flagEnabled = true;
    capabilities = makeCapabilities({ tool_use: true, dynamically_loaded_tools: false });
    const { sut } = createHarness();
    expect(sut.enabled()).toBe(true);
  });

  it('stays closed without tool_use capability', () => {
    flagEnabled = true;
    capabilities = makeCapabilities({ tool_use: false, dynamically_loaded_tools: true });
    const { sut } = createHarness();
    expect(sut.enabled()).toBe(false);
  });

  it('stays closed without the flag', () => {
    flagEnabled = false;
    const { sut } = createHarness();
    expect(sut.enabled()).toBe(false);
  });
});

describe('AgentToolSelectService S0 baseline (gate closed)', () => {
  it('keeps a deferred browser operation inline while the selection gate is closed', () => {
    const h = createHarness();
    disposables.add(h.registry.register(new EchoTool('browser__agent_browser_snapshot'), { source: 'builtin', disclosure: 'deferred' }));
    expect(h.sut.shapeTools(h.registry.list()).map((entry) => entry.name)).toContain('browser__agent_browser_snapshot');
    expect(h.sut.isLoadable('browser__agent_browser_snapshot')).toBe(false);
  });

  it('shapeTools returns the identical array when dynamically_loaded_tools is absent', () => {
    const h = createHarness();
    registerBuiltin(h, new EchoTool());
    registerMcp(h, new StubMcpTool(MCP_ALPHA));
    const entries = h.registry.list();
    expect(h.sut.shapeTools(entries)).toBe(entries);
  });

  it('shapeHistory returns the identical array when there is nothing to strip', () => {
    const h = createHarness();
    const messages: readonly ContextMessage[] = [userMessage('a'), userMessage('b')];
    expect(h.sut.shapeHistory(messages).messages).toBe(messages);
  });

  it('shapeTools filters SelectTools itself out of the view', () => {
    const h = createHarness();
    registerBuiltin(h, new EchoTool());
    const selectTools = h.ix.createInstance(SelectToolsTool);
    disposables.add(h.registry.register(selectTools, { source: 'builtin' }));
    const shaped = h.sut.shapeTools(h.registry.list());
    expect(shaped.map((entry) => entry.name)).toEqual(['Echo']);
    expect(shaped.every((entry) => entry.deferred === undefined)).toBe(true);
  });

  it('keeps user tools inline while the disclosure gate is closed', () => {
    const h = createHarness();
    registerUser(h, new EchoTool(USER_DEFERRED), 'deferred');

    const shaped = h.sut.shapeTools(h.registry.list());

    expect(shaped.map((entry) => entry.name)).toContain(USER_DEFERRED);
    expect(shaped.find((entry) => entry.name === USER_DEFERRED)?.deferred).toBeUndefined();
  });

  it('shapeTools applies profile filtering and removes SelectTools while the gate is closed', () => {
    const h = createHarness();
    registerBuiltin(h, new EchoTool());
    registerMcp(h, new StubMcpTool(MCP_ALPHA));
    const selectTools = h.ix.createInstance(SelectToolsTool);
    disposables.add(h.registry.register(selectTools, { source: 'builtin' }));
    activeToolNames = new Set(['Echo']);

    const shaped = h.sut.shapeTools(h.registry.list());
    expect(shaped.map((entry) => entry.name)).toEqual(['Echo']);
  });

  it('SelectTools execution self-guards while the gate is closed', async () => {
    const h = createHarness();
    const selectTools = h.ix.createInstance(SelectToolsTool);
    const execution = selectTools.resolveExecution({ names: [MCP_ALPHA] });
    expect(execution.isError).toBeUndefined();
    if (execution.isError === true) throw new Error('expected a runnable execution');
    const result = await execution.execute({
      turnId: 1,
      toolCallId: 'call-1',
      signal: new AbortController().signal,
    });
    expect(result).toEqual({
      output: 'SelectTools is not available for the current model.',
      isError: true,
    });
  });

  it('shapeHistory strips dynamic-tool protocol context without touching the canonical history', () => {
    const h = createHarness();
    h.contextMemory.landAnnouncement('<tools_added>\nt\n</tools_added>');
    h.contextMemory.history.push(schemaMessage('t'), userMessage('keep'));
    const { messages: shaped } = h.sut.shapeHistory(h.contextMemory.get());
    expect(shaped.map((message) => message.role)).toEqual(['user']);
    expect(h.contextMemory.get()).toHaveLength(3);
  });

  it('missing-tool wording falls back to the default message', async () => {
    const h = createExecutorHarness();
    const results = await execute(h, toolCall('call-1', MCP_GONE));
    expect(results).toHaveLength(1);
    expect(results[0]!.result.output).toBe(`Tool "${MCP_GONE}" not found`);
    expect(results[0]!.result.isError).toBe(true);
  });
});

describe('AgentToolSelectService view shaping (gate open)', () => {
  beforeEach(() => {
    flagEnabled = true;
  });

  it('computes the loadable set with policy checks linear in the registered tools', () => {
    const h = createHarness();
    disposables.add(h.registry.register(h.ix.createInstance(SelectToolsTool), { source: 'builtin' }));
    const names = Array.from({ length: 60 }, (_, index) => `mcp__srv__tool_${String(index).padStart(2, '0')}`);
    for (const name of names) registerMcp(h, new StubMcpTool(name));
    policyChecks = 0;
    const loadable = h.sut.loadableNames();
    expect([...loadable]).toEqual(names);
    expect(policyChecks).toBeLessThan(names.length * 4);
    for (const name of names) expect(h.sut.isLoadable(name)).toBe(true);
    expect(policyChecks).toBeGreaterThan(names.length * names.length);
    expect(h.sut.isLoadable('SelectTools')).toBe(false);
  });

  it('hides unloaded MCP tools, marks loaded MCP tools deferred, keeps builtins and SelectTools', () => {
    const h = createHarness();
    registerBuiltin(h, new EchoTool());
    registerMcp(h, new StubMcpTool(MCP_ALPHA));
    registerMcp(h, new StubMcpTool(MCP_BETA));
    const selectTools = h.ix.createInstance(SelectToolsTool);
    disposables.add(h.registry.register(selectTools, { source: 'builtin' }));
    h.contextMemory.history.push(schemaMessage(MCP_ALPHA));

    const shaped = h.sut.shapeTools(h.registry.list());
    expect(shaped.map((entry) => entry.name)).toEqual(['Echo', MCP_ALPHA, SELECT_TOOLS_TOOL_NAME]);
    const byName = new Map(shaped.map((entry) => [entry.name, entry]));
    expect(byName.get(MCP_ALPHA)?.deferred).toBe(true);
    expect(byName.get('Echo')?.deferred).toBeUndefined();
    expect(byName.get(SELECT_TOOLS_TOOL_NAME)?.deferred).toBeUndefined();
  });

  it('keeps builtins resident even when stale deferred metadata is present', () => {
    const h = createHarness();
    disposables.add(h.registry.register(new EchoTool('HistoryRead'), {
      source: 'builtin', disclosure: 'deferred',
    }));

    const shaped = h.sut.shapeTools(h.registry.list());
    expect(shaped.map((entry) => entry.name)).toEqual(['HistoryRead']);
    expect(shaped[0]?.deferred).toBeUndefined();
    expect(h.sut.isLoadable('HistoryRead')).toBe(false);
    expect(h.sut.loadableNames().size).toBe(0);
  });

  it('announces a deferred browser operation without putting its schema on tools[]', async () => {
    const h = createHarness();
    disposables.add(h.registry.register(new EchoTool('browser__agent_browser_snapshot'), { source: 'builtin', disclosure: 'deferred' }));
    disposables.add(h.registry.register(new EchoTool('browser__ego_run'), { source: 'builtin', disclosure: 'deferred' }));
    disposables.add(h.registry.register(new EchoTool('HistoryRead'), { source: 'builtin', disclosure: 'deferred' }));
    disposables.add(h.registry.register(h.ix.createInstance(SelectToolsTool), { source: 'builtin' }));
    const resident = () => JSON.stringify(h.sut.shapeTools(h.registry.list()).filter((entry) => entry.deferred !== true));
    const before = resident();
    expect(before).not.toContain('browser__agent_browser_snapshot');
    expect(h.sut.shapeTools(h.registry.list()).map((entry) => entry.name)).toEqual(expect.arrayContaining(['HistoryRead', 'browser__ego_run', SELECT_TOOLS_TOOL_NAME]));
    expect(h.sut.isLoadable('browser__agent_browser_snapshot')).toBe(true);
    expect(h.sut.isLoadable('browser__ego_run')).toBe(false);
    expect(h.sut.isLoadable('HistoryRead')).toBe(false);
    expect([...h.sut.loadableNames()]).toEqual(h.registry.list().map((entry) => entry.name).filter((name) => h.sut.isLoadable(name)));
    expect([...h.sut.loadableNames()]).toEqual(['browser__agent_browser_snapshot']);

    const announced = await announce(h);
    expect(announced).toContain('<tools_added>\nbrowser__agent_browser_snapshot —');
    expect(announced).not.toContain('browser__ego_run');
    expect(announced).not.toContain('HistoryRead');
    expect(h.sut.load(['browser__agent_browser_snapshot', 'browser__ego_run', 'HistoryRead'])).toEqual({
      toLoad: ['browser__agent_browser_snapshot'], alreadyAvailable: ['browser__ego_run', 'HistoryRead'], unknown: [],
    });
    const declared = await declareSchemas(h, 2);
    expect(declared?.tools?.map((tool) => tool.name)).toEqual(['browser__agent_browser_snapshot']);
    expect(resident()).toBe(before);
    expect(h.sut.shapeTools(h.registry.list()).find((entry) => entry.name === 'browser__agent_browser_snapshot')?.deferred).toBe(true);
  });

  it('does not announce or select a deferred browser operation the policy excludes', async () => {
    activeToolNames = new Set(['HistoryRead']);
    const h = createHarness();
    disposables.add(h.registry.register(new EchoTool('browser__agent_browser_snapshot'), { source: 'builtin', disclosure: 'deferred' }));
    disposables.add(h.registry.register(new EchoTool('HistoryRead'), { source: 'builtin', disclosure: 'deferred' }));
    expect(h.sut.isLoadable('browser__agent_browser_snapshot')).toBe(false);
    expect(h.sut.load(['browser__agent_browser_snapshot'])).toEqual({
      toLoad: [], alreadyAvailable: [], unknown: ['browser__agent_browser_snapshot'],
    });
    expect(await announce(h)).toBeUndefined();
    expect(h.sut.shapeTools(h.registry.list()).map((entry) => entry.name)).toEqual(['HistoryRead']);
  });

  it('keeps user tools resident regardless of deferred metadata', () => {
    const h = createHarness();
    registerUser(h, new EchoTool(USER_DEFERRED), 'deferred');
    registerUser(h, new EchoTool(USER_INLINE));

    const shaped = h.sut.shapeTools(h.registry.list());
    expect(shaped.map((entry) => entry.name)).toEqual([USER_DEFERRED, USER_INLINE]);
    expect(shaped.every((entry) => entry.deferred === undefined)).toBe(true);
    expect(h.sut.isLoadable(USER_DEFERRED)).toBe(false);
  });

  it('keeps a stable CallTool on OpenAI with deferred tools but not Kimi', () => {
    const h = createHarness();
    registerMcp(h, new StubMcpTool(MCP_ALPHA));
    disposables.add(h.registry.register(h.ix.createInstance(CallTool), { source: 'builtin' }));
    expect(h.sut.shapeTools(h.registry.list()).map((entry) => entry.name)).toContain(CALL_TOOL_NAME);
    providerType = 'kimi';
    expect(h.sut.shapeTools(h.registry.list()).map((entry) => entry.name)).not.toContain(CALL_TOOL_NAME);
  });

  it('removes both discovery controls when no active deferred tools remain', async () => {
    const h = createHarness();
    const registration = registerMcp(h, new StubMcpTool(MCP_ALPHA));
    disposables.add(h.registry.register(h.ix.createInstance(SelectToolsTool), { source: 'builtin' }));
    disposables.add(h.registry.register(h.ix.createInstance(CallTool), { source: 'builtin' }));
    expect(h.sut.shapeTools(h.registry.list()).map((entry) => entry.name)).toEqual([
      CALL_TOOL_NAME, SELECT_TOOLS_TOOL_NAME,
    ]);
    await registration.dispose();
    expect(h.sut.shapeTools(h.registry.list())).toEqual([]);
  });

  it('keeps SelectTools visible when the profile omits it while hiding inactive tools', () => {
    const h = createHarness();
    registerBuiltin(h, new EchoTool());
    registerMcp(h, new StubMcpTool(MCP_ALPHA));
    const selectTools = h.ix.createInstance(SelectToolsTool);
    disposables.add(h.registry.register(selectTools, { source: 'builtin' }));
    h.contextMemory.history.push(schemaMessage(MCP_ALPHA));
    activeToolNames = new Set([MCP_ALPHA]);

    const shaped = h.sut.shapeTools(h.registry.list());
    expect(shaped.map((entry) => entry.name)).toEqual([
      MCP_ALPHA,
      SELECT_TOOLS_TOOL_NAME,
    ]);
  });

  it('does not expose user tools through the dynamic loading protocol', () => {
    const h = createHarness();
    registerUser(h, new EchoTool(USER_DEFERRED), 'deferred');
    disposables.add(h.registry.register(h.ix.createInstance(SelectToolsTool), { source: 'builtin' }));
    expect(h.sut.shapeTools(h.registry.list()).map((entry) => entry.name)).toContain(USER_DEFERRED);
    expect(h.sut.isLoadable(USER_DEFERRED)).toBe(false);
    activeToolNames = new Set(['another-tool']);
    expect(h.sut.isLoadable(USER_DEFERRED)).toBe(false);
  });

  it('hides SelectTools when an explicit policy disables disclosure', () => {
    const h = createHarness();
    registerMcp(h, new StubMcpTool(MCP_ALPHA));
    const selectTools = h.ix.createInstance(SelectToolsTool);
    disposables.add(h.registry.register(selectTools, { source: 'builtin' }));
    activeToolNames = new Set([MCP_ALPHA]);
    disclosureToolActive = false;

    const shaped = h.sut.shapeTools(h.registry.list());

    expect(shaped.map((entry) => entry.name)).not.toContain(SELECT_TOOLS_TOOL_NAME);
  });

  it('shapeHistory returns the identical array for a registered tool', () => {
    const h = createHarness();
    registerMcp(h, new StubMcpTool(MCP_ALPHA));
    h.contextMemory.history.push(userMessage('a'), schemaMessage(MCP_ALPHA));
    const messages = h.contextMemory.get();
    expect(h.sut.shapeHistory(messages).messages).toBe(messages);
  });

  it('shapeHistory removes loaded schemas when the profile disables them', () => {
    const h = createHarness();
    registerMcp(h, new StubMcpTool(MCP_ALPHA));
    registerMcp(h, new StubMcpTool(MCP_BETA));
    h.contextMemory.history.push(schemaMessage(MCP_ALPHA, MCP_BETA), userMessage('keep'));
    activeToolNames = new Set([MCP_BETA]);

    const { messages: shaped } = h.sut.shapeHistory(h.contextMemory.get());

    expect(shaped).toHaveLength(2);
    expect(shaped[0]!.tools?.map((tool) => tool.name)).toEqual([MCP_BETA]);
    expect(h.contextMemory.get()[0]!.tools?.map((tool) => tool.name)).toEqual([
      MCP_ALPHA,
      MCP_BETA,
    ]);
  });

  it('does not let selection or restored schemas bypass an optional plugin tool subagent opt-in', () => {
    let allowedTools: string[] = [];
    const h = createHarness((reg) => {
      reg.definePartialInstance(IAgentProfileService, {
        getModelCapabilities: () => capabilities,
        getRecipeModelSettings: () => undefined,
        getRuntimeRequester: () => ({ model: { protocol: 'openai', providerType } }) as ReturnType<IAgentProfileService['getRuntimeRequester']>,
        resolveModelContext: modelContext,
        data: () => ({ modelCapabilities: capabilities, thinkingLevel: 'off', systemPrompt: '' }),
      });
      reg.definePartialInstance(IConfigService, {
        get: <T>(section: string) => (section === 'subagent' ? { allowedTools } : {}) as T,
      });
      reg.definePartialInstance(ISessionToolPolicy, { disabledTools: () => [] });
      reg.definePartialInstance(ISessionToolPolicyGate, { disabledTools: [] });
      reg.defineInstance(IAgentScopeContext, makeAgentScopeContext({
        agentId: 'child', agentScope: '', parentAgentId: 'main',
      }));
      reg.define(IAgentToolPolicyService, AgentToolPolicyService);
    });
    disposables.add(h.registry.register(Object.assign(new EchoTool('BoardRead'), { subagentDefault: 'opt-in' as const }), { source: 'plugin' }));
    h.contextMemory.history.push(schemaMessage('BoardRead'));

    expect(h.sut.load(['BoardRead'])).toEqual({ toLoad: [], alreadyAvailable: [], unknown: ['BoardRead'] });
    expect(h.sut.shapeTools(h.registry.list())).toEqual([]);
    expect(h.sut.shapeHistory(h.contextMemory.get()).messages).toEqual([]);

    allowedTools = ['BoardRead'];
    expect(h.sut.load(['BoardRead'])).toEqual({ toLoad: [], alreadyAvailable: ['BoardRead'], unknown: [] });
    expect(h.sut.shapeTools(h.registry.list()).map((tool) => tool.name)).toEqual(['BoardRead']);
    expect(h.sut.shapeHistory(h.contextMemory.get()).messages[0]?.tools?.map((tool) => tool.name)).toEqual(['BoardRead']);

    allowedTools = [];
    expect(h.sut.load(['BoardRead']).unknown).toEqual(['BoardRead']);
    expect(h.sut.shapeHistory(h.contextMemory.get()).messages).toEqual([]);
  });

  it('honors namespaced plugin wildcards for an opt-in subagent plugin tool without crossing namespaces', () => {
    let allowedTools: string[] = [];
    const h = createHarness((reg) => {
      reg.definePartialInstance(IAgentProfileService, {
        getModelCapabilities: () => capabilities,
        getRecipeModelSettings: () => undefined,
        getRuntimeRequester: () => ({ model: { protocol: 'openai', providerType } }) as ReturnType<IAgentProfileService['getRuntimeRequester']>,
        resolveModelContext: modelContext,
        data: () => ({ modelCapabilities: capabilities, thinkingLevel: 'off', systemPrompt: '' }),
      });
      reg.definePartialInstance(IConfigService, {
        get: <T>(section: string) => (section === 'subagent' ? { allowedTools } : {}) as T,
      });
      reg.definePartialInstance(ISessionToolPolicy, { disabledTools: () => [] });
      reg.definePartialInstance(ISessionToolPolicyGate, { disabledTools: [] });
      reg.defineInstance(IAgentScopeContext, makeAgentScopeContext({
        agentId: 'child', agentScope: '', parentAgentId: 'main',
      }));
      reg.define(IAgentToolPolicyService, AgentToolPolicyService);
    });
    disposables.add(h.registry.register(Object.assign(new EchoTool('plugin__board__read'), { subagentDefault: 'opt-in' as const }), { source: 'plugin' }));
    h.contextMemory.history.push(schemaMessage('plugin__board__read'));

    expect(h.sut.load(['plugin__board__read']).unknown).toEqual(['plugin__board__read']);
    expect(h.sut.shapeHistory(h.contextMemory.get()).messages).toEqual([]);

    allowedTools = ['plugin__board__*'];
    expect(h.sut.load(['plugin__board__read'])).toEqual({ toLoad: [], alreadyAvailable: ['plugin__board__read'], unknown: [] });
    expect(h.sut.shapeTools(h.registry.list()).map((tool) => tool.name)).toEqual(['plugin__board__read']);
    expect(h.sut.shapeHistory(h.contextMemory.get()).messages[0]?.tools?.map((tool) => tool.name)).toEqual(['plugin__board__read']);

    allowedTools = ['plugin__*'];
    expect(h.sut.load(['plugin__board__read']).alreadyAvailable).toEqual(['plugin__board__read']);

    allowedTools = ['*'];
    expect(h.sut.load(['plugin__board__read']).unknown).toEqual(['plugin__board__read']);

    allowedTools = ['plugin__other__*'];
    expect(h.sut.load(['plugin__board__read']).unknown).toEqual(['plugin__board__read']);

    allowedTools = [];
    expect(h.sut.load(['plugin__board__read']).unknown).toEqual(['plugin__board__read']);
  });

  it('preserves a resident schema after unregister without exposing the tool', async () => {
    const h = createHarness();
    const registration = registerUser(h, new EchoTool(USER_DEFERRED), 'deferred');
    h.contextMemory.history.push(schemaMessage(USER_DEFERRED));
    await registration.dispose();

    expect(h.sut.shapeHistory(h.contextMemory.get()).messages).toBe(h.contextMemory.get());
    expect(h.sut.load([USER_DEFERRED])).toEqual({
      toLoad: [],
      alreadyAvailable: [],
      unknown: [USER_DEFERRED],
    });
    expect(h.contextMemory.get()[0]?.tools?.map((tool) => tool.name)).toEqual([
      USER_DEFERRED,
    ]);
  });

  it('preserves a resident schema after re-registering the user tool', () => {
    const h = createHarness();
    registerUser(h, new EchoTool(USER_DEFERRED), 'deferred');
    h.contextMemory.history.push(schemaMessage(USER_DEFERRED));
    registerUser(h, new EchoTool(USER_DEFERRED));

    expect(h.sut.shapeHistory(h.contextMemory.get()).messages).toBe(h.contextMemory.get());
    const inline = h.sut
      .shapeTools(h.registry.list())
      .find((entry) => entry.name === USER_DEFERRED);
    expect(inline).toEqual(
      expect.objectContaining({ name: USER_DEFERRED, disclosure: undefined }),
    );
    expect(inline?.deferred).toBeUndefined();
    expect(h.sut.load([USER_DEFERRED])).toEqual({
      toLoad: [],
      alreadyAvailable: [USER_DEFERRED],
      unknown: [],
    });
  });
});

describe('AgentToolSelectService.load', () => {
  beforeEach(() => {
    flagEnabled = true;
  });

  it('settles per name: toLoad, alreadyAvailable, unknown', async () => {
    const h = createHarness();
    registerMcp(h, new StubMcpTool(MCP_ALPHA));
    registerMcp(h, new StubMcpTool(MCP_BETA));
    h.contextMemory.history.push(schemaMessage(MCP_ALPHA));

    const result = h.sut.load([MCP_BETA, MCP_ALPHA, MCP_GONE]);
    expect(result.toLoad).toEqual([MCP_BETA]);
    expect(result.alreadyAvailable).toEqual([MCP_ALPHA]);
    expect(result.unknown).toEqual([MCP_GONE]);

    expect(h.contextMemory.appended).toHaveLength(0);
    const declared = await declareSchemas(h);
    expect(declared?.role).toBe('system');
    expect(declared?.tools?.map((tool) => tool.name)).toEqual([MCP_BETA]);
    expect(declared?.origin).toEqual({ kind: 'injection', variant: DYNAMIC_TOOL_SCHEMA_VARIANT });
  });

  it('does not load a user tool even when its metadata says deferred', async () => {
    const h = createHarness();
    registerUser(h, new EchoTool(USER_DEFERRED), 'deferred');

    expect(h.sut.load([USER_DEFERRED])).toEqual({
      toLoad: [],
      alreadyAvailable: [USER_DEFERRED],
      unknown: [],
    });
    expect(await declareSchemas(h)).toBeUndefined();
  });

  it('sorts the declared schemas by name', async () => {
    const h = createHarness();
    registerMcp(h, new StubMcpTool(MCP_BETA));
    registerMcp(h, new StubMcpTool(MCP_ALPHA));

    h.sut.load([MCP_BETA, MCP_ALPHA]);
    const declared = await declareSchemas(h);
    expect(declared?.tools?.map((tool) => tool.name)).toEqual([MCP_ALPHA, MCP_BETA]);
  });

  it('declares a selected schema after its MCP tool reconnects before a later boundary', async () => {
    const h = createHarness();
    const registration = registerMcp(h, new StubMcpTool(MCP_ALPHA));

    expect(h.sut.load([MCP_ALPHA]).toLoad).toEqual([MCP_ALPHA]);
    await registration.dispose();
    expect(await declareSchemas(h)).toBeUndefined();

    registerMcp(h, new StubMcpTool(MCP_ALPHA));
    const declared = await declareSchemas(h, 2);
    expect(declared?.tools?.map((tool) => tool.name)).toEqual([MCP_ALPHA]);
  });

  it('reports names filtered out by the profile as unknown', async () => {
    const h = createHarness();
    registerMcp(h, new StubMcpTool(MCP_ALPHA));
    registerMcp(h, new StubMcpTool(MCP_BETA));
    activeToolNames = new Set([MCP_ALPHA]);

    const result = h.sut.load([MCP_ALPHA, MCP_BETA]);
    expect(result.toLoad).toEqual([MCP_ALPHA]);
    expect(result.unknown).toEqual([MCP_BETA]);
    const declared = await declareSchemas(h);
    expect(declared?.tools?.map((tool) => tool.name)).toEqual([MCP_ALPHA]);
  });

  it('pending ledger leads the history inside the defer window', async () => {
    const h = createHarness();
    registerMcp(h, new StubMcpTool(MCP_ALPHA));

    h.sut.load([MCP_ALPHA]);
    expect(h.contextMemory.get().some((message) => message.tools !== undefined)).toBe(false);
    const reselect = h.sut.load([MCP_ALPHA]);
    expect(reselect.alreadyAvailable).toEqual([MCP_ALPHA]);
    expect(reselect.toLoad).toEqual([]);

    await declareSchemas(h);
    const afterLanding = h.sut.load([MCP_ALPHA]);
    expect(afterLanding.alreadyAvailable).toEqual([MCP_ALPHA]);
  });

  it('clears the pending ledger after compaction completes', () => {
    const h = createHarness();
    registerMcp(h, new StubMcpTool(MCP_ALPHA));

    h.sut.load([MCP_ALPHA]);
    h.eventBus.publish(
      new CompactionCompleted({
        result: { summary: '', compactedCount: 0, tokensBefore: 0, tokensAfter: 0 },
      }),
    );
    expect(h.sut.load([MCP_ALPHA]).toLoad).toEqual([MCP_ALPHA]);
  });

  it('clears the pending ledger after a full-prefix context splice', () => {
    const h = createHarness();
    registerMcp(h, new StubMcpTool(MCP_ALPHA));

    h.sut.load([MCP_ALPHA]);
    h.eventBus.publish(new ContextSpliced({ start: 0, deleteCount: 2, messages: [] }));
    expect(h.sut.load([MCP_ALPHA]).toLoad).toEqual([MCP_ALPHA]);
  });

  it('keeps the pending ledger across a compaction replacement splice', async () => {
    const h = createHarness();
    registerMcp(h, new StubMcpTool(MCP_ALPHA));

    h.sut.load([MCP_ALPHA]);
    h.eventBus.publish(
      new ContextSpliced({
        start: 0,
        deleteCount: 2,
        messages: [userMessage('Compacted summary.')],
      }),
    );

    expect(h.sut.load([MCP_ALPHA]).alreadyAvailable).toEqual([MCP_ALPHA]);
    const declared = await declareSchemas(h);
    expect(declared?.tools?.map((tool) => tool.name)).toEqual([MCP_ALPHA]);
  });

  it('reconciles the pending ledger with history when a mid-history splice removes schema messages', async () => {
    const h = createHarness();
    registerMcp(h, new StubMcpTool(MCP_ALPHA));
    registerMcp(h, new StubMcpTool(MCP_BETA));

    h.sut.load([MCP_ALPHA]);
    await declareSchemas(h);
    h.sut.load([MCP_BETA]);
    await declareSchemas(h, 2);
    expect(h.sut.load([MCP_ALPHA]).alreadyAvailable).toEqual([MCP_ALPHA]);
    expect(h.sut.load([MCP_BETA]).alreadyAvailable).toEqual([MCP_BETA]);

    h.contextMemory.history.splice(1, 1);
    h.eventBus.publish(new ContextSpliced({ start: 1, deleteCount: 2, messages: [] }));

    expect(h.sut.load([MCP_ALPHA]).alreadyAvailable).toEqual([MCP_ALPHA]);
    expect(h.sut.load([MCP_BETA]).toLoad).toEqual([MCP_BETA]);
  });

  it('keeps the pending ledger across tail appends', () => {
    const h = createHarness();
    registerMcp(h, new StubMcpTool(MCP_ALPHA));

    h.sut.load([MCP_ALPHA]);
    h.eventBus.publish(
      new ContextSpliced({ start: 3, deleteCount: 0, messages: [userMessage('x')] }),
    );
    expect(h.sut.load([MCP_ALPHA]).alreadyAvailable).toEqual([MCP_ALPHA]);
  });

  it('renders the SelectTools tool output per name for mixed load results', async () => {
    const h = createHarness();
    registerMcp(h, new StubMcpTool(MCP_ALPHA));
    registerMcp(h, new StubMcpTool(MCP_BETA));
    h.contextMemory.history.push(schemaMessage(MCP_ALPHA));
    const selectTools = h.ix.createInstance(SelectToolsTool);
    const ctx = { turnId: 1, toolCallId: 'call-1', signal: new AbortController().signal };

    const mixed = selectTools.resolveExecution({ names: [MCP_BETA, MCP_ALPHA, MCP_GONE] });
    if (mixed.isError === true) throw new Error('expected a runnable execution');
    expect(await mixed.execute(ctx)).toEqual({
      output: [
        `Loaded: ${MCP_BETA}. Their schemas arrive with your next step; then call each by its name.`,
        `Already available: ${MCP_ALPHA}`,
        `Unknown tool: ${MCP_GONE}. Search with SelectTools({ query: "keywords" }) or browse the namespace directory with SelectTools({}).`,
      ].join('\n'),
    });
  });

  it('returns an error when SelectTools only receives unknown names', async () => {
    const h = createHarness();
    const selectTools = h.ix.createInstance(SelectToolsTool);
    const ctx = { turnId: 1, toolCallId: 'call-1', signal: new AbortController().signal };
    const unknownOnly = selectTools.resolveExecution({ names: [MCP_GONE] });
    if (unknownOnly.isError === true) throw new Error('expected a runnable execution');
    expect(await unknownOnly.execute(ctx)).toEqual({
      output: `Unknown tool: ${MCP_GONE}. Search with SelectTools({ query: "keywords" }) or browse the namespace directory with SelectTools({}).`,
      isError: true,
    });
  });
});

describe('AgentToolSelectService executor interception', () => {
  beforeEach(() => {
    flagEnabled = true;
  });

  it('the executor settles the intercepted call without running the tool', async () => {
    const h = createExecutorHarness();
    const alpha = new StubMcpTool(MCP_ALPHA);
    registerMcp(h, alpha);

    const results = await execute(h, toolCall('call-1', MCP_ALPHA));
    expect(results).toHaveLength(1);
    expect(results[0]!.result.isError).toBe(true);
    expect(results[0]!.result.output).toContain('had not been loaded, so this call was not run');
    expect(alpha.calls).toBe(0);
  });

  it('loads an unloaded tool on its first call and returns its schema, running it only after the schema step', async () => {
    const h = createExecutorHarness();
    const alpha = new StubMcpTool(MCP_ALPHA, 'mcp ok', REQUIRED_PAYLOAD_PARAMETERS);
    registerMcp(h, alpha);

    const results: ToolExecutionResult[] = [];
    for await (const result of h.executor.execute([
      toolCall('call-1', MCP_ALPHA, { unexpected: true }),
      toolCall('call-2', MCP_ALPHA, { payload: 'same batch' }),
    ], { signal: new AbortController().signal, turnId: 1 })) {
      results.push(result);
    }
    const guidance = {
      output:
        `Tool "${MCP_ALPHA}" had not been loaded, so this call was not run. It is loaded now. ` +
        `Call it again by its name, with arguments that match its parameter schema:\n${JSON.stringify(REQUIRED_PAYLOAD_PARAMETERS)}`,
      isError: true,
      stopTurn: false,
    };
    expect(results.map((result) => result.result)).toEqual([guidance, guidance]);
    expect(alpha.calls).toBe(0);
    expect(h.sut.drainPendingToolSchemas()?.map((tool) => tool.name)).toEqual([MCP_ALPHA]);

    h.contextMemory.history.push(schemaMessage(MCP_ALPHA));
    const ran = await execute(h, toolCall('call-3', MCP_ALPHA, { payload: 'after schema' }));
    expect(ran[0]!.result.output).toBe('mcp ok');
    expect(alpha.calls).toBe(1);
  });

  it('tells a CallTool caller how to use the bridge when it loads a tool', async () => {
    const h = createExecutorHarness();
    const alpha = new StubMcpTool(MCP_ALPHA, 'mcp ok', REQUIRED_PAYLOAD_PARAMETERS);
    registerMcp(h, alpha);
    disposables.add(h.registry.register(h.ix.createInstance(CallTool), { source: 'builtin' }));

    const wrapper = toolCall('call-1', CALL_TOOL_NAME, { name: MCP_ALPHA, arguments: { payload: 'x' } });
    const results = await execute(h, h.sut.resolveBridgeCall(wrapper));
    expect(results[0]!.result.output).toContain(`through ${CALL_TOOL_NAME} as {"name": "${MCP_ALPHA}", "arguments": {...}}`);
    expect(alpha.calls).toBe(0);
    expect(h.sut.resolveBridgeCall(wrapper).name).toBe(MCP_ALPHA);
  });

  it('the executor runs the tool once its schema is loaded', async () => {
    const h = createExecutorHarness();
    const alpha = new StubMcpTool(MCP_ALPHA);
    registerMcp(h, alpha);
    h.contextMemory.history.push(schemaMessage(MCP_ALPHA));

    const results = await execute(h, toolCall('call-1', MCP_ALPHA));
    expect(results).toHaveLength(1);
    expect(results[0]!.result.output).toBe('mcp ok');
    expect(alpha.calls).toBe(1);
  });

  it('the executor rejects a loaded MCP tool when the profile disables it', async () => {
    const h = createExecutorHarness();
    const alpha = new StubMcpTool(MCP_ALPHA);
    registerMcp(h, alpha);
    h.contextMemory.history.push(schemaMessage(MCP_ALPHA));
    activeToolNames = new Set([]);

    const results = await execute(h, toolCall('call-1', MCP_ALPHA));

    expect(results).toHaveLength(1);
    expect(results[0]!.result).toEqual({
      output:
        `Tool "${MCP_ALPHA}" was loaded but is no longer active. Ask the user to enable it before calling it again.`,
      isError: true,
      stopTurn: false,
    });
    expect(alpha.calls).toBe(0);
  });

  it('the executor runs non-MCP tools without loading', async () => {
    const h = createExecutorHarness();
    const echo = new EchoTool();
    registerBuiltin(h, echo);

    const results = await execute(h, toolCall('call-1', 'Echo'));
    expect(results).toHaveLength(1);
    expect(results[0]!.result.output).toBe('echo ok');
    expect(echo.calls).toBe(1);
  });

  it('runs a user tool without dynamic loading even when metadata says deferred', async () => {
    const h = createExecutorHarness();
    const dashboard = new EchoTool(USER_DEFERRED);
    registerUser(h, dashboard, 'deferred');

    const result = await execute(h, toolCall('call-1', USER_DEFERRED));
    expect(result[0]!.result.output).toBe('echo ok');
    expect(dashboard.calls).toBe(1);
  });

  it('routes CallTool to the loaded real tool for approval and execution', async () => {
    const h = createExecutorHarness();
    const alpha = new StubMcpTool(MCP_ALPHA);
    registerMcp(h, alpha);
    disposables.add(h.registry.register(h.ix.createInstance(CallTool), { source: 'builtin' }));
    const wrapper = toolCall('call-1', CALL_TOOL_NAME, { name: MCP_ALPHA, arguments: {} });
    expect(h.sut.resolveBridgeCall(wrapper)).toBe(wrapper);
    h.contextMemory.history.push(schemaMessage(MCP_ALPHA));
    const routed = h.sut.resolveBridgeCall(wrapper);
    expect(routed).toMatchObject({ id: 'call-1', name: MCP_ALPHA, arguments: '{}' });
    const result = await execute(h, routed);
    expect(result[0]).toMatchObject({ toolName: MCP_ALPHA, result: { output: 'mcp ok', approvalRule: MCP_ALPHA } });
    expect(alpha.calls).toBe(1);
    expect(h.sut.resolveBridgeCall(toolCall('call-2', CALL_TOOL_NAME, { name: MCP_GONE, arguments: {} })).name).toBe(CALL_TOOL_NAME);
  });

  it('announces a deferred browser operation, keeps it off tools[], then runs it once after SelectTools and the schema step', async () => {
    const h = createExecutorHarness();
    const snapshot = new EchoTool('browser__agent_browser_snapshot');
    const registration = h.registry.register(snapshot, { source: 'builtin', disclosure: 'deferred' });
    disposables.add(registration);
    disposables.add(h.registry.register(h.ix.createInstance(SelectToolsTool), { source: 'builtin' }));
    disposables.add(h.registry.register(h.ix.createInstance(CallTool), { source: 'builtin' }));
    const resident = () => JSON.stringify(h.sut.shapeTools(h.registry.list()).filter((entry) => entry.deferred !== true));
    const before = resident();
    expect(before).not.toContain('browser__agent_browser_snapshot');
    expect(h.sut.isLoadable('browser__agent_browser_snapshot')).toBe(true);

    const wrapper = toolCall('call-bridge', CALL_TOOL_NAME, { name: 'browser__agent_browser_snapshot', arguments: { ready: true } });
    expect(h.sut.resolveBridgeCall(wrapper).name).toBe(CALL_TOOL_NAME);

    const announced = await announce(h);
    expect(announced).toContain('<tools_added>\nbrowser__agent_browser_snapshot —');
    expect(await announce(h, 2)).toBeUndefined();
    expect(h.sut.resolveBridgeCall(wrapper).name).toBe(CALL_TOOL_NAME);
    expect(resident()).toBe(before);

    const select = h.ix.createInstance(SelectToolsTool);
    const selected = select.resolveExecution({ names: ['browser__agent_browser_snapshot', 'browser__ego_run'] });
    if (selected.isError === true) throw new Error('expected a runnable execution');
    expect(await selected.execute({ turnId: 1, toolCallId: 'select-1', signal: new AbortController().signal })).toEqual({
      output: [
        'Loaded: browser__agent_browser_snapshot. Their schemas arrive with your next step; then run each through CallTool as {"name": "<tool>", "arguments": {...}}.',
        'Unknown tool: browser__ego_run. Search with SelectTools({ query: "keywords" }) or browse the namespace directory with SelectTools({}).',
      ].join('\n'),
    });
    expect(h.sut.resolveBridgeCall(wrapper)).toMatchObject({ name: 'browser__agent_browser_snapshot', arguments: '{"ready":true}' });
    const declared = await declareSchemas(h, 3);
    expect(declared?.tools?.map((tool) => tool.name)).toEqual(['browser__agent_browser_snapshot']);
    expect(declared?.origin).toMatchObject({ kind: 'injection', variant: DYNAMIC_TOOL_SCHEMA_VARIANT });
    expect(resident()).toBe(before);
    expect(h.sut.shapeTools(h.registry.list()).find((entry) => entry.name === 'browser__agent_browser_snapshot')?.deferred).toBe(true);

    const ran = await execute(h, h.sut.resolveBridgeCall(wrapper));
    expect(ran[0]).toMatchObject({ toolName: 'browser__agent_browser_snapshot', result: { output: 'echo ok' } });
    expect(snapshot.calls).toBe(1);

    await registration.dispose();
    const removed = await announce(h, 4);
    expect(removed).toContain('<tools_removed>\nbrowser__agent_browser_snapshot\n</tools_removed>');
    const missing = await execute(h, toolCall('call-gone', 'browser__agent_browser_snapshot'));
    expect(missing[0]!.result.output).toBe(
      'Tool "browser__agent_browser_snapshot" was loaded but is no longer registered. Do not retry it unless it becomes available again.',
    );
    expect(snapshot.calls).toBe(1);
  });

  it('keeps plugin tools off tools[] and reuses history after unload/reload', async () => {
    const h = createHarness();
    const tool = new EchoTool('plugin__example__read');
    const plugin = h.registry.register(tool, { source: 'plugin', disclosure: 'deferred' });
    disposables.add(plugin);
    const wire = () => JSON.stringify(h.sut.shapeTools(h.registry.list())
      .filter((entry) => entry.deferred !== true));
    const initial = wire();
    expect(h.sut.shapeTools(h.registry.list()).map((entry) => entry.name)).not.toContain(tool.name);
    h.contextMemory.history.push(schemaMessage(tool.name));
    expect(h.sut.shapeTools(h.registry.list()).find((entry) => entry.name === tool.name)?.deferred).toBe(true);
    await plugin.dispose();
    expect(h.sut.shapeHistory(h.contextMemory.get()).messages).toEqual([]);
    expect(h.sut.shapeTools(h.registry.list()).map((entry) => entry.name)).not.toContain(tool.name);
    disposables.add(h.registry.register(new EchoTool(tool.name), { source: 'plugin', disclosure: 'deferred' }));
    expect(h.sut.shapeHistory(h.contextMemory.get()).messages).toBe(h.contextMemory.get());
    expect(h.sut.load([tool.name]).alreadyAvailable).toEqual([tool.name]);
    expect(h.sut.drainPendingToolSchemas()).toBeUndefined();
    expect(wire()).toBe(initial);
  });

  it('silently refreshes a changed schema once the tool is loaded, without changing tools[]', async () => {
    const h = createHarness();
    const old = registerMcp(h, new StubMcpTool(MCP_ALPHA));
    h.contextMemory.landAnnouncement(`<tools_added>\n${MCP_ALPHA}\n</tools_added>`);
    h.contextMemory.history.push(schemaMessage(MCP_ALPHA));
    const wire = () => JSON.stringify(h.sut.shapeTools(h.registry.list())
      .filter((entry) => entry.deferred !== true));
    const initial = wire();
    await old.dispose();
    registerMcp(h, new StubMcpTool(MCP_ALPHA, 'updated', REQUIRED_PAYLOAD_PARAMETERS));
    expect(h.sut.loadableToolsAnnouncement()).toBeUndefined();
    expect(h.sut.drainPendingToolSchemas()?.[0]?.parameters).toEqual(REQUIRED_PAYLOAD_PARAMETERS);
    expect(wire()).toBe(initial);
  });

  it('keeps exact top-level tool bytes and history after an identical MCP reconnect', async () => {
    const h = createHarness();
    disposables.add(h.registry.register(h.ix.createInstance(CallTool), { source: 'builtin' }));
    const tool = new StubMcpTool(MCP_ALPHA);
    const first = registerMcp(h, tool);
    h.contextMemory.landAnnouncement(`<tools_added>\n${MCP_ALPHA}\n</tools_added>`);
    h.contextMemory.history.push({ ...schemaMessage(MCP_ALPHA),
      tools: [{ name: tool.name, description: tool.description, parameters: tool.parameters }] });
    const initial = JSON.stringify(h.sut.shapeTools(h.registry.list()));
    await first.dispose();
    expect(h.sut.shapeHistory(h.contextMemory.get()).messages.flatMap((message) => message.tools ?? [])).toEqual([]);
    expect(h.contextMemory.get().flatMap((message) => message.tools ?? []).map((tool) => tool.name)).toEqual([MCP_ALPHA]);
    expect(h.sut.load([MCP_ALPHA])).toEqual({ toLoad: [], alreadyAvailable: [], unknown: [MCP_ALPHA] });
    expect(h.sut.isLoadable(MCP_ALPHA)).toBe(false);
    expect(h.sut.shapeTools(h.registry.list()).map((tool) => tool.name)).not.toContain(MCP_ALPHA);
    expect(h.sut.loadableToolsAnnouncement()).toContain(`<tools_removed>\n${MCP_ALPHA}\n</tools_removed>`);
    disposables.add(h.registry.register(new StubMcpTool(MCP_ALPHA), { source: 'mcp' }));
    expect(h.sut.shapeHistory(h.contextMemory.get()).messages).toBe(h.contextMemory.get());
    expect(h.sut.load([MCP_ALPHA]).alreadyAvailable).toEqual([MCP_ALPHA]);
    expect(JSON.stringify(h.sut.shapeTools(h.registry.list()))).toBe(initial);
    expect(h.sut.loadableToolsAnnouncement()).toBeUndefined();
    expect(h.sut.drainPendingToolSchemas()).toBeUndefined();
  });
});

describe('AgentToolSelectService missing tool wording', () => {
  beforeEach(() => {
    flagEnabled = true;
  });

  it('tells a loaded-but-disconnected MCP tool apart from an unknown name', async () => {
    const h = createExecutorHarness();
    h.contextMemory.history.push(schemaMessage(MCP_GONE));

    const results = await execute(h, toolCall('call-1', MCP_GONE));
    expect(results).toHaveLength(1);
    expect(results[0]!.result.isError).toBe(true);
    expect(results[0]!.result.output).toBe(
      `Tool "${MCP_GONE}" was loaded but its MCP server is currently disconnected. ` +
        'It may become available again when the server reconnects; do not retry immediately.',
    );
  });

  it('keeps the default message for a name that was never loaded', async () => {
    const h = createExecutorHarness();
    const results = await execute(h, toolCall('call-1', MCP_GONE));
    expect(results[0]!.result.output).toBe(`Tool "${MCP_GONE}" not found`);
  });

  it('reports a loaded user tool that is no longer registered', async () => {
    const h = createExecutorHarness();
    const registration = registerUser(h, new EchoTool(USER_DEFERRED), 'deferred');
    h.contextMemory.history.push(schemaMessage(USER_DEFERRED));
    await registration.dispose();

    const results = await execute(h, toolCall('call-1', USER_DEFERRED));

    expect(results[0]!.result.output).toBe(
      `Tool "${USER_DEFERRED}" was loaded but is no longer registered. ` +
        'Do not retry it unless it becomes available again.',
    );
  });

  it('suggests active namespaced plugin/MCP tools when called by bare suffix and hides inactive tools', async () => {
    const h = createExecutorHarness();
    disposables.add(h.registry.register(h.ix.createInstance(SelectToolsTool), { source: 'builtin' }));
    disposables.add(h.registry.register(h.ix.createInstance(CallTool), { source: 'builtin' }));
    disposables.add(h.registry.register(new EchoTool('plugin__kiki_office__office_preview'), { source: 'plugin' }));
    disposables.add(h.registry.register(new EchoTool('plugin__disabled__office_preview'), { source: 'plugin' }));
    activeToolNames = new Set([SELECT_TOOLS_TOOL_NAME, CALL_TOOL_NAME, 'plugin__kiki_office__office_preview']);

    const direct = await execute(h, toolCall('call-bare-1', 'office_preview'));
    expect(direct[0]!.result.isError).toBe(true);
    expect(direct[0]!.result.output).toBe(
      'Tool "office_preview" not found. Did you mean "plugin__kiki_office__office_preview"? ' +
        'Load the exact name with SelectTools first, then run it through CallTool.',
    );
    expect(direct[0]!.result.output).not.toContain('plugin__disabled__office_preview');

    expect(h.sut.describeCallToolTarget('office_preview')).toBe(
      'Tool "office_preview" not found. Did you mean "plugin__kiki_office__office_preview"? ' +
        'Load the exact name with SelectTools first, then run it through CallTool.',
    );

    const selectRes = await execute(h, toolCall('call-select-bare', SELECT_TOOLS_TOOL_NAME, { names: ['office_preview'] }));
    expect(selectRes[0]!.result.isError).toBe(true);
    expect(selectRes[0]!.result.output).toBe(
      'Unknown tool: office_preview. Did you mean "plugin__kiki_office__office_preview"? ' +
        'Load the exact name with SelectTools.',
    );

    h.contextMemory.history.push(schemaMessage('plugin__kiki_office__office_preview'));
    const directAfterLoad = await execute(h, toolCall('call-bare-2', 'office_preview'));
    expect(directAfterLoad[0]!.result.isError).toBe(true);
    expect(directAfterLoad[0]!.result.output).toBe(
      'Tool "office_preview" not found. Did you mean "plugin__kiki_office__office_preview"? ' +
        'Run it through CallTool with the exact name.',
    );
  });
});

describe('AgentToolSelectService loadable-tools announcements', () => {
  beforeEach(() => {
    flagEnabled = true;
  });

  it('announces the full loadable set on first run, then stays silent while unchanged', async () => {
    const h = createHarness();
    registerMcp(h, new StubMcpTool(MCP_BETA));
    registerMcp(h, new StubMcpTool(MCP_ALPHA));

    const first = await announce(h);
    expect(first).toContain(`<tools_added>\n${MCP_ALPHA} — ${MCP_ALPHA} desc\n${MCP_BETA} — ${MCP_BETA} desc\n</tools_added>`);
    expect(first).not.toContain('<tools_removed>');

    expect(await announce(h, 2)).toBeUndefined();
  });

  it('does not reannounce an identical deferred browser operation registered again before the next boundary', async () => {
    const h = createHarness();
    disposables.add(h.registry.register(h.ix.createInstance(SelectToolsTool), { source: 'builtin' }));
    const first = h.registry.register(new EchoTool('browser__agent_browser_snapshot'), { source: 'builtin', disclosure: 'deferred' });
    disposables.add(first);
    expect(await announce(h)).toContain('<tools_added>\nbrowser__agent_browser_snapshot —');
    await first.dispose();
    disposables.add(h.registry.register(new EchoTool('browser__agent_browser_snapshot'), { source: 'builtin', disclosure: 'deferred' }));
    expect(await announce(h, 2)).toBeUndefined();
    expect(h.sut.isLoadable('browser__agent_browser_snapshot')).toBe(true);
    expect(h.sut.shapeTools(h.registry.list()).map((entry) => entry.name)).not.toContain('browser__agent_browser_snapshot');
  });

  it('waits until the next boundary before announcing registry diffs', async () => {
    const h = createHarness();
    registerMcp(h, new StubMcpTool(MCP_ALPHA));
    await announce(h);

    registerMcp(h, new StubMcpTool(MCP_GAMMA));
    const diff = await announce(h, 2);
    expect(await announce(h, 3)).toBeUndefined();
    expect(diff).toContain(`<tools_added>\n${MCP_GAMMA} — ${MCP_GAMMA} desc\n</tools_added>`);
  });

  it('diffs registry additions and removals against the folded announcements', async () => {
    const h = createHarness();
    registerMcp(h, new StubMcpTool(MCP_ALPHA));
    const betaRegistration = h.registry.register(new StubMcpTool(MCP_BETA), { source: 'mcp' });
    disposables.add(betaRegistration);

    await announce(h);

    await betaRegistration.dispose();
    registerMcp(h, new StubMcpTool(MCP_GAMMA));
    h.eventBus.publish(new TurnStarted({ turnId: 99, origin: { kind: 'user' } }));

    const diff = await announce(h);
    expect(diff).toContain(`<tools_added>\n${MCP_GAMMA} — ${MCP_GAMMA} desc\n</tools_added>`);
    expect(diff).toContain(`<tools_removed>\n${MCP_BETA}\n</tools_removed>`);
  });

  it('re-announces the full set after compaction discards the history', async () => {
    const h = createHarness();
    registerMcp(h, new StubMcpTool(MCP_ALPHA));
    registerMcp(h, new StubMcpTool(MCP_BETA));

    await announce(h);
    expect(await announce(h, 2)).toBeUndefined();

    await h.contextMemory.clear();
    const reannounced = await announceAfterCompaction(h);
    expect(reannounced).toContain(`<tools_added>\n${MCP_ALPHA} — ${MCP_ALPHA} desc\n${MCP_BETA} — ${MCP_BETA} desc\n</tools_added>`);
  });

  it('announces only profile-active tools', async () => {
    const h = createHarness();
    registerMcp(h, new StubMcpTool(MCP_ALPHA));
    registerMcp(h, new StubMcpTool(MCP_BETA));
    activeToolNames = new Set([MCP_BETA]);

    const first = await announce(h);
    expect(first).toContain(`<tools_added>\n${MCP_BETA} — ${MCP_BETA} desc\n</tools_added>`);
    expect(first).not.toContain(MCP_ALPHA);
  });

  it('silently drops a resident name from historical loadable announcements', async () => {
    const h = createHarness();
    registerBuiltin(h, new EchoTool('HistoryRead'));
    h.contextMemory.landAnnouncement('<tools_added>\nHistoryRead\n</tools_added>');
    h.contextMemory.history.push(schemaMessage('HistoryRead'));

    expect(await announce(h)).toBeUndefined();
  });

  it('stays silent while the gate is closed', async () => {
    flagEnabled = false;
    const h = createHarness();
    registerMcp(h, new StubMcpTool(MCP_ALPHA));
    expect(await announce(h)).toBeUndefined();
  });

  it('bounds <tools_added> for 2,000 MCP tools without turn-to-turn churn while keeping every tool loadable', async () => {
    const h = createHarness();
    for (let i = 0; i < 2000; i += 1) {
      registerMcp(h, new StubMcpTool(`mcp__hub__tool_${String(i).padStart(4, '0')}`));
    }

    const started = performance.now();
    const first = await announce(h);
    const elapsedMs = performance.now() - started;

    expect(first).toBeDefined();
    expect(Buffer.byteLength(first!, 'utf8')).toBeLessThanOrEqual(36 * 1024);
    expect(first).toContain('<tool_namespaces_added>');
    expect(first).toContain('mcp (2000 tools)');
    expect(first).not.toContain('additional deferred tools omitted due to prompt size cap');
    expect(elapsedMs).toBeLessThan(250);

    const second = await announce(h, 2);
    expect(second).toBeUndefined();

    const loaded = h.sut.load(['mcp__hub__tool_1999']);
    expect(loaded).toEqual({
      toLoad: ['mcp__hub__tool_1999'],
      alreadyAvailable: [],
      unknown: [],
    });
  });
});

describe('AgentToolSelectService namespace tiering and discovery modes', () => {
  beforeEach(() => {
    flagEnabled = true;
  });

  function registerNamespaced(
    h: Harness,
    tool: StubMcpTool,
    namespace: string,
    extra: { displayLabel?: string; platform?: string; subgroup?: string } = {},
  ): IDisposable {
    const registration = h.registry.register(tool, {
      source: 'mcp',
      discovery: { namespace, ...extra },
    });
    disposables.add(registration);
    return registration;
  }

  function described(tool: StubMcpTool, description: string): StubMcpTool {
    (tool as { description: string }).description = description;
    return tool;
  }

  async function runSelect(h: Harness, input: Record<string, unknown>): Promise<{ output: string; isError?: boolean }> {
    const selectTools = h.ix.createInstance(SelectToolsTool);
    const execution = selectTools.resolveExecution(input as never);
    if (execution.isError === true) throw new Error('expected a runnable execution');
    return execution.execute({ turnId: 1, toolCallId: 'call-1', signal: new AbortController().signal }) as Promise<{ output: string; isError?: boolean }>;
  }

  it('swaps representation at the 12/13 boundary without false removals and stays silent when unchanged', async () => {
    const h = createHarness();
    const registrations: IDisposable[] = [];
    for (let i = 0; i < 12; i += 1) {
      registrations.push(registerNamespaced(h, new StubMcpTool(`mcp__big__tool_${String(i).padStart(2, '0')}`), 'mcp:big'));
    }

    const first = await announce(h);
    expect(first).toContain('<tools_added>');
    expect(first).toContain('mcp__big__tool_00 — mcp__big__tool_00 desc');
    expect(first).not.toContain('<tool_namespaces_added>');
    expect(await announce(h, 2)).toBeUndefined();

    registrations.push(registerNamespaced(h, new StubMcpTool('mcp__big__tool_12'), 'mcp:big'));
    const grown = await announce(h, 3);
    expect(grown).toContain('<tool_namespaces_added>');
    expect(grown).toContain('mcp:big (13 tools)');
    expect(grown).not.toContain('<tools_removed>');
    expect(grown).not.toContain('mcp__big__tool_00 —');
    expect(await announce(h, 4)).toBeUndefined();

    await registrations[12]!.dispose();
    const shrunk = await announce(h, 5);
    expect(shrunk).toContain('<tools_added>');
    expect(shrunk).toContain('mcp__big__tool_00');
    expect(shrunk).toContain('mcp__big__tool_11');
    expect(shrunk).not.toContain('mcp__big__tool_12');
    expect(shrunk).not.toContain('<tools_removed>');
    expect(shrunk).not.toContain('<tool_namespaces_removed>');
    expect(await announce(h, 6)).toBeUndefined();
  });

  it('collapses a 59-tool remote namespace to one summary line while small plugin namespaces stay inline', async () => {
    const h = createHarness();
    const subgroups: Array<[string, number]> = [['kiki_computer', 24], ['browser', 18], ['shell', 17]];
    let index = 0;
    for (const [subgroup, count] of subgroups) {
      for (let i = 0; i < count; i += 1) {
        registerNamespaced(h, new StubMcpTool(`remote__lab__tool_${String(index).padStart(2, '0')}`), 'remote:lab', {
          displayLabel: 'Lab Workstation',
          platform: 'win32',
          subgroup,
        });
        index += 1;
      }
    }
    for (let i = 0; i < 3; i += 1) {
      registerNamespaced(h, new StubMcpTool(`mcp__notes__note_${i}`), 'plugin:notes');
    }

    const first = await announce(h);
    expect(first).toContain('<tool_namespaces_added>');
    expect(first).toContain(
      'remote:lab (Windows, 59 tools: kiki_computer×24, browser×18, shell×17) — Remote space "Lab Workstation"',
    );
    expect(first).not.toContain('remote__lab__tool_00 —');
    expect(first).toContain('<tools_added>');
    expect(first).toContain('mcp__notes__note_0 — mcp__notes__note_0 desc');
    expect(first).not.toContain('plugin:notes (3 tools)');
  });

  it('pages a collapsed namespace down to its last tool through browse mode', async () => {
    const h = createHarness();
    for (let i = 0; i < 59; i += 1) {
      registerNamespaced(h, new StubMcpTool(`mcp__big__tool_${String(i).padStart(2, '0')}`), 'mcp:big');
    }

    const result = await runSelect(h, { namespace: 'mcp:big', offset: 30, limit: 30 });
    expect(result.isError).toBeUndefined();
    expect(result.output).toContain('Namespace mcp:big — 59 tools (showing 31..59):');
    expect(result.output).toContain('mcp__big__tool_30 —');
    expect(result.output).toContain('mcp__big__tool_58 —');
    expect(result.output).not.toContain('mcp__big__tool_29 —');
    expect(result.output).not.toContain('more — SelectTools');
    expect(result.output).toContain('Load exact names with SelectTools({ names: [...] }) before calling them.');
  });

  it('searches by keywords and loads the top matches in one hop', async () => {
    const h = createHarness();
    registerNamespaced(h, described(new StubMcpTool('mcp__github__create_issue'), 'Create a GitHub issue.'), 'mcp:github');
    registerNamespaced(h, described(new StubMcpTool('mcp__github__delete_repo'), 'Delete a repository.'), 'mcp:github');

    const result = await runSelect(h, { query: 'create issue' });
    expect(result.isError).toBeUndefined();
    expect(result.output).toContain('Search results for "create issue" (all namespaces, 1 hit):');
    expect(result.output).toContain('mcp__github__create_issue — Create a GitHub issue.');
    expect(result.output).not.toContain('delete_repo');
    expect(result.output).toContain('Loaded: mcp__github__create_issue.');

    const declared = await declareSchemas(h);
    expect(declared?.tools?.map((tool) => tool.name)).toEqual(['mcp__github__create_issue']);
  });

  it('keeps the hitting latin term of a mixed-language query instead of rejecting it', async () => {
    const h = createHarness();
    registerNamespaced(h, described(new StubMcpTool('mcp__shots__screenshot'), 'Take a screenshot of the page.'), 'mcp:shots');
    registerNamespaced(h, described(new StubMcpTool('mcp__shots__scroll'), 'Scroll the page down.'), 'mcp:shots');

    const result = await runSelect(h, { query: '请截图 screenshot' });
    expect(result.isError).toBeUndefined();
    expect(result.output).toContain('mcp__shots__screenshot — Take a screenshot of the page.');
    expect(result.output).not.toContain('mcp__shots__scroll');
    expect(result.output).toContain('Loaded: mcp__shots__screenshot.');
  });

  it('recovers from zero hits with the active namespace directory', async () => {
    const h = createHarness();
    registerNamespaced(h, new StubMcpTool('mcp__tiny__ping'), 'mcp:tiny');

    const result = await runSelect(h, { query: 'nonexistentxyzzy' });
    expect(result.isError).toBe(true);
    expect(result.output).toContain('No tools matched "nonexistentxyzzy".');
    expect(result.output).toContain('Active namespaces: mcp:tiny (1 tool)');
    expect(result.output).toContain('Browse one with SelectTools({ namespace: "id" })');
  });

  it('keeps a policy-denied tool out of search, browse, directory, and announcements', async () => {
    const h = createHarness();
    registerNamespaced(h, described(new StubMcpTool('mcp__sec__hidden'), 'Hidden admin operation.'), 'mcp:sec');
    registerNamespaced(h, described(new StubMcpTool('mcp__sec__visible'), 'Visible read operation.'), 'mcp:sec');
    activeToolNames = new Set(['mcp__sec__visible']);

    expect(h.sut.searchLoadableTools('hidden').map((hit) => hit.name)).toEqual([]);
    expect(h.sut.listToolNamespaces()).toEqual([{ namespace: 'mcp:sec', toolCount: 1, displayLabel: undefined }]);
    expect(h.sut.browseToolNamespace('mcp:sec', 0, 30)?.rows.map((row) => row.name)).toEqual(['mcp__sec__visible']);

    const first = await announce(h);
    expect(first).toContain('mcp__sec__visible');
    expect(first).not.toContain('hidden');

    const result = await runSelect(h, { query: 'hidden' });
    expect(result.isError).toBe(true);
    expect(result.output).toContain('No tools matched "hidden".');
  });

  it('refreshes a hot schema replacement without dragging namespace siblings along', async () => {
    const h = createHarness();
    const old = registerMcp(h, new StubMcpTool(MCP_ALPHA));
    registerMcp(h, new StubMcpTool(MCP_BETA));
    h.contextMemory.landAnnouncement(`<tools_added>\n${MCP_ALPHA}\n${MCP_BETA}\n</tools_added>`);
    h.contextMemory.history.push(schemaMessage(MCP_ALPHA, MCP_BETA));

    await old.dispose();
    registerMcp(h, new StubMcpTool(MCP_ALPHA, 'updated', REQUIRED_PAYLOAD_PARAMETERS));
    expect(h.sut.loadableToolsAnnouncement()).toBeUndefined();
    const drained = h.sut.drainPendingToolSchemas();
    expect(drained?.map((tool) => tool.name)).toEqual([MCP_ALPHA]);
    expect(drained?.[0]?.parameters).toEqual(REQUIRED_PAYLOAD_PARAMETERS);
    expect(h.sut.load([MCP_BETA]).alreadyAvailable).toEqual([MCP_BETA]);
    expect(h.sut.drainPendingToolSchemas()).toBeUndefined();
  });

  it('rejects an unknown namespace with the active directory hint', async () => {
    const h = createHarness();
    registerNamespaced(h, new StubMcpTool('mcp__tiny__ping'), 'mcp:tiny');

    const result = await runSelect(h, { namespace: 'mcp:missing' });
    expect(result.isError).toBe(true);
    expect(result.output).toContain('Unknown namespace: mcp:missing.');
    expect(result.output).toContain('Active namespaces: mcp:tiny (1 tool)');
  });

  it('pages the namespace directory for an empty call', async () => {
    const h = createHarness();
    registerNamespaced(h, new StubMcpTool('mcp__github__create_issue'), 'mcp:github');
    registerNamespaced(h, new StubMcpTool('mcp__github__delete_repo'), 'mcp:github');
    registerNamespaced(h, new StubMcpTool('plugin__notes__search'), 'plugin:notes');

    const result = await runSelect(h, {});
    expect(result.isError).toBeUndefined();
    expect(result.output).toContain('Tool namespaces (showing 1..2 of 2):');
    expect(result.output).toContain('mcp:github (2 tools)');
    expect(result.output).toContain('plugin:notes (1 tool)');
    expect(result.output).toContain('Browse one with SelectTools({ namespace: "id" }) or search with SelectTools({ query: "keywords" }).');
  });

  it('rejects combining exact names with a query and blank queries', async () => {
    const h = createHarness();
    registerNamespaced(h, new StubMcpTool('mcp__tiny__ping'), 'mcp:tiny');

    const combined = await runSelect(h, { names: ['mcp__tiny__ping'], query: 'ping' });
    expect(combined.isError).toBe(true);
    expect(combined.output).toContain('names cannot be combined with query or namespace');

    const blank = await runSelect(h, { query: '   ' });
    expect(blank.isError).toBe(true);
    expect(blank.output).toContain('non-whitespace');
  });
});

describe('AgentToolSelectService budget degradation', () => {
  beforeEach(() => {
    flagEnabled = true;
  });

  afterEach(() => {
    delete process.env[DEFERRED_TOOLS_ANNOUNCEMENT_MAX_CHARS_ENV];
  });

  function registerNamespacedTool(
    h: Harness,
    tool: StubMcpTool,
    namespace: string,
  ): IDisposable {
    const registration = h.registry.register(tool, {
      source: 'mcp',
      discovery: { namespace },
    });
    disposables.add(registration);
    return registration;
  }

  it('collapses inline rows and truncates the directory inside a tiny announcement budget', async () => {
    process.env[DEFERRED_TOOLS_ANNOUNCEMENT_MAX_CHARS_ENV] = '1500';
    const h = createHarness();
    for (let n = 0; n < 60; n += 1) {
      for (let i = 0; i < 4; i += 1) {
        registerNamespacedTool(h, new StubMcpTool(`mcp__srv${n}__tool_${i}`), `mcp:srv${n}`);
      }
    }

    const first = await announce(h);
    expect(first).toBeDefined();
    expect(first!.length).toBeLessThanOrEqual(1537);
    expect(first).toContain('more namespaces active beyond the prompt budget');
    expect(first).toContain('SelectTools({})');
    expect(first).not.toContain('mcp__srv59__tool_0');

    let settled: string | undefined;
    for (let step = 2; step <= 4; step += 1) {
      settled = await announce(h, step);
      if (settled !== undefined) expect(settled.length).toBeLessThanOrEqual(1537);
    }
    expect(settled).toBeUndefined();

    const deep = h.sut.load(['mcp__srv59__tool_3']);
    expect(deep).toEqual({ toLoad: ['mcp__srv59__tool_3'], alreadyAvailable: [], unknown: [] });
  });
});
