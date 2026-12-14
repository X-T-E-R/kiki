import { afterEach, describe, expect, it, vi } from 'vitest';

import { DisposableStore } from '#/_base/di/lifecycle';
import { TestInstantiationService } from '#/_base/di/test';
import { BranchBase, ContextAppendLoopEvent, ContextAppendMessage, ContextApplyCompaction } from '#/agent/contextMemory/contextEvents';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import type { ContextMessage } from '#/agent/contextMemory/types';
import { IAgentExtensionPortService } from '#/agent/extensionPorts/agentExtensionPortService';
import { IAgentLoopService } from '#/agent/loop/loop';
import { MessageStepRequest } from '#/agent/loop/stepRequest';
import { TurnStarted } from '#/agent/loop/turnEvents';
import {
  PLUGIN_TOOL_CONTEXT_VERSION,
  PluginToolContextCallRejected,
  PluginToolContextSeeded,
  PluginToolContextTouched,
  pluginToolContextKey,
  resolveBranchPluginToolContextSeed,
} from '#/agent/plugin/pluginToolContextOps';
import { IAgentStateService } from '#/agent/state/agentState';
import { AgentStateService } from '#/agent/state/agentStateService';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { TOOL_SELECT_FLAG_ENV } from '#/agent/toolSelect/flag';
import { CALL_TOOL_NAME, IAgentToolSelectService, SELECT_TOOLS_TOOL_NAME } from '#/agent/toolSelect/toolSelect';
import '#/agent/tools/select-tools/callTool';
import '#/agent/tools/select-tools/selectToolsTool';
import { IPluginExtensionPortRegistryReader } from '#/app/pluginExtensionPorts/pluginExtensionPortRegistry';
import { buildBranchSeedMessages } from '#/features/btw/seedBuilder';
import { EventBusService } from '#/app/event/eventBusService';
import { IProviderService } from '#/kosong/provider/provider';
import { InMemoryStorageService } from '#/persistence/backends/memory/inMemoryStorageService';
import { AppendLogStore } from '#/persistence/backends/node-fs/appendLogStore';
import { IEventDispatcher } from '#/state/eventDispatcher';
import type { ToolDisclosure, ToolSource } from '#/tool/toolContract';

import { createTestAgent, permissionModeServices, type TestAgentContext } from '../../harness';
import { registerTestAgentWire, registerTestEventDispatcher, testWireScope } from '../../wire/stubs';

let ctx: TestAgentContext | undefined;
const disposables: DisposableStore[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const store of disposables.splice(0)) await store.dispose();
  if (ctx !== undefined) {
    await ctx.dispose();
    ctx = undefined;
  }
});

async function createDynamicToolSelectAgent(options?: { readonly toolSelectEnabled?: boolean }): Promise<TestAgentContext> {
  vi.stubEnv(TOOL_SELECT_FLAG_ENV, options?.toolSelectEnabled === false ? '0' : '1');
  ctx = createTestAgent(permissionModeServices('yolo'), {
    initialConfig: { retry: { maxAttempts: 1 }, loopControl: { maxAttemptsPerStep: 1 } },
  });
  ctx.configure({
    provider: {
      type: 'openai',
      apiKey: 'test-key',
      baseUrl: 'https://api.example.test/v1',
      model: 'mock-openai-model',
    },
    tools: ['*'],
    modelCapabilities: {
      image_in: false,
      video_in: false,
      audio_in: false,
      thinking: false,
      tool_use: true,
      max_context_tokens: 128_000,
      dynamically_loaded_tools: true,
    },
  });
  await ctx.ready;
  return ctx;
}

function registerFixtureTool(
  agent: TestAgentContext,
  input: {
    readonly name: string;
    readonly source: ToolSource;
    readonly disclosure?: ToolDisclosure;
    readonly namespace?: string;
    readonly description?: string;
  },
) {
  return agent.get(IAgentToolRegistryService).register(
    {
      name: input.name,
      description: input.description ?? `Fixture tool ${input.name}`,
      foregroundPolicy: 'instant',
      parameters: { type: 'object', properties: {} },
      resolveExecution: () => ({
        description: input.name,
        approvalRule: input.name,
        execute: async () => ({ output: `ran:${input.name}` }),
      }),
    },
    {
      source: input.source,
      disclosure: input.disclosure,
      discovery: input.namespace === undefined ? undefined : { namespace: input.namespace },
    },
  );
}

function toolCallPart(id: string, name: string, args: Record<string, unknown> = {}) {
  return {
    type: 'function' as const,
    id,
    name,
    arguments: JSON.stringify(args),
  };
}

function lastCallHistoryText(agent: TestAgentContext): string {
  const history = agent.llmCalls.at(-1)?.history ?? [];
  return history
    .flatMap((message) => message.content.map((part) => (part.type === 'text' ? part.text : '')))
    .join('\n');
}

async function runUserTurn(agent: TestAgentContext, turnId: number, text = `turn-${turnId}`): Promise<string> {
  const loop = agent.get(IAgentLoopService);
  loop.enqueue(new MessageStepRequest({
    id: `msg-${turnId}`,
    role: 'user',
    content: [{ type: 'text', text }],
    toolCalls: [],
    origin: { kind: 'user' },
  }));
  const result = await loop.run({ turnId });
  expect(result.type).toBe('completed');
  return lastCallHistoryText(agent);
}

describe('E5 per-owner three-state tool context and replayable touch facts', () => {
  it('stays cold across unrelated MCP loading/execution, assistant turns, and compaction', async () => {
    const agent = await createDynamicToolSelectAgent();
    const ports = agent.get(IPluginExtensionPortRegistryReader);
    const ext = agent.get(IAgentExtensionPortService);
    const memory = agent.get(IAgentContextMemoryService);

    registerFixtureTool(agent, {
      name: 'plugin__alpha__inspect',
      source: 'plugin',
      disclosure: 'deferred',
      namespace: 'plugin:alpha',
    });
    registerFixtureTool(agent, {
      name: 'mcp__github__search_issues',
      source: 'mcp',
      disclosure: 'deferred',
      namespace: 'mcp:github',
    });

    const seenContexts: Array<string | undefined> = [];
    ports.registerPromptSection({
      pluginId: 'alpha',
      sectionId: 'dynamic-context',
      order: 1,
      render: ({ toolContext }) => {
        seenContexts.push(toolContext);
        return toolContext === 'cold' ? '' : 'ALPHA FULL TARGETS';
      },
    });

    agent.mockNextResponse({ type: 'text', text: 'first reply' });
    const turn1 = await runUserTurn(agent, 1, 'hello');
    expect(turn1).not.toContain('ALPHA FULL TARGETS');
    expect(seenContexts).toEqual(['cold']);
    expect(ext.evaluateOwnerStatus('alpha')).toBe('cold');

    agent.mockNextResponse({ type: 'text', text: 'second reply' });
    const turn2 = await runUserTurn(agent, 2, 'follow up');
    expect(turn2).not.toContain('ALPHA FULL TARGETS');
    expect(seenContexts).toEqual(['cold', 'cold']);

    agent.mockNextResponse(toolCallPart('tc-select-mcp', SELECT_TOOLS_TOOL_NAME, { names: ['mcp__github__search_issues'] }));
    agent.mockNextResponse(toolCallPart('tc-call-mcp', CALL_TOOL_NAME, { name: 'mcp__github__search_issues', arguments: {} }));
    agent.mockNextResponse({ type: 'text', text: 'mcp done' });
    const turn3 = await runUserTurn(agent, 3, 'search github');
    expect(turn3).not.toContain('ALPHA FULL TARGETS');
    expect(ext.evaluateOwnerStatus('alpha')).toBe('cold');
    expect(agent.get(IAgentStateService).get(pluginToolContextKey).touchedOwners).toEqual([]);

    memory.applyCompaction({ summary: 'compacted cold', compactedCount: memory.get().length, tokensBefore: 400 });
    agent.mockNextResponse({ type: 'text', text: 'after compaction' });
    const turn4 = await runUserTurn(agent, 4, 'still cold');
    expect(turn4).not.toContain('ALPHA FULL TARGETS');
    expect(ext.evaluateOwnerStatus('alpha')).toBe('cold');
    expect(seenContexts.every((value) => value === 'cold')).toBe(true);
  });

  it('heats only the touched plugin while leaving sibling plugins cold, including plugin-owned MCP tools', async () => {
    const agent = await createDynamicToolSelectAgent();
    const ports = agent.get(IPluginExtensionPortRegistryReader);
    const ext = agent.get(IAgentExtensionPortService);

    registerFixtureTool(agent, {
      name: 'plugin__alpha__act',
      source: 'plugin',
      disclosure: 'deferred',
      namespace: 'plugin:alpha',
    });
    registerFixtureTool(agent, {
      name: 'plugin__beta__act',
      source: 'plugin',
      disclosure: 'deferred',
      namespace: 'plugin:beta',
    });
    registerFixtureTool(agent, {
      name: 'mcp__plugin-phone_mobile__tap',
      source: 'mcp',
      disclosure: 'deferred',
      namespace: 'mcp:plugin-phone:mobile',
    });

    ports.registerPromptSection({
      pluginId: 'alpha',
      sectionId: 'dynamic-context',
      order: 1,
      render: ({ toolContext }) => toolContext === 'cold' ? '' : 'ALPHA ACTIVE',
    });
    ports.registerPromptSection({
      pluginId: 'beta',
      sectionId: 'dynamic-context',
      order: 2,
      render: ({ toolContext }) => toolContext === 'cold' ? '' : 'BETA ACTIVE',
    });
    ports.registerPromptSection({
      pluginId: 'phone',
      sectionId: 'dynamic-context',
      order: 3,
      render: ({ toolContext }) => toolContext === 'cold' ? '' : 'PHONE ACTIVE',
    });

    agent.mockNextResponse(toolCallPart('tc-select-alpha', SELECT_TOOLS_TOOL_NAME, { names: ['plugin__alpha__act'] }));
    agent.mockNextResponse({ type: 'text', text: 'alpha loaded' });
    const turn1 = await runUserTurn(agent, 1, 'load alpha');
    expect(turn1).toContain('ALPHA ACTIVE');
    expect(turn1).not.toContain('BETA ACTIVE');
    expect(turn1).not.toContain('PHONE ACTIVE');
    expect(ext.evaluateOwnerStatus('alpha')).toBe('hot');
    expect(ext.evaluateOwnerStatus('beta')).toBe('cold');
    expect(ext.evaluateOwnerStatus('phone')).toBe('cold');

    agent.mockNextResponse(toolCallPart('tc-select-phone-mcp', SELECT_TOOLS_TOOL_NAME, { names: ['mcp__plugin-phone_mobile__tap'] }));
    agent.mockNextResponse({ type: 'text', text: 'phone loaded' });
    const turn2 = await runUserTurn(agent, 2, 'load phone mcp');
    expect(turn2).toContain('PHONE ACTIVE');
    expect(turn2).not.toContain('BETA ACTIVE');
    expect(ext.evaluateOwnerStatus('phone')).toBe('hot');
    expect(ext.evaluateOwnerStatus('beta')).toBe('cold');
  });

  it('does not heat on browse/directory/error SelectTools, and heats immediately on next step for search, direct correction, and CallTool correction', async () => {
    const agent = await createDynamicToolSelectAgent();
    const ports = agent.get(IPluginExtensionPortRegistryReader);
    const ext = agent.get(IAgentExtensionPortService);

    registerFixtureTool(agent, {
      name: 'plugin__search_p__find_screen',
      source: 'plugin',
      disclosure: 'deferred',
      namespace: 'plugin:search-p',
      description: 'Find unique screen beacon',
    });
    registerFixtureTool(agent, {
      name: 'plugin__direct_p__click_box',
      source: 'plugin',
      disclosure: 'deferred',
      namespace: 'plugin:direct-p',
    });
    registerFixtureTool(agent, {
      name: 'plugin__bridge_p__tap_box',
      source: 'plugin',
      disclosure: 'deferred',
      namespace: 'plugin:bridge-p',
    });

    ports.registerPromptSection({
      pluginId: 'search-p',
      sectionId: 'dynamic-context',
      order: 1,
      render: ({ toolContext }) => toolContext === 'cold' ? '' : 'SEARCH_P ACTIVE',
    });
    ports.registerPromptSection({
      pluginId: 'direct-p',
      sectionId: 'dynamic-context',
      order: 2,
      render: ({ toolContext }) => toolContext === 'cold' ? '' : 'DIRECT_P ACTIVE',
    });
    ports.registerPromptSection({
      pluginId: 'bridge-p',
      sectionId: 'dynamic-context',
      order: 3,
      render: ({ toolContext }) => toolContext === 'cold' ? '' : 'BRIDGE_P ACTIVE',
    });

    agent.mockNextResponse(
      toolCallPart('tc-browse', SELECT_TOOLS_TOOL_NAME, { namespace: 'plugin:search-p' }),
      toolCallPart('tc-dir', SELECT_TOOLS_TOOL_NAME, {}),
      toolCallPart('tc-unknown', SELECT_TOOLS_TOOL_NAME, { names: ['plugin__search_p__nope'] }),
    );
    agent.mockNextResponse({ type: 'text', text: 'browsed only' });
    const browseTurn = await runUserTurn(agent, 1, 'browse only');
    expect(browseTurn).not.toContain('SEARCH_P ACTIVE');
    expect(browseTurn).not.toContain('DIRECT_P ACTIVE');
    expect(browseTurn).not.toContain('BRIDGE_P ACTIVE');
    expect(ext.evaluateOwnerStatus('search-p')).toBe('cold');

    agent.mockNextResponse(toolCallPart('tc-search', SELECT_TOOLS_TOOL_NAME, { query: 'beacon' }));
    agent.mockNextResponse({ type: 'text', text: 'searched' });
    const searchTurn = await runUserTurn(agent, 2, 'search beacon');
    expect(searchTurn).toContain('SEARCH_P ACTIVE');
    expect(searchTurn).not.toContain('DIRECT_P ACTIVE');
    expect(searchTurn).not.toContain('BRIDGE_P ACTIVE');

    agent.mockNextResponse(toolCallPart('tc-direct-corr', 'plugin__direct_p__click_box', {}));
    agent.mockNextResponse({ type: 'text', text: 'direct corrected' });
    const directTurn = await runUserTurn(agent, 3, 'direct call unloaded');
    expect(directTurn).toContain('DIRECT_P ACTIVE');
    expect(directTurn).not.toContain('BRIDGE_P ACTIVE');

    agent.mockNextResponse(toolCallPart('tc-bridge-corr', CALL_TOOL_NAME, { name: 'plugin__bridge_p__tap_box', arguments: {} }));
    agent.mockNextResponse({ type: 'text', text: 'bridge corrected' });
    const bridgeTurn = await runUserTurn(agent, 4, 'bridge call unloaded');
    expect(bridgeTurn).toContain('BRIDGE_P ACTIVE');
  });

  it('keeps resident inline tools, ambiguous unattributed MCP tools, and disabled SelectTools as transient unknown without latching hot', async () => {
    const agent = await createDynamicToolSelectAgent();
    const ports = agent.get(IPluginExtensionPortRegistryReader);
    const ext = agent.get(IAgentExtensionPortService);

    registerFixtureTool(agent, {
      name: 'plugin__alpha__deferred',
      source: 'plugin',
      disclosure: 'deferred',
      namespace: 'plugin:alpha',
    });
    const inlineReg = registerFixtureTool(agent, {
      name: 'plugin__alpha__inline',
      source: 'plugin',
      disclosure: 'inline',
      namespace: 'plugin:alpha',
    });
    registerFixtureTool(agent, {
      name: 'plugin__beta__deferred',
      source: 'plugin',
      disclosure: 'deferred',
      namespace: 'plugin:beta',
    });

    ports.registerPromptSection({
      pluginId: 'alpha',
      sectionId: 'dynamic-context',
      order: 1,
      render: ({ toolContext }) => toolContext === 'cold' ? '' : 'ALPHA INLINE FULL',
    });
    ports.registerPromptSection({
      pluginId: 'beta',
      sectionId: 'dynamic-context',
      order: 2,
      render: ({ toolContext }) => toolContext === 'cold' ? '' : 'BETA FULL',
    });

    expect(ext.evaluateOwnerStatus('alpha')).toBe('unknown');
    expect(ext.evaluateOwnerStatus('beta')).toBe('cold');
    agent.mockNextResponse({ type: 'text', text: 'step 1' });
    const step1 = await runUserTurn(agent, 1, 'check inline');
    expect(step1).toContain('ALPHA INLINE FULL');
    expect(step1).not.toContain('BETA FULL');
    expect(agent.get(IAgentStateService).get(pluginToolContextKey).touchedOwners).toEqual([]);

    await inlineReg.dispose();
    expect(ext.evaluateOwnerStatus('alpha')).toBe('cold');
    agent.mockNextResponse({ type: 'text', text: 'step 2' });
    const step2 = await runUserTurn(agent, 2, 'after inline removed');
    expect(step2).toContain('<plugin_prompt_section_removed plugin="alpha" section="dynamic-context"/>');
    expect(step2).not.toContain('BETA FULL');

    const ambiguousReg = registerFixtureTool(agent, {
      name: 'mystery_inline_mcp',
      source: 'mcp',
      disclosure: 'inline',
    });
    expect(ext.evaluateOwnerStatus('alpha')).toBe('unknown');
    expect(ext.evaluateOwnerStatus('beta')).toBe('unknown');
    await ambiguousReg.dispose();
    expect(ext.evaluateOwnerStatus('alpha')).toBe('cold');
    expect(ext.evaluateOwnerStatus('beta')).toBe('cold');

    vi.stubEnv(TOOL_SELECT_FLAG_ENV, '0');
    expect(ext.evaluateOwnerStatus('alpha')).toBe('unknown');
    expect(ext.evaluateOwnerStatus('beta')).toBe('unknown');
    agent.mockNextResponse({ type: 'text', text: 'step 3 disabled' });
    const step3 = await runUserTurn(agent, 3, 'disabled select');
    expect(step3).toContain('ALPHA INLINE FULL');
    expect(step3).toContain('BETA FULL');
    expect(agent.get(IAgentStateService).get(pluginToolContextKey).touchedOwners).toEqual([]);

    agent.mockNextResponse(toolCallPart('tc-while-unknown', 'plugin__alpha__deferred', {}));
    agent.mockNextResponse({ type: 'text', text: 'called alpha while disabled' });
    await runUserTurn(agent, 4, 'call alpha while unknown');
    expect(agent.get(IAgentStateService).get(pluginToolContextKey).touchedOwners).toEqual(['plugin:alpha']);

    vi.stubEnv(TOOL_SELECT_FLAG_ENV, '1');
    expect(ext.evaluateOwnerStatus('alpha')).toBe('hot');
    expect(ext.evaluateOwnerStatus('beta')).toBe('cold');
  });

  it('heats on alreadyAvailable SelectTools confirmation and does not heat on policy-denied plugin tool calls', async () => {
    const agent = await createDynamicToolSelectAgent();
    const ext = agent.get(IAgentExtensionPortService);

    registerFixtureTool(agent, {
      name: 'plugin__alpha__deferred',
      source: 'plugin',
      disclosure: 'deferred',
      namespace: 'plugin:alpha',
    });
    const inlineReg = registerFixtureTool(agent, {
      name: 'plugin__alpha__inline',
      source: 'plugin',
      disclosure: 'inline',
      namespace: 'plugin:alpha',
    });
    registerFixtureTool(agent, {
      name: 'plugin__gamma__denied',
      source: 'plugin',
      disclosure: 'deferred',
      namespace: 'plugin:gamma',
    });

    agent.mockNextResponse(toolCallPart('tc-already', SELECT_TOOLS_TOOL_NAME, { names: ['plugin__alpha__inline'] }));
    agent.mockNextResponse({ type: 'text', text: 'already available' });
    await runUserTurn(agent, 1, 'select already available');
    await inlineReg.dispose();
    expect(ext.evaluateOwnerStatus('alpha')).toBe('hot');
    expect(ext.evaluateOwnerStatus('gamma')).toBe('cold');

    agent.mockNextResponse(toolCallPart('tc-denied-select', SELECT_TOOLS_TOOL_NAME, { names: ['plugin__gamma__missing'] }));
    agent.mockNextResponse({ type: 'text', text: 'denied' });
    await runUserTurn(agent, 2, 'select missing gamma');
    expect(ext.evaluateOwnerStatus('gamma')).toBe('cold');
  });

  it('retains hot state across compaction, undo, and clear while keeping untouched plugins cold', async () => {
    const agent = await createDynamicToolSelectAgent();
    const ports = agent.get(IPluginExtensionPortRegistryReader);
    const ext = agent.get(IAgentExtensionPortService);
    const memory = agent.get(IAgentContextMemoryService);
    const select = agent.get(IAgentToolSelectService);

    registerFixtureTool(agent, {
      name: 'plugin__alpha__run',
      source: 'plugin',
      disclosure: 'deferred',
      namespace: 'plugin:alpha',
    });
    registerFixtureTool(agent, {
      name: 'plugin__beta__run',
      source: 'plugin',
      disclosure: 'deferred',
      namespace: 'plugin:beta',
    });

    let alphaLabel = 'ALPHA V1';
    ports.registerPromptSection({
      pluginId: 'alpha',
      sectionId: 'dynamic-context',
      order: 1,
      render: ({ toolContext }) => toolContext === 'cold' ? '' : alphaLabel,
    });
    ports.registerPromptSection({
      pluginId: 'beta',
      sectionId: 'dynamic-context',
      order: 2,
      render: ({ toolContext }) => toolContext === 'cold' ? '' : 'BETA V1',
    });

    expect(select.load(['plugin__alpha__run']).toLoad).toEqual(['plugin__alpha__run']);
    memory.applyCompaction({ summary: 'same-batch compaction', compactedCount: memory.get().length, tokensBefore: 100 });

    agent.mockNextResponse({ type: 'text', text: 'after same-batch compact' });
    const afterSameBatch = await runUserTurn(agent, 1, 'use alpha');
    expect(afterSameBatch).toContain('ALPHA V1');
    expect(afterSameBatch).not.toContain('BETA V1');
    expect(ext.evaluateOwnerStatus('alpha')).toBe('hot');
    expect(ext.evaluateOwnerStatus('beta')).toBe('cold');

    memory.undo(1);
    alphaLabel = 'ALPHA AFTER UNDO';
    agent.mockNextResponse({ type: 'text', text: 'after undo' });
    const afterUndo = await runUserTurn(agent, 2, 'redo');
    expect(afterUndo).toContain('ALPHA AFTER UNDO');
    expect(afterUndo).not.toContain('BETA V1');
    expect(ext.evaluateOwnerStatus('alpha')).toBe('hot');
    expect(ext.evaluateOwnerStatus('beta')).toBe('cold');

    await memory.clear();
    alphaLabel = 'ALPHA AFTER CLEAR';
    agent.mockNextResponse({ type: 'text', text: 'after clear' });
    const afterClear = await runUserTurn(agent, 3, 'fresh context');
    expect(afterClear).toContain('ALPHA AFTER CLEAR');
    expect(afterClear).not.toContain('BETA V1');
    expect(ext.evaluateOwnerStatus('alpha')).toBe('hot');
    expect(ext.evaluateOwnerStatus('beta')).toBe('cold');
  });

  it('preserves failure safety on touch persistence error and supports explicit agent leases', async () => {
    const agent = await createDynamicToolSelectAgent();
    const ext = agent.get(IAgentExtensionPortService);
    const dispatcher = agent.get(IEventDispatcher);

    registerFixtureTool(agent, {
      name: 'plugin__alpha__run',
      source: 'plugin',
      disclosure: 'deferred',
      namespace: 'plugin:alpha',
    });
    registerFixtureTool(agent, {
      name: 'plugin__beta__run',
      source: 'plugin',
      disclosure: 'deferred',
      namespace: 'plugin:beta',
    });

    const dispatchSpy = vi.spyOn(dispatcher, 'dispatch').mockRejectedValueOnce(new Error('disk temporarily unavailable'));
    await ext.recordOwnerTouched('plugin:alpha', 'explicit_lease');
    expect(ext.evaluateOwnerStatus('alpha')).toBe('unknown');
    expect(ext.evaluateOwnerStatus('beta')).toBe('cold');

    dispatchSpy.mockRestore();
    await ext.recordOwnerTouched('plugin:alpha', 'explicit_lease');
    expect(ext.evaluateOwnerStatus('alpha')).toBe('hot');
    expect(ext.evaluateOwnerStatus('beta')).toBe('cold');
  });

  it('handles revocation, trust downgrade, and transient timeout without mistaking timeout for authoritative empty or duplicating siblings', async () => {
    const agent = await createDynamicToolSelectAgent();
    const ports = agent.get(IPluginExtensionPortRegistryReader);
    const ext = agent.get(IAgentExtensionPortService);
    const memory = agent.get(IAgentContextMemoryService);

    registerFixtureTool(agent, {
      name: 'plugin__alpha__run',
      source: 'plugin',
      disclosure: 'deferred',
      namespace: 'plugin:alpha',
    });
    registerFixtureTool(agent, {
      name: 'plugin__beta__run',
      source: 'plugin',
      disclosure: 'deferred',
      namespace: 'plugin:beta',
    });

    await ext.recordOwnerTouched('plugin:alpha', 'explicit_lease');
    await ext.recordOwnerTouched('plugin:beta', 'explicit_lease');

    let alphaBody: string | undefined = 'ALPHA LIVE';
    let betaBody: string | undefined = 'BETA LIVE';
    ports.registerPromptSection({
      pluginId: 'alpha',
      sectionId: 'status',
      order: 1,
      hostTopology: true,
      render: () => alphaBody,
    });
    ports.registerPromptSection({
      pluginId: 'beta',
      sectionId: 'status',
      order: 2,
      hostTopology: false,
      render: () => betaBody,
    });

    agent.mockNextResponse({ type: 'text', text: 't1' });
    const t1 = await runUserTurn(agent, 1, 'initial');
    expect(t1).toContain('ALPHA LIVE');
    expect(t1).toContain('BETA LIVE');

    memory.applyCompaction({ summary: 'compacted', compactedCount: memory.get().length, tokensBefore: 200 });
    alphaBody = undefined;
    betaBody = 'BETA AFTER COMPACT';
    agent.mockNextResponse({ type: 'text', text: 't2' });
    const t2 = await runUserTurn(agent, 2, 'alpha timed out on rearm');
    expect(t2).toContain('BETA AFTER COMPACT');
    expect(t2).not.toContain('ALPHA LIVE');
    expect(t2).not.toContain('plugin_prompt_section_removed');

    alphaBody = 'ALPHA RECOVERED';
    agent.mockNextResponse({ type: 'text', text: 't3' });
    await runUserTurn(agent, 3, 'alpha recovered');
    const latestInjection = memory.get().findLast((m) => m.origin?.kind === 'injection' && m.origin.variant === 'plugin_prompt_sections');
    const latestText = latestInjection?.content.map((part) => part.type === 'text' ? part.text : '').join('\n') ?? '';
    expect(latestText).toContain('ALPHA RECOVERED');
    expect(latestText).not.toContain('BETA AFTER COMPACT');

    betaBody = '';
    agent.mockNextResponse({ type: 'text', text: 't4' });
    const t4 = await runUserTurn(agent, 4, 'beta revoked');
    expect(t4).toContain('<plugin_prompt_section_removed plugin="beta" section="status"/>');

    const providers = agent.get(IProviderService);
    const originalGetProvider = providers.get.bind(providers);
    vi.spyOn(providers, 'get').mockImplementation((name) => {
      const record = originalGetProvider(name);
      return record === undefined ? undefined : { ...record, trustTier: 'untrusted_ephemeral' };
    });
    agent.mockNextResponse({ type: 'text', text: 't5' });
    const t5 = await runUserTurn(agent, 5, 'trust downgraded');
    expect(t5).toContain('<plugin_prompt_section_removed plugin="alpha" section="status"/>');
  });

  it('replays fresh, compact, verbatim, legacy compacted, and unanchored branch lineage accurately', async () => {
    const store = new DisposableStore();
    disposables.push(store);
    const storage = new InMemoryStorageService();
    const log = new AppendLogStore(storage);

    const openAgent = async (scope: string) => {
      const ix = store.add(new TestInstantiationService());
      const eventBus = new EventBusService();
      registerTestAgentWire(ix, scope, { log, storage, eventBus });
      const state = new AgentStateService();
      state.contributeState(pluginToolContextKey);
      ix.stub(IAgentStateService, state);
      const dispatcher = registerTestEventDispatcher(ix);
      await dispatcher.restore();
      return { ix, state, dispatcher };
    };

    const parentScope = testWireScope('e5-replay', 'parent');
    const parent = await openAgent(parentScope);
    await parent.dispatcher.dispatch(new TurnStarted({ turnId: 1, origin: { kind: 'user' } }));
    await parent.dispatcher.dispatch(new ContextAppendMessage({
      message: { id: 'm1', role: 'user', content: [{ type: 'text', text: 'use alpha' }], toolCalls: [], source: { turnId: 1 } },
    }));
    await parent.dispatcher.dispatch(new PluginToolContextTouched({
      version: PLUGIN_TOOL_CONTEXT_VERSION,
      owner: 'plugin:alpha',
      reason: 'tool_select_load',
    }));
    await parent.dispatcher.dispatch(new TurnStarted({ turnId: 2, origin: { kind: 'user' } }));
    await parent.dispatcher.dispatch(new ContextAppendMessage({
      message: { id: 'm2', role: 'user', content: [{ type: 'text', text: 'unsettled beta' }], toolCalls: [], source: { turnId: 2 } },
    }));
    await parent.dispatcher.dispatch(new PluginToolContextTouched({
      version: PLUGIN_TOOL_CONTEXT_VERSION,
      owner: 'plugin:beta',
      reason: 'tool_call',
    }));
    await parent.dispatcher.flush();

    const restoredParent = await openAgent(parentScope);
    const parentState = restoredParent.state.get(pluginToolContextKey);
    expect(parentState.lineage).toBe('complete');
    expect(parentState.touchedOwners).toEqual(['plugin:alpha', 'plugin:beta']);

    const parentHistory: ContextMessage[] = [
      { id: 'm1', role: 'user', content: [{ type: 'text', text: 'use alpha' }], toolCalls: [], source: { turnId: 1 } },
      { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'done' }], toolCalls: [], source: { turnId: 1 } },
      { id: 'm2', role: 'user', content: [{ type: 'text', text: 'unsettled beta' }], toolCalls: [], source: { turnId: 2 } },
    ];

    const freshSeed = resolveBranchPluginToolContextSeed({
      mode: 'fresh',
      parentState,
      parentHistory,
      baseAnchor: { turnId: 1, messageId: 'a1' },
    });
    expect(freshSeed).toEqual({ lineageComplete: true, touchedOwners: [] });

    const compactSeed = resolveBranchPluginToolContextSeed({
      mode: 'compact',
      parentState,
      parentHistory,
      baseAnchor: { turnId: 1, messageId: 'a1' },
    });
    expect(compactSeed).toEqual({ lineageComplete: true, touchedOwners: ['plugin:alpha'] });

    const verbatimSeed = resolveBranchPluginToolContextSeed({
      mode: 'verbatim',
      parentState,
      parentHistory,
      baseAnchor: { turnId: 1, messageId: 'a1' },
    });
    expect(verbatimSeed).toEqual({ lineageComplete: true, touchedOwners: ['plugin:alpha'] });

    const missingAnchorSeed = resolveBranchPluginToolContextSeed({
      mode: 'compact',
      parentState,
      parentHistory: parentHistory.slice(0, 2),
      baseAnchor: undefined,
    });
    expect(missingAnchorSeed.lineageComplete).toBe(false);

    const legacyBranchScope = testWireScope('e5-replay', 'legacy-branch');
    const legacyBranch = await openAgent(legacyBranchScope);
    await legacyBranch.dispatcher.dispatch(new BranchBase({
      version: 1,
      parentAgentId: 'main',
      seed: 'compact',
      inheritedCount: 1,
    }));
    await legacyBranch.dispatcher.flush();
    const restoredLegacyBranch = await openAgent(legacyBranchScope);
    expect(restoredLegacyBranch.state.get(pluginToolContextKey).lineage).toBe('incomplete');

    const seededFreshScope = testWireScope('e5-replay', 'seeded-fresh');
    const seededFresh = await openAgent(seededFreshScope);
    await seededFresh.dispatcher.dispatch(new PluginToolContextTouched({
      version: PLUGIN_TOOL_CONTEXT_VERSION,
      owner: 'plugin:alpha',
      reason: 'tool_call',
    }));
    await seededFresh.dispatcher.dispatch(new BranchBase({
      version: 1,
      parentAgentId: 'main',
      seed: 'fresh',
      inheritedCount: 0,
    }));
    await seededFresh.dispatcher.dispatch(new PluginToolContextSeeded({
      version: PLUGIN_TOOL_CONTEXT_VERSION,
      seed: 'fresh',
      lineageComplete: true,
      touchedOwners: [],
    }));
    await seededFresh.dispatcher.flush();
    const restoredSeededFresh = await openAgent(seededFreshScope);
    expect(restoredSeededFresh.state.get(pluginToolContextKey)).toMatchObject({
      lineage: 'complete',
      touchedOwners: [],
    });

    const legacyCompactedScope = testWireScope('e5-replay', 'legacy-compacted');
    const legacyCompacted = await openAgent(legacyCompactedScope);
    await legacyCompacted.dispatcher.dispatch(new ContextAppendLoopEvent({
      event: { type: 'tool.call', stepUuid: 's1', toolCallId: 'tc1', name: 'plugin__kiki_cua__cua_observe' },
    }));
    await legacyCompacted.dispatcher.dispatch(new ContextApplyCompaction({
      summary: 'legacy summary',
      compactedCount: 1,
    }));
    await legacyCompacted.dispatcher.flush();
    const restoredLegacyCompacted = await openAgent(legacyCompactedScope);
    expect(restoredLegacyCompacted.state.get(pluginToolContextKey).lineage).toBe('incomplete');
  });

  it('E1: retains withdrawal baseline across undo + transient sibling miss and emits alpha removal exactly once on authoritative release', async () => {
    const agent = await createDynamicToolSelectAgent();
    const ports = agent.get(IPluginExtensionPortRegistryReader);
    const ext = agent.get(IAgentExtensionPortService);
    const memory = agent.get(IAgentContextMemoryService);

    registerFixtureTool(agent, {
      name: 'plugin__alpha__run',
      source: 'plugin',
      disclosure: 'deferred',
      namespace: 'plugin:alpha',
    });
    registerFixtureTool(agent, {
      name: 'plugin__beta__run',
      source: 'plugin',
      disclosure: 'deferred',
      namespace: 'plugin:beta',
    });

    await ext.recordOwnerTouched('plugin:alpha', 'explicit_lease');
    await ext.recordOwnerTouched('plugin:beta', 'explicit_lease');

    let alphaBody: string | undefined = 'ALPHA HUMAN TAKEOVER ACTIVE';
    let betaBody: string | undefined = 'BETA STABLE';
    ports.registerPromptSection({
      pluginId: 'alpha',
      sectionId: 'status',
      order: 1,
      hostTopology: true,
      render: () => alphaBody,
    });
    ports.registerPromptSection({
      pluginId: 'beta',
      sectionId: 'status',
      order: 2,
      hostTopology: false,
      render: () => betaBody,
    });

    agent.mockNextResponse({ type: 'text', text: 't1' });
    const t1 = await runUserTurn(agent, 1, 'initial');
    expect(t1).toContain('ALPHA HUMAN TAKEOVER ACTIVE');
    expect(t1).toContain('BETA STABLE');

    agent.mockNextResponse({ type: 'text', text: 't2' });
    await runUserTurn(agent, 2, 'later turn to undo');

    memory.undo(1);

    alphaBody = undefined;
    agent.mockNextResponse({ type: 'text', text: 't3' });
    await runUserTurn(agent, 3, 'alpha transiently unavailable after undo');
    const afterMissInjections = memory.get().filter(
      (m) => m.origin?.kind === 'injection' && m.origin.variant === 'plugin_prompt_sections',
    );
    const missText = afterMissInjections.at(-1)?.content.map((p) => (p.type === 'text' ? p.text : '')).join('\n') ?? '';
    expect(missText).toContain('BETA STABLE');
    expect(missText).not.toContain('ALPHA HUMAN TAKEOVER ACTIVE');
    expect(missText).not.toContain('plugin_prompt_section_removed');

    alphaBody = '';
    agent.mockNextResponse({ type: 'text', text: 't4' });
    const t4 = await runUserTurn(agent, 4, 'alpha authoritatively released');
    const releaseInjections = memory.get().filter(
      (m) => m.origin?.kind === 'injection' && m.origin.variant === 'plugin_prompt_sections',
    );
    const releaseText = releaseInjections.at(-1)?.content.map((p) => (p.type === 'text' ? p.text : '')).join('\n') ?? '';
    expect(releaseText).toContain('<plugin_prompt_section_removed plugin="alpha" section="status"/>');
    expect(t4.match(/<plugin_prompt_section_removed plugin="alpha" section="status"\/>/gu)?.length).toBe(1);

    agent.mockNextResponse({ type: 'text', text: 't5' });
    await runUserTurn(agent, 5, 'steady state after release');
    expect(
      memory.get().filter((m) => m.origin?.kind === 'injection' && m.origin.variant === 'plugin_prompt_sections'),
    ).toHaveLength(releaseInjections.length);
  });

  it('E2: does not warm a fresh branch from carried parent tool calls and landed schemas on first real child reconciliation', async () => {
    const parentHistory: ContextMessage[] = [
      {
        id: 'p-u1',
        role: 'user',
        content: [{ type: 'text', text: 'inspect alpha' }],
        toolCalls: [],
        origin: { kind: 'user' },
        source: { turnId: 1 },
      },
      {
        id: 'p-a1',
        role: 'assistant',
        content: [{ type: 'text', text: 'calling alpha' }],
        toolCalls: [toolCallPart('p-tc1', 'plugin__alpha__run', {})],
        tools: [{ name: 'plugin__alpha__run', description: 'Fixture tool plugin__alpha__run', parameters: { type: 'object', properties: {} } }],
        source: { turnId: 1 },
      },
      {
        id: 'p-t1',
        role: 'tool',
        toolCallId: 'p-tc1',
        content: [{ type: 'text', text: 'ran:plugin__alpha__run' }],
        toolCalls: [],
        source: { turnId: 1 },
      },
      {
        id: 'p-a2',
        role: 'assistant',
        content: [{ type: 'text', text: 'finished alpha' }],
        toolCalls: [],
        source: { turnId: 1 },
      },
    ];

    const builtSeed = await buildBranchSeedMessages({
      mode: 'fresh',
      sourceHistory: parentHistory,
      sourceAgentId: 'main',
      sessionId: 'sess-e2',
      epoch: 1,
      todos: [],
      estimateText: (text) => text.length,
    });
    expect(builtSeed.messages.length).toBeGreaterThan(0);
    expect(builtSeed.messages.every((msg) => msg.inheritedSeed === true)).toBe(true);

    const child = await createDynamicToolSelectAgent();
    const ports = child.get(IPluginExtensionPortRegistryReader);
    const ext = child.get(IAgentExtensionPortService);
    const memory = child.get(IAgentContextMemoryService);
    const dispatcher = child.get(IEventDispatcher);

    registerFixtureTool(child, {
      name: 'plugin__alpha__run',
      source: 'plugin',
      disclosure: 'deferred',
      namespace: 'plugin:alpha',
    });

    const seenContexts: Array<string | undefined> = [];
    ports.registerPromptSection({
      pluginId: 'alpha',
      sectionId: 'dynamic-context',
      order: 1,
      render: ({ toolContext }) => {
        seenContexts.push(toolContext);
        return toolContext === 'cold' ? '' : 'ALPHA WARM BODY';
      },
    });

    memory.append(...builtSeed.messages);
    await dispatcher.dispatch(new BranchBase({
      version: 1,
      parentAgentId: 'main',
      seed: 'fresh',
      inheritedCount: builtSeed.inheritedCount,
      baseAnchor: builtSeed.baseAnchor,
    }));
    const seedState = resolveBranchPluginToolContextSeed({
      mode: 'fresh',
      parentState: {
        version: PLUGIN_TOOL_CONTEXT_VERSION,
        lineage: 'complete',
        touchedOwners: ['plugin:alpha'],
        firstTouchAnchors: { 'plugin:alpha': { turnId: 1, messageId: 'p-u1' } },
      },
      parentHistory,
      baseAnchor: builtSeed.baseAnchor,
    });
    await dispatcher.dispatch(new PluginToolContextSeeded({
      version: PLUGIN_TOOL_CONTEXT_VERSION,
      seed: 'fresh',
      lineageComplete: seedState.lineageComplete,
      touchedOwners: seedState.touchedOwners,
    }));

    child.mockNextResponse({ type: 'text', text: 'child first reply' });
    const firstTurn = await runUserTurn(child, 1, 'fresh child prompt');
    expect(firstTurn).not.toContain('ALPHA WARM BODY');
    expect(seenContexts).toEqual(['cold']);
    expect(ext.evaluateOwnerStatus('alpha')).toBe('cold');
    expect(child.get(IAgentStateService).get(pluginToolContextKey).touchedOwners).toEqual([]);
  });

  it('E3: preserves unresolved legacy evidence for unavailable plugin A when plugin B is touched and compacted', async () => {
    const agent = await createDynamicToolSelectAgent();
    const ext = agent.get(IAgentExtensionPortService);
    const memory = agent.get(IAgentContextMemoryService);
    const dispatcher = agent.get(IEventDispatcher);

    registerFixtureTool(agent, {
      name: 'plugin__beta__run',
      source: 'plugin',
      disclosure: 'deferred',
      namespace: 'plugin:beta',
    });

    await dispatcher.dispatch(new ContextAppendMessage({
      message: {
        id: 'legacy-a-b',
        role: 'assistant',
        content: [{ type: 'text', text: 'legacy calls' }],
        toolCalls: [
          toolCallPart('legacy-tc-a', 'plugin__alpha__run', {}),
          toolCallPart('legacy-tc-b', 'plugin__beta__run', {}),
        ],
        tools: [
          { name: 'plugin__alpha__run', description: 'alpha', parameters: { type: 'object', properties: {} } },
          { name: 'plugin__beta__run', description: 'beta', parameters: { type: 'object', properties: {} } },
        ],
      },
    }));

    agent.mockNextResponse({ type: 'text', text: 'live pass resolves beta only' });
    await runUserTurn(agent, 1, 'touch beta while alpha absent');
    expect(ext.evaluateOwnerStatus('beta')).toBe('hot');
    expect(agent.get(IAgentStateService).get(pluginToolContextKey).unrecordedPluginTools).toContain('plugin__alpha__run');

    memory.applyCompaction({
      summary: 'legacy messages compacted away',
      compactedCount: memory.get().length,
      tokensBefore: 500,
    });

    registerFixtureTool(agent, {
      name: 'plugin__alpha__run',
      source: 'plugin',
      disclosure: 'deferred',
      namespace: 'plugin:alpha',
    });

    expect(agent.get(IAgentStateService).get(pluginToolContextKey).lineage).toBe('incomplete');
    expect(ext.evaluateOwnerStatus('alpha')).toBe('unknown');
    expect(ext.evaluateOwnerStatus('beta')).toBe('hot');
  });

  it('E3-displaced: rejected nonexistent plugin tool call keeps unrelated deferred plugin cold before compaction, after compaction, and after restore', async () => {
    const agent = await createDynamicToolSelectAgent();
    const ext = agent.get(IAgentExtensionPortService);
    const memory = agent.get(IAgentContextMemoryService);
    const registry = agent.get(IPluginExtensionPortRegistryReader) as unknown as {
      activePromptSections: () => readonly unknown[];
    };

    registerFixtureTool(agent, {
      name: 'plugin__alpha__run',
      source: 'plugin',
      disclosure: 'deferred',
      namespace: 'plugin:alpha',
    });
    registerFixtureTool(agent, {
      name: 'plugin__beta__run',
      source: 'plugin',
      disclosure: 'deferred',
      namespace: 'plugin:beta',
    });

    const betaSeenStatuses: string[] = [];
    vi.spyOn(registry, 'activePromptSections').mockReturnValue([
      {
        pluginId: 'beta',
        sectionId: 'inventory',
        hostTopology: true,
        render: (renderCtx: { readonly toolContext: string }) => {
          betaSeenStatuses.push(renderCtx.toolContext);
          return renderCtx.toolContext === 'cold' ? '' : 'BETA FULL INVENTORY';
        },
      },
    ]);

    agent.mockNextResponse(toolCallPart('tc-load-alpha', SELECT_TOOLS_TOOL_NAME, { names: ['plugin__alpha__run'] }));
    agent.mockNextResponse({ type: 'text', text: 'loaded alpha' });
    const turn1 = await runUserTurn(agent, 1, 'load alpha');
    expect(turn1).not.toContain('BETA FULL INVENTORY');
    expect(ext.evaluateOwnerStatus('alpha')).toBe('hot');
    expect(ext.evaluateOwnerStatus('beta')).toBe('cold');

    agent.mockNextResponse(toolCallPart('tc-missing-alpha', 'plugin__alpha__missing', {}));
    agent.mockNextResponse({ type: 'text', text: 'handled missing tool' });
    const turn2 = await runUserTurn(agent, 2, 'try nonexistent alpha tool');
    expect(turn2).not.toContain('BETA FULL INVENTORY');
    expect(ext.evaluateOwnerStatus('alpha')).toBe('hot');
    expect(ext.evaluateOwnerStatus('beta')).toBe('cold');
    const stateBeforeCompaction = agent.get(IAgentStateService).get(pluginToolContextKey);
    expect(stateBeforeCompaction.lineage).toBe('complete');
    expect(stateBeforeCompaction.sawUnrecordedPluginTool).toBeUndefined();
    expect(stateBeforeCompaction.unrecordedPluginToolCalls).toBeUndefined();
    expect(stateBeforeCompaction.rejectedPluginToolCallIds).toContain('tc-missing-alpha');

    memory.applyCompaction({
      summary: 'compacted after rejected nonexistent tool call',
      compactedCount: memory.get().length,
      tokensBefore: 1_000,
    });

    const stateAfterCompaction = agent.get(IAgentStateService).get(pluginToolContextKey);
    expect(stateAfterCompaction.lineage).toBe('complete');
    expect(ext.evaluateOwnerStatus('alpha')).toBe('hot');
    expect(ext.evaluateOwnerStatus('beta')).toBe('cold');

    agent.mockNextResponse({ type: 'text', text: 'post-compaction reply' });
    const turn3 = await runUserTurn(agent, 3, 'continue after compaction');
    expect(turn3).not.toContain('BETA FULL INVENTORY');
    expect(betaSeenStatuses.every((status) => status === 'cold')).toBe(true);
    expect(ext.evaluateOwnerStatus('beta')).toBe('cold');

    const store = new DisposableStore();
    disposables.push(store);
    const storage = new InMemoryStorageService();
    const log = new AppendLogStore(storage);
    const openAgent = async (scope: string) => {
      const ix = store.add(new TestInstantiationService());
      const eventBus = new EventBusService();
      registerTestAgentWire(ix, scope, { log, storage, eventBus });
      const states = new AgentStateService();
      states.contributeState(pluginToolContextKey);
      ix.stub(IAgentStateService, states);
      const dispatcher = registerTestEventDispatcher(ix);
      await dispatcher.restore();
      return { states, dispatcher };
    };

    const scope = testWireScope('e5-replay', 'rejected-nonexistent-call');
    const live = await openAgent(scope);
    await live.dispatcher.dispatch(new PluginToolContextTouched({
      version: PLUGIN_TOOL_CONTEXT_VERSION,
      owner: 'plugin:alpha',
      reason: 'tool_select_load',
      toolNames: ['plugin__alpha__run'],
    }));
    await live.dispatcher.dispatch(new ContextAppendLoopEvent({
      event: { type: 'tool.call', stepUuid: 's2', toolCallId: 'tc-missing-alpha', name: 'plugin__alpha__missing' },
    }));
    await live.dispatcher.dispatch(new PluginToolContextCallRejected({
      version: PLUGIN_TOOL_CONTEXT_VERSION,
      toolCallId: 'tc-missing-alpha',
      toolName: 'plugin__alpha__missing',
    }));
    await live.dispatcher.flush();

    const restoredPreCompaction = await openAgent(scope);
    const preState = restoredPreCompaction.states.get(pluginToolContextKey);
    expect(preState.lineage).toBe('complete');
    expect(preState.sawUnrecordedPluginTool).toBeUndefined();
    expect(preState.rejectedPluginToolCallIds).toEqual(['tc-missing-alpha']);

    await live.dispatcher.dispatch(new ContextApplyCompaction({
      summary: 'compact after rejected call',
      compactedCount: 1,
    }));
    await live.dispatcher.flush();

    const restoredPostCompaction = await openAgent(scope);
    const postState = restoredPostCompaction.states.get(pluginToolContextKey);
    expect(postState.lineage).toBe('complete');
    expect(postState.sawUnrecordedPluginTool).toBeUndefined();
    expect(postState.touchedOwners).toEqual(['plugin:alpha']);
  });
});
