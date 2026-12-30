import { ErrorCodes, Error2 } from '#/errors';
import type { McpRemoteServerConfig, McpServerConfig } from './config-schema';
import type { ILogger as Logger } from '#/_base/log/log';
import type { Tool } from '#/kosong/contract/tool';
import { HostProcessError, HostProcessErrorCode } from '#/os/interface/hostProcess';
import { McpError } from '@modelcontextprotocol/sdk/types.js';

import { abortable } from '#/_base/utils/abort';
import { HttpMcpClient } from './client-http';
import { isRemoteMcpConfig } from './client-remote';
import { SseMcpClient } from './client-sse';
import type { UnexpectedCloseReason } from './client-shared';
import { computerSpawnHeld, StdioMcpClient } from './client-stdio';
import {
  COMPUTER_ADMISSION_HELD,
  computerExecutorKind,
  onComputerAdmissionChange,
  type IComputerAdmissionService,
} from './computer';
import type { McpOAuthService } from '#/mcpCore/oauth/service';
import {
  extractOpenAiFileParamNames,
  rewriteToolSchemaForOpenAiFileParams,
} from './openai-file-params';
import { assertMcpInputSchema, type MCPClient, type MCPToolDefinition } from './types';

export type McpServerStatus = 'pending' | 'connected' | 'failed' | 'disabled' | 'needs-auth' | 'removed';

export interface McpServerEntry {
  readonly name: string;
  readonly transport: McpServerConfig['transport'];
  readonly status: McpServerStatus;
  readonly toolCount: number;
  readonly error?: string;
}

interface InternalEntry {
  readonly name: string;
  readonly config: McpServerConfig;
  attemptId: number;
  accepting: boolean;
  readonly calls: Set<Promise<void>>;
  status: McpServerStatus;
  tools?: readonly Tool[];
  rawTools?: readonly MCPToolDefinition[];
  enabledNames?: ReadonlySet<string>;
  error?: string;
  client?: RuntimeMcpClient;
  connectedAt?: number;
  toolRefresh?: { queued: boolean; work?: Promise<void> };
}

export type McpStatusListener = (entry: McpServerEntry) => void;

/**
 * The consumer surface of a connection manager. `McpConnectionManager`
 * implements it directly; the session domain's `MergedMcpConnectionView`
 * implements it over a workspace manager plus a session overlay, so session
 * and agent consumers never care which manager owns a server.
 */
export interface McpConnectionView {
  readonly oauthService: McpOAuthService | undefined;
  list(): readonly McpServerEntry[];
  get(name: string): McpServerEntry | undefined;
  configOf(name: string): McpServerConfig | undefined;
  resolved(
    name: string,
  ):
    | {
        client: MCPClient;
        tools: readonly Tool[];
        rawTools: readonly MCPToolDefinition[];
        enabledNames: ReadonlySet<string>;
        admitCall?: () => Promise<{ release(): void } | undefined>;
      }
    | undefined;
  getRemoteServerUrl(name: string): string | undefined;
  markNeedsAuth(name: string, error: unknown, client?: MCPClient): Promise<boolean>;
  reconnect(name: string): Promise<void>;
  readonly connect?: (name: string, config: McpServerConfig) => Promise<void>;
  reconnectAndJoin(name: string): Promise<void>;
  readonly refreshToolList?: (name: string) => Promise<void>;
  waitForInitialLoad(signal?: AbortSignal): Promise<void>;
  initialLoadDurationMs(): number;
  onStatusChange(listener: McpStatusListener): () => void;
}

const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;

type RuntimeMcpClient = StdioMcpClient | HttpMcpClient | SseMcpClient;
const defaultLog: Logger = {
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
  child: () => defaultLog,
};

export interface McpDefaultTimeouts {
  readonly startupTimeoutMs?: number;
  readonly toolTimeoutMs?: number;
}

export interface McpConnectionManagerOptions {
  readonly envLookup?: (name: string) => string | undefined;
  readonly stdioCwd?: string;
  readonly childDefaults?: Readonly<Record<string, string>>;
  readonly runtimeResolver?: import('#/workspace/workspaceInstance/workspaceInstanceManager').IRuntimeResolver;
  readonly workspaceId?: string;
  readonly runtimeId?: string;
  readonly requireStdioRuntimeId?: boolean;
  readonly oauthService?: McpOAuthService;
  readonly log?: Logger;
  readonly resolveDefaultTimeouts?: () => McpDefaultTimeouts;
  readonly resolveClientName?: () => string | undefined;
  readonly allowsCall?: (name: string) => Promise<boolean>;
  readonly computerAdmission?: IComputerAdmissionService;
}

export class McpConnectionManager implements McpConnectionView {
  private readonly entries = new Map<string, InternalEntry>();
  private readonly listeners = new Set<McpStatusListener>();
  private readonly inFlightReconnects = new Map<string, Promise<void>>();
  private readonly closingClients = new WeakMap<RuntimeMcpClient, Promise<void>>();
  private readonly connecting = new Set<Promise<void>>();
  private stopping = false;
  private shutdownWork: Promise<void> | undefined;
  private initialLoad: Promise<void> = Promise.resolve();
  private initialLoadAttemptId = 0;
  private initialLoadStartedAt: number | undefined;
  private initialLoadFinishedAt: number | undefined;
  private reconcileQueue: Promise<void> = Promise.resolve();
  private admissionWatch: (() => void) | undefined;

  readonly oauthService: McpOAuthService | undefined;
  private readonly log: Logger;

  constructor(private readonly options: McpConnectionManagerOptions = {}) {
    this.oauthService = options.oauthService;
    this.log = options.log ?? defaultLog;
    this.admissionWatch = onComputerAdmissionChange(() => {
      if (this.stopping) return;
      return this.reconcileComputerAdmission();
    }, options.computerAdmission);
  }

  getRemoteServerUrl(name: string): string | undefined {
    const entry = this.entries.get(name);
    if (entry === undefined) return undefined;
    if (!isRemoteMcpConfig(entry.config)) return undefined;
    return entry.config.url;
  }

  getHttpServerUrl(name: string): string | undefined {
    return this.getRemoteServerUrl(name);
  }

  onStatusChange(listener: McpStatusListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  list(): readonly McpServerEntry[] {
    return Array.from(this.entries.values(), toPublicEntry);
  }

  get(name: string): McpServerEntry | undefined {
    const entry = this.entries.get(name);
    return entry !== undefined ? toPublicEntry(entry) : undefined;
  }

  configOf(name: string): McpServerConfig | undefined {
    return this.entries.get(name)?.config;
  }

  resolved(
    name: string,
  ):
    | {
        client: MCPClient;
        tools: readonly Tool[];
        rawTools: readonly MCPToolDefinition[];
        enabledNames: ReadonlySet<string>;
        admitCall?: () => Promise<{ release(): void } | undefined>;
      }
    | undefined {
    const entry = this.entries.get(name);
    if (
      entry?.status !== 'connected' ||
      entry.tools === undefined ||
      entry.rawTools === undefined ||
      entry.client === undefined
    ) {
      return undefined;
    }
    return {
      client: entry.client,
      tools: entry.tools,
      rawTools: entry.rawTools,
      enabledNames: entry.enabledNames ?? new Set(entry.tools.map((t) => t.name)),
      admitCall: async () => {
        if (this.options.allowsCall !== undefined && !await this.options.allowsCall(name)) return undefined;
        if (this.entries.get(name) !== entry || !entry.accepting || entry.status !== 'connected') return undefined;
        if (this.options.computerAdmission?.selection() === 'plugin:kiki-dive' && computerExecutorKind(entry.config)) return undefined;
        let release!: () => void;
        const finished = new Promise<void>((resolve) => { release = resolve; });
        entry.calls.add(finished);
        return { release: () => { entry.calls.delete(finished); release(); } };
      },
    };
  }

  connectAll(configs: Record<string, McpServerConfig>): Promise<void> {
    const attemptId = ++this.initialLoadAttemptId;
    this.initialLoadStartedAt = Date.now();
    this.initialLoadFinishedAt = undefined;
    const initialLoad = this.connectAllNow(configs).finally(() => {
      if (this.initialLoadAttemptId === attemptId) {
        this.initialLoadFinishedAt = Date.now();
      }
    });
    this.initialLoad = initialLoad;
    return initialLoad;
  }

  async connect(name: string, config: McpServerConfig): Promise<void> {
    if (this.stopping) throw new Error2(ErrorCodes.MCP_SERVER_DISABLED, 'MCP connection manager is shutting down');
    const previous = this.entries.get(name);
    if (previous !== undefined) {
      if (
        (previous.status === 'pending' || previous.status === 'connected') &&
        mcpServerConfigsEqual(previous.config, config)
      ) {
        return;
      }
      await this.retire(previous);
    }
    const disabled = config.enabled === false;
    const entry: InternalEntry = {
      name,
      config,
      attemptId: 0,
      accepting: !disabled,
      calls: new Set(),
      status: disabled ? 'disabled' : 'pending',
    };
    this.entries.set(name, entry);
    this.emit(entry);
    if (!disabled) {
      await this.connectOne(entry, this.beginConnectAttempt(entry));
    }
  }

  private async retire(entry: InternalEntry): Promise<void> {
    entry.accepting = false;
    entry.attemptId++;
    entry.status = 'removed';
    entry.tools = undefined;
    entry.enabledNames = undefined;
    entry.rawTools = undefined;
    entry.error = undefined;
    this.emit(entry);
    await Promise.all(entry.calls);
    await this.closeClient(entry);
  }

  async remove(name: string): Promise<boolean> {
    const entry = this.entries.get(name);
    if (entry === undefined) return false;
    await this.retire(entry);
    if (this.entries.get(name) === entry) this.entries.delete(name);
    return true;
  }

  async markRemoved(name: string): Promise<boolean> {
    const entry = this.entries.get(name);
    if (entry === undefined) return false;
    await this.retire(entry);
    return true;
  }

  waitForInitialLoad(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (signal === undefined) return this.initialLoad;
    return abortable(this.initialLoad, signal);
  }

  initialLoadDurationMs(): number {
    if (this.initialLoadStartedAt === undefined) return 0;
    const endedAt = this.initialLoadFinishedAt ?? Date.now();
    return Math.max(0, endedAt - this.initialLoadStartedAt);
  }

  private async connectAllNow(configs: Record<string, McpServerConfig>): Promise<void> {
    if (this.stopping) throw new Error2(ErrorCodes.MCP_SERVER_DISABLED, 'MCP connection manager is shutting down');
    const tasks: Promise<unknown>[] = [];
    for (const [name, config] of Object.entries(configs)) {
      const disabled = config.enabled === false;
      const entry: InternalEntry = {
        name,
        config,
        attemptId: 0,
        accepting: !disabled,
        calls: new Set(),
        status: disabled ? 'disabled' : 'pending',
      };
      this.entries.set(name, entry);
      this.emit(entry);
      if (!disabled) {
        tasks.push(this.connectOne(entry, this.beginConnectAttempt(entry)));
      }
    }
    await Promise.allSettled(tasks);
  }

  async reconnect(name: string): Promise<void> {
    const entry = this.entries.get(name);
    if (entry === undefined || entry.status === 'removed') {
      throw new Error2(ErrorCodes.MCP_SERVER_NOT_FOUND, `Unknown MCP server: ${name}`);
    }
    if (entry.config.enabled === false) {
      throw new Error2(ErrorCodes.MCP_SERVER_DISABLED, `MCP server is disabled: ${name}`);
    }
    const attemptId = this.beginConnectAttempt(entry);
    await this.closeClient(entry);
    if (!this.isCurrent(entry, attemptId)) return;
    entry.status = 'pending';
    entry.tools = undefined;
    entry.enabledNames = undefined;
    entry.rawTools = undefined;
    entry.toolRefresh = undefined;
    entry.error = undefined;
    this.emit(entry);
    await this.connectOne(entry, attemptId);
  }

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

  /**
   * {@link reconnectAndJoin} queued behind any in-flight reconnect: a
   * credential that lands while a reconnect is already running triggers one
   * more pass instead of being absorbed by the stale run.
   */
  async reconnectAfterCurrent(name: string): Promise<void> {
    const existing = this.inFlightReconnects.get(name);
    if (existing !== undefined) await existing.catch(() => undefined);
    await this.reconnectAndJoin(name);
  }

  async markNeedsAuth(name: string, error: unknown, client?: MCPClient): Promise<boolean> {
    const entry = this.entries.get(name);
    if (entry === undefined) return false;
    if (entry.status !== 'connected' && entry.status !== 'needs-auth') return false;
    if (!this.shouldMarkNeedsAuth(entry, error)) return false;
    if (entry.status === 'needs-auth') return true;
    if (client !== undefined && entry.client !== client) return false;
    const attemptId = entry.attemptId;
    const oauthService = this.oauthService;
    const rejectedGrant =
      oauthService !== undefined && isRemoteMcpConfig(entry.config)
        ? await oauthService.peekRejectedGrant(name, entry.config.url, entry.connectedAt)
        : undefined;
    if (!this.isCurrent(entry, attemptId)) return false;
    if (rejectedGrant?.concurrent === true) return false;
    await this.closeClient(entry);
    if (!this.isCurrent(entry, attemptId)) return false;
    this.flipToNeedsAuth(entry);
    if (rejectedGrant !== undefined && oauthService !== undefined && isRemoteMcpConfig(entry.config)) {
      try {
        await oauthService.invalidateTokensIfCurrent(name, entry.config.url, rejectedGrant.tokens);
      } catch (invalidateError) {
        this.log.warn('mcp oauth token invalidation failed', {
          server: name,
          reason: invalidateError instanceof Error ? invalidateError.message : String(invalidateError),
        });
      }
    }
    if (!this.isCurrent(entry, attemptId)) return false;
    this.emit(entry);
    return true;
  }

  private flipToNeedsAuth(entry: InternalEntry): void {
    entry.status = 'needs-auth';
    entry.error = `${entry.name} requires OAuth — run /kiki-ops help me log in to MCP ${entry.name}`;
    entry.tools = undefined;
    entry.enabledNames = undefined;
    entry.rawTools = undefined;
  }

  shutdown(): Promise<void> {
    if (this.shutdownWork !== undefined) return this.shutdownWork;
    this.stopping = true;
    this.admissionWatch?.();
    this.admissionWatch = undefined;
    for (const entry of this.entries.values()) entry.accepting = false;
    this.shutdownWork = this.closeAll();
    void this.shutdownWork.then(() => {
      this.shutdownWork = undefined;
      this.stopping = false;
    }, () => { this.shutdownWork = undefined; });
    return this.shutdownWork;
  }

  private async closeAll(): Promise<void> {
    const results = await Promise.allSettled([
      ...Array.from(this.entries.values(), (entry) => this.closeClient(entry)),
      ...this.connecting,
    ]);
    const failures = results.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
    if (failures.length > 0) throw new AggregateError(failures, 'MCP process cleanup failed');
    this.entries.clear();
  }

  private connectOne(entry: InternalEntry, attemptId: number): Promise<void> {
    const work = this.connectOneNow(entry, attemptId).finally(() => { this.connecting.delete(work); });
    this.connecting.add(work);
    return work;
  }

  private reconcileComputerAdmission(): Promise<void> {
    const run = this.reconcileQueue.catch(() => undefined).then(() => this.reconcileComputerAdmissionNow());
    this.reconcileQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async reconcileComputerAdmissionNow(): Promise<void> {
    if (this.stopping) return;
    const computerEntries = [...this.entries.values()].filter((entry) => computerExecutorKind(entry.config) !== undefined);
    for (const entry of computerEntries) {
      if (this.stopping || !computerSpawnHeld(entry.name, entry.config, undefined, this.options.computerAdmission)) continue;
      entry.accepting = false;
      if (entry.calls.size > 0) await Promise.all(entry.calls);
      if (this.stopping || this.entries.get(entry.name) !== entry) continue;
      if (entry.client !== undefined) {
        try {
          await this.closeClient(entry);
        } catch (error) {
          if (this.options.computerAdmission?.selection() === 'plugin:kiki-dive') throw error;
          return;
        }
      }
      if (this.entries.get(entry.name) !== entry || entry.status === 'removed') continue;
      entry.status = 'disabled';
      entry.error = 'computer-admission-held';
      entry.tools = undefined;
      entry.enabledNames = undefined;
      entry.rawTools = undefined;
      this.emit(entry);
    }
    for (const entry of computerEntries) {
      if (this.stopping || entry.config.enabled === false) continue;
      if (computerSpawnHeld(entry.name, entry.config, undefined, this.options.computerAdmission)) continue;
      if (entry.status !== 'disabled' || entry.error !== 'computer-admission-held') continue;
      entry.accepting = true;
      entry.error = undefined;
      entry.status = 'pending';
      this.emit(entry);
      await this.connectOne(entry, this.beginConnectAttempt(entry));
    }
  }

  private async connectOneNow(entry: InternalEntry, attemptId: number): Promise<void> {
    if (computerSpawnHeld(entry.name, entry.config, undefined, this.options.computerAdmission)) {
      entry.accepting = false;
      entry.status = 'disabled';
      entry.error = 'computer-admission-held';
      if (this.isCurrent(entry, attemptId)) this.emit(entry);
      return;
    }
    const timeoutMs =
      entry.config.startupTimeoutMs ??
      this.options.resolveDefaultTimeouts?.().startupTimeoutMs ??
      DEFAULT_STARTUP_TIMEOUT_MS;

    let client: RuntimeMcpClient | undefined;
    let startupTimedOut = false;
    try {
      const startupClient = await this.createClient(entry.config, entry.name, timeoutMs);
      client = startupClient;
      entry.client = startupClient;
      if (!this.isCurrent(entry, attemptId)) {
        await this.closeClient(entry);
        return;
      }
      const discovered = await withTimeout(
        this.connectAndDiscoverTools(startupClient, entry.name),
        timeoutMs,
        () => {
          startupTimedOut = true;
          void this.closeRuntimeClient(startupClient).catch(() => undefined);
        },
      );
      if (!this.isCurrent(entry, attemptId)) {
        await this.closeRuntimeClient(startupClient);
        return;
      }
      entry.tools = discovered.tools;
      entry.rawTools = discovered.rawTools;
      entry.enabledNames = computeEnabledNames(entry.config, discovered.tools);
      entry.status = 'connected';
      entry.connectedAt = this.oauthService?.now() ?? Date.now();
      this.watchForUnexpectedClose(entry, startupClient, attemptId);
      this.watchForToolsChanged(entry, startupClient, attemptId);
    } catch (error) {
      if (!this.isCurrent(entry, attemptId)) {
        if (client !== undefined) {
          await this.closeRuntimeClient(client);
        }
        return;
      }
      if (error instanceof Error && error.message === COMPUTER_ADMISSION_HELD) {
        entry.accepting = false;
        entry.status = 'disabled';
        entry.error = 'computer-admission-held';
        entry.tools = undefined;
        entry.enabledNames = undefined;
        entry.rawTools = undefined;
        if (client !== undefined) await this.closeClient(entry).catch(() => undefined);
        if (this.isCurrent(entry, attemptId)) this.emit(entry);
        return;
      }
      if (this.shouldMarkNeedsAuth(entry, error)) {
        this.flipToNeedsAuth(entry);
      } else {
        entry.status = 'failed';
        entry.error = formatStartupError(error, client);
        entry.tools = undefined;
        entry.enabledNames = undefined;
        entry.rawTools = undefined;
      }
      const closing = this.closeClient(entry);
      if (startupTimedOut) {
        void closing.catch(() => undefined);
      } else {
        await closing;
      }
    }
    if (!this.isCurrent(entry, attemptId)) return;
    this.emit(entry);
  }

  private watchForUnexpectedClose(
    entry: InternalEntry,
    client: RuntimeMcpClient,
    attemptId: number,
  ): void {
    client.onUnexpectedClose((reason) => {
      if (!this.isCurrent(entry, attemptId)) return;
      if (entry.client !== client) return;
      entry.status = 'failed';
      entry.error = formatUnexpectedCloseError(entry.name, reason);
      entry.tools = undefined;
      entry.enabledNames = undefined;
      entry.rawTools = undefined;
      void this.closeClient(entry).catch(() => undefined);
      this.emit(entry);
    });
  }

  private watchForToolsChanged(
    entry: InternalEntry,
    client: RuntimeMcpClient,
    attemptId: number,
  ): void {
    client.onToolsListChanged?.(() => {
      void this.scheduleToolsRefresh(entry, client, attemptId).catch((error: unknown) => {
        this.log.warn('mcp tool list refresh failed', {
          server: entry.name,
          errorType: error instanceof Error ? error.name : typeof error,
        });
      });
    });
  }

  refreshToolList(name: string): Promise<void> {
    const entry = this.entries.get(name);
    if (entry?.client === undefined || entry.status !== 'connected') return Promise.resolve();
    return this.scheduleToolsRefresh(entry, entry.client, entry.attemptId);
  }

  private scheduleToolsRefresh(
    entry: InternalEntry,
    client: RuntimeMcpClient,
    attemptId: number,
  ): Promise<void> {
    if (!this.isCurrent(entry, attemptId) || entry.client !== client || entry.status !== 'connected') return Promise.resolve();
    const pending = entry.toolRefresh;
    if (pending !== undefined) {
      pending.queued = true;
      return pending.work ?? Promise.resolve();
    }
    const next: NonNullable<InternalEntry['toolRefresh']> = { queued: false };
    entry.toolRefresh = next;
    next.work = (async () => {
      do {
        next.queued = false;
        await this.refreshTools(entry, client, attemptId);
      } while (next.queued && this.isCurrent(entry, attemptId) && entry.client === client && entry.status === 'connected');
    })().finally(() => {
      if (entry.toolRefresh === next) entry.toolRefresh = undefined;
    });
    return next.work;
  }

  private async refreshTools(
    entry: InternalEntry,
    client: RuntimeMcpClient,
    attemptId: number,
  ): Promise<void> {
    const discovered = await this.discoverTools(client);
    if (!this.isCurrent(entry, attemptId) || entry.client !== client || entry.status !== 'connected') return;
    const enabledNames = computeEnabledNames(entry.config, discovered.tools);
    const changed = !sameToolSnapshot(entry.rawTools, discovered.rawTools, entry.enabledNames, enabledNames);
    entry.tools = discovered.tools;
    entry.rawTools = discovered.rawTools;
    entry.enabledNames = enabledNames;
    if (changed) this.emit(entry);
  }

  private beginConnectAttempt(entry: InternalEntry): number {
    entry.attemptId += 1;
    return entry.attemptId;
  }

  private async createClient(
    config: McpServerConfig,
    name: string,
    startupTimeoutMs: number,
  ): Promise<RuntimeMcpClient> {
    const toolCallTimeoutMs =
      config.toolTimeoutMs ?? this.options.resolveDefaultTimeouts?.().toolTimeoutMs;
    const clientName = this.options.resolveClientName?.();
    if (config.transport === 'stdio') {
      const runtimeResolver = this.options.runtimeResolver;
      const workspaceId = this.options.workspaceId;
      const runtimeId = config.runtime_id ?? this.options.runtimeId;
      if (runtimeResolver === undefined || workspaceId === undefined || runtimeId === undefined || (this.options.requireStdioRuntimeId === true && config.runtime_id === undefined)) {
        throw new Error('MCP stdio requires runtime_id and runtime binding');
      }
      return new StdioMcpClient(config, {
        serverName: name,
        startupTimeoutMs,
        toolCallTimeoutMs,
        defaultCwd: this.options.stdioCwd,
        childDefaults: this.options.childDefaults,
        clientName,
        runtimeResolver,
        workspaceId,
        runtimeId,
        computerAdmission: this.options.computerAdmission,
      });
    }
    if (config.transport === 'sse') {
      return new SseMcpClient(config, {
        startupTimeoutMs,
        toolCallTimeoutMs,
        envLookup: this.options.envLookup,
        oauthProvider: await this.resolveOAuthProvider(config, name),
        clientName,
      });
    }
    return new HttpMcpClient(config, {
      startupTimeoutMs,
      toolCallTimeoutMs,
      envLookup: this.options.envLookup,
      oauthProvider: await this.resolveOAuthProvider(config, name),
      clientName,
    });
  }

  private async resolveOAuthProvider(
    config: McpServerConfig,
    name: string,
  ): Promise<ReturnType<McpOAuthService['getProvider']> | undefined> {
    const oauthService = this.oauthService;
    if (oauthService === undefined) return undefined;
    if (!isRemoteMcpConfig(config)) return undefined;
    if (config.bearerTokenEnvVar !== undefined || hasExplicitAuthorizationHeader(config)) return undefined;
    if (!(await oauthService.hasTokens(name, config.url))) return undefined;
    return oauthService.getProvider(name, config.url);
  }

  private shouldMarkNeedsAuth(entry: InternalEntry, error: unknown): boolean {
    if (this.oauthService === undefined) return false;
    if (!isRemoteMcpConfig(entry.config)) return false;
    if (entry.config.bearerTokenEnvVar !== undefined || hasExplicitAuthorizationHeader(entry.config)) return false;
    if (entry.config.headers !== undefined && entry.config.auth !== 'oauth') return false;
    return isUnauthorizedLikeError(error);
  }

  private async connectAndDiscoverTools(
    client: RuntimeMcpClient,
    name: string,
  ): Promise<{ tools: Tool[]; rawTools: MCPToolDefinition[] }> {
    await client.connect();
    const capabilities = client.getServerCapabilities();
    if (capabilities !== undefined && capabilities.tools === undefined) {
      this.log.debug?.('mcp server connected without a tools capability', {
        server: name,
      });
      return { rawTools: [], tools: [] };
    }
    return this.discoverTools(client);
  }

  private async discoverTools(
    client: RuntimeMcpClient,
  ): Promise<{ tools: Tool[]; rawTools: MCPToolDefinition[] }> {
    const mcpTools = await client.listTools();
    const supportsFileUpload =
      'getFileUploadContext' in client &&
      typeof client.getFileUploadContext === 'function' &&
      mcpTools.some((mcpTool) => extractOpenAiFileParamNames(mcpTool._meta).length > 0) &&
      (await client.getFileUploadContext()) !== undefined;
    return {
      rawTools: mcpTools,
      tools: mcpTools.map((mcpTool) => {
        const inputSchema = assertMcpInputSchema(mcpTool.name, mcpTool.inputSchema);
        const parameters = supportsFileUpload
          ? rewriteToolSchemaForOpenAiFileParams(inputSchema, mcpTool._meta).parameters
          : inputSchema;
        return {
          name: mcpTool.name,
          description: mcpTool.description,
          parameters,
        };
      }),
    };
  }

  private async closeClient(entry: InternalEntry): Promise<void> {
    if (entry.client === undefined) return;
    const client = entry.client;
    try {
      await this.closeRuntimeClient(client);
      if (entry.client === client) entry.client = undefined;
    } catch (error) {
      if (entry.client !== client) throw error;
      entry.status = 'failed';
      entry.error = error instanceof Error ? error.message : String(error);
      this.emit(entry);
      throw error;
    }
  }

  private closeRuntimeClient(client: RuntimeMcpClient): Promise<void> {
    const existing = this.closingClients.get(client);
    if (existing !== undefined) return existing;
    const closing = client.close();
    this.closingClients.set(client, closing);
    void closing.catch(() => { this.closingClients.delete(client); });
    return closing;
  }

  private isCurrent(entry: InternalEntry, attemptId: number): boolean {
    return !this.stopping && this.entries.get(entry.name) === entry && entry.attemptId === attemptId;
  }

  private emit(entry: InternalEntry): void {
    const view = toPublicEntry(entry);
    if (view.status === 'failed' || view.status === 'needs-auth') {
      this.log.error('mcp server unavailable', {
        server: view.name,
        transport: view.transport,
        status: view.status,
        reason: view.error,
      });
    }
    for (const listener of this.listeners) {
      try {
        listener(view);
      } catch {
      }
    }
  }
}

function toPublicEntry(entry: InternalEntry): McpServerEntry {
  return {
    name: entry.name,
    transport: entry.config.transport,
    status: entry.status,
    toolCount:
      entry.status === 'connected' && entry.enabledNames !== undefined
        ? entry.enabledNames.size
        : 0,
    error: entry.error,
  };
}

function sameToolSnapshot(
  previousRawTools: readonly MCPToolDefinition[] | undefined,
  nextRawTools: readonly MCPToolDefinition[],
  previousEnabledNames: ReadonlySet<string> | undefined,
  nextEnabledNames: ReadonlySet<string>,
): boolean {
  if (previousRawTools === undefined || previousEnabledNames === undefined) return false;
  return stableConfigJson(previousRawTools) === stableConfigJson(nextRawTools) &&
    stableConfigJson([...previousEnabledNames].toSorted()) === stableConfigJson([...nextEnabledNames].toSorted());
}

function computeEnabledNames(config: McpServerConfig, tools: readonly Tool[]): Set<string> {
  const all = tools.map((t) => t.name);
  const enabledFilter =
    config.enabledTools !== undefined ? new Set(config.enabledTools) : undefined;
  const disabledFilter =
    config.disabledTools !== undefined ? new Set(config.disabledTools) : undefined;
  const allowed = new Set<string>();
  for (const name of all) {
    if (enabledFilter !== undefined && !enabledFilter.has(name)) continue;
    if (disabledFilter !== undefined && disabledFilter.has(name)) continue;
    allowed.add(name);
  }
  return allowed;
}

function hasExplicitAuthorizationHeader(config: McpRemoteServerConfig): boolean {
  return Object.keys(config.headers ?? {}).some((key) => key.toLowerCase() === 'authorization');
}

function isUnauthorizedLikeError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error instanceof McpError) return false;
  if (error.name === 'UnauthorizedError') return true;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'number' && code === 401) return true;
  if (typeof code === 'string' && code === '401') return true;
  return /\b401\b/.test(error.message) || /unauthorized/i.test(error.message);
}

function formatStartupError(error: unknown, client: RuntimeMcpClient | undefined): string {
  const source = error instanceof HostProcessError &&
    error.code === HostProcessErrorCode.SpawnFailed &&
    error.cause instanceof Error
    ? error.cause
    : error;
  const base = source instanceof Error ? source.message : String(source);
  const tail = stderrTail(client);
  if (tail === undefined) return base;
  return `${base}\nstderr: ${tail}`;
}

function formatUnexpectedCloseError(name: string, reason: UnexpectedCloseReason): string {
  const parts = [`MCP server "${name}" closed unexpectedly`];
  if (reason.error !== undefined) {
    parts.push(reason.error.message);
  }
  if (reason.stderr !== undefined && reason.stderr.length > 0) {
    parts.push(`stderr: ${reason.stderr.trimEnd()}`);
  }
  return parts.join('\n');
}

function stderrTail(client: RuntimeMcpClient | undefined): string | undefined {
  if (client === undefined) return undefined;
  if (!(client instanceof StdioMcpClient)) return undefined;
  const snapshot = client.stderrSnapshot();
  if (snapshot.length === 0) return undefined;
  return snapshot.trimEnd();
}

/**
 * Structural equality for effective configs, backing the idempotent-connect
 * guard (config reconcilers and explicit callers may issue the same upsert)
 * and the management plane's change detection.
 */
export function mcpServerConfigsEqual(a: McpServerConfig, b: McpServerConfig): boolean {
  return stableConfigJson(a) === stableConfigJson(b);
}

function stableConfigJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableConfigJson).join(',')}]`;
  }
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value)
      .filter(([, entryValue]) => entryValue !== undefined)
      .map(([key, entryValue]) => `${JSON.stringify(key)}:${stableConfigJson(entryValue)}`)
      .toSorted();
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout?: () => void,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      timer = setTimeout(() => {
        onTimeout?.();
        reject(new Error2(ErrorCodes.MCP_STARTUP_FAILED, `Timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      promise.then(resolve, reject);
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
