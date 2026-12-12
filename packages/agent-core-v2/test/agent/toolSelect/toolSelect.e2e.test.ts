import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import { IAgentLLMRequesterService } from '#/agent/llmRequester/llmRequester';
import { IAgentProfileService } from '#/agent/profile/profile';
import { IAgentPluginToolService } from '#/agent/userTool/pluginToolService';
import { IAgentContextInjectorService } from '#/agent/contextInjector/contextInjector';
import { capabilitySourceMessage } from '#/agent/contextInjector/capabilityDelta';
import { IAgentProfileAnnouncementsService } from '#/agent/tools/agent/agentProfileAnnouncementsService';
import { IAgentConversationUndoService } from '#/agent/undo/undo';
import { IAgentLoopService } from '#/agent/loop/loop';
import type { ContextMessage } from '#/agent/contextMemory/types';
import type { ExecutableTool, ToolExecution } from '#/tool/toolContract';
import { IAgentToolExecutorService } from '#/agent/toolExecutor/toolExecutor';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { TOOL_SELECT_FLAG_ENV } from '#/agent/toolSelect/flag';
import { IAgentToolSelectService } from '#/agent/toolSelect/toolSelect';
import { IAgentToolSelectAnnouncementsService } from '#/agent/toolSelect/toolSelectAnnouncements';
import { IAgentToolSelectSchemasService } from '#/agent/toolSelect/toolSelectSchemas';
import { IAgentProfileCapabilityChangesService } from '#/agent/toolSelect/profileCapabilityChanges';
import { IPluginHostService } from '#/app/plugin/pluginHostService';
import { IPluginService } from '#/app/plugin/plugin';
import { IPluginUsageService } from '#/app/pluginUsage/pluginUsage';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { ISessionPluginUsageService } from '#/session/pluginUsage/sessionPluginUsageService';
import { stubPluginService } from '../../app/plugin/stubs';
import { IAgentCapabilityRebuildService } from '#/agent/capabilityRebuild/capabilityRebuild';
import { ICapabilitySnapshotService } from '#/app/capabilitySnapshot/capabilitySnapshot';
import { IConfigService } from '#/app/config/config';
import { IOptionalCapabilityPolicy } from '#/app/optionalCapability/policy';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { MEMORY_SECTION, type MemoryConfig } from '#/app/memory/configSection';
import { THREAD_COMMUNICATION_SECTION } from '#/app/threadCommunication/configSection';
import { normalizeAgentProfile } from '#/app/agentProfileCatalog/agentProfileCatalog';
import { ISessionAgentProfileCatalog } from '#/session/sessionAgentProfileCatalog/sessionAgentProfileCatalog';
import { SessionAgentProfileCatalogService } from '#/session/sessionAgentProfileCatalog/sessionAgentProfileCatalogService';
import { ISessionSkillCatalog } from '#/session/sessionSkillCatalog/skillCatalog';
import { SessionSkillCatalogService } from '#/session/sessionSkillCatalog/skillCatalogService';
import { IAgentUserToolService } from '#/agent/userTool/userTool';
import '#/agent/tools/select-tools/selectToolsTool';

import { appService, createTestAgent, InMemoryWireRecordPersistence, type TestAgentContext } from '../../harness';

const MCP_ALPHA = 'mcp__srv__alpha';
const DASHBOARD_TOOL = 'dashboard_create';
const OPENAI_PROVIDER = {
  type: 'openai',
  apiKey: 'test-key',
  baseUrl: 'https://api.example.test/v1',
  model: 'mock-openai-model',
} as const;

const ANTHROPIC_PROVIDER = {
  type: 'anthropic',
  apiKey: 'test-key',
  baseUrl: 'https://api.example.test/v1',
  model: 'gemini-4-neon',
} as const;

const KIMI_PROVIDER = {
  type: 'kimi',
  apiKey: 'test-key',
  baseUrl: 'https://api.example.test/v1',
  model: 'kimi-k3',
} as const;

const DISCLOSURE_CAPABILITIES = {
  image_in: false,
  video_in: false,
  audio_in: false,
  thinking: false,
  tool_use: true,
  max_context_tokens: 128_000,
  dynamically_loaded_tools: true,
} as const;

const PREFIX_PROTOCOL_CASES = [
  {
    name: 'deepseek-chat',
    provider: {
      type: 'openai',
      apiKey: 'test-key',
      baseUrl: 'https://api.example.test/v1',
      model: 'deepseek-chat',
    },
  },
  {
    name: 'k3',
    provider: {
      type: 'kimi',
      apiKey: 'test-key',
      baseUrl: 'https://api.example.test/v1',
      model: 'kimi-k3',
    },
  },
  {
    name: 'gpt',
    provider: {
      type: 'openai_responses',
      apiKey: 'test-key',
      baseUrl: 'https://api.example.test/v1',
      model: 'gpt-5',
    },
  },
] as const;

type WireEvent = Extract<
  TestAgentContext['allEvents'][number],
  { readonly type: '[wire]' }
>;

class StubMcpTool implements ExecutableTool<Record<string, unknown>> {
  readonly foregroundPolicy = 'instant' as const;
  readonly description: string;
  readonly parameters: Record<string, unknown> = {
    type: 'object',
    properties: { query: { type: 'string' } },
    additionalProperties: false,
  };
  calls = 0;

  constructor(readonly name: string) {
    this.description = `${name} desc`;
  }

  resolveExecution(): ToolExecution {
    return {
      description: `stub ${this.name}`,
      approvalRule: this.name,
      execute: async () => {
        this.calls += 1;
        return { output: 'mcp ok' };
      },
    };
  }
}

function wireEvents(ctx: TestAgentContext, eventName: string): readonly WireEvent[] {
  return ctx.allEvents.filter(
    (event): event is WireEvent => event.type === '[wire]' && event.event === eventName,
  );
}

function selectToolsCall(id: string, names: readonly string[]) {
  return {
    type: 'function' as const,
    id,
    name: 'SelectTools',
    arguments: JSON.stringify({ names }),
  };
}

function toolNames(tools: readonly { readonly name: string }[]): string[] {
  return tools.map((tool) => tool.name);
}

function historyText(history: readonly ContextMessage[]): string {
  return history
    .flatMap((message) => message.content)
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join('\n');
}

async function closeMemoryAndThread(agent: TestAgentContext): Promise<void> {
  const config = agent.get(IConfigService);
  await config.replace(MEMORY_SECTION, { enabled: false, approval: 'auto', budget: 2_000, workspaces: {} } satisfies MemoryConfig);
  await config.replace(THREAD_COMMUNICATION_SECTION, { enabled: false });
}

describe('progressive tool disclosure end-to-end', () => {
  let ctx: TestAgentContext;
  let alpha: StubMcpTool;
  let registration: { dispose(): void } | undefined;

  beforeEach(async () => {
    vi.stubEnv(TOOL_SELECT_FLAG_ENV, '1');
    ctx = createTestAgent();
    await closeMemoryAndThread(ctx);
    ctx.get(IAgentToolSelectService);
    ctx.get(IAgentToolSelectAnnouncementsService);
    ctx.get(IAgentToolSelectSchemasService);
    ctx.get(IAgentToolExecutorService);
    ctx.configure({ modelCapabilities: DISCLOSURE_CAPABILITIES });
    await ctx.rpc.setPermission({ mode: 'yolo' });
    alpha = new StubMcpTool(MCP_ALPHA);
    registration = ctx.get(IAgentToolRegistryService).register(alpha, { source: 'mcp' });
  });

  afterEach(async () => {
    registration?.dispose();
    vi.unstubAllEnvs();
    await ctx.dispose();
  });

  it('restores a persisted old session, hot-enables a deferred plugin, loads its real schema and executes a read without rebinding', async () => {
    registration?.dispose();
    registration = undefined;
    await ctx.dispose();
    const persistence = new InMemoryWireRecordPersistence();
    const documents = new Map<string, unknown>();
    const store: IAtomicDocumentStore = {
      _serviceBrand: undefined,
      get: async <T>(scope: string, key: string) => documents.get(`${scope}:${key}`) as T | undefined,
      set: async <T>(scope: string, key: string, value: T) => { documents.set(`${scope}:${key}`, value); },
      update: async <T>(scope: string, key: string, update: (current: T | undefined) => T | undefined) => {
        const value = update(documents.get(`${scope}:${key}`) as T | undefined);
        if (value === undefined) documents.delete(`${scope}:${key}`);
        else documents.set(`${scope}:${key}`, value);
        return value;
      },
      delete: async (scope, key) => { documents.delete(`${scope}:${key}`); },
      list: async (scope, prefix = '') => [...documents.keys()].filter(key => key.startsWith(`${scope}:${prefix}`)).map(key => key.slice(scope.length + 1)),
      watch: () => () => ({ dispose() {} }),
      acquire: () => ({ dispose() {} }),
    };
    const name = 'plugin__example_mail__Mailbox';
    const execute = vi.fn(async () => ({ output: 'fixture folders: 2' }));
    let finishLoading: (() => void) | undefined;
    let loading: Promise<void> | undefined;
    const hosts = {
      attachQuotaCache: () => {},
      list: async () => {
        await loading;
        return [{ pluginId: 'example-mail', definition: { schemaVersion: 1, name: 'Mailbox', description: 'List fixture folders.',
          disclosure: 'deferred', accesses: [], parameters: { type: 'object', properties: { action: { const: 'folders' } }, required: ['action'], additionalProperties: false } } }];
      },
      execute,
    } as unknown as IPluginHostService;
    let initialConfig: ReturnType<IConfigService['getAll']> | undefined;
    const open = (restore: boolean) => createTestAgent(
      { sessionId: 'persisted-capability-session', persistence, autoConfigure: !restore, initialConfig },
      appService(IAtomicDocumentStore, store),
      appService(IPluginService, stubPluginService({ sessionStarts: [] })),
      appService(IPluginHostService, hosts),
    );
    ctx = open(false);
    ctx.configure({ provider: OPENAI_PROVIDER, tools: ['*'], modelCapabilities: DISCLOSURE_CAPABILITIES });
    await ctx.get(IAgentProfileService).bind({
      resolvedProfile: normalizeAgentProfile({ name: 'fixture-main', tools: ['*'], systemPrompt: () => 'Use the available fixture tools.' }),
      model: OPENAI_PROVIDER.model,
    });
    await ctx.rpc.setPermission({ mode: 'yolo' });
    await ctx.get(ISessionPluginUsageService).set('example-mail', 'off');
    ctx.mockNextResponse({ type: 'text', text: 'saved before plugin activation' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'baseline old session' }] });
    await ctx.untilTurnEnd();
    await ctx.expectResumeMatches();
    initialConfig = structuredClone(ctx.get(IConfigService).getAll());
    await ctx.dispose();
    ctx = open(true);
    await ctx.restorePersisted();
    await ctx.get(IAgentPluginToolService).ready();
    const usage = ctx.get(IPluginUsageService);
    usage.registerPluginStateReader(() => ({ allowed: true, globalEnabled: false }));
    expect(ctx.get(IAgentToolRegistryService).resolve(name)).toBeUndefined();
    const binding = ctx.get(IAgentProfileService).data().boundProfile;
    expect(binding).toBeDefined();
    loading = new Promise<void>((resolve) => { finishLoading = resolve; });
    const enabled = ctx.get(ISessionPluginUsageService).set('example-mail', 'on');
    await vi.waitFor(async () => { expect((await usage.readSession(ctx.get(ISessionContext).workspaceId, 'persisted-capability-session')).applyState).toBe('pending'); });
    ctx.mockNextResponse(selectToolsCall('select-fixture-mail', [name]));
    ctx.mockNextResponse({ type: 'function', id: 'read-fixture-mail', name, arguments: '{"action":"folders"}' });
    ctx.mockNextResponse({ type: 'text', text: 'read complete' });
    const prompting = ctx.rpc.prompt({ input: [{ type: 'text', text: 'list fixture folders' }] });
    await Promise.resolve();
    expect(ctx.llmCalls).toHaveLength(0);
    finishLoading!();
    await Promise.all([enabled, prompting]);
    await ctx.untilTurnEnd();
    expect(ctx.get(IAgentProfileService).data().boundProfile).toEqual(binding);
    expect(historyText(ctx.llmCalls[0]!.history)).toContain(name);
    expect(ctx.llmCalls[0]!.tools.some(tool => tool.name === name)).toBe(false);
    expect(historyText(ctx.llmCalls[1]!.history)).toContain('"action":{"const":"folders"}');
    expect(execute).toHaveBeenCalledTimes(1);
    await ctx.get(ISessionPluginUsageService).set('example-mail', 'off');
    ctx.mockNextResponse({ type: 'text', text: 'off observed' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'confirm the current catalog' }] });
    await ctx.untilTurnEnd();
    const last = ctx.llmCalls.at(-1)!;
    expect(historyText(last.history)).toContain(`<tools_removed>\n${name}\n</tools_removed>`);
    expect(last.history.flatMap(message => message.tools ?? []).some(tool => tool.name === name)).toBe(false);
    expect(ctx.get(IAgentToolRegistryService).resolve(name)).toBeUndefined();
  });

  it('discloses and executes only valid browser namespace tools under the same selection', async () => {
    registration?.dispose();
    registration = undefined;
    const name = 'browser__codex_browser_js';
    const browser = new StubMcpTool(name);
    const rejected = new StubMcpTool('browser__unrelated_admin');
    ctx.get(IAgentToolRegistryService).register(browser, { source: 'builtin' });
    ctx.get(IAgentToolRegistryService).register(rejected, { source: 'builtin' });
    const session = ctx.get(ISessionContext);
    await ctx.get(IOptionalCapabilityPolicy).setChoice(session.sessionId, 'browser', 'on', session.workspaceId);
    ctx.configure({ provider: OPENAI_PROVIDER, modelCapabilities: DISCLOSURE_CAPABILITIES, tools: ['browser__*'] });
    ctx.mockNextResponse({ type: 'function', id: 'call-browser', name, arguments: '{}' });
    ctx.mockNextResponse({ type: 'text', text: 'done' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'use the mock browser operation' }] });
    await ctx.untilTurnEnd();
    expect(browser.calls).toBe(1);
    expect(rejected.calls).toBe(0);
    expect(toolNames(ctx.llmCalls[0]!.tools)).toContain(name);
    expect(toolNames(ctx.llmCalls[0]!.tools)).not.toContain(rejected.name);
  });

  it('reports a resident tool as already available rather than policy denied', async () => {
    ctx.configure({ provider: OPENAI_PROVIDER, modelCapabilities: DISCLOSURE_CAPABILITIES, tools: ['Read'] });
    ctx.mockNextResponse(selectToolsCall('resident-read', ['Read']));
    ctx.mockNextResponse({ type: 'text', text: 'done' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'inspect the resident tool' }] });
    await ctx.untilTurnEnd();
    expect(historyText(ctx.get(IAgentContextMemoryService).get())).toContain('Already available: Read');
  });

  it('does not reannounce unchanged loadable tools on consecutive steps in one turn', async () => {
    ctx.mockNextResponse(selectToolsCall('select-alpha', [MCP_ALPHA]));
    ctx.mockNextResponse({ type: 'function', id: 'call-alpha', name: MCP_ALPHA, arguments: '{}' });
    ctx.mockNextResponse({ type: 'text', text: 'done' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'load then call alpha' }] });
    await ctx.untilTurnEnd();
    expect(ctx.llmCalls).toHaveLength(3);
    for (const call of ctx.llmCalls) expect(historyText(call.history).match(/<tools_added>/g)).toHaveLength(1);
    expect(ctx.get(IAgentContextMemoryService).get().filter((message) => capabilitySourceMessage(message, 'loadable-tools') !== undefined)).toHaveLength(1);
  });

  it('exposes no discovery controls when no deferred tool is active', async () => {
    registration?.dispose();
    registration = undefined;
    ctx.configure({ provider: OPENAI_PROVIDER, modelCapabilities: DISCLOSURE_CAPABILITIES, tools: ['Read', 'Bash'] });
    ctx.mockNextResponse(selectToolsCall('call_select_1', [MCP_ALPHA]));
    ctx.mockNextResponse({
      type: 'function',
      id: 'call_bridge_1',
      name: 'CallTool',
      arguments: JSON.stringify({ name: MCP_ALPHA, arguments: {} }),
    });
    ctx.mockNextResponse({ type: 'text', text: 'done' });

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'try an MCP tool' }] });
    await ctx.untilTurnEnd();

    const firstWire = ctx.llmCalls[0]!;
    expect(historyText(firstWire.history)).not.toContain('<tools_added>');
    expect(historyText(ctx.get(IAgentContextMemoryService).get())).toContain(
      `Unknown tool: ${MCP_ALPHA}. Search with SelectTools({ query: "keywords" }) or browse the namespace directory with SelectTools({}).`,
    );
    expect(historyText(ctx.get(IAgentContextMemoryService).get())).toContain(
      `Tool "${MCP_ALPHA}" cannot be run through CallTool`,
    );
    expect(alpha.calls).toBe(0);
    expect(toolNames(firstWire.tools)).not.toContain('SelectTools');
    expect(toolNames(firstWire.tools)).not.toContain('CallTool');
  });

  it('keeps plan tools resident without an MCP server or plugin', async () => {
    registration?.dispose();
    registration = undefined;
    ctx.mockNextResponse({ type: 'text', text: 'plan tools are resident' });

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'inspect the available plan tools' }] });
    await ctx.untilTurnEnd();

    const firstWire = ctx.llmCalls[0]!;
    expect(toolNames(firstWire.tools)).toContain('EnterPlanMode');
    expect(toolNames(firstWire.tools)).toContain('ExitPlanMode');
    expect(toolNames(firstWire.tools)).not.toContain('SelectTools');
    expect(historyText(firstWire.history)).not.toContain('<tools_added>');
  });

  it('announces the manifest, loads by name, keeps the top-level table byte-stable, and dispatches on the next step', async () => {
    ctx.mockNextResponse(selectToolsCall('call_select_1', [MCP_ALPHA]));
    ctx.mockNextResponse({
      type: 'function',
      id: 'call_alpha_1',
      name: MCP_ALPHA,
      arguments: JSON.stringify({ query: 'moon' }),
    });
    ctx.mockNextResponse({ type: 'text', text: 'done' });

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'try the srv alpha tool' }] });
    await ctx.untilTurnEnd();

    expect(ctx.llmCalls).toHaveLength(3);

    const firstWire = ctx.llmCalls[0]!;
    expect(toolNames(firstWire.tools)).not.toContain(MCP_ALPHA);
    expect(toolNames(firstWire.tools)).toContain('SelectTools');
    const announcementText = firstWire.history
      .map((message) =>
        message.content.map((part) => (part.type === 'text' ? part.text : '')).join(''),
      )
      .join('\n');
    expect(announcementText).toContain('<tools_added>');
    expect(announcementText).toContain(MCP_ALPHA);

    const requests = wireEvents(ctx, 'llm.request').filter(
      (event) => (event.args as { kind?: string }).kind === 'loop',
    );
    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) {
      expect((request.args as { toolSelect?: boolean }).toolSelect).toBe(true);
    }

    const secondWire = ctx.llmCalls[1]!;
    const schemaMessages = secondWire.history.filter(
      (message) => message.tools?.some((tool) => tool.name === MCP_ALPHA),
    );
    expect(schemaMessages).toHaveLength(1);

    const alphaFromSchema = schemaMessages[0]!.tools!.find((tool) => tool.name === MCP_ALPHA)!;
    expect(alphaFromSchema.parameters).toEqual(alpha.parameters);

    expect(secondWire.tools).toEqual(firstWire.tools);
    expect(wireEvents(ctx, 'llm.tools_snapshot')).toHaveLength(1);

    expect(alpha.calls).toBe(1);
  });

  it('routes a loaded MCP tool through CallTool and rejects the bridge before selection', async () => {
    ctx.configure({ provider: OPENAI_PROVIDER, modelCapabilities: DISCLOSURE_CAPABILITIES });
    ctx.mockNextResponse({
      type: 'function',
      id: 'call_bridge_early',
      name: 'CallTool',
      arguments: JSON.stringify({ name: MCP_ALPHA, arguments: { query: 'moon' } }),
    });
    ctx.mockNextResponse(selectToolsCall('call_select_1', [MCP_ALPHA]));
    ctx.mockNextResponse({
      type: 'function',
      id: 'call_bridge_loaded',
      name: 'CallTool',
      arguments: JSON.stringify({ name: MCP_ALPHA, arguments: { query: 'moon' } }),
    });
    ctx.mockNextResponse({ type: 'text', text: 'done' });

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'call srv alpha' }] });
    await ctx.untilTurnEnd();

    expect(toolNames(ctx.llmCalls[0]!.tools)).toContain('CallTool');
    expect(historyText(ctx.get(IAgentContextMemoryService).get())).toContain(
      `Tool "${MCP_ALPHA}" had not been loaded, so this call was not run. It is loaded now. Call it again through CallTool`,
    );
    expect(ctx.llmCalls[2]!.tools).toEqual(ctx.llmCalls[0]!.tools);
    expect(historyText(ctx.llmCalls[2]!.history)).toContain('<dynamic_tool_schemas>');
    expect(historyText(ctx.get(IAgentContextMemoryService).get())).toContain('mcp ok');
    expect(alpha.calls).toBe(1);
  });

  it('keeps a user tool resident when its metadata says deferred', async () => {
    ctx.get(IAgentUserToolService).register({
      name: DASHBOARD_TOOL,
      description: 'Create a dashboard.',
      parameters: {
        type: 'object',
        properties: { title: { type: 'string' } },
        required: ['title'],
        additionalProperties: false,
      },
      disclosure: 'deferred',
    });
    ctx.mockNextResponse({
      type: 'function',
      id: 'call_dashboard_1',
      name: DASHBOARD_TOOL,
      arguments: JSON.stringify({ title: 'Operations' }),
    });
    ctx.mockNextResponse({ type: 'text', text: 'done' });

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'create a dashboard' }] });
    await ctx.untilToolCall({ output: 'dashboard-created' });
    await ctx.untilTurnEnd();

    const firstWire = ctx.llmCalls[0]!;
    expect(toolNames(firstWire.tools)).toContain(DASHBOARD_TOOL);
    expect(historyText(firstWire.history)).not.toContain(`${DASHBOARD_TOOL} —`);
    expect(ctx.llmCalls[1]!.tools).toEqual(firstWire.tools);
    expect(historyText(ctx.get(IAgentContextMemoryService).get())).toContain(
      'dashboard-created',
    );
  });

  it.each(PREFIX_PROTOCOL_CASES)('keeps the system and tools prefix stable for $name', async ({ provider }) => {
    registration?.dispose();
    registration = undefined;
    ctx.configure({
      provider,
      modelCapabilities: DISCLOSURE_CAPABILITIES,
      tools: ['EnterPlanMode', 'ExitPlanMode'],
    });
    ctx.mockNextResponse({ type: 'text', text: 'first response' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'first prefix check' }] });
    await ctx.untilTurnEnd();
    ctx.mockNextResponse({ type: 'text', text: 'second response' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'second prefix check' }] });
    await ctx.untilTurnEnd();

    const calls = wireEvents(ctx, 'llm.request');
    const snapshots = wireEvents(ctx, 'llm.tools_snapshot');
    expect(calls).toHaveLength(2);
    expect(snapshots).toHaveLength(1);
    const firstRequest = calls[0]!.args as { systemPromptHash?: string; toolsHash?: string };
    const secondRequest = calls[1]!.args as { systemPromptHash?: string; toolsHash?: string };
    expect(firstRequest.systemPromptHash).toBe(secondRequest.systemPromptHash);
    expect(firstRequest.toolsHash).toBe(secondRequest.toolsHash);
    expect(ctx.llmCalls[1]!.tools).toEqual(ctx.llmCalls[0]!.tools);
  });

  it.each(PREFIX_PROTOCOL_CASES)('preserves $name prefix across identical MCP reconnect; announces a changed set', async ({ provider }) => {
    ctx.configure({ provider, modelCapabilities: DISCLOSURE_CAPABILITIES });
    ctx.mockNextResponse({ type: 'text', text: 'first' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'first' }] });
    await ctx.untilTurnEnd();
    registration?.dispose();
    registration = ctx.get(IAgentToolRegistryService).register(new StubMcpTool(MCP_ALPHA), { source: 'mcp' });
    ctx.mockNextResponse({ type: 'text', text: 'second' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'second' }] });
    await ctx.untilTurnEnd();
    const [first, second] = wireEvents(ctx, 'llm.request').map((event) => event.args as { systemPromptHash?: string; toolsHash?: string });
    expect(second!.systemPromptHash).toBe(first!.systemPromptHash);
    expect(second!.toolsHash).toBe(first!.toolsHash);
    expect(historyText(ctx.llmCalls[1]!.history).match(/<tools_added>/g)).toHaveLength(1);
    expect(ctx.llmCalls[1]!.tools).toEqual(ctx.llmCalls[0]!.tools);

    const extra = ctx.get(IAgentToolRegistryService).register(new StubMcpTool('mcp__srv__beta'), { source: 'mcp' });
    try {
      ctx.mockNextResponse({ type: 'text', text: 'third' });
      await ctx.rpc.prompt({ input: [{ type: 'text', text: 'third' }] });
      await ctx.untilTurnEnd();
      expect(historyText(ctx.llmCalls[2]!.history)).toContain('mcp__srv__beta —');
      expect(historyText(ctx.llmCalls[2]!.history).match(/<tools_added>/g)).toHaveLength(2);
      expect(ctx.llmCalls[2]!.tools).toEqual(ctx.llmCalls[0]!.tools);
    } finally { await extra.dispose(); }
  });

  it.each(PREFIX_PROTOCOL_CASES)('announces one new plugin tool on $name, not an identical re-registration', async ({ provider }) => {
    ctx.configure({ provider, modelCapabilities: DISCLOSURE_CAPABILITIES });
    ctx.mockNextResponse({ type: 'text', text: 'first' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'first' }] });
    await ctx.untilTurnEnd();
    const name = 'plugin__demo__create';
    let plugin = ctx.get(IAgentToolRegistryService).register(new StubMcpTool(name), { source: 'plugin' });
    try {
      ctx.mockNextResponse({ type: 'text', text: 'second' });
      await ctx.rpc.prompt({ input: [{ type: 'text', text: 'second' }] });
      await ctx.untilTurnEnd();
      const added = historyText(ctx.llmCalls[1]!.history);
      expect(added.match(/<tools_added>/g)).toHaveLength(2);
      expect(added.split('<tools_added>')[2]).toContain(`${name} —`);
      expect(added.split('<tools_added>')[2]).not.toContain(MCP_ALPHA);
      expect(ctx.llmCalls[1]!.tools).toEqual(ctx.llmCalls[0]!.tools);
      await plugin.dispose();
      plugin = ctx.get(IAgentToolRegistryService).register(new StubMcpTool(name), { source: 'plugin' });
      ctx.mockNextResponse({ type: 'text', text: 'third' });
      await ctx.rpc.prompt({ input: [{ type: 'text', text: 'third' }] });
      await ctx.untilTurnEnd();
      expect(historyText(ctx.llmCalls[2]!.history).match(/<tools_added>/g)).toHaveLength(2);
    } finally { await plugin.dispose(); }
  });

  it.each(PREFIX_PROTOCOL_CASES)('coalesces effective skill revisions on the next $name sampling boundary', async ({ provider }) => {
    ctx.get(IAgentProfileCapabilityChangesService);
    ctx.configure({ provider, modelCapabilities: DISCLOSURE_CAPABILITIES });
    ctx.mockNextResponse({ type: 'text', text: 'first' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'first' }] });
    await ctx.untilTurnEnd();
    const catalog = ctx.get(ISessionSkillCatalog) as SessionSkillCatalogService;
    const skill = { name: 'hot-update', description: 'Hot update.', path: '/tmp/hot-update/SKILL.md',
      dir: '/tmp/hot-update', content: 'Updated skill body', source: 'project' as const, metadata: {} };
    catalog.set('profile-watch', { skills: [skill] }, { priority: 50 });
    catalog.set('profile-watch', { skills: [skill] }, { priority: 50 });
    const notices = () => ctx.get(IAgentContextMemoryService).get().filter((message) => capabilitySourceMessage(message, 'profile_capabilities_changed') !== undefined);
    expect(notices()).toHaveLength(0);
    ctx.mockNextResponse({ type: 'text', text: 'second' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'second' }] });
    await ctx.untilTurnEnd();
    expect(notices()).toHaveLength(1);
    expect(historyText(ctx.llmCalls[1]!.history)).toContain('hot-update');
    expect(ctx.llmCalls[1]!.tools).toEqual(ctx.llmCalls[0]!.tools);
    const requests = wireEvents(ctx, 'llm.request');
    expect((requests[1]!.args as { systemPromptHash?: string }).systemPromptHash).toBe((requests[0]!.args as { systemPromptHash?: string }).systemPromptHash);
    catalog.set('profile-watch', { skills: [skill] }, { priority: 50 });
    await ctx.get(IAgentContextInjectorService).reconcileAllAtSafeBoundary();
    expect(notices()).toHaveLength(1);
  });

  it('coalesces repeated skill edits into one notice until the next user turn', async () => {
    ctx.get(IAgentProfileCapabilityChangesService);
    ctx.configure({ provider: OPENAI_PROVIDER, modelCapabilities: DISCLOSURE_CAPABILITIES });
    ctx.mockNextResponse({ type: 'text', text: 'first' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'first' }] });
    await ctx.untilTurnEnd();
    const catalog = ctx.get(ISessionSkillCatalog) as SessionSkillCatalogService;
    const skill = { name: 'rapid-edit', description: 'Rapid edit.', path: '/tmp/rapid/SKILL.md',
      dir: '/tmp/rapid', content: 'one', source: 'project' as const, metadata: {} };
    catalog.set('rapid', { skills: [skill] }, { priority: 50 });
    catalog.set('rapid', { skills: [{ ...skill, content: 'two' }] }, { priority: 50 });
    const notices = () => ctx.get(IAgentContextMemoryService).get().filter((message) => capabilitySourceMessage(message, 'profile_capabilities_changed') !== undefined);
    expect(notices()).toHaveLength(0);
    ctx.mockNextResponse({ type: 'text', text: 'second' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'second' }] });
    await ctx.untilTurnEnd();
    expect(notices()).toHaveLength(1);
    catalog.set('rapid', { skills: [{ ...skill, content: 'three' }] }, { priority: 50 });
    await ctx.get(IAgentContextInjectorService).reconcileAllAtSafeBoundary();
    expect(notices()).toHaveLength(1);
    catalog.set('rapid', { skills: [{ ...skill, description: 'Changed description.' }] }, { priority: 50 });
    await ctx.get(IAgentContextInjectorService).reconcileAllAtSafeBoundary();
    expect(notices()).toHaveLength(2);
  });

  it.each(PREFIX_PROTOCOL_CASES)('announces only usable subagent profile revisions on $name', async ({ provider }) => {
    ctx.get(IAgentProfileAnnouncementsService);
    ctx.configure({ provider, modelCapabilities: DISCLOSURE_CAPABILITIES });
    ctx.mockNextResponse({ type: 'text', text: 'first' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'first' }] });
    await ctx.untilTurnEnd();
    const catalog = ctx.get(ISessionAgentProfileCatalog) as SessionAgentProfileCatalogService;
    const worker = normalizeAgentProfile({ name: 'hot-worker', systemPrompt: () => 'Work on this task.' });
    catalog.setContribution('hot-profile', { profiles: [worker] }, 50);
    const notices = () => ctx.get(IAgentContextMemoryService).get().filter((message) => capabilitySourceMessage(message, 'agent_profile_changes') !== undefined);
    expect(notices()).toHaveLength(1);
    expect(historyText(notices())).toContain('AgentRun dispatch directory');
    expect(historyText(notices())).not.toContain('hot-worker');
    ctx.mockNextResponse({ type: 'text', text: 'second' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'second' }] });
    await ctx.untilTurnEnd();
    expect(notices()).toHaveLength(2);
    expect(historyText(notices().slice(1))).toContain('hot-worker');
    const hidden = normalizeAgentProfile({ name: 'hidden-worker', private: true, systemPrompt: () => 'Internal.' });
    catalog.setContribution('hot-profile', { profiles: [worker, hidden] }, 50);
    await ctx.get(IAgentContextInjectorService).reconcileAllAtSafeBoundary();
    expect(notices()).toHaveLength(2);
    expect(historyText(notices())).not.toContain('hidden-worker');
    expect(ctx.llmCalls[1]!.tools).toEqual(ctx.llmCalls[0]!.tools);
  });

  it.each(PREFIX_PROTOCOL_CASES)('announces memory and Thread changes at the next $name sampling while bound tool schemas remain frozen', async ({ provider }) => {
    ctx.get(IAgentCapabilityRebuildService);
    ctx.configure({ provider, modelCapabilities: DISCLOSURE_CAPABILITIES });
    let start!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { start = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const registration = ctx.get(IAgentToolRegistryService).register({
      name: 'test_gate', foregroundPolicy: 'instant', description: 'Block this test turn.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      resolveExecution: () => ({ approvalRule: 'test_gate', execute: async () => { start(); await gate; return { output: 'created' }; } }),
    });
    ctx.mockNextResponse({ type: 'function', id: 'call_gate', name: 'test_gate', arguments: '{}' });
    ctx.mockNextResponse({ type: 'text', text: 'first done' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'first' }] });
    await started;
    const config = ctx.get(IConfigService);
    await config.replace(MEMORY_SECTION, { enabled: true, approval: 'auto', budget: 2_000, workspaces: {} } satisfies MemoryConfig);
    await config.replace(THREAD_COMMUNICATION_SECTION, { enabled: true });
    const session = ctx.get(ISessionContext);
    const threadDuringTurn = ctx.get(ICapabilitySnapshotService).threadEnabled(session.workspaceId, session.sessionId);
    release();
    expect(threadDuringTurn).toBe(false);
    await ctx.untilTurnEnd();
    expect(ctx.llmCalls).toHaveLength(2);
    expect(ctx.llmCalls[1]!.tools).toEqual(ctx.llmCalls[0]!.tools);
    expect(toolNames(ctx.llmCalls[1]!.tools)).not.toContain('ThreadList');
    expect(ctx.get(IAgentContextMemoryService).get().filter((message) =>
      capabilitySourceMessage(message, 'capabilities_rebuilt') !== undefined)).toHaveLength(1);
    ctx.mockNextResponse({ type: 'text', text: 'next done' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'next' }] });
    await ctx.untilTurnEnd();
    await registration.dispose();
    expect(toolNames(ctx.llmCalls[2]!.tools)).toContain('ThreadList');
    expect(toolNames(ctx.llmCalls[2]!.tools)).toContain('MemorySearch');
    const notices = ctx.get(IAgentContextMemoryService).get().filter((message) =>
      capabilitySourceMessage(message, 'capabilities_rebuilt') !== undefined);
    expect(notices).toHaveLength(1);
    expect(historyText(notices)).toContain('memory, thread communication');
    const requests = wireEvents(ctx, 'llm.request').map((event) => event.args as { toolsHash?: string });
    expect(requests[1]!.toolsHash).toBe(requests[0]!.toolsHash);
    expect(requests[2]!.toolsHash).not.toBe(requests[1]!.toolsHash);
  });

  it('keeps session A frozen while session B advances at its own user boundary', async () => {
    ctx.configure({ provider: OPENAI_PROVIDER, modelCapabilities: DISCLOSURE_CAPABILITIES });
    ctx.get(IAgentCapabilityRebuildService);
    const capabilities = ctx.get(ICapabilitySnapshotService);
    const config = ctx.get(IConfigService);
    const b = createTestAgent(
      { sessionId: 'test-session-b' },
      appService(IConfigService, config),
      appService(ICapabilitySnapshotService, capabilities),
    );
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    const registration = ctx.get(IAgentToolRegistryService).register({
      name: 'test_gate', foregroundPolicy: 'instant', description: 'Block session A.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      resolveExecution: () => ({ approvalRule: 'test_gate', execute: async () => { started(); await gate; return { output: 'done' }; } }),
    });
    try {
      b.configure({ provider: OPENAI_PROVIDER, modelCapabilities: DISCLOSURE_CAPABILITIES });
      b.get(IAgentCapabilityRebuildService);
      await b.rpc.setPermission({ mode: 'yolo' });
      ctx.mockNextResponse({ type: 'function', id: 'call_gate_a', name: 'test_gate', arguments: '{}' });
      ctx.mockNextResponse({ type: 'text', text: 'A done' });
      await ctx.rpc.prompt({ input: [{ type: 'text', text: 'A starts' }] });
      await running;
      const aSession = ctx.get(ISessionContext);
      const bSession = b.get(ISessionContext);
      expect(aSession.sessionId).not.toBe(bSession.sessionId);
      await config.replace(MEMORY_SECTION, { enabled: true, approval: 'auto', budget: 2_000, workspaces: {} } satisfies MemoryConfig);
      await config.replace(THREAD_COMMUNICATION_SECTION, { enabled: true });
      b.mockNextResponse({ type: 'text', text: 'B done' });
      await b.rpc.prompt({ input: [{ type: 'text', text: 'B advances' }] });
      await b.untilTurnEnd();
      expect(b.get(IConfigService)).toBe(config);
      expect(b.get(ICapabilitySnapshotService)).toBe(capabilities);
      expect(capabilities.memoryAvailable(bSession.workspaceId, bSession.sessionId)).toBe(true);
      expect(b.get(IAgentToolRegistryService).list().map((tool) => tool.name)).toContain('MemorySearch');
      expect(b.toolsData().find((tool) => tool.name === 'MemorySearch')).toMatchObject({ active: true });
      expect(toolNames(b.llmCalls[0]!.tools)).toContain('MemorySearch');
      expect(toolNames(b.llmCalls[0]!.tools)).toContain('ThreadList');
      expect(capabilities.threadEnabled(aSession.workspaceId, aSession.sessionId)).toBe(false);
      expect(capabilities.memoryAvailable(aSession.workspaceId, aSession.sessionId)).toBe(false);
      expect(capabilities.threadEnabled(bSession.workspaceId, bSession.sessionId)).toBe(true);
      expect(capabilities.memoryAvailable(bSession.workspaceId, bSession.sessionId)).toBe(true);
      release();
      await ctx.untilTurnEnd();
      expect(ctx.llmCalls[1]!.tools).toEqual(ctx.llmCalls[0]!.tools);
      ctx.mockNextResponse({ type: 'text', text: 'A next done' });
      await ctx.rpc.prompt({ input: [{ type: 'text', text: 'A advances' }] });
      await ctx.untilTurnEnd();
      expect(toolNames(ctx.llmCalls[2]!.tools)).toContain('MemorySearch');
      expect(toolNames(ctx.llmCalls[2]!.tools)).toContain('ThreadList');
      expect(ctx.get(IAgentContextMemoryService).get().filter((message) =>
        capabilitySourceMessage(message, 'capabilities_rebuilt') !== undefined)).toHaveLength(1);
    } finally {
      release();
      await registration.dispose();
      await b.dispose();
    }
  });

  it.each(PREFIX_PROTOCOL_CASES)('keeps $name prefix when capability toggles revert before the next user message', async ({ provider }) => {
    ctx.get(IAgentCapabilityRebuildService);
    ctx.configure({ provider, modelCapabilities: DISCLOSURE_CAPABILITIES });
    ctx.mockNextResponse({ type: 'text', text: 'first' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'first' }] });
    await ctx.untilTurnEnd();
    const config = ctx.get(IConfigService);
    await config.replace(MEMORY_SECTION, { enabled: true, approval: 'auto', budget: 2_000, workspaces: {} } satisfies MemoryConfig);
    await config.replace(THREAD_COMMUNICATION_SECTION, { enabled: true });
    await config.replace(MEMORY_SECTION, { enabled: false, approval: 'auto', budget: 2_000, workspaces: {} } satisfies MemoryConfig);
    await config.replace(THREAD_COMMUNICATION_SECTION, { enabled: false });
    ctx.mockNextResponse({ type: 'text', text: 'second' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'second' }] });
    await ctx.untilTurnEnd();
    expect(ctx.llmCalls[1]!.tools).toEqual(ctx.llmCalls[0]!.tools);
    const requests = wireEvents(ctx, 'llm.request').map((event) => event.args as { systemPromptHash?: string; toolsHash?: string });
    expect(requests[1]!.systemPromptHash).toBe(requests[0]!.systemPromptHash);
    expect(requests[1]!.toolsHash).toBe(requests[0]!.toolsHash);
    expect(ctx.get(IAgentContextMemoryService).get().filter((message) =>
      capabilitySourceMessage(message, 'capabilities_rebuilt') !== undefined)).toHaveLength(0);
  });

  it('re-injects a selected schema after undo slices the tail of the loaded exchange', async () => {
    ctx.get(IAgentContextMemoryService).append({
      role: 'user',
      content: [{ type: 'text', text: 'earlier question' }],
      toolCalls: [],
      origin: { kind: 'user' },
    });

    ctx.mockNextResponse(selectToolsCall('call_select_1', [MCP_ALPHA]));
    ctx.mockNextResponse({ type: 'text', text: 'alpha is loaded' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'load alpha' }] });
    await ctx.untilTurnEnd();

    await ctx.get(IAgentLoopService).settled();
    await ctx.get(IAgentConversationUndoService).undo(1);
    const afterUndo = ctx.get(IAgentContextMemoryService).get();
    expect(afterUndo.some((message) => message.tools?.some((tool) => tool.name === MCP_ALPHA))).toBe(
      false,
    );

    ctx.mockNextResponse(selectToolsCall('call_select_2', [MCP_ALPHA]));
    ctx.mockNextResponse({ type: 'text', text: 'reloaded' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'load alpha again' }] });
    await ctx.untilTurnEnd();

    const afterReload = ctx.get(IAgentContextMemoryService).get();
    expect(
      afterReload.some((message) => message.tools?.some((tool) => tool.name === MCP_ALPHA)),
    ).toBe(true);
    expect(historyText(afterReload)).toContain('Loaded: mcp__srv__alpha');
    expect(historyText(afterReload)).not.toContain('Already available: mcp__srv__alpha');
  });

  it.each([
    { label: 'Anthropic', provider: ANTHROPIC_PROVIDER },
    { label: 'OpenAI', provider: OPENAI_PROVIDER },
  ])('rewraps resolved CallTool calls in outbound history, preserves signature extras, and keeps lastTurnEnvelope warm on $label', async ({ provider }) => {
    const pluginTool = new StubMcpTool('plugin__kiki_bilibili__bilibili_discover');
    const pluginReg = ctx.get(IAgentToolRegistryService).register(pluginTool, { source: 'plugin' });
    try {
      ctx.configure({ provider, modelCapabilities: DISCLOSURE_CAPABILITIES });
      ctx.mockNextResponse(selectToolsCall('call_select_bili', [pluginTool.name]));
      ctx.mockNextResponse({
        type: 'function',
        id: 'call_bili_1',
        name: 'CallTool',
        arguments: JSON.stringify({ name: pluginTool.name, arguments: { query: 'first' } }),
        extras: { anthropic_tool_signature: 'sig-bili-1' },
      });
      ctx.mockNextResponse({
        type: 'function',
        id: 'call_bili_bare',
        name: 'bilibili_discover',
        arguments: JSON.stringify({ query: 'mistake' }),
      });
      ctx.mockNextResponse({
        type: 'function',
        id: 'call_bili_2',
        name: 'CallTool',
        arguments: JSON.stringify({ name: pluginTool.name, arguments: { query: 'second' } }),
        extras: { anthropic_tool_signature: 'sig-bili-2' },
      });
      ctx.mockNextResponse({ type: 'text', text: 'all done' });

      await ctx.rpc.prompt({ input: [{ type: 'text', text: 'search bilibili twice' }] });
      await ctx.untilTurnEnd();

      expect(pluginTool.calls).toBe(2);

      const contextCalls = ctx.get(IAgentContextMemoryService).get().flatMap((message) => message.toolCalls);
      expect(contextCalls.find((call) => call.id === 'call_bili_1')).toMatchObject({
        name: pluginTool.name,
        arguments: JSON.stringify({ query: 'first' }),
        extras: { anthropic_tool_signature: 'sig-bili-1' },
      });

      const finalTurnWireCalls = ctx.llmCalls[4]!.history.flatMap((message) => message.toolCalls);
      expect(finalTurnWireCalls.find((call) => call.id === 'call_bili_1')).toEqual({
        type: 'function',
        id: 'call_bili_1',
        name: 'CallTool',
        arguments: JSON.stringify({ name: pluginTool.name, arguments: { query: 'first' } }),
        extras: { anthropic_tool_signature: 'sig-bili-1' },
      });
      expect(finalTurnWireCalls.find((call) => call.id === 'call_bili_bare')).toEqual({
        type: 'function',
        id: 'call_bili_bare',
        name: 'bilibili_discover',
        arguments: JSON.stringify({ query: 'mistake' }),
      });
      expect(finalTurnWireCalls.find((call) => call.id === 'call_bili_2')).toEqual({
        type: 'function',
        id: 'call_bili_2',
        name: 'CallTool',
        arguments: JSON.stringify({ name: pluginTool.name, arguments: { query: 'second' } }),
        extras: { anthropic_tool_signature: 'sig-bili-2' },
      });

      const requester = ctx.get(IAgentLLMRequesterService);
      const profile = ctx.get(IAgentProfileService);
      const observedParams: Array<{ anthropicThreadDisposition?: string; forceFullResponsesInput?: boolean }> = [];
      const originalGetRuntimeRequester = profile.getRuntimeRequester.bind(profile);
      const getRequesterSpy = vi.spyOn(profile, 'getRuntimeRequester').mockImplementation((...args) => {
        const runtime = originalGetRuntimeRequester(...args);
        return {
          ...runtime,
          request: (input, signal, params) => {
            observedParams.push({
              anthropicThreadDisposition: params?.anthropicThreadDisposition,
              forceFullResponsesInput: params?.forceFullResponsesInput,
            });
            return runtime.request(input, signal, params);
          },
        };
      });
      try {
        ctx.mockNextResponse({
          type: 'function',
          id: 'call_bili_envelope',
          name: 'CallTool',
          arguments: JSON.stringify({ name: pluginTool.name, arguments: { query: 'third' } }),
          extras: { anthropic_tool_signature: 'sig-bili-3' },
        });
        const callTurn = await requester.request({
          source: { type: 'turn', turnId: 99, step: 1 },
          maxOutputSize: 4096,
        });
        expect(callTurn.message.toolCalls[0]).toMatchObject({
          id: 'call_bili_envelope',
          name: pluginTool.name,
          arguments: JSON.stringify({ query: 'third' }),
        });

        ctx.mockNextResponse({ type: 'text', text: 'summary' });
        const inherited = await requester.request({
          source: { type: 'operation', requestKind: 'compaction' },
          cacheInheritance: { mode: 'last_turn_envelope_exclusive', requireTextOnly: true },
          maxOutputSize: 4096,
          messages: [
            ...ctx.get(IAgentContextMemoryService).get(),
            callTurn.message,
            { role: 'tool', toolCallId: 'call_bili_envelope', content: [{ type: 'text', text: 'mcp ok' }], toolCalls: [] },
            { role: 'user', content: [{ type: 'text', text: 'summarize' }], toolCalls: [] },
          ],
        });
        expect(inherited.cacheInheritanceStatus).toBe('warm_envelope');
        expect(observedParams.at(-1)).toEqual({
          anthropicThreadDisposition: 'auxiliary_exclusive',
          forceFullResponsesInput: false,
        });
      } finally {
        getRequesterSpy.mockRestore();
      }
    } finally {
      await pluginReg.dispose();
    }
  });

  it('keeps direct dynamic tool calls unwrapped in outbound history on Kimi', async () => {
    ctx.configure({ provider: KIMI_PROVIDER, modelCapabilities: DISCLOSURE_CAPABILITIES });
    ctx.mockNextResponse(selectToolsCall('call_select_kimi', [MCP_ALPHA]));
    ctx.mockNextResponse({
      type: 'function',
      id: 'call_alpha_kimi',
      name: MCP_ALPHA,
      arguments: JSON.stringify({ query: 'moon' }),
    });
    ctx.mockNextResponse({ type: 'text', text: 'kimi done' });

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'run alpha on kimi' }] });
    await ctx.untilTurnEnd();

    expect(alpha.calls).toBe(1);
    const wireCalls = ctx.llmCalls[2]!.history.flatMap((message) => message.toolCalls);
    expect(wireCalls.find((call) => call.id === 'call_alpha_kimi')).toMatchObject({
      name: MCP_ALPHA,
      arguments: JSON.stringify({ query: 'moon' }),
    });
    expect(toolNames(ctx.llmCalls[2]!.tools)).not.toContain('CallTool');
  });
});
