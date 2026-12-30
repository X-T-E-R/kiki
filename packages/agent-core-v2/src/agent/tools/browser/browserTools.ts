import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { z } from 'zod';

import { createDecorator, IInstantiationService, type ServiceIdentifier, type ServicesAccessor } from '#/_base/di/instantiation';
import { Disposable, DisposableStore } from '#/_base/di/lifecycle';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IAgentExecutionService } from '#/agent/execution/execution';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentPromptService } from '#/agent/prompt/prompt';
import { MAIN_AGENT_ID } from '#/session/agentLifecycle/agentLifecycle';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { registerAgentToolService } from '#/agent/toolRegistry/toolContribution';
import { IAgentRuntimeService, inspectAgentWorkspaceRoots } from '#/agent/runtimeBinding/agentRuntime';
import { prepareToolRuntime, toolApprovalRule } from '#/agent/tools/os/sshToolTarget';
import { ISessionWorkspaceContext } from '#/session/workspaceContext/workspaceContext';
import { RuntimeWorkspaceView } from '#/runtime/runtimeWorkspaceView';
import { IBrowserControlService, type BrowserExpectedTarget, type BrowserInvocationResult, type BrowserTab } from '#/app/browser/browser';
import { IBrowserConnectionStore } from '#/app/browser/browserConnectionStore';
import { BROWSER_CONFIG_SECTION, BrowserIdSchema, BrowserProfileIdSchema, browserOperationAllowed, browserSourceOfConnection, webbridgePresetRouted, type BrowserConfig, type BrowserResolvedConnection } from '#/app/browser/browserConfig';
import { BROWSER_OWNED_FIELDS, browserManagedLifecycle, browserResponse, browserToolGroup, isBrowserOperation } from '#/app/browser/browserControlService';
import { BrowserError } from '#/app/browser/errors';
import { LifecycleScope } from '#/app/scopes';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionInteractionService } from '#/session/interaction/interaction';
import { IEventBus } from '#/app/event/eventBus';
import { TurnEnded } from '#/agent/loop/turnOps';
import { onUnexpectedError } from '#/_base/errors/unexpectedError';
import { catalogBackend, type BrowserRequestContext } from '#/app/browser/codexBrowser';
import { browserElicitation } from './browserElicitation';
import { ISessionMediaStore } from '#/agent/media/sessionMediaStore';
import { buildDaemonFileUrl } from '#/agent/media/mediaRef';
import { mcpResultToExecutableOutput } from '#/agent/mcp/output';
import { assertMcpInputSchema, type MCPToolDefinition } from '#/mcpCore/types';
import { toInputJsonSchema } from '#/tool/input-schema';
import { IFlagService } from '#/app/flag/flag';
import { IOptionalCapabilityPolicy } from '#/app/optionalCapability/policy';
import { IAgentToolPolicyService } from '#/agent/toolPolicy/toolPolicy';
import { IConfigService } from '#/app/config/config';
import { NATIVE_BROWSER_FLAG_ID } from '#/app/browser/flag';
import { EGO_LITE_CONNECTION_ID } from '#/app/browser/ego/resolveCli';
import { resolveRealPathAccess, resolveRealPathAccessPath, type WorkspaceConfig } from '#/tool/path-access';
import { ToolAccesses, type AgentTool, type ExecutableToolContext, type ExecutableToolErrorResult, type ExecutableToolResult, type ToolExecution, type ToolFileAccess } from '#/tool/toolContract';
import type { Runtime } from '#/runtime/runtime';

export const BrowserConnectionsInputSchema = z.object({
  action: z.enum(['list', 'profiles', 'select', 'status', 'check', 'connect', 'disconnect', 'tools']).default('list'),
  browser: BrowserIdSchema.optional(),
  profileId: BrowserProfileIdSchema.optional(),
  groups: z.array(z.enum(['page', 'network', 'state', 'debug', 'input', 'react'])).optional(),
  tools: z.array(z.string().regex(/^(?:agent_browser_[a-z0-9_]+|codex_[a-z0-9_]+)$/)).optional(),
  unload: z.array(z.string().regex(/^(?:agent_browser_[a-z0-9_]+|codex_[a-z0-9_]+)$/)).optional(),
}).strict();
export type BrowserConnectionsInput = z.infer<typeof BrowserConnectionsInputSchema>;
export const BrowserTabsInputSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list'), browser: BrowserIdSchema.optional(), profileId: BrowserProfileIdSchema.optional() }).strict(),
  z.object({ action: z.literal('open'), browser: BrowserIdSchema.optional(), profileId: BrowserProfileIdSchema.optional(), url: z.string().optional(), label: z.string().optional() }).strict(),
  z.object({ action: z.literal('window'), browser: BrowserIdSchema.optional(), profileId: BrowserProfileIdSchema.optional() }).strict(),
  z.object({ action: z.literal('select'), browser: BrowserIdSchema.optional(), profileId: BrowserProfileIdSchema.optional(), target: z.string().min(1) }).strict(),
  z.object({ action: z.literal('close'), browser: BrowserIdSchema.optional(), profileId: BrowserProfileIdSchema.optional(), target: z.string().min(1) }).strict(),
  z.object({ action: z.literal('frame'), browser: BrowserIdSchema.optional(), profileId: BrowserProfileIdSchema.optional(), frame: z.string().min(1) }).strict(),
]);
export type BrowserTabsInput = z.infer<typeof BrowserTabsInputSchema>;
export const BrowserEgoRunInputSchema = z.object({
  browser: BrowserIdSchema.optional(),
  profileId: BrowserProfileIdSchema.optional(),
  script: z.string().min(1),
  timeoutMs: z.number().int().min(1_000).max(600_000).optional(),
}).strict();
export type BrowserEgoRunInput = z.infer<typeof BrowserEgoRunInputSchema>;
const selectionDropped = 'The previously selected tab is not in the current list. It was not replaced. Select a listed target before the next page action.';
const registeredNamesNote = 'loaded lists registered names only. When SelectTools is available, the next step announces those names, SelectTools loads an exact registered name, and its schema arrives on the following step; a direct call before that selection stays unavailable, and the names stay off the top-level tool list. When SelectTools is unavailable, a registered name joins the top-level tool list the next time that list is built for a user turn. Unload drops the registration.';

export function egoRunExecution(
  script: string,
  runtime: Runtime,
  execute: (ctx: ExecutableToolContext) => Promise<ExecutableToolResult>,
  sshHost?: string,
  sessionApprovalRule?: string,
): ToolExecution {
  return {
    display: { kind: 'command', command: script, language: 'bash' },
    approvalRule: toolApprovalRule('browser__ego_run', script, runtime, sshHost),
    ...(sessionApprovalRule !== undefined ? { sessionApprovalRule } : {}),
    execute,
  };
}

interface Selection {
  tab: string;
  generation: number;
  frame?: string;
  observed?: boolean;
  owned?: boolean;
  profileId?: string;
  spaceId?: string;
  pageInstance?: string;
}

interface PinnedEgoTarget extends BrowserExpectedTarget {
  readonly id: string;
}
interface ISessionBrowserDefault { readonly _serviceBrand: undefined; readonly ready: Promise<string | undefined> }
const ISessionBrowserDefault = createDecorator<ISessionBrowserDefault>('sessionBrowserDefault');
class SessionBrowserDefault implements ISessionBrowserDefault {
  declare readonly _serviceBrand: undefined;
  readonly ready: Promise<string | undefined>;
  constructor(@IBrowserConnectionStore store: IBrowserConnectionStore) { this.ready = store.list().then((result) => result.defaultBrowser); }
}
registerScopedService(LifecycleScope.Session, ISessionBrowserDefault, SessionBrowserDefault, ScopeActivation.OnScopeCreated, 'browser');

export interface IAgentBrowserService {
  readonly _serviceBrand: undefined;
  connections(input: BrowserConnectionsInput, signal?: AbortSignal, context?: ExecutableToolContext): Promise<ExecutableToolResult>;
  tabs(input: BrowserTabsInput, signal?: AbortSignal, context?: ExecutableToolContext): Promise<ExecutableToolResult>;
  egoExecution(input: BrowserEgoRunInput): Promise<ToolExecution>;
  egoRun(input: BrowserEgoRunInput, signal?: AbortSignal, context?: ExecutableToolContext): Promise<ExecutableToolResult>;
}
export const IAgentBrowserService = createDecorator<IAgentBrowserService>('agentBrowserService');

export function projectBrowserToolSchema(tool: MCPToolDefinition): Record<string, unknown> {
  const original = assertMcpInputSchema(tool.name, tool.inputSchema);
  const properties = original['properties'] as Record<string, unknown> | undefined;
  if (properties === undefined || 'browser' in properties || 'browserTab' in properties) {
    throw new BrowserError('browser.invalid', `Cannot compose browser identity with donor schema for ${tool.name}`);
  }
  const ownedRequired = (original['required'] as string[] | undefined)?.filter((field) => BROWSER_OWNED_FIELDS.has(field));
  if (ownedRequired?.length) throw new BrowserError('browser.invalid', `Donor changed required identity fields in ${tool.name}`);
  const projected = Object.fromEntries(Object.entries(properties).filter(([field]) => !BROWSER_OWNED_FIELDS.has(field)));
  return { ...original, additionalProperties: false, properties: { ...projected,
    browser: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$', description: 'Saved browser connection id. Omit only to use this agent\'s selected connection; never guessed by display name.' },
    browserTab: { type: 'string', minLength: 1, description: 'Exact tab identity returned by BrowserTabs in this connection (CDP targetId or official extension tab id). Omit only for this agent\'s selected tab; it does not follow the user\'s foreground tab.' } } };
}

export function validateBrowserValues(args: Readonly<Record<string, unknown>>): void {
  for (const key of Object.keys(args)) if (BROWSER_OWNED_FIELDS.has(key)) throw new BrowserError('browser.invalid', `Browser identity field "${key}" is managed by Kiki`);
  const inspect = (value: unknown, path: string): void => {
    if (typeof value === 'string' && value.startsWith('--')) {
      throw new BrowserError('browser.invalid', `Argument "${path}" begins with "--", and this browser donor does not escape positional values beginning with --; use an explicit eval script for that page content`);
    }
    if (Array.isArray(value)) value.forEach((item, index) => inspect(item, `${path}[${String(index)}]`));
    else if (value !== null && typeof value === 'object') for (const [key, child] of Object.entries(value)) inspect(child, `${path}.${key}`);
  };
  for (const [key, value] of Object.entries(args)) if (key !== 'script') inspect(value, key);
}

export class AgentBrowserService extends Disposable implements IAgentBrowserService {
  declare readonly _serviceBrand: undefined;
  private closing = false;
  private readonly externalSubscriptions = this._register(new DisposableStore());
  private selected?: string;
  private initialized = false;
  private releaseFlight?: Promise<void>;
  private readonly selections = new Map<string, Selection>();
  private readonly selectedProfiles = new Map<string, { readonly profileId: string; readonly hostKey: string }>();
  private readonly connectionFingerprints = new Map<string, string>();
  private readonly registrations = new Map<string, { dispose(): void }>();
  private readonly loadedCatalog = new Map<string, { backend: ReturnType<typeof catalogBackend>; tools: MCPToolDefinition[] }>();
  private readonly recordings = new Map<string, string>();
  constructor(
    @IBrowserControlService private readonly control: IBrowserControlService,
    @IBrowserConnectionStore private readonly store: IBrowserConnectionStore,
    @ISessionBrowserDefault private readonly defaults: ISessionBrowserDefault,
    @IAgentScopeContext private readonly agent: IAgentScopeContext,
    @ISessionContext private readonly session: ISessionContext,
    @IAgentToolRegistryService private readonly registry: IAgentToolRegistryService,
    @ISessionMediaStore private readonly media: ISessionMediaStore,
    @IAgentRuntimeService private readonly runtime: IAgentRuntimeService,
    @ISessionWorkspaceContext private readonly workspace: ISessionWorkspaceContext,
    @ISessionInteractionService private readonly approvals: ISessionInteractionService,
    @IEventBus eventBus: IEventBus,
    @IFlagService private readonly flags: IFlagService,
    @IConfigService private readonly config: IConfigService,
    @IAgentToolPolicyService private readonly policy: IAgentToolPolicyService,
    @IInstantiationService private readonly instantiation: IInstantiationService,
  ) {
    super();
    if (this.instantiation.onWillDispose !== undefined) {
      this._register(this.instantiation.onWillDispose(() => {
        this.closing = true;
        void Promise.resolve(this.externalSubscriptions.clear()).catch(onUnexpectedError);
      }));
    }
    const caller = { sessionId: this.session.sessionId, agentId: this.agent.agentId };
    this._store.ledger.register(async () => {
      await this.control.endTurn(caller);
      if (!this.isInteractiveConversationAgent()) {
        await this.control.releaseAgent?.(caller, this.session.sessionDir);
      }
    }, 'official-browser-turn-cleanup');
    this._register(eventBus.subscribe(TurnEnded, (event) => {
      void this.onTurnEnded(caller, event.turnId).catch(onUnexpectedError);
    }));
    if (config.onDidSectionChange !== undefined) {
      this.externalSubscriptions.add(config.onDidSectionChange(() => this.refreshLoaded()));
    }
    const capability = this.optionalCapabilityPolicy();
    if (capability !== undefined) this.externalSubscriptions.add(capability.onDidChange(() => { this.refreshLoaded(); }));
  }

  private optionalService<T>(id: ServiceIdentifier<T>): T | undefined {
    try {
      return this.instantiation.invokeFunction((accessor) => accessor.get(id)) ?? undefined;
    } catch {
      return undefined;
    }
  }

  private optionalCapabilityPolicy(): IOptionalCapabilityPolicy | undefined {
    return this.optionalService(IOptionalCapabilityPolicy);
  }

  private isInteractiveConversationAgent(): boolean {
    if (this.agent.agentId === MAIN_AGENT_ID || this.agent.isBranch === true) return true;
    const sessionMetadata = this.optionalService(ISessionMetadata);
    const meta = sessionMetadata?.peekAgent !== undefined
      ? sessionMetadata.peekAgent(this.agent.agentId)
      : sessionMetadata?.snapshot?.().agents?.[this.agent.agentId];
    return meta?.type === 'main' || meta?.labels?.['branch'] === 'true';
  }

  private hasPendingOrActiveWork(): boolean {
    const execution = this.optionalService(IAgentExecutionService);
    if (execution !== undefined) {
      const state = execution.status().state;
      if (state !== 'idle' && state !== 'closed') return true;
    }
    const loop = this.optionalService(IAgentLoopService);
    if (loop !== undefined) {
      const status = loop.status();
      if (status.state !== 'idle' || status.pendingTurnIds.length > 0 || status.hasPendingRequests) return true;
    }
    const prompts = this.optionalService(IAgentPromptService);
    if (prompts !== undefined) {
      const queue = prompts.list();
      if (prompts.hasQueuedWork() || queue.active !== undefined || queue.launching !== undefined || queue.pending.length > 0) {
        return true;
      }
    }
    return false;
  }

  private async onTurnEnded(caller: { readonly sessionId: string; readonly agentId: string }, turnId: number): Promise<void> {
    await this.control.endTurn(caller, turnId);
    if (this._store.isDisposed || this.isInteractiveConversationAgent() || this.releaseFlight !== undefined) return;
    const flight = (async () => {
      await this.optionalService(IAgentExecutionService)?.settled();
      await this.optionalService(IAgentLoopService)?.settled();
      await Promise.resolve();
      await Promise.resolve();
      if (this._store.isDisposed || this.isInteractiveConversationAgent() || this.hasPendingOrActiveWork()) return;
      await this.control.releaseAgent?.(caller, this.session.sessionDir);
    })();
    this.releaseFlight = flight;
    try {
      await flight;
    } finally {
      if (this.releaseFlight === flight) this.releaseFlight = undefined;
    }
  }

  private browserFeatureAdmitted(): boolean {
    if (this.flags.enabled(NATIVE_BROWSER_FLAG_ID)) return true;
    const explained = this.flags.explain?.(NATIVE_BROWSER_FLAG_ID);
    if (explained?.source !== 'default') return false;
    const capability = this.optionalCapabilityPolicy();
    if (capability === undefined) return false;
    return capability.admit('browser', { sessionId: this.session.sessionId, workspaceId: this.session.workspaceId, agentId: this.agent.agentId }).admitted;
  }

  private refreshLoaded(): void {
    if (this.closing || this._store.isDisposed) return;
    const config = this.config.get<BrowserConfig>(BROWSER_CONFIG_SECTION);
    const wanted = new Map<string, MCPToolDefinition>();
    if (this.browserFeatureAdmitted()) {
      for (const [browser, entry] of this.loadedCatalog) {
        if (!browserOperationAllowed(config?.allowedBrowsers, browser)) continue;
        const conn = config?.connections?.[browser];
        if (conn?.enabled !== true) continue;
        if (config?.disabledSources?.includes(browserSourceOfConnection(conn)) === true) continue;
        for (const tool of entry.tools) {
          const name = this.modelName(tool.name);
          if (this.policy.isToolActiveForDisclosure(name, 'builtin')) wanted.set(name, tool);
        }
      }
    }
    for (const [name, registration] of this.registrations) {
      if (wanted.has(name)) continue;
      registration.dispose();
      this.registrations.delete(name);
    }
    for (const tool of wanted.values()) this.register(tool);
  }

  private loadedTool(browser: string, name: string): { backend: ReturnType<typeof catalogBackend>; tool: MCPToolDefinition } {
    if (this._store.isDisposed || !this.browserFeatureAdmitted() || !this.policy.isToolActiveForDisclosure(this.modelName(name), 'builtin')) {
      throw new BrowserError('browser.disabled', 'This browser tool is disabled by the current control settings or tool policy');
    }
    const entry = this.loadedCatalog.get(browser);
    const tool = entry?.tools.find((item) => item.name === name);
    if (entry === undefined || tool === undefined) throw new BrowserError('browser.unsupported', `Load ${name} for browser "${browser}" through BrowserConnections before using it`);
    return { backend: entry.backend, tool };
  }

  private selectionKey(browser: string, profileId?: string): string {
    const trimmed = profileId?.trim();
    return trimmed !== undefined && trimmed !== '' ? `${browser}\0profile:${trimmed}` : browser;
  }

  private selectionFor(browser: string, profileId?: string): Selection | undefined {
    return this.selections?.get(this.selectionKey(browser, profileId));
  }

  private resolveActiveSelection(browser: string, profileId: string | undefined, liveGeneration?: number): Selection | undefined {
    if (this.selections === undefined) return undefined;
    let key = this.selectionKey(browser, profileId);
    let current = this.selections.get(key);
    if (current === undefined && profileId === undefined) {
      const prefix = `${browser}\0profile:`;
      const candidates: [string, Selection][] = [];
      for (const entry of this.selections.entries()) {
        if (entry[0].startsWith(prefix)) candidates.push(entry);
      }
      if (candidates.length === 1) {
        [key, current] = candidates[0]!;
      }
    }
    if (current === undefined) return undefined;
    if (liveGeneration !== undefined && current.generation !== liveGeneration) {
      this.selections.delete(key);
      return undefined;
    }
    return current;
  }

  private clearSelectionsForBrowser(browser: string): void {
    if (this.selections === undefined) return;
    const prefix = `${browser}\0profile:`;
    for (const key of this.selections.keys()) {
      if (key === browser || key.startsWith(prefix)) this.selections.delete(key);
    }
  }

  private hostKeyOf(connection: BrowserResolvedConnection): string {
    const sshHost = connection.type === 'ego-lite' ? (connection.sshHost?.trim() ?? '') : '';
    const serverName = connection.type === 'ego-lite' ? (connection.serverName?.trim() ?? '') : '';
    return `${connection.type}\0${sshHost}\0${serverName}`;
  }

  private syncConnectionTarget(browser: string, connection: BrowserResolvedConnection): void {
    if (this.connectionFingerprints === undefined) return;
    const hostKey = this.hostKeyOf(connection);
    const configuredProfile = connection.type === 'ego-lite' ? (connection.profileId?.trim() ?? '') : '';
    const fingerprint = `${hostKey}\0${configuredProfile}`;
    const prev = this.connectionFingerprints.get(browser);
    if (prev !== undefined && prev !== fingerprint) {
      this.clearSelectionsForBrowser(browser);
      const selected = this.selectedProfiles?.get(browser);
      if (selected !== undefined && selected.hostKey !== hostKey) {
        this.selectedProfiles?.delete(browser);
      }
    }
    this.connectionFingerprints.set(browser, fingerprint);
  }

  private selectedProfileFor(browser: string, connection: BrowserResolvedConnection): string | undefined {
    const selected = this.selectedProfiles?.get(browser);
    if (selected === undefined) return undefined;
    if (connection.type !== 'ego-lite' || selected.hostKey !== this.hostKeyOf(connection)) {
      this.selectedProfiles?.delete(browser);
      this.clearSelectionsForBrowser(browser);
      return undefined;
    }
    return selected.profileId;
  }

  private effectiveProfileHint(browser: string, connection: BrowserResolvedConnection, explicitProfileId?: string): string | undefined {
    if (connection.type !== 'ego-lite') return undefined;
    return explicitProfileId?.trim() || this.selectedProfileFor(browser, connection) || connection.profileId?.trim() || undefined;
  }

  private readContext(
    profileId?: string,
    selectedProfileId?: string,
    resolvedProfileId?: string,
  ): Pick<BrowserRequestContext, 'caller' | 'sessionDir' | 'profileId' | 'selectedProfileId' | 'resolvedProfileId'> | undefined {
    if (this.session === undefined || this.agent === undefined) return undefined;
    return {
      caller: { sessionId: this.session.sessionId, agentId: this.agent.agentId },
      sessionDir: this.session.sessionDir,
      ...(profileId !== undefined ? { profileId } : {}),
      ...(selectedProfileId !== undefined ? { selectedProfileId } : {}),
      ...(resolvedProfileId !== undefined ? { resolvedProfileId } : {}),
    };
  }

  private requestContext(
    ctx?: ExecutableToolContext,
    profileId?: string,
    selectedProfileId?: string,
    resolvedProfileId?: string,
    expectedGeneration?: number,
  ): BrowserRequestContext | undefined {
    if (ctx === undefined) return undefined;
    const caller = { sessionId: this.session.sessionId, agentId: this.agent.agentId };
    return {
      caller,
      turnId: ctx.turnId,
      toolCallId: ctx.toolCallId,
      sessionDir: this.session.sessionDir,
      ...(profileId !== undefined ? { profileId } : {}),
      ...(selectedProfileId !== undefined ? { selectedProfileId } : {}),
      ...(resolvedProfileId !== undefined ? { resolvedProfileId } : {}),
      ...(expectedGeneration !== undefined ? { expectedGeneration } : {}),
      elicit: (request, signal) => browserElicitation(this.approvals, caller, ctx.turnId, ctx.toolCallId, request, AbortSignal.any([ctx.signal, signal])),
    };
  }

  async connections(input: BrowserConnectionsInput, signal?: AbortSignal, ctx?: ExecutableToolContext): Promise<ExecutableToolResult> {
    try {
      signal?.throwIfAborted();
      if (input.action === 'list') {
        if (input.profileId !== undefined) {
          throw new BrowserError('browser.invalid', 'profileId is not used with BrowserConnections action "list"; use action "select" or pass profileId on BrowserTabs / browser__ego_run');
        }
        const listed = await this.control.list();
        const discovered = await this.control.discover();
        const seen = new Set(listed.connections.map((item) => item.id));
        return this.json({ ...listed, connections: [...listed.connections, ...discovered.filter((item) => !seen.has(item.id))], selectedBrowser: this.selected });
      }
      if (input.browser === EGO_LITE_CONNECTION_ID && (input.action === 'profiles' || input.action === 'check' || input.action === 'connect' || (input.action === 'select' && input.profileId === undefined) || input.action === 'status')) {
        const discovered = await this.unsavedEgo(input.action, signal);
        if (discovered !== undefined) return discovered;
      }
      const browser = await this.choose(input.browser, input.action === 'status' || input.action === 'disconnect' || input.action === 'tools' || input.action === 'profiles' ? 'read' : 'operate');
      signal?.throwIfAborted();
      const connection = await this.store.resolve(browser);
      this.syncConnectionTarget(browser, connection);
      if (input.profileId !== undefined && connection.type !== 'ego-lite') {
        throw new BrowserError('browser.unsupported', `Browser connection "${browser}" (${connection.type}) does not support Ego Lite profileId selection`);
      }
      if (input.action === 'profiles') {
        const selectedProfileId = this.selectedProfileFor(browser, connection);
        const result = this.control.profiles !== undefined
          ? await this.control.profiles(browser, signal, this.requestContext(ctx, undefined, selectedProfileId))
          : { browser, executionHost: (await this.control.status(browser)).executionHost, profiles: [], discovery: 'unsupported' as const };
        const activeTarget = result.boundProfileId ?? selectedProfileId ?? result.configuredProfileId;
        const foregroundMismatch = result.foregroundProfileId !== undefined && activeTarget !== undefined && result.foregroundProfileId !== activeTarget
          ? `Bound profile is "${activeTarget}"; foreground profile is "${result.foregroundProfileId}". Binding did not follow foreground.`
          : undefined;
        return this.json({
          ...result,
          ...(selectedProfileId !== undefined ? { selectedProfileId } : {}),
          ...(foregroundMismatch !== undefined ? { note: foregroundMismatch } : {}),
        });
      }
      if (input.action === 'select') {
        if (input.profileId !== undefined) {
          if (this.control.profiles !== undefined) {
            const discovered = await this.control.profiles(browser, signal, this.requestContext(ctx, undefined, this.selectedProfileFor(browser, connection)));
            if (discovered.discovery === 'supported' && !discovered.profiles.some((entry) => entry.profileId === input.profileId)) {
              throw new BrowserError('browser.requires_action', `Ego Lite profile "${input.profileId}" is not available; choose one of the listed profiles explicitly`, {
                details: { reason: 'profile_not_found', requestedProfileId: input.profileId, profiles: discovered.profiles },
              });
            }
          }
          const status = await this.control.status(browser);
          signal?.throwIfAborted();
          if (input.browser !== undefined) this.selected = browser;
          this.selectedProfiles.set(browser, { profileId: input.profileId, hostKey: this.hostKeyOf(connection) });
          return this.json({
            selectedBrowser: browser,
            selectedProfileId: input.profileId,
            status,
            selectedTab: this.selectionFor(browser, input.profileId),
          });
        }
        const status = await this.control.status(browser);
        signal?.throwIfAborted();
        if (input.browser !== undefined) this.selected = browser;
        const selectedProfileId = this.selectedProfileFor(browser, connection);
        const effectiveProfile = this.effectiveProfileHint(browser, connection);
        return this.json({
          selectedBrowser: browser,
          ...(selectedProfileId !== undefined ? { selectedProfileId } : {}),
          status,
          selectedTab: this.selectionFor(browser, effectiveProfile),
        });
      }
      if (input.action === 'tools') {
        const tools = await this.control.catalog(browser, signal);
        const listed = await this.store.list();
        signal?.throwIfAborted();
        if (this._store.isDisposed) throw new BrowserError('browser.disconnected', 'This agent browser scope has closed');
        if (input.browser !== undefined && this.selected === undefined && (input.tools !== undefined || input.groups !== undefined)) {
          this.selected = browser;
        }
        const conn = listed.connections.find((entry) => entry.id === browser);
        const toolBackend = catalogBackend(tools);
        const webbridge = conn !== undefined && webbridgePresetRouted(conn, listed.webbridgePresetRoute !== false);
        const backend = conn?.type === 'ego-lite' ? 'ego-lite' : webbridge ? 'kimi-webbridge' : toolBackend;
        const retained = new Map((this.loadedCatalog.get(browser)?.tools ?? []).map((tool) => [tool.name, tool]));
        for (const name of input.unload ?? []) retained.delete(name);
        const operations = tools.filter((tool) => isBrowserOperation(tool.name));
        const requested = operations.filter((tool) => input.groups?.includes(browserToolGroup(tool.name) as 'page') || input.tools?.includes(tool.name));
        const sourceEnabled = conn !== undefined && listed.disabledSources?.includes(browserSourceOfConnection(conn)) !== true;
        const allowed = sourceEnabled && browserOperationAllowed(listed.allowedBrowsers, browser);
        if (allowed) for (const tool of requested) retained.set(tool.name, tool);
        if (retained.size === 0) this.loadedCatalog.delete(browser);
        else this.loadedCatalog.set(browser, { backend: toolBackend, tools: [...retained.values()] });
        this.refreshLoaded();
        return this.json({ browser, backend, namespace: backend, backendToolCount: tools.length,
          ...(conn?.sshHost !== undefined ? { sshHost: conn.sshHost } : {}),
          nativeTool: backend === 'ego-lite' ? 'browser__ego_run' : undefined,
          executionMode: backend === 'ego-lite' ? 'native-script' : undefined,
          contextIsolation: conn?.type === 'webbridge-command'
            ? 'WebBridge command drives the Kimi extension on a fixed local bridge. Each caller has its own command session and the tab that caller\'s last navigate opened. Page actions stay on that tab. Another tab id is not selected by URL. Window and frame tools are not available. agent_browser_cdp_action sends the extension command action and does not attach DevTools.'
            : backend === 'ego-lite'
            ? 'Ego Lite native control runs through browser__ego_run in this agent session\'s bound task space. The script receives task and shotDir; after BrowserTabs selects a page, it also receives page. Use that tool\'s schema and description for snapshot, interaction, navigation, and screenshot guidance. Window and frame tools are not available.'
            : backend === 'official-cua-repl'
            ? 'Official extension browser/tab ids are preserved. Use codex_browser_js and its runtime documentation; window/frame emulation is unsupported.'
            : backend === 'codex-browser-bridge'
              ? 'Tools that declare tab_id use this agent\'s selected tab. codex_claim_tab keeps the user-tab id returned by codex_user_tabs. The bridge writes its own session id on the pipe frame; Kiki caller metadata stays on the MCP request and is not copied onto that frame. Approval remains the existing elicitation.'
              : backend === 'kimi-webbridge'
                ? 'Kimi WebBridge operates on the main frame of the selected tab. BrowserTabs window and non-main frames are unsupported.'
                : 'BrowserTabs window creates an opaque donor browser context and a targetId-bound tab. Named context list/switch/dispose APIs are unavailable; no synthetic context ids are exposed.',
          operations: operations.map((tool) => ({ name: tool.name, modelTool: this.modelName(tool.name), group: browserToolGroup(tool.name) })),
          managedLifecycle: tools.filter((tool) => browserManagedLifecycle(tool.name)).map((tool) => ({ name: tool.name, surface: /connect|close$|finalize$/.test(tool.name) && !/tab_close/.test(tool.name) ? 'BrowserConnections' : 'BrowserTabs' })),
          administrativeCapabilities: tools.filter((tool) => !isBrowserOperation(tool.name) && !browserManagedLifecycle(tool.name)).map((tool) => ({ name: tool.name, availableAsPageTool: false,
            reason: 'Donor-wide installation, plugins, credential or cross-session administration is outside a selected page execution lease.' })),
          loaded: allowed && listed.connections.some((entry) => entry.id === browser && entry.enabled)
            ? [...retained.keys()].map((name) => this.modelName(name)).filter((name) => this.registrations.has(name)) : [],
          allowed, status: await this.control.status(browser),
          note: !allowed
            ? 'This connection is visible but not in the allowed set, so its operation tools were not registered. List and discover stay available.'
            : backend === 'ego-lite'
              ? 'backendToolCount is the typed donor catalog count. Ego Lite exposes zero typed donor operations because its existing native control surface is browser__ego_run in native-script mode.'
              : backend === 'kimi-webbridge'
                ? `Load snapshot, click, and fill for the selected tab. Window and non-main frame operations are not available. ${registeredNamesNote}`
                : `${registeredNamesNote} Use groups or tools to load only the typed operations needed for this task. Tab/frame lifecycle uses BrowserTabs. Browser installation and cross-session management are not page operations.` });
      }
      if (input.action === 'connect') {
        const selectedProfileId = this.selectedProfileFor(browser, connection);
        const status = await this.control.connect(browser, signal, this.requestContext(ctx, input.profileId, selectedProfileId));
        if (input.browser !== undefined) this.selected = browser;
        if (status.state !== 'ready' && !(connection.type === 'ego-lite' && status.state === 'running')) {
          this.clearSelectionsForBrowser(browser);
          return this.json({ ...status, selectedTab: null });
        }
        let dropped = false;
        let resolvedProfile = this.effectiveProfileHint(browser, connection, input.profileId);
        if (connection.type === 'ego-lite' && resolvedProfile === undefined && this.control.resolveEgoTarget !== undefined) {
          resolvedProfile = (await this.control.resolveEgoTarget(browser, this.readContext(input.profileId, selectedProfileId), signal)).effectiveProfileId;
        }
        try {
          const tabs = await this.control.tabs(browser, signal, this.requestContext(ctx, input.profileId, selectedProfileId, resolvedProfile));
          if (connection.type === 'ego-lite') {
            resolvedProfile = tabs.find((tab) => tab.profileId !== undefined)?.profileId ?? resolvedProfile;
          }
          dropped = this.reconcileSelection(browser, status.generation, tabs, resolvedProfile) === 'dropped';
        } catch (error) {
          this.clearSelectionsForBrowser(browser);
          return this.error(error);
        }
        return this.json({ ...status, selectedTab: this.selectionFor(browser, resolvedProfile) ?? null, ...(dropped ? { selection: selectionDropped } : {}) });
      }
      if (input.action === 'disconnect') {
        const status = await this.control.disconnect(browser, signal);
        this.clearSelectionsForBrowser(browser);
        return this.json(status);
      }
      return this.json(await (input.action === 'check' ? this.control.check(browser, signal, this.requestContext(ctx)) : this.control.status(browser)));
    } catch (error) { return this.error(error); }
  }

  async tabs(input: BrowserTabsInput, signal?: AbortSignal, ctx?: ExecutableToolContext): Promise<ExecutableToolResult> {
    try {
      signal?.throwIfAborted();
      const browser = await this.choose(input.browser, input.action === 'list' ? 'read' : 'operate');
      const connection = await this.store.resolve(browser);
      this.syncConnectionTarget(browser, connection);
      if (input.profileId !== undefined && connection.type !== 'ego-lite') {
        throw new BrowserError('browser.unsupported', `Browser connection "${browser}" (${connection.type}) does not support Ego Lite profileId selection`);
      }
      if ((connection.type === 'ego-lite' || connection.type === 'webbridge-command') && (input.action === 'window' || input.action === 'frame')) {
        throw new BrowserError('browser.unsupported', connection.type === 'ego-lite' ? 'The Ego Lite Page API has no window or frame method' : 'The WebBridge command connection has no window or frame method');
      }
      const selectedProfileId = this.selectedProfileFor(browser, connection);
      const resolvedTarget = connection.type === 'ego-lite' && this.control.resolveEgoTarget !== undefined
        ? await this.control.resolveEgoTarget(browser, this.readContext(input.profileId, selectedProfileId), signal)
        : undefined;
      const effectiveProfile = resolvedTarget !== undefined
        ? resolvedTarget.effectiveProfileId
        : this.effectiveProfileHint(browser, connection, input.profileId);
      const targetGeneration = resolvedTarget?.generation;
      const requestContext = this.requestContext(ctx, input.profileId, selectedProfileId, effectiveProfile, targetGeneration);
      if (input.action === 'list') {
        const status = await this.control.status(browser);
        const tabs = await this.control.tabs(browser, signal, requestContext);
        const resolvedProfile = connection.type === 'ego-lite'
          ? (tabs.find((tab) => tab.profileId !== undefined)?.profileId ?? effectiveProfile)
          : undefined;
        const dropped = this.reconcileSelection(browser, status.generation, tabs, resolvedProfile) === 'dropped';
        return this.json({
          browser,
          ...(resolvedProfile !== undefined ? { profileId: resolvedProfile } : {}),
          status,
          selected: this.selectionFor(browser, resolvedProfile) ?? null,
          tabs,
          ...(dropped ? { selection: selectionDropped } : {}),
        });
      }
      const caller = { sessionId: this.session.sessionId, agentId: this.agent.agentId };
      if (input.action === 'select' || input.action === 'close') {
        const tabs = await this.control.tabs(browser, signal, requestContext);
        const matched = tabs.find((tab) => tab.targetId === input.target);
        if (matched === undefined) throw new BrowserError('browser.target', 'Use a current targetId from BrowserTabs list, not a positional tab number or label');
        const resolvedProfile = connection.type === 'ego-lite' ? (matched.profileId ?? effectiveProfile) : undefined;
        const current = this.selectionFor(browser, resolvedProfile);
        if (input.action === 'close' && current !== undefined && current.tab === input.target) {
          if (
            (current.spaceId !== undefined && matched.spaceId !== undefined && matched.spaceId !== current.spaceId)
            || (current.pageInstance !== undefined && matched.pageInstance !== undefined && matched.pageInstance !== current.pageInstance)
            || (targetGeneration !== undefined && current.generation !== targetGeneration)
          ) {
            this.selections.delete(this.selectionKey(browser, resolvedProfile));
            throw new BrowserError('browser.target', 'Selected tab changed page instance or space; list and select the tab again before closing');
          }
        }
        const boundSpaceId = input.action === 'close' && current?.tab === input.target
          ? (current.spaceId ?? matched.spaceId)
          : matched.spaceId;
        const boundPageInstance = input.action === 'close' && current?.tab === input.target
          ? (current.pageInstance ?? matched.pageInstance)
          : matched.pageInstance;
        const result = await this.control.invoke({
          browser,
          caller,
          requestContext: this.requestContext(ctx, input.profileId, selectedProfileId, resolvedProfile, targetGeneration),
          ...(input.profileId !== undefined ? { profileId: input.profileId } : {}),
          ...(selectedProfileId !== undefined ? { selectedProfileId } : {}),
          ...(resolvedProfile !== undefined ? { resolvedProfileId: resolvedProfile } : {}),
          ...(boundSpaceId !== undefined ? { spaceId: boundSpaceId } : {}),
          ...(boundPageInstance !== undefined ? { pageInstance: boundPageInstance } : {}),
          ...(targetGeneration !== undefined ? { generation: targetGeneration } : {}),
          tool: input.action === 'select' ? 'agent_browser_tab_switch' : 'agent_browser_tab_close',
          args: { tab: input.target },
        }, signal);
        const data = browserResponse(result.result);
        if (data.success === true) {
          const finalProfile = connection.type === 'ego-lite' ? (result.profileId ?? resolvedProfile) : undefined;
          const selKey = this.selectionKey(browser, finalProfile);
          if (input.action === 'select') {
            this.selections.set(selKey, {
              tab: input.target,
              generation: result.generation,
              ...(finalProfile !== undefined ? { profileId: finalProfile } : {}),
              ...(result.spaceId !== undefined || matched.spaceId !== undefined ? { spaceId: result.spaceId ?? matched.spaceId } : {}),
              ...(result.pageInstance !== undefined || matched.pageInstance !== undefined ? { pageInstance: result.pageInstance ?? matched.pageInstance } : {}),
            });
          } else if (current?.tab === input.target) {
            this.selections.delete(this.selectionKey(browser, resolvedProfile));
          }
        }
        return await this.output(result);
      }
      if (input.action === 'open' || input.action === 'window') {
        const args = input.action === 'open' ? { url: input.url, label: input.label } : {};
        validateBrowserValues(args);
        const result = await this.control.invoke({
          browser,
          caller,
          requestContext,
          ...(input.profileId !== undefined ? { profileId: input.profileId } : {}),
          ...(selectedProfileId !== undefined ? { selectedProfileId } : {}),
          ...(effectiveProfile !== undefined ? { resolvedProfileId: effectiveProfile } : {}),
          ...(targetGeneration !== undefined ? { generation: targetGeneration } : {}),
          tool: input.action === 'open' ? 'agent_browser_tab_new' : 'agent_browser_window_new',
          args,
        }, signal);
        const response = browserResponse(result.result);
        if (response.success === true && result.tab !== undefined) {
          const finalProfile = connection.type === 'ego-lite' ? (result.profileId ?? effectiveProfile) : undefined;
          this.selections.set(this.selectionKey(browser, finalProfile), {
            tab: result.tab,
            generation: result.generation,
            owned: true,
            ...(finalProfile !== undefined ? { profileId: finalProfile } : {}),
            ...(result.spaceId !== undefined ? { spaceId: result.spaceId } : {}),
            ...(result.pageInstance !== undefined ? { pageInstance: result.pageInstance } : {}),
          });
        }
        return await this.output(result);
      }
      const current = this.selectionFor(browser, effectiveProfile);
      if (current === undefined) throw new BrowserError('browser.target', 'Select or open a tab before choosing a frame');
      validateBrowserValues({ frame: input.frame });
      const result = await this.control.invoke({ browser, caller, requestContext, tab: current.tab, generation: current.generation,
        tool: input.frame === 'main' ? 'agent_browser_frame_main' : 'agent_browser_frame_switch', args: input.frame === 'main' ? {} : { frame: input.frame } }, signal);
      if (browserResponse(result.result).success === true) this.selections.set(this.selectionKey(browser, effectiveProfile), { ...current, frame: input.frame, observed: false });
      return await this.output(result);
    } catch (error) { return this.error(error); }
  }

  async egoExecution(input: BrowserEgoRunInput): Promise<ToolExecution> {
    const args = BrowserEgoRunInputSchema.parse(input);
    const inspected = this.runtime.inspect();
    if (this.store === undefined) {
      if (inspected.identity.runtimeId.startsWith('ssh:')) {
        return { isError: true, output: 'Ego Lite runs on the computer where Kiki is running, not through an SSH workspace.' };
      }
      return egoRunExecution(args.script, inspected, (ctx) => this.egoRun(args, ctx.signal, ctx));
    }
    try {
      if (!this.initialized && this.defaults !== undefined) {
        this.selected = await this.defaults.ready;
        this.initialized = true;
      }
      const targetId = args.browser ?? this.selected;
      if (targetId === undefined) {
        return this.error(new BrowserError('browser.not_found', 'No browser selected. Select or pass an Ego Lite connection before running browser__ego_run.'));
      }
      const resolved = await this.store.resolve(targetId);
      if (resolved.type !== 'ego-lite') {
        return this.error(new BrowserError(
          'browser.unsupported',
          args.profileId !== undefined
            ? `Browser connection "${resolved.id}" (${resolved.type}) does not support Ego Lite profileId selection`
            : 'browser__ego_run runs on an Ego Lite connection',
        ));
      }
      if (!resolved.enabled) {
        return this.error(new BrowserError('browser.disabled', `Browser "${resolved.id}" is disabled; select another configured connection explicitly`, { details: { reason: 'connection_disabled' } }));
      }
      if (typeof this.store.list === 'function') {
        const listed = await this.store.list();
        if (listed.disabledSources?.includes(browserSourceOfConnection(resolved)) === true) {
          return this.error(new BrowserError('browser.disabled', `Browser "${resolved.id}" is disabled; select another configured connection explicitly`, { details: { reason: 'connection_disabled' } }));
        }
        if (!browserOperationAllowed(listed.allowedBrowsers, resolved.id)) {
          return this.error(new BrowserError('browser.disabled', `Browser "${resolved.id}" is not in the allowed set. List and discover stay available.`, { details: { reason: 'not_allowed' } }));
        }
      }
      const targetSshHost = resolved.sshHost?.trim() || undefined;
      if (inspected.identity.runtimeId.startsWith('ssh:') && targetSshHost === undefined) {
        return { isError: true, output: 'Ego Lite runs on the computer where Kiki is running, not through an SSH workspace.' };
      }
      this.syncConnectionTarget(resolved.id, resolved);
      const selectedProfileId = this.selectedProfileFor(resolved.id, resolved);
      const configuredProfileId = resolved.profileId?.trim() || undefined;
      const resolvedTarget = this.control?.resolveEgoTarget !== undefined
        ? await this.control.resolveEgoTarget(resolved.id, this.readContext(args.profileId, selectedProfileId))
        : undefined;
      const effectiveProfileId = resolvedTarget !== undefined
        ? resolvedTarget.effectiveProfileId
        : (args.profileId?.trim() || selectedProfileId || configuredProfileId);
      const generation = resolvedTarget !== undefined
        ? resolvedTarget.generation
        : (this.control?.status !== undefined ? (await this.control.status(resolved.id)).generation : undefined);
      const currentSelection = this.resolveActiveSelection(resolved.id, effectiveProfileId, generation);
      const pinnedTarget: PinnedEgoTarget = {
        id: resolved.id,
        sshHost: targetSshHost,
        serverName: resolved.serverName?.trim() || undefined,
        configuredProfileId: configuredProfileId ?? null,
        profileId: effectiveProfileId ?? null,
        ...(generation !== undefined ? { generation } : {}),
        spaceId: currentSelection?.spaceId ?? resolvedTarget?.boundSpaceId ?? null,
        tab: currentSelection?.tab ?? null,
        pageInstance: currentSelection?.pageInstance ?? null,
      };
      const approvalRule = toolApprovalRule('browser__ego_run', args.script, inspected, targetSshHost);
      const sessionApprovalRule = JSON.stringify([
        'browser__ego_run',
        approvalRule,
        pinnedTarget.id,
        pinnedTarget.sshHost ?? '',
        pinnedTarget.serverName ?? '',
        pinnedTarget.profileId ?? '',
        pinnedTarget.generation ?? '',
        pinnedTarget.spaceId ?? '',
        pinnedTarget.tab ?? '',
        pinnedTarget.pageInstance ?? '',
      ]);
      return egoRunExecution(
        args.script,
        inspected,
        (ctx) => this.egoRun(args, ctx.signal, ctx, pinnedTarget),
        targetSshHost,
        sessionApprovalRule,
      );
    } catch (error) {
      return this.error(error);
    }
  }

  async egoRun(
    input: BrowserEgoRunInput,
    signal?: AbortSignal,
    ctx?: ExecutableToolContext,
    pinnedTarget?: PinnedEgoTarget,
  ): Promise<ExecutableToolResult> {
    try {
      signal?.throwIfAborted();
      const browser = await this.choose(input.browser ?? pinnedTarget?.id, 'operate');
      const connection = await this.store.resolve(browser);
      this.syncConnectionTarget(browser, connection);
      if (connection.type !== 'ego-lite') {
        throw new BrowserError(
          'browser.unsupported',
          input.profileId !== undefined
            ? `Browser connection "${browser}" (${connection.type}) does not support Ego Lite profileId selection`
            : 'browser__ego_run runs on an Ego Lite connection',
        );
      }
      const actualSshHost = connection.sshHost?.trim() || undefined;
      const actualServerName = connection.serverName?.trim() || undefined;
      const actualConfiguredProfileId = connection.profileId?.trim() || undefined;
      const selectedProfileId = this.selectedProfileFor(browser, connection);
      const pinnedResolvedHint = pinnedTarget !== undefined
        && input.profileId === undefined
        && selectedProfileId === undefined
        && actualConfiguredProfileId === undefined
        && typeof pinnedTarget.profileId === 'string'
        ? pinnedTarget.profileId
        : undefined;
      const resolvedTarget = this.control?.resolveEgoTarget !== undefined
        ? await this.control.resolveEgoTarget(
            browser,
            this.readContext(input.profileId, selectedProfileId, pinnedResolvedHint),
            signal,
            pinnedTarget !== undefined ? { skipProfileProbe: true } : undefined,
          )
        : undefined;
      const liveEffectiveProfileId = resolvedTarget !== undefined
        ? resolvedTarget.effectiveProfileId
        : (input.profileId?.trim() || selectedProfileId || actualConfiguredProfileId);
      const liveGeneration = resolvedTarget !== undefined
        ? resolvedTarget.generation
        : (this.control?.status !== undefined ? (await this.control.status(browser)).generation : undefined);
      const liveSelection = this.resolveActiveSelection(browser, liveEffectiveProfileId, liveGeneration);
      const liveSpaceId = liveSelection?.spaceId ?? resolvedTarget?.boundSpaceId ?? null;
      if (pinnedTarget !== undefined) {
        const pinnedSshHost = pinnedTarget.sshHost?.trim() || undefined;
        const pinnedServerName = pinnedTarget.serverName?.trim() || undefined;
        if (
          connection.id !== pinnedTarget.id
          || actualSshHost !== pinnedSshHost
          || actualServerName !== pinnedServerName
          || (pinnedTarget.configuredProfileId !== undefined && (actualConfiguredProfileId ?? null) !== pinnedTarget.configuredProfileId)
          || (pinnedTarget.profileId !== undefined && (liveEffectiveProfileId ?? null) !== pinnedTarget.profileId)
          || (pinnedTarget.generation !== undefined && liveGeneration !== undefined && liveGeneration !== pinnedTarget.generation)
          || (pinnedTarget.tab !== undefined && (liveSelection?.tab ?? null) !== pinnedTarget.tab)
          || (pinnedTarget.pageInstance !== undefined && (liveSelection?.pageInstance ?? null) !== pinnedTarget.pageInstance)
          || (pinnedTarget.spaceId !== undefined && liveSpaceId !== pinnedTarget.spaceId)
        ) {
          throw new BrowserError('browser.requires_action', 'Ego Lite connection target changed after approval; retry the call to re-approve against the updated target.');
        }
      }
      const expectedTarget: BrowserExpectedTarget | undefined = pinnedTarget === undefined
        ? undefined
        : (({ id: _id, ...rest }) => rest)(pinnedTarget);
      const caller = { sessionId: this.session.sessionId, agentId: this.agent.agentId };
      const args = input.timeoutMs === undefined ? { script: input.script } : { script: input.script, timeoutMs: input.timeoutMs };
      const boundTab = pinnedTarget !== undefined
        ? (typeof pinnedTarget.tab === 'string' ? pinnedTarget.tab : undefined)
        : liveSelection?.tab;
      const boundSpaceId = pinnedTarget !== undefined
        ? (typeof pinnedTarget.spaceId === 'string' ? pinnedTarget.spaceId : undefined)
        : (liveSelection?.spaceId ?? resolvedTarget?.boundSpaceId);
      const boundPageInstance = pinnedTarget !== undefined
        ? (typeof pinnedTarget.pageInstance === 'string' ? pinnedTarget.pageInstance : undefined)
        : liveSelection?.pageInstance;
      const boundGeneration = pinnedTarget?.generation ?? liveSelection?.generation;
      const result = await this.control.invoke({
        browser,
        caller,
        requestContext: this.requestContext(ctx, input.profileId, selectedProfileId, liveEffectiveProfileId),
        tool: 'browser__ego_run',
        args,
        ...(input.profileId !== undefined ? { profileId: input.profileId } : {}),
        ...(selectedProfileId !== undefined ? { selectedProfileId } : {}),
        ...(liveEffectiveProfileId !== undefined ? { resolvedProfileId: liveEffectiveProfileId } : {}),
        ...(boundTab !== undefined ? { tab: boundTab } : {}),
        ...(boundSpaceId !== undefined ? { spaceId: boundSpaceId } : {}),
        ...(boundPageInstance !== undefined ? { pageInstance: boundPageInstance } : {}),
        ...(boundGeneration !== undefined ? { generation: boundGeneration } : {}),
        expectedTarget,
      }, signal);
      return await this.output(result, ctx);
    } catch (error) { return this.error(error); }
  }

  private async unsavedEgo(action: BrowserConnectionsInput['action'], signal?: AbortSignal): Promise<ExecutableToolResult | undefined> {
    try {
      await this.store.resolve(EGO_LITE_CONNECTION_ID);
      return undefined;
    } catch (error) {
      if (!(error instanceof BrowserError) || error.code !== 'browser.not_found') throw error;
    }
    if (action === 'profiles') {
      if (this.control.probeDiscoveredProfiles !== undefined) {
        return this.json(await this.control.probeDiscoveredProfiles(signal));
      }
      return this.json({ browser: EGO_LITE_CONNECTION_ID, executionHost: 'local', profiles: [], discovery: 'unsupported' });
    }
    if (action === 'status') {
      const found = await this.control.discover();
      const row = found.find((item) => item.id === EGO_LITE_CONNECTION_ID);
      if (row === undefined) throw new BrowserError('browser.not_found', `Unknown browser connection "${EGO_LITE_CONNECTION_ID}"`);
      return this.json({ ...row.status, selectedBrowser: this.selected });
    }
    if (action === 'check') return this.json(await this.control.probeDiscovered(false, signal));
    const status = await this.control.probeDiscovered(true, signal);
    if (status.state === 'ready' || status.state === 'running') {
      this.selected = EGO_LITE_CONNECTION_ID;
      this.initialized = true;
    }
    return this.json({ ...status, selectedBrowser: this.selected });
  }

  private async choose(explicit: string | undefined, intent: 'read' | 'operate'): Promise<string> {
    if (!this.initialized) { this.selected = await this.defaults.ready; this.initialized = true; }
    const listed = await this.store.list();
    const fallback = this.selected !== undefined && browserOperationAllowed(listed.allowedBrowsers, this.selected) ? this.selected : undefined;
    const browser = explicit ?? (intent === 'operate' ? fallback : this.selected);
    if (browser === undefined) throw new BrowserError('browser.not_found', `No browser selected. List and discover stay available. Connections: ${JSON.stringify(listed.connections.map((connection) => ({ id: connection.id, type: connection.type, enabled: connection.enabled, allowed: browserOperationAllowed(listed.allowedBrowsers, connection.id) })))}`);
    const connection = await this.store.resolve(browser);
    if (intent === 'read') return browser;
    const sourceDisabled = listed.disabledSources?.includes(browserSourceOfConnection(connection)) === true;
    if (!connection.enabled || sourceDisabled) throw new BrowserError('browser.disabled', `Browser "${browser}" is disabled; select another configured connection explicitly`, { details: { reason: 'connection_disabled' } });
    if (!browserOperationAllowed(listed.allowedBrowsers, browser)) throw new BrowserError('browser.disabled', `Browser "${browser}" is not in the allowed set. List and discover stay available.`, { details: { reason: 'not_allowed' } });
    return browser;
  }

  private reconcileSelection(
    browser: string,
    generation: number,
    tabs: readonly Pick<BrowserTab, 'targetId' | 'spaceId' | 'pageInstance' | 'profileId'>[],
    profileId?: string,
  ): 'absent' | 'kept' | 'dropped' {
    const key = this.selectionKey(browser, profileId);
    const current = this.selections.get(key);
    if (current === undefined) return 'absent';
    const matched = tabs.find((tab) => tab.targetId === current.tab);
    if (matched === undefined) {
      this.selections.delete(key);
      return 'dropped';
    }
    if (current.spaceId !== undefined && matched.spaceId !== undefined && matched.spaceId !== current.spaceId) {
      this.selections.delete(key);
      return 'dropped';
    }
    if (current.pageInstance !== undefined && matched.pageInstance !== undefined && matched.pageInstance !== current.pageInstance) {
      this.selections.delete(key);
      return 'dropped';
    }
    if (current.generation !== generation) {
      if (current.spaceId !== undefined || current.pageInstance !== undefined) {
        this.selections.delete(key);
        return 'dropped';
      }
      this.selections.set(key, { tab: current.tab, generation, ...(current.owned === true ? { owned: true } : {}) });
    } else if (
      (current.spaceId === undefined && matched.spaceId !== undefined)
      || (current.pageInstance === undefined && matched.pageInstance !== undefined)
      || (current.profileId === undefined && matched.profileId !== undefined)
    ) {
      this.selections.set(key, {
        ...current,
        ...(matched.spaceId !== undefined ? { spaceId: matched.spaceId } : {}),
        ...(matched.pageInstance !== undefined ? { pageInstance: matched.pageInstance } : {}),
        ...(matched.profileId !== undefined ? { profileId: matched.profileId } : {}),
      });
    }
    return 'kept';
  }

  private modelName(name: string): string { return `browser__${name}`; }

  private register(tool: MCPToolDefinition): void {
    const name = this.modelName(tool.name);
    if (this.registrations.has(name)) return;
    if (this.registry.resolve(name) !== undefined) throw new BrowserError('browser.invalid', `Browser tool name collision: ${name}`);
    const registration = this.registry.register({ name,
      foregroundPolicy: 'bounded_io',
      description: `${tool.description}\nIn Kiki, browser and browserTab use this agent's explicit connection and tab selection.${tool.name === 'codex_browser_js' ? ' With a selected tab, kikiTab is bound through the official cua.getTab API. Use that binding and the official documentation; this is not a JavaScript sandbox or an agent-browser command.' : ''} A timeout does not confirm the action; check the execution state before continuing.`,
      parameters: projectBrowserToolSchema(tool),
      resolveExecution: async (raw: unknown): Promise<ToolExecution> => {
        try {
          if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new BrowserError('browser.invalid', 'Expected typed browser tool arguments');
          const input = raw as Record<string, unknown>;
          const { browser: requested, browserTab: requestedTab, ...args } = input;
          const browser = await this.choose(typeof requested === 'string' ? requested : undefined, 'operate');
          const loaded = this.loadedTool(browser, tool.name);
          const provider = loaded.backend;
          const jsTool = /^codex_browser_js(?:_reset)?$/.test(tool.name);
          if (provider === 'agent-browser' && tool.name.startsWith('codex_') || provider === 'official-cua-repl' && !jsTool || provider === 'codex-browser-bridge' && (!tool.name.startsWith('codex_') || jsTool)) {
            throw new BrowserError('browser.unsupported', 'Load the typed tools for the selected browser provider; agent-browser, the official runtime, and codex-browser-bridge are not interchangeable');
          }
          if (provider === 'agent-browser') validateBrowserValues(args);
          else if (tool.name !== 'codex_browser_js') {
            for (const key of Object.keys(args)) if (BROWSER_OWNED_FIELDS.has(key)) throw new BrowserError('browser.invalid', `Browser identity field "${key}" is managed by Kiki`);
          }
          const selection = this.selections.get(browser);
          const properties = schemaProperties(loaded.tool.inputSchema);
          const claim = tool.name === 'codex_claim_tab';
          const tabScoped = provider === 'codex-browser-bridge' && !claim && properties !== undefined && 'tab_id' in properties;
          const tab = tool.name === 'codex_browser_js_reset' || claim ? undefined : typeof requestedTab === 'string' ? requestedTab : selection?.tab;
          if (tabScoped && tab === undefined) throw new BrowserError('browser.target', 'Select or open a tab with BrowserTabs before reading or operating');
          if (tabScoped && 'tab_id' in args && args['tab_id'] !== undefined && args['tab_id'] !== tab) throw new BrowserError('browser.target', 'The bridge tab is the selected Kiki tab, not a different caller-supplied id');
          const forwarded = tabScoped ? Object.fromEntries(Object.entries(args).filter(([key]) => key !== 'tab_id')) : args;
          if (provider === 'official-cua-repl' || provider === 'codex-browser-bridge') {
            const status = await this.control.status(browser);
            return { approvalRule: name, accesses: ToolAccesses.all(), execute: async (ctx) => {
              try {
                ctx.signal.throwIfAborted();
                this.loadedTool(browser, tool.name);
                const result = await this.control.invoke({ browser, caller: { sessionId: this.session.sessionId, agentId: this.agent.agentId },
                  requestContext: this.requestContext(ctx), assertToolAllowed: () => { this.loadedTool(browser, tool.name); }, tool: tool.name, args: forwarded, tab, generation: selection?.generation ?? status.generation }, ctx.signal);
                return await this.output(result, ctx);
              } catch (error) { return this.error(error); }
            } };
          }
          if (tab === undefined) throw new BrowserError('browser.target', 'Select or open a tab with BrowserTabs before reading or operating');
          const status = await this.control.status(browser);
          const bound = selection?.tab === tab ? selection : { tab, generation: status.generation };
          const elementRef = bound.observed ? undefined : elementRefArgument(args);
          if (elementRef !== undefined) {
            throw new BrowserError('browser.target', `Argument "${elementRef.path}" has the value "${elementRef.value}", which is read as an element reference, and no snapshot has been read in this browser/tab/frame. Read a snapshot first; after that, element references and literal values of this form are both accepted`);
          }
          const prepared = await this.prepareFiles(tool.name, args);
          return { approvalRule: name, accesses: prepared.accesses, execute: async (ctx) => {
            try {
              ctx.signal.throwIfAborted();
              await prepared.verify();
              this.loadedTool(browser, tool.name);
              const result = await this.control.invoke({ browser, caller: { sessionId: this.session.sessionId, agentId: this.agent.agentId },
                requestContext: this.requestContext(ctx), assertToolAllowed: () => { this.loadedTool(browser, tool.name); }, tool: tool.name, args: prepared.args, tab, frame: bound.frame, generation: bound.generation }, ctx.signal);
              const ok = browserResponse(result.result).success === true;
              this.selections.set(browser, { ...bound, observed: ok && tool.name === 'agent_browser_snapshot' ? true : bound.observed });
              const captureKey = JSON.stringify([browser, tab, bound.frame, bound.generation]);
              if (ok && /^agent_browser_record_(?:start|restart)$/.test(tool.name) && prepared.outputPath !== undefined) this.recordings.set(captureKey, prepared.outputPath);
              const expectedPath = tool.name === 'agent_browser_record_stop' ? this.recordings.get(captureKey) : prepared.outputPath;
              const output = await this.output(result, ctx, expectedPath);
              if (ok && tool.name === 'agent_browser_record_stop') this.recordings.delete(captureKey);
              return output;
            } catch (error) { return this.error(error); }
          } };
        } catch (error) { return { isError: true, output: error instanceof Error ? error.message : String(error) }; }
      } }, { source: 'builtin', disclosure: 'deferred' });
    this.registrations.set(name, this._register(registration));
  }

  private async prepareFiles(tool: string, original: Record<string, unknown>) {
    const args = { ...original };
    const artifactExtension = tool === 'agent_browser_screenshot' ? (args['format'] === 'jpeg' ? '.jpg' : '.png')
      : /agent_browser_(?:network_har|trace|profiler)_stop$/.test(tool) ? '.json' : undefined;
    if (artifactExtension !== undefined && args['path'] === undefined) {
      const runtime = await prepareToolRuntime(this.runtime, 'local');
      args['path'] = runtime.path.join(this.session.sessionDir, `${tool}-${randomUUID()}${artifactExtension}`);
    }
    const paths: { key: string; value: string; operation: 'read' | 'write'; index?: number }[] = [];
    if (tool === 'agent_browser_upload' && Array.isArray(args['files'])) {
      args['files'] = [...args['files']];
      for (const [index, value] of (args['files'] as unknown[]).entries()) if (typeof value === 'string') paths.push({ key: 'files', value, operation: 'read', index });
    }
    for (const key of ['path', 'baseline', 'output']) {
      const value = args[key];
      if (typeof value === 'string') paths.push({ key, value, operation: key === 'baseline' || /state_load/.test(tool) ? 'read' : 'write' });
    }
    if (paths.length === 0) return { args, accesses: ToolAccesses.all(), outputPath: undefined, verify: async () => undefined };
    const runtime = await prepareToolRuntime(this.runtime, 'local');
    if (runtime.fs === undefined) throw new BrowserError('browser.invalid', 'Browser files require the Kiki service host filesystem');
    const view = new RuntimeWorkspaceView(runtime, inspectAgentWorkspaceRoots(this.runtime, this.workspace));
    const workspace: WorkspaceConfig = { workspaceDir: view.workDir, additionalDirs: view.additionalDirs };
    const env = { _serviceBrand: undefined, ...runtime.environment, ready: Promise.resolve() };
    const accesses: ToolFileAccess[] = [];
    const admitted: { original: string; path: string; operation: 'read' | 'write' }[] = [];
    for (const path of paths) {
      if (!runtime.path.isAbsolute(path.value)) throw new BrowserError('browser.invalid', 'Browser file paths must be absolute paths on the Kiki service host, not GUI/SSH paths');
      const result = await resolveRealPathAccess(path.value, { env, workspace, operation: path.operation }, runtime.fs);
      admitted.push({ original: path.value, path: result.path, operation: path.operation });
      accesses.push({ kind: 'file', operation: path.operation, path: result.path, implicitExternal: result.implicitExternal });
      if (path.index !== undefined) (args[path.key] as string[])[path.index] = result.path;
      else args[path.key] = result.path;
    }
    return { args, accesses: [...ToolAccesses.all(), ...accesses], outputPath: typeof args['path'] === 'string' && paths.some((item) => item.key === 'path' && item.operation === 'write') ? args['path'] : undefined,
      verify: async () => {
        const current = await prepareToolRuntime(this.runtime, 'local');
        if (current.identity.generation !== runtime.identity.generation || current.fs === undefined) throw new BrowserError('browser.invalid', 'File runtime changed before browser execution');
        for (const path of admitted) if (await resolveRealPathAccessPath(path.original, { env, workspace, operation: path.operation }, current.fs) !== path.path) throw new BrowserError('browser.invalid', 'File path changed after permission evaluation');
      } };
  }

  private async output(result: BrowserInvocationResult, ctx?: ExecutableToolContext, expectedPath?: string): Promise<ExecutableToolResult> {
    const converted = await mcpResultToExecutableOutput(result.result, 'Browser', { attachmentStore: this.media, preserveStructuredContent: true });
    const provenance = JSON.stringify({
      browser: result.browser,
      executionHost: result.executionHost,
      runtimeSession: result.runtimeSession,
      generation: result.generation,
      targetId: result.tab,
      frame: result.frame,
      ...(result.profileId !== undefined ? { profileId: result.profileId } : {}),
      ...(result.spaceId !== undefined ? { spaceId: result.spaceId } : {}),
      ...(result.pageInstance !== undefined ? { pageInstance: result.pageInstance } : {}),
    });
    const parts = typeof converted.output === 'string' ? [{ type: 'text' as const, text: converted.output }] : [...converted.output];
    parts.unshift({ type: 'text', text: `Browser provenance: ${provenance}` });
    const path = browserResponse(result.result).data?.['path'];
    const shots = browserResponse(result.result).data?.['shots'];
    if (ctx !== undefined && Array.isArray(shots) && shots.length > 0 && !converted.isError) {
      const runtime = await prepareToolRuntime(this.runtime, 'local');
      if (runtime.fs !== undefined) {
        for (const shot of shots) {
          if (typeof shot !== 'string' || shot === '') continue;
          const stat = await runtime.fs.stat(shot).catch(() => undefined);
          if (stat === undefined || !stat.isFile) continue;
          if (stat.size > 20 * 1024 * 1024) {
            parts.push({ type: 'text', text: 'File remains on the indicated execution host; automatic attachment is limited to 20 MiB. Use the existing file channel to retrieve it.' });
            continue;
          }
          const bytes = await runtime.fs.readBytes(shot);
          const fileId = `browser-${createHash('sha256').update(`${provenance}:${ctx.toolCallId}:${shot}`).digest('hex')}`;
          await this.media.materialize({ fileId, size: bytes.byteLength, name: runtime.path.basename(shot), mimeType: 'application/octet-stream', stream: () => Readable.from([bytes]) });
          parts.push({ type: 'text', text: `Browser file (${provenance}): [${runtime.path.basename(shot)}](${buildDaemonFileUrl(fileId)})` });
        }
      }
    }
    if (ctx !== undefined && expectedPath !== undefined && typeof path === 'string' && path === expectedPath && !converted.isError) {
      const runtime = await prepareToolRuntime(this.runtime, 'local');
      const stat = await runtime.fs!.stat(path);
      if (stat.isFile && stat.size <= 20 * 1024 * 1024) {
        const bytes = await runtime.fs!.readBytes(path);
        const fileId = `browser-${createHash('sha256').update(`${provenance}:${ctx.toolCallId}:${path}`).digest('hex')}`;
        await this.media.materialize({ fileId, size: bytes.byteLength, name: runtime.path.basename(path), mimeType: 'application/octet-stream', stream: () => Readable.from([bytes]) });
        parts.push({ type: 'text', text: `Browser file (${provenance}): [${runtime.path.basename(path)}](${buildDaemonFileUrl(fileId)})` });
      } else parts.push({ type: 'text', text: 'File remains on the indicated execution host; automatic attachment is limited to 20 MiB. Use the existing file channel to retrieve it.' });
    }
    return { ...converted, output: parts };
  }

  private json(value: unknown): ExecutableToolResult { return { output: JSON.stringify(value, null, 2) }; }
  private error(error: unknown): ExecutableToolErrorResult {
    if (error instanceof BrowserError && error.details !== undefined) {
      const reason = typeof error.details['reason'] === 'string' ? error.details['reason'] : undefined;
      if (
        Array.isArray(error.details['profiles'])
        || reason === 'profile_not_found'
        || reason === 'profile_ambiguous'
        || reason === 'profile_mismatch'
        || reason === 'profile_unverified'
        || reason === 'space_changed'
        || reason === 'page_instance_mismatch'
      ) {
        return {
          isError: true,
          output: `${error.message}\n${JSON.stringify({ code: error.code, ...error.details }, null, 2)}`,
        };
      }
    }
    return { isError: true, output: error instanceof Error ? error.message : String(error) };
  }
}

function schemaProperties(schema: unknown): Record<string, unknown> | undefined {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return undefined;
  const properties = (schema as Record<string, unknown>)['properties'];
  return properties !== null && typeof properties === 'object' && !Array.isArray(properties) ? properties as Record<string, unknown> : undefined;
}

function elementRefArgument(args: Readonly<Record<string, unknown>>): { readonly path: string; readonly value: string } | undefined {
  const find = (value: unknown, path: string): { readonly path: string; readonly value: string } | undefined => {
    if (typeof value === 'string') return /^@?e\d+$/.test(value) ? { path, value } : undefined;
    if (value === null || typeof value !== 'object') return undefined;
    for (const [key, child] of Object.entries(value)) {
      const found = find(child, Array.isArray(value) ? `${path}[${key}]` : `${path}.${key}`);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  for (const [key, value] of Object.entries(args)) {
    const found = find(value, key);
    if (found !== undefined) return found;
  }
  return undefined;
}
registerScopedService(LifecycleScope.Agent, IAgentBrowserService, AgentBrowserService, ScopeActivation.OnDemand, 'browser');

export interface IBrowserConnectionsTool extends AgentTool<BrowserConnectionsInput> { readonly _serviceBrand: undefined }
export const IBrowserConnectionsTool = createDecorator<IBrowserConnectionsTool>('browserConnectionsTool');
export class BrowserConnectionsTool implements IBrowserConnectionsTool {
  declare readonly _serviceBrand: undefined;
  readonly name = 'BrowserConnections';
  readonly foregroundPolicy = 'bounded_io' as const;
  readonly description = 'Discover saved browser connections, available Ego Lite profiles (action "profiles", read-only without connecting or creating a space), and an installed Ego Lite CLI. Check, select (including an explicit Ego Lite profileId), or connect one explicitly, inspect its real execution state, or disconnect it. A check does not replay a timed-out command or stop the browser. Connecting after that check reattaches when the browser is still running: the command is not replayed and a replacement browser is not opened. A selected tab that is no longer listed is cleared and is not replaced by another tab. Loading groups or tools registers those typed operations. When SelectTools is available, the next step announces them, SelectTools loads an exact registered name, and the schema arrives on the following step; until that selection they stay off the top-level tool list. When SelectTools is unavailable, a registered name joins the top-level tool list the next time that list is built for a user turn. Omitted browser uses only this agent\'s selected connection or the new-session default; never a guessed ready browser.';
  readonly parameters = toInputJsonSchema(BrowserConnectionsInputSchema);
  constructor(@IAgentBrowserService private readonly browser: IAgentBrowserService) {}
  resolveExecution(input: BrowserConnectionsInput): ToolExecution {
    const args = BrowserConnectionsInputSchema.parse(input);
    return { approvalRule: this.name, accesses: ['list', 'profiles', 'status', 'tools', 'select'].includes(args.action) ? ToolAccesses.none() : ToolAccesses.all(), execute: (ctx) => this.browser.connections(args, ctx.signal, ctx) };
  }
}
export interface IBrowserTabsTool extends AgentTool<BrowserTabsInput> { readonly _serviceBrand: undefined }
export const IBrowserTabsTool = createDecorator<IBrowserTabsTool>('browserTabsTool');
export class BrowserTabsTool implements IBrowserTabsTool {
  declare readonly _serviceBrand: undefined;
  readonly name = 'BrowserTabs';
  readonly foregroundPolicy = 'bounded_io' as const;
  readonly description = 'List, open, explicitly select or close tabs in a selected browser connection. Targets are exact identities returned by this provider (CDP targetIds or official extension tab ids), not tab indexes. Window and frame operations require provider support. It never follows the user\'s foreground tab. Read a fresh snapshot after changing tab/frame or reconnecting.';
  readonly parameters = toInputJsonSchema(BrowserTabsInputSchema);
  constructor(@IAgentBrowserService private readonly browser: IAgentBrowserService) {}
  resolveExecution(input: BrowserTabsInput): ToolExecution {
    const args = BrowserTabsInputSchema.parse(input);
    return { approvalRule: this.name, accesses: args.action === 'list' ? ToolAccesses.none() : ToolAccesses.all(), execute: (ctx) => this.browser.tabs(args, ctx.signal, ctx) };
  }
}
export interface IBrowserEgoRunTool extends AgentTool<BrowserEgoRunInput> { readonly _serviceBrand: undefined }
export const IBrowserEgoRunTool = createDecorator<IBrowserEgoRunTool>('browserEgoRunTool');
export class BrowserEgoRunTool implements IBrowserEgoRunTool {
  declare readonly _serviceBrand: undefined;
  readonly name = 'browser__ego_run';
  readonly foregroundPolicy = 'bounded_io' as const;
  readonly description = 'Run one script in this agent\'s Ego Lite space. `task` is already bound to that space. `shotDir` is an absolute directory for this call; write a file such as `page.screenshot({ path: shotDir + \'/shot.png\' })`. A screenshot counts only when the script writes a png or jpeg there. Omitting `path` leaves the file in the system temp directory, and that file is not attached. Print `page.snapshot()` when the next step needs refs. Kiki does not install Ego Lite and does not import Chrome data.';
  readonly parameters = toInputJsonSchema(BrowserEgoRunInputSchema);
  constructor(@IAgentBrowserService private readonly browser: IAgentBrowserService) {}
  resolveExecution(input: BrowserEgoRunInput): Promise<ToolExecution> {
    return this.browser.egoExecution(BrowserEgoRunInputSchema.parse(input));
  }
}
registerAgentToolService(IBrowserConnectionsTool, BrowserConnectionsTool, { name: 'BrowserConnections', source: 'builtin', domain: 'browser', when: browserCapabilityWhen });
registerAgentToolService(IBrowserTabsTool, BrowserTabsTool, { name: 'BrowserTabs', source: 'builtin', domain: 'browser', when: browserCapabilityWhen });
registerAgentToolService(IBrowserEgoRunTool, BrowserEgoRunTool, { name: 'browser__ego_run', source: 'builtin', domain: 'browser', when: browserEgoCapabilityWhen });

function browserEgoCapabilityWhen(accessor: ServicesAccessor): boolean {
  if (!browserCapabilityWhen(accessor)) return false;
  const config = present(accessor, IConfigService)?.get<BrowserConfig>(BROWSER_CONFIG_SECTION);
  const hasEnabledEgo = Object.values(config?.connections ?? {}).some((connection) => connection.type === 'ego-lite' && connection.enabled);
  return hasEnabledEgo && config?.disabledSources?.includes('ego-lite') !== true;
}

function browserCapabilityWhen(accessor: ServicesAccessor): boolean {
  const flags = accessor.get(IFlagService);
  const flagEnabled = flags.enabled(NATIVE_BROWSER_FLAG_ID);
  const policy = present(accessor, IOptionalCapabilityPolicy);
  if (policy === undefined) return flagEnabled;
  const session = present(accessor, ISessionContext);
  if (session === undefined) return flagEnabled;
  if (!flagEnabled && flags.explain?.(NATIVE_BROWSER_FLAG_ID)?.source !== 'default') return false;
  const agent = present(accessor, IAgentScopeContext);
  return policy.admit('browser', { sessionId: session.sessionId, workspaceId: session.workspaceId, agentId: agent?.agentId }).admitted;
}

function present<T>(accessor: ServicesAccessor, id: ServiceIdentifier<T>): T | undefined {
  const probed = accessor as ServicesAccessor & { has?: (service: ServiceIdentifier<unknown>) => boolean };
  if (typeof probed.has === 'function' && !probed.has(id)) return undefined;
  try {
    return accessor.get(id) ?? undefined;
  } catch {
    return undefined;
  }
}
