import { createDecorator, ref, type LiveRef } from '#/_base/di/instantiation';
import { Service } from '#/_base/di/service';
import type { IDisposable } from '#/_base/di/lifecycle';
import { ILogService } from '#/_base/log/log';
import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import type { StepContextReminderContribution } from '#/app/plugin/extensionSlots';
import { IPluginExtensionPortRegistryReader } from '#/app/pluginExtensionPorts/pluginExtensionPortRegistry';
import { IAgentContextInjectorService, type ContextInjectionContext } from '#/agent/contextInjector/contextInjector';
import { ContextAppendLoopEvent, ContextSpliced } from '#/agent/contextMemory/contextEvents';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import {
  PLUGIN_TOOL_CONTEXT_VERSION,
  PluginToolContextCallRejected,
  PluginToolContextTouched,
  isLegacyPluginToolName,
  pluginToolContextKey,
  type PluginToolContextTouchReason,
} from '#/agent/plugin/pluginToolContextOps';
import { IAgentStateService } from '#/agent/state/agentState';
import { IAgentToolExecutorService } from '#/agent/toolExecutor/toolExecutor';
import type { ToolDidExecuteContext } from '#/agent/toolExecutor/toolHooks';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { IAgentToolPolicyService } from '#/agent/toolPolicy/toolPolicy';
import {
  CALL_TOOL_NAME,
  IAgentToolSelectService,
  SELECT_TOOLS_TOOL_NAME,
  type ShapedToolEntry,
} from '#/agent/toolSelect/toolSelect';
import { toolSelectPendingLoadedKey } from '#/agent/toolSelect/toolSelectService';
import { IAgentProfileService } from '#/agent/profile/profile';
import { resolveAgentEffectiveTrustTier } from '#/agent/profile/trustTier';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IEventBus } from '#/app/event/eventBus';
import { IModelService } from '#/kosong/model/model';
import { IProviderService } from '#/kosong/provider/provider';
import { isUntrustedTrustTier } from '#/kosong/provider/trustTier';
import { IAgentLifecycleService } from '#/session/agentLifecycle/agentLifecycle';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { IEventDispatcher } from '#/state/eventDispatcher';

import { PLUGIN_PROMPT_SECTIONS_INJECTOR, type PluginPromptSectionsDisclosure } from './promptSectionInjection';
import {
  collectLivePositiveToolContextEvidence,
  evaluatePluginToolContextStatus,
  parseSelectToolsOutputNames,
  resolveToolOwner,
  type PluginToolContextStatus,
  type ToolOwnerResolution,
} from './toolContextEvaluator';

export { PLUGIN_PROMPT_SECTIONS_INJECTOR };
export type { PluginToolContextStatus };

export interface IAgentExtensionPortService {
  readonly _serviceBrand: undefined;
  /** Durably records positive tool-context evidence for an owner namespace (`plugin:<id>`). */
  recordOwnerTouched(ownerNamespace: string, reason: PluginToolContextTouchReason, toolNames?: readonly string[]): Promise<void>;
  /** Evaluates the current three-state (`cold | hot | unknown`) tool-context status for a plugin owner. */
  evaluateOwnerStatus(pluginId: string): PluginToolContextStatus;
}

export const IAgentExtensionPortService = createDecorator<IAgentExtensionPortService>('agentExtensionPortService');

function compareSectionKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function escapeXmlAttribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function disclosuresEqual(a: PluginPromptSectionsDisclosure, b: PluginPromptSectionsDisclosure): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    const entry = b[key];
    if (entry === undefined) return false;
    if (entry.body !== a[key]!.body || entry.hostTopology !== a[key]!.hostTopology) return false;
  }
  return true;
}

export class AgentExtensionPortService extends Service implements IAgentExtensionPortService {
  declare readonly _serviceBrand: undefined;
  private readonly reminders = new Map<string, { readonly contribution: StepContextReminderContribution; readonly registration: IDisposable }>();
  private rearmPending = false;
  private readonly pendingRearmKeys = new Set<string>();
  private readonly executedTools = new Set<string>();
  private readonly calledToolCalls = new Map<string, string>();
  private readonly rejectedToolCallIds = new Set<string>();
  private readonly observedToolOwners = new Map<string, ToolOwnerResolution>();
  private readonly unconfirmedTouches = new Map<string, { readonly reason: PluginToolContextTouchReason; readonly toolNames: Set<string> }>();
  private readonly pendingCommits = new Map<string, Promise<void>>();
  private toolExecutorHook?: IDisposable;

  constructor(
    @IPluginExtensionPortRegistryReader private readonly extensions: IPluginExtensionPortRegistryReader,
    @IAgentContextInjectorService private readonly injector: IAgentContextInjectorService,
    @IAgentScopeContext private readonly agent: IAgentScopeContext,
    @ISessionContext private readonly session: ISessionContext,
    @IAgentProfileService private readonly profile: IAgentProfileService,
    @ISessionMetadata private readonly sessionMetadata: ISessionMetadata,
    @IModelService private readonly modelService: IModelService,
    @IProviderService private readonly providers: IProviderService,
    @IEventBus eventBus: IEventBus,
    @IAgentToolRegistryService private readonly tools: IAgentToolRegistryService,
    @IAgentContextMemoryService private readonly memory: IAgentContextMemoryService,
    @IAgentStateService private readonly states: IAgentStateService,
    @IEventDispatcher private readonly dispatcher: IEventDispatcher,
    @ILogService private readonly log: ILogService,
    @ref(IAgentToolSelectService) private readonly toolSelect: LiveRef<IAgentToolSelectService>,
    @ref(IAgentToolExecutorService) private readonly toolExecutor?: LiveRef<IAgentToolExecutorService>,
    @ref(IAgentLifecycleService) private readonly agentLifecycle?: LiveRef<IAgentLifecycleService>,
    @ref(IAgentToolPolicyService) private readonly toolPolicy?: LiveRef<IAgentToolPolicyService>,
  ) {
    super();
    this.states.contributeState(pluginToolContextKey);
    this.recordObservedTools(this.tools.list());
    this._register(eventBus.subscribe(ContextSpliced, (splice) => {
      if (splice.deleteCount > 0) {
        this.rearmPending = true;
        this.capturePendingLoadsSync();
      }
    }));
    this._register(eventBus.subscribe(ContextAppendLoopEvent, ({ event }) => {
      if (event.type === 'tool.call') this.calledToolCalls.set(event.toolCallId, event.name);
    }));
    this.bindToolExecutorHook();
    if (this.toolExecutor !== undefined) {
      this._register(this.toolExecutor.onDidChange(() => this.bindToolExecutorHook()));
    }
    this._register(this.injector.register<PluginPromptSectionsDisclosure>(PLUGIN_PROMPT_SECTIONS_INJECTOR, (context) => this.reconcilePromptSections(context)));
    this.synchronizeReminders();
    this._register(this.extensions.onDidChange(() => this.synchronizeReminders()));
    this._register({ dispose: async () => {
      await this.toolExecutorHook?.dispose();
      this.toolExecutorHook = undefined;
      for (const entry of this.reminders.values()) await entry.registration.dispose();
      this.reminders.clear();
    } });
  }

  async recordOwnerTouched(
    ownerNamespace: string,
    reason: PluginToolContextTouchReason,
    toolNames?: readonly string[],
  ): Promise<void> {
    if (!ownerNamespace.startsWith('plugin:') || ownerNamespace.length <= 'plugin:'.length) return;
    const normalizedTools = toolNames === undefined
      ? []
      : [...new Set(toolNames.filter((name) => name.length > 0))].toSorted();
    while (true) {
      const durableState = this.states.get(pluginToolContextKey);
      const alreadyTouched = durableState.touchedOwners.includes(ownerNamespace);
      const existingResolved = new Set(durableState.resolvedPluginTools ?? []);
      const missingTools = normalizedTools.filter((name) => !existingResolved.has(name));
      if (alreadyTouched && missingTools.length === 0) {
        this.unconfirmedTouches.delete(ownerNamespace);
        return;
      }
      const inFlight = this.pendingCommits.get(ownerNamespace);
      if (inFlight !== undefined) {
        await inFlight;
        continue;
      }
      const pendingEntry = this.unconfirmedTouches.get(ownerNamespace);
      const mergedTools = new Set<string>(pendingEntry?.toolNames);
      for (const name of missingTools) mergedTools.add(name);
      this.unconfirmedTouches.set(ownerNamespace, { reason: pendingEntry?.reason ?? reason, toolNames: mergedTools });
      const commitTools = [...mergedTools].toSorted();
      const work = this.commitTouchDurably(ownerNamespace, reason, commitTools);
      this.pendingCommits.set(ownerNamespace, work);
      try {
        await work;
      } finally {
        if (this.pendingCommits.get(ownerNamespace) === work) this.pendingCommits.delete(ownerNamespace);
      }
      return;
    }
  }

  evaluateOwnerStatus(pluginId: string): PluginToolContextStatus {
    const ownerNamespace = `plugin:${pluginId}`;
    const snapshot = this.buildEvaluationSnapshot();
    return evaluatePluginToolContextStatus({
      ownerNamespace,
      durableState: snapshot.durableState,
      durableTouched: snapshot.durableTouched,
      unconfirmedTouches: snapshot.unconfirmedTouches,
      selectEnabled: snapshot.selectEnabled,
      hasSelectToolsEntry: snapshot.hasSelectToolsEntry,
      entries: snapshot.entries,
      shapedByName: snapshot.shapedByName,
      loadableNamespaces: snapshot.loadableNamespaces,
      hasAmbiguousEvidence: snapshot.evidence.hasAmbiguousEvidence,
    });
  }

  private async commitTouchDurably(
    owner: string,
    reason: PluginToolContextTouchReason,
    toolNames: readonly string[],
  ): Promise<void> {
    try {
      await this.dispatcher.dispatch(new PluginToolContextTouched({
        version: PLUGIN_TOOL_CONTEXT_VERSION,
        owner,
        reason,
        ...(toolNames.length > 0 ? { toolNames: [...toolNames] } : {}),
      }));
      const pendingEntry = this.unconfirmedTouches.get(owner);
      if (pendingEntry !== undefined) {
        for (const name of toolNames) pendingEntry.toolNames.delete(name);
        if (pendingEntry.toolNames.size === 0) this.unconfirmedTouches.delete(owner);
      }
    } catch (error) {
      this.log.warn('failed to persist plugin tool context touch', { owner, reason, error });
    }
  }

  private bindToolExecutorHook(): void {
    void this.toolExecutorHook?.dispose();
    this.toolExecutorHook = undefined;
    const executor = this.toolExecutor?.current;
    if (executor === undefined) return;
    this.toolExecutorHook = executor.hooks.onDidExecuteTool.register('plugin-tool-context', async (ctx, next) => {
      await next();
      await this.observeToolExecution(ctx);
    });
  }

  private async observeToolExecution(ctx: ToolDidExecuteContext): Promise<void> {
    const pendingLoaded = this.readPendingLoaded();
    const toolName = ctx.toolCall.name;

    if (toolName === SELECT_TOOLS_TOOL_NAME) {
      if (ctx.outcome !== 'executed' || ctx.result.isError === true) return;
      const args = ctx.args !== null && typeof ctx.args === 'object' && !Array.isArray(ctx.args)
        ? ctx.args as { readonly names?: unknown; readonly query?: unknown }
        : undefined;
      if (args?.names === undefined && args?.query === undefined) return;
      const loadReason: PluginToolContextTouchReason = args.query !== undefined ? 'tool_select_search' : 'tool_select_load';
      const touches = new Map<string, { readonly reason: PluginToolContextTouchReason; readonly toolNames: Set<string> }>();
      const infoByName = this.indexToolInfos();
      const recordName = (name: string, reason: PluginToolContextTouchReason): void => {
        const resolved = this.resolveRegisteredOrObservedOwner(name, infoByName);
        if (resolved?.kind !== 'owner') return;
        let entry = touches.get(resolved.namespace);
        if (entry === undefined) {
          entry = { reason, toolNames: new Set<string>() };
          touches.set(resolved.namespace, entry);
        }
        entry.toolNames.add(name);
      };
      if (typeof ctx.result.output === 'string') {
        const parsed = parseSelectToolsOutputNames(ctx.result.output);
        for (const name of parsed.loaded) recordName(name, loadReason);
        for (const name of parsed.alreadyAvailable) recordName(name, 'tool_select_already_available');
      }
      if (pendingLoaded !== undefined) {
        for (const name of pendingLoaded) recordName(name, loadReason);
      }
      for (const [owner, entry] of touches) await this.recordOwnerTouched(owner, entry.reason, [...entry.toolNames]);
      return;
    }

    if (toolName === CALL_TOOL_NAME) {
      const targetName = ctx.args !== null && typeof ctx.args === 'object' && !Array.isArray(ctx.args)
        ? (ctx.args as { readonly name?: unknown }).name
        : undefined;
      if (typeof targetName === 'string' && pendingLoaded?.has(targetName) === true) {
        await this.commitToolNameTouch(targetName, 'tool_correction');
      }
      return;
    }

    if (ctx.outcome === 'executed') {
      this.executedTools.add(toolName);
      await this.commitToolNameTouch(toolName, 'tool_call');
      return;
    }

    if (ctx.outcome === 'preflight-rejected' && pendingLoaded?.has(toolName) === true) {
      await this.commitToolNameTouch(toolName, 'tool_correction');
      return;
    }

    if (ctx.outcome === 'preflight-rejected' || ctx.outcome === 'vetoed' || ctx.outcome === 'skipped') {
      this.rejectedToolCallIds.add(ctx.toolCall.id);
      this.calledToolCalls.delete(ctx.toolCall.id);
      if (isLegacyPluginToolName(toolName)) {
        await this.commitRejectedToolCallDurably(ctx.toolCall.id, toolName);
      }
    }
  }

  private async commitRejectedToolCallDurably(toolCallId: string, toolName: string): Promise<void> {
    if (toolCallId.length === 0) return;
    if (this.states.get(pluginToolContextKey).rejectedPluginToolCallIds?.includes(toolCallId) === true) return;
    try {
      await this.dispatcher.dispatch(new PluginToolContextCallRejected({
        version: PLUGIN_TOOL_CONTEXT_VERSION,
        toolCallId,
        toolName,
      }));
    } catch (error) {
      this.log.warn('failed to persist rejected plugin tool call', { toolCallId, toolName, error });
    }
  }

  private async commitToolNameTouch(name: string, reason: PluginToolContextTouchReason): Promise<void> {
    const resolved = this.resolveRegisteredOrObservedOwner(name, this.indexToolInfos());
    if (resolved?.kind === 'owner') {
      await this.recordOwnerTouched(resolved.namespace, reason, [name]);
    }
  }

  private capturePendingLoadsSync(): void {
    const pendingLoaded = this.readPendingLoaded();
    if (pendingLoaded === undefined || pendingLoaded.size === 0) return;
    const infoByName = this.indexToolInfos();
    const byOwner = new Map<string, string[]>();
    for (const name of pendingLoaded) {
      const resolved = this.resolveRegisteredOrObservedOwner(name, infoByName);
      if (resolved?.kind === 'owner') {
        const list = byOwner.get(resolved.namespace) ?? [];
        list.push(name);
        byOwner.set(resolved.namespace, list);
      }
    }
    for (const [owner, names] of byOwner) {
      void this.recordOwnerTouched(owner, 'tool_select_load', names);
    }
  }

  private readPendingLoaded(): ReadonlySet<string> | undefined {
    if (!this.states.has(toolSelectPendingLoadedKey)) return undefined;
    return this.states.get(toolSelectPendingLoadedKey);
  }

  private recordObservedTools(entries: ReturnType<IAgentToolRegistryService['list']>): void {
    for (const entry of entries) {
      const resolved = resolveToolOwner(entry);
      if (resolved.kind === 'owner' || resolved.kind === 'unrelated') {
        this.observedToolOwners.set(entry.name, resolved);
      }
    }
  }

  private resolveRegisteredOrObservedOwner(
    name: string,
    infoByName: ReadonlyMap<string, ReturnType<IAgentToolRegistryService['list']>[number]>,
  ): ToolOwnerResolution | undefined {
    const info = infoByName.get(name);
    if (info !== undefined) {
      const resolved = resolveToolOwner(info);
      if (resolved.kind === 'owner' || resolved.kind === 'unrelated') {
        this.observedToolOwners.set(name, resolved);
      }
      return resolved;
    }
    return this.observedToolOwners.get(name);
  }

  private indexToolInfos() {
    const entries = this.tools.list();
    this.recordObservedTools(entries);
    const byName = new Map<string, ReturnType<IAgentToolRegistryService['list']>[number]>();
    for (const entry of entries) {
      if (!byName.has(entry.name)) byName.set(entry.name, entry);
    }
    return byName;
  }

  private activeCalledToolNames(rejectedToolCallIds: ReadonlySet<string>): ReadonlySet<string> {
    const names = new Set<string>();
    for (const [id, name] of this.calledToolCalls) {
      if (!rejectedToolCallIds.has(id)) names.add(name);
    }
    return names;
  }

  private buildEvaluationSnapshot() {
    const entries = this.tools.list();
    this.recordObservedTools(entries);
    const history = this.memory.get();
    const pendingLoaded = this.readPendingLoaded();
    const durableState = this.states.get(pluginToolContextKey);
    const effectiveRejectedToolCallIds = new Set(this.rejectedToolCallIds);
    for (const id of durableState.rejectedPluginToolCallIds ?? []) effectiveRejectedToolCallIds.add(id);
    const evidence = collectLivePositiveToolContextEvidence({
      entries,
      observedToolOwners: this.observedToolOwners,
      history,
      pendingLoaded,
      executedTools: this.executedTools,
      calledTools: this.activeCalledToolNames(effectiveRejectedToolCallIds),
      rejectedToolCallIds: effectiveRejectedToolCallIds,
    });
    const durableTouched = new Set(durableState.touchedOwners);
    const unconfirmedTouches = new Set(this.unconfirmedTouches.keys());
    const select = this.toolSelect.current;
    const selectEnabled = select?.enabled() === true;
    const shaped = selectEnabled ? select.shapeTools(entries) : [];
    const hasSelectToolsEntry = selectEnabled && shaped.some((entry) => entry.name === SELECT_TOOLS_TOOL_NAME);
    const shapedByName = new Map<string, ShapedToolEntry>();
    for (const entry of shaped) {
      if (!shapedByName.has(entry.name)) shapedByName.set(entry.name, entry);
    }
    const loadableNamespaces = new Set(selectEnabled ? select.listToolNamespaces().map((entry) => entry.namespace) : []);
    return {
      entries,
      evidence,
      durableState,
      durableTouched,
      unconfirmedTouches,
      selectEnabled,
      hasSelectToolsEntry,
      shapedByName,
      loadableNamespaces,
    };
  }

  private async flushAndCommitLiveEvidence(): Promise<ReturnType<AgentExtensionPortService['buildEvaluationSnapshot']>> {
    if (this.pendingCommits.size > 0) {
      await Promise.allSettled(this.pendingCommits.values());
    }
    for (const [owner, entry] of Array.from(this.unconfirmedTouches)) {
      await this.recordOwnerTouched(owner, entry.reason, [...entry.toolNames]);
    }
    const initial = this.buildEvaluationSnapshot();
    const existingResolved = new Set(initial.durableState.resolvedPluginTools ?? []);
    let committedAny = false;
    for (const [owner, reason] of initial.evidence.touches) {
      const ownerTools = initial.evidence.toolsByOwner.get(owner) ?? [];
      const hasNewTool = ownerTools.some((name) => !existingResolved.has(name));
      if (initial.durableTouched.has(owner) && !hasNewTool) continue;
      await this.recordOwnerTouched(owner, reason, ownerTools);
      committedAny = true;
    }
    return committedAny ? this.buildEvaluationSnapshot() : initial;
  }

  private async reconcilePromptSections(context: ContextInjectionContext<PluginPromptSectionsDisclosure>) {
    const step = context.step;
    if (step === undefined) return undefined;
    const snapshot = await this.flushAndCommitLiveEvidence();
    step.signal.throwIfAborted();
    const profileData = this.profile.data();
    const trustTier = resolveAgentEffectiveTrustTier({
      modelAlias: profileData.modelAlias,
      scope: this.agent,
      models: this.modelService,
      providers: this.providers,
      lifecycle: this.agentLifecycle?.current,
      metadata: this.sessionMetadata,
    });
    const untrusted = isUntrustedTrustTier(trustTier);
    const renderContext = {
      sessionId: this.session.sessionId,
      agentId: this.agent.agentId,
      workspaceId: this.session.workspaceId,
      profileName: profileData.profileName,
      modelAlias: profileData.modelAlias,
      workspaceRoot: this.session.cwd,
      trustTier,
    };
    const rearm = context.isCompactionRearm === true || this.rearmPending;
    const retained = context.lastDisclosure ?? {};
    const next: PluginPromptSectionsDisclosure = {};
    const transientSkippedKeys = new Set<string>();
    const contributions = this.extensions.activePromptSections().filter((entry) => !untrusted || entry.hostTopology === false).toSorted((a, b) =>
      compareSectionKeys(`${a.pluginId}/${a.sectionId}`, `${b.pluginId}/${b.sectionId}`));
    for (const contribution of contributions) {
      const key = `${contribution.pluginId}/${contribution.sectionId}`;
      const ownerNamespace = `plugin:${contribution.pluginId}`;
      if (contribution.requiresActiveTool && !snapshot.entries.some((entry) => entry.discovery?.namespace === ownerNamespace &&
        this.toolPolicy?.current?.isToolActive(entry.name, entry.source))) continue;
      const status = evaluatePluginToolContextStatus({
        ownerNamespace,
        durableState: snapshot.durableState,
        durableTouched: snapshot.durableTouched,
        unconfirmedTouches: snapshot.unconfirmedTouches,
        selectEnabled: snapshot.selectEnabled,
        hasSelectToolsEntry: snapshot.hasSelectToolsEntry,
        entries: snapshot.entries,
        shapedByName: snapshot.shapedByName,
        loadableNamespaces: snapshot.loadableNamespaces,
        hasAmbiguousEvidence: snapshot.evidence.hasAmbiguousEvidence,
      });
      const toolContext = status === 'cold' ? 'cold' : 'active';
      const rendered = await this.extensions.renderPromptSection(contribution, { ...renderContext, toolContext });
      step.signal.throwIfAborted();
      if (rendered === undefined) {
        transientSkippedKeys.add(key);
        const kept = retained[key];
        if (kept !== undefined) next[key] = kept;
        continue;
      }
      const body = rendered.trim();
      if (body.length === 0) continue;
      next[key] = { body, hostTopology: contribution.hostTopology !== false };
    }
    const hasPendingRearmToEmit = Object.keys(next).some(
      (key) => !transientSkippedKeys.has(key) && (rearm || this.pendingRearmKeys.has(key)),
    );
    if (!hasPendingRearmToEmit && disclosuresEqual(retained, next)) {
      if (transientSkippedKeys.size === 0) {
        this.rearmPending = false;
        this.pendingRearmKeys.clear();
      }
      return undefined;
    }
    const blocks: string[] = [];
    for (const key of Object.keys(next).toSorted(compareSectionKeys)) {
      if (transientSkippedKeys.has(key)) continue;
      const forceEmit = rearm || this.pendingRearmKeys.has(key);
      if (!forceEmit && retained[key]?.body === next[key]!.body && retained[key]?.hostTopology === next[key]!.hostTopology) continue;
      const separator = key.indexOf('/');
      const pluginId = key.slice(0, separator);
      const sectionId = key.slice(separator + 1);
      blocks.push(`<plugin_prompt_section plugin="${escapeXmlAttribute(pluginId)}" section="${escapeXmlAttribute(sectionId)}">\n${next[key]!.body}\n</plugin_prompt_section>`);
    }
    for (const key of Object.keys(retained).toSorted(compareSectionKeys)) {
      if (next[key] !== undefined || transientSkippedKeys.has(key)) continue;
      const separator = key.indexOf('/');
      const pluginId = key.slice(0, separator);
      const sectionId = key.slice(separator + 1);
      blocks.push(`<plugin_prompt_section_removed plugin="${escapeXmlAttribute(pluginId)}" section="${escapeXmlAttribute(sectionId)}"/>`);
    }
    if (rearm) {
      for (const key of transientSkippedKeys) this.pendingRearmKeys.add(key);
    }
    for (const key of Array.from(this.pendingRearmKeys)) {
      if (!transientSkippedKeys.has(key)) this.pendingRearmKeys.delete(key);
    }
    if (blocks.length === 0) {
      if (transientSkippedKeys.size === 0) this.rearmPending = false;
      return undefined;
    }
    this.rearmPending = false;
    return { content: blocks.join('\n\n'), disclosure: next };
  }

  private synchronizeReminders(): void {
    const active = new Map<string, StepContextReminderContribution>(this.extensions.activeStepContextReminders().map(contribution =>
      [`${contribution.pluginId}/${contribution.reminderKey}`, contribution] as const));
    for (const [key, entry] of this.reminders) {
      if (active.get(key) === entry.contribution) continue;
      this.reminders.delete(key);
      void entry.registration.dispose();
    }
    for (const [key, contribution] of active) {
      if (this.reminders.has(key)) continue;
      const registration = this.injector.register(`plugin_extension/${key}`, ({ isNewTurn, step }) => {
        if (step === undefined) return undefined;
        return this.extensions.collectStepContextReminder(contribution, {
          sessionId: this.session.sessionId, agentId: this.agent.agentId,
          turnId: step.turnId, step: step.step, isNewTurn, signal: step.signal,
        });
      });
      this.reminders.set(key, { contribution, registration });
    }
  }
}

registerScopedService(
  LifecycleScope.Agent,
  IAgentExtensionPortService,
  AgentExtensionPortService,
  ScopeActivation.OnScopeCreated,
  'pluginExtensionPorts',
);
