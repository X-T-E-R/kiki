import { randomUUID } from 'node:crypto';
import {
  IAgentIdentity,
  IBootstrapService,
  IConfigService,
  IHostEnvironment,
  IHostProcessService,
  IInstantiationService,
  ILogService,
  IMcpConfigStore,
  IMcpOAuthService,
  IMcpRegistryService,
  IPluginHostService,
  IPluginUsageService,
  IWorkspaceInstanceManager,
  IWorkspaceService,
  type Scope,
} from '@kiki/agent-core-v2';
import type { ServiceIdentifier } from '@kiki/agent-core-v2/_base/di/instantiation';
import { parseImageDataUrl } from '@kiki/agent-core-v2/agent/media/image-format-policy';
import type { ISessionMediaStore, SessionMediaMaterializeInput } from '@kiki/agent-core-v2/agent/media/sessionMediaStore';
import { mcpResultToExecutableOutput } from '@kiki/agent-core-v2/agent/mcp/output';
import { kikiChildDefaults } from '@kiki/agent-core-v2/app/bootstrap/childEnvironment';
import { MCP_SECTION, type McpSection } from '@kiki/agent-core-v2/app/mcpConfig/configSection';
import type { ContentPart } from '@kiki/agent-core-v2/kosong/contract/message';
import { IComputerAdmissionService } from '@kiki/agent-core-v2/mcpCore/computer';
import {
  formatMcpHttpResponseErrorMessage,
  isMcpHttpResponseError,
} from '@kiki/agent-core-v2/mcpCore/client-shared';
import type { McpServerConfig } from '@kiki/agent-core-v2/mcpCore/config-schema';
import { McpConnectionManager } from '@kiki/agent-core-v2/mcpCore/connection-manager';
import { qualifyMcpToolName } from '@kiki/agent-core-v2/mcpCore/tool-naming';
import { LocalRuntime } from '@kiki/agent-core-v2/runtime/localRuntime';
import { RuntimeRegistry } from '@kiki/agent-core-v2/runtime/runtimeRegistry';
import type { ExecutableToolOutput } from '@kiki/agent-core-v2/tool/toolContract';
import type { IRuntimeResolver } from '@kiki/agent-core-v2/workspace/workspaceInstance/workspaceInstanceManager';
import type {
  BridgeToolsCall,
  BridgeToolsCallResult,
  BridgeToolsListResult,
  RemoteExportedTool,
  RemoteToolMediaAttachment,
} from '@kiki/protocol';
import { AdmissionError } from '../connections/admission';
import { currentSpacePlatform, machineLabel } from '../connections/pairing';
import { callRemoteBrowserTool, listRemoteBrowserTools } from './remoteBrowserTools';

const MAX_EXPORTED_TOOLS = 512;
const MAX_REMOTE_MEDIA_BYTES = 11 * 1024 * 1024;
const MAX_REMOTE_MEDIA_ATTACHMENTS = 32;
const GLOBAL_MCP_LIST_WAIT_MS = 900;

function optionalService<T>(core: Scope, id: ServiceIdentifier<T>): T | undefined {
  try {
    return core.accessor.get(id);
  } catch {
    return undefined;
  }
}

function pluginToolName(pluginId: string, toolName: string): string {
  return `plugin__${pluginId.replaceAll('-', '_')}__${toolName}`;
}

interface CollectedMediaEntry {
  readonly data: Uint8Array;
  readonly name: string;
  readonly mimeType: string;
}

export class RemoteAttachmentCollector {
  private totalBytes = 0;
  readonly attachments: RemoteToolMediaAttachment[] = [];
  private readonly byId = new Map<string, CollectedMediaEntry>();

  readonly store: ISessionMediaStore = {
    _serviceBrand: undefined,
    pathFor: () => undefined,
    resolveDisplayPath: async () => undefined,
    read: async (fileId) => {
      const entry = this.byId.get(fileId);
      return entry === undefined ? undefined : { data: entry.data, name: entry.name };
    },
    open: async () => undefined,
    materialize: async (input: SessionMediaMaterializeInput) => {
      input.signal?.throwIfAborted();
      if (input.size > MAX_REMOTE_MEDIA_BYTES || this.totalBytes + input.size > MAX_REMOTE_MEDIA_BYTES) {
        throw new Error('Remote tool media attachment exceeds the size budget');
      }
      const chunks: Buffer[] = [];
      let received = 0;
      const stream = input.stream();
      for await (const chunk of stream) {
        input.signal?.throwIfAborted();
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        received += buf.byteLength;
        if (received > input.size || this.totalBytes + received > MAX_REMOTE_MEDIA_BYTES) {
          throw new Error('Remote tool media attachment exceeds the size budget');
        }
        chunks.push(buf);
      }
      const combined = Buffer.concat(chunks);
      this.add(input.fileId, input.mimeType, combined, input.name);
      return input.name;
    },
  };

  add(id: string, mimeType: string, data: Uint8Array, filename?: string): void {
    if (this.attachments.length >= MAX_REMOTE_MEDIA_ATTACHMENTS) {
      throw new AdmissionError(413, 'remote_tool_media_budget_exceeded');
    }
    if (this.totalBytes + data.byteLength > MAX_REMOTE_MEDIA_BYTES) {
      throw new AdmissionError(413, 'remote_tool_media_budget_exceeded');
    }
    this.totalBytes += data.byteLength;
    this.byId.set(id, { data, name: filename ?? id, mimeType });
    this.attachments.push({
      id,
      mimeType,
      filename,
      dataBase64: Buffer.from(data).toString('base64'),
    });
  }
}

function shapeOutputWithMedia(output: ExecutableToolOutput, collector: RemoteAttachmentCollector): BridgeToolsCallResult {
  if (typeof output === 'string') {
    return {
      output,
      media: collector.attachments.length > 0 ? collector.attachments : undefined,
    };
  }
  const shaped: ContentPart[] = output.map((part) => {
    if (part.type === 'image_url' && part.imageUrl.url.startsWith('data:')) {
      const parsed = parseImageDataUrl(part.imageUrl.url);
      if (parsed !== null) {
        const bytes = Buffer.from(parsed.base64, 'base64');
        const id = randomUUID();
        collector.add(id, parsed.mimeType, bytes, part.imageUrl.name);
        return { ...part, imageUrl: { ...part.imageUrl, url: `kimi-file://${id}` } };
      }
    }
    if (part.type === 'audio_url' && part.audioUrl.url.startsWith('data:')) {
      const parsed = parseImageDataUrl(part.audioUrl.url);
      if (parsed !== null) {
        const bytes = Buffer.from(parsed.base64, 'base64');
        const id = randomUUID();
        collector.add(id, parsed.mimeType, bytes, part.audioUrl.name);
        return { ...part, audioUrl: { ...part.audioUrl, url: `kimi-file://${id}` } };
      }
    }
    if (part.type === 'video_url' && part.videoUrl.url.startsWith('data:')) {
      const parsed = parseImageDataUrl(part.videoUrl.url);
      if (parsed !== null) {
        const bytes = Buffer.from(parsed.base64, 'base64');
        const id = randomUUID();
        collector.add(id, parsed.mimeType, bytes, part.videoUrl.name);
        return { ...part, videoUrl: { ...part.videoUrl, url: `kimi-file://${id}` } };
      }
    }
    return part;
  });
  return {
    output: shaped,
    media: collector.attachments.length > 0 ? collector.attachments : undefined,
  };
}

async function resolveRemoteWorkspace(
  core: Scope,
  requestedWorkspaceId: string | undefined,
  requireExplicit: boolean,
): Promise<{ id: string; root: string } | undefined> {
  const workspaces = optionalService(core, IWorkspaceService);
  if (workspaces === undefined) return undefined;
  if (requestedWorkspaceId !== undefined) {
    const found = await workspaces.get(requestedWorkspaceId);
    if (found === undefined && requireExplicit) {
      throw new AdmissionError(404, 'workspace_not_found');
    }
    return found === undefined ? undefined : { id: found.id, root: found.root };
  }
  const list = await workspaces.list();
  if (list.length === 0) return undefined;
  const sorted = [...list].toSorted(
    (a, b) => (Number(b.pinned) - Number(a.pinned)) || (b.lastOpenedAt - a.lastOpenedAt) || a.id.localeCompare(b.id),
  );
  return { id: sorted[0]!.id, root: sorted[0]!.root };
}

interface InFlightExportedTools {
  readonly controller: AbortController;
  readonly promise: Promise<BridgeToolsListResult>;
  readonly state: {
    waiters: number;
    settled: boolean;
  };
}

const exportedToolsInFlight = new WeakMap<Scope, Map<string, InFlightExportedTools>>();

function attachExportedToolsWaiter(
  flights: Map<string, InFlightExportedTools>,
  key: string,
  entry: InFlightExportedTools,
  signal?: AbortSignal,
): Promise<BridgeToolsListResult> {
  entry.state.waiters += 1;
  if (signal === undefined) {
    return entry.promise.finally(() => {
      entry.state.waiters = Math.max(0, entry.state.waiters - 1);
    });
  }
  if (signal.aborted) {
    entry.state.waiters = Math.max(0, entry.state.waiters - 1);
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<BridgeToolsListResult>((resolve, reject) => {
    let released = false;
    const release = (): number => {
      if (!released) {
        released = true;
        entry.state.waiters = Math.max(0, entry.state.waiters - 1);
      }
      return entry.state.waiters;
    };
    const onAbort = (): void => {
      const remaining = release();
      if (remaining === 0 && !entry.state.settled) {
        if (flights.get(key) === entry) flights.delete(key);
        entry.controller.abort(signal.reason);
      }
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    void entry.promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        release();
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        release();
        reject(error);
      },
    );
  });
}

export async function listExportedTools(
  core: Scope,
  workspaceId?: string,
  options?: { signal?: AbortSignal; materializeCold?: boolean; includeBrowserTools?: boolean },
): Promise<BridgeToolsListResult> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  const materializeCold = options?.materializeCold !== false;
  const includeBrowserTools = options?.includeBrowserTools !== false;
  let flights = exportedToolsInFlight.get(core);
  if (flights === undefined) {
    flights = new Map();
    exportedToolsInFlight.set(core, flights);
  }
  const key = `${workspaceId ?? ''}\0${materializeCold ? '1' : '0'}\0${includeBrowserTools ? '1' : '0'}`;
  const existing = flights.get(key);
  if (existing !== undefined && !existing.state.settled && !existing.controller.signal.aborted) {
    return attachExportedToolsWaiter(flights, key, existing, signal);
  }
  const controller = new AbortController();
  const state = { waiters: 0, settled: false };
  const promise = listExportedToolsUncached(core, workspaceId, materializeCold, includeBrowserTools, controller.signal).finally(() => {
    state.settled = true;
    const current = flights.get(key);
    if (current?.controller === controller) flights.delete(key);
  });
  void promise.catch(() => {});
  const entry: InFlightExportedTools = { controller, promise, state };
  flights.set(key, entry);
  return attachExportedToolsWaiter(flights, key, entry, signal);
}

interface GlobalMcpHost {
  readonly manager: McpConnectionManager;
  readonly runtimeRegistry?: RuntimeRegistry;
  syncFlight?: Promise<void>;
  fingerprint?: string;
}

interface GlobalMcpSlot {
  host?: GlobalMcpHost;
  initPromise?: Promise<GlobalMcpHost | undefined>;
  syncDirty: boolean;
  disposed: boolean;
}

const globalMcpSlots = new WeakMap<Scope, GlobalMcpSlot>();

function waitBounded(promise: Promise<void>, budgetMs: number | undefined, signal: AbortSignal): Promise<void> {
  if (budgetMs === undefined) {
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
        return;
      }
      const onAbort = (): void => { reject(signal.reason ?? new DOMException('Aborted', 'AbortError')); };
      signal.addEventListener('abort', onAbort, { once: true });
      void promise.then(
        () => { signal.removeEventListener('abort', onAbort); resolve(); },
        (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
      );
    });
  }
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(done, budgetMs);
    timer.unref();
    signal.addEventListener('abort', onAbort, { once: true });
    void promise.then(done, done);
  });
}

function collectEnabledGlobalMcpConfigs(
  entries: readonly { readonly name: string; readonly config: McpServerConfig }[],
): Record<string, McpServerConfig> {
  const configs: Record<string, McpServerConfig> = {};
  const claimed = new Set<string>();
  for (const entry of entries) {
    if (claimed.has(entry.name)) continue;
    claimed.add(entry.name);
    if (entry.config.enabled === false) continue;
    configs[entry.name] = entry.config;
  }
  return configs;
}

function getOrCreateGlobalMcpSlot(core: Scope): GlobalMcpSlot {
  let slot = globalMcpSlots.get(core);
  if (slot !== undefined) return slot;
  slot = { syncDirty: false, disposed: false };
  globalMcpSlots.set(core, slot);
  const mcpConfigStore = optionalService(core, IMcpConfigStore);
  const onConfigWrite = mcpConfigStore?.onDidWrite?.(() => {
    slot!.syncDirty = true;
    if (slot!.host !== undefined) slot!.host.fingerprint = undefined;
  });
  const instantiation = optionalService(core, IInstantiationService);
  instantiation?.onWillDispose(() => {
    slot.disposed = true;
    onConfigWrite?.dispose();
    globalMcpSlots.delete(core);
    const active = slot.host;
    slot.host = undefined;
    if (active !== undefined) {
      void active.manager.shutdown().finally(() => {
        if (active.runtimeRegistry !== undefined) void active.runtimeRegistry.dispose();
      });
    }
  });
  return slot;
}

async function createGlobalMcpHost(core: Scope, slot: GlobalMcpSlot): Promise<GlobalMcpHost | undefined> {
  if (slot.disposed) return undefined;
  const bootstrap = optionalService(core, IBootstrapService);
  const log = optionalService(core, ILogService);
  const oauthService = optionalService(core, IMcpOAuthService);
  const identity = optionalService(core, IAgentIdentity);
  const configService = optionalService(core, IConfigService);
  const computerAdmission = optionalService(core, IComputerAdmissionService);
  const hostEnvironment = optionalService(core, IHostEnvironment);
  const hostProcess = optionalService(core, IHostProcessService);
  if (bootstrap === undefined || log === undefined || oauthService === undefined) return undefined;
  let runtimeRegistry: RuntimeRegistry | undefined;
  let runtimeResolver: IRuntimeResolver | undefined;
  let workspaceId: string | undefined;
  if (hostEnvironment !== undefined && hostProcess !== undefined) {
    await hostEnvironment.ready;
    if (slot.disposed) return undefined;
    workspaceId = `remote-global-mcp-${randomUUID()}`;
    runtimeRegistry = new RuntimeRegistry(workspaceId);
    runtimeRegistry.register(
      new LocalRuntime(
        workspaceId,
        hostEnvironment,
        undefined,
        hostProcess,
        undefined,
        undefined,
      ),
    );
    const registryRef = runtimeRegistry;
    runtimeResolver = {
      _serviceBrand: undefined,
      inspect: (binding) => registryRef.inspect(binding),
      acquire: (binding, required) => registryRef.acquire(binding, required),
    };
  }
  if (slot.disposed) {
    if (runtimeRegistry !== undefined) void runtimeRegistry.dispose();
    return undefined;
  }
  const manager = new McpConnectionManager({
    childDefaults: kikiChildDefaults(bootstrap.homeDir),
    log,
    oauthService,
    stdioCwd: bootstrap.homeDir,
    runtimeResolver,
    workspaceId,
    runtimeId: workspaceId === undefined ? undefined : 'local',
    resolveClientName: () => identity?.current().slug,
    resolveDefaultTimeouts: () => {
      const section = configService?.get<McpSection>(MCP_SECTION);
      return {
        startupTimeoutMs: section?.startupTimeoutMs,
        toolTimeoutMs: section?.toolTimeoutMs,
      };
    },
    computerAdmission,
  });
  const created: GlobalMcpHost = { manager, runtimeRegistry };
  if (slot.disposed) {
    void manager.shutdown().finally(() => {
      if (runtimeRegistry !== undefined) void runtimeRegistry.dispose();
    });
    return undefined;
  }
  slot.host = created;
  return created;
}

function syncGlobalMcp(
  slot: GlobalMcpSlot,
  host: GlobalMcpHost,
  registry: IMcpRegistryService,
  initialConfigs: Record<string, McpServerConfig>,
  initialFingerprint: string,
): Promise<void> {
  let flight!: Promise<void>;
  flight = (async () => {
    let firstPass = true;
    do {
      slot.syncDirty = false;
      let configs: Record<string, McpServerConfig>;
      let fingerprint: string;
      if (firstPass) {
        firstPass = false;
        configs = initialConfigs;
        fingerprint = initialFingerprint;
      } else {
        let entries;
        try {
          entries = await registry.list();
        } catch {
          break;
        }
        if (slot.disposed) return;
        configs = collectEnabledGlobalMcpConfigs(entries);
        fingerprint = JSON.stringify(configs);
        const connectedNames = new Set(
          host.manager.list().filter((entry) => entry.status === 'connected').map((entry) => entry.name),
        );
        const stillNeedsSync = host.fingerprint !== fingerprint
          || Object.keys(configs).some((name) => !connectedNames.has(name));
        if (!stillNeedsSync) continue;
      }
      const currentNames = new Set(host.manager.list().map((entry) => entry.name));
      for (const stale of currentNames) {
        if (!Object.hasOwn(configs, stale)) {
          await host.manager.remove(stale);
        }
      }
      if (slot.disposed) return;
      await Promise.allSettled(
        Object.entries(configs).map(([name, cfg]) => host.manager.connect(name, cfg)),
      );
      if (!slot.disposed) {
        host.fingerprint = fingerprint;
      }
    } while (slot.syncDirty && !slot.disposed);
  })().finally(() => {
    if (host.syncFlight === flight) host.syncFlight = undefined;
  });
  return flight;
}

async function resolveGlobalMcpManager(
  core: Scope,
  materializeCold: boolean,
  signal: AbortSignal,
  waitBudgetMs?: number,
): Promise<McpConnectionManager | undefined> {
  signal.throwIfAborted();
  const slot = getOrCreateGlobalMcpSlot(core);
  if (slot.disposed) return undefined;
  const registry = optionalService(core, IMcpRegistryService);
  if (registry === undefined) return slot.host?.manager;
  let entries;
  try {
    entries = await registry.list();
  } catch {
    return slot.host?.manager;
  }
  signal.throwIfAborted();
  if (slot.disposed) return undefined;
  const configs = collectEnabledGlobalMcpConfigs(entries);
  const names = Object.keys(configs);
  if (slot.host === undefined && slot.initPromise === undefined && (!materializeCold || names.length === 0)) {
    return undefined;
  }
  let host = slot.host;
  if (host === undefined) {
    if (slot.initPromise === undefined) {
      let init!: Promise<GlobalMcpHost | undefined>;
      init = createGlobalMcpHost(core, slot).finally(() => {
        if (slot.initPromise === init) slot.initPromise = undefined;
      });
      slot.initPromise = init;
    }
    host = await slot.initPromise;
    signal.throwIfAborted();
    if (host === undefined || slot.disposed) return undefined;
  }
  const fingerprint = JSON.stringify(configs);
  if (!materializeCold) {
    if (host.syncFlight !== undefined && host.fingerprint !== fingerprint) {
      slot.syncDirty = true;
    }
    return host.manager;
  }
  const connectedNames = new Set(host.manager.list().filter((entry) => entry.status === 'connected').map((entry) => entry.name));
  const needsSync = host.fingerprint !== fingerprint || names.some((name) => !connectedNames.has(name));
  if (host.syncFlight !== undefined) {
    slot.syncDirty = true;
  } else if (needsSync) {
    host.syncFlight = syncGlobalMcp(slot, host, registry, configs, fingerprint);
  }
  if (host.syncFlight !== undefined) {
    await waitBounded(host.syncFlight, waitBudgetMs, signal);
  }
  signal.throwIfAborted();
  return slot.disposed ? undefined : host.manager;
}

function appendManagerTools(
  manager: McpConnectionManager,
  tools: RemoteExportedTool[],
  seenNames: Set<string>,
): void {
  for (const serverEntry of manager.list()) {
    if (tools.length >= MAX_EXPORTED_TOOLS) break;
    if (serverEntry.status !== 'connected') continue;
    const resolved = manager.resolved(serverEntry.name);
    if (resolved === undefined) continue;
    for (const tool of resolved.tools) {
      if (tools.length >= MAX_EXPORTED_TOOLS) break;
      if (!resolved.enabledNames.has(tool.name)) continue;
      const remoteName = qualifyMcpToolName(serverEntry.name, tool.name);
      if (seenNames.has(remoteName)) continue;
      seenNames.add(remoteName);
      tools.push({
        remoteName,
        kind: 'mcp',
        serverName: serverEntry.name,
        toolName: tool.name,
        description: tool.description.slice(0, 16384),
        parameters: (tool.parameters ?? { type: 'object', properties: {} }) as Record<string, unknown>,
      });
    }
  }
}

async function callToolOnManager(
  manager: McpConnectionManager,
  input: BridgeToolsCall,
  signal: AbortSignal,
): Promise<BridgeToolsCallResult | undefined> {
  for (const serverEntry of manager.list()) {
    if (serverEntry.status !== 'connected') continue;
    const resolved = manager.resolved(serverEntry.name);
    if (resolved === undefined) continue;
    for (const tool of resolved.tools) {
      if (!resolved.enabledNames.has(tool.name)) continue;
      if (qualifyMcpToolName(serverEntry.name, tool.name) !== input.remoteName) continue;
      const callLease = await resolved.admitCall?.();
      if (resolved.admitCall !== undefined && callLease === undefined) {
        throw new AdmissionError(409, 'remote_tool_unavailable');
      }
      try {
        const affinityScope = resolved.client.getAffinityScope?.();
        const sourceHostId = input.source.hostId.trim();
        const sourceSessionId = input.source.sessionId.trim();
        const affinityId =
          affinityScope !== undefined && sourceHostId.length > 0 && sourceSessionId.length > 0
            ? `remote:${sourceHostId}:${sourceSessionId}`
            : undefined;
        const mcpResult = await resolved.client.callTool(
          tool.name,
          input.arguments,
          signal,
          affinityId !== undefined ? { affinityId } : undefined,
        );
        const collector = new RemoteAttachmentCollector();
        const execResult = await mcpResultToExecutableOutput(mcpResult, input.remoteName, {
          signal,
          attachmentStore: collector.store,
        });
        const shaped = shapeOutputWithMedia(execResult.output, collector);
        return execResult.isError === true ? { ...shaped, isError: true } : shaped;
      } catch (error) {
        if (isMcpHttpResponseError(error)) {
          return {
            output: formatMcpHttpResponseErrorMessage(error, `MCP tool "${input.remoteName}"`),
            isError: true,
          };
        }
        throw error;
      } finally {
        callLease?.release();
      }
    }
  }
  return undefined;
}

function candidateMcpWorkspaces(
  core: Scope,
  workspaceInstances: IWorkspaceInstanceManager,
  requestedWorkspaceId: string | undefined,
  targetWorkspace: { id: string; root: string } | undefined,
  materializeCold: boolean,
): readonly { readonly id: string; readonly root?: string }[] {
  if (requestedWorkspaceId !== undefined) {
    const id = targetWorkspace?.id ?? requestedWorkspaceId;
    if (!materializeCold && workspaceInstances.get(id) === undefined) return [];
    return [{ id, root: targetWorkspace?.root }];
  }
  const out: { id: string; root?: string }[] = [];
  const seen = new Set<string>();
  const live = [...workspaceInstances.list()].toSorted((a, b) => a.id.localeCompare(b.id));
  for (const inst of live) {
    if (seen.has(inst.id)) continue;
    seen.add(inst.id);
    out.push({ id: inst.id });
  }
  if (targetWorkspace !== undefined && !seen.has(targetWorkspace.id) && (materializeCold || workspaceInstances.get(targetWorkspace.id) !== undefined)) {
    seen.add(targetWorkspace.id);
    out.push({ id: targetWorkspace.id, root: targetWorkspace.root });
  }
  if (out.length === 0 && optionalService(core, IWorkspaceService) === undefined) {
    const first = live[0];
    if (first !== undefined) out.push({ id: first.id });
  }
  return out;
}

async function listExportedToolsUncached(
  core: Scope,
  workspaceId: string | undefined,
  materializeCold: boolean,
  includeBrowserTools: boolean,
  signal: AbortSignal,
): Promise<BridgeToolsListResult> {
  signal.throwIfAborted();
  const targetWorkspace = await resolveRemoteWorkspace(core, workspaceId, workspaceId !== undefined && materializeCold);
  signal?.throwIfAborted();
  const effectiveWorkspaceId = targetWorkspace?.id ?? workspaceId;

  const tools: RemoteExportedTool[] = [];
  const seenNames = new Set<string>();

  const pluginHosts = optionalService(core, IPluginHostService);
  const pluginUsage = optionalService(core, IPluginUsageService);
  if (pluginHosts !== undefined) {
    const registrations = await pluginHosts.list();
    signal?.throwIfAborted();
    const allowedByPlugin = new Map<string, boolean>();
    for (const { pluginId, definition } of registrations) {
      if (tools.length >= MAX_EXPORTED_TOOLS) break;
      if (pluginUsage !== undefined) {
        let allowed = allowedByPlugin.get(pluginId);
        if (allowed === undefined) {
          allowed = await pluginUsage.allows(effectiveWorkspaceId, pluginId);
          signal?.throwIfAborted();
          allowedByPlugin.set(pluginId, allowed);
        }
        if (!allowed) continue;
      }
      const remoteName = pluginToolName(pluginId, definition.name);
      if (seenNames.has(remoteName)) continue;
      seenNames.add(remoteName);
      tools.push({
        remoteName,
        kind: 'plugin',
        pluginId,
        toolName: definition.name,
        description: definition.description.slice(0, 16384),
        parameters: (definition.parameters ?? { type: 'object', properties: {} }) as Record<string, unknown>,
        concurrencySafe: definition.concurrencySafe === true ? true : undefined,
      });
    }
  }

  if (includeBrowserTools && tools.length < MAX_EXPORTED_TOOLS) {
    const browserTools = await listRemoteBrowserTools(core, {
      materializeCold,
      signal,
      maxTools: MAX_EXPORTED_TOOLS - tools.length,
      seenNames,
    });
    tools.push(...browserTools);
  }

  const workspaceInstances = optionalService(core, IWorkspaceInstanceManager);
  let inspectedAnyWorkspaceMcp = false;
  if (workspaceInstances !== undefined && tools.length < MAX_EXPORTED_TOOLS) {
    const candidates = candidateMcpWorkspaces(core, workspaceInstances, workspaceId, targetWorkspace, materializeCold);
    for (const candidate of candidates) {
      if (tools.length >= MAX_EXPORTED_TOOLS) break;
      let lease;
      try {
        lease = await workspaceInstances.acquire({ workspaceId: candidate.id, root: candidate.root });
      } catch {
        lease = undefined;
      }
      if (lease === undefined) continue;
      inspectedAnyWorkspaceMcp = true;
      try {
        signal?.throwIfAborted();
        let manager;
        try {
          const mcp = lease.instance.program.mcp;
          await mcp.ready;
          signal?.throwIfAborted();
          manager = mcp.connectionManager();
        } catch {
          manager = undefined;
        }
        if (manager !== undefined) {
          appendManagerTools(manager, tools, seenNames);
        }
      } finally {
        lease.dispose();
      }
    }
  }

  if (!inspectedAnyWorkspaceMcp && workspaceId === undefined && tools.length < MAX_EXPORTED_TOOLS) {
    const globalManager = await resolveGlobalMcpManager(core, materializeCold, signal, GLOBAL_MCP_LIST_WAIT_MS);
    if (globalManager !== undefined) {
      appendManagerTools(globalManager, tools, seenNames);
    }
  }

  return {
    spaceLabel: machineLabel(),
    platform: currentSpacePlatform(),
    tools,
  };
}

export async function callExportedTool(
  core: Scope,
  input: BridgeToolsCall,
  targetWorkspaceScope: string,
  signal: AbortSignal,
  options?: { readonly includeBrowserTools?: boolean },
): Promise<BridgeToolsCallResult> {
  signal.throwIfAborted();
  const requestedWorkspaceId = targetWorkspaceScope === '*' ? input.workspaceId : targetWorkspaceScope;
  const targetWorkspace = await resolveRemoteWorkspace(core, requestedWorkspaceId, requestedWorkspaceId !== undefined);
  signal.throwIfAborted();
  const effectiveWorkspaceId = targetWorkspace?.id ?? requestedWorkspaceId;

  if (options?.includeBrowserTools !== false) {
    const browserCollector = new RemoteAttachmentCollector();
    const browserResult = await callRemoteBrowserTool(core, input, signal, browserCollector);
    if (browserResult !== undefined) return browserResult;
  }

  const pluginHosts = optionalService(core, IPluginHostService);
  const pluginUsage = optionalService(core, IPluginUsageService);
  if (pluginHosts !== undefined) {
    const registrations = await pluginHosts.list();
    signal.throwIfAborted();
    const match = registrations.find(({ pluginId, definition }) => pluginToolName(pluginId, definition.name) === input.remoteName);
    if (match !== undefined) {
      if (pluginUsage !== undefined && !(await pluginUsage.allows(effectiveWorkspaceId, match.pluginId))) {
        throw new AdmissionError(403, 'bridge_operation_denied');
      }
      signal.throwIfAborted();
      const collector = new RemoteAttachmentCollector();
      const result = await pluginHosts.execute(
        match.pluginId,
        match.definition.name,
        input.arguments,
        signal,
        undefined,
        {
          workspaceRoot: targetWorkspace?.root,
          workspaceId: effectiveWorkspaceId,
          imageIn: true,
          attachmentStore: collector.store,
        },
        match.definition,
      );
      const shaped = shapeOutputWithMedia(result.output, collector);
      return result.isError === true ? { ...shaped, isError: true } : shaped;
    }
  }

  const workspaceInstances = optionalService(core, IWorkspaceInstanceManager);
  let searchedWorkspaceMcp = false;
  if (workspaceInstances !== undefined) {
    const candidates = candidateMcpWorkspaces(core, workspaceInstances, requestedWorkspaceId, targetWorkspace, true);
    for (const candidate of candidates) {
      let lease;
      try {
        lease = await workspaceInstances.acquire({ workspaceId: candidate.id, root: candidate.root });
      } catch {
        lease = undefined;
      }
      if (lease === undefined) continue;
      searchedWorkspaceMcp = true;
      try {
        signal.throwIfAborted();
        let manager;
        try {
          const mcp = lease.instance.program.mcp;
          await mcp.ready;
          signal.throwIfAborted();
          manager = mcp.connectionManager();
        } catch {
          manager = undefined;
        }
        if (manager !== undefined) {
          const called = await callToolOnManager(manager, input, signal);
          if (called !== undefined) return called;
        }
      } finally {
        lease.dispose();
      }
    }
  }

  if (!searchedWorkspaceMcp && requestedWorkspaceId === undefined) {
    const globalManager = await resolveGlobalMcpManager(core, true, signal);
    if (globalManager !== undefined) {
      const called = await callToolOnManager(globalManager, input, signal);
      if (called !== undefined) return called;
    }
  }

  throw new AdmissionError(404, 'remote_tool_not_found');
}
