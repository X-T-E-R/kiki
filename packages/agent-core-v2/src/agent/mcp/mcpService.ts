import { createHash } from 'node:crypto';
import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService, type ISessionScopeHandle } from '#/_base/di/scope';
import { defineState } from '#/state/state';
import type { Tool as KosongTool } from '#/kosong/contract/tool';

import { DisposableStore, type IDisposable } from "#/_base/di/lifecycle";
import { isPromiseLike } from '#/_base/lifecycle/disposer';
import { onUnexpectedError } from '#/_base/errors/unexpectedError';
import { IInstantiationService, ref, type LiveRef } from '#/_base/di/instantiation';
import type {
  McpServerAuthState,
  McpServerLocator,
} from '#/app/mcpManagement/mcpManagement';
import {
  IMcpRegistryService,
  type McpRegistryEntry,
} from '#/app/mcpRegistry/mcpRegistry';
import { toMcpServerConfigView } from '#/mcpCore/configView';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { mcpServerConfigsEqual } from '#/mcpCore/connection-manager';
import type { McpSessionCapability, McpSessionOverride, McpSessionOverrideValue } from './mcp';
import { Service } from "#/_base/di/service";
import { ErrorCodes, Error2, makeErrorPayload } from "#/errors";
import { abortable } from '#/_base/utils/abort';
import { IAgentStateService } from '#/agent/state/agentState';
import { ITelemetryService } from '#/app/telemetry/telemetry';
import { sessionMediaOriginalsDir } from '#/agent/media/image-originals';
import { ISessionMediaStore } from '#/agent/media/sessionMediaStore';
import { IAgentProfileService } from '#/agent/profile/profile';
import { IAgentToolExecutorService } from '#/agent/toolExecutor/toolExecutor';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { IAgentToolPolicyService } from '#/agent/toolPolicy/toolPolicy';
import { IAgentLoopService } from '#/agent/loop/loop';
import { createMcpAuthTool } from '#/agent/mcp/tools/auth';
import { createMcpTool } from '#/agent/mcp/tools/mcp';
import { IAgentRuntimeService, inspectAgentWorkspaceRoots } from '#/agent/runtimeBinding/agentRuntime';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionMcpHandle, type SessionMcpSelection } from '#/session/mcp/sessionMcpHandle';
import { ISessionEphemeralMcpInherit, ISessionEphemeralMcpServers } from '#/session/mcp/ephemeralMcpServers';
import { ISessionWorkspaceContext } from '#/session/workspaceContext/workspaceContext';
import type { McpServerEntry } from '#/mcpCore/connection-manager';
import type { McpServerConfig } from '#/mcpCore/config-schema';
import { IAgentMcpService } from './mcp';
import { qualifyMcpToolName } from '#/mcpCore/tool-naming';
import { IMcpConfigStore } from '#/app/mcpConfig/configStore';
import { IComputerAdmissionService, computerSelectionAdmits, isComputerMcpConfig, setComputerConnectionSelection } from '#/mcpCore/computer';
import { IConfigService } from '#/app/config/config';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { COMPUTER_CONFIG_SECTION, computerToolsEnabled, type ComputerConfig } from '#/app/computer/configSection';
import { capabilityToolsSource } from '#/app/optionalCapability/admit';
import { IOptionalCapabilityPolicy } from '#/app/optionalCapability/policy';
import { IShippedAgentProfileManager } from '#/app/shippedAgentProfiles/shippedAgentProfileManager';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import type { MCPClient, MCPToolDefinition } from '#/mcpCore/types';
import { IEventDispatcher } from '#/state/eventDispatcher';
import {
  mcpDiscoveryKey,
  McpToolsDiscovered,
  type McpToolCollision,
} from './mcpDiscoveryOps';
import { AgentErrorEvent, McpServerStatus, ToolListUpdated } from './mcpEvents';

interface McpToolRegistration {
  readonly disposable: IDisposable;
  readonly serverName: string;
}

interface ComputerToolSession {
  readonly client: MCPClient;
  readonly tools: readonly KosongTool[];
  readonly rawTools: readonly MCPToolDefinition[];
  readonly enabledNames: ReadonlySet<string>;
  readonly admitCall?: () => Promise<{ release(): void } | undefined>;
}

export const mcpMcpToolsByServerKey = defineState<Map<string, string[]>>(
  'mcp.mcpToolsByServer',
  () => new Map(),
);
export const mcpDiscoveryWritesReadyKey = defineState<boolean>(
  'mcp.discoveryWritesReady',
  () => false,
);

export class AgentMcpService extends Service implements IAgentMcpService {
  declare readonly _serviceBrand: undefined;
  private closing = false;
  private readonly externalSubscriptions = this._register(new DisposableStore());
  private readonly mcpTools = new Map<string, McpToolRegistration>();
  private readonly computerSessions = new Map<string, ComputerToolSession>();
  private computerLease: { readonly sessionId: string; readonly agentId: string; readonly policy: IOptionalCapabilityPolicy } | undefined;
  private computerLeaseArmed = false;
  private readonly pendingDiscoveries: Array<() => void> = [];
  private readonly refreshErrors = new Map<string, string>();
  private readonly reconnectableServerTools = new Map<string, readonly string[]>();
  private readonly selection: SessionMcpSelection;
  private sessionServerKeys?: ReadonlyMap<string, string>;
  private selectionReady?: Promise<void>;
  private pluginCatalogPending = false;
  private readonly mcpReadyGuarded: Promise<void>;
  private overrideWrites: Promise<void> = Promise.resolve();

  constructor(
    @ISessionMcpHandle private readonly mcpHandle: ISessionMcpHandle,
    @ISessionContext private readonly sessionContext: ISessionContext,
    @ref(ISessionWorkspaceContext) private readonly workspace: LiveRef<ISessionWorkspaceContext>,
    @ref(IAgentRuntimeService) private readonly runtime: LiveRef<IAgentRuntimeService>,
    @IAgentToolRegistryService private readonly registry: IAgentToolRegistryService,
    @IAgentToolExecutorService toolExecutor: IAgentToolExecutorService,
    @IAgentLoopService loop: IAgentLoopService,
    @IEventDispatcher private readonly dispatcher: IEventDispatcher,
    @ITelemetryService private readonly telemetry: ITelemetryService,
    @IAgentStateService private readonly states: IAgentStateService,
    @IAgentProfileService private readonly profile: IAgentProfileService,
    @IInstantiationService private readonly instantiation: IInstantiationService,
    @IConfigService private readonly configService: IConfigService,
    @IMcpRegistryService private readonly serverRegistry: IMcpRegistryService,
    @ref(IAgentToolPolicyService) private readonly toolPolicy: LiveRef<IAgentToolPolicyService>,
    @ref(IAtomicDocumentStore) private readonly documents: LiveRef<IAtomicDocumentStore>,
    @ref(IComputerAdmissionService) private readonly computerAdmission?: LiveRef<IComputerAdmissionService>,
    @ref(IAgentScopeContext) private readonly agentScope?: LiveRef<IAgentScopeContext>,
    @ref(ISessionEphemeralMcpServers) private readonly ephemeralMcpServers?: LiveRef<Readonly<Record<string, McpServerConfig>>>,
    @ref(ISessionEphemeralMcpInherit) private readonly ephemeralMcpInherit?: LiveRef<ReadonlySet<string>>,
  ) {
    super();
    if (this.instantiation.onWillDispose !== undefined) {
      this._register(this.instantiation.onWillDispose(() => {
        this.closing = true;
        const cleared = this.externalSubscriptions.clear();
        if (isPromiseLike(cleared)) cleared.catch(onUnexpectedError);
      }));
    }
    this.mcpReadyGuarded = this.mcpHandle.ready.catch((error: unknown) => {
      onUnexpectedError(error);
    });
    this.selection = mcpHandle.selection ?? { overrides: new Map() };
    if (mcpHandle.selection === undefined && this.documents.current === undefined) this.sessionServerKeys = new Map();
    this.states.contributeState(mcpDiscoveryKey);
    this.states.contributeState(mcpMcpToolsByServerKey);
    this.states.contributeState(mcpDiscoveryWritesReadyKey);
    this.attachMcpTools();
    void this.ensureSessionSelection();
    if (this.configService.onDidSectionChange !== undefined) {
      this.externalSubscriptions.add(this.configService.onDidSectionChange((event) => {
        if (this.closing || event.domain !== COMPUTER_CONFIG_SECTION) return;
        setComputerConnectionSelection(
          this.configService.get<ComputerConfig>(COMPUTER_CONFIG_SECTION)?.connection,
          this.computerAdmission?.current,
        );
        this.reopenComputerSessions();
      }));
    }
    const capabilityPolicy = this.optionalPolicy();
    if (capabilityPolicy !== undefined) {
      this.externalSubscriptions.add(capabilityPolicy.onDidChange(() => { this.reopenComputerSessions(); }));
      this.watchComputerServers(capabilityPolicy);
    }
    this._register(this.registry.registerPreparation(() => this.prepareCapabilities().catch((error: unknown) => {
      onUnexpectedError(error);
    })));
    loop.hooks.onWillBeginStep.register('mcp', async (ctx, next) => {
      await this.waitForInitialLoad(ctx.signal);
      await next();
    });
    this._register(
      toolExecutor.onWillExecuteTool((event) => {
        event.waitUntil(this.waitForInitialLoad(event.signal));
      }),
    );
    this._register(
      this.dispatcher.hooks.onDidRestore.register('mcp', async (_ctx, next) => {
        this.flushPendingDiscoveries();
        await next();
      }),
    );
  }

  private get mcpToolsByServer(): Map<string, string[]> {
    return this.states.get(mcpMcpToolsByServerKey);
  }

  private get discoveryWritesReady(): boolean {
    return this.states.get(mcpDiscoveryWritesReadyKey);
  }

  private set discoveryWritesReady(value: boolean) {
    this.states.set(mcpDiscoveryWritesReadyKey, value);
  }

  get oauthService() {
    return this.mcpHandle.connectionManager.oauthService;
  }

  waitForInitialLoad(signal?: AbortSignal): Promise<void> {
    const policy = this.optionalPolicy();
    const document = policy === undefined || typeof policy.load !== 'function'
      ? Promise.resolve()
      : policy.load(this.sessionContext.sessionId).catch(() => undefined);
    const ready = Promise.all([
      this.mcpReadyGuarded,
      this.ensureSessionSelection(),
      document,
    ]).then(() => undefined);
    return signal === undefined ? ready : abortable(ready, signal);
  }

  private async prepareCapabilities(): Promise<void> {
    if (this.closing) return;
    await this.waitForInitialLoad();
    if (this.closing) return;
    const policy = this.toolPolicy.current;
    if (policy === undefined) return;
    const manager = this.mcpHandle.connectionManager;
    await Promise.all([...this.reconnectableServerTools].map(async ([name, tools]) => {
      if (manager.get(name)?.status !== 'failed' || this.sessionServerOff(name) ||
        !this.mcpHandle.isBaselineServer(name) || manager.configOf(name)?.enabled === false ||
        !tools.some((tool) => policy.isToolActive(tool, 'mcp')) ||
        (isComputerMcpConfig(manager.configOf(name)) && !this.computerAdmitted())) return;
      try { await manager.reconnectAndJoin(name); } catch { }
    }));
  }

  initialLoadDurationMs(): number {
    return this.mcpHandle.connectionManager.initialLoadDurationMs();
  }

  list() {
    return this.mcpHandle.connectionManager.list();
  }

  resolved(name: string) {
    return this.sessionServerOff(name) ? undefined : this.mcpHandle.connectionManager.resolved(name);
  }

  getRemoteServerUrl(name: string) {
    return this.mcpHandle.connectionManager.getRemoteServerUrl(name);
  }

  private workspaceCwd(): string {
    const runtime = this.runtime.current;
    const workspace = this.workspace.current;
    return runtime === undefined || workspace === undefined
      ? this.sessionContext.cwd
      : inspectAgentWorkspaceRoots(runtime, workspace).workDir;
  }

  async reconnect(name: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    await this.mcpHandle.connectionManager.reconnect(name);
    signal?.throwIfAborted();
  }

  async connect(name: string, config: McpServerConfig): Promise<void> {
    const manager = this.mcpHandle.connectionManager;
    if (manager.connect === undefined) {
      throw new Error2(
        ErrorCodes.NOT_IMPLEMENTED,
        'Connecting an explicit MCP config is not supported for sessions with ephemeral MCP servers',
      );
    }
    await manager.connect(name, config);
  }

  async listMcpSessionCapabilities(): Promise<readonly McpSessionCapability[]> {
    await this.ensureOverridesLoaded();
    const registry = this.serverRegistry;
    if (registry === undefined) return [];
    const catalog = await this.readSessionCatalog(registry);
    const effective = effectiveEntries(catalog);
    return catalog.map((entry) => this.toSessionCapability(entry, effective.get(entry.name)));
  }

  setMcpSessionOverride(input: McpSessionOverride): Promise<McpSessionCapability> {
    const work = this.overrideWrites.catch(() => undefined).then(() => this.applyMcpSessionOverride(input));
    this.overrideWrites = work.then(() => undefined, () => undefined);
    return work;
  }

  async refreshCapabilities(): Promise<void> {
    await this.waitForInitialLoad();
    await this.ensureOverridesLoaded();
    const registry = this.serverRegistry;
    if (registry !== undefined) {
      const catalog = await this.readSessionCatalog(registry);
      this.updateSessionServerKeys(catalog);
      const effective = effectiveEntries(catalog);
      for (const entry of catalog) {
        const override = this.selection.overrides.get(mcpLocatorKey(toMcpLocator(entry)));
        if (!sameRegistryEntry(entry, effective.get(entry.name))) continue;
        if (override === 'off') {
          this.mcpHandle.setServerEnabled?.(entry.name, false);
          this.unregisterMcpServer(entry.name);
        } else if (override === 'on') {
          await this.enableSessionServer(entry);
        } else if (entry.source === 'global') {
          if (entry.config.enabled === false) {
            this.mcpHandle.setServerEnabled?.(entry.name, false);
            this.unregisterMcpServer(entry.name);
          } else {
            const current = this.mcpHandle.connectionManager.configOf(entry.name);
            if (current === undefined || !mcpServerConfigsEqual(current, entry.config)) {
              await this.mcpHandle.enableConfiguredServer?.(entry.name, entry.config, entry.source);
            }
          }
        }
      }
    }
    const admitted = this.mcpHandle.admitCurrentServers?.() ?? new Set<string>();
    for (const entry of this.list()) {
      if (!admitted.has(entry.name) && !this.mcpHandle.isBaselineServer(entry.name)) continue;
      if (entry.status === 'connected') {
        try {
          await this.mcpHandle.connectionManager.refreshToolList?.(entry.name);
          this.refreshErrors.delete(entry.name);
        } catch (error) {
          this.refreshErrors.set(entry.name, `MCP tool catalog refresh failed (${error instanceof Error ? error.name : 'unknown error'})`);
        }
      }
      const current = this.mcpHandle.connectionManager.get(entry.name);
      if (current !== undefined) this.handleMcpServerStatusChange(current);
    }
  }

  private async applyMcpSessionOverride(input: McpSessionOverride): Promise<McpSessionCapability> {
    await this.waitForInitialLoad();
    await this.ensureOverridesLoaded();
    const registry = this.requireServerRegistry();
    const catalog = await this.readSessionCatalog(registry);
    this.updateSessionServerKeys(catalog);
    const selected = catalog.find((entry) => sameMcpLocator(toMcpLocator(entry), input.locator));
    if (selected === undefined) {
      throw new Error2(
        ErrorCodes.MCP_SERVER_NOT_FOUND,
        `MCP server locator ${describeMcpLocator(input.locator)} is unknown or no longer available`,
      );
    }
    const effective = effectiveEntries(catalog);
    const target = effective.get(selected.name);
    if (input.override === 'on' && !sameRegistryEntry(selected, target)) {
      throw new Error2(
        target === undefined ? ErrorCodes.REQUEST_INVALID : ErrorCodes.MCP_SERVER_NOT_FOUND,
        target === undefined
          ? `MCP server locator ${describeMcpLocator(input.locator)} is disabled by its plugin source`
          : `MCP server locator ${describeMcpLocator(input.locator)} does not own runtime name "${selected.name}"`,
      );
    }
    await this.persistSessionOverride(mcpLocatorKey(input.locator), input.override);
    if (sameRegistryEntry(selected, target)) {
      if (input.override === 'off') {
        this.mcpHandle.setServerEnabled?.(selected.name, false);
        this.unregisterMcpServer(selected.name);
      } else if (input.override === 'on') {
        await this.enableSessionServer(selected);
      } else {
        const cleared = await this.mcpHandle.clearServerEnabledOverride?.(selected.name) ?? false;
        if (selected.source === 'global') {
          if (selected.config.enabled === false) {
            this.mcpHandle.setServerEnabled?.(selected.name, false);
            this.unregisterMcpServer(selected.name);
          } else if (!cleared || this.mcpHandle.connectionManager.get(selected.name) === undefined) {
            await this.mcpHandle.enableConfiguredServer?.(selected.name, selected.config, selected.source);
          }
        }
      }
    }
    this.mcpHandle.admitCurrentServers?.();
    for (const entry of this.list()) this.handleMcpServerStatusChange(entry);
    const capability = (await this.listMcpSessionCapabilities())
      .find((candidate) => sameMcpLocator(candidate.locator, input.locator));
    if (capability === undefined) {
      throw new Error2(
        ErrorCodes.MCP_SERVER_NOT_FOUND,
        `MCP server locator ${describeMcpLocator(input.locator)} is no longer available`,
      );
    }
    return capability;
  }

  private async enableSessionServer(entry: McpRegistryEntry): Promise<void> {
    if (this.sessionServerOff(entry.name)) return;
    if (this.mcpHandle.enableConfiguredServer !== undefined) {
      await this.mcpHandle.enableConfiguredServer(entry.name, { ...entry.config, enabled: true }, entry.source);
    } else {
      this.mcpHandle.setServerEnabled?.(entry.name, true);
    }
    if (this.sessionServerOff(entry.name)) {
      this.mcpHandle.setServerEnabled?.(entry.name, false);
      this.unregisterMcpServer(entry.name);
    }
  }

  private ensureOverridesLoaded(): Promise<void> {
    if (this.selection.loaded !== undefined) return this.selection.loaded;
    const load = this.loadSessionOverrides().catch((error: unknown) => {
      if (this.selection.loaded === load) this.selection.loaded = undefined;
      throw error;
    });
    this.selection.loaded = load;
    return load;
  }

  private ensureSessionSelection(): Promise<void> {
    if (this.closing) return Promise.resolve();
    return this.selectionReady ??= this.restoreSessionOverrides().catch((error: unknown) => {
      this.selectionReady = undefined;
      onUnexpectedError(error);
    });
  }

  private async readSessionCatalog(registry: IMcpRegistryService): Promise<readonly McpRegistryEntry[]> {
    try {
      return await registry.list({
        cwd: this.workspaceCwd(),
        onPluginLayerFailure: () => {
          if (this.closing) return;
          this.pluginCatalogPending = true;
          this.selectionReady = undefined;
          for (const name of this.mcpToolsByServer.keys()) {
            if (this.unresolvedPlugin(name)) this.unregisterMcpServer(name);
          }
        },
      });
    } catch (error) {
      if (!this.closing) {
        this.sessionServerKeys = undefined;
        this.selectionReady = undefined;
        for (const name of this.mcpToolsByServer.keys()) this.unregisterMcpServer(name);
      }
      throw error;
    }
  }

  private updateSessionServerKeys(catalog: readonly McpRegistryEntry[]): void {
    const keys = new Map<string, string>();
    for (const entry of effectiveEntries(catalog).values()) {
      keys.set(entry.name, mcpLocatorKey(toMcpLocator(entry)));
    }
    this.sessionServerKeys = keys;
  }

  private unresolvedPlugin(name: string): boolean {
    return this.pluginCatalogPending && name.startsWith('plugin-') &&
      !this.sessionServerKeys?.get(name)?.startsWith('global:');
  }

  private sessionServerOff(name: string): boolean {
    if (this.sessionServerKeys === undefined || this.unresolvedPlugin(name)) return true;
    const key = this.sessionServerKeys.get(name);
    return key === undefined ? unmappedServerOff(name, this.selection.overrides) : this.selection.overrides.get(key) === 'off';
  }

  private async loadSessionOverrides(): Promise<void> {
    const store = this.atomicDocumentStore();
    const sessionId = this.sessionContext.sessionId;
    if (store === undefined || sessionId === undefined) return;
    const persisted = await store.get<unknown>(SESSION_MCP_OVERRIDES_SCOPE, sessionId);
    for (const [key, value] of Object.entries(readSessionOverrides(persisted))) {
      this.selection.overrides.set(key, value);
    }
  }

  private async restoreSessionOverrides(): Promise<void> {
    await Promise.all([this.ensureOverridesLoaded(), this.mcpReadyGuarded]);
    if (this.closing) return;
    const withheld = this.sessionServerKeys === undefined || this.pluginCatalogPending;
    const catalog = await this.readSessionCatalog(this.serverRegistry);
    if (this.closing) return;
    this.updateSessionServerKeys(catalog);
    if (this.selectionReady !== undefined) this.pluginCatalogPending = false;
    if (withheld) {
      for (const entry of this.list()) this.handleMcpServerStatusChange(entry);
    }
    const effective = effectiveEntries(catalog);
    for (const entry of catalog) {
      const override = this.selection.overrides.get(mcpLocatorKey(toMcpLocator(entry)));
      if (override === undefined || !sameRegistryEntry(entry, effective.get(entry.name))) continue;
      if (override === 'on') await this.enableSessionServer(entry);
      else {
        this.mcpHandle.setServerEnabled?.(entry.name, false);
        this.unregisterMcpServer(entry.name);
      }
    }
  }

  private async persistSessionOverride(
    key: string,
    override: McpSessionOverrideValue,
  ): Promise<void> {
    const store = this.atomicDocumentStore();
    const sessionId = this.sessionContext.sessionId;
    if (store === undefined || sessionId === undefined) {
      if (override === 'inherit') this.selection.overrides.delete(key);
      else this.selection.overrides.set(key, override);
      return;
    }
    const next = await store.update<unknown>(SESSION_MCP_OVERRIDES_SCOPE, sessionId, (current) => {
      const values = readSessionOverrides(current);
      if (override === 'inherit') delete values[key];
      else values[key] = override;
      return values;
    });
    this.selection.overrides.clear();
    for (const [storedKey, storedValue] of Object.entries(readSessionOverrides(next))) {
      this.selection.overrides.set(storedKey, storedValue);
    }
  }

  private atomicDocumentStore(): IAtomicDocumentStore | undefined {
    if (this.mcpHandle.selection === undefined) return this.documents.current;
    return this.instantiation.invokeFunction((accessor) => accessor.get(IAtomicDocumentStore));
  }

  private requireServerRegistry(): IMcpRegistryService {
    if (this.serverRegistry === undefined) {
      throw new Error2(ErrorCodes.NOT_IMPLEMENTED, 'MCP session capability catalog is unavailable');
    }
    return this.serverRegistry;
  }

  private toSessionCapability(
    entry: McpRegistryEntry,
    effective?: McpRegistryEntry,
  ): McpSessionCapability {
    const locator = toMcpLocator(entry);
    const override = this.selection.overrides.get(mcpLocatorKey(locator)) ?? 'inherit';
    const managerEntry = sameRegistryEntry(entry, effective)
      ? this.mcpHandle.connectionManager.get(entry.name)
      : undefined;
    const refreshError = managerEntry !== undefined && override !== 'off' ? this.refreshErrors.get(entry.name) : undefined;
    return projectSessionMcpCapability(entry, effective, override, managerEntry, refreshError);
  }

  private reconnectForToolCall(
    serverName: string,
    staleClient: MCPClient,
    signal?: AbortSignal,
  ): Promise<MCPClient | undefined> {
    const work = this.joinHealedOrReconnect(serverName, staleClient);
    return signal === undefined ? work : abortable(work, signal);
  }

  private async joinHealedOrReconnect(
    serverName: string,
    staleClient: MCPClient,
  ): Promise<MCPClient | undefined> {
    const healed = this.resolved(serverName)?.client;
    if (healed !== undefined && healed !== staleClient) return healed;
    await this.mcpHandle.connectionManager.reconnectAndJoin(serverName);
    const current = this.resolved(serverName)?.client;
    return current !== undefined && current !== staleClient ? current : undefined;
  }

  onStatusChange(listener: Parameters<IAgentMcpService['onStatusChange']>[0]) {
    const unsubscribe = this.mcpHandle.connectionManager.onStatusChange(listener);
    return {
      dispose: unsubscribe,
    };
  }

  private attachMcpTools(): void {
    for (const entry of this.list()) {
      this.handleMcpServerStatusChange(entry);
    }
    this.externalSubscriptions.add(
      this.onStatusChange((entry) => {
        if (this.closing) return;
        this.refreshErrors.delete(entry.name);
        this.handleMcpServerStatusChange(entry);
      }),
    );
  }

  private handleMcpServerStatusChange(entry: McpServerEntry): void {
    if (this.closing || this.sessionServerKeys === undefined || this.unresolvedPlugin(entry.name)) return;
    if (!this.mcpHandle.isBaselineServer(entry.name)) return;
    if (this.sessionServerOff(entry.name)) {
      this.reconnectableServerTools.delete(entry.name);
      this.mcpHandle.setServerEnabled?.(entry.name, false);
      this.unregisterMcpServer(entry.name);
      return;
    }
    void this.dispatcher.dispatch(
      new McpServerStatus({
        server: {
          name: entry.name,
          transport: entry.transport,
          status: entry.status,
          toolCount: entry.toolCount,
          error: entry.error,
        },
      }),
    );
    if (entry.status === 'connected') {
      this.registerConnectedMcpServer(entry);
      return;
    }
    if (entry.status === 'failed' || entry.status === 'pending') {
      return;
    }
    this.reconnectableServerTools.delete(entry.name);
    this.computerSessions.delete(entry.name);
    if (entry.status === 'needs-auth') {
      this.registerNeedsAuthMcpServer(entry);
      return;
    }
    const removed = this.unregisterMcpServer(entry.name);
    if (removed) {
      void this.dispatcher.dispatch(
        new ToolListUpdated({
          reason: 'mcp.disconnected',
          serverName: entry.name,
        }),
      );
    }
  }

  private reopenComputerSessions(): void {
    if (this.closing) return;
    for (const [serverName, session] of this.computerSessions) {
      if (this.sessionServerOff(serverName)) continue;
      const registered = this.registerMcpServer(serverName, session.client, session.tools, session.rawTools, session.enabledNames, session.admitCall);
      void this.dispatcher.dispatch(new ToolListUpdated({
        reason: registered.registered.length > 0 ? 'mcp.connected' : 'mcp.disconnected',
        serverName,
      }));
    }
  }

  private watchComputerServers(policy: IOptionalCapabilityPolicy): void {
    if (typeof policy.noteComputerServers !== 'function') return;
    let store: IMcpConfigStore | undefined;
    try {
      store = this.instantiation.invokeFunction((accessor) => accessor.get(IMcpConfigStore));
    } catch {
      store = undefined;
    }
    if (store === undefined || typeof store.list !== 'function') return;
    const configStore = store;
    const publish = () => {
      if (this.closing) return;
      void configStore.list().then((servers) => {
        if (this.closing) return;
        policy.noteComputerServers(servers);
      }).catch(() => undefined);
    };
    publish();
    if (typeof configStore.onDidWrite === 'function') this.externalSubscriptions.add(configStore.onDidWrite(() => { publish(); }));
  }

  private optionalPolicy(): IOptionalCapabilityPolicy | undefined {
    try {
      return this.instantiation.invokeFunction((accessor) => accessor.get(IOptionalCapabilityPolicy)) ?? undefined;
    } catch {
      return undefined;
    }
  }

  private cleanDefaultPath(path: string): boolean {
    try {
      return this.instantiation.invokeFunction((accessor) => accessor.get(IShippedAgentProfileManager))?.isCleanActivePath(path) === true;
    } catch {
      return false;
    }
  }

  private mobileHost(): boolean {
    try {
      return this.instantiation.invokeFunction((accessor) => accessor.get(IBootstrapService))?.mobilePlatform !== undefined;
    } catch {
      return false;
    }
  }

  private computerAdmitted(): boolean {
    const fallback = computerToolsEnabled(this.configService.get<ComputerConfig>(COMPUTER_CONFIG_SECTION), this.mobileHost());
    const policy = this.optionalPolicy();
    if (policy === undefined) return fallback;
    let agent: IAgentScopeContext | undefined;
    try {
      agent = this.instantiation.invokeFunction((accessor) => accessor.get(IAgentScopeContext));
    } catch {
      agent = undefined;
    }
    const profile = this.profile.data();
    const bound = profile.boundProfile;
    const source = capabilityToolsSource(bound?.toolsSource, bound, (path) => this.cleanDefaultPath(path));
    const sessionId = this.sessionContext.sessionId;
    const workspaceId = this.sessionContext.workspaceId;
    if (agent !== undefined) {
      policy.retain(sessionId, agent.agentId, {
        workspaceId,
        agentKind: agent.parentAgentId === undefined || agent.isBranch === true ? 'main' : 'child',
        toolsSource: source,
        declaredTools: source === 'declared' ? [...(profile.toolPolicyBase?.tools ?? bound?.tools ?? [])] : undefined,
        taskTools: profile.toolOverride?.tools === undefined ? undefined : [...profile.toolOverride.tools],
      });
      this.armComputerLease(policy, sessionId, agent.agentId);
    }
    return policy.admit('computer', { sessionId, workspaceId, agentId: agent?.agentId }).admitted;
  }

  private armComputerLease(policy: IOptionalCapabilityPolicy, sessionId: string, agentId: string): void {
    if (this.computerLease?.sessionId === sessionId && this.computerLease.agentId === agentId && this.computerLease.policy === policy) return;
    const previous = this.computerLease;
    if (previous !== undefined) previous.policy.release(previous.sessionId, previous.agentId);
    this.computerLease = { sessionId, agentId, policy };
    if (this.computerLeaseArmed) return;
    this.computerLeaseArmed = true;
    this._register({ dispose: () => {
      const held = this.computerLease;
      this.computerLease = undefined;
      if (held !== undefined) held.policy.release(held.sessionId, held.agentId);
    } });
  }

  private gateSessionCall(serverName: string, computer: boolean, admitCall: (() => Promise<{ release(): void } | undefined>) | undefined): {
    readonly admitCall: () => Promise<{ release(): void } | undefined>;
    readonly unavailableReason: () => string | undefined;
  } {
    const available = () => !this.sessionServerOff(serverName) &&
      this.mcpHandle.connectionManager.get(serverName)?.status === 'connected' &&
      (!computer || this.computerAdmitted());
    return {
      admitCall: async () => {
        if (!available()) return undefined;
        const lease = admitCall === undefined ? { release() {} } : await admitCall();
        if (available()) return lease;
        lease?.release();
        return undefined;
      },
      unavailableReason: () => {
        if (available()) return undefined;
        const status = this.mcpHandle.connectionManager.get(serverName)?.status;
        if (!this.sessionServerOff(serverName) && (status === 'failed' || status === 'pending')) {
          return `MCP server "${serverName}" is temporarily disconnected. It reconnects automatically; retry the call once it is back instead of treating the tool as removed.`;
        }
        return undefined;
      },
    };
  }

  private registerConnectedMcpServer(entry: McpServerEntry): void {
    const resolved = this.resolved(entry.name);
    if (resolved === undefined) return;
    const result = this.registerMcpServer(
      entry.name,
      resolved.client,
      resolved.tools,
      resolved.rawTools,
      resolved.enabledNames,
      resolved.admitCall,
    );
    const serverConfig = this.mcpHandle.connectionManager.configOf(entry.name);
    const connection = this.configService.get<ComputerConfig>(COMPUTER_CONFIG_SECTION)?.connection;
    if (isComputerMcpConfig(serverConfig) && (!this.computerAdmitted() || !computerSelectionAdmits(entry.name, serverConfig, connection))) {
      void this.dispatcher.dispatch(new ToolListUpdated({ reason: 'mcp.disconnected', serverName: entry.name }));
      return;
    }
    if (result.registered.length > 0) this.reconnectableServerTools.set(entry.name, result.registered);
    else this.reconnectableServerTools.delete(entry.name);
    this.emitMcpToolCollisions(entry.name, result.collisions);
    this.recordDiscovery(entry.name, resolved.rawTools, resolved.enabledNames, result.collisions);
    void this.dispatcher.dispatch(
      new ToolListUpdated({
        reason: 'mcp.connected',
        serverName: entry.name,
      }),
    );
  }

  private registerNeedsAuthMcpServer(entry: McpServerEntry): void {
    this.unregisterMcpServer(entry.name);
    const oauthService = this.oauthService;
    const serverUrl = this.getRemoteServerUrl(entry.name);
    if (oauthService === undefined || serverUrl === undefined) return;
    const tool = createMcpAuthTool({
      serverName: entry.name,
      serverUrl,
      oauthService,
      reconnect: (signal) => this.reconnect(entry.name, signal),
    });
    const disposable = this._register(this.registry.register(tool, {
      source: 'mcp',
      discovery: { namespace: `mcp:${entry.name}` },
    }));
    this.mcpTools.set(tool.name, { disposable, serverName: entry.name });
    this.mcpToolsByServer.set(entry.name, [tool.name]);
    void this.dispatcher.dispatch(
      new ToolListUpdated({
        reason: 'mcp.connected',
        serverName: entry.name,
      }),
    );
  }

  private registerMcpServer(
    serverName: string,
    client: MCPClient,
    tools: readonly KosongTool[],
    rawTools: readonly MCPToolDefinition[],
    enabledTools: ReadonlySet<string>,
    admitCall?: () => Promise<{ release(): void } | undefined>,
  ): {
    readonly registered: readonly string[];
    readonly collisions: readonly McpToolCollision[];
  } {
    const serverConfig = this.mcpHandle.connectionManager.configOf(serverName);
    const computer = isComputerMcpConfig(serverConfig);
    const connection = this.configService.get<ComputerConfig>(COMPUTER_CONFIG_SECTION)?.connection;
    if (computer) this.computerSessions.set(serverName, { client, tools, rawTools, enabledNames: enabledTools, admitCall });
    this.unregisterMcpServer(serverName);
    if (computer && (!this.computerAdmitted() || !computerSelectionAdmits(serverName, serverConfig, connection))) {
      return { registered: [], collisions: [] };
    }
    const callAdmission = this.gateSessionCall(serverName, computer, admitCall);
    const annotationsByName = new Map(rawTools.map((raw) => [raw.name, raw.annotations]));
    const qualifiedNames: string[] = [];
    const collisions: McpToolCollision[] = [];
    const seenInThisCall = new Map<string, string>();
    for (const tool of tools) {
      if (!enabledTools.has(tool.name)) continue;
      const qualified = qualifyMcpToolName(serverName, tool.name);
      const firstInThisCall = seenInThisCall.get(qualified);
      if (firstInThisCall !== undefined) {
        collisions.push({
          qualified,
          toolName: tool.name,
          collidesWith: { kind: 'same_server', toolName: firstInThisCall },
        });
        continue;
      }
      const existingEntry = this.mcpTools.get(qualified);
      if (existingEntry !== undefined) {
        collisions.push({
          qualified,
          toolName: tool.name,
          collidesWith: { kind: 'other_server', serverName: existingEntry.serverName },
        });
        continue;
      }
      seenInThisCall.set(qualified, tool.name);
      const isEphemeralServer = Object.hasOwn(this.ephemeralMcpServers?.current ?? {}, serverName);
      const inheritEphemeral = this.ephemeralMcpInherit?.current?.has(serverName) === true;
      const disposable = this._register(
        this.registry.register(
          createMcpTool(qualified, tool, client, {
            serverName,
            sessionId: this.sessionContext.sessionId,
            agentId: this.agentScope?.current?.agentId,
            subagentDefault: isEphemeralServer && !inheritEphemeral ? 'opt-in' : undefined,
            admitCall: callAdmission.admitCall,
            unavailableReason: callAdmission.unavailableReason,
            onUnauthorized: (error, failedClient) =>
              this.mcpHandle.connectionManager.markNeedsAuth(serverName, error, failedClient),
            originalsDir: sessionMediaOriginalsDir(this.sessionContext.sessionDir),
            telemetry: this.telemetry,
            attachmentStore: () =>
              this.instantiation.invokeFunction((accessor) => accessor.get(ISessionMediaStore)),
            providerType: () => this.profile.getModelProviderType(),
            computerControl: computer,
            computerUsagePreference: () => this.configService.get<ComputerConfig>(COMPUTER_CONFIG_SECTION)?.usagePreference ?? 'avoid',
            annotations: annotationsByName.get(tool.name),
            reconnect: (signal) => this.reconnectForToolCall(serverName, client, signal),
            isRemoved: () =>
              this.mcpHandle.connectionManager.get(serverName)?.status === 'removed',
          }),
          { source: 'mcp', discovery: { namespace: `mcp:${serverName}` } },
        ),
      );
      this.mcpTools.set(qualified, { disposable, serverName });
      qualifiedNames.push(qualified);
    }
    this.mcpToolsByServer.set(serverName, qualifiedNames);
    return { registered: qualifiedNames, collisions };
  }

  private unregisterMcpServer(serverName: string): boolean {
    const names = this.mcpToolsByServer.get(serverName);
    if (names === undefined) return false;
    for (const name of names) {
      const entry = this.mcpTools.get(name);
      const result = entry?.disposable.dispose();
      if (isPromiseLike(result)) result.catch(onUnexpectedError);
      this.mcpTools.delete(name);
    }
    this.mcpToolsByServer.delete(serverName);
    return true;
  }

  private recordDiscovery(
    serverName: string,
    rawTools: readonly MCPToolDefinition[],
    enabledNames: ReadonlySet<string>,
    collisions: readonly McpToolCollision[],
  ): void {
    const enabledNamesSnapshot = [...enabledNames].toSorted((a, b) => a.localeCompare(b));
    const work = (): void => {
      const hash = createHash('sha256')
        .update(JSON.stringify({ tools: rawTools, enabledNames: enabledNamesSnapshot, collisions }))
        .digest('hex');
      const key = `${serverName}\n${hash}`;
      if (this.states.get(mcpDiscoveryKey).seen.findLast((entry) => entry.startsWith(`${serverName}\n`)) === key) return;
      void this.dispatcher.dispatch(
        new McpToolsDiscovered({
          serverName,
          hash,
          tools: rawTools,
          enabledNames: enabledNamesSnapshot,
          collisions: collisions.length > 0 ? collisions : undefined,
        }),
      );
    };
    if (!this.discoveryWritesReady) {
      this.pendingDiscoveries.push(work);
      return;
    }
    work();
  }

  private flushPendingDiscoveries(): void {
    this.discoveryWritesReady = true;
    const pending = this.pendingDiscoveries.splice(0);
    for (const work of pending) {
      work();
    }
  }

  private emitMcpToolCollisions(
    serverName: string,
    collisions: readonly McpToolCollision[],
  ): void {
    if (collisions.length === 0) return;
    const summary = collisions
      .map((collision) =>
        collision.collidesWith.kind === 'same_server'
          ? `"${collision.toolName}" -> ${collision.qualified} (collides with "${collision.collidesWith.toolName}" from the same server)`
          : `"${collision.toolName}" -> ${collision.qualified} (collides with server "${collision.collidesWith.serverName}")`,
      )
      .join('; ');
    void this.dispatcher.dispatch(
      new AgentErrorEvent(
        makeErrorPayload(
          ErrorCodes.MCP_TOOL_NAME_COLLISION,
          `MCP server "${serverName}" registered ${collisions.length} tool name` +
            `${collisions.length === 1 ? '' : 's'} ` +
            `that collide with existing qualified names; the losing tools were dropped: ${summary}`,
          { details: { serverName, collisions: collisions as readonly unknown[] } },
        ),
      ),
    );
  }

  override dispose(): void | Promise<void> {
    this.closing = true;
    const cleared = this.externalSubscriptions.clear();
    if (isPromiseLike(cleared)) cleared.catch(onUnexpectedError);
    return super.dispose();
  }
}

export type SessionMcpToolPredicate = (
  serverName: string,
  toolName: string,
  discoveredEnabledNames: readonly string[],
) => boolean;

export function createSessionMcpToolPredicate(
  capabilities: readonly McpSessionCapability[],
  overrides?: ReadonlyMap<string, McpSessionOverrideValue>,
): SessionMcpToolPredicate {
  const known = new Set<string>();
  const effective = new Map<string, McpSessionCapability>();
  for (const capability of capabilities) {
    known.add(capability.runtimeName);
    const current = effective.get(capability.runtimeName);
    if (capability.origin === 'global') {
      effective.set(capability.runtimeName, capability);
      continue;
    }
    if (capability.config.enabled === false || current !== undefined) continue;
    effective.set(capability.runtimeName, capability);
  }
  return (serverName, toolName, discoveredEnabledNames) => {
    if (!known.has(serverName)) {
      if (unmappedServerOff(serverName, overrides)) return false;
      return discoveredEnabledNames.includes(toolName);
    }
    const selected = effective.get(serverName);
    if (selected === undefined || selected.connection === 'disabled') return false;
    if (selected.config.enabledTools !== undefined && !selected.config.enabledTools.includes(toolName)) return false;
    if (selected.config.disabledTools !== undefined && selected.config.disabledTools.includes(toolName)) return false;
    return discoveredEnabledNames.includes(toolName);
  };
}

async function loadPersistedSessionMcpState(
  sessionId: string,
  cwd: string,
  registry: Pick<IMcpRegistryService, 'list'>,
  docs: Pick<IAtomicDocumentStore, 'get'>,
): Promise<{ readonly capabilities: readonly McpSessionCapability[]; readonly overrides: ReadonlyMap<string, StoredSessionOverride> }> {
  const rawOverrides = readSessionOverrides(await docs.get<unknown>(SESSION_MCP_OVERRIDES_SCOPE, sessionId));
  const catalog = await registry.list({ cwd });
  const effective = effectiveEntries(catalog);
  return {
    capabilities: catalog.map((entry) => projectSessionMcpCapability(
      entry,
      effective.get(entry.name),
      rawOverrides[mcpLocatorKey(toMcpLocator(entry))] ?? 'inherit',
      undefined,
    )),
    overrides: new Map(Object.entries(rawOverrides)),
  };
}

async function loadUnstartedSessionMcpState(
  session: ISessionScopeHandle,
): Promise<{ readonly capabilities: readonly McpSessionCapability[]; readonly overrides: ReadonlyMap<string, StoredSessionOverride> }> {
  const context = session.accessor.get(ISessionContext);
  const handle = session.accessor.get(ISessionMcpHandle);
  const registry = session.accessor.get(IMcpRegistryService);
  const docs = session.accessor.get(IAtomicDocumentStore);
  await handle.selection?.loaded;
  const overrides = handle.selection?.loaded === undefined
    ? new Map(Object.entries(readSessionOverrides(await docs.get<unknown>(SESSION_MCP_OVERRIDES_SCOPE, context.sessionId))))
    : handle.selection.overrides;
  const catalog = await registry.list({ cwd: context.cwd });
  const effective = effectiveEntries(catalog);
  return {
    capabilities: catalog.map((entry) => {
      const selected = effective.get(entry.name);
      const managerEntry = sameRegistryEntry(entry, selected) ? handle.connectionManager.get(entry.name) : undefined;
      return projectSessionMcpCapability(entry, selected, overrides.get(mcpLocatorKey(toMcpLocator(entry))) ?? 'inherit', managerEntry);
    }),
    overrides,
  };
}

export async function readPersistedSessionMcpCapabilities(
  sessionId: string,
  cwd: string,
  registry: IMcpRegistryService,
  docs: IAtomicDocumentStore,
): Promise<readonly McpSessionCapability[]> {
  return (await loadPersistedSessionMcpState(sessionId, cwd, registry, docs)).capabilities;
}

export async function readPersistedSessionMcpToolPredicate(
  sessionId: string,
  cwd: string,
  registry: Pick<IMcpRegistryService, 'list'>,
  docs: Pick<IAtomicDocumentStore, 'get'>,
): Promise<SessionMcpToolPredicate> {
  const state = await loadPersistedSessionMcpState(sessionId, cwd, registry, docs);
  return createSessionMcpToolPredicate(state.capabilities, state.overrides);
}

export async function readUnstartedSessionMcpCapabilities(session: ISessionScopeHandle): Promise<readonly McpSessionCapability[]> {
  return (await loadUnstartedSessionMcpState(session)).capabilities;
}

export async function readUnstartedSessionMcpToolPredicate(session: ISessionScopeHandle): Promise<SessionMcpToolPredicate> {
  const state = await loadUnstartedSessionMcpState(session);
  return createSessionMcpToolPredicate(state.capabilities, state.overrides);
}

function projectSessionMcpCapability(
  entry: McpRegistryEntry,
  effective: McpRegistryEntry | undefined,
  override: McpSessionOverrideValue,
  managerEntry: McpServerEntry | undefined,
  refreshError?: string,
): McpSessionCapability {
  return {
    locator: toMcpLocator(entry), runtimeName: entry.name, origin: entry.source,
    config: toMcpServerConfigView(entry.config),
    authStatus: toSessionAuthStatus(entry.config, managerEntry?.status),
    connection: toSessionConnection(entry, managerEntry?.status, managerEntry !== undefined, override, effective),
    override,
    error: refreshError ?? managerEntry?.error ?? toSessionCapabilityError(entry, effective, managerEntry, override),
    errorCode: refreshError === undefined ? undefined : 'tool_catalog_refresh_failed',
  };
}

const SESSION_MCP_OVERRIDES_SCOPE = 'session-mcp-overrides';

type StoredSessionOverride = Exclude<McpSessionOverrideValue, 'inherit'>;

function unmappedServerOff(name: string, overrides?: ReadonlyMap<string, McpSessionOverrideValue>): boolean {
  if (overrides === undefined) return false;
  if (overrides.get(mcpLocatorKey({ source: 'global', name })) === 'off') return true;
  const separator = name.indexOf(':');
  if (!name.startsWith('plugin-') || separator < 0) return false;
  return overrides.get(mcpLocatorKey({
    source: 'plugin', pluginId: name.slice('plugin-'.length, separator), serverName: name.slice(separator + 1),
  })) === 'off';
}

function mcpLocatorKey(locator: McpServerLocator): string {
  return locator.source === 'global'
    ? `global:${encodeURIComponent(locator.name)}`
    : `plugin:${encodeURIComponent(locator.pluginId)}:${encodeURIComponent(locator.serverName)}`;
}

function sameMcpLocator(left: McpServerLocator, right: McpServerLocator): boolean {
  return mcpLocatorKey(left) === mcpLocatorKey(right);
}

function toMcpLocator(entry: McpRegistryEntry): McpServerLocator {
  if (entry.source === 'global') return { source: 'global', name: entry.name };
  if (entry.plugin === undefined) {
    throw new Error2(
      ErrorCodes.REQUEST_INVALID,
      `MCP plugin source "${entry.name}" has no stable plugin locator`,
    );
  }
  return {
    source: 'plugin',
    pluginId: entry.plugin.id,
    serverName: entry.plugin.name,
  };
}

function sameRegistryEntry(
  left: McpRegistryEntry | undefined,
  right: McpRegistryEntry | undefined,
): boolean {
  return left !== undefined && right !== undefined && sameMcpLocator(toMcpLocator(left), toMcpLocator(right));
}

function effectiveEntries(
  catalog: readonly McpRegistryEntry[],
): ReadonlyMap<string, McpRegistryEntry> {
  const effective = new Map<string, McpRegistryEntry>();
  for (const entry of catalog) {
    const current = effective.get(entry.name);
    if (entry.source === 'global') {
      effective.set(entry.name, entry);
      continue;
    }
    if (entry.config.enabled === false || current !== undefined) continue;
    effective.set(entry.name, entry);
  }
  return effective;
}

function toSessionConnection(
  entry: McpRegistryEntry,
  status: McpServerEntry['status'] | undefined,
  available: boolean,
  override: McpSessionOverrideValue,
  effective: McpRegistryEntry | undefined,
): McpSessionCapability['connection'] {
  if (override === 'off' || (override !== 'on' && entry.config.enabled === false)) return 'disabled';
  if (!sameRegistryEntry(entry, effective) || !available) return 'unavailable';
  if (status === 'pending') return 'connecting';
  if (status === 'connected') return 'connected';
  if (status === 'failed' || status === 'needs-auth') return 'failed';
  if (status === 'disabled') return 'disabled';
  return 'unavailable';
}

function toSessionCapabilityError(
  entry: McpRegistryEntry,
  effective: McpRegistryEntry | undefined,
  managerEntry: McpServerEntry | undefined,
  override: McpSessionOverrideValue,
): string | undefined {
  if (override === 'off') return undefined;
  if (override !== 'on' && entry.config.enabled === false) return 'MCP server is disabled by its source configuration';
  if (effective === undefined) return 'MCP server source is no longer available';
  if (!sameRegistryEntry(entry, effective)) {
    return `MCP runtime name "${entry.name}" is owned by another source; selected locator is unavailable`;
  }
  if (managerEntry === undefined) return `MCP server "${entry.name}" has no admitted connection in this session`;
  if (managerEntry.status === 'failed' || managerEntry.status === 'needs-auth') {
    return `MCP server "${entry.name}" finished with status ${managerEntry.status}`;
  }
  if (managerEntry.status === 'removed') return `MCP server "${entry.name}" is no longer available`;
  return undefined;
}

function toSessionAuthStatus(
  config: McpRegistryEntry['config'],
  status: McpServerEntry['status'] | undefined,
): McpServerAuthState {
  if (config.transport === 'stdio') return 'not-applicable';
  if (config.bearerTokenEnvVar !== undefined) return 'bearer-token';
  if (config.auth !== 'oauth') return 'not-applicable';
  if (status === 'needs-auth') return 'oauth-required';
  if (status === 'connected') return 'oauth-authorized';
  return 'unavailable';
}

function describeMcpLocator(locator: McpServerLocator): string {
  return locator.source === 'global'
    ? `global:${locator.name}`
    : `plugin:${locator.pluginId}:${locator.serverName}`;
}

function readSessionOverrides(value: unknown): Record<string, StoredSessionOverride> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  const result: Record<string, StoredSessionOverride> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry === 'on' || entry === 'off') result[key] = entry;
  }
  return result;
}

registerScopedService(
  LifecycleScope.Agent,
  IAgentMcpService,
  AgentMcpService,
  ScopeActivation.OnScopeCreated,
  'mcp',
);
