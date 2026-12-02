import { normalizeEndpointLayer } from '@kiki/protocol';
import { IAdhocEndpointVault } from '#/session/adhocEndpoint/adhocEndpointVault';
import { ref, type LiveRef, type ServiceIdentifier } from '#/_base/di/instantiation';
import type { IAgentScopeHandle } from '#/_base/di/scope';
import { IWorkAdmissionService } from '#/app/workAdmission/workAdmission';
import type { Runtime, RuntimeWorkspaceRoots } from '#/runtime/runtime';
import { RuntimeWorkspaceView } from '#/runtime/runtimeWorkspaceView';
import { loadDispatchProfileFile, inheritProfileFileSources, resolveDispatchProfilePath } from '#/session/dispatch/profileFile';
import { assertResumeFingerprint, readResumeRecord, resumeFingerprint, writeResumeRecord } from '#/session/dispatch/resume';
import { evaluateDispatchAdmission, tightenDispatchLaunchPolicy, type DispatchLaunchPolicy } from '#/session/dispatch/launchPolicy';
import {
  abortable,
  isAbortError,
  isUserCancellation,
  userCancellationReason,
} from '#/_base/utils/abort';
import { Error2, ErrorCodes, isError2 } from '#/errors';
import { toInputJsonSchema } from '#/tool/input-schema';
import { PathSecurityError, resolveExternalWorkspaceRoots } from '#/tool/path-access';
import { matchesStringRuleSubject } from '#/tool/rule-match';
import {
  IAgentTaskService,
  type AgentTaskOutputSnapshot,
  type RegisterAgentTaskOptions,
} from '#/agent/task/task';
import {
  attachForegroundSteerDetach,
  MAIN_FOREGROUND_AUTO_DETACH_MS,
  resolveForegroundCallerPolicy,
} from '#/agent/task/foregroundPolicy';
import { IAgentGoalService } from '#/agent/goal/goal';
import { IAgentProfileService } from '#/agent/profile/profile';
import {
  formatSubagentParentSteering,
  SUBAGENT_PARENT_STEERING_VARIANT,
} from '#/agent/cognition/parentSteering';
import { IAgentSystemReminderService } from '#/agent/systemReminder/systemReminder';
import { isAgentNotifyAvailable } from '#/agent/tools/agent-notify/agent-notify';
import { IAgentToolPolicyService } from '#/agent/toolPolicy/toolPolicy';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import {
  ToolAccesses,
  type ExecutableToolContext,
  type ExecutableToolResult,
  type ToolExecution,
} from '#/tool/toolContract';
import { registerAgentToolService } from '#/agent/toolRegistry/toolContribution';
import type {
  AgentProfile,
  AgentProfileRouteCatalogEntry,
} from '#/app/agentProfileCatalog/agentProfileCatalog';
import { ISessionAgentProfileCatalog } from '#/session/sessionAgentProfileCatalog/sessionAgentProfileCatalog';
import type { AgentProfileCatalogSnapshot } from '#/app/agentProfileCatalog/scopedAgentProfile';
import { evaluateSubagentDispatchDecision, type SubagentSelectionOrigin } from '#/app/agentProfileCatalog/subagentDispatch';
import { projectSubagentModelCatalog } from '#/session/subagent/modelCatalogProjection';
import { ILogService } from '#/_base/log/log';
import { IConfigService } from '#/app/config/config';
import { IModelService } from '#/kosong/model/model';
import { IAgentLifecycleService, MAIN_AGENT_ID } from '#/session/agentLifecycle/agentLifecycle';
import {
  subagentParentAgentId,
  subagentProfileName,
} from '#/session/agentLifecycle/subagentMetadata';
import {
  IAgentRuntimeService,
  IAgentWorkspaceRootsSeed,
  inspectAgentWorkspaceRoots,
} from '#/agent/runtimeBinding/agentRuntime';
import {
  AGENTS_SECTION,
  isParentNotifyEnabled,
  type AgentsConfig,
} from '#/session/agentCollaboration/configSection';
import { COLLABORATION_TASK_NAME_LABEL } from '#/session/agentCollaboration/registry';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { ISessionWorkspaceContext } from '#/session/workspaceContext/workspaceContext';
import {
  ISessionDispatchService,
  type DispatchChild,
} from '#/session/dispatch/dispatch';
import { emitAgentRunSpawned, mirrorAgentRun, SubagentStarted } from '#/session/subagent/mirrorAgentRun';
import { IEventBus } from '#/app/event/eventBus';
import { IAgentFullCompactionService } from '#/agent/fullCompaction/fullCompaction';
import { IAgentPromptService } from '#/agent/prompt/prompt';
import { PromptEnqueued, PromptQueued, PromptSubmitted } from '#/agent/prompt/promptService';
import { IWireService } from '#/wire/wire';
import { IEventDispatcher } from '#/state/eventDispatcher';
import {
  addSubagentBindingSchemaConstraints,
  formatSubagentTimeoutDescription,
  normalizeSubagentBindingValue,
  resolveDefaultSubagentProfileName,
  resolveDefaultSubagentTarget,
  resolveSubagentTimeoutMs,
  SUBAGENT_SECTION,
  type SubagentConfig,
} from '#/session/subagent/configSection';
import {
  GENERIC_SUBAGENT_PROFILE,
  GENERIC_SUBAGENT_PROFILE_NAME,
} from '#/session/subagent/genericProfile';
import {
  BACKGROUND_AGENT_UNAVAILABLE,
  DESCRIPTION_REQUIRED,
  ISubagentTool,
  INHERIT_MODEL_ALIAS_UNAVAILABLE,
  normalizeSubagentEndpointInput,
  mainProfileSubagentNotice,
  RESUME_WITH_TYPE_UNAVAILABLE,
  RESUMED_LABEL,
  SUBAGENT_STOPPED_MESSAGE,
  SubagentToolInputSchema,
  subagentArgumentConflicts,
  USER_INTERRUPTED_SUBAGENT_MESSAGE,
  type SubagentToolInput,
} from './agent';
import { SubagentTask, type SubagentHandle } from './subagent-task';
import {
  compactProfileDescriptions,
  compactRouteDescriptions,
  formatAdvertisedModelDescriptions,
  resolveAgentRunAdvertisedProfilesLimit,
  resolveAgentRunAdvertisedRoutesLimit,
} from './subagentDescription';

import AGENT_BACKGROUND_DISABLED_DESCRIPTION from './agent-background-disabled.md?raw';
import AGENT_BACKGROUND_DESCRIPTION from './agent-background-enabled.md?raw';
import AGENT_DESCRIPTION_BASE from './agent.md?raw';

const SUBAGENT_TOOL_PARAMETERS = toInputJsonSchema(SubagentToolInputSchema, (schema) => {
  addSubagentBindingSchemaConstraints(schema);
});
const PARENT_NOTIFY_DESCRIPTION =
  'Subagents may use AgentNotify only when the parent must change course before their final result; routine progress belongs in the final receipt.';
const AGENT_RUN_SLOW_PHASE_MS = 1000;
export { MAIN_FOREGROUND_AUTO_DETACH_MS };
const RESUME_FIXED_ARGUMENTS = ['workDir', 'additionalDirs', 'executor_launch'] as const;

type AgentRunPhase = 'launch_prepare' | 'dispatch' | 'started' | 'task_register';

export { buildProfileDescriptions } from './subagentDescription';

const MAX_CONCURRENT_BACKGROUND_LAUNCHES = 4;
const BACKGROUND_LAUNCH_BURST_PACE_MS = 35;

export class SubagentTool implements ISubagentTool {
  declare readonly _serviceBrand: undefined;
  readonly name: string = 'AgentRun';
  readonly foregroundPolicy = 'detachable_task' as const;

  readonly parameters: Record<string, unknown> = SUBAGENT_TOOL_PARAMETERS;

  private readonly callerAgentId: string;
  private readonly isMainCaller: boolean;
  private readonly canRunInBackground: () => boolean;
  private readonly notifiedMainProfiles = new Set<string>();
  private readonly resumeExecutions = new Map<string, { readonly fingerprint: string; readonly promise: Promise<ExecutableToolResult> }>();
  private activeBackgroundLaunches = 0;
  private readonly backgroundLaunchQueue: Array<() => void> = [];
  private catalogReady = false;
  private frozenDescription: string | undefined;
  private frozenDescriptionKey: string | undefined;
  private advertised: ReturnType<ISubagentTool['visibleProfileDescriptions']> = new Map();

  constructor(
    @IAgentLifecycleService private readonly lifecycle: IAgentLifecycleService,
    @ISessionDispatchService private readonly dispatch: ISessionDispatchService,
    @ISessionMetadata private readonly metadata: ISessionMetadata,
    @ISessionAgentProfileCatalog private readonly catalog: ISessionAgentProfileCatalog,
    @IAgentScopeContext private readonly scopeContext: IAgentScopeContext,
    @IAgentTaskService private readonly tasks: IAgentTaskService,
    @IAgentProfileService private readonly profile: IAgentProfileService,
    @IAgentToolPolicyService private readonly toolPolicy: IAgentToolPolicyService,
    @ISessionWorkspaceContext private readonly workspace: ISessionWorkspaceContext,
    @IAgentRuntimeService private readonly runtime: IAgentRuntimeService,
    @ref(IAgentWorkspaceRootsSeed) private readonly workspaceRootsSeed: LiveRef<IAgentWorkspaceRootsSeed>,
    @ILogService private readonly log: ILogService,
    @IConfigService private readonly config: IConfigService,
    @IModelService private readonly models: IModelService,
    @IAgentSystemReminderService private readonly reminders: IAgentSystemReminderService,
    @IWorkAdmissionService private readonly workAdmission: IWorkAdmissionService,
    @IAdhocEndpointVault private readonly endpointVault?: IAdhocEndpointVault,
    @ref(IAgentGoalService) private readonly goals?: LiveRef<IAgentGoalService>,
  ) {
    this.callerAgentId = scopeContext.agentId;
    this.isMainCaller = resolveForegroundCallerPolicy({
      scope: scopeContext,
      goals: this.goals?.current,
      toolPolicy: this.toolPolicy,
    }).isMainOrBranch;
    this.canRunInBackground = () =>
      resolveForegroundCallerPolicy({
        scope: this.scopeContext,
        goals: this.goals?.current,
        toolPolicy: this.toolPolicy,
      }).canRunInBackground;
    void this.catalog.ready.then(() => {
      this.catalogReady = true;
    });
  }

  private descriptionKey(): string | undefined {
    const caller = this.profile.data();
    if (caller.profileName === undefined) return undefined;
    return JSON.stringify({
      profileName: caller.profileName,
      profileDefinitionId: caller.profileDefinitionId,
      canSpawnSubagents: caller.canSpawnSubagents,
      allowedSubagents: caller.allowedSubagents,
      denySubagents: caller.denySubagents,
      preferredSubagents: caller.preferredSubagents,
      canRunInBackground: this.canRunInBackground(),
    });
  }

  get description(): string {
    if (!this.catalogReady) return this.buildDescription();
    const key = this.descriptionKey();
    if (key === undefined) return this.buildDescription();
    if (this.frozenDescription !== undefined && this.frozenDescriptionKey === key) {
      return this.frozenDescription;
    }
    this.frozenDescriptionKey = key;
    this.frozenDescription = this.buildDescription();
    return this.frozenDescription;
  }

  private buildDescription(): string {
    const backgroundDescription = this.canRunInBackground()
      ? AGENT_BACKGROUND_DESCRIPTION
      : AGENT_BACKGROUND_DISABLED_DESCRIPTION;
    const timeoutDescription = formatSubagentTimeoutDescription(
      resolveSubagentTimeoutMs(this.config),
    );
    const agentDescription = isParentNotifyEnabled(
      this.config.get<AgentsConfig>(AGENTS_SECTION),
    )
      ? AGENT_DESCRIPTION_BASE
      : AGENT_DESCRIPTION_BASE.replace(`\n\n${PARENT_NOTIFY_DESCRIPTION}`, '');
    let description = `${agentDescription}\n\nSubagent timeout: ${timeoutDescription}.\n\n${backgroundDescription}`;
    const { caller: own } = this.dispatchCatalog();
    description += own.canSpawnSubagents === false
      ? '\n\nThis profile cannot create new subagents (can_spawn_subagents: false). Existing children may still be resumed.'
      : '\n\nallowed_subagents and deny_subagents constrain preset profile/route selection only. Preferred profiles are soft guidance, never permission or automatic fallback. profile_file supplies a new definition directly, not a preset selected by its name; it retains the existing tool, model, workspace and path constraints.';
    const targets = this.projectedTargets();
    const profileLimit = resolveAgentRunAdvertisedProfilesLimit();
    const routeLimit = resolveAgentRunAdvertisedRoutesLimit();
    const preferred = targets.profiles.filter((profile) =>
      evaluateSubagentDispatchDecision(this.catalog, own, profile.name).recommendationStatus === 'preferred');
    const preferredSet = new Set(preferred);
    const ordered = [...preferred, ...targets.profiles.filter((profile) => !preferredSet.has(profile))];
    this.advertised = this.profileDescriptions(ordered.slice(0, profileLimit));
    const typeLines = compactProfileDescriptions(ordered, profileLimit);
    if (typeLines) {
      description += `\n\nAvailable profiles (pass via profile; preferred first):\n${typeLines}`;
      if (ordered.length > profileLimit) description += `\n${ordered.length - profileLimit} more profiles omitted; use an exact profile name supplied by the user.`;
    }
    description += '\n\nA profile model menu is non-exhaustive when restrict_models_to_menu is off. When on, only its original default and declared menu can bind, intersected with all other hard constraints. Static selection never falls back to the menu. Route/lease pins and resume model-change confirmation cannot expand this frozen menu.';
    const routeLines = compactRouteDescriptions(targets.routes, routeLimit);
    if (routeLines) {
      description += `\n\nAvailable routes (pass via route):\n${routeLines}`;
      if (targets.routes.length > routeLimit) description += `\n${targets.routes.length - routeLimit} more routes omitted; use an exact route id supplied by the user.`;
    }
    const priorityAliases = this.collectPriorityModelAliases(own.modelAlias, ordered, targets.routes);
    const modelLines = formatAdvertisedModelDescriptions(targets.aliases, priorityAliases);
    if (modelLines !== undefined) description += `\n\n${modelLines}`;
    return description;
  }

  private collectPriorityModelAliases(
    callerModelAlias: string | undefined,
    profiles: readonly AgentProfile[],
    routes: readonly AgentProfileRouteCatalogEntry[],
  ): readonly string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const add = (alias: string | undefined): void => {
      if (alias === undefined) return;
      const trimmed = alias.trim();
      if (trimmed.length === 0 || trimmed === 'auto' || trimmed === 'inherit') return;
      const resolved = this.models.resolveId?.(trimmed) ?? trimmed;
      if (seen.has(resolved)) return;
      seen.add(resolved);
      out.push(resolved);
    };
    add(this.models.getDefaultModel?.());
    add(this.config.get<SubagentConfig | undefined>(SUBAGENT_SECTION)?.defaultModel);
    add(callerModelAlias);
    for (const profile of profiles) {
      add(profile.modelAlias);
      for (const entry of profile.modelProfiles ?? []) add(entry.alias);
      for (const preferred of profile.preferredModels ?? []) add(preferred);
    }
    for (const route of routes) {
      add(route.modelAlias);
    }
    return out;
  }

  dispatchCatalog(): import('./subagentCapabilities').SubagentCapabilityCatalog {
    const caller = this.profile.data();
    return {
      catalog: this.catalog,
      caller,
      profiles: this.catalogProfiles(),
      routes: this.catalogRoutes(),
      snapshot: caller.profileDefinitionId === undefined ? undefined : this.catalogSnapshot(),
    };
  }

  advertisedProfileDescriptions(): ReturnType<ISubagentTool['visibleProfileDescriptions']> { return this.advertised; }

  visibleProfileDescriptions(): ReadonlyMap<string, { readonly line: string; readonly signature: string }> {
    const { caller } = this.dispatchCatalog();
    const profiles = this.projectedTargets().profiles;
    const preferred = profiles.filter((profile) => evaluateSubagentDispatchDecision(this.catalog, caller, profile.name).recommendationStatus === 'preferred');
    const preferredSet = new Set(preferred);
    const profileLimit = resolveAgentRunAdvertisedProfilesLimit();
    return this.profileDescriptions([...preferred, ...profiles.filter((profile) => !preferredSet.has(profile))].slice(0, profileLimit));
  }

  private profileDescriptions(profiles: readonly AgentProfile[]): ReturnType<ISubagentTool['visibleProfileDescriptions']> {
    return new Map(profiles.map((profile) => {
      const line = compactProfileDescriptions([profile]);
      return [profile.name, { line, signature: JSON.stringify({ line, model: profile.modelAlias, menu: profile.modelProfiles,
        allowed: profile.allowedModels, denied: profile.denyModels, restrictModelsToMenu: profile.restrictModelsToMenu }) }];
    }));
  }

  private projectedTargets(): ReturnType<typeof projectSubagentModelCatalog> {
    const { caller, profiles, routes, snapshot } = this.dispatchCatalog();
    return projectSubagentModelCatalog(
      this.catalog,
      caller,
      { profiles, routes, snapshot },
      this.models,
      this.config,
    );
  }

  private catalogProfiles(): readonly AgentProfile[] {
    return this.catalog.list().filter((profile) => profile.main !== true);
  }

  private catalogRoutes(): readonly AgentProfileRouteCatalogEntry[] {
    return this.catalog.listRoutes?.() ?? [];
  }

  private catalogSnapshot(): AgentProfileCatalogSnapshot {
    const snapshot = this.catalog.snapshot?.() ?? {
      publicProfiles: new Map(this.catalog.list().map((profile) => [profile.name, profile])),
      defaultProfile: this.catalog.getDefault(),
      routes: new Map(),
      scopedBindings: new Map(),
      sourceDefinitions: new Map(),
      dependencyIndex: new Map(),
      diagnostics: [],
    };
    return inheritProfileFileSources(this.profile.data(), this.catalog, snapshot) ?? snapshot;
  }

  private workspaceRoots(runtime: Runtime, args: SubagentToolInput): RuntimeWorkspaceRoots | undefined {
    if (args.workDir === undefined && args.additionalDirs === undefined && this.workspaceRootsSeed.current === undefined) {
      return undefined;
    }
    const inherited = inspectAgentWorkspaceRoots(this.runtime, this.workspace);
    const view = new RuntimeWorkspaceView(runtime, inherited);
    return {
      workDir: args.workDir === undefined
        ? view.workDir
        : view.resolve(args.workDir, view.workDir, true),
      additionalDirs: (args.additionalDirs ?? view.additionalDirs).map((dir) =>
        view.resolve(dir, view.workDir, true)),
    };
  }

  private async workspaceRootAccesses(
    runtime: Runtime,
    inherited: RuntimeWorkspaceRoots,
    roots: RuntimeWorkspaceRoots,
  ): Promise<{ readonly roots: RuntimeWorkspaceRoots; readonly accesses: ToolAccesses; readonly externalPaths: readonly string[] }> {
    const fs = runtime.fs;
    if (fs === undefined) {
      throw new Error('Filesystem capability unavailable while validating subagent workspace roots.');
    }
    const inheritedView = new RuntimeWorkspaceView(runtime, inherited);
    const candidates = [roots.workDir, ...(roots.additionalDirs ?? [])];
    const { resolvedCandidates, externalPaths } = await resolveExternalWorkspaceRoots(
      fs,
      inheritedView.roots,
      candidates,
      (root, candidate) => containsRuntimePath(runtime, root, candidate),
    );
    const resolvedRoots: RuntimeWorkspaceRoots = {
      workDir: resolvedCandidates[0] ?? roots.workDir,
      additionalDirs: resolvedCandidates.slice(1),
    };
    const accesses = externalPaths.flatMap((path) => ToolAccesses.file('readwrite', path, {
      recursive: true,
      implicitExternal: true,
      workspaceRoot: true,
    }));
    return { roots: resolvedRoots, accesses, externalPaths };
  }

  async resolveExecution(input: SubagentToolInput): Promise<ToolExecution> {
    if (input.model_alias?.trim() === 'inherit') {
      return { output: INHERIT_MODEL_ALIAS_UNAVAILABLE, isError: true };
    }
    try { input = normalizeSubagentEndpointInput(input as unknown as Record<string, unknown>) as SubagentToolInput; }
    catch (error) { return { output: error instanceof Error ? error.message : 'Invalid endpoint override.', isError: true }; }
    const capturedLaunchPolicy = this.dispatch.readLaunchPolicy(this.callerAgentId);
    const admission = evaluateDispatchAdmission(capturedLaunchPolicy, input.resume?.trim() ? 'resume' : 'spawn');
    if (!admission.allowed) return { output: admission.reason!, isError: true };
    const normalized = await this.withoutRedundantArguments(input);
    const conflict = subagentArgumentConflicts(normalized)[0];
    if (conflict !== undefined) return { output: conflict, isError: true };
    const notAppliedOnResume = normalized.resume?.trim()
      ? RESUME_FIXED_ARGUMENTS.filter((key) => normalized[key] !== undefined)
      : [];
    const args: SubagentToolInput = notAppliedOnResume.length === 0
      ? normalized
      : { ...normalized, workDir: undefined, additionalDirs: undefined, executor_launch: undefined };
    const resumeNote = notAppliedOnResume.length === 0
      ? undefined
      : `Note: ${notAppliedOnResume.join(', ')} ${notAppliedOnResume.length === 1 ? 'was' : 'were'} not applied. A resumed child keeps the working directory, additional directories and executor launch settings it was created with; start a new child without resume to use different ones.`;
    const requestedProfileName = args.profile?.length ? args.profile : undefined;
    const requestedRoute = args.route?.trim();
    const resumeAgentId = args.resume?.trim();

    const profileNameForDisplay =
      resumeAgentId !== undefined && resumeAgentId.length > 0
        ? (await this.resumeProfileName(resumeAgentId)) ?? RESUMED_LABEL
        : args.profile_file ?? requestedRoute ?? requestedProfileName
          ?? resolveDefaultSubagentProfileName(this.config) ?? RESUMED_LABEL;
    const runInBackground = args.background ?? this.isMainCaller;
    const prefix = runInBackground ? 'Launching background' : 'Launching';
    if (resumeAgentId === undefined || resumeAgentId.length === 0) await this.catalog.ready;
    const snapshot = this.catalog.snapshot?.();
    const runtime = this.runtime.inspect();
    const rawWorkspaceRoots = this.workspaceRoots(runtime, args);
    let workspaceRoots = rawWorkspaceRoots;
    const inheritedRoots = inspectAgentWorkspaceRoots(this.runtime, this.workspace);
    let rootsForResolution = workspaceRoots ?? inheritedRoots;
    let rootAccesses: ToolAccesses = [];
    let admittedRootValidation: {
      readonly identity: {
        readonly workspaceId: string;
        readonly runtimeId: string;
        readonly generation: string;
      };
      readonly requested: RuntimeWorkspaceRoots;
      readonly resolved: RuntimeWorkspaceRoots;
      readonly externalPaths: readonly string[];
    } | undefined;
    if (args.workDir !== undefined || args.additionalDirs !== undefined) {
      const inspectedIdentity = {
        workspaceId: runtime.identity.workspaceId,
        runtimeId: runtime.identity.runtimeId,
        generation: runtime.identity.generation,
      };
      const lease = this.runtime.acquire(['fs']);
      try {
        const leaseIdentity = {
          workspaceId: lease.runtime.identity.workspaceId,
          runtimeId: lease.runtime.identity.runtimeId,
          generation: lease.runtime.identity.generation,
        };
        if (
          leaseIdentity.workspaceId !== inspectedIdentity.workspaceId
          || leaseIdentity.runtimeId !== inspectedIdentity.runtimeId
          || leaseIdentity.generation !== inspectedIdentity.generation
        ) {
          return { isError: true, output: 'Runtime changed before workspace root admission. Retry the tool call.' };
        }
        const resolved = await this.workspaceRootAccesses(
          lease.runtime,
          inheritedRoots,
          rootsForResolution,
        );
        rootAccesses = resolved.accesses;
        workspaceRoots = resolved.roots;
        rootsForResolution = resolved.roots;
        admittedRootValidation = {
          identity: leaseIdentity,
          requested: rawWorkspaceRoots ?? inheritedRoots,
          resolved: resolved.roots,
          externalPaths: resolved.externalPaths,
        };
      } catch (error) {
        if (error instanceof PathSecurityError) {
          return { isError: true, output: error.message };
        }
        throw error;
      } finally { lease.dispose(); }
    }
    let filePath: string | undefined;
    if (args.profile_file !== undefined) {
      const lease = this.runtime.acquire(['fs']);
      try {
        if (lease.runtime.identity.generation !== runtime.identity.generation) {
          return { isError: true, output: 'Runtime changed before profile file admission. Retry the tool call.' };
        }
        filePath = await resolveDispatchProfilePath(args.profile_file, lease.runtime, rootsForResolution);
      } finally { lease.dispose(); }
    }
    return {
      description: `${prefix} ${profileNameForDisplay} agent${args.description?.trim() ? `: ${args.description}` : ''}`,
      accesses: [
        ...(filePath === undefined ? [] : ToolAccesses.readFile(filePath)),
        ...rootAccesses,
      ],
      display: {
        kind: 'agent_call',
        agent_name: profileNameForDisplay,
        prompt: args.prompt,
        background: runInBackground,
      },
      approvalRule: this.name,
      matchesRule: (ruleArgs) => matchesStringRuleSubject(ruleArgs, profileNameForDisplay),
      execute: async (ctx) => {
        const result = await this.execution(filePath === undefined ? args : { ...args, profile_file: filePath }, ctx, snapshot, capturedLaunchPolicy, runInBackground, workspaceRoots, admittedRootValidation);
        if (resumeNote === undefined || result.isError === true) return result;
        return { ...result, note: result.note === undefined ? resumeNote : `${resumeNote}\n${result.note}` };
      },
    };
  }

  private defaultDispatchSelection(): {
    readonly profileName: string;
    readonly resolvedProfile?: AgentProfile;
    readonly selectionOrigin: SubagentSelectionOrigin;
  } {
    const target = resolveDefaultSubagentTarget(this.config);
    if (target.kind === 'generic') {
      return {
        profileName: GENERIC_SUBAGENT_PROFILE_NAME,
        resolvedProfile: GENERIC_SUBAGENT_PROFILE,
        selectionOrigin: 'configured-fallback',
      };
    }
    if (target.kind === 'profile') {
      return { profileName: target.name, selectionOrigin: 'configured-fallback' };
    }
    throw new Error2(
      ErrorCodes.PROFILE_UNKNOWN,
      'No agent profile specified and [subagent].default_profile is explicitly blank. Pass an explicit profile, route, or profile_file, or configure a default profile name.',
    );
  }

  private async withoutRedundantArguments(args: SubagentToolInput): Promise<SubagentToolInput> {
    const resume = args.resume?.trim();
    const dropNewWindow = args.new_window === false && (!resume || args.context_mode !== undefined);
    const dropAllowModelChange = args.allow_model_change === false &&
      (!resume || args.model_alias === undefined || args.context_mode !== undefined);
    let normalized: SubagentToolInput = dropNewWindow || dropAllowModelChange
      ? {
          ...args,
          new_window: dropNewWindow ? undefined : args.new_window,
          allow_model_change: dropAllowModelChange ? undefined : args.allow_model_change,
        }
      : args;
    if (!resume || (!normalized.profile?.length && normalized.name === undefined)) return normalized;
    const profileName = normalized.profile?.length ? await this.resumeProfileName(resume) : undefined;
    if (profileName !== undefined && normalized.profile === profileName) normalized = { ...normalized, profile: undefined };
    if (normalized.name !== undefined && normalized.name.trim() === await this.resumeName(resume)) {
      normalized = { ...normalized, name: undefined };
    }
    return normalized;
  }

  private async resumeName(ref: string): Promise<string | undefined> {
    const agents = (await this.metadata.read()).agents ?? {};
    const matches = Object.entries(agents).filter(([agentId, meta]) =>
      subagentParentAgentId(meta) === this.callerAgentId &&
      (agentId === ref || meta.labels?.[COLLABORATION_TASK_NAME_LABEL] === ref),
    );
    return matches.length === 1 ? matches[0]![1].labels?.[COLLABORATION_TASK_NAME_LABEL] : undefined;
  }

  private async resumeProfileName(ref: string): Promise<string | undefined> {
    const target = this.lifecycle.get(ref);
    if (target !== undefined) return target.accessor.get(IAgentProfileService).data().profileName;
    const agents = (await this.metadata.read()).agents ?? {};
    const matches = Object.entries(agents).filter(([agentId, meta]) =>
      subagentParentAgentId(meta) === this.callerAgentId &&
      (agentId === ref || meta.labels?.[COLLABORATION_TASK_NAME_LABEL] === ref),
    );
    if (matches.length !== 1) return undefined;
    return subagentProfileName(matches[0]![1]);
  }

  private dispatchedMainProfile(child: DispatchChild, fileProfile: AgentProfile | undefined): boolean {
    if (child.effectiveProfile !== undefined) return child.effectiveProfile.main === true;
    if (fileProfile !== undefined) return fileProfile.main === true;
    return this.catalog.get(child.profileName)?.main === true;
  }

  private mainProfileNotice(handle: Omit<SubagentHandle, 'completion'>): string | undefined {
    if (handle.mainProfile !== true || this.notifiedMainProfiles.has(handle.profileName)) return undefined;
    this.notifiedMainProfiles.add(handle.profileName);
    return mainProfileSubagentNotice(handle.profileName);
  }

  private withMainProfileNotice(handle: Omit<SubagentHandle, 'completion'>, output: string): string {
    const notice = this.mainProfileNotice(handle);
    return notice === undefined ? output : `${output}\n${notice}`;
  }

  private async withAgentRunPhase<T>(
    toolCallId: string,
    phase: AgentRunPhase,
    action: () => Promise<T>,
  ): Promise<T> {
    const startedAt = Date.now();
    try {
      return await action();
    } finally {
      this.logAgentRunPhase(toolCallId, phase, startedAt);
    }
  }

  private startAgentRunPhase(toolCallId: string, phase: AgentRunPhase): () => void {
    const startedAt = Date.now();
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      this.logAgentRunPhase(toolCallId, phase, startedAt);
    };
  }

  private logAgentRunPhase(toolCallId: string, phase: AgentRunPhase, startedAt: number): void {
    const durationMs = Math.max(0, Date.now() - startedAt);
    const data = { tool_name: this.name, tool_call_id: toolCallId, phase, duration_ms: durationMs };
    if (durationMs >= AGENT_RUN_SLOW_PHASE_MS) this.log.warn('slow agent run phase', data);
    else this.log.debug('agent run phase', data);
  }

  private async launch(
    args: SubagentToolInput,
    runLabel: string,
    toolCallId: string,
    parentTurnId: number,
    controller: AbortController,
    runtime: Runtime,
    snapshot: AgentProfileCatalogSnapshot | undefined,
    capturedLaunchPolicy: DispatchLaunchPolicy,
    runTask: Promise<string | undefined>,
    workspaceRoots: RuntimeWorkspaceRoots | undefined,
    resolvedExistingChild?: DispatchChild,
  ): Promise<SubagentHandle> {
    const resumeRef = args.resume?.trim();
    const prepared = await this.withAgentRunPhase(toolCallId, 'launch_prepare', async () => {
      const policy = tightenDispatchLaunchPolicy(this.dispatch.readLaunchPolicy(this.callerAgentId), capturedLaunchPolicy);
      const admission = evaluateDispatchAdmission(policy, resumeRef ? 'resume' : 'spawn');
      if (!admission.allowed) throw new Error2(ErrorCodes.REQUEST_INVALID, admission.reason!);
      const requester = this.lifecycle.get(this.callerAgentId);
      if (requester === undefined) {
        throw new Error2(
          ErrorCodes.AGENT_NOT_FOUND,
          `Caller agent "${this.callerAgentId}" does not exist`,
          { details: { agentId: this.callerAgentId } },
        );
      }
      const caller = this.profile.data();
      const effectiveRoots = workspaceRoots ?? new RuntimeWorkspaceView(
        runtime,
        inspectAgentWorkspaceRoots(this.runtime, this.workspace),
      );
      const fileTarget = args.profile_file === undefined ? undefined
        : await loadDispatchProfileFile(args.profile_file, runtime, effectiveRoots, this.catalog,
            caller, snapshot);
      const fileProfile = fileTarget === undefined
        ? undefined
        : fileTarget.snapshot.publicProfiles.get(fileTarget.profileName);
      const defaultTarget = resumeRef !== undefined && resumeRef.length > 0
        || fileTarget !== undefined
        || (args.profile?.length ?? 0) > 0
        || args.route !== undefined
        ? undefined
        : this.defaultDispatchSelection();
      const existingChild = resumeRef === undefined || resumeRef.length === 0
        ? undefined
        : resolvedExistingChild ?? await this.dispatch.resolveOwnedChild(
            { kind: 'agent', agentId: this.callerAgentId },
            resumeRef,
          );
      return { defaultTarget, effectiveRoots, existingChild, fileProfile, fileTarget, policy, requester };
    });
    let markQueued = (): void => {};
    const queued = new Promise<'queued'>((resolve) => { markQueued = () => { resolve('queued'); }; });
    const run = await this.withAgentRunPhase(toolCallId, 'dispatch', async () =>
      prepared.existingChild === undefined
        ? this.dispatch.launch({
            capturedLaunchPolicy: prepared.policy,
            delegator: { kind: 'agent', agentId: this.callerAgentId },
            requesterAgentId: this.callerAgentId,
            requesterProfileData: this.profile.data(),
            resolvedProfile: prepared.defaultTarget?.resolvedProfile,
            profileName: prepared.fileTarget?.profileName ?? (args.profile?.length ? args.profile : prepared.defaultTarget?.profileName),
            routeId: args.route,
            sourceRef: args.source_ref,
            selectionKind: prepared.fileTarget === undefined ? undefined : 'profile_file',
            selectionOrigin: prepared.defaultTarget?.selectionOrigin,
            snapshot: prepared.fileTarget?.snapshot ?? snapshot,
            message: args.prompt,
            description: runLabel,
            selectorCall: { turnId: parentTurnId, toolCallId },
            name: args.name?.trim(),
            endpoint: normalizeEndpointLayer(args as unknown as Record<string, unknown>),
            endpointSecretRef: this.endpointVault?.claim(this.callerAgentId, toolCallId),
            modelAlias: normalizeSubagentBindingValue(args.model_alias, 'model_alias'),
            thinkingEffort: normalizeSubagentBindingValue(args.effort, 'effort'),
            executorInstance: args.executor_instance,
            executorLaunch: args.executor_launch,
            allowParentNotify: args.allow_parent_notify,
            toolOverride: { tools: args.tools, disallowedTools: args.disallowed_tools },
            runtime,
            workDir: prepared.effectiveRoots.workDir,
            workspaceRoots,
            signal: controller.signal,
            userLabel: runLabel,
            parentTurnId,
          })
        : this.dispatch.runOnExisting(
            prepared.existingChild,
            args.prompt,
            {
              endpoint: normalizeEndpointLayer(args as unknown as Record<string, unknown>),
              endpointSecretRef: this.endpointVault?.claim(this.callerAgentId, toolCallId),
              signal: controller.signal, requesterAgentId: this.callerAgentId, capturedLaunchPolicy: prepared.policy,
              allowParentNotify: args.allow_parent_notify,
              description: runLabel,
              selectorCall: { turnId: parentTurnId, toolCallId },
              sourceRef: args.source_ref,
              toolOverride: { tools: args.tools, disallowedTools: args.disallowed_tools },
              operationId: `resume:${this.callerAgentId}:${parentTurnId}:${toolCallId}`,
              onQueued: markQueued,
              bindingOverride: args.model_alias === undefined && args.effort === undefined && args.new_window === undefined && args.context_mode === undefined && args.executor_instance === undefined ? undefined : {
                modelAlias: args.model_alias, thinkingEffort: args.effort, allowModelChange: args.allow_model_change,
                newWindow: args.new_window, contextMode: args.context_mode, executorInstance: args.executor_instance,
              },
            },
          ));
    const stopQueuedWatch = prepared.existingChild !== undefined && run.request.kind === 'prompt' && run.request.promptId !== undefined
      ? watchQueuedResume(run.child.agent, run.request.promptId, controller.signal, markQueued)
      : undefined;
    let admitted: Awaited<typeof run.started> | 'queued';
    try {
      admitted = await this.withAgentRunPhase(toolCallId, 'started', () => Promise.race([run.started, queued]));
    } finally {
      stopQueuedWatch?.();
    }
    const started = admitted === 'queued'
      ? { agentId: run.child.agentId, turn: run.started.then((handle) => handle.turn), completion: run.started.then((handle) => handle.completion) }
      : admitted;
    const prompt = run.request.kind === 'prompt' ? run.request.prompt : undefined;
    const mirrored = mirrorAgentRun(prepared.requester, started, {
      profileName: run.child.profileName,
      prompt,
      signal: controller.signal,
      deferStarted: true,
      resolveTaskId: () => runTask,
      cancel: (reason) => {
        controller.abort(reason);
      },
    });
    const childProfileService = run.child.agent.accessor.get(IAgentProfileService);
    const childProfile = childProfileService.data();
    const parentNotify = isAgentNotifyAvailable({
      hasParent: true,
      allowParentNotify: childProfile.allowParentNotify,
      configEnabled: isParentNotifyEnabled(this.config.get<AgentsConfig>(AGENTS_SECTION)),
      toolPolicyEnabled: run.child.agent.accessor
        .get(IAgentToolPolicyService)
        .isToolActive('AgentNotify'),
    })
      ? 'enabled'
      : 'disabled';
    return {
      agentId: run.child.agentId,
      sourceRef: run.child.sourceRef,
      profileName: run.child.profileName,
      name: run.child.name,
      parentToolCallId: toolCallId,
      mainProfile: this.dispatchedMainProfile(run.child, prepared.fileProfile),
      model: run.child.modelAlias,
      modelSelection: run.child.modelSelection,
      thinkingEffort: run.child.thinkingEffort,
      thinkingEffortExplicit: childProfile.thinkingEffortExplicit,
      parentSteering: childProfileService.getParentSteering?.(),
      executorId: childProfile.executorId,
      executorProtocol: childProfile.executorProtocol,
      thinkingEffortSource: run.child.thinkingEffortSource,
      routeDetached: run.child.routeDetached,
      profileSource: run.child.profileSource,
      bindingAdvisories: run.child.bindingAdvisories,
      dispatchDecision: run.child.dispatchDecision,
      parentNotify,
      queued: admitted === 'queued' ? true : undefined,
      completion: mirrored.then((result) => ({ result: result.summary, usage: result.usage, continued: result.continued })),
    };
  }

  private async acquireBackgroundLaunchSlot(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();
    if (this.activeBackgroundLaunches >= MAX_CONCURRENT_BACKGROUND_LAUNCHES) {
      await new Promise<void>((resolve, reject) => {
        const onWake = (): void => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        };
        const onAbort = (): void => {
          const idx = this.backgroundLaunchQueue.indexOf(onWake);
          if (idx !== -1) this.backgroundLaunchQueue.splice(idx, 1);
          reject(signal.reason);
        };
        this.backgroundLaunchQueue.push(onWake);
        signal.addEventListener('abort', onAbort, { once: true });
      });
      if (signal.aborted) {
        const next = this.backgroundLaunchQueue.shift();
        if (next !== undefined) next();
        else this.activeBackgroundLaunches = Math.max(0, this.activeBackgroundLaunches - 1);
        signal.throwIfAborted();
      }
    } else {
      this.activeBackgroundLaunches += 1;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const wakeNext = (): void => {
        const next = this.backgroundLaunchQueue.shift();
        if (next !== undefined) {
          next();
        } else {
          this.activeBackgroundLaunches = Math.max(0, this.activeBackgroundLaunches - 1);
        }
      };
      if (this.backgroundLaunchQueue.length > 0) {
        const timer = setTimeout(wakeNext, BACKGROUND_LAUNCH_BURST_PACE_MS);
        timer.unref?.();
      } else {
        wakeNext();
      }
    };
  }

  private execution(
    args: SubagentToolInput,
    context: ExecutableToolContext,
    snapshot: AgentProfileCatalogSnapshot | undefined,
    capturedLaunchPolicy: DispatchLaunchPolicy,
    runInBackground: boolean,
    workspaceRoots: RuntimeWorkspaceRoots | undefined,
    admittedRootValidation?: {
      readonly identity: {
        readonly workspaceId: string;
        readonly runtimeId: string;
        readonly generation: string;
      };
      readonly requested: RuntimeWorkspaceRoots;
      readonly resolved: RuntimeWorkspaceRoots;
      readonly externalPaths: readonly string[];
    },
  ): Promise<ExecutableToolResult> {
    return this.workAdmission.run('agent-run-prepare', async () => {
      if (!runInBackground) {
        return this.executionAdmitted(args, context, snapshot, capturedLaunchPolicy, runInBackground, workspaceRoots, admittedRootValidation);
      }
      const releaseLaunchSlot = await this.acquireBackgroundLaunchSlot(context.signal);
      try {
        return await this.executionAdmitted(args, context, snapshot, capturedLaunchPolicy, runInBackground, workspaceRoots, admittedRootValidation);
      } finally {
        releaseLaunchSlot();
      }
    });
  }

  private async executionAdmitted(
    args: SubagentToolInput,
    context: ExecutableToolContext,
    snapshot: AgentProfileCatalogSnapshot | undefined,
    capturedLaunchPolicy: DispatchLaunchPolicy,
    runInBackground: boolean,
    workspaceRoots: RuntimeWorkspaceRoots | undefined,
    admittedRootValidation?: {
      readonly identity: {
        readonly workspaceId: string;
        readonly runtimeId: string;
        readonly generation: string;
      };
      readonly requested: RuntimeWorkspaceRoots;
      readonly resolved: RuntimeWorkspaceRoots;
      readonly externalPaths: readonly string[];
    },
  ): Promise<ExecutableToolResult> {
    if (!args.resume?.trim()) {
      return this.executeOnce(args, context, snapshot, capturedLaunchPolicy, runInBackground, workspaceRoots, admittedRootValidation);
    }
    const key = `${context.turnId}:${context.toolCallId}`;
    const fingerprint = JSON.stringify(args);
    const previous = this.resumeExecutions.get(key);
    if (previous !== undefined) {
      if (previous.fingerprint !== fingerprint) return { isError: true, output: 'This resume tool call already belongs to a different request. Retry its original arguments.' };
      return previous.promise;
    }
    const promise = this.executeOnce(args, context, snapshot, capturedLaunchPolicy, runInBackground, workspaceRoots, admittedRootValidation);
    this.resumeExecutions.set(key, { fingerprint, promise });
    void promise.then((result) => { if (result.isError) this.resumeExecutions.delete(key); }, () => { this.resumeExecutions.delete(key); });
    return promise;
  }

  private async executeOnce(
    args: SubagentToolInput,
    context: ExecutableToolContext,
    snapshot: AgentProfileCatalogSnapshot | undefined,
    capturedLaunchPolicy: DispatchLaunchPolicy,
    runInBackground: boolean,
    workspaceRoots: RuntimeWorkspaceRoots | undefined,
    admittedRootValidation?: {
      readonly identity: {
        readonly workspaceId: string;
        readonly runtimeId: string;
        readonly generation: string;
      };
      readonly requested: RuntimeWorkspaceRoots;
      readonly resolved: RuntimeWorkspaceRoots;
      readonly externalPaths: readonly string[];
    },
  ): Promise<ExecutableToolResult> {
    const { toolCallId, signal, turnId } = context;
    const callStartedAt = context.foregroundStartedAt ?? Date.now();
    try {
      signal.throwIfAborted();
      let runLabel = args.description;
      const requestedProfileName = args.profile?.length ? args.profile : undefined;
      const requestedRoute = args.route?.trim();
      const resumeAgentId = args.resume?.trim();
      const isResume = resumeAgentId !== undefined && resumeAgentId.length > 0;

      if (isResume && requestedProfileName !== undefined) {
        return { output: RESUME_WITH_TYPE_UNAVAILABLE, isError: true };
      }
      if (isResume && requestedRoute !== undefined) {
        return { output: 'Cannot set route when resuming an existing agent.', isError: true };
      }

      const allowBackground = this.canRunInBackground();
      if (runInBackground && !allowBackground) {
        return { output: BACKGROUND_AGENT_UNAVAILABLE, isError: true };
      }
      const timeoutMs = resolveSubagentTimeoutMs(this.config);
      const resumeOperationId = isResume ? `resume:${this.callerAgentId}:${turnId}:${toolCallId}` : undefined;
      let resolvedExistingChild: DispatchChild | undefined;
      if (resumeOperationId !== undefined) {
        const child = await this.dispatch.resolveOwnedChild({ kind: 'agent', agentId: this.callerAgentId }, resumeAgentId!);
        resolvedExistingChild = child;
        runLabel ??= [child.meta?.userLabel, child.meta?.displayName, child.name]
          .map((label) => label?.trim()).find(Boolean) ?? child.profileName;
        const saved = readResumeRecord((await this.metadata.read()).agents?.[child.agentId], resumeOperationId);
        if (saved !== undefined) {
          assertResumeFingerprint(saved.fingerprint, resumeFingerprint({ kind: 'prompt', prompt: args.prompt }, {
            signal, requesterAgentId: this.callerAgentId, allowParentNotify: args.allow_parent_notify, sourceRef: args.source_ref,
            description: runLabel,
            endpoint: args.endpoint,
            toolOverride: { tools: args.tools, disallowedTools: args.disallowed_tools },
            bindingOverride: { modelAlias: args.model_alias, thinkingEffort: args.effort,
              allowModelChange: args.allow_model_change, newWindow: args.new_window, contextMode: args.context_mode,
              executorInstance: args.executor_instance },
          }));
          const task = saved.taskId === undefined ? undefined : await this.tasks.getTaskSnapshot(saved.taskId);
          if (task !== undefined) {
            return { output: `task_id: ${saved.taskId}\nagent_id: ${child.agentId}\nactual_profile: ${child.profileName}\nstatus: ${task.status}\nresume_operation_id: ${resumeOperationId}\nnext_step: This resume was already started. Use TaskOutput to read its original result.`,
              isError: task.status === 'failed' || task.status === 'killed' || task.status === 'timed_out' };
          }
        }
      }
      if (runLabel === undefined) return { output: DESCRIPTION_REQUIRED, isError: true };
      const needsFs = args.profile_file !== undefined || admittedRootValidation !== undefined;
      const runtimeLease = this.runtime.acquire(needsFs ? ['process', 'fs'] : ['process']);
      if (admittedRootValidation !== undefined) {
        const liveIdentity = runtimeLease.runtime.identity;
        if (
          liveIdentity.workspaceId !== admittedRootValidation.identity.workspaceId
          || liveIdentity.runtimeId !== admittedRootValidation.identity.runtimeId
          || liveIdentity.generation !== admittedRootValidation.identity.generation
        ) {
          runtimeLease.dispose();
          return { output: 'Runtime changed after workspace root admission. Retry the tool call.', isError: true };
        }
        try {
          const currentInherited = inspectAgentWorkspaceRoots(this.runtime, this.workspace);
          const rechecked = await this.workspaceRootAccesses(
            runtimeLease.runtime,
            currentInherited,
            admittedRootValidation.requested,
          );
          const admittedAdd = admittedRootValidation.resolved.additionalDirs ?? [];
          const recheckedAdd = rechecked.roots.additionalDirs ?? [];
          const rootsMatch =
            rechecked.roots.workDir === admittedRootValidation.resolved.workDir
            && recheckedAdd.length === admittedAdd.length
            && recheckedAdd.every((dir, index) => dir === admittedAdd[index]);
          const admittedExternal = new Set(admittedRootValidation.externalPaths);
          const externalCovered = rechecked.externalPaths.every((path) => admittedExternal.has(path));
          if (!rootsMatch || !externalCovered) {
            runtimeLease.dispose();
            return { output: 'Workspace root target changed after admission. Retry the tool call.', isError: true };
          }
        } catch (error) {
          runtimeLease.dispose();
          return { output: error instanceof Error ? error.message : 'Workspace root validation failed after admission.', isError: true };
        }
      }

      const controller = new AbortController();
      const abortBeforeRegister = (): void => {
        controller.abort(signal.reason);
      };
      if (!runInBackground || args.context_mode === 'compact') {
        signal.addEventListener('abort', abortBeforeRegister, { once: true });
        if (signal.aborted) abortBeforeRegister();
      }

      let handle: SubagentHandle;
      let resolveRunTask!: (taskId: string | undefined) => void;
      const runTask = new Promise<string | undefined>((resolve) => { resolveRunTask = resolve; });
      try {
        handle = await this.launch(args, runLabel, toolCallId, turnId, controller, runtimeLease.runtime, snapshot, capturedLaunchPolicy, runTask, workspaceRoots, resolvedExistingChild);
      } catch (error) {
        resolveRunTask(undefined);
        signal.removeEventListener('abort', abortBeforeRegister);
        this.log.warn('subagent launch failed', {
          toolCallId,
          runInBackground,
          operation: isResume ? 'resume' : 'spawn',
          profile: requestedRoute ?? requestedProfileName ?? resolveDefaultSubagentProfileName(this.config),
          resumeAgentId: isResume ? resumeAgentId : undefined,
          error,
        });
        throw error;
      } finally {
        runtimeLease.dispose();
      }
      const finishTaskRegisterPhase = this.startAgentRunPhase(toolCallId, 'task_register');

      let taskId: string | undefined;
      let preRegisterDetachedReason: 'steered' | 'timeout' | undefined;
      try {
        const resumeRecord = resumeOperationId === undefined ? undefined
          : readResumeRecord((await this.metadata.read()).agents?.[handle.agentId], resumeOperationId);
        const allocatedTaskId = resumeRecord?.taskId ?? (resumeRecord === undefined ? undefined : this.tasks.allocateTaskId?.('agent'));
        if (resumeRecord !== undefined && allocatedTaskId !== undefined) {
          await writeResumeRecord(this.metadata, handle.agentId, { ...resumeRecord, taskId: allocatedTaskId });
        }
        const callerPolicy = resolveForegroundCallerPolicy({
          scope: this.scopeContext,
          goals: this.goals?.current,
          toolPolicy: this.toolPolicy,
        });
        const preRegisterElapsedMs = Math.max(0, Date.now() - callStartedAt);
        const hasTotalTimeout = timeoutMs !== undefined && timeoutMs > 0;
        const rawRemainingTotalMs = hasTotalTimeout ? timeoutMs - preRegisterElapsedMs : undefined;
        const remainingTotalTimeoutMs =
          hasTotalTimeout ? Math.max(1, rawRemainingTotalMs!) : timeoutMs;
        const mainDetachCapActive = !runInBackground && callerPolicy.autoBackgroundMainWait;
        const remainingMainDetachMs = mainDetachCapActive
          ? MAIN_FOREGROUND_AUTO_DETACH_MS - preRegisterElapsedMs
          : undefined;
        const totalAlreadyExpired = hasTotalTimeout && rawRemainingTotalMs! <= 0;
        const steeredBeforeRegister =
          !runInBackground &&
          (this.isMainCaller || allowBackground) &&
          !signal.aborted &&
          !totalAlreadyExpired &&
          context.executionPauseSignal?.aborted !== true &&
          context.steerSignal?.aborted === true;
        const autoDetachedBeforeRegister =
          mainDetachCapActive &&
          !signal.aborted &&
          !totalAlreadyExpired &&
          remainingMainDetachMs !== undefined &&
          remainingMainDetachMs <= 0;
        if (steeredBeforeRegister) preRegisterDetachedReason = 'steered';
        else if (autoDetachedBeforeRegister) preRegisterDetachedReason = 'timeout';
        const startDetached = runInBackground || preRegisterDetachedReason !== undefined;
        const foregroundTimeoutMs = startDetached
          ? remainingTotalTimeoutMs
          : mainDetachCapActive
            ? hasTotalTimeout
              ? Math.min(remainingTotalTimeoutMs!, Math.max(1, remainingMainDetachMs!))
              : Math.max(1, remainingMainDetachMs!)
            : remainingTotalTimeoutMs;
        const registerOptions: RegisterAgentTaskOptions = {
          taskId: allocatedTaskId,
          ownerTurnId: turnId,
          detached: startDetached,
          timeoutMs: foregroundTimeoutMs,
          detachTimeoutMs: remainingTotalTimeoutMs,
          detachTimeoutMode: 'total_budget',
          autoBackgroundOnTimeout: !startDetached && allowBackground,
          signal: startDetached ? undefined : context.taskOwnerSignal ?? signal,
          steerSignal: startDetached ? undefined : (this.isMainCaller || allowBackground ? context.steerSignal : undefined),
        };
        taskId = this.tasks.registerTask(
          new SubagentTask(
            handle,
            runLabel,
            controller,
            handle.name === undefined
              ? undefined
              : { taskName: handle.name, agentType: handle.profileName },
            () => {
              try {
                return this.lifecycle.get(handle.agentId)?.accessor.get(IAgentProfileService).getParentSteering?.();
              } catch {
                return undefined;
              }
            },
          ),
          registerOptions,
        );
        signal.removeEventListener('abort', abortBeforeRegister);
        if (resumeRecord !== undefined) await writeResumeRecord(this.metadata, handle.agentId, { ...resumeRecord, taskId });
        await this.dispatch.recordRun(handle.agentId, taskId, handle.sourceRef, resumeRecord?.operationId);
        const requester = this.lifecycle.get(this.callerAgentId);
        if (requester !== undefined) {
          emitAgentRunSpawned(requester, handle.agentId, {
            profileName: handle.profileName,
            name: handle.name,
            parentToolCallId: toolCallId,
            description: runLabel,
            runInBackground,
            model: handle.model,
            thinkingEffortExplicit: handle.thinkingEffortExplicit,
            executorId: handle.executorId,
            executorProtocol: handle.executorProtocol,
            taskId,
          });
          await requester.accessor
            .get(IEventDispatcher)
            ?.dispatch(new SubagentStarted({ subagentId: handle.agentId, taskId }));
        }
        resolveRunTask(taskId);
      } catch (error) {
        resolveRunTask(taskId);
        controller.abort();
        void handle.completion.catch(() => {});
        signal.removeEventListener('abort', abortBeforeRegister);
        this.log?.warn('background agent task registration failed', {
          toolCallId,
          agentId: handle.agentId,
          profile: handle.profileName,
          error,
        });
        const message = error instanceof Error ? error.message : String(error);
        return {
          output:
            isError2(error) && error.code === ErrorCodes.TASK_LIMIT_EXCEEDED
              ? 'Too many background tasks are already running.'
              : message,
          isError: true,
        };
      } finally {
        finishTaskRegisterPhase();
      }

      if (runInBackground) {
        return {
          allowsTurnEndWithSendMessage: true,
          output: this.withMainProfileNotice(handle, formatBackgroundAgentResult(taskId, handle, runLabel)),
        };
      }

      if (preRegisterDetachedReason !== undefined) {
        const output = formatBackgroundAgentResult(taskId, handle, runLabel);
        const trailingNote = preRegisterDetachedReason === 'steered'
          ? 'New input ended this foreground wait. Read the new input before deciding what to do next. The subagent has not been stopped; completion still arrives via automatic notification.'
          : 'Foreground wait moved to background; the subagent has not been stopped and completion arrives via automatic notification. Do independent work or end the turn.';
        return {
          allowsTurnEndWithSendMessage: true,
          output: this.withMainProfileNotice(handle, `${output}\n${trailingNote}`),
        };
      }

      if (this.isMainCaller || allowBackground) context.onForegroundTaskStart?.(taskId);
      else context.onForegroundTaskStart?.(taskId, { steerDetachable: false });
      const { completion: _completion, ...facts } = handle;
      return await this.waitForAgent({ kind: 'agent', taskId, handle: facts, runLabel, timeoutMs }, context);
    } catch (error) {
      if (isError2(error) && error.code === ErrorCodes.DISPATCH_LIMIT_EXCEEDED) {
        return { output: JSON.stringify({ code: error.code, message: error.message, details: error.details }), isError: true };
      }
      if (isError2(error) && error.code === ErrorCodes.AGENT_ALREADY_RUNNING) {
        return { output: `subagent error: ${error.message}. Use AgentSend to give it this input while it runs.`, isError: true };
      }
      return { output: `subagent error: ${launchErrorMessage(error, signal)}`, isError: true };
    }
  }

  resumeExecutionWait(_args: SubagentToolInput, ctx: ExecutableToolContext): Promise<ExecutableToolResult> {
    const wait = ctx.executionWait;
    if (wait?.kind !== 'agent') throw new Error2(ErrorCodes.REQUEST_INVALID, 'The saved agent wait is invalid');
    return this.waitForAgent(wait, ctx);
  }

  private async waitForAgent(wait: Extract<import('#/tool/toolContract').ExecutionTaskWait, { kind: 'agent' }>, ctx: ExecutableToolContext): Promise<ExecutableToolResult> {
    const { taskId, handle, runLabel, timeoutMs } = wait;
    const pause = ctx.executionPauseSignal;
    const steer = this.isMainCaller || this.canRunInBackground() ? ctx.steerSignal : undefined;
    const cancelForeground = (): void => {
      const current = this.tasks.getTask(taskId);
      if (current === undefined || current.detached) return;
      if (current.status !== 'running') return;
      const reason = ctx.signal.reason;
      const stopTask = isUserCancellation(reason)
        ? this.tasks.stopByUser(taskId)
        : this.tasks.stop(taskId, reason instanceof Error ? reason.message : reason === undefined ? undefined : String(reason));
      void stopTask.catch(() => {});
    };
    const disposeSteerDetach = attachForegroundSteerDetach(this.tasks, taskId, {
      signal: ctx.signal,
      steerSignal: steer,
      pauseSignal: pause,
    });
    ctx.signal.addEventListener('abort', cancelForeground, { once: true });
    try {
      if (ctx.signal.aborted) cancelForeground();
      const releasePromise = this.tasks.waitForForegroundRelease(taskId);
      const release = pause === undefined ? await releasePromise : await abortable(releasePromise, pause);
      if (release === 'detached' || release === 'timeout_detached') {
        const output = formatBackgroundAgentResult(taskId, handle, runLabel);
        const trailingNote = steer?.aborted === true
          ? 'New input ended this foreground wait. Read the new input before deciding what to do next. The subagent has not been stopped; completion still arrives via automatic notification.'
          : release === 'timeout_detached'
            ? 'Foreground wait moved to background; the subagent has not been stopped and completion arrives via automatic notification. Do independent work or end the turn.'
            : undefined;
        return {
          allowsTurnEndWithSendMessage: true,
          output: this.withMainProfileNotice(handle, trailingNote === undefined ? output : `${output}\n${trailingNote}`),
        };
      }
      return await this.formatForegroundResult(taskId, handle, timeoutMs);
    } catch (error) {
      if (!ctx.signal.aborted && pause?.aborted && error === pause.reason) return { output: '', executionWait: wait };
      throw error;
    } finally {
      disposeSteerDetach();
      ctx.signal.removeEventListener('abort', cancelForeground);
    }
  }

  private async formatForegroundResult(
    taskId: string,
    handle: Omit<SubagentHandle, 'completion'>,
    timeoutMs: number,
  ): Promise<ExecutableToolResult> {
    const info = this.tasks.getTask(taskId);
    if (info?.status === 'completed' && info.cleanupPending !== true) {
      const snapshot = await this.tasks.getOutputSnapshot(taskId, 32 * 1024);
      const large = snapshot.outputSizeBytes > 1024 * 1024;
      const result = large ? snapshot.preview : await this.tasks.readOutput(taskId);
      const parentSteering = (info.kind === 'agent' ? info.parentSteering : undefined) ?? handle.parentSteering;
      if (parentSteering !== undefined && parentSteering.trim().length > 0) {
        this.reminders.appendSystemReminder(
          formatSubagentParentSteering({
            agentId: handle.agentId,
            label: handle.name ?? handle.profileName,
            profile: handle.profileName,
            delivery: 'return',
            content: parentSteering,
          }),
          { kind: 'injection', variant: SUBAGENT_PARENT_STEERING_VARIANT },
        );
      }
      return {
        output: this.withMainProfileNotice(handle, formatForegroundAgentSuccess(taskId, handle, result,
          large ? snapshot : undefined)),
      };
    }
    const timedOut = info?.status === 'timed_out';
    const message = info?.cleanupPending === true && info.stopReason !== undefined
      ? formatSubagentStoppedMessage(info.stopReason)
      : timedOut
        ? `Agent timed out after ${formatSubagentTimeoutDescription(timeoutMs)}.`
        : formatSubagentStoppedMessage(info?.stopReason);
    return {
      output: this.withMainProfileNotice(handle, formatForegroundAgentFailure(taskId, handle, message, timedOut && info?.cleanupPending !== true)),
      isError: true,
    };
  }
}

registerAgentToolService(ISubagentTool, SubagentTool, {
  name: 'AgentRun',
  domain: 'subagent',
  requiredRuntimeCapabilities: ['process'],
});

export function bindingResultLines(handle: Omit<SubagentHandle, 'completion'> & Partial<Pick<SubagentHandle, 'completion'>>): string[] {
  const bindingAdvisories = handle.bindingAdvisories ?? [];
  return [
    `actual_profile: ${handle.profileName}`,
    ...(handle.sourceRef === undefined ? [] : [`source_ref: ${handle.sourceRef.refId}`, `source_message_id: ${handle.sourceRef.messageId}`]),
    ...(handle.model === undefined ? [] : [`actual_model: ${handle.model}`]),
    ...(handle.profileSource === 'profile-file' ? ['profile_source: profile_file'] : []),
    ...(handle.dispatchDecision === undefined ? [] : [
      ...(handle.dispatchDecision.policyMode === 'fixed' ? [] : [`dispatch_policy: ${handle.dispatchDecision.policyMode}`]),
      ...(handle.dispatchDecision.selectionKind === 'profile' ? [] : [`selection_kind: ${handle.dispatchDecision.selectionKind}`]),
      ...(handle.dispatchDecision.selectionOrigin === 'explicit' ? [] : [`selection_origin: ${handle.dispatchDecision.selectionOrigin}`]),
      ...(handle.dispatchDecision.recommendationStatus === 'preferred' || handle.dispatchDecision.recommendationStatus === 'unconfigured'
        ? [] : [`recommendation_status: ${handle.dispatchDecision.recommendationStatus}`]),
      ...(handle.dispatchDecision.advisoryDeviation ? ['recommendation_deviation: true'] : []),
      ...(handle.dispatchDecision.fallback === undefined
        ? []
        : [`recommendation_fallback: ${handle.dispatchDecision.fallback}`]),
    ]),
    ...(handle.modelSelection === 'auto' ? ['model_selection: auto'] : []),
    ...(handle.thinkingEffort !== undefined && (handle.modelSelection === 'auto' || handle.thinkingEffortSource !== undefined)
      ? [`thinking_effort: ${handle.thinkingEffort}`] : []),
    ...(handle.thinkingEffort !== undefined && handle.thinkingEffortSource !== undefined
      ? [`thinking_effort_source: ${handle.thinkingEffortSource}`] : []),
    ...(handle.routeDetached === true ? ['route_status: detached'] : []),
    ...(bindingAdvisories.length === 0 ? [] : [
      `binding_advisory_count: ${String(bindingAdvisories.length)}`,
      `binding_advisory_first: ${JSON.stringify(bindingAdvisories[0])}`,
      `binding_advisories: ${JSON.stringify(bindingAdvisories)}`,
    ]),
    ...(handle.parentNotify === 'disabled' ? ['parent_notify: disabled'] : []),
  ];
}

function formatBackgroundAgentResult(
  taskId: string,
  handle: Omit<SubagentHandle, 'completion'>,
  description: string,
): string {
  return [
    `task_id: ${taskId}`,
    handle.queued === true ? 'status: queued' : 'status: running',
    `agent_id: ${handle.agentId}`,
    ...bindingResultLines(handle),
    'automatic_notification: true',
    `description: ${description}`,
    ...(handle.queued === true
      ? ['next_step: The agent is finishing earlier work. This prompt is saved and starts once after that turn ends; do not send it again.']
      : []),
  ].join('\n');
}

function formatForegroundAgentSuccess(
  taskId: string,
  handle: Omit<SubagentHandle, 'completion'>,
  result: string,
  snapshot?: AgentTaskOutputSnapshot,
): string {
  return [
    `task_id: ${taskId}`,
    `agent_id: ${handle.agentId}`,
    ...bindingResultLines(handle),
    'status: completed',
    ...(snapshot === undefined ? [] : [
      `output_size_bytes: ${snapshot.outputSizeBytes}`,
      `preview_bytes: ${snapshot.previewBytes}`,
      `truncated: ${snapshot.truncated}`,
      `full_output_available: ${snapshot.fullOutputAvailable}`,
      ...(snapshot.outputPath === undefined ? [
        'The preview is incomplete and no complete output file is available.',
      ] : [
        `output_path: ${snapshot.outputPath}`,
        'Read the output file for the complete result, or use TaskOutput with offset and max_bytes to read it in pages.',
      ]),
    ]),
    '',
    snapshot === undefined ? '[summary]' : '[output_preview_tail]',
    result,
  ].join('\n');
}

function formatForegroundAgentFailure(
  taskId: string,
  handle: Omit<SubagentHandle, 'completion'>,
  message: string,
  timedOut: boolean,
): string {
  const lines = [
    `task_id: ${taskId}`,
    `agent_id: ${handle.agentId}`,
    ...bindingResultLines(handle),
    'status: failed',
    '',
    `subagent error: ${message}`,
  ];
  if (timedOut) {
    lines.push(
      `resume_hint: Continue with AgentRun(resume="${handle.agentId}", prompt="continue"). Use agent_id only; do not set profile. The subagent retains its prior context; redo any unfinished tool call if its result was lost.`,
    );
  }
  return lines.join('\n');
}

function launchErrorMessage(error: unknown, signal: AbortSignal): string {
  if (isUserCancellation(signal.reason)) return USER_INTERRUPTED_SUBAGENT_MESSAGE;
  if (isAbortError(error)) return formatSubagentStoppedMessage(errorMessage(signal.reason));
  return error instanceof Error ? error.message : String(error);
}

function formatSubagentStoppedMessage(reason: string | undefined): string {
  const normalized = reason?.trim();
  if (normalized === userCancellationReason().message) return USER_INTERRUPTED_SUBAGENT_MESSAGE;
  if (normalized === undefined || normalized.length === 0) return SUBAGENT_STOPPED_MESSAGE;
  return `${SUBAGENT_STOPPED_MESSAGE} Reason: ${normalized}`;
}

function errorMessage(error: unknown): string | undefined {
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  return undefined;
}

function containsRuntimePath(runtime: Runtime, root: string, candidate: string): boolean {
  const relative = runtime.path.relative(root, candidate);
  return relative === '' || (
    relative !== '..' &&
    !relative.startsWith(`..${runtime.path.separator}`) &&
    !runtime.path.isAbsolute(relative)
  );
}

function watchQueuedResume(
  child: IAgentScopeHandle,
  promptId: string,
  signal: AbortSignal,
  onQueued: () => void,
): (() => void) | undefined {
  const getOptional = <T>(id: ServiceIdentifier<T>): T | undefined => {
    try {
      return child.accessor.get(id);
    } catch (error) {
      if (error instanceof Error && error.message === `[invokeFunction] unknown service '${String(id)}'`) return undefined;
      throw error;
    }
  };
  const childPrompts = getOptional(IAgentPromptService);
  const childEvents = getOptional(IEventBus);
  const childWire = getOptional(IWireService);
  if (childPrompts === undefined || childEvents === undefined || childWire === undefined) return undefined;
  const childCompaction = getOptional(IAgentFullCompactionService);
  let stopped = false;
  const subs: Array<{ dispose(): void }> = [];
  const isQueuedBehind = (): boolean => {
    const snapshot = childPrompts.list();
    const pendingEntry = snapshot.pending.find((item) => item.id === promptId);
    if (pendingEntry === undefined) return false;
    return snapshot.active !== undefined
      || (snapshot.launching !== undefined && snapshot.launching.id !== promptId)
      || snapshot.hold !== undefined
      || (pendingEntry.queueIndex !== undefined && pendingEntry.queueIndex > 0)
      || snapshot.pending[0]?.id !== promptId
      || (childCompaction !== undefined && childCompaction.compacting !== null);
  };
  let disposed = false;
  const disposeSubs = (): void => {
    for (const sub of subs) sub.dispose();
    subs.length = 0;
  };
  const check = (): void => {
    if (stopped || disposed || signal.aborted || !isQueuedBehind()) return;
    stopped = true;
    disposeSubs();
    void childWire.flush().catch(() => undefined).then(() => {
      if (!disposed && !signal.aborted && isQueuedBehind()) onQueued();
    });
  };
  subs.push(
    childEvents.subscribe(PromptQueued, (event) => {
      if (event.promptId === promptId) check();
    }),
    childEvents.subscribe(PromptSubmitted, (event) => {
      if (event.promptId === promptId && event.status === 'queued') check();
    }),
    childEvents.subscribe(PromptEnqueued, (event) => {
      if (event.promptId === promptId) {
        check();
        queueMicrotask(check);
      }
    }),
  );
  check();
  return () => {
    disposed = true;
    stopped = true;
    disposeSubs();
  };
}
