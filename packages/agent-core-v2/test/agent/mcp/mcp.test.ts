import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContentPart } from '#/kosong/contract/message';
import type { Tool as KosongTool } from '#/kosong/contract/tool';
import { Jimp } from 'jimp';
import { CallToolResultSchema, ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SyncDescriptor } from '#/_base/di/descriptors';
import { DisposableStore, toDisposable } from '#/_base/di/lifecycle';
import { TestInstantiationService } from '#/_base/di/test';
import { Emitter, Event } from '#/_base/event';
import { abortError } from '#/_base/utils/abort';
import type { Event2 } from '#/app/event/event2';
import { IEventBus } from '#/app/event/eventBus';
import { IConfigService, type ConfigSectionChangedEvent } from '#/app/config/config';
import { COMPUTER_CONFIG_SECTION, type ComputerUsagePreference } from '#/app/computer/configSection';
import { IAgentToolPolicyService } from '#/agent/toolPolicy/toolPolicy';
import { AgentToolPolicyService } from '#/agent/toolPolicy/toolPolicyService';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { ISessionToolPolicy } from '#/session/sessionToolPolicy/sessionToolPolicy';
import { ISessionToolPolicyGate } from '#/session/sessionToolPolicyGate/sessionToolPolicyGate';
import type { ProfileData } from '#/agent/profile/profile';
import { UNKNOWN_CAPABILITY } from '#/kosong/contract/capability';
import { ITelemetryService } from '#/app/telemetry/telemetry';
import type { McpConnectionManager, McpServerEntry } from '#/mcpCore/connection-manager';
import { IMcpRegistryService, type McpRegistryEntry } from '#/app/mcpRegistry/mcpRegistry';
import { McpRegistryService } from '#/app/mcpRegistry/mcpRegistryService';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IMcpConfigStore } from '#/app/mcpConfig/configStore';
import { IPluginService } from '#/app/plugin/plugin';
import { IHostFileSystem } from '#/os/interface/hostFileSystem';
import { HostFileSystem } from '#/os/backends/node-local/hostFsService';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { JsonAtomicDocumentStore } from '#/persistence/backends/node-fs/atomicDocumentStore';
import { IFileSystemStorageService } from '#/persistence/interface/storage';
import { InMemoryStorageService } from '#/persistence/backends/memory/inMemoryStorageService';
import { WorkspaceTrustService } from '#/workspace/workspaceTrust/workspaceTrustService';
import { WorkspaceStateService } from '#/workspace/state/workspaceStateService';
import { IOptionalCapabilityPolicy } from '#/app/optionalCapability/policy';
import { OptionalCapabilityPolicyService } from '#/app/optionalCapability/policyService';
import { IFlagService } from '#/app/flag/flag';
import { stubFlag } from '../../app/flag/stubs';
import { IAgentMcpService } from '#/agent/mcp/mcp';
import { AgentMcpService, readPersistedSessionMcpToolPredicate } from '#/agent/mcp/mcpService';
import { ISessionMcpHandle } from '#/session/mcp/sessionMcpHandle';
import { FilteredMcpConnectionView } from '#/session/mcp/filteredConnectionView';
import type { McpServerConfig } from '#/mcpCore/config-schema';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import type { McpOAuthService } from '#/mcpCore/oauth/service';
import type { MCPClient, MCPToolDefinition } from '#/mcpCore/types';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { IWireService } from '#/wire/wire';
import type { WireRecord } from '#/wire/record';
import { mcpDiscoveryKey } from '#/agent/mcp/mcpDiscoveryOps';
import { AgentToolExecutorService } from '#/agent/toolExecutor/toolExecutorService';
import { IAgentToolExecutorService } from '#/agent/toolExecutor/toolExecutor';
import { IAgentToolResultTruncationService } from '#/agent/toolResultTruncation/toolResultTruncation';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { AgentToolRegistryService } from '#/agent/toolRegistry/toolRegistryService';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentProfileService } from '#/agent/profile/profile';
import { ISessionMediaStore } from '#/agent/media/sessionMediaStore';
import type { SessionMediaMaterializeInput } from '#/agent/media/sessionMediaStore';
import { IAgentStateService } from '#/agent/state/agentState';
import { AgentStateService } from '#/agent/state/agentStateService';

import { createTestAgent, mcpServices, type TestAgentContext } from '../../harness';
import { recordingTelemetry, type TelemetryRecord } from '../../app/telemetry/stubs';
import { stubLoopWithHooks } from '../loop/stubs';
import { stubToolResultTruncationService } from '../toolResultTruncation/stubs';
import {
  recordingWireLog,
  registerTestAgentWire,
  registerTestEventDispatcher,
} from '../../wire/stubs';

import { discoverTools, executeTool, fakeMcpClient } from '../../mcpCore/stubs';

const PARALLEL_WORKER_CONTENTION_TIMEOUT_MS = 30_000;

interface ResolvedServer {
  readonly client: MCPClient;
  readonly tools: readonly KosongTool[];
  readonly rawTools: readonly MCPToolDefinition[];
  readonly enabledNames: ReadonlySet<string>;
}

class FakeMcpManager {
  private readonly entries = new Map<string, McpServerEntry>();
  private readonly resolvedEntries = new Map<string, ResolvedServer>();
  private readonly listeners = new Set<(entry: McpServerEntry) => void>();
  readonly oauthService: McpOAuthService | undefined;

  constructor(options: { readonly oauthService?: McpOAuthService } = {}) {
    this.oauthService = options.oauthService;
  }

  list(): readonly McpServerEntry[] {
    return [...this.entries.values()];
  }

  get(name: string): McpServerEntry | undefined {
    return this.entries.get(name);
  }

  resolved(name: string): ResolvedServer | undefined {
    if (this.entries.get(name)?.status !== 'connected') return undefined;
    return this.resolvedEntries.get(name);
  }

  configOf(name: string) {
    return name === 'kiki-computer' ? { transport: 'stdio' as const, command: 'cua-driver', args: ['mcp'] } : undefined;
  }

  getRemoteServerUrl(name: string): string | undefined {
    return name === 'needs-auth' ? 'https://example.com/mcp' : undefined;
  }

  reconnectHandler: (name: string) => Promise<void> = async () => {};
  refreshToolListHandler: (name: string) => Promise<void> = async () => {};

  refreshToolList(name: string): Promise<void> {
    return this.refreshToolListHandler(name);
  }

  markNeedsAuthHandler: (name: string, error: unknown, client?: MCPClient) => Promise<boolean> = async () => false;

  async markNeedsAuth(name: string, error: unknown, client?: MCPClient): Promise<boolean> {
    return this.markNeedsAuthHandler(name, error, client);
  }

  async reconnect(name: string): Promise<void> {
    await this.reconnectHandler(name);
  }

  private readonly inFlightReconnects = new Map<string, Promise<void>>();

  reconnectAndJoin(name: string): Promise<void> {
    const existing = this.inFlightReconnects.get(name);
    if (existing !== undefined) return existing;
    const work = this.reconnect(name).finally(() => {
      if (this.inFlightReconnects.get(name) === work) {
        this.inFlightReconnects.delete(name);
      }
    });
    this.inFlightReconnects.set(name, work);
    return work;
  }

  async waitForInitialLoad(): Promise<void> {}

  initialLoadDurationMs(): number {
    return 0;
  }

  onStatusChange(listener: (entry: McpServerEntry) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  setResolved(
    name: string,
    client: MCPClient,
    tools: readonly KosongTool[],
    enabledNames = new Set(tools.map((tool) => tool.name)),
    rawTools?: readonly MCPToolDefinition[],
  ): void {
    const resolvedRawTools =
      rawTools ??
      tools.map((tool) => ({
        name: tool.name,
        description: tool.description ?? '',
        inputSchema: (tool.parameters ?? {}) as MCPToolDefinition['inputSchema'],
      }));
    this.resolvedEntries.set(name, {
      client,
      tools,
      rawTools: resolvedRawTools,
      enabledNames,
    });
  }

  connect(name: string, options: { readonly transport?: 'stdio' | 'http' | 'sse' } = {}): void {
    const resolved = this.resolvedEntries.get(name);
    const entry: McpServerEntry = {
      name,
      transport: options.transport ?? 'stdio',
      status: 'connected',
      toolCount: resolved?.enabledNames.size ?? 0,
    };
    this.entries.set(name, entry);
    this.emit(entry);
  }

  needsAuth(name = 'needs-auth'): void {
    const entry: McpServerEntry = {
      name,
      transport: 'http',
      status: 'needs-auth',
      toolCount: 0,
    };
    this.entries.set(name, entry);
    this.emit(entry);
  }

  fail(name: string): void {
    const current = this.entries.get(name);
    if (current === undefined) return;
    const entry: McpServerEntry = { ...current, status: 'failed', toolCount: 0 };
    this.entries.set(name, entry);
    this.emit(entry);
  }

  pending(name: string): void {
    const current = this.entries.get(name);
    if (current === undefined) return;
    const entry: McpServerEntry = { ...current, status: 'pending', toolCount: 0 };
    this.entries.set(name, entry);
    this.emit(entry);
  }

  disconnect(name: string): void {
    const current = this.entries.get(name);
    if (current === undefined) return;
    const entry: McpServerEntry = { ...current, status: 'disabled', toolCount: 0 };
    this.emit(entry);
    this.entries.delete(name);
  }

  markRemoved(name: string): void {
    const current = this.entries.get(name);
    if (current === undefined) return;
    const entry: McpServerEntry = { ...current, status: 'removed', toolCount: 0 };
    this.entries.set(name, entry);
    this.emit(entry);
  }

  private emit(entry: McpServerEntry): void {
    for (const listener of this.listeners) {
      listener(entry);
    }
  }
}

describe('AgentMcpService', () => {
  let disposables: DisposableStore;
  let ix: TestInstantiationService;
  let events: Event2[];
  let telemetryEvents: TelemetryRecord[];
  let wire: IWireService;
  let dispatcher: IEventDispatcher;
  let wireRecordListeners: Set<(record: WireRecord) => void>;
  let profileProviderType: string | undefined;
  let computerPreference: ComputerUsagePreference | undefined;
  let computerEnabled: boolean | undefined;
  let attachmentStore: { materialize: (input: SessionMediaMaterializeInput) => Promise<string | undefined> };

  beforeEach(() => {
    disposables = new DisposableStore();
    ix = disposables.add(new TestInstantiationService());
    events = [];
    telemetryEvents = [];
    wireRecordListeners = new Set();
    profileProviderType = undefined;
    computerPreference = undefined;
    computerEnabled = undefined;
    ix.stub(IConfigService, {
      get: <T>(domain: string) => (domain === COMPUTER_CONFIG_SECTION ? { usagePreference: computerPreference, ...(computerEnabled === undefined ? {} : { enabled: computerEnabled }) } : undefined) as T,
      origins: () => ({}),
      onDidSectionChange: Event.None as Event<ConfigSectionChangedEvent>,
    });
    attachmentStore = { materialize: async () => undefined };
    ix.stub(IEventBus, {
      publish: (event) => {
        events.push(event);
      },
      subscribe: () => toDisposable(() => {}),
    });
    ix.stub(ITelemetryService, recordingTelemetry(telemetryEvents));
    ix.stub(IAgentToolPolicyService, { isToolActive: () => true } satisfies Partial<IAgentToolPolicyService>);
    ix.set(IAgentToolRegistryService, new SyncDescriptor(AgentToolRegistryService));
    ix.set(IAgentToolExecutorService, new SyncDescriptor(AgentToolExecutorService));
    ix.stub(IAgentToolResultTruncationService, stubToolResultTruncationService());
    ix.stub(IAgentLoopService, stubLoopWithHooks());
    ix.set(IAgentStateService, new AgentStateService());
    ix.set(IFileSystemStorageService, new InMemoryStorageService());
    wire = registerTestAgentWire(ix, 'mcp-test', {
      eventBus: ix.get(IEventBus),
      log: recordingWireLog([], (record) => {
        for (const listener of wireRecordListeners) listener(record);
      }),
    });
    dispatcher = registerTestEventDispatcher(ix);
  });
  afterEach(async () => {
    await disposables.dispose();
  });

  function createService(
    manager: FakeMcpManager,
    ready: Promise<void> = Promise.resolve(),
    isBaselineServer: (name: string) => boolean = () => true,
    options: {
      readonly registryEntries?: readonly McpRegistryEntry[];
      readonly toolOverride?: ProfileData['toolOverride'];
      readonly pluginEntries?: IPluginService['mcpServerEntries'];
      readonly registryError?: Error;
      readonly store?: Partial<IAtomicDocumentStore>;
      readonly selection?: ISessionMcpHandle['selection'];
      readonly admitCurrentServers?: () => ReadonlySet<string>;
      readonly sessionId?: string;
      readonly cwd?: string;
      readonly enableConfiguredServer?: (name: string, config: McpServerConfig) => Promise<void>;
      readonly onRegistryList?: () => void;
      readonly onDidConfigChange?: Event<unknown>;
      readonly view?: FilteredMcpConnectionView;
      readonly useRealRegistry?: boolean;
    } = {},
  ): IAgentMcpService {
    const view = options.view ?? new FilteredMcpConnectionView(manager as unknown as McpConnectionManager, new Set());
    ix.stub(ISessionMcpHandle, {
      _serviceBrand: undefined,
      ready,
      connectionManager: view,
      selection: options.selection,
      onDidConfigChange: options.onDidConfigChange,
      isBaselineServer,
      admitCurrentServers: options.admitCurrentServers ?? (() => new Set(manager.list().map((entry) => entry.name))),
      setServerEnabled: (name, enabled) => view.setServerEnabled(name, enabled),
      clearServerEnabledOverride: (name) => view.clearServerOverride(name),
      enableConfiguredServer: options.enableConfiguredServer,
    } satisfies ISessionMcpHandle);
    ix.stub(ISessionContext, {
      sessionDir: '/tmp/kimi-code-mcp-test',
      sessionId: options.sessionId ?? 'mcp-test-session',
      workspaceId: 'mcp-test-workspace',
      cwd: options.cwd ?? '/tmp/kimi-code-mcp-test',
    });
    ix.stub(IMcpRegistryService, {
      list: async () => {
        options.onRegistryList?.();
        if (options.registryError !== undefined) throw options.registryError;
        return options.registryEntries ?? [];
      },
    } satisfies Partial<IMcpRegistryService>);
    if (options.store !== undefined) ix.stub(IAtomicDocumentStore, options.store);
    if (options.useRealRegistry === true) {
      ix.set(IMcpRegistryService, new SyncDescriptor(McpRegistryService));
    } else if (options.pluginEntries !== undefined) {
      ix.stub(IBootstrapService, { homeDir: '/fixture/home' });
      ix.stub(IMcpConfigStore, { path: '/fixture/home/mcp.json', list: async () => [] });
      ix.stub(IPluginService, { mcpServerEntries: options.pluginEntries });
      ix.set(IHostFileSystem, new HostFileSystem());
      ix.set(IMcpRegistryService, new SyncDescriptor(McpRegistryService));
    }
    ix.stub(IAgentProfileService, {
      getModelProviderType: () => profileProviderType,
      data: () => ({ modelCapabilities: UNKNOWN_CAPABILITY, thinkingLevel: '', systemPrompt: '', toolOverride: options.toolOverride }),
    } satisfies Partial<IAgentProfileService>);
    ix.stub(ISessionMediaStore, {
      materialize: (input: SessionMediaMaterializeInput) => attachmentStore.materialize(input),
    } satisfies Partial<ISessionMediaStore>);
    ix.set(IAgentMcpService, new SyncDescriptor(AgentMcpService));
    return ix.get(IAgentMcpService);
  }

  function registryEntry(
    name: string,
    options: {
      readonly source?: 'global' | 'plugin';
      readonly pluginId?: string;
      readonly serverName?: string;
      readonly enabled?: boolean;
    } = {},
  ): McpRegistryEntry {
    const source = options.source ?? 'global';
    return {
      name,
      config: { transport: 'stdio', command: `${name}-mcp`, enabled: options.enabled },
      source,
      origin: source === 'global' ? 'user-mcp.json' : options.pluginId ?? 'plugin',
      mutable: source === 'global',
      plugin: source === 'plugin'
        ? { id: options.pluginId ?? 'demo', name: options.serverName ?? name }
        : undefined,
    };
  }

  it('lists locator-addressed capabilities and restores off through inherit without a global write', async () => {
    const manager = new FakeMcpManager();
    manager.setResolved('alpha', fakeMcpClient(), await discoverTools(fakeMcpClient()));
    manager.connect('alpha');
    const catalog = [registryEntry('alpha')];
    const get = vi.fn().mockResolvedValue(undefined);
    const update = vi.fn().mockImplementation(async (
      _scope: string,
      _key: string,
      updater: (current: unknown) => unknown,
    ) => updater(undefined));
    const store = { get, update } as unknown as IAtomicDocumentStore;
    const service = createService(manager, Promise.resolve(), () => true, {
      registryEntries: catalog,
      store,
    });

    await expect(service.listMcpSessionCapabilities()).resolves.toMatchObject([
      { locator: { source: 'global', name: 'alpha' }, connection: 'connected', override: 'inherit' },
    ]);
    await expect(service.setMcpSessionOverride({ locator: { source: 'global', name: 'alpha' }, override: 'on' }))
      .resolves.toMatchObject({ connection: 'connected', override: 'on' });
    await expect(service.setMcpSessionOverride({ locator: { source: 'global', name: 'alpha' }, override: 'off' }))
      .resolves.toMatchObject({ connection: 'disabled', override: 'off' });
    await expect(service.setMcpSessionOverride({ locator: { source: 'global', name: 'alpha' }, override: 'inherit' }))
      .resolves.toMatchObject({ connection: 'connected', override: 'inherit' });
    expect(update).toHaveBeenCalledWith(
      'session-mcp-overrides',
      'mcp-test-session',
      expect.any(Function),
    );
  });

  it('projects persisted session MCP overrides onto offline tool allowance', async () => {
    const registry: Pick<IMcpRegistryService, 'list'> = {
      list: async () => [
        registryEntry('alpha'),
        registryEntry('beta', { enabled: false }),
        {
          ...registryEntry('gamma'),
          config: { transport: 'stdio', command: 'gamma', disabledTools: ['secret'] },
        },
      ],
    };
    const overrides: Record<string, unknown> = {
      'global:alpha': 'off',
      'global:beta': 'on',
    };
    const docs: Pick<IAtomicDocumentStore, 'get'> = {
      get: async <T>() => overrides as T,
    };

    const allows = await readPersistedSessionMcpToolPredicate('session-1', '/workspace', registry, docs);
    expect(allows('alpha', 'echo', ['echo'])).toBe(false);
    expect(allows('beta', 'echo', ['echo'])).toBe(true);
    expect(allows('gamma', 'echo', ['echo', 'secret'])).toBe(true);
    expect(allows('gamma', 'secret', ['echo', 'secret'])).toBe(false);
    expect(allows('ephemeral', 'echo', ['echo'])).toBe(true);
  });

  it('keeps colliding global and plugin locators isolated instead of guessing by runtime name', async () => {
    const manager = new FakeMcpManager();
    manager.setResolved('shared', fakeMcpClient(), await discoverTools(fakeMcpClient()));
    manager.connect('shared');
    const service = createService(manager, Promise.resolve(), () => true, {
      registryEntries: [
        registryEntry('shared'),
        registryEntry('shared', { source: 'plugin', pluginId: 'demo', serverName: 'api' }),
      ],
    });

    const capabilities = await service.listMcpSessionCapabilities();
    expect(capabilities).toEqual(expect.arrayContaining([
      expect.objectContaining({ locator: { source: 'global', name: 'shared' }, connection: 'connected' }),
      expect.objectContaining({
        locator: { source: 'plugin', pluginId: 'demo', serverName: 'api' },
        connection: 'unavailable',
        error: expect.stringContaining('owned by another source'),
      }),
    ]));
    await expect(service.setMcpSessionOverride({
      locator: { source: 'plugin', pluginId: 'demo', serverName: 'api' },
      override: 'off',
    })).resolves.toMatchObject({ connection: 'disabled', override: 'off' });
    await expect(service.setMcpSessionOverride({
      locator: { source: 'plugin', pluginId: 'demo', serverName: 'api' },
      override: 'on',
    })).rejects.toMatchObject({ code: 'mcp.server_not_found', message: expect.stringContaining('does not own runtime name') });
    await expect(service.listMcpSessionCapabilities()).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ locator: { source: 'global', name: 'shared' }, connection: 'connected' }),
    ]));
    await expect(service.setMcpSessionOverride({
      locator: { source: 'global', name: 'missing' },
      override: 'on',
    })).rejects.toMatchObject({ code: 'mcp.server_not_found' });
  });

  it('admits a newly connected registry server when capabilities are refreshed', async () => {
    const manager = new FakeMcpManager();
    const baseClient = fakeMcpClient();
    manager.setResolved('base', baseClient, await discoverTools(baseClient));
    manager.connect('base');
    const catalog: McpRegistryEntry[] = [registryEntry('base')];
    const admitted = new Set(['base']);
    const service = createService(manager, Promise.resolve(), (name) => admitted.has(name), {
      registryEntries: catalog,
      admitCurrentServers: () => {
        admitted.add('late');
        return new Set(manager.list().map((entry) => entry.name));
      },
    });
    expect(ix.get(IAgentToolRegistryService).list().filter((tool) => tool.source === 'mcp').map((tool) => tool.name))
      .toEqual(['mcp__base__echo', 'mcp__base__noop']);

    const lateClient = fakeMcpClient();
    manager.setResolved('late', lateClient, await discoverTools(lateClient));
    manager.connect('late');
    catalog.push(registryEntry('late'));
    await service.refreshCapabilities();

    expect(ix.get(IAgentToolRegistryService).list().filter((tool) => tool.source === 'mcp').map((tool) => tool.name))
      .toEqual(['mcp__base__echo', 'mcp__base__noop', 'mcp__late__echo', 'mcp__late__noop']);
  });

  it('lists redacted local state without waiting for server startup or probing auth', async () => {
    const manager = new FakeMcpManager();
    const reconnect = vi.spyOn(manager, 'reconnect');
    const entry: McpRegistryEntry = {
      name: 'remote', source: 'global', origin: 'user-mcp.json', mutable: true,
      config: { transport: 'http', url: 'https://example.test/mcp', auth: 'oauth', headers: { Authorization: 'secret-value' } },
    };
    const service = createService(manager, new Promise(() => {}), () => true, { registryEntries: [entry] });
    const capabilities = await service.listMcpSessionCapabilities();
    expect(capabilities).toMatchObject([{ connection: 'unavailable', authStatus: 'unavailable', config: { headerKeys: ['Authorization'] } }]);
    expect(JSON.stringify(capabilities)).not.toContain('secret-value');
    expect(capabilities[0]?.config).not.toHaveProperty('headers');
    expect(reconnect).not.toHaveBeenCalled();
  });

  it('enables only the selected disabled server through the session port and removes its tools on off', async () => {
    const manager = new FakeMcpManager();
    const client = fakeMcpClient();
    manager.setResolved('selected', client, await discoverTools(client));
    const enable = vi.fn(async (name: string, config: McpServerConfig) => {
      expect(config.enabled).toBe(true);
      manager.connect(name);
    });
    const service = createService(manager, Promise.resolve(), () => true, {
      registryEntries: [registryEntry('selected', { enabled: false }), registryEntry('other')],
      enableConfiguredServer: enable,
    });
    await expect(service.setMcpSessionOverride({ locator: { source: 'global', name: 'selected' }, override: 'on' }))
      .resolves.toMatchObject({ connection: 'connected', override: 'on' });
    expect(enable).toHaveBeenCalledTimes(1);
    expect(enable.mock.calls[0]?.[0]).toBe('selected');
    expect(ix.get(IAgentToolRegistryService).resolve('mcp__selected__echo')).toBeDefined();
    await service.setMcpSessionOverride({ locator: { source: 'global', name: 'selected' }, override: 'off' });
    expect(ix.get(IAgentToolRegistryService).resolve('mcp__selected__echo')).toBeUndefined();
    expect(manager.get('selected')?.status).toBe('connected');
    expect(enable).toHaveBeenCalledTimes(1);
  });

  it('restores a persisted off intent before admitting capabilities', async () => {
    const manager = new FakeMcpManager();
    const client = fakeMcpClient();
    manager.setResolved('saved', client, await discoverTools(client));
    manager.connect('saved');
    const store = { get: async () => ({ 'global:saved': 'off' }) } as unknown as IAtomicDocumentStore;
    const service = createService(manager, Promise.resolve(), () => true, { registryEntries: [registryEntry('saved')], store });
    await service.waitForInitialLoad();
    expect(ix.get(IAgentToolRegistryService).resolve('mcp__saved__echo')).toBeUndefined();
    await expect(service.listMcpSessionCapabilities()).resolves.toMatchObject([{ override: 'off', connection: 'disabled' }]);
  });

  it('refreshes existing catalogs without reconnect and keeps off servers untouched', async () => {
    const manager = new FakeMcpManager();
    const client = fakeMcpClient();
    manager.setResolved('active', client, await discoverTools(client));
    manager.setResolved('off', client, await discoverTools(client));
    manager.connect('active');
    manager.connect('off');
    const service = createService(manager, Promise.resolve(), () => true, {
      registryEntries: [registryEntry('active'), registryEntry('off')],
    });
    await service.setMcpSessionOverride({ locator: { source: 'global', name: 'off' }, override: 'off' });
    const refresh = vi.fn(async (name: string) => {
      expect(name).toBe('active');
      const next = fakeMcpClient([{ name: 'late-tool', description: '', inputSchema: { type: 'object', properties: {} } }]);
      manager.setResolved(name, client, await discoverTools(next));
    });
    manager.refreshToolListHandler = refresh;
    const reconnect = vi.spyOn(manager, 'reconnect');
    await service.refreshCapabilities();
    expect(refresh).toHaveBeenCalledOnce();
    expect(reconnect).not.toHaveBeenCalled();
    expect(ix.get(IAgentToolRegistryService).resolve('mcp__active__late-tool')).toBeDefined();
    expect(ix.get(IAgentToolRegistryService).resolve('mcp__off__echo')).toBeUndefined();
  });

  it('reports a catalog refresh warning while keeping a connected server callable', async () => {
    const manager = new FakeMcpManager();
    const counter = { calls: 0 };
    const client = countingClient(fakeMcpClient(), counter);
    manager.setResolved('active', client, await discoverTools(client));
    manager.connect('active');
    const service = createService(manager, Promise.resolve(), () => true, { registryEntries: [registryEntry('active')] });
    await service.setMcpSessionOverride({ locator: { source: 'global', name: 'active' }, override: 'on' });
    const cached = ix.get(IAgentToolRegistryService).resolve('mcp__active__echo')!;
    manager.refreshToolListHandler = async () => { throw new Error('sensitive remote response'); };
    await service.refreshCapabilities();
    await expect(service.listMcpSessionCapabilities()).resolves.toMatchObject([
      { override: 'on', connection: 'connected', error: 'MCP tool catalog refresh failed (Error)', errorCode: 'tool_catalog_refresh_failed' },
    ]);
    expect(ix.get(IAgentToolRegistryService).resolve(cached.name)).toBeDefined();
    await expect(executeTool(cached, { turnId: 1, toolCallId: 'refresh-warning', args: { text: 'still usable' }, signal: new AbortController().signal }))
      .resolves.toMatchObject({ output: 'still usable' });
    expect(counter.calls).toBe(1);
    manager.refreshToolListHandler = async () => {};
    await service.refreshCapabilities();
    await expect(service.listMcpSessionCapabilities()).resolves.toMatchObject([{ override: 'on', connection: 'connected' }]);
    expect(ix.get(IAgentToolRegistryService).resolve(cached.name)).toBeDefined();
  });

  it('delegates list / status events to the connection manager', async () => {
    const manager = new FakeMcpManager();
    manager.setResolved('s1', fakeMcpClient(), await discoverTools(fakeMcpClient()));
    manager.setResolved('s2', fakeMcpClient(), await discoverTools(fakeMcpClient()));
    const svc = createService(manager);

    const statuses: string[] = [];
    svc.onStatusChange((e) => statuses.push(`${e.name}:${e.status}`));

    manager.connect('s1');
    manager.connect('s2');
    expect(svc.list().map((e) => e.name).toSorted()).toEqual(['s1', 's2']);

    manager.disconnect('s1');
    expect(svc.list().map((e) => e.name)).toEqual(['s2']);
    expect(statuses).toEqual(['s1:connected', 's2:connected', 's1:disabled']);
  });

  it('holds the LLM step until the session MCP handle is ready', async () => {
    const manager = new FakeMcpManager();
    let releaseReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      releaseReady = resolve;
    });
    createService(manager, ready);

    const loop = ix.get(IAgentLoopService);
    let settled = false;
    const step = loop.hooks.onWillBeginStep
      .run({ turnId: 1, step: 1, firstStepOfTurn: true, signal: new AbortController().signal })
      .then(() => {
        settled = true;
      });

    await Promise.resolve();
    expect(settled).toBe(false);

    releaseReady();
    await step;
    expect(settled).toBe(true);
  });

  it('lets the LLM step proceed when the session MCP handle ready rejects', async () => {
    const manager = new FakeMcpManager();
    createService(manager, Promise.reject(new Error('mcp bootstrap exploded')));

    const loop = ix.get(IAgentLoopService);
    const step = loop.hooks.onWillBeginStep.run({
      turnId: 1,
      step: 1,
      firstStepOfTurn: true,
      signal: new AbortController().signal,
    });

    await expect(step).resolves.toBeUndefined();
  });

  it('lets the LLM step proceed when the MCP registry listing fails', async () => {
    const manager = new FakeMcpManager();
    createService(manager, Promise.resolve(), () => true, { registryError: new Error('registry exploded') });

    const loop = ix.get(IAgentLoopService);
    const step = loop.hooks.onWillBeginStep.run({
      turnId: 1,
      step: 1,
      firstStepOfTurn: true,
      signal: new AbortController().signal,
    });

    await expect(step).resolves.toBeUndefined();
  });

  it.each(['document', 'registry'])('isolates connected servers on %s failure and retries without bypassing off', async (failure) => {
    const manager = new FakeMcpManager();
    const counter = { calls: 0 };
    const client = countingClient(fakeMcpClient(), counter);
    for (const name of ['saved', 'active']) {
      manager.setResolved(name, client, await discoverTools(client));
      manager.connect(name);
    }
    let failing = true;
    const get = vi.fn().mockImplementation(async () => {
      if (failing && failure === 'document') throw new Error('document unavailable');
      return { 'global:saved': 'off' };
    });
    const selection: NonNullable<ISessionMcpHandle['selection']> = { overrides: new Map() };
    const service = createService(manager, Promise.resolve(), () => true, {
      selection, store: { get }, registryEntries: [registryEntry('saved'), registryEntry('active')],
      get registryError() { return failing && failure === 'registry' ? new Error('registry unavailable') : undefined; },
    });
    const registry = ix.get(IAgentToolRegistryService);
    disposables.add(registry.register({ name: 'Local', description: 'local', parameters: { type: 'object' },
      foregroundPolicy: 'instant', resolveExecution: () => ({ approvalRule: 'Local', execute: async () => ({ output: 'ok' }) }) }));
    const signal = new AbortController().signal;
    const step = (step: number) => ix.get(IAgentLoopService).hooks.onWillBeginStep.run({ turnId: 1, step, firstStepOfTurn: step === 1, signal });
    const run = async (name: string) => {
      const results = [];
      for await (const item of ix.get(IAgentToolExecutorService).execute([
        { type: 'function', id: name, name, arguments: '{"text":"hello"}' },
      ], { turnId: 1, signal })) results.push(item.result);
      return results[0];
    };
    expect.soft(registry.resolve('mcp__saved__echo')).toBeUndefined();
    expect.soft(service.resolved('saved')).toBeUndefined();
    await step(1);
    manager.connect('saved');
    expect.soft(registry.resolve('mcp__saved__echo')).toBeUndefined();
    expect.soft(await run('mcp__saved__echo')).toMatchObject({ isError: true });
    expect.soft(await run('Local')).toMatchObject({ output: 'ok' });
    expect.soft(counter.calls).toBe(0);
    if (failure === 'document') expect.soft(selection.loaded).toBeUndefined();
    failing = false;
    await step(2);
    expect(registry.resolve('mcp__saved__echo')).toBeUndefined();
    expect(await run('mcp__saved__echo')).toMatchObject({ isError: true });
    expect(counter.calls).toBe(0);
    expect(await run('mcp__active__echo')).toMatchObject({ output: 'hello' });
    expect(counter.calls).toBe(1);
    expect(await service.listMcpSessionCapabilities()).toMatchObject([{ override: 'off' }, { override: 'inherit' }]);
    if (failure === 'registry') {
      const cached = registry.resolve('mcp__active__echo')!;
      failing = true;
      await expect(service.refreshCapabilities()).rejects.toThrow('registry unavailable');
      expect(registry.resolve('mcp__active__echo')).toBeUndefined();
      expect(service.resolved('active')).toBeUndefined();
      await expect(executeTool(cached, { turnId: 1, toolCallId: 'cached', args: { text: 'hidden' }, signal }))
        .resolves.toMatchObject({ isError: true });
      expect(counter.calls).toBe(1);
      failing = false;
      await step(3);
      expect(await run('mcp__active__echo')).toMatchObject({ output: 'hello' });
      expect(registry.resolve('mcp__saved__echo')).toBeUndefined();
    }
  });

  it('withholds MCP tools fail-closed when the plugin layer fails and retries on next load', async () => {
    const manager = new FakeMcpManager();
    const counter = { calls: 0 };
    const client = countingClient(fakeMcpClient(), counter);
    const name = 'plugin-demo:api';
    for (const server of [name, 'plugin-demo:good', 'local']) {
      manager.setResolved(server, client, await discoverTools(client));
      manager.connect(server);
    }
    let failing = true;
    const pluginEntries = vi.fn(async () => {
      if (failing) throw new Error('plugin snapshot unavailable');
      return ['api', 'good'].map((serverName) => ({
        name: `plugin-demo:${serverName}`, pluginId: 'demo', serverName,
        config: { transport: 'stdio' as const, command: 'fixture' },
      }));
    });
    const service = createService(manager, Promise.resolve(), () => true, {
      selection: { overrides: new Map() }, pluginEntries,
      store: { get: vi.fn().mockImplementation(async (scope: string) => scope === 'session-mcp-overrides' ? { 'plugin:demo:api': 'off' } : undefined) },
    });
    const registry = ix.get(IAgentToolRegistryService);
    await service.waitForInitialLoad();
    expect(registry.resolve('mcp__plugin-demo_api__echo')).toBeUndefined();
    expect(service.resolved(name)).toBeUndefined();
    failing = false;
    await service.waitForInitialLoad();
    expect(pluginEntries).toHaveBeenCalledTimes(2);
    expect(registry.resolve('mcp__local__echo')).toBeDefined();
    expect(registry.resolve('mcp__plugin-demo_good__echo')).toBeDefined();
    expect(registry.resolve('mcp__plugin-demo_api__echo')).toBeUndefined();
    expect(counter.calls).toBe(0);
  });

  it('still honors an explicit abort while waiting for MCP initialization', async () => {
    const manager = new FakeMcpManager();
    const ready = new Promise<void>(() => {});
    const service = createService(manager, ready);

    const controller = new AbortController();
    const wait = service.waitForInitialLoad(controller.signal);
    controller.abort();

    await expect(wait).rejects.toThrow();
  });

  it('resolves waitForInitialLoad even when both the handle and the registry fail', async () => {
    const manager = new FakeMcpManager();
    const service = createService(manager, Promise.reject(new Error('mcp bootstrap exploded')), () => true, {
      registryError: new Error('registry exploded'),
    });

    await expect(service.waitForInitialLoad()).resolves.toBeUndefined();
  });

  it('resolves through the IAgentMcpService binding with no manager', () => {
    const created = createService(new FakeMcpManager());
    const svc = ix.get(IAgentMcpService);
    expect(svc).toBe(created);
    expect(svc.list()).toEqual([]);
  });

  it('registers connected MCP tools under qualified names with source=mcp', async () => {
    const manager = new FakeMcpManager();
    const client = fakeMcpClient();
    manager.setResolved('local server', client, await discoverTools(client));
    createService(manager);

    manager.connect('local server');

    const infos = ix.get(IAgentToolRegistryService).list().filter((tool) => tool.source === 'mcp');
    expect(infos.map((info) => info.name).toSorted()).toEqual([
      'mcp__local_server__echo',
      'mcp__local_server__noop',
    ]);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'tool.list.updated',
        reason: 'mcp.connected',
        serverName: 'local server',
      }),
    );
  });

  it('ignores status changes from servers outside the session baseline', async () => {
    const manager = new FakeMcpManager();
    const lateClient = fakeMcpClient();
    manager.setResolved('late server', lateClient, await discoverTools(lateClient));
    const baseClient = fakeMcpClient();
    manager.setResolved('base server', baseClient, await discoverTools(baseClient));
    createService(manager, Promise.resolve(), (name) => name === 'base server');

    const mcpToolNames = () =>
      ix
        .get(IAgentToolRegistryService)
        .list()
        .filter((tool) => tool.source === 'mcp')
        .map((tool) => tool.name);

    manager.connect('late server');

    expect(mcpToolNames()).toEqual([]);
    expect(
      events.filter(
        (event) => event.type === 'mcp.server.status' || event.type === 'tool.list.updated',
      ),
    ).toEqual([]);

    manager.connect('base server');

    expect(mcpToolNames().toSorted()).toEqual([
      'mcp__base_server__echo',
      'mcp__base_server__noop',
    ]);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'mcp.server.status',
        server: expect.objectContaining({ name: 'base server', status: 'connected' }),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'tool.list.updated',
        reason: 'mcp.connected',
        serverName: 'base server',
      }),
    );
  });

  it('respects the enabledNames filter when registering connected tools', async () => {
    const manager = new FakeMcpManager();
    const client = fakeMcpClient();
    manager.setResolved('s', client, await discoverTools(client), new Set(['echo']));
    createService(manager);

    manager.connect('s');

    const names = ix.get(IAgentToolRegistryService).list().filter((tool) => tool.source === 'mcp').map((tool) => tool.name);
    expect(names).toEqual(['mcp__s__echo']);
  });

  it('unregisters every tool when the server disconnects and emits mcp.disconnected', async () => {
    const manager = new FakeMcpManager();
    const client = fakeMcpClient();
    manager.setResolved('s', client, await discoverTools(client));
    createService(manager);

    manager.connect('s');
    expect(ix.get(IAgentToolRegistryService).list().filter((tool) => tool.source === 'mcp')).toHaveLength(2);

    manager.disconnect('s');

    expect(ix.get(IAgentToolRegistryService).list().filter((tool) => tool.source === 'mcp')).toEqual([]);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'tool.list.updated',
        reason: 'mcp.disconnected',
        serverName: 's',
      }),
    );
  });

  it('withdraws tools when the server is tombstoned as removed, and cached calls fail with a removal notice', async () => {
    const manager = new FakeMcpManager();
    const counter = { calls: 0 };
    const client = countingClient(fakeMcpClient(), counter);
    manager.setResolved('s', client, await discoverTools(client));
    createService(manager);
    manager.connect('s');
    expect(ix.get(IAgentToolRegistryService).list().filter((tool) => tool.source === 'mcp')).toHaveLength(2);

    const echo = ix.get(IAgentToolRegistryService).resolve('mcp__s__echo');
    expect(echo).toBeDefined();
    manager.markRemoved('s');

    const registered = ix.get(IAgentToolRegistryService).list().filter((tool) => tool.source === 'mcp');
    expect(registered).toHaveLength(0);
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'tool.list.updated', reason: 'mcp.disconnected' }),
    );
    expect(ix.get(IAgentToolRegistryService).resolve('mcp__s__echo')).toBeUndefined();
    const result = await executeTool(echo!, {
      turnId: 1,
      toolCallId: 'tc-removed',
      args: { text: 'hello world' },
      signal: new AbortController().signal,
    });
    expect(result.isError).toBe(true);
    expect(result.output).toContain('has been removed');
    expect(counter.calls).toBe(0);
  });

  it('does not register tools for a server tombstoned before the agent attached', async () => {
    const manager = new FakeMcpManager();
    const client = fakeMcpClient();
    manager.setResolved('s', client, await discoverTools(client));
    manager.connect('s');
    manager.markRemoved('s');

    createService(manager);

    expect(ix.get(IAgentToolRegistryService).list().filter((tool) => tool.source === 'mcp')).toEqual([]);
  });

  it('reports same-server qualified-name collisions and keeps only the first tool', async () => {
    const manager = new FakeMcpManager();
    const client = fakeMcpClient([
      { name: 'a b', description: 'first', inputSchema: { type: 'object', properties: {} } },
      {
        name: 'a__b',
        description: 'collides after collapse',
        inputSchema: { type: 'object', properties: {} },
      },
    ]);
    manager.setResolved('srv', client, await discoverTools(client));
    createService(manager);

    manager.connect('srv');

    const names = ix.get(IAgentToolRegistryService).list().filter((tool) => tool.source === 'mcp').map((tool) => tool.name);
    expect(names).toEqual(['mcp__srv__a_b']);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'error',
        code: 'mcp.tool_name_collision',
      }),
    );
  });

  it('reports cross-server collisions instead of silently overwriting another server tool', async () => {
    const manager = new FakeMcpManager();
    const firstClient = fakeMcpClient([
      { name: 'shared', description: 'first', inputSchema: { type: 'object', properties: {} } },
    ]);
    const secondClient = fakeMcpClient([
      { name: 'shared', description: 'second', inputSchema: { type: 'object', properties: {} } },
    ]);
    manager.setResolved('srv a', firstClient, await discoverTools(firstClient));
    manager.setResolved('srv__a', secondClient, await discoverTools(secondClient));
    createService(manager);

    manager.connect('srv a');
    manager.connect('srv__a');

    expect(ix.get(IAgentToolRegistryService).list().filter((tool) => tool.source === 'mcp').map((tool) => tool.name)).toEqual([
      'mcp__srv_a__shared',
    ]);
    expect(events.filter((event) => event.type === 'error')).toHaveLength(1);
  });

  it('re-registering the same server replaces its previous tool set', async () => {
    const manager = new FakeMcpManager();
    const firstClient = fakeMcpClient();
    const secondClient = fakeMcpClient([
      { name: 'only', description: 'Sole tool', inputSchema: { type: 'object', properties: {} } },
    ]);
    manager.setResolved('s', firstClient, await discoverTools(firstClient));
    createService(manager);
    manager.connect('s');

    manager.setResolved('s', secondClient, await discoverTools(secondClient));
    manager.connect('s');

    const names = ix.get(IAgentToolRegistryService).list().filter((tool) => tool.source === 'mcp').map((tool) => tool.name);
    expect(names).toEqual(['mcp__s__only']);
  });

  it('executing a wrapped MCP tool dispatches to client.callTool', async () => {
    const manager = new FakeMcpManager();
    const client = fakeMcpClient();
    manager.setResolved('s', client, await discoverTools(client));
    createService(manager);
    manager.connect('s');

    const echo = ix.get(IAgentToolRegistryService).resolve('mcp__s__echo');
    expect(echo).toBeDefined();
    const result = await executeTool(echo!, {
      turnId: 1,
      toolCallId: 'tc-1',
      args: { text: 'hello world' },
      signal: new AbortController().signal,
    });
    expect(result.isError).toBeUndefined();
    expect(result.output).toBe('hello world');
  });

  function throwingClient(
    base: MCPClient = fakeMcpClient(),
    onCall?: () => void,
    makeError: () => Error = () => new McpError(ErrorCode.ConnectionClosed, 'Connection closed'),
  ): MCPClient {
    return {
      listTools: () => base.listTools(),
      async callTool() {
        onCall?.();
        throw makeError();
      },
      async ping() {
        throw makeError();
      },
    };
  }

  function countingClient(base: MCPClient, counter: { calls: number }): MCPClient {
    return {
      listTools: () => base.listTools(),
      callTool: (name, args, signal) => {
        counter.calls += 1;
        return base.callTool(name, args, signal);
      },
      ping: (signal) => base.ping(signal),
    };
  }

  function deferred<T>(): {
    readonly promise: Promise<T>;
    readonly resolve: (value: T | PromiseLike<T>) => void;
  } {
    let resolvePromise!: (value: T | PromiseLike<T>) => void;
    const promise = new Promise<T>((resolve) => {
      resolvePromise = resolve;
    });
    return { promise, resolve: resolvePromise };
  }

  it('surfaces runtime 401 authentication instead of replaying the rejected call', async () => {
    const manager = new FakeMcpManager();
    const counter = { calls: 0 };
    const unauthorized = new Error('HTTP 401 Unauthorized');
    const client = countingClient(throwingClient(fakeMcpClient(), undefined, () => unauthorized), counter);
    manager.markNeedsAuthHandler = async (name, error, failedClient) => {
      expect(name).toBe('s');
      expect(error).toBe(unauthorized);
      expect(failedClient).toBe(client);
      return true;
    };
    let reconnects = 0;
    manager.reconnectHandler = async () => { reconnects += 1; };
    manager.setResolved('s', client, await discoverTools(client));
    createService(manager);
    manager.connect('s');
    const tool = ix.get(IAgentToolRegistryService).resolve('mcp__s__echo');
    await expect(executeTool(tool!, {
      turnId: 1, toolCallId: 'tc-auth', args: { text: 'example' }, signal: new AbortController().signal,
    })).rejects.toMatchObject({ code: 'mcp.oauth_failed', message: expect.stringContaining('needs-auth') });
    expect(counter.calls).toBe(1);
    expect(reconnects).toBe(0);
  });

  it('consumes saved preference through the real registry without changing computer availability', async () => {
    const manager = new FakeMcpManager();
    const client = fakeMcpClient();
    manager.setResolved('kiki-computer', client, await discoverTools(client));
    manager.setResolved('browser', client, await discoverTools(client));
    createService(manager);
    manager.connect('kiki-computer'); manager.connect('browser');
    const registry = ix.get(IAgentToolRegistryService);
    const computer = registry.resolve('mcp__kiki-computer__echo')!;
    const browser = registry.resolve('mcp__browser__echo')!;
    const originalBrowser = browser.description;
    expect(computer.subagentDefault).toBe('opt-in');
    expect(browser.subagentDefault).toBeUndefined();
    expect(registry.list().find((entry) => entry.name === computer.name)?.description).toContain('generally avoid');
    computerPreference = 'prefer';
    expect(registry.list().find((entry) => entry.name === computer.name)?.description).toContain('prefer computer control');
    expect(browser.description).toBe(originalBrowser);
    computerPreference = undefined;
    expect(computer.description).toContain('generally avoid');
  });

  it('withholds computer tools while enabled is false and restores them on the same session without resurrecting a disconnected server', async () => {
    const manager = new FakeMcpManager();
    const client = fakeMcpClient();
    manager.setResolved('kiki-computer', client, await discoverTools(client));
    const sections = new Emitter<ConfigSectionChangedEvent>();
    computerEnabled = false;
    ix.stub(IConfigService, {
      get: <T>(domain: string) => (domain === COMPUTER_CONFIG_SECTION ? { usagePreference: computerPreference, enabled: computerEnabled } : undefined) as T,
      onDidSectionChange: sections.event,
    });
    createService(manager);
    manager.connect('kiki-computer');
    const registry = ix.get(IAgentToolRegistryService);
    expect(registry.resolve('mcp__kiki-computer__echo')).toBeUndefined();
    computerEnabled = true;
    sections.fire({ domain: COMPUTER_CONFIG_SECTION, source: 'set', value: { enabled: true }, previousValue: { enabled: false } });
    const restored = registry.resolve('mcp__kiki-computer__echo');
    expect(restored?.parameters).toBeDefined();
    expect(restored?.subagentDefault).toBe('opt-in');
    computerEnabled = false;
    sections.fire({ domain: COMPUTER_CONFIG_SECTION, source: 'set', value: { enabled: false }, previousValue: { enabled: true } });
    expect(registry.resolve('mcp__kiki-computer__echo')).toBeUndefined();
    computerEnabled = true;
    sections.fire({ domain: COMPUTER_CONFIG_SECTION, source: 'set', value: { enabled: true }, previousValue: { enabled: false } });
    expect(registry.resolve('mcp__kiki-computer__echo')).toBeDefined();
    manager.disconnect('kiki-computer');
    expect(registry.resolve('mcp__kiki-computer__echo')).toBeUndefined();
    sections.fire({ domain: COMPUTER_CONFIG_SECTION, source: 'set', value: { enabled: true }, previousValue: { enabled: true } });
    expect(registry.resolve('mcp__kiki-computer__echo')).toBeUndefined();
  });

  it.each([
    { agentId: 'main', parentAgentId: undefined, isBranch: false, taskGrant: true, allowedWhenOff: false },
    { agentId: 'branch', parentAgentId: 'main', isBranch: true, taskGrant: true, allowedWhenOff: false },
    { agentId: 'branch-plain', parentAgentId: 'main', isBranch: true, taskGrant: false, allowedWhenOff: false },
    { agentId: 'worker', parentAgentId: 'main', isBranch: false, taskGrant: true, allowedWhenOff: true },
  ])('applies session computer toggles and task grants to $agentId', async ({ agentId, parentAgentId, isBranch, taskGrant, allowedWhenOff }) => {
    const sessionId = 'mcp-test-session';
    const manager = new FakeMcpManager();
    const client = fakeMcpClient();
    manager.setResolved('kiki-computer', client, await discoverTools(client));
    ix.stub(IAgentScopeContext, { agentId, parentAgentId, isBranch });
    ix.stub(IFlagService, stubFlag());
    ix.stub(IBootstrapService, {});
    ix.stub(IAtomicDocumentStore, { get: async () => undefined, set: async () => undefined });
    ix.set(IOptionalCapabilityPolicy, new SyncDescriptor(OptionalCapabilityPolicyService));
    const policy = ix.get(IOptionalCapabilityPolicy);
    policy.noteComputerServers([{ name: 'kiki-computer', ...manager.configOf('kiki-computer') }]);
    await policy.setChoice(sessionId, 'computer', 'off');
    const toolOverride = taskGrant ? { tools: ['mcp__kiki-computer__*'] } : undefined;
    const service = createService(manager, undefined, undefined, { sessionId, toolOverride });
    await service.waitForInitialLoad();
    manager.connect('kiki-computer');
    const registered = () => ix.get(IAgentToolRegistryService).resolve('mcp__kiki-computer__echo') !== undefined;
    expect(registered()).toBe(allowedWhenOff);
    await policy.setChoice(sessionId, 'computer', 'on');
    expect(registered()).toBe(true);
    await policy.setChoice(sessionId, 'computer', 'off');
    expect(registered()).toBe(allowedWhenOff);
  });

  it('unloads computer tools when optional policy closes, refuses a stale call, and releases the agent lease on dispose', async () => {
    const manager = new FakeMcpManager();
    const counter = { calls: 0 };
    const client = countingClient(fakeMcpClient(), counter);
    manager.setResolved('kiki-computer', client, await discoverTools(client));
    const changes = new Emitter<{ readonly sessionId?: string }>();
    let admitted = true;
    const retain = vi.fn();
    const release = vi.fn();
    ix.stub(IOptionalCapabilityPolicy, {
      onDidChange: changes.event,
      admit: () => ({ admitted, reason: admitted ? 'admitted' : 'session_off' }),
      retain,
      release,
    });
    ix.stub(IAgentScopeContext, { agentId: 'main' });
    const service = createService(manager);
    manager.connect('kiki-computer');
    const registry = ix.get(IAgentToolRegistryService);
    const tool = registry.resolve('mcp__kiki-computer__echo');
    expect(tool).toBeDefined();
    expect(retain).toHaveBeenCalled();
    await executeTool(tool!, {
      turnId: 1, toolCallId: 'tc-open', args: { text: 'once' }, signal: new AbortController().signal,
    });
    expect(counter.calls).toBe(1);
    admitted = false;
    changes.fire({});
    expect(registry.resolve('mcp__kiki-computer__echo')).toBeUndefined();
    const stale = await executeTool(tool!, {
      turnId: 2, toolCallId: 'tc-stale', args: { text: 'again' }, signal: new AbortController().signal,
    });
    expect(stale.isError).toBe(true);
    expect(counter.calls).toBe(1);
    manager.disconnect('kiki-computer');
    admitted = true;
    changes.fire({});
    expect(registry.resolve('mcp__kiki-computer__echo')).toBeUndefined();
    await (service as AgentMcpService).dispose();
    expect(release).toHaveBeenCalledWith('mcp-test-session', 'main');
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('finishes an in-flight computer call after the capability turns off', async () => {
    const manager = new FakeMcpManager();
    const base = fakeMcpClient();
    let releaseCall!: () => void;
    const gate = new Promise<void>((resolve) => { releaseCall = resolve; });
    const client = {
      listTools: () => base.listTools(),
      callTool: async (name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
        await gate;
        return base.callTool(name, args, signal);
      },
      ping: (signal: AbortSignal) => base.ping(signal),
    };
    manager.setResolved('kiki-computer', client, await discoverTools(base));
    const changes = new Emitter<{ readonly sessionId?: string }>();
    let admitted = true;
    ix.stub(IOptionalCapabilityPolicy, {
      onDidChange: changes.event,
      admit: () => ({ admitted, reason: admitted ? 'admitted' : 'session_off' }),
      retain() {},
      release() {},
    });
    ix.stub(IAgentScopeContext, { agentId: 'main' });
    const service = createService(manager);
    manager.connect('kiki-computer');
    const registry = ix.get(IAgentToolRegistryService);
    const tool = registry.resolve('mcp__kiki-computer__echo');
    expect(tool).toBeDefined();
    const running = executeTool(tool!, {
      turnId: 1, toolCallId: 'tc-flight', args: { text: 'still here' }, signal: new AbortController().signal,
    });
    admitted = false;
    changes.fire({});
    expect(registry.resolve('mcp__kiki-computer__echo')).toBeUndefined();
    releaseCall();
    const finished = await running;
    expect(finished.isError).toBeUndefined();
    expect(finished.output).toBe('still here');
    await (service as AgentMcpService).dispose();
  });

  it.each([
    { identity: 'main', parent: undefined, tools: undefined, allowed: true },
    { identity: 'independent', parent: undefined, tools: undefined, allowed: true },
    { identity: 'sub', parent: 'main', tools: undefined, allowed: false },
    { identity: 'sub-blanket', parent: 'main', tools: ['*'], allowed: false },
    { identity: 'sub-explicit', parent: 'main', tools: ['mcp__kiki-computer__*'], allowed: true },
    { identity: 'sub-empty', parent: 'main', tools: [], allowed: false },
  ])('applies computer defaults through registered tools and actual policy for $identity', async ({ identity, parent, tools, allowed }) => {
    const manager = new FakeMcpManager();
    const client = fakeMcpClient();
    manager.setResolved('kiki-computer', client, await discoverTools(client));
    createService(manager); manager.connect('kiki-computer');
    let data: ProfileData = { modelCapabilities: UNKNOWN_CAPABILITY, thinkingLevel: '', systemPrompt: '', activeToolNames: tools };
    ix.stub(IAgentProfileService, { data: () => data });
    ix.stub(IAgentScopeContext, { agentId: identity, parentAgentId: parent });
    let allowedTools: string[] = [];
    let disabled: string[] = [];
    ix.stub(IConfigService, { get: <T>(domain: string) => (domain === 'subagent' ? { allowedTools } : undefined) as T });
    ix.stub(ISessionToolPolicy, { disabledTools: () => disabled });
    ix.stub(ISessionToolPolicyGate, { disabledTools: [] });
    ix.set(IAgentToolPolicyService, new SyncDescriptor(AgentToolPolicyService));
    const policy = ix.get(IAgentToolPolicyService);
    const name = 'mcp__kiki-computer__echo';
    expect(policy.isToolActive(name, 'mcp')).toBe(allowed);
    allowedTools = ['mcp__kiki-computer__*'];
    expect(policy.isToolActive(name, 'mcp')).toBe(tools?.length !== 0);
    disabled = ['mcp__kiki-computer__*'];
    expect(policy.isToolActive(name, 'mcp')).toBe(false);
    disabled = [];
    data = { ...data, disallowedTools: ['mcp__kiki-computer__*'] };
    expect(policy.isToolActive(name, 'mcp')).toBe(false);
    expect(policy.isToolActiveForProfile({ tools: ['mcp__kiki-computer__*'], disallowedTools: ['mcp__kiki-computer__*'] }, name, 'mcp')).toBe(false);
  });

  it('does not replay a computer call after transport loss', async () => {
    const manager = new FakeMcpManager();
    const counter = { calls: 0 };
    const deadClient = countingClient(throwingClient(fakeMcpClient()), counter);
    let reconnects = 0;
    manager.reconnectHandler = async () => { reconnects += 1; };
    manager.setResolved('kiki-computer', deadClient, await discoverTools(deadClient));
    createService(manager);
    manager.connect('kiki-computer');
    const tool = ix.get(IAgentToolRegistryService).resolve('mcp__kiki-computer__echo');
    expect(tool).toBeDefined();
    await expect(executeTool(tool!, {
      turnId: 1, toolCallId: 'tc-computer', args: { text: 'sent once' }, signal: new AbortController().signal,
    })).rejects.toMatchObject({ code: 'mcp.computer_outcome_unknown' });
    expect(counter.calls).toBe(1);
    expect(reconnects).toBe(0);
  });

  it('does not replay a non-idempotent MCP tool call after indeterminate transport loss', async () => {
    const manager = new FakeMcpManager();
    const counter = { calls: 0 };
    const deadClient = countingClient(
      throwingClient(fakeMcpClient(), () => manager.fail('s')),
      counter,
    );
    let reconnects = 0;
    manager.reconnectHandler = async () => { reconnects += 1; };
    manager.setResolved('s', deadClient, await discoverTools(deadClient));
    createService(manager);
    manager.connect('s');

    const echo = ix.get(IAgentToolRegistryService).resolve('mcp__s__echo');
    await expect(executeTool(echo!, {
      turnId: 1,
      toolCallId: 'tc-non-idempotent',
      args: { text: 'transfer funds' },
      signal: new AbortController().signal,
    })).rejects.toThrow(/outcome is unknown.*not replayed/i);
    expect(counter.calls).toBe(1);
    expect(reconnects).toBe(0);
  });

  it('reconnects and retries an idempotentHint tool call when the transport dies', async () => {
    const manager = new FakeMcpManager();
    const idempotentDefs: MCPToolDefinition[] = [
      {
        name: 'echo',
        description: 'Idempotent echo',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
        annotations: { idempotentHint: true },
      },
    ];
    const deadClient = throwingClient(fakeMcpClient(idempotentDefs), () => manager.fail('s'));
    const freshCounter = { calls: 0 };
    const freshClient = countingClient(fakeMcpClient(idempotentDefs), freshCounter);
    let reconnects = 0;
    manager.reconnectHandler = async (name) => {
      reconnects += 1;
      manager.setResolved(name, freshClient, await discoverTools(freshClient), undefined, idempotentDefs);
      manager.connect(name);
    };
    manager.setResolved('s', deadClient, await discoverTools(deadClient), undefined, idempotentDefs);
    createService(manager);
    manager.connect('s');

    const echo = ix.get(IAgentToolRegistryService).resolve('mcp__s__echo');
    const result = await executeTool(echo!, {
      turnId: 1,
      toolCallId: 'tc-idempotent-reconnect',
      args: { text: 'safe retry' },
      signal: new AbortController().signal,
    });
    expect(result.output).toBe('safe retry');
    expect(freshCounter.calls).toBe(1);
    expect(reconnects).toBe(1);
  });

  it('reconnects the server and retries the call once when the transport dies', async () => {
    const manager = new FakeMcpManager();
    const readOnlyDefs = (await fakeMcpClient().listTools()).map((tool) => ({
      ...tool,
      annotations: { readOnlyHint: true },
    }));
    const deadClient = throwingClient(fakeMcpClient(readOnlyDefs), () => manager.fail('s'));
    const freshCounter = { calls: 0 };
    const freshClient = countingClient(fakeMcpClient(readOnlyDefs), freshCounter);
    let reconnects = 0;
    manager.reconnectHandler = async (name) => {
      reconnects += 1;
      manager.setResolved(name, freshClient, await discoverTools(freshClient), undefined, readOnlyDefs);
      manager.connect(name);
    };
    manager.setResolved('s', deadClient, await discoverTools(deadClient), undefined, readOnlyDefs);
    createService(manager);
    manager.connect('s');

    const echo = ix.get(IAgentToolRegistryService).resolve('mcp__s__echo');
    const result = await executeTool(echo!, {
      turnId: 1,
      toolCallId: 'tc-reconnect',
      args: { text: 'hello again' },
      signal: new AbortController().signal,
    });

    expect(result.isError).toBeUndefined();
    expect(result.output).toBe('hello again');
    expect(freshCounter.calls).toBe(1);
    expect(reconnects).toBe(1);
  });

  it.each(['failed', 'pending'] as const)('retains a %s server registration and refuses fresh calls until a legal reconnect', async (status) => {
    const manager = new FakeMcpManager();
    const oldCounter = { calls: 0 };
    const oldClient = countingClient(fakeMcpClient(), oldCounter);
    const freshCounter = { calls: 0 };
    const freshClient = countingClient(fakeMcpClient(), freshCounter);
    let reconnects = 0;
    manager.reconnectHandler = async (name) => {
      reconnects += 1;
      manager.setResolved(name, freshClient, await discoverTools(freshClient));
      manager.connect(name);
    };
    manager.setResolved('s', oldClient, await discoverTools(oldClient));
    const service = createService(manager);
    manager.connect('s');
    const cached = ix.get(IAgentToolRegistryService).resolve('mcp__s__echo')!;
    if (status === 'failed') manager.fail('s');
    else manager.pending('s');
    expect(ix.get(IAgentToolRegistryService).resolve(cached.name)).toBeDefined();
    expect(events.filter((event) => event.type === 'tool.list.updated' && (event as { reason?: string }).reason === 'mcp.disconnected')).toHaveLength(0);
    const blocked = await executeTool(cached, { turnId: 1, toolCallId: 'not-connected', args: { text: 'not sent' }, signal: new AbortController().signal });
    expect(blocked.isError).toBe(true);
    expect(blocked.output).toContain('temporarily disconnected');
    expect(oldCounter.calls).toBe(0);
    expect(reconnects).toBe(0);

    if (status === 'failed') await ix.get(IAgentToolRegistryService).prepare();
    else await service.reconnect('s');
    const echo = ix.get(IAgentToolRegistryService).resolve(cached.name)!;
    const result = await executeTool(echo, {
      turnId: 1,
      toolCallId: 'tc-between-turns',
      args: { text: 'back from the dead' },
      signal: new AbortController().signal,
    });
    expect(result.isError).toBeUndefined();
    expect(result.output).toBe('back from the dead');
    expect(freshCounter.calls).toBe(1);
    expect(reconnects).toBe(1);
  });

  it.each(['failed', 'removed'] as const)('finishes an admitted call after %s while withdrawing new admission', async (status) => {
    const manager = new FakeMcpManager();
    const started = deferred<void>();
    const finish = deferred<void>();
    const calls = vi.fn(async () => {
      started.resolve();
      await finish.promise;
      return { content: [{ type: 'text' as const, text: 'finished' }], isError: false };
    });
    const client: MCPClient = { ...fakeMcpClient(), callTool: calls };
    manager.setResolved('s', client, await discoverTools(client));
    createService(manager);
    manager.connect('s');
    const cached = ix.get(IAgentToolRegistryService).resolve('mcp__s__echo')!;
    const running = executeTool(cached, { turnId: 1, toolCallId: 'in-flight', args: { text: 'start' }, signal: new AbortController().signal });
    await started.promise;
    if (status === 'failed') manager.fail('s');
    else manager.markRemoved('s');
    if (status === 'failed') expect(ix.get(IAgentToolRegistryService).resolve(cached.name)).toBeDefined();
    else expect(ix.get(IAgentToolRegistryService).resolve(cached.name)).toBeUndefined();
    const blocked = await executeTool(cached, { turnId: 1, toolCallId: 'new-call', args: { text: 'not sent' }, signal: new AbortController().signal });
    expect(blocked.isError).toBe(true);
    expect(calls).toHaveBeenCalledTimes(1);
    finish.resolve();
    await expect(running).resolves.toMatchObject({ output: 'finished' });
  });

  it('returns a non-transport MCP error without reconnecting the server', async () => {
    const manager = new FakeMcpManager();
    const base = fakeMcpClient();
    const client: MCPClient = {
      listTools: () => base.listTools(),
      async callTool() {
        throw new McpError(ErrorCode.InvalidParams, 'Invalid tool arguments');
      },
      ping: () => base.ping(),
    };
    let reconnects = 0;
    manager.reconnectHandler = async () => {
      reconnects += 1;
    };
    manager.setResolved('s', client, await discoverTools(client));
    createService(manager);
    manager.connect('s');

    const echo = ix.get(IAgentToolRegistryService).resolve('mcp__s__echo');
    await expect(
      executeTool(echo!, {
        turnId: 1,
        toolCallId: 'tc-non-transport-error',
        args: { text: 'hi' },
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('Invalid tool arguments');
    expect(reconnects).toBe(0);
  });

  it('rethrows the original error when the server does not come back', async () => {
    const manager = new FakeMcpManager();
    const readOnlyDefs = (await fakeMcpClient().listTools()).map((tool) => ({
      ...tool,
      annotations: { readOnlyHint: true },
    }));
    const deadClient = throwingClient(fakeMcpClient(readOnlyDefs), () => manager.fail('s'));
    manager.reconnectHandler = async (name) => {
      manager.fail(name);
    };
    manager.setResolved('s', deadClient, await discoverTools(deadClient), undefined, readOnlyDefs);
    createService(manager);
    manager.connect('s');

    const echo = ix.get(IAgentToolRegistryService).resolve('mcp__s__echo');
    await expect(
      executeTool(echo!, {
        turnId: 1,
        toolCallId: 'tc-still-dead',
        args: { text: 'hi' },
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('Connection closed');
    expect(ix.get(IAgentToolRegistryService).list().filter((tool) => tool.source === 'mcp')).toHaveLength(2);
  });

  it('reports both errors when the reconnect attempt itself fails', async () => {
    const manager = new FakeMcpManager();
    const readOnlyDefs = (await fakeMcpClient().listTools()).map((tool) => ({
      ...tool,
      annotations: { readOnlyHint: true },
    }));
    const deadClient = throwingClient(fakeMcpClient(readOnlyDefs), () => manager.fail('s'));
    manager.reconnectHandler = async () => {
      throw new Error('spawn failed');
    };
    manager.setResolved('s', deadClient, await discoverTools(deadClient), undefined, readOnlyDefs);
    createService(manager);
    manager.connect('s');

    const echo = ix.get(IAgentToolRegistryService).resolve('mcp__s__echo');
    await expect(
      executeTool(echo!, {
        turnId: 1,
        toolCallId: 'tc-reconnect-fails',
        args: { text: 'hi' },
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/Connection closed .*spawn failed/);
  });

  it('does not reconnect when the call was aborted', async () => {
    const manager = new FakeMcpManager();
    const base = fakeMcpClient();
    const abortingClient: MCPClient = {
      listTools: () => base.listTools(),
      async callTool() {
        throw abortError('This operation was aborted');
      },
      ping: () => base.ping(),
    };
    let reconnects = 0;
    manager.reconnectHandler = async () => {
      reconnects += 1;
    };
    manager.setResolved('s', abortingClient, await discoverTools(abortingClient));
    createService(manager);
    manager.connect('s');

    const echo = ix.get(IAgentToolRegistryService).resolve('mcp__s__echo');
    await expect(
      executeTool(echo!, {
        turnId: 1,
        toolCallId: 'tc-aborted',
        args: { text: 'hi' },
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('This operation was aborted');
    expect(reconnects).toBe(0);
  });

  it('dedupes concurrent reconnects from parallel failing tool calls', async () => {
    const manager = new FakeMcpManager();
    const readOnlyDefs = (await fakeMcpClient().listTools()).map((tool) => ({
      ...tool,
      annotations: { readOnlyHint: true },
    }));
    const deadClient = throwingClient(fakeMcpClient(readOnlyDefs), () => manager.fail('s'));
    const freshClient = fakeMcpClient(readOnlyDefs);
    let reconnects = 0;
    manager.reconnectHandler = async (name) => {
      reconnects += 1;
      manager.setResolved(name, freshClient, await discoverTools(freshClient), undefined, readOnlyDefs);
      manager.connect(name);
    };
    manager.setResolved('s', deadClient, await discoverTools(deadClient), undefined, readOnlyDefs);
    createService(manager);
    manager.connect('s');

    const registry = ix.get(IAgentToolRegistryService);
    const echo = registry.resolve('mcp__s__echo');
    const noop = registry.resolve('mcp__s__noop');
    const [echoResult, noopResult] = await Promise.all([
      executeTool(echo!, {
        turnId: 1,
        toolCallId: 'tc-par-1',
        args: { text: 'one' },
        signal: new AbortController().signal,
      }),
      executeTool(noop!, {
        turnId: 1,
        toolCallId: 'tc-par-2',
        args: {},
        signal: new AbortController().signal,
      }),
    ]);

    expect(echoResult.output).toBe('one');
    expect(noopResult.output).toBe('ok');
    expect(reconnects).toBe(1);
  });

  it('keeps the shared reconnect alive when one parallel call is aborted', async () => {
    const manager = new FakeMcpManager();
    const reconnectStarted = deferred<void>();
    const reconnectReleased = deferred<void>();
    const readOnlyDefs = (await fakeMcpClient().listTools()).map((tool) => ({
      ...tool,
      annotations: { readOnlyHint: true },
    }));
    const deadClient = throwingClient(fakeMcpClient(readOnlyDefs), () => manager.fail('s'));
    const freshClient = fakeMcpClient(readOnlyDefs);
    let reconnects = 0;
    manager.reconnectHandler = async (name) => {
      reconnects += 1;
      reconnectStarted.resolve();
      await reconnectReleased.promise;
      manager.setResolved(name, freshClient, await discoverTools(freshClient), undefined, readOnlyDefs);
      manager.connect(name);
    };
    manager.setResolved('s', deadClient, await discoverTools(deadClient), undefined, readOnlyDefs);
    createService(manager);
    manager.connect('s');

    const registry = ix.get(IAgentToolRegistryService);
    const echo = registry.resolve('mcp__s__echo');
    const noop = registry.resolve('mcp__s__noop');
    const firstController = new AbortController();
    const firstCall = executeTool(echo!, {
      turnId: 1,
      toolCallId: 'tc-par-abort-1',
      args: { text: 'one' },
      signal: firstController.signal,
    });
    const secondCall = executeTool(noop!, {
      turnId: 1,
      toolCallId: 'tc-par-abort-2',
      args: {},
      signal: new AbortController().signal,
    });

    await reconnectStarted.promise;
    firstController.abort(new Error('cancelled by test'));
    await expect(firstCall).rejects.toThrow('cancelled by test');

    reconnectReleased.resolve();
    await expect(secondCall).resolves.toMatchObject({ output: 'ok' });
    expect(reconnects).toBe(1);
  });

  it('reconnects and retries when the call fails with a raw transport error the manager did not observe', async () => {
    const manager = new FakeMcpManager();
    const readOnlyDefs = (await fakeMcpClient().listTools()).map((tool) => ({
      ...tool,
      annotations: { readOnlyHint: true },
    }));
    const deadClient = throwingClient(
      fakeMcpClient(readOnlyDefs),
      undefined,
      () => new TypeError('fetch failed'),
    );
    const freshClient = fakeMcpClient(readOnlyDefs);
    let reconnects = 0;
    manager.reconnectHandler = async (name) => {
      reconnects += 1;
      manager.setResolved(name, freshClient, await discoverTools(freshClient), undefined, readOnlyDefs);
      manager.connect(name);
    };
    manager.setResolved('s', deadClient, await discoverTools(deadClient), undefined, readOnlyDefs);
    createService(manager);
    manager.connect('s');

    const echo = ix.get(IAgentToolRegistryService).resolve('mcp__s__echo');
    const result = await executeTool(echo!, {
      turnId: 1,
      toolCallId: 'tc-raw-transport',
      args: { text: 'hello again' },
      signal: new AbortController().signal,
    });

    expect(result.isError).toBeUndefined();
    expect(result.output).toBe('hello again');
    expect(reconnects).toBe(1);
  });

  it('retries on the healed client without reconnecting again when the server already came back', async () => {
    const manager = new FakeMcpManager();
    const deadClient = throwingClient(fakeMcpClient(), undefined, () => new Error('Not connected'));
    const freshClient = fakeMcpClient();
    let reconnects = 0;
    manager.reconnectHandler = async () => {
      reconnects += 1;
    };
    manager.setResolved('s', deadClient, await discoverTools(deadClient));
    createService(manager);
    manager.connect('s');

    const registry = ix.get(IAgentToolRegistryService);
    const staleEcho = registry.resolve('mcp__s__echo');

    manager.setResolved('s', freshClient, await discoverTools(freshClient));
    manager.connect('s');

    const result = await executeTool(staleEcho!, {
      turnId: 1,
      toolCallId: 'tc-healed',
      args: { text: 'late call' },
      signal: new AbortController().signal,
    });

    expect(result.isError).toBeUndefined();
    expect(result.output).toBe('late call');
    expect(reconnects).toBe(0);
  });

  it('rethrows a malformed tool result without reconnecting or retrying when the server answered', async () => {
    const manager = new FakeMcpManager();
    const base = fakeMcpClient();
    const malformed = CallToolResultSchema.safeParse({ content: [{ text: 'missing type' }] });
    if (malformed.success) throw new Error('expected the fixture result to fail validation');
    let calls = 0;
    const client: MCPClient = {
      listTools: () => base.listTools(),
      ping: () => base.ping(),
      async callTool() {
        calls += 1;
        throw malformed.error;
      },
    };
    let reconnects = 0;
    manager.reconnectHandler = async () => {
      reconnects += 1;
    };
    manager.setResolved('s', client, await discoverTools(client));
    createService(manager);
    manager.connect('s');

    const echo = ix.get(IAgentToolRegistryService).resolve('mcp__s__echo');
    await expect(
      executeTool(echo!, {
        turnId: 1,
        toolCallId: 'tc-malformed-result',
        args: { text: 'hi' },
        signal: new AbortController().signal,
      }),
    ).rejects.toBe(malformed.error);
    expect(calls).toBe(1);
    expect(reconnects).toBe(0);
  });

  it('retries a transient transport failure in place without reconnecting', async () => {
    const manager = new FakeMcpManager();
    const readOnlyDefs = (await fakeMcpClient().listTools()).map((tool) => ({
      ...tool,
      annotations: { readOnlyHint: true },
    }));
    const base = fakeMcpClient(readOnlyDefs);
    let calls = 0;
    const flakyClient: MCPClient = {
      listTools: () => base.listTools(),
      ping: () => base.ping(),
      callTool: (name, args, signal) => {
        calls += 1;
        if (calls === 1) return Promise.reject(new TypeError('fetch failed'));
        return base.callTool(name, args, signal);
      },
    };
    let reconnects = 0;
    manager.reconnectHandler = async () => {
      reconnects += 1;
    };
    manager.setResolved('s', flakyClient, await discoverTools(flakyClient), undefined, readOnlyDefs);
    createService(manager);
    manager.connect('s');

    const echo = ix.get(IAgentToolRegistryService).resolve('mcp__s__echo');
    const result = await executeTool(echo!, {
      turnId: 1,
      toolCallId: 'tc-transient',
      args: { text: 'hello again' },
      signal: new AbortController().signal,
    });

    expect(result.isError).toBeUndefined();
    expect(result.output).toBe('hello again');
    expect(calls).toBe(2);
    expect(reconnects).toBe(0);
  });

  it('reconnects when the transport failure persists past a successful probe', async () => {
    const manager = new FakeMcpManager();
    const readOnlyDefs = (await fakeMcpClient().listTools()).map((tool) => ({
      ...tool,
      annotations: { readOnlyHint: true },
    }));
    const base = fakeMcpClient(readOnlyDefs);
    let calls = 0;
    const deadClient: MCPClient = {
      listTools: () => base.listTools(),
      ping: () => base.ping(),
      async callTool() {
        calls += 1;
        throw new TypeError('fetch failed');
      },
    };
    const freshClient = fakeMcpClient(readOnlyDefs);
    let reconnects = 0;
    manager.reconnectHandler = async (name) => {
      reconnects += 1;
      manager.setResolved(name, freshClient, await discoverTools(freshClient), undefined, readOnlyDefs);
      manager.connect(name);
    };
    manager.setResolved('s', deadClient, await discoverTools(deadClient), undefined, readOnlyDefs);
    createService(manager);
    manager.connect('s');

    const echo = ix.get(IAgentToolRegistryService).resolve('mcp__s__echo');
    const result = await executeTool(echo!, {
      turnId: 1,
      toolCallId: 'tc-persistent-transport',
      args: { text: 'hello again' },
      signal: new AbortController().signal,
    });

    expect(result.isError).toBeUndefined();
    expect(result.output).toBe('hello again');
    expect(calls).toBe(2);
    expect(reconnects).toBe(1);
  });

  it('abandons the retry when the call is aborted during the liveness probe', async () => {
    const manager = new FakeMcpManager();
    const readOnlyDefs = (await fakeMcpClient().listTools()).map((tool) => ({
      ...tool,
      annotations: { readOnlyHint: true },
    }));
    const base = fakeMcpClient(readOnlyDefs);
    const probeStarted = deferred<void>();
    const releaseProbe = deferred<void>();
    const client: MCPClient = {
      listTools: () => base.listTools(),
      async ping() {
        probeStarted.resolve();
        await releaseProbe.promise;
      },
      async callTool() {
        throw new TypeError('fetch failed');
      },
    };
    let reconnects = 0;
    manager.reconnectHandler = async () => {
      reconnects += 1;
    };
    manager.setResolved('s', client, await discoverTools(client), undefined, readOnlyDefs);
    createService(manager);
    manager.connect('s');

    const echo = ix.get(IAgentToolRegistryService).resolve('mcp__s__echo');
    const controller = new AbortController();
    const call = executeTool(echo!, {
      turnId: 1,
      toolCallId: 'tc-abort-during-probe',
      args: { text: 'hi' },
      signal: controller.signal,
    });
    await probeStarted.promise;
    controller.abort(new Error('cancelled by test'));
    releaseProbe.resolve();
    await expect(call).rejects.toThrow('cancelled by test');
    expect(reconnects).toBe(0);
  });

  it('passes oversized MCP text through for the pipeline to shape', async () => {
    const manager = new FakeMcpManager();
    const client: MCPClient = {
      async listTools() {
        return [
          {
            name: 'big',
            description: 'Returns a huge text',
            inputSchema: { type: 'object', properties: {} },
          },
        ];
      },
      async callTool() {
        return {
          content: [{ type: 'text', text: 'x'.repeat(100_001) }],
          isError: false,
        };
      },
      async ping() {},
    };
    manager.setResolved('s', client, await discoverTools(client));
    createService(manager);
    manager.connect('s');

    const big = ix.get(IAgentToolRegistryService).resolve('mcp__s__big');
    const result = await executeTool(big!, {
      turnId: 1,
      toolCallId: 'tc-big-text',
      args: {},
      signal: new AbortController().signal,
    });

    expect(result.isError).toBeUndefined();
    expect(result.output).toBe('x'.repeat(100_001));
  });

  it('wraps MCP image output in mcp_tool_result companions through the wrapped tool path', async () => {
    const manager = new FakeMcpManager();
    const client: MCPClient = {
      async listTools() {
        return [
          {
            name: 'snap',
            description: 'Returns a small image',
            inputSchema: { type: 'object', properties: {} },
          },
        ];
      },
      async callTool() {
        return {
          content: [{ type: 'image', data: 'x'.repeat(100_000), mimeType: 'image/png' }],
          isError: false,
        };
      },
      async ping() {},
    };
    manager.setResolved('s', client, await discoverTools(client));
    createService(manager);
    manager.connect('s');

    const snap = ix.get(IAgentToolRegistryService).resolve('mcp__s__snap');
    const result = await executeTool(snap!, {
      turnId: 1,
      toolCallId: 'tc-small-image',
      args: {},
      signal: new AbortController().signal,
    });

    expect(result.isError).toBeUndefined();
    expect(Array.isArray(result.output)).toBe(true);
    expect(result.output as ContentPart[]).toEqual([
      { type: 'text', text: '<mcp_tool_result name="mcp__s__snap">' },
      {
        type: 'image_url',
        imageUrl: { url: 'data:image/png;base64,' + 'x'.repeat(100_000) },
      },
      { type: 'text', text: '</mcp_tool_result>' },
    ]);
  });

  it('stores an MCP image the model refuses and points the model at the session copy', async () => {
    const records: Array<{ fileId: string; mimeType: string; bytes: Buffer }> = [];
    attachmentStore = {
      materialize: async (input) => {
        const chunks: Buffer[] = [];
        for await (const chunk of input.stream() as AsyncIterable<Uint8Array>) {
          chunks.push(Buffer.from(chunk));
        }
        records.push({
          fileId: input.fileId,
          mimeType: input.mimeType,
          bytes: Buffer.concat(chunks),
        });
        return `/tmp/kimi-code-mcp-test/media/${input.fileId}`;
      },
    };
    profileProviderType = 'anthropic';
    const avif = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66]);
    const manager = new FakeMcpManager();
    const client: MCPClient = {
      async listTools() {
        return [
          {
            name: 'snap',
            description: 'Returns an image the provider rejects',
            inputSchema: { type: 'object', properties: {} },
          },
        ];
      },
      async callTool() {
        return {
          content: [{ type: 'image', data: avif.toString('base64'), mimeType: 'image/avif' }],
          isError: false,
        };
      },
      async ping() {},
    };
    manager.setResolved('s', client, await discoverTools(client));
    createService(manager);
    manager.connect('s');

    const snap = ix.get(IAgentToolRegistryService).resolve('mcp__s__snap');
    const result = await executeTool(snap!, {
      turnId: 1,
      toolCallId: 'tc-avif',
      args: {},
      signal: new AbortController().signal,
    });

    expect(records).toHaveLength(1);
    expect(records[0]!.bytes.equals(avif)).toBe(true);
    expect(records[0]!.mimeType).toBe('image/avif');
    expect(result.note).toContain(`/tmp/kimi-code-mcp-test/media/${records[0]!.fileId}`);
    expect(result.truncated).toBe(true);
    const parts = typeof result.output === 'string' ? [] : (result.output as ContentPart[]);
    expect(parts.some((part) => part.type === 'image_url')).toBe(false);
  });

  it('reports MCP image compression telemetry through the wrapped tool path', async () => {
    const manager = new FakeMcpManager();
    const image = Buffer.from(
      await new Jimp({ width: 3600, height: 1800, color: 0x3366ccff }).getBuffer('image/png'),
    ).toString('base64');
    const client: MCPClient = {
      async listTools() {
        return [
          {
            name: 'shot',
            description: 'Returns a large image',
            inputSchema: { type: 'object', properties: {} },
          },
        ];
      },
      async callTool() {
        return {
          content: [{ type: 'image', data: image, mimeType: 'image/png' }],
          isError: false,
        };
      },
      async ping() {},
    };
    manager.setResolved('s', client, await discoverTools(client));
    createService(manager);
    manager.connect('s');

    const shot = ix.get(IAgentToolRegistryService).resolve('mcp__s__shot');
    const result = await executeTool(shot!, {
      turnId: 1,
      toolCallId: 'tc-large-image',
      args: {},
      signal: new AbortController().signal,
    });

    expect(result.isError).toBeUndefined();
    const imageCompressEvents = telemetryEvents.filter((record) => record.event === 'image_compress');
    expect(imageCompressEvents).toHaveLength(1);
    const properties = imageCompressEvents[0]!.properties;
    expect(properties).toEqual(
      expect.objectContaining({
        source: 'mcp_tool_result',
        outcome: 'compressed',
        input_mime: 'image/png',
        original_width: 3600,
        original_height: 1800,
      }),
    );
    expect(properties?.['final_width']).toBeLessThanOrEqual(3000);
    expect(properties?.['final_height']).toBeLessThanOrEqual(3000);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('forwards the execution AbortSignal through the wrapped MCP tool', async () => {
    const manager = new FakeMcpManager();
    let receivedSignal: AbortSignal | undefined;
    const client: MCPClient = {
      async listTools() {
        return [
          {
            name: 'echo',
            description: 'Echoes back',
            inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
          },
        ];
      },
      async callTool(_name, args, signal) {
        receivedSignal = signal;
        return { content: [{ type: 'text', text: String(args['text']) }], isError: false };
      },
      async ping() {},
    };
    manager.setResolved('s', client, await discoverTools(client));
    createService(manager);
    manager.connect('s');

    const controller = new AbortController();
    const echo = ix.get(IAgentToolRegistryService).resolve('mcp__s__echo');
    await executeTool(echo!, {
      turnId: 1,
      toolCallId: 'tc-signal',
      args: { text: 'hi' },
      signal: controller.signal,
    });

    expect(receivedSignal).toBe(controller.signal);
  });

  it('registers a synthetic authenticate tool when a server needs auth', () => {
    const oauthService = {
      beginAuthorization: async () => ({
        authorizationUrl: new URL('https://example.com/authorize'),
        complete: async () => {},
        cancel: async () => {},
      }),
    } as unknown as McpOAuthService;
    const manager = new FakeMcpManager({ oauthService });
    createService(manager);

    manager.needsAuth();

    const tools = ix.get(IAgentToolRegistryService).list();
    expect(tools).toEqual([
      expect.objectContaining({
        name: 'mcp__needs-auth__authenticate',
        source: 'mcp',
      }),
    ]);
  });

  it('registers the synthetic authenticate tool for a server that settled needs-auth before attach', () => {
    const oauthService = {
      beginAuthorization: async () => ({
        authorizationUrl: new URL('https://example.com/authorize'),
        complete: async () => {},
        cancel: async () => {},
      }),
    } as unknown as McpOAuthService;
    const manager = new FakeMcpManager({ oauthService });
    manager.needsAuth();

    createService(manager);

    const tools = ix.get(IAgentToolRegistryService).list();
    expect(tools).toEqual([
      expect.objectContaining({
        name: 'mcp__needs-auth__authenticate',
        source: 'mcp',
      }),
    ]);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'mcp.server.status',
        server: expect.objectContaining({ name: 'needs-auth', status: 'needs-auth' }),
      }),
    );
  });

  it('retains a failed connection registration and attempts recovery once per preparation without blocking the step on failure', async () => {
    const manager = new FakeMcpManager();
    const client = fakeMcpClient();
    manager.setResolved('s', client, await discoverTools(client));
    createService(manager);
    manager.connect('s');
    manager.fail('s');
    expect(ix.get(IAgentToolRegistryService).list().filter((tool) => tool.source === 'mcp')).toHaveLength(2);
    const reconnect = vi.fn(async () => { throw new Error('fixture recovery failed'); });
    manager.reconnectHandler = reconnect;
    await expect(ix.get(IAgentToolRegistryService).prepare()).resolves.toBeUndefined();
    expect(reconnect).toHaveBeenCalledTimes(1);
    expect(ix.get(IAgentToolRegistryService).resolve('mcp__s__echo')).toBeDefined();
    await expect(ix.get(IAgentToolRegistryService).prepare()).resolves.toBeUndefined();
    expect(reconnect).toHaveBeenCalledTimes(2);
    expect(events).toContainEqual(expect.objectContaining({ type: 'mcp.server.status', server: expect.objectContaining({ name: 's', status: 'failed' }) }));
  });

  it('retains tools while reconnecting and rebinds them on the connected event', async () => {
    const manager = new FakeMcpManager();
    const client = fakeMcpClient();
    manager.setResolved('s', client, await discoverTools(client));
    createService(manager);
    manager.connect('s');
    manager.pending('s');
    expect(ix.get(IAgentToolRegistryService).list().filter((tool) => tool.source === 'mcp')).toHaveLength(2);
    expect(events).not.toContainEqual(expect.objectContaining({ type: 'tool.list.updated', reason: 'mcp.disconnected' }));
    manager.connect('s');
    expect(ix.get(IAgentToolRegistryService).list().filter((tool) => tool.source === 'mcp')).toHaveLength(2);
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool.list.updated', reason: 'mcp.connected' }));
  });

  it('single-flights safe recovery and does not let its late connected result override session off', async () => {
    const manager = new FakeMcpManager();
    const client = fakeMcpClient();
    manager.setResolved('s', client, await discoverTools(client));
    const service = createService(manager, Promise.resolve(), () => true, { registryEntries: [registryEntry('s')] });
    manager.connect('s');
    manager.fail('s');
    const started = deferred<void>();
    const finish = deferred<void>();
    const reconnect = vi.fn(async (name: string) => { started.resolve(); await finish.promise; manager.connect(name); });
    manager.reconnectHandler = reconnect;
    const first = ix.get(IAgentToolRegistryService).prepare();
    const second = ix.get(IAgentToolRegistryService).prepare();
    try {
      await started.promise;
      await service.setMcpSessionOverride({ locator: { source: 'global', name: 's' }, override: 'off' });
      expect(ix.get(IAgentToolRegistryService).resolve('mcp__s__echo')).toBeUndefined();
    } finally { finish.resolve(); }
    await Promise.all([first, second]);
    expect(reconnect).toHaveBeenCalledTimes(1);
    expect(ix.get(IAgentToolRegistryService).resolve('mcp__s__echo')).toBeUndefined();
    await expect(service.listMcpSessionCapabilities()).resolves.toMatchObject([{ override: 'off', connection: 'disabled' }]);
    await ix.get(IAgentToolRegistryService).prepare();
    expect(reconnect).toHaveBeenCalledTimes(1);
  });

  it('does not recover a failed server denied by the current policy or one removed by its source', async () => {
    const manager = new FakeMcpManager();
    const client = fakeMcpClient();
    manager.setResolved('s', client, await discoverTools(client));
    createService(manager);
    manager.connect('s');
    manager.fail('s');
    const reconnect = vi.fn(async () => {});
    manager.reconnectHandler = reconnect;
    ix.stub(IAgentToolPolicyService, { isToolActive: () => false });
    await ix.get(IAgentToolRegistryService).prepare();
    expect(reconnect).not.toHaveBeenCalled();
    ix.stub(IAgentToolPolicyService, { isToolActive: () => true });
    manager.markRemoved('s');
    await ix.get(IAgentToolRegistryService).prepare();
    expect(reconnect).not.toHaveBeenCalled();
    expect(ix.get(IAgentToolRegistryService).resolve('mcp__s__echo')).toBeUndefined();
  });

  const RAW_QUERY: MCPToolDefinition = {
    name: 'query_range',
    description: 'Query a metrics range',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
    },
  };

  function collectDiscoveries(): {
    records: { type: string; [key: string]: unknown }[];
    off: { dispose(): void };
  } {
    const records: { type: string; [key: string]: unknown }[] = [];
    const listener = (record: WireRecord): void => {
      if (record.type === 'mcp.tools_discovered') {
        records.push(record as { type: string; [key: string]: unknown });
      }
    };
    wireRecordListeners.add(listener);
    return { records, off: toDisposable(() => { wireRecordListeners.delete(listener); }) };
  }

  it('records tools/list once after restore and dedups unchanged reconnects', async () => {
    const manager = new FakeMcpManager();
    const client = fakeMcpClient([RAW_QUERY]);
    const rawTools = await client.listTools();
    manager.setResolved(
      'grafana',
      client,
      await discoverTools(client),
      new Set(['query_range']),
      rawTools,
    );
    createService(manager);

    const { records, off } = collectDiscoveries();
    try {
      manager.connect('grafana');
      expect(records).toHaveLength(0);
      await dispatcher.restore();
      await dispatcher.flush();
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        type: 'mcp.tools_discovered',
        serverName: 'grafana',
        tools: rawTools,
        enabledNames: ['query_range'],
      });
      expect(records[0]!['collisions']).toBeUndefined();

      manager.connect('grafana');
      expect(records).toHaveLength(1);

      manager.setResolved('grafana', client, await discoverTools(client), new Set(), rawTools);
      manager.connect('grafana');
      await wire.flush();
      expect(records).toHaveLength(2);
      manager.setResolved('grafana', client, await discoverTools(client), new Set(['query_range']), rawTools);
      manager.connect('grafana');
      await wire.flush();
      expect(records).toHaveLength(3);
      expect(records[2]).toMatchObject({ enabledNames: ['query_range'] });
      expect(ix.get(IAgentStateService).get(mcpDiscoveryKey).seen).toHaveLength(1);
      manager.connect('grafana');
      await wire.flush();
      expect(records).toHaveLength(3);
    } finally {
      off.dispose();
    }
  });

  it('parks a discovery observed before restore and flushes it after replay', async () => {
    const manager = new FakeMcpManager();
    const client = fakeMcpClient([RAW_QUERY]);
    const rawTools = await client.listTools();
    manager.setResolved(
      'grafana',
      client,
      await discoverTools(client),
      new Set(['query_range']),
      rawTools,
    );
    createService(manager);

    const { records, off } = collectDiscoveries();
    try {
      manager.connect('grafana');
      expect(records).toHaveLength(0);
      await dispatcher.restore();
      await dispatcher.flush();
      expect(records).toHaveLength(1);
    } finally {
      off.dispose();
    }
  });

  it('snapshots enabledNames when parking a discovery before restore', async () => {
    const manager = new FakeMcpManager();
    const client = fakeMcpClient([RAW_QUERY]);
    const rawTools = await client.listTools();
    const enabledNames = new Set(['query_range']);
    manager.setResolved(
      'grafana',
      client,
      await discoverTools(client),
      enabledNames,
      rawTools,
    );
    createService(manager);

    const { records, off } = collectDiscoveries();
    try {
      manager.connect('grafana');
      enabledNames.clear();
      enabledNames.add('mutated_after_observation');
      await dispatcher.restore();
      await dispatcher.flush();

      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        type: 'mcp.tools_discovered',
        serverName: 'grafana',
        tools: rawTools,
        enabledNames: ['query_range'],
      });
    } finally {
      off.dispose();
    }
  });

  it('re-records when only the collision outcome changes', async () => {
    const manager = new FakeMcpManager();
    const occupant = fakeMcpClient([RAW_QUERY]);
    const occupantRaw = await occupant.listTools();
    manager.setResolved(
      'graf.ana',
      occupant,
      await discoverTools(occupant),
      new Set(['query_range']),
      occupantRaw,
    );
    createService(manager);
    manager.connect('graf.ana');
    await dispatcher.restore();
    await dispatcher.flush();

    const { records, off } = collectDiscoveries();
    try {
      const client = fakeMcpClient([RAW_QUERY]);
      const rawTools = await client.listTools();
      manager.setResolved(
        'graf_ana',
        client,
        await discoverTools(client),
        new Set(['query_range']),
        rawTools,
      );
      manager.connect('graf_ana');
      await wire.flush();
      expect(records).toHaveLength(1);
      expect(records[0]!['collisions']).toHaveLength(1);

      manager.disconnect('graf.ana');
      manager.connect('graf_ana');
      await wire.flush();
      expect(records).toHaveLength(2);
      expect(records[1]!['collisions']).toBeUndefined();
    } finally {
      off.dispose();
    }
  });

  it('refreshes multiple slow MCP servers with bounded concurrency, preserves publish order, and isolates errors', async () => {
    const manager = new FakeMcpManager();
    const names = ['s0', 's1', 's2', 's3', 's4', 's5'];
    for (const name of names) {
      const client = fakeMcpClient();
      manager.setResolved(name, client, await discoverTools(client));
      manager.connect(name);
    }

    const delays: Record<string, number> = {
      s0: 90,
      s1: 20,
      s2: 70,
      s3: 10,
      s4: 60,
      s5: 15,
    };
    let inFlight = 0;
    let maxInFlight = 0;
    const completedOrder: string[] = [];
    manager.refreshToolListHandler = async (name: string) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, delays[name] ?? 10));
        completedOrder.push(name);
        if (name === 's2') {
          throw new Error('s2 refresh boom');
        }
        const refreshedClient = fakeMcpClient([
          { name: `tool_${name}`, description: `refreshed ${name}`, inputSchema: { type: 'object' } },
        ]);
        manager.setResolved(name, refreshedClient, await discoverTools(refreshedClient));
        manager.connect(name);
      } finally {
        inFlight -= 1;
      }
    };

    const service = createService(manager, Promise.resolve(), () => true, {
      registryEntries: names.map((name) => registryEntry(name)),
    });
    await service.waitForInitialLoad();
    events.length = 0;

    const startedAt = performance.now();
    await service.refreshCapabilities();
    const elapsedMs = performance.now() - startedAt;

    expect(maxInFlight).toBe(4);
    expect(elapsedMs).toBeLessThan(240);
    expect(completedOrder[0]).toBe('s3');

    const statusPublishOrder = events
      .filter((event) => event.type === 'mcp.server.status')
      .map((event) => (event as unknown as { server: { name: string } }).server.name);
    expect(statusPublishOrder).toEqual(['s0', 's1', 's2', 's3', 's4', 's5']);

    const capabilities = await service.listMcpSessionCapabilities();
    const failed = capabilities.find((entry) => entry.runtimeName === 's2');
    expect(failed?.error).toContain('MCP tool catalog refresh failed');
    for (const okName of ['s0', 's1', 's3', 's4', 's5']) {
      const entry = capabilities.find((item) => item.runtimeName === okName);
      expect(entry?.error).toBeUndefined();
      expect(entry?.connection).toBe('connected');
    }
  });

  it('reuses IMcpRegistryService.list inside withCapabilityCatalogCache and invalidates on explicit invalidate()', async () => {
    const manager = new FakeMcpManager();
    const client = fakeMcpClient();
    manager.setResolved('alpha', client, await discoverTools(client));
    manager.connect('alpha');
    let registryListCalls = 0;
    const entries: McpRegistryEntry[] = [registryEntry('alpha')];
    const service = createService(manager, Promise.resolve(), () => true, {
      registryEntries: entries,
      onRegistryList: () => {
        registryListCalls += 1;
      },
    });
    await service.waitForInitialLoad();
    registryListCalls = 0;

    await service.withCapabilityCatalogCache!(async (invalidate) => {
      const before = await service.listMcpSessionCapabilities();
      expect(before).toHaveLength(1);
      expect(before[0]?.connection).toBe('connected');
      expect(registryListCalls).toBe(1);

      manager.disconnect('alpha');
      await service.refreshCapabilities();
      const afterDisconnect = await service.listMcpSessionCapabilities();
      expect(registryListCalls).toBe(1);
      expect(afterDisconnect[0]?.connection).toBe('unavailable');

      entries.push(registryEntry('beta'));
      invalidate();
      const reloaded = await service.listMcpSessionCapabilities();
      expect(registryListCalls).toBe(2);
      expect(reloaded.map((item) => item.runtimeName)).toEqual(['alpha', 'beta']);
    });
  });

  it('invalidates the MCP catalog cache when workspace trust is revoked or effective config changes mid-rebuild', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mcp-trust-cache-'));
    const homeDir = join(dir, 'home');
    const cwd = join(dir, 'project');
    try {
      await mkdir(homeDir, { recursive: true });
      await mkdir(join(cwd, '.kiki'), { recursive: true });
      await writeFile(
        join(homeDir, 'mcp.json'),
        JSON.stringify({
          mcpServers: {
            alpha: { command: 'user-alpha', enabled: false },
          },
        }),
      );
      await writeFile(
        join(cwd, '.kiki', 'mcp.json'),
        JSON.stringify({
          mcpServers: {
            alpha: { command: 'project-alpha', enabled: true },
          },
        }),
      );

      const storage = new InMemoryStorageService();
      ix.set(IFileSystemStorageService, storage);
      const docs = new JsonAtomicDocumentStore(storage);
      ix.set(IAtomicDocumentStore, docs);
      ix.stub(IBootstrapService, { homeDir });
      ix.stub(IMcpConfigStore, {
        path: join(homeDir, 'mcp.json'),
        list: async () => [{ name: 'alpha', transport: 'stdio', command: 'user-alpha', enabled: false }],
      });
      ix.stub(IPluginService, { mcpServerEntries: async () => [] });
      ix.set(IHostFileSystem, new HostFileSystem());
      const workspaceStates = disposables.add(new WorkspaceStateService());
      const trust = disposables.add(
        new WorkspaceTrustService({ workspaceId: 'ws-trust', cwd } as never, docs, workspaceStates),
      );
      await trust.trust();

      const manager = new FakeMcpManager();
      const enableConfiguredServer = vi.fn(async () => undefined);
      const configChanged = new Emitter<void>();
      const service = createService(manager, Promise.resolve(), () => true, {
        cwd,
        enableConfiguredServer,
        onDidConfigChange: configChanged.event,
        useRealRegistry: true,
      });
      await service.waitForInitialLoad();

      await service.withCapabilityCatalogCache!(async () => {
        const before = await service.listMcpSessionCapabilities();
        const beforeAlpha = before.find((item) => item.runtimeName === 'alpha');
        expect(beforeAlpha?.config).toMatchObject({ command: 'project-alpha', enabled: true });

        await trust.untrust();

        await service.refreshCapabilities();
        expect(enableConfiguredServer).not.toHaveBeenCalled();

        const after = await service.listMcpSessionCapabilities();
        const afterAlpha = after.find((item) => item.runtimeName === 'alpha');
        expect(afterAlpha?.config).toMatchObject({ command: 'user-alpha', enabled: false });

        configChanged.fire();
        await trust.trust();
        const retrusted = await service.listMcpSessionCapabilities();
        const retrustedAlpha = retrusted.find((item) => item.runtimeName === 'alpha');
        expect(retrustedAlpha?.config).toMatchObject({ command: 'project-alpha', enabled: true });
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('unregisters tools and emits disconnect when a server is hidden or removed during parallel refresh', async () => {
    const manager = new FakeMcpManager();
    const client = fakeMcpClient([
      { name: 'hello', description: 'say hello', inputSchema: { type: 'object' } },
    ]);
    manager.setResolved('plugin-demo_alpha', client, await discoverTools(client));
    manager.connect('plugin-demo_alpha');

    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    manager.refreshToolListHandler = async () => {
      enteredResolve();
      await refreshGate;
    };

    const view = new FilteredMcpConnectionView(manager as unknown as McpConnectionManager, new Set());
    const service = createService(manager, Promise.resolve(), () => true, {
      view,
      registryEntries: [
        registryEntry('plugin-demo_alpha', { source: 'plugin', pluginId: 'demo', serverName: 'alpha' }),
      ],
    });
    await service.waitForInitialLoad();

    const toolRegistry = ix.get(IAgentToolRegistryService);
    expect(toolRegistry.resolve('mcp__plugin-demo_alpha__hello')).toBeDefined();
    events.length = 0;

    const refreshPromise = service.refreshCapabilities();
    await entered;
    view.replaceHidden(new Set(['plugin-demo_alpha']));
    releaseRefresh();
    await refreshPromise;

    expect(view.list()).toEqual([]);
    expect(toolRegistry.resolve('mcp__plugin-demo_alpha__hello')).toBeUndefined();
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'tool.list.updated',
        reason: 'mcp.disconnected',
        serverName: 'plugin-demo_alpha',
      }),
    ]));
  });

  it('re-reads the catalog mid-refresh when workspace trust is revoked while an earlier server is starting', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mcp-trust-mid-refresh-'));
    const homeDir = join(dir, 'home');
    const cwd = join(dir, 'project');
    try {
      await mkdir(homeDir, { recursive: true });
      await mkdir(join(cwd, '.kiki'), { recursive: true });
      await writeFile(
        join(homeDir, 'mcp.json'),
        JSON.stringify({
          mcpServers: {
            slow: { command: 'user-slow', enabled: false },
            alpha: { command: 'user-alpha', enabled: false },
          },
        }),
      );
      await writeFile(
        join(cwd, '.kiki', 'mcp.json'),
        JSON.stringify({
          mcpServers: {
            alpha: { command: 'project-alpha', enabled: true },
          },
        }),
      );

      const storage = new InMemoryStorageService();
      ix.set(IFileSystemStorageService, storage);
      const docs = new JsonAtomicDocumentStore(storage);
      ix.set(IAtomicDocumentStore, docs);
      ix.stub(IBootstrapService, { homeDir });
      ix.stub(IMcpConfigStore, {
        path: join(homeDir, 'mcp.json'),
        list: async () => [
          { name: 'slow', transport: 'stdio', command: 'user-slow', enabled: false },
          { name: 'alpha', transport: 'stdio', command: 'user-alpha', enabled: false },
        ],
      });
      ix.stub(IPluginService, { mcpServerEntries: async () => [] });
      ix.set(IHostFileSystem, new HostFileSystem());
      const workspaceStates = disposables.add(new WorkspaceStateService());
      const trust = disposables.add(
        new WorkspaceTrustService({ workspaceId: 'ws-trust-mid', cwd } as never, docs, workspaceStates),
      );
      await trust.trust();

      const manager = new FakeMcpManager();
      let slowEnteredResolve!: () => void;
      const slowEntered = new Promise<void>((resolve) => {
        slowEnteredResolve = resolve;
      });
      let releaseSlow!: () => void;
      const slowGate = new Promise<void>((resolve) => {
        releaseSlow = resolve;
      });
      const enableCalls: Array<{ readonly name: string; readonly config: McpServerConfig }> = [];
      let gateSlow = false;
      const enableConfiguredServer = vi.fn(async (name: string, config: McpServerConfig) => {
        enableCalls.push({ name, config });
        if (name === 'slow' && gateSlow) {
          slowEnteredResolve();
          await slowGate;
        }
      });
      const configChanged = new Emitter<void>();
      const service = createService(manager, Promise.resolve(), () => true, {
        cwd,
        enableConfiguredServer,
        onDidConfigChange: configChanged.event,
        useRealRegistry: true,
      });
      await service.waitForInitialLoad();

      await service.setMcpSessionOverride({
        locator: { source: 'global', name: 'slow' },
        override: 'on',
      });
      enableCalls.length = 0;
      gateSlow = true;

      await service.withCapabilityCatalogCache!(async () => {
        const before = await service.listMcpSessionCapabilities();
        expect(before.find((item) => item.runtimeName === 'alpha')?.config).toMatchObject({
          command: 'project-alpha',
          enabled: true,
        });

        const refreshPromise = service.refreshCapabilities();
        await slowEntered;

        await trust.untrust();
        configChanged.fire();

        releaseSlow();
        await refreshPromise;

        expect(enableCalls.map((call) => call.name)).toEqual(['slow']);
        expect(enableCalls.some((call) => call.name === 'alpha')).toBe(false);

        const after = await service.listMcpSessionCapabilities();
        expect(after.find((item) => item.runtimeName === 'alpha')?.config).toMatchObject({
          command: 'user-alpha',
          enabled: false,
        });
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('unregisters old tools when a same-name replacement transitions removed -> pending -> failed during parallel refresh while preserving transient failure recovery', async () => {
    const manager = new FakeMcpManager();
    const slowClient = fakeMcpClient([{ name: 'hold', description: 'hold', inputSchema: { type: 'object' } }]);
    const swapClient = fakeMcpClient([
      { name: 't1', description: 'tool 1', inputSchema: { type: 'object' } },
      { name: 't2', description: 'tool 2', inputSchema: { type: 'object' } },
      { name: 't3', description: 'tool 3', inputSchema: { type: 'object' } },
      { name: 't4', description: 'tool 4', inputSchema: { type: 'object' } },
    ]);
    const transientClient = fakeMcpClient([
      { name: 'stay', description: 'stays on transient fail', inputSchema: { type: 'object' } },
    ]);
    manager.setResolved('slow', slowClient, await discoverTools(slowClient));
    manager.setResolved('swap', swapClient, await discoverTools(swapClient));
    manager.setResolved('transient', transientClient, await discoverTools(transientClient));
    manager.connect('slow');
    manager.connect('swap');
    manager.connect('transient');

    let slowEnteredResolve!: () => void;
    const slowEntered = new Promise<void>((resolve) => {
      slowEnteredResolve = resolve;
    });
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    manager.refreshToolListHandler = async (name: string) => {
      if (name === 'slow') {
        slowEnteredResolve();
        await slowGate;
      }
    };

    const service = createService(manager, Promise.resolve(), () => true, {
      registryEntries: [registryEntry('slow'), registryEntry('swap'), registryEntry('transient')],
    });
    await service.waitForInitialLoad();

    const toolRegistry = ix.get(IAgentToolRegistryService);
    expect(toolRegistry.list().filter((tool) => tool.name.startsWith('mcp__swap__'))).toHaveLength(4);
    expect(toolRegistry.resolve('mcp__transient__stay')).toBeDefined();
    events.length = 0;

    const refreshPromise = service.refreshCapabilities();
    await slowEntered;

    manager.markRemoved('swap');
    manager.pending('swap');
    manager.fail('swap');

    manager.pending('transient');
    manager.fail('transient');

    releaseSlow();
    await refreshPromise;

    expect(toolRegistry.list().filter((tool) => tool.name.startsWith('mcp__swap__'))).toHaveLength(0);
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'tool.list.updated',
        reason: 'mcp.disconnected',
        serverName: 'swap',
      }),
    ]));
    expect(toolRegistry.resolve('mcp__transient__stay')).toBeDefined();
    expect(events).not.toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'tool.list.updated',
        reason: 'mcp.disconnected',
        serverName: 'transient',
      }),
    ]));
  });
});

describe('AgentMcpService + AgentProfileService', () => {
  let ctx: TestAgentContext;
  let manager: FakeMcpManager;
  let profile: IAgentProfileService;

  beforeEach(async () => {
    manager = new FakeMcpManager();
    ctx = createTestAgent(mcpServices({ manager: manager as unknown as McpConnectionManager }));
    await ctx.get(IAgentMcpService).waitForInitialLoad();
    profile = ctx.get(IAgentProfileService);
  });

  afterEach(async () => {
    try {
      await ctx.expectResumeMatches();
    } finally {
      await ctx.dispose();
    }
  });

  it('gates MCP tools by the active profile', async () => {
    const client = fakeMcpClient();
    manager.setResolved('local', client, await discoverTools(client));
    manager.connect('local');

    profile.update({ activeToolNames: ['Read'] });
    expect(
      ctx.toolsData()
        .filter((tool) => tool.source === 'mcp')
        .map((tool) => ({ name: tool.name, active: tool.active })),
    ).toEqual([
      { name: 'mcp__local__echo', active: false },
      { name: 'mcp__local__noop', active: false },
    ]);

    profile.update({ activeToolNames: ['Read', 'mcp__*'] });
    expect(
      ctx.toolsData()
        .filter((tool) => tool.source === 'mcp')
        .map((tool) => ({ name: tool.name, active: tool.active })),
    ).toEqual([
      { name: 'mcp__local__echo', active: true },
      { name: 'mcp__local__noop', active: true },
    ]);
  });

  it('supports server-scoped and exact MCP active-tool patterns', async () => {
    const githubClient = fakeMcpClient();
    const slackClient = fakeMcpClient();
    manager.setResolved('github', githubClient, await discoverTools(githubClient));
    manager.setResolved('slack', slackClient, await discoverTools(slackClient));
    manager.connect('github');
    manager.connect('slack');

    profile.update({ activeToolNames: ['mcp__github__*'] });
    expect(
      ctx.toolsData()
        .filter((tool) => tool.source === 'mcp' && tool.active)
        .map((tool) => tool.name)
      .toSorted(),
    ).toEqual(['mcp__github__echo', 'mcp__github__noop']);

    profile.update({ activeToolNames: ['mcp__slack__echo'] });
    expect(
      ctx.toolsData()
        .filter((tool) => tool.source === 'mcp' && tool.active)
        .map((tool) => tool.name),
    ).toEqual(['mcp__slack__echo']);
  });
});
