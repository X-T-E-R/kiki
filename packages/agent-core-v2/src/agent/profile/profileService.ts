import { resolveModelDisplayName } from '#/app/sessionLegacy/sessionModel';
import { adhocEndpointModelId } from '@kiki/protocol';
import { IAdhocEndpointVault } from '#/session/adhocEndpoint/adhocEndpointVault';
import { materializeAdhocModel, materializeAdhocRequester } from '#/session/adhocEndpoint/adhocEndpointRuntime';
import { resolveEndpointBinding, endpointThinking, assertEndpointConstraints } from '#/session/adhocEndpoint/endpointBinding';
import { assertEndpointSourceTrusted } from '#/session/adhocEndpoint/endpointConsent';
import { IWorkspaceService } from '#/app/workspace/workspace';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { IRequestAdmission } from '#/kosong/model/requestAdmission';
import { captureProfileModelMenu, normalizeAgentProfile, type RequestParams } from '@kiki/agent-profiles/agentProfile';
import { isNativeTarget } from '@kiki/agent-profiles/nativeTarget';
import { resolveNativeTargetBinding } from '#/session/subagent/nativeTargetBinding';
import { loadSteeringSources } from '#/agent/cognition/steeringBinding';
import { resolveResumeContextMode } from '#/agent/modelSwitch/modelSwitch';
import * as hostPath from 'node:path';
import { composeRecipeLayers, recipeReferences, recipeRevisionContent } from '#/app/recipes/recipeOverlay';
import { isRecipeFileReference, resolveRecipeFileLocator } from '#/app/recipes/recipePrimitives';
import { resolveModelRecipeReference } from '#/app/recipes/recipeReferenceResolution';
import { snapshotRecipeModelSettings } from '#/app/recipes/recipeModelSettings';
import type { AgentPromptDiagnostics, ExecutionBinding, ExecutionSchedule, ExecutionSelection, ExecutorInstanceChoice, ExecutorLaunch, ExecutorLaunchPatch } from '@kiki/protocol';
import { AGENT_EXECUTOR_OVERRIDES_SECTION, type AgentExecutorOverridesConfig } from '#/app/agentExecutor/executorOverrides';
import { AGENT_EXECUTOR_INSTANCES_SECTION, type AgentExecutorInstances } from '#/app/agentExecutor/executorInstances';
import { isQuotaExhaustedTurnError, mergeExecutorOptions, resolveExecutorSchedule, winningScheduleChoice, type ScheduleInstanceView } from '#/app/agentExecutor/executorSchedule';
import { turnKey } from '#/agent/loop/turnOps';
import { IHarnessQuotaService } from '#/app/plugin/harnessQuota';
import { resolveSelectedExecutionBinding } from './executionBinding';
import { agentExecutorBindingFingerprint, agentExecutorBindingMatches, agentExecutorSameFamilyBindingMatches, type AgentExecutorDescriptor } from '#/app/agentExecutor/agentExecutor';
import { brokenOriginalResumeRefusal } from '#/agent/execution/execution';
import { ExecutorSessionUpdated, externalExecutorKey, externalStateForGeneration } from '#/agent/execution/externalExecutorOps';
import { resolveExecutorPrompt } from '@kiki/agent-profiles/executorPrompt';
import { frozenRecipeDiagnostics, promptConfigurationChannels } from './promptDiagnostics';
import { llmRequestTraceKey } from '#/agent/llmRequester/llmRequestOps';
import {
  bindingAdvisoryKey,
  type BindingAdvisory,
} from '@kiki/agent-profiles/bindingAdvisory';
import {
  modelAliasResolverForExecutor,
  type ExecutorBinding,
  type ExecutorValidationResult,
} from '@kiki/agent-profiles/ports';

import { type CollectionView } from '#/_base/di/collection';
import { createHash } from 'node:crypto';
import { applyFileCallerCeiling, freezeBoundProfile, freezePromptInputs, validPromptInputs, recoverLegacyPromptFields, type BoundProfile } from './boundProfile';
import { assertResearchExecutor, RESEARCH_READONLY_TOOLS } from './executionRestriction';
import { assertNativeToolOverride, effectiveToolBinding, mergeToolBindingOverride } from './toolBinding';
import { Disposable } from '#/_base/di/lifecycle';
import { ISessionMetadata, type AgentMeta } from '#/session/sessionMetadata/sessionMetadata';
import { ref, type LiveRef } from '#/_base/di/instantiation';
import { ILogService } from '#/_base/log/log';
import { timeRestorePhase } from '#/session/agentLifecycle/restoreTiming';
import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { defineState } from '#/state/state';
import { UNKNOWN_CAPABILITY, type ModelCapability } from '#/kosong/contract/capability';
import {
  type SamplingOptions,
  type ServiceTier,
  type ThinkingEffort,
} from '#/kosong/contract/provider';
import { IModelAliasService, type ResolvedModelAlias } from '#/app/modelAliases/modelAlias';
import { MODEL_SWITCH_SECTION, type ModelSwitchPreferencesConfig } from '#/app/modelSwitchPreferences/configSection';
import { IModelCatalog, type Model } from '#/kosong/model/catalog';
import { modelWithUsage } from '#/kosong/model/parameters';
import { IModelService } from '#/kosong/model/model';
import { type ModelOverrides } from '#/kosong/model/model.types';
import { type ModelRequestParams } from '#/kosong/model/modelRequester';
import { IProtocolAdapterRegistry } from '#/kosong/protocol/protocol';
import {
  derivedBindingThinkingEffort,
  drivesThinkingThroughTraits,
  modelSupportsThinkingEffort,
  isRecognizedThinkingEffort,
  normalizeRequestedThinkingEffort,
  resolveForcedThinkingEffort,
  resolveThinkingEffortForModel,
  resolveThinkingEffortNearestForModel,
  resolveThinkingKeep,
  requiresStrictThinkingValidation,
  type ThinkingConfig,
} from '#/kosong/model/thinking';
import { MODELS_SECTION, THINKING_SECTION } from '#/app/kosongConfig/configSection';
import {
  DEFAULT_AGENT_PROFILE_NAME,
  type AgentProfile,
  type AgentProfileContext,
  type EnvironmentDisclosureSnapshot,
  type ResolvedAgentProfileRoute,
} from '#/app/agentProfileCatalog/agentProfileCatalog';
import { IBuiltinAgentProfileLoader } from '#/app/agentProfileCatalog/builtinAgentProfileLoader';
import { IAgentProfileRegistry } from '#/app/agentProfileCatalog/agentProfileRegistry';
import { ErrorCodes, Error2 } from "#/errors";
import { IAgentIdentity } from '#/app/agentIdentity/agentIdentity';
import {
  IAgentExecutorRegistry,
  type ResolvedAgentExecutor,
} from '#/app/agentExecutor/agentExecutor';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IAgentLifecycleService, MAIN_AGENT_ID } from '#/session/agentLifecycle/agentLifecycle';
import { IOptionalCapabilityPolicy } from '#/app/optionalCapability/policy';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import { IProviderService } from '#/kosong/provider/provider';
import {
  isUntrustedTrustTier,
  UNTRUSTED_MODEL_SWITCH_NOTICE,
  type ProviderTrustTier,
} from '#/kosong/provider/trustTier';
import { resolveAgentEffectiveTrustTier } from './trustTier';
import { AGENTS_SECTION, type AgentsConfig } from '#/session/agentCollaboration/configSection';
import {
  injectDelegationContext,
  resolveDelegationSnippet,
  resolveDelegationPosition,
  type DelegationPosition,
} from '#/agent/profile/delegationContext';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IConfigService } from '#/app/config/config';
import { IAgentMemorySnapshot, type MemoryPersonaContext } from '#/app/memory/memorySnapshot';
import { IPersonaStore } from '#/app/persona/personaStore';
import { IAgentExecutionService } from '#/agent/execution/execution';
import { IAgentLoopService } from '#/agent/loop/loop';
import type { PersonaSnapshot } from '@kiki/agent-profiles/personaFile';
import {
  applyPersonaPrompt,
  hasDefaultIdentityParagraph,
  PERSONA_PROMPT_MARKER,
  personaExamplesWereTruncated,
  renderPersonaBlock,
} from './personaPrompt';
import { PROMPT_SECTION, type PromptConfig } from '#/app/prompt/configSection';
import { appendSharedPromptField } from '#/app/promptField/builtinPromptFields';
import {
  IPromptFieldRegistry,
  type ResolvedPromptFieldOverrides,
} from '#/app/promptField/promptFieldRegistry';
import { customPromptVariables } from '@kiki/agent-profiles/promptConfig';
import { renderPrompt } from '@kiki/agent-profiles/renderPrompt';
import { agentProfileFromFile } from '@kiki/agent-profiles/agentProfileFromFile';
import { resolveAgentProfileRoute } from '@kiki/agent-profiles/agentProfileRoute';
import { restoreProfileFileSources } from '#/session/dispatch/profileFile';
import { loadMainAgentProfileFile } from '#/workspace/workspaceAgentProfileLoader/explicitAgentProfileLoaderService';
import type { LoopControl } from '#/agent/loop/configSection';
import { IAgentRuntimeService, inspectAgentWorkspaceRoots } from '#/agent/runtimeBinding/agentRuntime';
import { RuntimeWorkspaceView } from '#/runtime/runtimeWorkspaceView';
import { IHostClock } from '#/os/interface/hostClock';
import { IEventBus } from '#/app/event/eventBus';
import { ContextSpliced } from '#/agent/contextMemory/contextEvents';
import { projectSpaceIdentity } from '#/app/bootstrap/spaceIdentity';
import { dynamicPromptKey, ProfileDynamicSnapshot, dynamicPromptContent, dynamicPromptSnapshotHash, promptSectionHash, stablePromptContext, legacyEnvironmentContext } from './dynamicPrompt';
import { IHostEnvironment } from '#/os/interface/hostEnvironment';
import { IHostFileSystem } from '#/os/interface/hostFileSystem';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import type { ToolSource } from '#/tool/toolContract';
import { ISessionWorkspaceContext } from '#/session/workspaceContext/workspaceContext';
import { ISessionInstructionsProvider } from '#/session/sessionInstructions/instructionsProvider';
import { ISessionSkillCatalog } from '#/session/sessionSkillCatalog/skillCatalog';
import { BUILTIN_SKILL_SOURCE_ID } from '#/app/skillCatalog/skillSource';
import { ISessionAgentProfileCatalog } from '#/session/sessionAgentProfileCatalog/sessionAgentProfileCatalog';
import { ISessionToolPolicy } from '#/session/sessionToolPolicy/sessionToolPolicy';
import { ISessionToolPolicyGate } from '#/session/sessionToolPolicyGate/sessionToolPolicyGate';
import { IPluginService } from '#/app/plugin/plugin';
import { IPluginUsageService } from '#/app/pluginUsage/pluginUsage';
import type { ResolvedAgentProfile, SystemPromptContext } from '#/agent/profile/profile';
import { IAgentStateService } from '#/agent/state/agentState';
import { IAgentAgentsMdReminderService } from '#/agent/agentsMdReminder/agentsMdReminder';
import {
  applyOverlay,
  CognitionFileError,
  hasCognitionContent,
  loadCognitionSlots,
} from '#/agent/cognition/cognitionFiles';
import { selectCognitionConfig, type CognitionBinding } from '#/agent/cognition/cognitionConfig';
import { checkPromptFiles } from './promptFileChecks';

import {
  applyMatchedModelProfilePrompt,
  declaresModelProfilePrompt,
  resolveModelProfileEntry,
  resolveProfileThinkingDefault,
  mergeModelParameters,
  mergeRecipeOptions,
  modelPromptLayers,
} from '#/app/agentProfileCatalog/modelProfileOverlay';
import {
  aliasIdentity,
  applyLease,
  applySpawnPolicy,
  intersectSpawnPolicy,
} from '#/app/agentProfileCatalog/applySubagentLease';
import { resolveSnapshotProfileDefinition } from '#/app/agentProfileCatalog/subagentDispatch';
import type {
  SpawnConstraints,
  SubagentLease,
} from '#/app/agentProfileCatalog/subagentLease';
import {
  resolveMainModelCandidate,
  resolveMainThinkingCandidate,
} from '#/agent/profile/mainModelCandidate';
import {
  findBlockingUnboundModelHold,
  formatUnboundModelHoldMessage,
  readUnboundModelHolds,
} from '#/app/agentProfileCatalog/unboundModelHolds';
import {
  pinBindingAdvisory,
  roleBindingAdvisories,
  roleConstraintsFromProfile,
} from '#/session/subagent/modelConstraints';
import { assertSubagentModelNotDenied, INHERIT_MODEL_ALIAS } from '#/session/subagent/configSection';
import { ITelemetryService } from '#/app/telemetry/telemetry';
import { IAgentTelemetryContextService } from '#/app/telemetry/agentTelemetryContext';
import { IEventDispatcher } from '#/state/eventDispatcher';
import {
  extractAgentsMdPathsFromSystemPrompt,
  filterGlobalAgentsMd,
  prepareSystemPromptContext,
  type LoadedAgentsMd,
} from './context';
import type {
  ApplyProfileOptions,
  BindAgentInput,
  BindingConstraintInput,
  BindingSelectionValue,
  ProfileBindingSnapshot,
  ProfileData,
  ProfileModelContext,
  ProfileServiceOptions,
  ProfileSetEffortResult,
  ProfileSetModelResult,
  ProfileUpdateData,
} from './profile';
import { IAgentProfileService, ProfileError, ProfileErrors } from './profile';
import { mergeExecutorPrompt, renderExternalPrompt } from './externalPrompt';
import { resolveProfilePromptFields } from './promptFieldSnapshot';
import { IRecipeService } from '#/app/recipes/recipes';
import { TOOLS_SECTION, type ToolsConfig } from '#/agent/toolPolicy/configSection';
import { isToolActiveComposed, findInactiveToolPatterns, literalToolNames, type InactiveToolPattern } from '#/agent/toolPolicy/evaluate';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import {
  AgentToolContribution,
  getAgentToolContributions,
} from '#/agent/toolRegistry/toolContribution';
import {
  foldProfileActiveToolsBind,
  foldProfileBind,
  profileActiveToolsKey,
  ConfigUpdate,
  ProfileBind,
  profileKey,
  ToolsResetActiveTools,
  ToolsSetActiveTools,
  ToolsPolicyRefreshed,
  WarningIssued,
  type ActiveToolsState,
  type ConfigUpdatePayload,
  type ProfileBindPayload,
  type ProfileModelState,
} from './profileOps';

import { AgentStatusUpdated } from '#/agent/usage/usageEvents';

export interface WarningEvent {
  readonly type: 'warning';
  readonly message: string;
  readonly code?: string;
  readonly advisory?: BindingAdvisory;
}

function describeInactiveToolPattern(
  context: string,
  field: string,
  issue: InactiveToolPattern,
): string {
  switch (issue.kind) {
    case 'unknown-tool':
      return `Tool pattern "${issue.pattern}" in ${context} ${field} does not match any registered or built-in tool; it will never activate anything.`;
    case 'wildcard-not-mcp':
      return `Tool pattern "${issue.pattern}" in ${context} ${field} uses wildcards, which only match MCP tools (names starting with "mcp__"); it will never activate anything.`;
    case 'incomplete-mcp-name':
      return `Tool pattern "${issue.pattern}" in ${context} ${field} matches no tool; use "${issue.pattern}__*" to match the whole MCP server.`;
  }
}

export const PLUGIN_SECTIONS_MAX_BYTES = 64 * 1024;

export const EXTERNAL_DRIVER_CAPABILITY: ModelCapability = Object.freeze({
  image_in: true,
  video_in: false,
  audio_in: false,
  thinking: false,
  tool_use: true,
  max_context_tokens: 0,
  max_input_tokens: 0,
});

const NATIVE_SSH_SYSTEM_PROMPT =
  'SSH tools can target a configured remote host with the host argument or an ssh://host/path URI. ' +
  'Use host: "local" to explicitly target this machine. Remote hosts have independent filesystems and permission rules. ' +
  'Do not assume a remote path refers to a local file.';

export const profileActiveToolNamesOverlayKey = defineState<readonly string[] | undefined>(
  'profile.activeToolNamesOverlay',
  () => undefined as readonly string[] | undefined,
);
export const profileAgentsMdWarningKey = defineState<string | undefined>(
  'profile.agentsMdWarning',
  () => undefined as string | undefined,
);
export const profileEmittedThinkingEffortWarningsKey = defineState<Set<string>>(
  'profile.emittedThinkingEffortWarnings',
  () => new Set(),
);
export const profileEmittedToolPatternWarningsKey = defineState<Set<string>>(
  'profile.emittedToolPatternWarnings',
  () => new Set(),
);
export const profileEmittedPluginBudgetWarningsKey = defineState<Set<string>>(
  'profile.emittedPluginBudgetWarnings',
  () => new Set(),
);

export class AgentProfileService extends Disposable implements IAgentProfileService {
  declare readonly _serviceBrand: undefined;

  private optionsValue: ProfileServiceOptions = {};
  private endpointRequester: { key: string; requester: import('#/kosong/model/modelRequester').ModelRequester } | undefined;
  private readonly extraActiveTools = new Set<string>();

  private get activeToolNames(): ActiveToolsState {
    const override = this.profileState.toolOverride?.tools;
    if (override !== undefined && override.length === 0) return override;
    const base = override ?? this.activeToolNamesOverlay ?? this.baseActiveToolNames;
    if (base === undefined || this.extraActiveTools.size === 0) return base;
    let merged: string[] | undefined;
    for (const name of this.extraActiveTools) {
      if (base.includes(name)) continue;
      merged ??= [...base];
      merged.push(name);
    }
    return merged ?? base;
  }

  private get baseActiveToolNames(): ActiveToolsState {
    const source = this.profileState.boundProfile?.toolsSource;
    if (this.agentScope.agentId === 'main' && this.agentScope.parentAgentId === undefined
      && (source === 'inherited-default' || source === 'builtin-default')) return this.builtinProfiles.getDefault().tools;
    return this.states.get(profileActiveToolsKey) as ActiveToolsState;
  }

  private activeProfile: ResolvedAgentProfile | undefined;
  private activeProfileDefinitionId: string | undefined;
  private readonly emittedBindingAdvisories = new Set<string>();
  private delegationPosition: DelegationPosition = 'main';
  private delegationPositionResolved = false;
  private cognitionBinding: CognitionBinding | undefined;
  private cognitionRevision = 0;
  private boundPromptDiagnostics: AgentPromptDiagnostics | undefined;
  private promptFieldSnapshot: ResolvedPromptFieldOverrides = { values: {}, fields: [] };

  private personaSnapshot: PersonaSnapshot | undefined;
  private readonly emittedPersonaWarnings = new Set<string>();
  private frozenSkillListing: string | undefined;
  private frozenPluginSections: string | undefined;
  private frozenPluginBlocks: Map<string, string> | undefined;
  private pluginUsageDirty = true;
  private pluginBlockRefresh: Set<string> | 'all' = new Set();
  private systemPromptRefreshTail: Promise<void> = Promise.resolve();
  private promptLayoutMigrationPending = false;
  private activeMetadataMerge: {
    readonly merge: (current: AgentMeta) => Partial<AgentMeta>;
    synced: boolean;
    found: boolean;
  } | undefined;

  constructor(
    @IEventDispatcher private readonly dispatcher: IEventDispatcher,
    @ITelemetryService private readonly telemetry: ITelemetryService,
    @IAgentTelemetryContextService private readonly telemetryContext: IAgentTelemetryContextService,
    @IConfigService private readonly config: IConfigService,
    @IPromptFieldRegistry private readonly promptFields: IPromptFieldRegistry,
    @IModelCatalog private readonly modelCatalog: IModelCatalog,
    @IAdhocEndpointVault private readonly endpointVault: IAdhocEndpointVault,
    @IRequestAdmission private readonly requestAdmission: IRequestAdmission,
    @IAtomicDocumentStore private readonly documents: IAtomicDocumentStore,
    @IWorkspaceService private readonly registeredWorkspaces: IWorkspaceService,
    @IModelService private readonly models: IModelService,
    @IAgentExecutorRegistry private readonly executors: IAgentExecutorRegistry,
    @IProtocolAdapterRegistry private readonly protocolAdapters: IProtocolAdapterRegistry,
    @IAgentRuntimeService private readonly runtime: IAgentRuntimeService,
    @IHostClock private readonly clock: IHostClock,
    @ISessionContext private readonly sessionContext: ISessionContext,
    @IBootstrapService private readonly bootstrap: IBootstrapService,
    @IHostFileSystem private readonly hostFs: IHostFileSystem,
    @IHostEnvironment private readonly hostEnv: IHostEnvironment,
    @ISessionWorkspaceContext private readonly workspace: ISessionWorkspaceContext,
    @ISessionAgentProfileCatalog private readonly catalog: ISessionAgentProfileCatalog,
    @IAgentProfileRegistry private readonly profileRegistry: IAgentProfileRegistry,
    @ISessionSkillCatalog private readonly skillCatalog: ISessionSkillCatalog,
    @ISessionInstructionsProvider private readonly instructions: ISessionInstructionsProvider,
    @ISessionToolPolicy private readonly sessionToolPolicy: ISessionToolPolicy,
    @ISessionToolPolicyGate private readonly toolPolicyGate: ISessionToolPolicyGate,
    @IAgentToolRegistryService private readonly toolRegistry: IAgentToolRegistryService,
    @AgentToolContribution private readonly toolContributions: CollectionView<AgentToolContribution>,
    @IBuiltinAgentProfileLoader private readonly builtinProfiles: IBuiltinAgentProfileLoader,
    @IAgentStateService private readonly states: IAgentStateService,
    @IPluginService private readonly plugins: IPluginService,
    @IAgentIdentity private readonly identity: IAgentIdentity,
    @IAgentAgentsMdReminderService private readonly agentsMdReminder: IAgentAgentsMdReminderService,
    @IAgentScopeContext private readonly agentScope: IAgentScopeContext,
    @IAgentMemorySnapshot private readonly memorySnapshot: IAgentMemorySnapshot,
    @ISessionMetadata private readonly metadata: ISessionMetadata,
    @ref(ILogService) private readonly log: LiveRef<ILogService>,
    @IPersonaStore private readonly personas?: IPersonaStore,
    @IEventBus eventBus?: IEventBus,
    @IPluginUsageService private readonly pluginUsage?: IPluginUsageService,
    @IRecipeService private readonly recipes?: IRecipeService,
    @IHarnessQuotaService private readonly quota?: IHarnessQuotaService,
    @ref(IProviderService) private readonly providersRef?: LiveRef<IProviderService>,
    @ref(IAgentLifecycleService) private readonly lifecycleRef?: LiveRef<IAgentLifecycleService>,
    @ref(IOptionalCapabilityPolicy) private readonly optionalCapabilityRef?: LiveRef<IOptionalCapabilityPolicy>,
    @ref(IAgentContextMemoryService) private readonly contextMemoryRef?: LiveRef<IAgentContextMemoryService>,
    @ref(IModelAliasService) private readonly modelAliasesRef?: LiveRef<IModelAliasService>,
    @ref(IAgentLoopService) private readonly loopRef?: LiveRef<IAgentLoopService>,
    @ref(IAgentExecutionService) private readonly executionRef?: LiveRef<IAgentExecutionService>,
  ) {
    super();
    this.delegationPosition = resolveDelegationPosition(
      this.agentScope.agentId,
      undefined,
      this.agentScope.isBranch === true ? { branch: 'true' } : undefined,
    );
    this.states.contributeState(profileKey);
    this.states.contributeState(dynamicPromptKey);
    if (eventBus !== undefined) this._register(eventBus.subscribe(ContextSpliced, (event) => {
      if (event.deleteCount > 0 && event.messages.some((message) => message.origin?.kind === 'compaction_summary')) {
        this.promptLayoutMigrationPending = true;
      }
    }));
    this.states.contributeState(profileActiveToolsKey);
    this.states.contributeState(profileActiveToolNamesOverlayKey);
    this.states.contributeState(profileAgentsMdWarningKey);
    this.states.contributeState(profileEmittedThinkingEffortWarningsKey);
    this.states.contributeState(profileEmittedToolPatternWarningsKey);
    this.states.contributeState(profileEmittedPluginBudgetWarningsKey);
    this.configure({});
    this._register(this.dispatcher.hooks.onDidRestore.register('profile-memory-view', async (_ctx, next) => {
      this.syncRestoredPersona();
      this.syncOptionalCapabilityTrustTier();
      await next();
    }));
    this._register(
      this.sessionToolPolicy.onDidChange((event) => {
        event.waitUntil(this.refreshSystemPrompt());
      }),
    );
    this._register(
      this.instructions.onDidChange(() => {
        void this.refreshSystemPrompt();
      }),
    );
    this._register(
      this.config.onDidSectionChange(({ domain }) => {
        if (domain === PROMPT_SECTION || domain === MODELS_SECTION || domain === AGENTS_SECTION) {
          this.promptConfigurationSignature = 'invalidated';
        }
        if (domain === TOOLS_SECTION) {
          this.publishToolPatternWarnings();
          void this.refreshSystemPrompt();
        }
      }),
    );
    this._register(this.models.onDidChangeModels(() => {
      this.republishStatus();
    }));
    this._register(this.promptFields.onDidChange(() => {
      this.promptConfigurationSignature = 'invalidated';
    }));
    this._register(
      this.skillCatalog.onDidChange((sourceId) => {
        if (sourceId === BUILTIN_SKILL_SOURCE_ID) {
          void this.refreshSystemPrompt();
        }
        this.pluginUsageDirty = true;
      }),
    );
    this._register(this.plugins.onDidReload((event) => {
      if (!pluginUsage?.enabled()) return;
      if (event.affected === undefined) this.pluginBlockRefresh = 'all';
      else if (this.pluginBlockRefresh !== 'all') for (const id of event.affected) this.pluginBlockRefresh.add(id);
      this.frozenPluginSections = undefined;
      this.pluginUsageDirty = true;
    }));
    if (pluginUsage !== undefined) this._register(pluginUsage.onDidChange((event) => {
      if (event.workspaceId !== this.sessionContext.workspaceId ||
        (event.sessionId !== undefined && event.sessionId !== this.sessionContext.sessionId)) return;
      this.frozenPluginSections = undefined;
      this.pluginUsageDirty = true;
    }));
  }

  private get activeToolNamesOverlay(): readonly string[] | undefined {
    return this.states.get(profileActiveToolNamesOverlayKey);
  }

  private set activeToolNamesOverlay(value: readonly string[] | undefined) {
    this.states.set(profileActiveToolNamesOverlayKey, value);
  }

  private get agentsMdWarning(): string | undefined {
    return this.states.get(profileAgentsMdWarningKey);
  }

  private set agentsMdWarning(value: string | undefined) {
    this.states.set(profileAgentsMdWarningKey, value);
  }

  private get emittedThinkingEffortWarnings(): Set<string> {
    return this.states.get(profileEmittedThinkingEffortWarningsKey);
  }

  private get emittedToolPatternWarnings(): Set<string> {
    return this.states.get(profileEmittedToolPatternWarningsKey);
  }

  private get emittedPluginBudgetWarnings(): Set<string> {
    return this.states.get(profileEmittedPluginBudgetWarningsKey);
  }

  configure(options: ProfileServiceOptions): void {
    this.optionsValue = {
      emitStatusUpdated: options.emitStatusUpdated ?? this.optionsValue.emitStatusUpdated,
    };
  }

  update(changed: ProfileUpdateData): void {
    const { activeToolNames, ...requestedConfigChanged } = changed;
    let configChanged = requestedConfigChanged;
    if (
      this.isExternalExecutor &&
      (configChanged.modelAlias !== undefined || configChanged.thinkingLevel !== undefined)
    ) {
      const binding = this.requireValidBinding(
        this.validateBinding({
          modelAlias: configChanged.modelAlias,
          thinkingEffort: configChanged.thinkingLevel,
        }),
      );
      configChanged = {
        ...configChanged,
        modelAlias: binding.modelAlias,
        thinkingLevel: binding.thinkingEffort ?? this.profileState.thinkingLevel,
        thinkingEffortExplicit: configChanged.thinkingEffortExplicit ?? (configChanged.thinkingLevel === undefined ? undefined : true),
      };
    }
    if (
      changed.profileName !== undefined &&
      this.activeProfile?.name !== changed.profileName
    ) {
      this.activeProfile = undefined;
      this.activeProfileDefinitionId = undefined;
    }
    if (Object.keys(configChanged).length > 0) {
      void this.dispatcher.dispatch(new ConfigUpdate(this.resolveConfigPayload(configChanged)));
      this.afterConfigDispatch(configChanged);
    }
    if (activeToolNames !== undefined) {
      this.setActiveTools(activeToolNames);
    }
  }

  private bindUnchanged(payload: ProfileBindPayload): boolean {
    const state = this.profileState;
    if (state.profileName === undefined) return false;
    return canonicalWireEqual(
      state,
      foldProfileBind(state, { ...payload, renderGeneration: state.renderGeneration }),
    ) && canonicalWireEqual(
      this.states.get(profileActiveToolsKey),
      foldProfileActiveToolsBind(this.states.get(profileActiveToolsKey), payload),
    );
  }

  applyBindingSnapshot(snapshot: ProfileBindingSnapshot): void {
    const executionRestriction = this.profileState.executionRestriction ?? snapshot.executionRestriction;
    const allowParentNotify = snapshot.allowParentNotify ?? this.profileState.allowParentNotify;
    assertResearchExecutor(executionRestriction, snapshot.executorId);
    const persona = freezePersonaSnapshot(snapshot.persona);
    this.personaSnapshot = persona;
    this.memorySnapshot.configurePersona(snapshot.memoryReadContext ?? memoryPersonaContext(persona));
    this.activeProfile = undefined;
    this.promptConfigurationSignature = undefined;
    this.cognitionBinding = undefined;
    this.boundPromptDiagnostics = undefined;
    this.activeProfileDefinitionId = snapshot.profileDefinitionId;
    this.activeToolNamesOverlay = undefined;
    const agentsMdPaths = extractAgentsMdPathsFromSystemPrompt(snapshot.systemPrompt);
    const bind = new ProfileBind({
      endpoint: snapshot.endpoint,
      driver: snapshot.driver,
      execution: snapshot.execution,
      toolOverride: snapshot.toolOverride,
      memoryReadContext: snapshot.memoryReadContext,
      executionRestriction,
      allowParentNotify,
      personaId: snapshot.personaId,
      personaRevision: snapshot.personaRevision,
      personaOverrides: snapshot.personaOverrides,
      persona,
      roomPrompt: snapshot.roomPrompt,
      modelAlias: snapshot.modelAlias,
      modelBinding: snapshot.modelBinding,
      profileName: snapshot.profileName,
      profileDefinitionId: snapshot.profileDefinitionId,
      routeId: snapshot.routeId,
      lockedModelAlias: snapshot.lockedModelAlias,
      lockedThinkingEffort: snapshot.lockedThinkingEffort,
      thinkingEffortExplicit: snapshot.thinkingEffortExplicit,
      executorId: snapshot.executorId,
      executorProtocol: snapshot.executorProtocol,
      executorOptions: snapshot.executorOptions,
      executorPrompt: snapshot.executorPrompt,
      allowKikiSubagents: snapshot.allowKikiSubagents,
      injectKikiMcp: snapshot.injectKikiMcp,
      kikiContext: snapshot.kikiContext,
      executorDescriptorRevision: snapshot.executorDescriptorRevision,
      executorLaunch: snapshot.executorLaunch,
      thinkingEffort: snapshot.thinkingLevel,
      thinkingEffortAdjusted: snapshot.thinkingEffortAdjusted,
      bindingAdvisories: snapshot.bindingAdvisories,
      serviceTier: snapshot.serviceTier,
      requestParams:
        snapshot.requestParams === undefined ? undefined : { ...snapshot.requestParams },
      systemPrompt: snapshot.systemPrompt,
      environmentDisclosure: snapshot.environmentDisclosure,
      renderGeneration: snapshot.renderGeneration,
      agentsMdPaths,
      activeToolNames: snapshot.toolPolicyBase === undefined ? snapshot.activeToolNames : snapshot.toolPolicyBase.tools,
      toolAllowPolicies: snapshot.toolPolicyBase === undefined ? snapshot.toolAllowPolicies : snapshot.toolPolicyBase.toolAllowPolicies,
      disallowedTools: snapshot.toolPolicyBase?.disallowedTools ?? snapshot.disallowedTools ?? [],
      disabledToolGroups: snapshot.disabledToolGroups,
      canSpawnSubagents: snapshot.canSpawnSubagents,
      allowedSubagents: snapshot.allowedSubagents,
      preferredSubagents: snapshot.preferredSubagents,
      denySubagents: snapshot.denySubagents,
      subagentLeases: snapshot.subagentLeases,
      dispatchDecision: snapshot.dispatchDecision,
      spawnPolicy: snapshot.spawnPolicy,
      appliedLease: snapshot.appliedLease,
      boundProfile: snapshot.boundProfile,
    });
    if (!this.bindUnchanged(bind)) {
      void this.dispatcher.dispatch(bind);
    }
    this.afterConfigDispatch({
      modelAlias: snapshot.modelAlias,
      profileName: snapshot.profileName,
      thinkingLevel: snapshot.thinkingLevel,
      systemPrompt: snapshot.systemPrompt,
      environmentDisclosure: snapshot.environmentDisclosure,
      agentsMdPaths,
      disallowedTools: snapshot.disallowedTools ?? [],
    });
    this.agentsMdReminder.seedInjected(agentsMdPaths, inspectAgentWorkspaceRoots(this.runtime, this.workspace).workDir);
  }

  async validateBind(input: BindAgentInput): Promise<void> {
    await this.catalog.ready;
    await this.identity.resolved();
    if (input.driver === 'external') {
      const selectedProfileName = input.profile ?? (input.personaSnapshot ?? await this.loadPersonaSnapshot(input.persona))?.definition.profile;
      if (this.profileName !== undefined && (input.profile !== undefined || input.route !== undefined)) {
        this.assertRouteBindable(input.route);
      }
      if (input.resolvedProfile === undefined && !(input.route === undefined && (selectedProfileName === DEFAULT_AGENT_PROFILE_NAME || selectedProfileName === undefined))) {
        this.catalog.resolveSelection({ profile: selectedProfileName, route: input.route });
      }
      return;
    }
    if (input.execution !== undefined) {
      await this.validateBindExecution(input.execution, input);
      return;
    }
    const persona = input.personaSnapshot ?? await this.loadPersonaSnapshot(input.persona);
    const selectedProfileName = input.profile ?? persona?.definition.profile;
    if (this.profileName !== undefined && (input.profile !== undefined || input.route !== undefined)) {
      this.assertRouteBindable(input.route);
    }
    const selection =
      input.resolvedProfile !== undefined
        ? {
            profile: input.resolvedRoute?.effectiveProfile ?? input.resolvedProfile,
            baseProfile: input.resolvedProfile,
            route: input.resolvedRoute,
          }
        : input.route === undefined && (selectedProfileName === DEFAULT_AGENT_PROFILE_NAME ||
            selectedProfileName === undefined)
          ? (() => {
              const base = this.catalog.getDefault();
              return { profile: base, baseProfile: base, route: undefined };
            })()
          : this.catalog.resolveSelection({ profile: selectedProfileName, route: input.route });
    const endpoint = input.endpoint ?? resolveEndpointBinding(selection.profile, undefined, input.model, this.endpointVault);
    if (endpoint !== undefined && selection.profile.endpoint !== undefined) {
      await assertEndpointSourceTrusted(selection.profile, this.sessionContext.cwd, this.documents, this.registeredWorkspaces,
        { path: { ...hostPath, separator: hostPath.sep }, realpath: (path) => this.hostFs.realpath(path), roots: { workDir: this.sessionContext.cwd, additionalDirs: this.workspace.additionalDirs },
          operatorRoots: [this.bootstrap.homeDir, this.bootstrap.userAgentProfileHomeDir, this.bootstrap.baseHomeDir].flatMap((home) => home === undefined ? [] : [hostPath.join(home, 'agents')]) });
    }
    if (isNativeTarget(selection.profile)) {
      if (input.route !== undefined) throw new Error2(ErrorCodes.REQUEST_INVALID, 'Native engine targets do not have profile routes');
      assertResearchExecutor(this.profileState.executionRestriction ?? input.executionRestriction, selection.profile.executor);
      const native = resolveNativeTargetBinding(selection.profile, {
        modelAlias: input.model ?? undefined,
        thinkingEffort: input.thinking ?? undefined,
        executorInstance: input.executorInstance ?? undefined,
        executorLaunch: input.executorLaunch ?? undefined,
      }, this.config, this.executors);
      await this.validateBindExecution(native.execution.selection, { ...input, resolvedProfile: selection.profile });
      return;
    }
    const inheritedAlias = endpoint === undefined && [
      selection.baseProfile.modelAlias,
      selection.profile.modelAlias,
      selection.route?.lockedModelAlias,
      input.lease?.modelAlias,
      input.model,
      persona?.definition.modelAlias,
    ].some((alias) => alias === INHERIT_MODEL_ALIAS);
    if (inheritedAlias) {
      if (this.agentScope.agentId === MAIN_AGENT_ID || input.delegationPosition === 'main') {
        throw new ProfileError(
          ProfileErrors.codes.MODEL_CONFIG_INVALID,
          `Main agent profile "${selection.baseProfile.name}" cannot use model_alias: inherit because it has no caller agent. Choose a configured model alias instead.`,
        );
      }
      throw new ProfileError(
        ProfileErrors.codes.MODEL_CONFIG_INVALID,
        `Subagent profile "${selection.baseProfile.name}" requires a caller binding to resolve model_alias: inherit; dispatch it through AgentRun.`,
      );
    }
    const executionRestriction = this.profileState.executionRestriction ?? input.executionRestriction;
    const toolOverride = mergeToolBindingOverride(this.profileState.toolOverride, input.toolOverride);
    assertNativeToolOverride(selection.profile.executor, toolOverride);
    assertResearchExecutor(executionRestriction, selection.profile.executor);
    const scheduled = await this.resolveScheduledExecutable(
      selection.profile.executor ?? 'native',
      selection.profile.executorOptions,
      selection.profile,
      input.executorInstance,
      input.executorLaunch,
      input.model ?? persona?.definition.modelAlias ?? selection.route?.lockedModelAlias ?? input.lease?.modelAlias ?? selection.profile.modelAlias,
      input.lockedExecutorId,
    );
    const executor = scheduled.executor;
    assertResearchExecutor(executionRestriction, executor.descriptor.id);
    this.assertInstanceRevision(executor.descriptor);
    const external = executor.descriptor.id !== 'native';
    const resolveId = external ? (id: string): string => id : aliasIdentity(this.models);
    const baseProfile = captureProfileModelMenu(selection.baseProfile, external ? (id) => id : (id) => this.models.resolveId(id));
    const routedProfile = {
      ...selection.profile,
      restrictModelsToMenu: baseProfile.restrictModelsToMenu,
      modelMenuConstraint: baseProfile.modelMenuConstraint,
      modelMenuDiagnostics: baseProfile.modelMenuDiagnostics,
      thinkingEffort: selection.route === undefined ? selection.profile.thinkingEffort : selection.route.lockedThinkingEffort ?? resolveProfileThinkingDefault(
        baseProfile, selection.profile.modelAlias ?? '', resolveId ?? ((id) => id),
      ),
    };
    const leased = applyLease(routedProfile, input.lease, resolveId);
    const constrainedProfile = applyFileCallerCeiling(applySpawnPolicy(leased, input.spawnPolicy, resolveId));
    const effectiveProfile = endpoint === undefined ? constrainedProfile : { ...constrainedProfile,
      modelAlias: adhocEndpointModelId(endpoint), modelProfiles: undefined, modelPromptLayers: undefined, modelPromptBase: undefined,
    };
    const profile = executionRestriction === 'research-readonly'
      ? { ...effectiveProfile, toolAllowPolicies: [...(effectiveProfile.toolAllowPolicies ?? []), RESEARCH_READONLY_TOOLS] }
      : effectiveProfile;
    this.assertRouteBindable(selection.route?.id);
    const delegationPosition = input.delegationPosition ?? await this.resolveCurrentDelegationPosition();
    if (external) {
      const effectivePersona = persona ?? this.personaSnapshot ?? this.profileState.persona;
      if ([profile, ...(profile.modelProfiles ?? [])].some((entry) =>
        entry.serviceTier !== undefined || entry.requestParams !== undefined || entry.contextBudget !== undefined || entry.maxCompletionTokens !== undefined,
      )) {
        throw new Error2(
          ErrorCodes.CONFIG_INVALID,
          `External executor profile "${selection.baseProfile.name}" cannot declare service_tier, request_params, context_budget, or max_completion_tokens; these parameters require native execution`,
        );
      }
      const requested = resolveMainModelCandidate({
        inputModel: input.model,
        personaModelAlias: effectivePersona?.definition.modelAlias,
        routeLockedAlias: selection.route?.lockedModelAlias,
        profileModelAlias: profile.modelAlias,
      });
      const requestedAlias = requested.alias;
      if ((requestedAlias === undefined || requestedAlias === '') && delegationPosition !== 'main') {
        throw new ProfileError(ProfileErrors.codes.MODEL_NOT_CONFIGURED,
          `model is required to bind external executor profile "${selection.baseProfile.name}"`);
      }
      const requestedInputThinking = typeof input.thinking === 'string' ? input.thinking : undefined;
      const requestedThinking = resolveMainThinkingCandidate({
        inputThinking: requestedInputThinking,
        personaThinking: effectivePersona?.definition.thinkingEffort,
        routeLockedThinking: selection.route?.lockedThinkingEffort,
        profileThinking: resolveProfileThinkingDefault(profile, requestedAlias ?? '', (id) => id),
      });
      const validated = this.requireValidBinding(this.executors.validateBinding(executor.descriptor.id, executor.options, {
        modelAlias: requestedAlias,
        thinkingEffort: requestedThinking,
        explicitFields: [
          ...(profile.tools === undefined ? [] : ['tools']),
          ...(profile.disallowedTools === undefined ? [] : ['disallowed_tools']),
          ...(profile.thinkingEffort === undefined && requestedInputThinking === undefined ? [] : ['thinking_effort']),
          ...(profile.serviceTier === undefined ? [] : ['service_tier']),
          ...(profile.requestParams === undefined ? [] : ['request_params']),
          ...(profile.contextBudget === undefined ? [] : ['context_budget']),
          ...(profile.autoCompact === undefined ? [] : ['auto_compact']),
          ...(profile.maxCompletionTokens === undefined ? [] : ['max_completion_tokens']),
        ],
      }));
      if (validated.modelAlias !== undefined && delegationPosition !== 'main') assertSubagentModelNotDenied(this.config, validated.modelAlias);
      return;
    }
    const routeModelAlias = selection.route?.lockedModelAlias;
    if (endpoint === undefined) {
      const holdDoc = await readUnboundModelHolds(this.documents, this.bootstrap);
      if (persona !== undefined) {
        const personaHold = findBlockingUnboundModelHold(
          holdDoc,
          'persona',
          persona.definition.id,
          persona.definition.modelAlias,
          input.model,
        );
        if (personaHold !== undefined) {
          throw new ProfileError(
            ProfileErrors.codes.MODEL_NOT_CONFIGURED,
            formatUnboundModelHoldMessage(personaHold),
          );
        }
      }
      const profileOverride = input.model ?? persona?.definition.modelAlias;
      const profileHold = findBlockingUnboundModelHold(
        holdDoc,
        'profile',
        selection.baseProfile.name,
        routeModelAlias ?? profile.modelAlias,
        profileOverride,
      );
      if (profileHold !== undefined) {
        throw new ProfileError(
          ProfileErrors.codes.MODEL_NOT_CONFIGURED,
          formatUnboundModelHoldMessage(profileHold),
        );
      }
    }
    const requested = resolveMainModelCandidate({
      inputModel: endpoint === undefined ? input.model : adhocEndpointModelId(endpoint),
      personaModelAlias: persona?.definition.modelAlias,
      routeLockedAlias: routeModelAlias,
      profileModelAlias: profile.modelAlias,
      defaultModel: this.config.get<string>('defaultModel'),
    });
    const requestedAlias = requested.alias;
    if (requestedAlias === undefined || requestedAlias === '') {
      throw new ProfileError(
        ProfileErrors.codes.MODEL_NOT_CONFIGURED,
        `model and thinking effort are required to bind profile "${selection.baseProfile.name}" (no default model configured). Provide both model and thinking, or configure a model with a resolvable default effort.`,
      );
    }
    const requestedInputThinking = typeof input.thinking === 'string' ? input.thinking : undefined;
    const resolvedAlias = endpoint === undefined
      ? (input.resolvedAlias ?? this.resolveVirtualAlias(requestedAlias, requestedInputThinking, requestedInputThinking !== undefined ? 'explicit' : 'target'))
      : undefined;
    const alias = resolvedAlias !== undefined ? resolvedAlias.concreteModel : this.resolveModelId(requestedAlias);
    const recipe = await this.selectedRecipe(alias, (profile.executor ?? 'native') !== 'native', profile);
    let model: Model;
    try {
      model = endpoint === undefined ? this.resolveUsageModel(alias, recipe ?? null) : materializeAdhocModel(endpoint, this.endpointVault);
    } catch (error) {
      if (routeModelAlias !== requestedAlias) throw error;
      throw new Error2(
        ErrorCodes.ROUTE_MODEL_ALIAS_MISSING,
        `Agent profile route "${selection.route!.id}" requires unavailable model alias "${routeModelAlias}"`,
        { details: { route: selection.route!.id, modelAlias: routeModelAlias }, cause: error },
      );
    }
    if (resolvedAlias === undefined && requestedInputThinking !== undefined) {
      this.assertThinkingEffortSupported(requestedInputThinking, model, alias);
    }
    const requestedThinking = resolveMainThinkingCandidate({
      inputThinking: requestedInputThinking,
      personaThinking: persona?.definition.thinkingEffort,
      routeLockedThinking: selection.route?.lockedThinkingEffort,
      profileThinking: resolveProfileThinkingDefault(profile, alias, (id) => this.models.resolveId(id)),
    });
    const aliasEffortMismatch =
      resolvedAlias?.effortMismatch ??
      this.config.get<ModelSwitchPreferencesConfig>(MODEL_SWITCH_SECTION)?.effortMismatch ??
      'nearest';
    const thinkingLevel = endpoint !== undefined
      ? endpointThinking(endpoint, requestedInputThinking, selection.profile.thinkingEffort)
      : resolvedAlias !== undefined
        ? resolveThinkingEffortNearestForModel(
            requestedThinking ?? resolvedAlias.targetThinkingEffort,
            model,
            undefined,
            aliasEffortMismatch,
          )
        : this.resolveThinkingEffort(requestedThinking, model, true);
    if (endpoint !== undefined) assertEndpointConstraints(endpoint, thinkingLevel, this.config, [baseProfile, input.lease, input.spawnPolicy]);
    if (delegationPosition !== 'main') {
      assertSubagentModelNotDenied(this.config, alias, this.models);
    }
    this.validatedForcedThinkingEffort(thinkingLevel, model, alias);
    await this.sessionToolPolicy.ready;
    const renderProfile = { ...profile, ...effectiveToolBinding(profile, toolOverride, profile as BoundProfile) };
    await this.assertProfileToolPatterns(renderProfile, input.inheritedUserToolNames, input.unavailableTools);
  }

  async bind(input: BindAgentInput, assertCurrent?: () => void): Promise<void> {
    await this.catalog.ready;
    await this.identity.resolved();
    if (input.driver === 'external') {
      await this.bindExternalDriver(input, assertCurrent);
      return;
    }
    if (input.execution !== undefined) {
      await this.bindExecution(input.execution, input, assertCurrent);
      return;
    }
    const persona = input.personaSnapshot ?? await this.loadPersonaSnapshot(input.persona);
    const selectedProfileName = input.profile ?? persona?.definition.profile;
    const boundProfileName = this.profileName;
    if (
      boundProfileName !== undefined &&
      (input.profile !== undefined || input.route !== undefined)
    ) {
      this.assertRouteBindable(input.route);
    }
    const selection =
      input.resolvedProfile !== undefined
        ? {
            profile: input.resolvedRoute?.effectiveProfile ?? input.resolvedProfile,
            baseProfile: input.resolvedProfile,
            route: input.resolvedRoute,
          }
        : input.route === undefined && (selectedProfileName === DEFAULT_AGENT_PROFILE_NAME ||
            selectedProfileName === undefined)
          ? (() => {
              const base = this.catalog.getDefault();
              return { profile: base, baseProfile: base, route: undefined };
            })()
          : this.catalog.resolveSelection({ profile: selectedProfileName, route: input.route });
    const endpoint = input.endpoint ?? resolveEndpointBinding(selection.profile, undefined, input.model, this.endpointVault);
    if (endpoint !== undefined && selection.profile.endpoint !== undefined) await assertEndpointSourceTrusted(selection.profile, this.sessionContext.cwd, this.documents, this.registeredWorkspaces,
      { path: { ...hostPath, separator: hostPath.sep }, realpath: (path) => this.hostFs.realpath(path), roots: { workDir: this.sessionContext.cwd, additionalDirs: this.workspace.additionalDirs },
        operatorRoots: [this.bootstrap.homeDir, this.bootstrap.userAgentProfileHomeDir, this.bootstrap.baseHomeDir].flatMap((home) => home === undefined ? [] : [hostPath.join(home, 'agents')]) });
    if (isNativeTarget(selection.profile)) {
      if (input.route !== undefined) throw new Error2(ErrorCodes.REQUEST_INVALID, 'Native engine targets do not have profile routes');
      assertResearchExecutor(this.profileState.executionRestriction ?? input.executionRestriction, selection.profile.executor);
      const native = resolveNativeTargetBinding(selection.profile, {
        modelAlias: input.model ?? undefined,
        thinkingEffort: input.thinking ?? undefined,
        executorInstance: input.executorInstance ?? undefined,
        executorLaunch: input.executorLaunch ?? undefined,
      }, this.config, this.executors);
      await this.bindExecution(native.execution.selection, { ...input, resolvedProfile: selection.profile }, assertCurrent);
      return;
    }
    const inheritedAlias = endpoint === undefined && [
      selection.baseProfile.modelAlias,
      selection.profile.modelAlias,
      selection.route?.lockedModelAlias,
      input.lease?.modelAlias,
      input.model,
      persona?.definition.modelAlias,
    ].some((alias) => alias === INHERIT_MODEL_ALIAS);
    if (inheritedAlias) {
      if (this.agentScope.agentId === MAIN_AGENT_ID || input.delegationPosition === 'main') {
        throw new ProfileError(
          ProfileErrors.codes.MODEL_CONFIG_INVALID,
          `Main agent profile "${selection.baseProfile.name}" cannot use model_alias: inherit because it has no caller agent. Choose a configured model alias instead.`,
        );
      }
      throw new ProfileError(
        ProfileErrors.codes.MODEL_CONFIG_INVALID,
        `Subagent profile "${selection.baseProfile.name}" requires a caller binding to resolve model_alias: inherit; dispatch it through AgentRun.`,
      );
    }
    const executionRestriction = this.profileState.executionRestriction ?? input.executionRestriction;
    const allowParentNotify = input.allowParentNotify ?? this.profileState.allowParentNotify ??
      (this.profileState.profileName === undefined ? selection.profile.allowParentNotify : undefined);
    const toolOverride = mergeToolBindingOverride(this.profileState.toolOverride, input.toolOverride);
    assertNativeToolOverride(selection.profile.executor, toolOverride);
    assertResearchExecutor(executionRestriction, selection.profile.executor);
    const scheduled = await this.resolveScheduledExecutable(
      selection.profile.executor ?? 'native',
      selection.profile.executorOptions,
      selection.profile,
      input.executorInstance,
      input.executorLaunch,
      input.model ?? persona?.definition.modelAlias ?? selection.route?.lockedModelAlias ?? input.lease?.modelAlias ?? selection.profile.modelAlias,
      input.lockedExecutorId,
    );
    const executor = scheduled.executor;
    assertResearchExecutor(executionRestriction, executor.descriptor.id);
    this.assertInstanceRevision(executor.descriptor);
    const external = executor.descriptor.id !== 'native';
    const resolveId = external
      ? (id: string): string => id
      : aliasIdentity(this.models);
    const baseProfile = captureProfileModelMenu(selection.baseProfile, external ? (id) => id : (id) => this.models.resolveId(id));
    const routedProfile = {
      ...selection.profile,
      restrictModelsToMenu: baseProfile.restrictModelsToMenu,
      modelMenuConstraint: baseProfile.modelMenuConstraint,
      modelMenuDiagnostics: baseProfile.modelMenuDiagnostics,
      thinkingEffort: selection.route === undefined ? selection.profile.thinkingEffort : selection.route.lockedThinkingEffort ?? resolveProfileThinkingDefault(
        baseProfile, selection.profile.modelAlias ?? '', resolveId ?? ((id) => id),
      ),
    };
    const leased = applyLease(routedProfile, input.lease, resolveId);
    const constrainedProfile = applyFileCallerCeiling(applySpawnPolicy(leased, input.spawnPolicy, resolveId));
    const effectiveProfile = endpoint === undefined ? constrainedProfile : { ...constrainedProfile,
      modelAlias: adhocEndpointModelId(endpoint), modelProfiles: undefined, modelPromptLayers: undefined, modelPromptBase: undefined,
    };
    const profile = executionRestriction === 'research-readonly'
      ? { ...effectiveProfile, toolAllowPolicies: [...(effectiveProfile.toolAllowPolicies ?? []), RESEARCH_READONLY_TOOLS] }
      : effectiveProfile;
    const spawnPolicy = intersectSpawnPolicy(
      input.spawnPolicy,
      selection.profile.spawnConstraints,
      resolveId,
    );
    const subagentLeases = selection.profile.subagentLeases;
    this.assertRouteBindable(selection.route?.id);
    if (external) {
      await this.bindExternal(
        input,
        persona,
        { ...selection, baseProfile },
        profile,
        allowParentNotify,
        spawnPolicy,
        subagentLeases,
        executor,
        scheduled.launch,
        assertCurrent,
      );
      return;
    }
    const routeModelAlias = selection.route?.lockedModelAlias;
    const canonicalRouteModelAlias =
      routeModelAlias === undefined ? undefined : this.resolveModelId(routeModelAlias);
    if (endpoint === undefined) {
      const holdDoc = await readUnboundModelHolds(this.documents, this.bootstrap);
      if (persona !== undefined) {
        const personaHold = findBlockingUnboundModelHold(
          holdDoc,
          'persona',
          persona.definition.id,
          persona.definition.modelAlias,
          input.model,
        );
        if (personaHold !== undefined) {
          throw new ProfileError(
            ProfileErrors.codes.MODEL_NOT_CONFIGURED,
            formatUnboundModelHoldMessage(personaHold),
          );
        }
      }
      const profileOverride = input.model ?? persona?.definition.modelAlias;
      const profileHold = findBlockingUnboundModelHold(
        holdDoc,
        'profile',
        selection.baseProfile.name,
        routeModelAlias ?? profile.modelAlias,
        profileOverride,
      );
      if (profileHold !== undefined) {
        throw new ProfileError(
          ProfileErrors.codes.MODEL_NOT_CONFIGURED,
          formatUnboundModelHoldMessage(profileHold),
        );
      }
    }
    const requested = resolveMainModelCandidate({
      inputModel: endpoint === undefined ? input.model : adhocEndpointModelId(endpoint),
      personaModelAlias: persona?.definition.modelAlias,
      routeLockedAlias: routeModelAlias,
      profileModelAlias: profile.modelAlias,
      defaultModel: this.config.get<string>('defaultModel'),
    });
    const requestedAlias = requested.alias;
    if (requestedAlias === undefined || requestedAlias === '') {
      throw new ProfileError(
        ProfileErrors.codes.MODEL_NOT_CONFIGURED,
        `model and thinking effort are required to bind profile "${selection.baseProfile.name}" (no default model configured). Provide both model and thinking, or configure a model with a resolvable default effort.`,
      );
    }
    const requestedInputThinking = typeof input.thinking === 'string' ? input.thinking : undefined;
    const resolvedAlias = endpoint === undefined
      ? (input.resolvedAlias ?? this.resolveVirtualAlias(requestedAlias, requestedInputThinking, requestedInputThinking !== undefined ? 'explicit' : 'target'))
      : undefined;
    const alias = resolvedAlias !== undefined ? resolvedAlias.concreteModel : this.resolveModelId(requestedAlias);
    this.delegationPosition = input.delegationPosition ?? await this.resolveCurrentDelegationPosition();
    this.delegationPositionResolved = true;
    const recipe = await this.selectedRecipe(alias, (profile.executor ?? 'native') !== 'native', profile);
    let model: Model;
    try {
      model = endpoint === undefined ? this.resolveUsageModel(alias, recipe ?? null) : materializeAdhocModel(endpoint, this.endpointVault);
    } catch (error) {
      if (routeModelAlias !== requestedAlias) throw error;
      throw new Error2(
        ErrorCodes.ROUTE_MODEL_ALIAS_MISSING,
        `Agent profile route "${selection.route!.id}" requires unavailable model alias "${routeModelAlias}"`,
        { details: { route: selection.route!.id, modelAlias: routeModelAlias }, cause: error },
      );
    }

    if (resolvedAlias === undefined && requestedInputThinking !== undefined) {
      this.assertThinkingEffortSupported(requestedInputThinking, model, alias);
    }

    await this.sessionToolPolicy.ready;
    const renderProfile = { ...profile, ...effectiveToolBinding(profile, toolOverride, profile as BoundProfile) };
    const previousModelAlias = this.profileState.modelAlias;
    this.syncOptionalCapabilityTrustTier(alias);
    this.memorySnapshot.invalidate();
    const memoryReadContext = input.memoryReadContext ?? this.profileState.memoryReadContext;
    let context: SystemPromptContext;
    try {
      context = input.deferPromptContext === true
        ? stablePromptContext({
            osKind: this.hostEnv.osKind,
            shellName: this.hostEnv.shellName,
            shellPath: this.hostEnv.shellPath,
            timeZone: this.clock.timeZone(),
            skillActive: this.isToolActiveForProfile(renderProfile, 'Skill'),
            productName: (await this.identity.resolved()).displayName,
            replyStyleGuide: this.bootstrap.args.replyStyleGuide,
          })
        : await this.buildSystemPromptContext(renderProfile, undefined, persona ?? null, alias, memoryReadContext);
    } catch (error) {
      this.syncOptionalCapabilityTrustTier(previousModelAlias);
      this.memorySnapshot.invalidate();
      throw error;
    }
    this.assertRouteBindable(selection.route?.id);
    const requestedThinking = resolveMainThinkingCandidate({
      inputThinking: requestedInputThinking,
      personaThinking: persona?.definition.thinkingEffort,
      routeLockedThinking: selection.route?.lockedThinkingEffort,
      profileThinking: resolveProfileThinkingDefault(profile, alias, (id) => this.models.resolveId(id)),
    });
    const aliasEffortMismatch =
      resolvedAlias?.effortMismatch ??
      this.config.get<ModelSwitchPreferencesConfig>(MODEL_SWITCH_SECTION)?.effortMismatch ??
      'nearest';
    const thinkingLevel = endpoint !== undefined
      ? endpointThinking(endpoint, requestedInputThinking, selection.profile.thinkingEffort)
      : resolvedAlias !== undefined
        ? resolveThinkingEffortNearestForModel(
            requestedThinking ?? resolvedAlias.targetThinkingEffort,
            model,
            undefined,
            aliasEffortMismatch,
          )
        : this.resolveThinkingEffort(requestedThinking, model, true);
    if (endpoint !== undefined) assertEndpointConstraints(endpoint, thinkingLevel, this.config, [baseProfile, input.lease, input.spawnPolicy]);
    const normalizedRequestedThinking = requestedThinking === undefined
      ? undefined
      : normalizeRequestedThinkingEffort(requestedThinking) ?? requestedThinking.trim().toLowerCase();
    const thinkingEffortAdjusted =
      normalizedRequestedThinking !== undefined && normalizedRequestedThinking !== thinkingLevel;

    if (this.delegationPosition !== 'main') {
      assertSubagentModelNotDenied(this.config, alias, this.models);
    }
    const forcedThinking = this.validatedForcedThinkingEffort(thinkingLevel, model, alias);
    const modelSelection = input.bindingSelection?.model ?? {
      source: requested.source === 'input' ? 'dispatch-explicit'
        : requested.source === 'route' ? 'route-default'
          : requested.source === 'default' ? 'config-default' : 'profile-default',
      requestedValue: requestedAlias,
    };
    const profileModelThinking = resolveModelProfileEntry(
      profile.modelProfiles,
      alias,
      (id) => this.models.resolveId(id),
    )?.thinkingEffort;
    const baseThinkingSelection = input.bindingSelection?.thinking ?? {
      source: requestedInputThinking !== undefined ? 'dispatch-explicit'
        : selection.route?.lockedThinkingEffort !== undefined ? 'route-default'
          : profileModelThinking !== undefined ? 'model-profile-default'
            : requestedThinking !== undefined ? 'profile-default' : 'model-default',
      requestedValue: requestedThinking,
    };
    const thinkingSelection = forcedThinking === undefined ? baseThinkingSelection : {
      source: 'environment-forced' as const,
      requestedValue: thinkingLevel,
    };
    const bindingAdvisories = this.collectBindingAdvisories({
      profile: baseProfile,
      profileName: selection.baseProfile.name,
      route: selection.route,
      lease: input.lease,
      spawnPolicy: input.spawnPolicy,
      model: alias,
      aliasRef: resolvedAlias?.aliasName ?? (input.modelBinding?.kind === 'alias' ? input.modelBinding.ref : undefined),
      thinking: forcedThinking ?? thinkingLevel,
      modelSelection,
      thinkingSelection,
      models: this.models,
    });

    await this.assertProfileToolPatterns(renderProfile, input.inheritedUserToolNames, input.unavailableTools);
    const assembled = await this.assembleBoundSystemPrompt(
      renderProfile,
      context,
      alias,
      undefined,
      persona,
      input.roomPrompt ?? this.profileState.roomPrompt,
      recipe ?? null,
      input.preserveUnchangedRenderGeneration === true,
    );
    const systemPrompt = assembled.text;
    this.cacheAgentsMdWarning(context);
    assertCurrent?.();
    this.activeProfile = profile;
    this.activeProfileDefinitionId = selection.baseProfile.definitionId;
    this.activeToolNamesOverlay = undefined;
    this.promptFieldSnapshot = assembled.promptFields;
    this.promptConfigurationSignature = this.promptFieldSignature(profile, alias, assembled.promptFields);
    const bindPayload: ProfileBindPayload = {
      endpoint,
      toolOverride: mergeToolBindingOverride(this.profileState.toolOverride, input.toolOverride),
      memoryReadContext,
      personaId: persona?.definition.id,
      personaRevision: persona?.revision,
      personaOverrides: persona === undefined ? undefined : input.personaOverrides ?? {
        profile: input.profile ?? input.route, model: input.model, thinking: requestedInputThinking,
      },
      persona,
      roomPrompt: input.roomPrompt ?? this.profileState.roomPrompt,
      modelAlias: alias,
      modelBinding: input.modelBinding ?? (
        resolvedAlias !== undefined
          ? {
              kind: 'alias',
              ref: resolvedAlias.aliasName,
              revision: resolvedAlias.revision,
              requestedEffort: requestedThinking ?? null,
              effortSource: requestedThinking !== undefined
                ? 'explicit'
                : resolvedAlias.targetThinkingEffort !== undefined
                  ? 'target'
                  : 'default',
            }
          : { kind: 'concrete', ref: alias }
      ),
      profileName: selection.baseProfile.name,
      profileDefinitionId: selection.baseProfile.definitionId,
      routeId: selection.route?.id,
      lockedModelAlias: canonicalRouteModelAlias,
      lockedThinkingEffort: selection.route?.lockedThinkingEffort,
      executionRestriction,
      allowParentNotify,
      executorId: 'native',
      executorProtocol: 'native',
      executorOptions: undefined,
      executorDescriptorRevision: 'native',
      thinkingEffort: thinkingLevel,
      thinkingEffortExplicit: baseThinkingSelection.source !== 'model-default',
      thinkingEffortAdjusted: thinkingEffortAdjusted ? true : undefined,
      bindingAdvisories,
      serviceTier: profile.serviceTier,
      requestParams:
        profile.requestParams === undefined ? undefined : { ...profile.requestParams },
      systemPrompt,
      environmentDisclosure: assembled.environment,
      agentsMdPaths: extractAgentsMdPathsFromSystemPrompt(systemPrompt),
      activeToolNames: profile.tools,
      toolAllowPolicies: profile.toolAllowPolicies,
      disallowedTools: profile.disallowedTools ?? [],
      disabledToolGroups: profile.disabledToolGroups,
      canSpawnSubagents: profile.canSpawnSubagents,
      allowedSubagents: profile.allowedSubagents,
      preferredSubagents: profile.preferredSubagents,
      denySubagents: profile.denySubagents,
      subagentLeases,
      dispatchDecision: input.dispatchDecision,
      spawnPolicy,
      appliedLease: input.lease,
      boundProfile: { ...freezeBoundProfile(profile, assembled.promptBase, endpoint), promptContextPending: input.deferPromptContext === true ? true : undefined },
    };
    if (!this.bindUnchanged(bindPayload)) {
      await this.dispatcher.dispatch(new ProfileBind(bindPayload));
    }
    if (endpoint !== undefined) this.endpointVault.retain(endpoint);
    this.personaSnapshot = persona;
    this.memorySnapshot.configurePersona(this.profileState.memoryReadContext ?? memoryPersonaContext(persona));
    this.afterConfigDispatch({
      modelAlias: alias,
      profileName: profile.name,
      thinkingLevel,
      systemPrompt,
      disallowedTools: profile.disallowedTools ?? [],
    });
    this.seedAgentsMdReminder(systemPrompt, context);
    this.publishPersonaWarnings(persona, assembled, selection.baseProfile.name);

    this.publishAgentsMdWarning();
    this.publishToolPatternWarnings();
    await this.syncBindingMetadata();
  }

  async resolveFile(path: string): Promise<ResolvedAgentProfile> {
    await this.catalog.ready;
    return loadMainAgentProfileFile({ file: path, cwd: this.sessionContext.cwd,
      osHomeDir: this.bootstrap.osHomeDir, fs: this.hostFs, executors: this.executors,
      defaultProfile: this.catalog.getDefault(), builtinProfile: this.builtinProfiles.getDefault(),
      resolveBase: (name) => this.catalog.get(name),
      baseEntries: this.profileRegistry.entries().filter((entry) => entry.workspaceKey === undefined || entry.workspaceKey === this.sessionContext.workspaceId),
    });
  }

  private assertInstanceRevision(descriptor: AgentExecutorDescriptor): void {
    if (descriptor.instance === undefined || this.profileState.executorId !== descriptor.id
      || this.profileState.executorDescriptorRevision === undefined
      || this.profileState.executorDescriptorRevision === descriptor.revision) return;
    throw new Error2(ErrorCodes.CONFIG_INVALID,
      `Executor instance "${descriptor.label ?? descriptor.id}" changed after this session was bound. Start a new conversation to use the updated configuration.`,
      { details: { executorId: descriptor.id, reason: 'executor_instance_changed' } });
  }

  private canSwitchSessionInstance(
    previousExecutorId: string,
    nextDescriptor: AgentExecutorDescriptor,
    generation: number | undefined,
  ): boolean {
    const prior = externalStateForGeneration(this.states.get(externalExecutorKey), generation);
    if (prior.sessionRef === undefined || prior.sessionRef.ref['localSource'] !== undefined) return false;
    const currentDescriptor = this.executors.get?.(previousExecutorId);
    const currentFamilyId = currentDescriptor?.instance?.source_executor ?? previousExecutorId;
    const nextFamilyId = nextDescriptor.instance?.source_executor ?? nextDescriptor.id;
    if (currentFamilyId !== 'agy-cli' || nextFamilyId !== 'agy-cli') return false;
    const currentHome = currentDescriptor?.homeDir ?? '';
    const savedHome = typeof prior.sessionRef.ref['kikiLaunchHome'] === 'string'
      ? prior.sessionRef.ref['kikiLaunchHome']
      : currentHome;
    if (savedHome !== (nextDescriptor.homeDir ?? '') || currentHome !== (nextDescriptor.homeDir ?? '')) return false;
    const priorNeg = this.executors.lastNegotiated?.(previousExecutorId);
    const nextNeg = this.executors.lastNegotiated?.(nextDescriptor.id);
    if ((priorNeg !== undefined && priorNeg.resume === false && priorNeg.load === false) ||
        (nextNeg !== undefined && nextNeg.resume === false && nextNeg.load === false)) {
      return false;
    }
    return true;
  }

  private async resolveScheduledExecutable(
    requestedExecutor: string,
    profileOptions: unknown,
    profile: { readonly name?: string; readonly definitionId?: string; readonly executor?: string; readonly executorInstance?: ExecutorInstanceChoice; readonly executorLaunch?: ExecutorLaunchPatch } | undefined,
    sessionChoice: ExecutorInstanceChoice | null | undefined,
    sessionLaunch: ExecutorLaunchPatch | null | undefined,
    targetModel: string | undefined,
    lockedExecutorId: string | undefined,
    excludedInstances?: readonly string[],
    freshSessionChoice = false,
  ): Promise<{ readonly executor: ResolvedAgentExecutor; readonly schedule: ExecutionSchedule | undefined; readonly launch: ExecutorLaunch | undefined }> {
    const direct = this.executors.get?.(requestedExecutor);
    const familyId = direct?.instance?.source_executor ?? requestedExecutor;
    const family = this.executors.get?.(familyId);
    if (requestedExecutor === 'native' || family?.protocol === 'native' || direct?.protocol === 'native') {
      return { executor: await this.executors.resolveExecutable(requestedExecutor, profileOptions), schedule: undefined, launch: undefined };
    }
    const overrides = this.config.get<AgentExecutorOverridesConfig>(AGENT_EXECUTOR_OVERRIDES_SECTION);
    const instances = this.config.get<AgentExecutorInstances | undefined>(AGENT_EXECUTOR_INSTANCES_SECTION) ?? {};
    const views: ScheduleInstanceView[] = Object.entries(instances).filter(([, item]) => item.source_executor === familyId).map(([id, item]) => ({
      id, label: item.label, sourceExecutor: item.source_executor, quotaAccountId: item.quota_account_id,
      configuration: item.configuration, proxy: item.proxy, launch: item.launch,
    }));
    const profileMatches = profile?.executor === undefined || profile.executor === familyId || profile.executor === requestedExecutor;
    const effectiveProfileLaunch = profileMatches ? profile?.executorLaunch : undefined;
    const resolved = await resolveExecutorSchedule({
      requestedExecutor, familyId, sessionChoice, sessionLaunch,
      freshSessionChoice,
      profileChoice: profileMatches ? profile?.executorInstance : undefined,
      profileLaunch: effectiveProfileLaunch,
      profileExecutor: profile?.executor,
      profileIdentity: profile?.definitionId ?? profile?.name,
      defaultsChoice: overrides?.[familyId]?.defaults?.executor_instance ?? overrides?.[requestedExecutor]?.defaults?.executor_instance,
      autoContinuationPolicy: overrides?.[familyId]?.defaults?.auto_continuation_policy ?? overrides?.[requestedExecutor]?.defaults?.auto_continuation_policy,
      instances: views,
      quotaSourceId: overrides?.[familyId]?.quotaSource ??
        overrides?.[requestedExecutor]?.quotaSource ??
        (familyId === 'antigravity-acp' ? 'official:antigravity-acp' : undefined),
      previous: {
        schedule: this.profileState.execution?.schedule,
        profileIdentity: this.profileState.profileDefinitionId ?? this.profileState.profileName,
        executorId: this.profileState.executorId,
      },
      excludedInstances,
      lockedExecutorId,
      targetModel,
    }, this.quota === undefined ? undefined : (sourceId) => this.quota!.read(sourceId));
    if (resolved.choice.exhaustedAutoReselection) {
      throw new Error2(
        ErrorCodes.CONFIG_INVALID,
        `No available executor instance with positive quota for "${familyId}" from "${resolved.choice.quotaSourceId ?? 'unconfigured'}" after quota failure.`,
        { details: { executorId: familyId, quotaSourceId: resolved.choice.quotaSourceId, excludedInstances } },
      );
    }
    if (resolved.choice.missingInstance) {
      if (typeof resolved.choice.choice === 'object') {
        throw new Error2(ErrorCodes.CONFIG_INVALID, `Executor account "${resolved.choice.choice.account_id}" is not configured for "${familyId}"`, {
          details: { executorId: familyId, accountId: resolved.choice.choice.account_id },
        });
      }
      throw new Error2(ErrorCodes.CONFIG_INVALID, `Executor instance "${resolved.choice.launchId}" is not configured for "${familyId}"`, { details: { executorId: resolved.choice.launchId } });
    }
    const selected = views.find((item) => item.id === resolved.choice.launchId);
    const profileOptionLayer = effectiveProfileLaunch?.options === null
      ? null
      : (profileOptions === undefined && effectiveProfileLaunch?.options === undefined)
        ? undefined
        : { ...(profileOptions as Record<string, string | number | boolean> | undefined), ...effectiveProfileLaunch?.options };
    const options = mergeExecutorOptions(selected?.launch?.options, profileOptionLayer, sessionLaunch === null ? undefined : sessionLaunch?.options);
    const hasLaunchOverride = effectiveProfileLaunch !== undefined || (sessionLaunch !== undefined && sessionLaunch !== null);
    const persistedLaunch = hasLaunchOverride || Object.keys(resolved.launch).length > 0 ? resolved.launch : undefined;
    const executor = this.executors.resolveScheduled !== undefined && persistedLaunch !== undefined
      ? await this.executors.resolveScheduled(resolved.choice.launchId, persistedLaunch, options)
      : await this.executors.resolveExecutable(resolved.choice.launchId, options ?? profileOptions);
    return { executor, schedule: resolved.schedule, launch: persistedLaunch };
  }

  private async prepareExecutionSelection(requested: ExecutionSelection, input: BindAgentInput) {
    const bound = this.profileState.endpoint;
    const selectedModel = input.model !== undefined ? input.model : requested.overrides?.model;
    const retainedEndpoint = bound !== undefined && requested.executor === 'native'
      && (this.profileState.executorId ?? 'native') === 'native' && this.profileState.driver !== 'external'
      && requested.profile_file === undefined && (requested.profile === undefined || requested.profile === this.profileState.profileName)
      && (input.resolvedProfile === undefined || input.resolvedProfile.name === this.profileState.profileName)
      && (selectedModel === undefined || selectedModel === adhocEndpointModelId(bound)) ? bound : undefined;
    const retainedPolicy = this.profileState.boundProfile;
    const candidate = input.resolvedProfile ?? (retainedPolicy !== undefined && isNativeTarget(retainedPolicy)
      ? normalizeAgentProfile({ ...retainedPolicy, systemPrompt: () => '' }) : undefined);
    const policyProfile = candidate !== undefined && isNativeTarget(candidate)
      && candidate.executor === requested.executor ? candidate : undefined;
    if (policyProfile !== undefined) resolveNativeTargetBinding(policyProfile, {
      modelAlias: input.model ?? requested.overrides?.model ?? undefined,
      thinkingEffort: input.thinking ?? requested.overrides?.thinking ?? undefined,
    }, this.config, this.executors);
    if (retainedEndpoint === undefined && this.agentScope.agentId !== MAIN_AGENT_ID && input.delegationPosition !== 'main' && (policyProfile === undefined || requested.profile !== undefined || requested.profile_file !== undefined)) {
      throw new Error2(ErrorCodes.CONFIG_INVALID, 'Child execution selection requires a native engine dispatch target');
    }
    if (requested.profile !== undefined && requested.profile_file !== undefined) throw new Error2(ErrorCodes.REQUEST_INVALID, 'profile and profile_file are mutually exclusive');
    const selected = retainedEndpoint !== undefined ? undefined : requested.profile_file !== undefined ? await this.resolveFile(requested.profile_file)
      : requested.profile === undefined ? undefined : this.catalog.resolveSelection({ profile: requested.profile }).profile;
    const normalizedRequested = requested.profile_file !== undefined ? { ...requested, profile_file: selected!.sourcePath } : requested;
    const profile = selected === undefined ? undefined : captureProfileModelMenu(selected,
      normalizedRequested.executor === 'native' ? (id) => this.models.resolveId(id) : (id) => id);
    const sameGroup = profile !== undefined && (profile.executor ?? 'native') === normalizedRequested.executor;
    const defaults = this.config.get<AgentExecutorOverridesConfig>(AGENT_EXECUTOR_OVERRIDES_SECTION)?.[normalizedRequested.executor]?.defaults;
    const liveModel = this.profileState.execution === undefined
      && (this.profileState.executorId ?? 'native') === normalizedRequested.executor
      ? this.modelAlias
      : undefined;
    const declaredEndpoint = profile?.endpoint;
    const selectsEndpoint = declaredEndpoint !== undefined && (selectedModel === undefined || selectedModel === adhocEndpointModelId({
      provider_type: declaredEndpoint.provider_type ?? 'openai', base_url: declaredEndpoint.base_url!, model: declaredEndpoint.model! }));
    const selectedEndpoint = normalizedRequested.executor === 'native' && selectsEndpoint
      ? resolveEndpointBinding(profile!, undefined, undefined, this.endpointVault) : undefined;
    const endpointTarget = retainedEndpoint ?? selectedEndpoint;
    const bindingInput = endpointTarget === undefined ? input : { ...input, model: adhocEndpointModelId(endpointTarget),
      thinking: input.thinking !== undefined ? input.thinking : normalizedRequested.overrides?.thinking !== undefined ? normalizedRequested.overrides.thinking
        : retainedEndpoint !== undefined ? this.profileState.thinkingLevel : endpointThinking(endpointTarget, undefined, profile?.thinkingEffort) };
    const execution = resolveSelectedExecutionBinding(normalizedRequested, bindingInput, defaults, profile, this.profileState.execution, {
      model: this.nativeEngineDefaultModel(),
      thinkingFor: (model) => this.nativeEngineDefaultThinking(model),
    }, liveModel);
    if (execution.effective.model === INHERIT_MODEL_ALIAS) throw new ProfileError(ProfileErrors.codes.MODEL_CONFIG_INVALID, 'A main agent execution selection cannot inherit a caller model');
    if (this.profileState.execution === undefined) execution.generation = this.profileState.renderGeneration + 1;
    const role = profile === undefined ? undefined : executionSelectionProfile(profile, normalizedRequested.executor, execution.effective);
    return {
      requested: normalizedRequested,
      retainedEndpoint,
      retainedPolicy,
      policyProfile,
      profile,
      sameGroup,
      defaults,
      selectedEndpoint,
      execution,
      role,
    };
  }

  private async resolveExternalExecutionBinding(
    prepared: Awaited<ReturnType<AgentProfileService['prepareExecutionSelection']>>,
    input: BindAgentInput,
  ) {
    const { requested, profile, policyProfile, role, execution } = prepared;
    assertResearchExecutor(this.profileState.executionRestriction ?? input.executionRestriction, requested.executor);
    if (profile !== undefined && (profile.executor ?? 'native') !== 'native' && [profile, ...(profile.modelProfiles ?? [])].some((entry) =>
      entry.serviceTier !== undefined || entry.requestParams !== undefined || entry.contextBudget !== undefined || entry.maxCompletionTokens !== undefined)) {
      throw new Error2(ErrorCodes.CONFIG_INVALID, `External executor profile "${profile.name}" cannot declare service_tier, request_params, context_budget, or max_completion_tokens; these parameters require native execution`);
    }
    const previousTurn = this.states.get(turnKey).lastEnded;
    const quotaFailed = previousTurn?.reason === 'failed' && isQuotaExhaustedTurnError(previousTurn.error);
    const autoContinuationExcluded = quotaFailed && this.profileState.executorId !== undefined
      ? [this.profileState.executorId === requested.executor ? 'main' : this.profileState.executorId]
      : undefined;
    let scheduled = await this.resolveScheduledExecutable(
      requested.executor,
      role?.executorOptions,
      profile ?? policyProfile,
      requested.overrides?.executor_instance,
      requested.overrides?.executor_launch,
      execution.effective.model,
      input.lockedExecutorId,
      autoContinuationExcluded,
    );
    if (scheduled.executor.descriptor.id !== this.profileState.executorId && this.profileState.executorId !== undefined &&
        this.profileState.execution?.generation === execution.generation) {
      const prior = externalStateForGeneration(this.states.get(externalExecutorKey), this.profileState.execution?.generation);
      if (prior.sessionRef !== undefined && !this.canSwitchSessionInstance(this.profileState.executorId, scheduled.executor.descriptor, this.profileState.execution?.generation)) {
        const preservedSchedule = scheduled.schedule;
        const fallback = await this.resolveScheduledExecutable(
          requested.executor,
          role?.executorOptions,
          profile ?? policyProfile,
          requested.overrides?.executor_instance,
          requested.overrides?.executor_launch,
          execution.effective.model,
          this.profileState.executorId,
        );
        scheduled = {
          ...fallback,
          schedule: preservedSchedule !== undefined && preservedSchedule.choice === 'auto'
            ? {
                ...preservedSchedule,
                instance: fallback.schedule?.instance ?? 'main',
                ...(fallback.schedule?.launch === undefined ? {} : { launch: fallback.schedule.launch }),
              }
            : fallback.schedule,
        };
      }
    }
    const executor = scheduled.executor;
    execution.schedule = scheduled.schedule;
    this.assertInstanceRevision(executor.descriptor);
    const nativeAgent = execution.effective.native_agent;
    if (nativeAgent !== undefined && nativeAgent !== 'engine-default') {
      if (!['acp', 'acp-v1'].includes(executor.descriptor.protocol)) {
        throw new Error2(ErrorCodes.CONFIG_INVALID, `Executor "${requested.executor}" does not support native agent selection`);
      }
      const discovered = this.executors.lastNegotiated?.(executor.descriptor.id);
      const retained = this.profileState.execution?.selection.executor === requested.executor
        && this.profileState.execution.effective.native_agent === nativeAgent
        && this.profileState.executorDescriptorRevision === executor.descriptor.revision;
      if (discovered === undefined && !retained) {
        throw new Error2(ErrorCodes.CONFIG_INVALID, `Executor "${requested.executor}" native agents have not been discovered; keep the current binding and initialize the executor before selecting an agent`);
      }
      if (discovered !== undefined && !discovered.nativeAgents?.includes(nativeAgent)) {
        throw new Error2(ErrorCodes.CONFIG_INVALID, `Executor "${requested.executor}" does not advertise native agent "${nativeAgent}"`);
      }
    }
    const validated = this.requireValidBinding(this.executors.validateBinding(executor.descriptor.id, executor.options, {
      modelAlias: execution.effective.model, thinkingEffort: execution.effective.thinking,
    }));
    return { scheduled, executor, validated };
  }

  private async validateBindExecution(requestedInput: ExecutionSelection, input: BindAgentInput): Promise<void> {
    const prepared = await this.prepareExecutionSelection(requestedInput, input);
    const { requested, retainedEndpoint, retainedPolicy, profile, sameGroup, selectedEndpoint, execution, role } = prepared;
    if (requested.executor === 'native') {
      if (execution.effective.native_agent !== undefined && execution.effective.native_agent !== 'engine-default') {
        throw new Error2(ErrorCodes.CONFIG_INVALID, 'Native Kiki execution does not support vendor agent selection');
      }
      if (retainedEndpoint !== undefined) {
        const resumeBinding = await this.prepareResumeBinding({
          endpoint: retainedEndpoint,
          thinkingEffort: execution.effective.thinking ?? endpointThinking(retainedEndpoint, undefined, retainedPolicy?.thinkingEffort),
        });
        resumeBinding.assertCurrent();
        return;
      }
      await this.validateBind({
        ...input,
        execution: undefined,
        profile: requested.profile,
        resolvedProfile: sameGroup || profile === undefined
          ? requested.profile_file === undefined ? input.resolvedProfile : profile
          : role,
        model: selectedEndpoint === undefined ? execution.effective.model : undefined,
        thinking: execution.effective.thinking,
      });
      return;
    }
    await this.resolveExternalExecutionBinding(prepared, input);
  }

  private async bindExecution(requestedInput: ExecutionSelection, input: BindAgentInput, assertCurrent?: () => void): Promise<void> {
    const prepared = await this.prepareExecutionSelection(requestedInput, input);
    const { requested, retainedEndpoint, retainedPolicy, policyProfile, profile, sameGroup, defaults, selectedEndpoint, execution, role } = prepared;
    if (requested.executor === 'native') {
      if (execution.effective.native_agent !== undefined && execution.effective.native_agent !== 'engine-default') {
        throw new Error2(ErrorCodes.CONFIG_INVALID, 'Native Kiki execution does not support vendor agent selection');
      }
      if (retainedEndpoint !== undefined) {
        const resumeBinding = await this.prepareResumeBinding({ endpoint: retainedEndpoint,
          thinkingEffort: execution.effective.thinking ?? endpointThinking(retainedEndpoint, undefined, retainedPolicy?.thinkingEffort) });
        resumeBinding.assertCurrent();
        assertCurrent?.();
        await this.dispatcher.dispatch(new ConfigUpdate({ ...resumeBinding.config, execution }));
        await resumeBinding.syncMetadata();
        return;
      }
      const clearedThinking = input.thinking === null;
      const resolvedSelection = {
        model: {
          source: execution.sources['model'] === 'session' ? 'dispatch-explicit' as const
            : execution.sources['model'] === 'profile' ? 'profile-default' as const : 'config-default' as const,
          requestedValue: execution.effective.model,
        },
        thinking: {
          source: execution.sources['thinking'] === 'session' ? 'dispatch-explicit' as const
            : execution.sources['thinking'] === 'harness-default' ? 'model-default' as const
              : execution.sources['thinking'] === 'profile' ? 'profile-default' as const : 'config-default' as const,
          requestedValue: execution.effective.thinking,
        },
      };
      await this.bind({ ...input, execution: undefined, profile: requested.profile,
        resolvedProfile: sameGroup || profile === undefined
          ? requested.profile_file === undefined ? input.resolvedProfile : profile
          : role,
        model: selectedEndpoint === undefined ? execution.effective.model : undefined,
        thinking: execution.effective.thinking,
        bindingSelection: clearedThinking || !(sameGroup || profile === undefined) ? resolvedSelection : input.bindingSelection,
      }, assertCurrent);
      this.applyBindingSnapshot({ ...this.data(), execution });
      await this.syncBindingMetadata();
      return;
    }
    const { scheduled, executor, validated } = await this.resolveExternalExecutionBinding(prepared, input);
    const bindingAdvisories = role === undefined ? [] : this.collectBindingAdvisories({
      profile: role, profileName: role.name, model: execution.effective.model ?? '',
      thinking: execution.effective.thinking ?? 'off',
      modelSelection: { source: execution.sources['model'] === 'session' ? 'dispatch-explicit' : 'profile-default', requestedValue: execution.effective.model },
      thinkingSelection: { source: execution.sources['thinking'] === 'session' ? 'dispatch-explicit' : 'profile-default', requestedValue: execution.effective.thinking },
    });
    const executorPrompt = mergeExecutorPrompt(defaults?.executor_prompt, role?.executorPrompt, requested.executor);
    execution.sources['executor_prompt'] = role?.executorPrompt !== undefined ? 'profile' : defaults?.executor_prompt !== undefined ? 'harness-settings' : 'harness-default';
    for (const field of ['delivery', 'include', 'body', 'append'] as const) {
      execution.sources[`executor_prompt.${field}`] = (role?.executorPrompt?.per_engine?.[requested.executor]?.[field] ?? role?.executorPrompt?.[field]) !== undefined ? 'profile'
        : (defaults?.executor_prompt?.per_engine?.[requested.executor]?.[field] ?? defaults?.executor_prompt?.[field]) !== undefined ? 'harness-settings' : 'harness-default';
    }
    const hasPrompt = role !== undefined || executorPrompt !== undefined;
    const context = hasPrompt ? await this.buildSystemPromptContext(role, undefined, null) : {};
    const includesFields = resolveExecutorPrompt(executorPrompt, requested.executor).include.some((id) => id.startsWith('system.') || id.startsWith('delegation.'));
    const fields = !includesFields ? { values: {}, fields: [] } : role !== undefined
      ? await this.resolvePromptFieldSnapshot(role, execution.effective.model ?? '')
      : await this.promptFields.resolve({ global: { surface: 'global', overrides: this.config.get<PromptConfig>(PROMPT_SECTION)?.overrides },
        context: { executor: requested.executor, modelAlias: execution.effective.model, delegationPosition: 'main' } });
    const renderContext = { ...this.states.get(dynamicPromptKey)?.context ?? context, space: projectSpaceIdentity(this.bootstrap), persona: '', promptVariables: this.config.get<PromptConfig>(PROMPT_SECTION)?.variables, promptFields: fields.values };
    const body = role === undefined ? '' : modelPromptLayers(role).reduce((text, layer) => applyMatchedModelProfilePrompt(text,
      layer.entries, execution.effective.model ?? '', (id) => id, 'main'), role.renderSystemPrompt(renderContext).text);
    const systemPrompt = hasPrompt ? renderExternalPrompt({ executor: requested.executor, executorPrompt }, renderContext,
      fields, body) : '';
    const previous = this.profileState.execution;
    if (previous?.generation === execution.generation) {
      const sameInstanceOrSwitchable = this.profileState.executorDescriptorRevision === executor.descriptor.revision ||
        (this.profileState.executorId !== undefined && this.canSwitchSessionInstance(this.profileState.executorId, executor.descriptor, execution.generation));
      const effectiveDefinitionId = (role ?? policyProfile)?.definitionId;
      const sameContext = this.profileState.systemPrompt === systemPrompt && sameInstanceOrSwitchable &&
        JSON.stringify(this.profileState.executorPrompt) === JSON.stringify(executorPrompt) && this.profileState.profileDefinitionId === effectiveDefinitionId;
      if (sameContext && this.profileState.executorDescriptorRevision === executor.descriptor.revision && JSON.stringify(previous) === JSON.stringify(execution)) return;
      if (!sameContext) execution.generation++;
    }
    assertCurrent?.();
    const prior = previous?.generation === execution.generation ? this.states.get(externalExecutorKey) : undefined;
    const previousBinding = this.data();
    this.activeProfile = role;
    this.activeProfileDefinitionId = role?.definitionId;
    this.activeToolNamesOverlay = undefined;
    this.personaSnapshot = undefined;
    this.cognitionBinding = undefined;
    this.boundPromptDiagnostics = undefined;
    this.promptFieldSnapshot = { values: {}, fields: [] };
    this.promptConfigurationSignature = undefined;
    this.memorySnapshot.configurePersona(undefined);
    const executionBind = new ProfileBind({
      execution, bindingAdvisories, executorId: executor.descriptor.id, executorProtocol: executor.descriptor.protocol,
      executorOptions: executor.options, executorDescriptorRevision: executor.descriptor.revision,
      executorLaunch: scheduled.launch,
      profileName: (role ?? policyProfile)?.name, profileDefinitionId: (role ?? policyProfile)?.definitionId,
      modelAlias: validated.modelAlias, thinkingEffort: (validated.thinkingEffort ?? 'off') as ThinkingEffort,
      thinkingEffortExplicit: execution.effective.thinking !== undefined,
      executorPrompt, kikiContext: execution.effective.kiki_context,
      allowKikiSubagents: execution.effective.allow_kiki_subagents,
      injectKikiMcp: execution.effective.inject_kiki_mcp,
      systemPrompt, agentsMdPaths: [], disallowedTools: (role ?? policyProfile)?.disallowedTools ?? [],
      activeToolNames: policyProfile?.tools, toolAllowPolicies: policyProfile?.toolAllowPolicies,
      disabledToolGroups: policyProfile?.disabledToolGroups,
      allowParentNotify: input.allowParentNotify,
      executionRestriction: this.profileState.executionRestriction ?? input.executionRestriction,
      canSpawnSubagents: executionCanSpawnSubagents((role ?? policyProfile)?.canSpawnSubagents, execution),
      allowedSubagents: (role ?? policyProfile)?.allowedSubagents, preferredSubagents: (role ?? policyProfile)?.preferredSubagents,
      denySubagents: (role ?? policyProfile)?.denySubagents, subagentLeases: (role ?? policyProfile)?.subagentLeases,
      spawnPolicy: input.spawnPolicy, appliedLease: input.lease, dispatchDecision: input.dispatchDecision,
      boundProfile: role === undefined && policyProfile === undefined ? undefined : freezeBoundProfile((role ?? policyProfile)!),
    });
    if (!this.bindUnchanged(executionBind)) {
      await this.dispatcher.dispatch(executionBind);
    }
    if (prior !== undefined && prior.sessionRef !== undefined && prior.executorId !== undefined && prior.descriptorRevision !== undefined) {
      const nextBinding = this.data();
      if (agentExecutorBindingMatches(previousBinding, prior.bindingFingerprint) ||
          agentExecutorSameFamilyBindingMatches(nextBinding, prior.bindingFingerprint, {
            executorId: prior.executorId,
            descriptorRevision: prior.descriptorRevision,
          }) ||
          agentExecutorSameFamilyBindingMatches({ ...nextBinding, renderGeneration: previousBinding.renderGeneration }, prior.bindingFingerprint, {
            executorId: prior.executorId,
            descriptorRevision: prior.descriptorRevision,
          })) {
        await this.dispatcher.dispatch(new ExecutorSessionUpdated({
          ...prior, executionGeneration: execution.generation, executorId: executor.descriptor.id,
          descriptorRevision: executor.descriptor.revision,
          sessionRef: { ...prior.sessionRef, executorId: executor.descriptor.id },
          sessionEpoch: prior.sessionEpoch ?? 1, bindingFingerprint: agentExecutorBindingFingerprint(nextBinding),
        }));
      }
    }
    this.agentsMdReminder.seedInjected([], inspectAgentWorkspaceRoots(this.runtime, this.workspace).workDir);
    this.afterConfigDispatch({ modelAlias: validated.modelAlias, profileName: role?.name,
      thinkingLevel: validated.thinkingEffort ?? 'off', systemPrompt });
    await this.syncBindingMetadata();
  }

  async runWithBindingMetadataMerge(
    merge: (current: AgentMeta) => Partial<AgentMeta>,
    run: () => Promise<void>,
  ): Promise<{ readonly synced: boolean; readonly found: boolean }> {
    const previous = this.activeMetadataMerge;
    const scope = { merge, synced: false, found: false };
    this.activeMetadataMerge = scope;
    try {
      await run();
      return { synced: scope.synced, found: scope.found };
    } finally {
      this.activeMetadataMerge = previous;
    }
  }

  async syncBindingMetadata(): Promise<void> {
    await this.restoreCommittedPromptProjections();
    const binding = this.data();
    const executor = binding.executorId ?? 'native';
    const parentSteering = this.getParentSteering() ?? null;
    const mergeScope = this.activeMetadataMerge;
    let found = false;
    await this.metadata.updateAgent(this.agentScope.agentId, (current) => {
      found = true;
      const next: AgentMeta = {
        ...current, endpoint: binding.endpoint, execution: binding.execution, personaId: binding.personaId, model: binding.modelAlias,
        modelName: this.getModelDisplayName(),
        modelBinding: binding.modelBinding,
        thinkingEffort: binding.thinkingLevel,
        thinkingEffortExplicit: binding.thinkingEffortExplicit, parentSteering,
        executor, executorProtocol: binding.executorProtocol,
        negotiated: (current.executor ?? 'native') === executor ? current.negotiated : undefined,
        executorAuth: current.executorAuth?.binding_fingerprint === agentExecutorBindingFingerprint(binding) ? current.executorAuth : undefined,
        allowKikiSubagents: binding.allowKikiSubagents,
      };
      return mergeScope === undefined ? next : { ...next, ...mergeScope.merge(next) };
    });
    if (mergeScope !== undefined) {
      mergeScope.synced = true;
      mergeScope.found = found;
    }
  }

  private async restoreCommittedPromptProjections(): Promise<void> {
    const current = this.profileState;
    if (current.execution !== undefined && this.isExternalExecutor) return;
    const base = current.boundProfile?.promptBase;
    const diagnostics = base?.promptDiagnostics;
    const modelAlias = this.isExternalExecutor ? diagnostics?.identity.model_alias ?? '' : current.modelAlias;
    if (modelAlias === undefined || current.profileName === undefined) return;
    if (this.boundPromptDiagnostics === diagnostics && this.cognitionBinding?.modelAlias === modelAlias) return;
    const inputs = base?.inputs;
    await this.ensureDelegationPosition();
    if (this.profileState !== current) throw new Error2(ErrorCodes.REQUEST_INVALID, 'The committed agent binding changed during prompt projection recovery.');
    if (inputs !== undefined) {
      if (!validPromptInputs(inputs, modelAlias, diagnostics?.binding_revision)) {
        throw new Error2(ErrorCodes.CONFIG_INVALID, 'The saved prompt inputs are incomplete or invalid. Rebuild the prompt context to bind current inputs.');
      }
      this.cognitionBinding = structuredClone(inputs.cognition);
      this.cognitionRevision = inputs.cognition.revision;
      this.promptFieldSnapshot = structuredClone(inputs.fields);
      this.boundPromptDiagnostics = diagnostics;
      return;
    }
    if (this.cognitionBinding?.modelAlias === modelAlias && this.boundPromptDiagnostics?.binding_revision === diagnostics?.binding_revision) return;
    const projections = diagnostics?.channels.filter((channel) => channel.state === 'effective'
      && (channel.channel === 'tool' || channel.id === 'system.shared' || channel.channel === 'cognition_anchor' || channel.channel === 'cognition_steering')) ?? [];
    const savedFields = recoverLegacyPromptFields(current.boundProfile, diagnostics, modelAlias, this.isExternalExecutor ? (id) => id : (id) => this.models.resolveId(id));
    if (savedFields !== undefined) {
      this.cognitionBinding = { position: diagnostics?.identity.delegation_position ?? this.delegationPosition, modelAlias,
        revision: ++this.cognitionRevision, contentRevision: diagnostics?.binding_revision ?? '', bindingRevision: diagnostics?.binding_revision, slots: {} };
      this.promptFieldSnapshot = savedFields;
      this.boundPromptDiagnostics = diagnostics;
      return;
    }
    const profile = current.boundProfile ?? this.resolveActiveProfile();
    const oldCognition = this.cognitionBinding;
    const oldRevision = this.cognitionRevision;
    let fields: ResolvedPromptFieldOverrides;
    let cognition: CognitionBinding;
    try {
      if (profile === undefined) throw new Error('Saved profile is unavailable');
      fields = await this.resolvePromptFieldSnapshot(profile, modelAlias);
      await this.applyCognitionOverlay('', modelAlias, this.isExternalExecutor, undefined, profile);
      if (this.buildPromptDiagnostics(profile, modelAlias, fields).binding_revision !== diagnostics?.binding_revision) throw new Error('Original projection inputs are unavailable');
      cognition = { ...this.cognitionBinding!, bindingRevision: diagnostics?.binding_revision };
    } catch (error) {
      throw new Error2(ErrorCodes.CONFIG_INVALID, `This legacy binding did not save the original prompt inputs for ${projections.map((channel) => channel.id).join(', ')}. Rebuild the prompt context to use current inputs.`, { cause: error });
    } finally {
      this.cognitionBinding = oldCognition;
      this.cognitionRevision = oldRevision;
    }
    if (this.profileState !== current) throw new Error2(ErrorCodes.REQUEST_INVALID, 'The committed agent binding changed during prompt projection recovery.');
    this.cognitionBinding = cognition;
    this.cognitionRevision = cognition.revision;
    this.promptFieldSnapshot = fields;
    this.boundPromptDiagnostics = diagnostics;
  }

  private async bindExternalDriver(input: BindAgentInput, assertCurrent?: () => void): Promise<void> {
    const persona = input.personaSnapshot ?? await this.loadPersonaSnapshot(input.persona);
    const selectedProfileName = input.profile ?? input.execution?.profile ?? persona?.definition.profile;
    const resolvedProfile = input.execution?.profile_file === undefined ? input.resolvedProfile
      : await this.resolveFile(input.execution.profile_file);
    const selection = resolvedProfile !== undefined
      ? {
          profile: input.resolvedRoute?.effectiveProfile ?? resolvedProfile,
          baseProfile: resolvedProfile,
          route: input.resolvedRoute,
        }
      : input.route === undefined && (selectedProfileName === DEFAULT_AGENT_PROFILE_NAME ||
          selectedProfileName === undefined)
        ? (() => {
            const base = this.catalog.getDefault();
            return { profile: base, baseProfile: base, route: undefined };
          })()
        : this.catalog.resolveSelection({ profile: selectedProfileName, route: input.route });
    const profile = selection.profile;
    const executionRestriction = this.profileState.executionRestriction ?? input.executionRestriction;
    const allowParentNotify = input.allowParentNotify ?? this.profileState.allowParentNotify ?? profile.allowParentNotify;
    const toolOverride = mergeToolBindingOverride(this.profileState.toolOverride, input.toolOverride);
    await this.sessionToolPolicy.ready;
    const renderProfile = { ...profile, ...effectiveToolBinding(profile, toolOverride, profile as BoundProfile) };
    assertCurrent?.();
    this.activeProfile = profile;
    this.activeProfileDefinitionId = selection.baseProfile.definitionId;
    this.activeToolNamesOverlay = undefined;
    this.personaSnapshot = persona;
    this.promptFieldSnapshot = { values: {}, fields: [] };
    this.promptConfigurationSignature = undefined;
    this.cognitionBinding = undefined;
    this.boundPromptDiagnostics = undefined;
    this.memorySnapshot.configurePersona(this.profileState.memoryReadContext ?? memoryPersonaContext(persona));
    const driverBind = new ProfileBind({
      driver: 'external',
      toolOverride,
      memoryReadContext: input.memoryReadContext ?? this.profileState.memoryReadContext,
      executionRestriction,
      allowParentNotify,
      personaId: persona?.definition.id,
      personaRevision: persona?.revision,
      personaOverrides: persona === undefined ? undefined : input.personaOverrides ?? {
        profile: input.profile ?? input.route,
        model: input.model,
        thinking: typeof input.thinking === 'string' ? input.thinking : undefined,
      },
      persona,
      roomPrompt: input.roomPrompt ?? this.profileState.roomPrompt,
      modelAlias: undefined,
      profileName: selection.baseProfile.name,
      profileDefinitionId: selection.baseProfile.definitionId,
      thinkingEffort: 'off' as ThinkingEffort,
      thinkingEffortExplicit: false,
      thinkingEffortAdjusted: undefined,
      systemPrompt: '',
      environmentDisclosure: undefined,
      agentsMdPaths: [],
      activeToolNames: renderProfile.tools,
      toolAllowPolicies: renderProfile.toolAllowPolicies,
      disallowedTools: renderProfile.disallowedTools ?? [],
      disabledToolGroups: renderProfile.disabledToolGroups,
      canSpawnSubagents: renderProfile.canSpawnSubagents,
      allowedSubagents: renderProfile.allowedSubagents,
      preferredSubagents: renderProfile.preferredSubagents,
      denySubagents: renderProfile.denySubagents,
      subagentLeases: renderProfile.subagentLeases,
      dispatchDecision: input.dispatchDecision,
      spawnPolicy: input.spawnPolicy,
      appliedLease: input.lease,
      boundProfile: freezeBoundProfile(renderProfile),
    });
    if (!this.bindUnchanged(driverBind)) {
      await this.dispatcher.dispatch(driverBind);
    }
    this.agentsMdReminder.seedInjected([], inspectAgentWorkspaceRoots(this.runtime, this.workspace).workDir);
    this.afterConfigDispatch({
      modelAlias: undefined,
      profileName: selection.baseProfile.name,
      thinkingLevel: 'off',
      systemPrompt: '',
      agentsMdPaths: [],
    });
    await this.syncBindingMetadata();
  }

  private async bindExternal(
    input: BindAgentInput,
    persona: PersonaSnapshot | undefined,
    selection: {
      readonly baseProfile: ResolvedAgentProfile;
      readonly route?: ResolvedAgentProfileRoute;
    },
    profile: ResolvedAgentProfile,
    allowParentNotify: boolean | undefined,
    spawnPolicy: SpawnConstraints | undefined,
    subagentLeases: Readonly<Record<string, SubagentLease>> | undefined,
    executor: ResolvedAgentExecutor,
    executorLaunch: ExecutorLaunch | undefined,
    assertCurrent?: () => void,
  ): Promise<void> {
    persona = persona ?? this.personaSnapshot ?? this.profileState.persona;
    this.delegationPosition = input.delegationPosition ?? await this.resolveCurrentDelegationPosition();
    this.delegationPositionResolved = true;
    if ([profile, ...(profile.modelProfiles ?? [])].some((entry) =>
      entry.serviceTier !== undefined || entry.requestParams !== undefined || entry.contextBudget !== undefined || entry.maxCompletionTokens !== undefined,
    )) {
      throw new Error2(
        ErrorCodes.CONFIG_INVALID,
        `External executor profile "${selection.baseProfile.name}" cannot declare service_tier, request_params, context_budget, or max_completion_tokens; these parameters require native execution`,
      );
    }
    const routeModelAlias = selection.route?.lockedModelAlias;
    const requested = resolveMainModelCandidate({
      inputModel: input.model,
      personaModelAlias: persona?.definition.modelAlias,
      routeLockedAlias: routeModelAlias,
      profileModelAlias: profile.modelAlias,
    });
    const requestedAlias = requested.alias;
    if ((requestedAlias === undefined || requestedAlias === '') && this.delegationPosition !== 'main') {
      throw new ProfileError(ProfileErrors.codes.MODEL_NOT_CONFIGURED,
        `model is required to bind external executor profile "${selection.baseProfile.name}"`);
    }
    const requestedInputThinking = typeof input.thinking === 'string' ? input.thinking : undefined;
    const requestedThinking = resolveMainThinkingCandidate({
      inputThinking: requestedInputThinking,
      personaThinking: persona?.definition.thinkingEffort,
      routeLockedThinking: selection.route?.lockedThinkingEffort,
      profileThinking: resolveProfileThinkingDefault(profile, requestedAlias ?? '', (id) => id),
    });
    const validation = this.executors.validateBinding(executor.descriptor.id, executor.options, {
      modelAlias: requestedAlias,
      thinkingEffort: requestedThinking,
      explicitFields: [
        ...(profile.tools === undefined ? [] : ['tools']),
        ...(profile.disallowedTools === undefined ? [] : ['disallowed_tools']),
        ...(profile.thinkingEffort === undefined && requestedInputThinking === undefined ? [] : ['thinking_effort']),
        ...(profile.serviceTier === undefined ? [] : ['service_tier']),
        ...(profile.requestParams === undefined ? [] : ['request_params']),
        ...(profile.contextBudget === undefined ? [] : ['context_budget']),
        ...(profile.autoCompact === undefined ? [] : ['auto_compact']),
        ...(profile.maxCompletionTokens === undefined ? [] : ['max_completion_tokens']),
      ],
    });
    const validated = this.requireValidBinding(validation);
    const alias = validated.modelAlias;
    const thinkingLevel = (requestedThinking === undefined ? undefined : validated.thinkingEffort) as ThinkingEffort | undefined;
    const effectiveThinkingLevel = thinkingLevel ?? 'off';
    const normalizedRequestedThinking = requestedThinking === undefined
      ? undefined
      : normalizeRequestedThinkingEffort(requestedThinking) ?? requestedThinking.trim().toLowerCase();
    const thinkingEffortAdjusted = normalizedRequestedThinking !== undefined && normalizedRequestedThinking !== effectiveThinkingLevel;
    const routeBinding = selection.route === undefined
      ? undefined
      : this.executors.validateBinding(executor.descriptor.id, executor.options, {
          modelAlias: selection.route.lockedModelAlias ?? alias,
          thinkingEffort: selection.route.lockedThinkingEffort ?? requestedThinking,
        });
    const normalizedRouteBinding = routeBinding?.ok === true ? routeBinding.binding : undefined;
    await this.sessionToolPolicy.ready;
    const context = await this.buildSystemPromptContext(profile, undefined, persona ?? null, undefined, input.memoryReadContext ?? this.profileState.memoryReadContext);
    this.assertRouteBindable(selection.route?.id);
    const assembled = await this.assembleBoundSystemPrompt(profile, context, alias ?? '', undefined, persona, input.roomPrompt ?? this.profileState.roomPrompt);
    if (alias !== undefined && this.delegationPosition !== 'main') assertSubagentModelNotDenied(this.config, alias);
    const profileModelThinking = resolveModelProfileEntry(profile.modelProfiles, alias ?? '', (id) => id)?.thinkingEffort;
    const baseModelSelection = input.bindingSelection?.model ?? {
      source: requested.source === 'input' ? 'dispatch-explicit'
        : requested.source === 'route' ? 'route-default' : 'profile-default',
      requestedValue: requestedAlias,
    };
    const modelSelection = alias === requestedAlias ? baseModelSelection : {
      source: 'executor-normalized' as const,
      requestedValue: requestedAlias,
    };
    const baseThinkingSelection = input.bindingSelection?.thinking ?? {
      source: requestedInputThinking !== undefined ? 'dispatch-explicit'
        : selection.route?.lockedThinkingEffort !== undefined ? 'route-default'
          : profileModelThinking !== undefined ? 'model-profile-default'
            : requestedThinking !== undefined ? 'profile-default' : 'model-default',
      requestedValue: requestedThinking,
    };
    const thinkingSelection = requestedThinking === undefined || effectiveThinkingLevel === requestedThinking
      ? baseThinkingSelection : {
          source: 'executor-normalized' as const,
          requestedValue: requestedThinking,
        };
    const bindingAdvisories = this.collectBindingAdvisories({
      profile: selection.baseProfile,
      profileName: selection.baseProfile.name,
      route: selection.route,
      lease: input.lease,
      spawnPolicy: input.spawnPolicy,
      model: alias ?? '',
      thinking: effectiveThinkingLevel,
      modelSelection,
      thinkingSelection,
    });
    assertCurrent?.();
    const nextRenderGeneration = input.preserveUnchangedRenderGeneration === true &&
      this.profileState.profileName !== undefined &&
      this.profileState.execution === undefined &&
      this.profileState.renderGeneration > 0 &&
      agentExecutorBindingFingerprint(this.data()) === agentExecutorBindingFingerprint({
        ...this.data(),
        executorId: executor.descriptor.id,
        executorProtocol: executor.descriptor.protocol,
        executorOptions: { ...executor.options },
        executorDescriptorRevision: executor.descriptor.revision,
        personaId: persona?.definition.id,
        personaRevision: persona?.revision,
        roomPrompt: input.roomPrompt ?? this.profileState.roomPrompt,
        modelAlias: alias,
        thinkingLevel: effectiveThinkingLevel,
        thinkingEffortExplicit: requestedThinking === undefined ? false : true,
        profileDefinitionId: selection.baseProfile.definitionId,
        routeId: selection.route?.id,
        systemPrompt: assembled.text,
        executorPrompt: profile.executorPrompt,
        allowKikiSubagents: profile.allowKikiSubagents,
        injectKikiMcp: profile.injectKikiMcp ?? this.config.get<AgentExecutorOverridesConfig>(AGENT_EXECUTOR_OVERRIDES_SECTION)?.[executor.descriptor.id]?.defaults?.inject_kiki_mcp,
        kikiContext: profile.kikiContext,
        renderGeneration: this.profileState.renderGeneration,
      }) &&
      this.profileState.environmentDisclosure?.cwd === assembled.environment.cwd &&
      JSON.stringify(this.profileState.environmentDisclosure?.date) === JSON.stringify(assembled.environment.date)
      ? this.profileState.renderGeneration
      : undefined;
    this.activeProfile = profile;
    this.activeProfileDefinitionId = selection.baseProfile.definitionId;
    this.activeToolNamesOverlay = undefined;
    this.promptFieldSnapshot = assembled.promptFields;
    this.promptConfigurationSignature = this.promptFieldSignature(profile, alias ?? '', assembled.promptFields);
    const executorBind = new ProfileBind({
      toolOverride: mergeToolBindingOverride(this.profileState.toolOverride, input.toolOverride),
      memoryReadContext: input.memoryReadContext ?? this.profileState.memoryReadContext,
      personaId: persona?.definition.id,
      personaRevision: persona?.revision,
      personaOverrides: persona === undefined ? undefined : input.personaOverrides ?? {
        profile: input.profile ?? input.route, model: input.model, thinking: requestedInputThinking,
      },
      persona,
      roomPrompt: input.roomPrompt ?? this.profileState.roomPrompt,
      modelAlias: alias,
      profileName: selection.baseProfile.name,
      profileDefinitionId: selection.baseProfile.definitionId,
      routeId: selection.route?.id,
      lockedModelAlias: routeModelAlias === undefined
        ? undefined
        : normalizedRouteBinding?.modelAlias ?? routeModelAlias,
      lockedThinkingEffort: selection.route?.lockedThinkingEffort === undefined
        ? undefined
        : normalizedRouteBinding?.thinkingEffort ?? selection.route.lockedThinkingEffort,
      allowParentNotify,
      executorId: executor.descriptor.id,
      executorProtocol: executor.descriptor.protocol,
      executorOptions: { ...executor.options },
      executorPrompt: profile.executorPrompt,
      allowKikiSubagents: profile.allowKikiSubagents,
      injectKikiMcp: profile.injectKikiMcp ?? this.config.get<AgentExecutorOverridesConfig>(AGENT_EXECUTOR_OVERRIDES_SECTION)?.[executor.descriptor.id]?.defaults?.inject_kiki_mcp,
      kikiContext: profile.kikiContext,
      executorDescriptorRevision: executor.descriptor.revision,
      executorLaunch,
      thinkingEffort: effectiveThinkingLevel,
      thinkingEffortExplicit: requestedThinking === undefined ? false : true,
      thinkingEffortAdjusted: thinkingEffortAdjusted ? true : undefined,
      bindingAdvisories,
      systemPrompt: assembled.text,
      environmentDisclosure: assembled.environment,
      renderGeneration: nextRenderGeneration,
      agentsMdPaths: extractAgentsMdPathsFromSystemPrompt(assembled.text),
      activeToolNames: profile.tools,
      toolAllowPolicies: profile.toolAllowPolicies,
      disallowedTools: profile.disallowedTools ?? [],
      disabledToolGroups: profile.disabledToolGroups,
      canSpawnSubagents: profile.canSpawnSubagents,
      allowedSubagents: profile.allowedSubagents,
      preferredSubagents: profile.preferredSubagents,
      denySubagents: profile.denySubagents,
      subagentLeases,
      dispatchDecision: input.dispatchDecision,
      spawnPolicy,
      appliedLease: input.lease,
      boundProfile: {
        ...freezeBoundProfile(profile, assembled.promptBase),
        permissionMode: profile.permissionMode ?? this.config.get<AgentExecutorOverridesConfig>(AGENT_EXECUTOR_OVERRIDES_SECTION)?.[executor.descriptor.id]?.defaults?.permission_mode,
        permissionModeSource: profile.permissionMode !== undefined ? 'profile' : 'harness-settings',
      },
    });
    if (!this.bindUnchanged(executorBind)) {
      await this.dispatcher.dispatch(executorBind);
    }
    this.personaSnapshot = persona;
    this.memorySnapshot.configurePersona(this.profileState.memoryReadContext ?? memoryPersonaContext(persona));
    this.afterConfigDispatch({
      modelAlias: alias,
      profileName: profile.name,
      thinkingLevel: effectiveThinkingLevel,
      systemPrompt: assembled.text,
      disallowedTools: profile.disallowedTools ?? [],
    });
    await this.syncBindingMetadata();
    if (validation.ok) for (const advisory of validation.advisories ?? []) {
      await this.dispatcher.dispatch(new WarningIssued({ code: advisory.code, message: advisory.message }));
    }
    this.seedAgentsMdReminder(assembled.text, context);
    this.cacheAgentsMdWarning(context);
    this.publishPersonaWarnings(persona, assembled, selection.baseProfile.name);
    this.publishAgentsMdWarning();
    this.publishToolPatternWarnings();
  }

  validateBinding(binding: ExecutorBinding): ExecutorValidationResult {
    const complete = {
      modelAlias: binding.modelAlias ?? this.modelAlias,
      thinkingEffort: binding.thinkingEffort ?? (this.isExternalExecutor
        ? this.profileState.thinkingEffortExplicit === true ? this.profileState.thinkingLevel : undefined
        : this.profileState.thinkingLevel),
    };
    if (this.isExternalExecutor) {
      return this.executors.validateBinding(
        this.profileState.executorId!,
        this.profileState.executorOptions,
        complete,
      );
    }
    const modelAlias = complete.modelAlias === undefined ? undefined : this.resolveModelId(complete.modelAlias);
    const changedModel = modelAlias !== undefined && modelAlias !== this.modelAlias;
    const thinkingEffort = binding.thinkingEffort ?? (changedModel
      ? this.resolveThinkingEffort(
          resolveProfileThinkingDefault(this.profileState.boundProfile ?? this.resolveActiveProfile(), modelAlias, (id) => this.models.resolveId(id)),
          this.resolveUsageModel(modelAlias),
          true,
        )
      : complete.thinkingEffort);
    return { ok: true, binding: { modelAlias, thinkingEffort } };
  }

  async prepareResumeBinding(input: Parameters<IAgentProfileService['prepareResumeBinding']>[0]): Promise<import('./profile').PreparedModelSwitchBinding> {
    resolveResumeContextMode(input);
    await this.catalog.ready;
    await this.ensureDelegationPosition();
    const previousState = this.profileState;
    const previous = this.data();
    const currentRoleProfile = this.resolveCurrentRoleProfile();
    assertNativeToolOverride(previous.executorId, input.toolOverride);
    const toolOverride = mergeToolBindingOverride(previousState.toolOverride, input.toolOverride);
    const requestedModel = input.endpoint === undefined ? input.modelAlias ?? previous.modelAlias : adhocEndpointModelId(input.endpoint);
    const resolvedResumeAlias = input.endpoint === undefined && !this.isExternalExecutor && input.modelAlias !== undefined
      ? this.resolveVirtualAlias(input.modelAlias, input.thinkingEffort, input.thinkingEffort !== undefined ? 'explicit' : 'target')
      : undefined;
    const canonical = resolvedResumeAlias !== undefined
      ? resolvedResumeAlias.concreteModel
      : requestedModel === undefined || this.isExternalExecutor ? requestedModel : this.resolveModelId(requestedModel);
    if (canonical === undefined) throw new Error2(ErrorCodes.MODEL_NOT_CONFIGURED, 'The resumed agent has no bound model.');
    const recipe = canonical !== undefined && canonical !== previous.modelAlias ? await this.selectedRecipe(canonical, this.isExternalExecutor, currentRoleProfile) : undefined;
    const effectiveModel = input.endpoint !== undefined ? materializeAdhocModel(input.endpoint, this.endpointVault) : canonical === undefined || this.isExternalExecutor ? undefined : this.resolveUsageModel(canonical, canonical === previous.modelAlias ? undefined : recipe ?? null);
    const resumeEffortMismatch =
      resolvedResumeAlias?.effortMismatch ??
      this.config.get<ModelSwitchPreferencesConfig>(MODEL_SWITCH_SECTION)?.effortMismatch ??
      'nearest';
    const validated = this.requireValidBinding(this.isExternalExecutor ? this.validateBinding({ modelAlias: input.modelAlias, thinkingEffort: input.thinkingEffort }) : {
      ok: true, binding: {
        modelAlias: canonical,
        thinkingEffort: resolvedResumeAlias !== undefined
          ? resolveThinkingEffortNearestForModel(
              input.thinkingEffort ?? resolveProfileThinkingDefault(currentRoleProfile, canonical, (id) => this.models.resolveId(id)) ?? resolvedResumeAlias.targetThinkingEffort,
              effectiveModel,
              undefined,
              resumeEffortMismatch,
            )
          : input.thinkingEffort ?? (canonical !== previous.modelAlias
              ? this.resolveThinkingEffort(resolveProfileThinkingDefault(currentRoleProfile, canonical, (id) => this.models.resolveId(id)), effectiveModel, true) : previous.thinkingLevel),
      },
    });
    const model = validated.modelAlias;
    if (model === undefined) throw new Error2(ErrorCodes.MODEL_NOT_CONFIGURED, 'The resumed agent has no bound model.');
    const thinking = (this.isExternalExecutor ? validated.thinkingEffort : normalizeRequestedThinkingEffort(validated.thinkingEffort)) ?? previous.thinkingLevel;
    const requestedThinking = input.thinkingEffort?.trim().toLowerCase();
    const thinkingEffortAdjusted = requestedThinking !== undefined &&
      (normalizeRequestedThinkingEffort(requestedThinking) ?? requestedThinking) !== thinking;
    const identity = (alias: string | undefined): string | undefined => alias === undefined || this.isExternalExecutor ? alias : this.models.resolveId(alias) ?? alias;
    const changedModel = model !== identity(previous.modelAlias);
    let scheduledExecutor: Awaited<ReturnType<AgentProfileService['resolveScheduledExecutable']>> | undefined;
    if (input.executorInstance !== undefined) {
      if (!this.isExternalExecutor) {
        throw new Error2(ErrorCodes.REQUEST_INVALID, 'executor_instance on resume requires an external executor agent.');
      }
      const currentDescriptor = this.executors.get?.(previous.executorId!);
      const currentFamilyId = currentDescriptor?.instance?.source_executor ?? previous.execution?.selection.executor ?? previous.boundProfile?.executor ?? previous.executorId!;
      const previousTurn = this.states.get(turnKey).lastEnded;
      const quotaFailed = input.executorInstance === 'auto' && previousTurn?.reason === 'failed' && isQuotaExhaustedTurnError(previousTurn.error);
      const excludedInstances = quotaFailed && previous.executorId !== undefined
        ? [previous.executorId === currentFamilyId ? 'main' : previous.executorId]
        : undefined;
      scheduledExecutor = await this.resolveScheduledExecutable(
        currentFamilyId,
        previous.boundProfile?.executorOptions ?? previous.executorOptions,
        previous.boundProfile ?? this.resolveActiveProfile(),
        input.executorInstance,
        undefined,
        model,
        undefined,
        excludedInstances,
        input.executorInstance === 'auto',
      );
      assertResearchExecutor(previous.executionRestriction, scheduledExecutor.executor.descriptor.id);
      const nextFamilyId = scheduledExecutor.executor.descriptor.instance?.source_executor ?? scheduledExecutor.executor.descriptor.id;
      if (nextFamilyId !== currentFamilyId || scheduledExecutor.executor.descriptor.protocol !== previous.executorProtocol) {
        throw new Error2(ErrorCodes.CONFIG_INVALID, 'Resume executor_instance must belong to the same executor family and protocol.');
      }
      this.requireValidBinding(this.executors.validateBinding(
        scheduledExecutor.executor.descriptor.id,
        scheduledExecutor.executor.options,
        {
          modelAlias: model,
          thinkingEffort: input.thinkingEffort ?? (this.profileState.thinkingEffortExplicit === true ? this.profileState.thinkingLevel : undefined),
        },
      ));
      const changedInstance = scheduledExecutor.executor.descriptor.id !== previous.executorId ||
        scheduledExecutor.executor.descriptor.revision !== previous.executorDescriptorRevision;
      if (changedInstance) {
        if (changedModel || (input.thinkingEffort !== undefined && thinking !== previous.thinkingLevel)) {
          throw new Error2(ErrorCodes.REQUEST_INVALID, 'Switching executor_instance on resume requires keeping the bound model and thinking effort unchanged.');
        }
        if (!this.canSwitchSessionInstance(previous.executorId!, scheduledExecutor.executor.descriptor, previous.execution?.generation)) {
          throw brokenOriginalResumeRefusal(this.agentScope.agentId);
        }
      }
    } else if (this.isExternalExecutor && !changedModel && (input.thinkingEffort === undefined || thinking === previous.thinkingLevel)) {
      const currentDescriptor = this.executors.get?.(previous.executorId!);
      const currentFamilyId = currentDescriptor?.instance?.source_executor ?? previous.execution?.selection.executor ?? previous.boundProfile?.executor ?? previous.executorId!;
      const activeProfile = previous.boundProfile ?? this.resolveActiveProfile();
      const overrides = this.config.get<AgentExecutorOverridesConfig>(AGENT_EXECUTOR_OVERRIDES_SECTION);
      const effectiveChoice = previous.execution?.schedule?.choice ?? winningScheduleChoice({
        requestedExecutor: previous.execution?.selection.executor ?? activeProfile?.executor ?? currentFamilyId,
        familyId: currentFamilyId,
        sessionChoice: previous.execution?.selection.overrides?.executor_instance,
        profileChoice: activeProfile?.executorInstance,
        profileExecutor: activeProfile?.executor,
        defaultsChoice: overrides?.[currentFamilyId]?.defaults?.executor_instance,
        instances: [],
      }).choice;
      if (effectiveChoice === 'auto') {
        const policy = overrides?.[currentFamilyId]?.defaults?.auto_continuation_policy ?? 'prefer_current';
        const previousTurn = this.states.get(turnKey).lastEnded;
        const quotaFailed = previousTurn?.reason === 'failed' && isQuotaExhaustedTurnError(previousTurn.error);
        if (quotaFailed || policy === 'prefer_quota') {
          const excludedInstances = quotaFailed && previous.executorId !== undefined
            ? [previous.executorId === currentFamilyId ? 'main' : previous.executorId]
            : undefined;
          const candidate = await this.resolveScheduledExecutable(
            currentFamilyId,
            previous.boundProfile?.executorOptions ?? previous.executorOptions,
            activeProfile,
            previous.execution?.selection.overrides?.executor_instance,
            previous.execution?.selection.overrides?.executor_launch,
            model,
            undefined,
            excludedInstances,
          );
          const candidateFamilyId = candidate.executor.descriptor.instance?.source_executor ?? candidate.executor.descriptor.id;
          const validation = this.executors.validateBinding(
            candidate.executor.descriptor.id,
            candidate.executor.options,
            {
              modelAlias: model,
              thinkingEffort: this.profileState.thinkingEffortExplicit === true ? this.profileState.thinkingLevel : undefined,
            },
          );
          const changedInstance = candidate.executor.descriptor.id !== previous.executorId ||
            candidate.executor.descriptor.revision !== previous.executorDescriptorRevision;
          if (candidateFamilyId === currentFamilyId && candidate.executor.descriptor.protocol === previous.executorProtocol && validation.ok &&
              (!changedInstance || this.canSwitchSessionInstance(previous.executorId!, candidate.executor.descriptor, previous.execution?.generation))) {
            assertResearchExecutor(previous.executionRestriction, candidate.executor.descriptor.id);
            scheduledExecutor = candidate;
          }
        }
      }
    }
    const allowParentNotify = input.allowParentNotify ?? previous.allowParentNotify;
    if (changedModel && input.modelAlias === undefined && input.endpoint === undefined) {
      throw new Error2(ErrorCodes.REQUEST_INVALID,
        `Changing the resumed agent model from "${previous.modelAlias ?? '(unbound)'}" to "${model}" requires an explicit model_alias.`,
        { details: { previousModel: previous.modelAlias, requestedModel: model, requiredParameter: 'model_alias' } });
    }
    if (changedModel && input.contextMode === undefined && input.allowModelChange !== true && input.newWindow !== true) {
      throw new Error2(ErrorCodes.REQUEST_INVALID,
        `Changing the resumed agent model from "${previous.modelAlias ?? '(unbound)'}" to "${model}" requires context_mode: direct, compact or fresh, or the legacy allow_model_change: true / new_window: true confirmation.`,
        { details: { previousModel: previous.modelAlias, requestedModel: model, requiredParameter: 'context_mode',
          confirmationChoices: ['direct', 'compact', 'fresh'].map((mode) => ({ parameter: 'context_mode', value: mode, mode })) } });
    }
    const constraints = currentRoleProfile;
    if (constraints === undefined && changedModel) {
      throw new Error2(ErrorCodes.CONFIG_INVALID, 'The saved role constraints cannot be resolved; resume without changing the model.');
    }
    if (constraints !== undefined && input.toolOverride !== undefined) {
      await this.assertProfileToolPatterns({ ...constraints, ...effectiveToolBinding(previous.toolPolicyBase ?? constraints, toolOverride, previous.boundProfile) });
    }
    assertSubagentModelNotDenied(this.config, model, this.isExternalExecutor ? undefined : this.models);
    if (!this.isExternalExecutor) {
      this.assertThinkingEffortSupported(thinking, effectiveModel!, model);
    }
    const forcedThinking = this.isExternalExecutor
      ? undefined
      : this.validatedForcedThinkingEffort(thinking as ThinkingEffort, effectiveModel!, model);
    const modelSelection = {
      source: input.modelAlias === undefined ? 'resume-existing' as const : 'dispatch-explicit' as const,
      requestedValue: input.modelAlias ?? previous.modelAlias,
    };
    const baseThinkingSelection = {
      source: input.thinkingEffort === undefined ? 'resume-existing' as const : 'dispatch-explicit' as const,
      requestedValue: input.thinkingEffort ?? previous.thinkingLevel,
    };
    const thinkingSelection = forcedThinking === undefined ? baseThinkingSelection : {
      source: 'environment-forced' as const,
      requestedValue: thinking,
    };
    const route = previous.routeId === undefined ? undefined : {
      id: previous.routeId,
      lockedModelAlias: previous.lockedModelAlias,
      lockedThinkingEffort: previous.lockedThinkingEffort,
    };
    const resumeAliasRef = resolvedResumeAlias?.aliasName ?? (
      input.modelAlias === undefined && previous.modelBinding?.kind === 'alias' ? previous.modelBinding.ref : undefined
    );
    const bindingAdvisories = this.collectBindingAdvisories({
      profile: constraints,
      profileName: previous.profileName ?? 'saved',
      profileIncludesOverlays: true,
      route,
      lease: previous.appliedLease,
      spawnPolicy: previous.spawnPolicy,
      additionalConstraints: input.callerConstraints,
      model,
      aliasRef: resumeAliasRef,
      thinking: forcedThinking ?? thinking,
      modelSelection,
      thinkingSelection,
      models: this.isExternalExecutor ? undefined : this.models,
    });
    let systemPrompt: string | undefined;
    let environmentDisclosure: EnvironmentDisclosureSnapshot | undefined;
    let nextPromptBase: import('./boundProfile').BoundPromptBase | undefined;
    let nextFields: ResolvedPromptFieldOverrides | undefined;
    let nextCognition: CognitionBinding | undefined;
    let nextDiagnostics: AgentPromptDiagnostics | undefined;
    const oldCognition = this.cognitionBinding;
    const oldCognitionRevision = this.cognitionRevision;
    let nextCognitionRevision = oldCognitionRevision;
    if (changedModel) {
      const base = previous.boundProfile?.promptBase;
      if (base !== undefined) {
        try {
          const assembled = await this.assembleModelSwitchPrompt(model, base, recipe, this.asResolvedRoleProfile(constraints));
          systemPrompt = assembled.text;
          environmentDisclosure = assembled.environment;
          nextFields = assembled.promptFields;
          nextPromptBase = assembled.promptBase;
          nextDiagnostics = assembled.promptBase.promptDiagnostics;
          nextCognition = this.cognitionBinding;
          nextCognitionRevision = this.cognitionRevision;
        } finally {
          this.cognitionBinding = oldCognition;
          this.cognitionRevision = oldCognitionRevision;
        }
      } else if (this.declaresCognitionOverlay(previous.modelAlias) || this.declaresCognitionOverlay(model)
        || this.declaresModelProfilePrompt(previous.modelAlias, constraints)
        || this.declaresModelProfilePrompt(model, constraints)) {
        throw new Error2(ErrorCodes.CONFIG_INVALID, 'The saved prompt base is unavailable; resume without changing the model.');
      }
    }
    const nextExecution = scheduledExecutor === undefined || previous.execution === undefined ? undefined : {
      ...previous.execution,
      selection: input.executorInstance === undefined ? previous.execution.selection : {
        ...previous.execution.selection,
        overrides: {
          ...previous.execution.selection.overrides,
          executor_instance: input.executorInstance,
        },
      },
      schedule: scheduledExecutor.schedule,
    };
    const nextResumeModelBinding = resolvedResumeAlias !== undefined
      ? {
          kind: 'alias' as const,
          ref: resolvedResumeAlias.aliasName,
          revision: resolvedResumeAlias.revision,
          requestedEffort: input.thinkingEffort ?? null,
          effortSource: input.thinkingEffort !== undefined
            ? ('explicit' as const)
            : resolvedResumeAlias.targetThinkingEffort !== undefined
              ? ('target' as const)
              : ('default' as const),
        }
      : input.modelAlias !== undefined
        ? { kind: 'concrete' as const, ref: model }
        : undefined;
    const config = this.resolveConfigPayload({
      endpoint: input.endpoint,
      modelAlias: model,
      ...(nextResumeModelBinding !== undefined ? { modelBinding: nextResumeModelBinding } : {}),
      thinkingLevel: thinking,
      thinkingEffortExplicit: input.thinkingEffort === undefined ? previous.thinkingEffortExplicit : true,
      thinkingEffortAdjusted, bindingAdvisories,
      allowParentNotify, systemPrompt, environmentDisclosure, promptBase: nextPromptBase,
      execution: nextExecution,
      executorId: scheduledExecutor?.executor.descriptor.id,
      executorProtocol: scheduledExecutor?.executor.descriptor.protocol,
      executorOptions: scheduledExecutor === undefined ? undefined
        : scheduledExecutor.executor.options === undefined ? null : { ...scheduledExecutor.executor.options },
      executorDescriptorRevision: scheduledExecutor?.executor.descriptor.revision,
      executorLaunch: scheduledExecutor === undefined ? undefined : scheduledExecutor.launch ?? null,
    }, effectiveModel);
    if (input.endpoint !== undefined) this.endpointVault.retain(input.endpoint);
    if (toolOverride !== undefined) config.toolOverride = toolOverride;
    if (systemPrompt !== undefined) config.renderGeneration = previousState.renderGeneration + 1;
    const assertConstraints = () => {
      assertSubagentModelNotDenied(this.config, model, this.isExternalExecutor ? undefined : this.models);
      if (resumeAliasRef !== undefined) {
        assertSubagentModelNotDenied(this.config, resumeAliasRef, this.isExternalExecutor ? undefined : this.models);
      }
      this.collectBindingAdvisories({ profile: constraints, profileName: previous.profileName ?? 'saved',
        profileIncludesOverlays: true, route, lease: previous.appliedLease, spawnPolicy: previous.spawnPolicy,
        additionalConstraints: input.callerConstraints, model, aliasRef: resumeAliasRef, thinking: config.thinkingEffort ?? thinking,
        modelSelection, thinkingSelection, models: this.isExternalExecutor ? undefined : this.models });
    };
    return {
      model, thinking: config.thinkingEffort ?? thinking, config, ...this.modelSwitchCapacity(model, effectiveModel),
      assertCurrent: () => {
        if (this.profileState !== previousState) {
          throw new Error2(ErrorCodes.REQUEST_INVALID, 'The agent binding changed during resume admission. Retry against its current binding.');
        }
        assertConstraints();
      },
      syncMetadata: async () => {
        this.assertPreparedBindingCommitted(config, previousState);
        assertConstraints();
        if (input.toolOverride?.tools !== undefined) this.activeToolNamesOverlay = undefined;
        if (nextCognition !== undefined) {
          this.cognitionBinding = nextCognition;
          this.cognitionRevision = nextCognitionRevision;
        }
        if (nextDiagnostics !== undefined) this.boundPromptDiagnostics = nextDiagnostics;
        if (nextFields !== undefined) this.promptFieldSnapshot = nextFields;
        if (JSON.stringify(previousState.toolOverride) !== JSON.stringify(toolOverride)) await this.refreshSystemPrompt();
        await this.syncBindingMetadata();
      },
    };
  }

  async validateModelSwitchTarget(alias: string, requestedThinking?: string | null): Promise<void> {
    await this.catalog.ready;
    await this.ensureDelegationPosition();
    if (this.isExternalExecutor) return;
    const resolvedAlias = this.resolveVirtualAlias(alias, requestedThinking, typeof requestedThinking === 'string' ? 'explicit' : 'target');
    const model = resolvedAlias !== undefined ? resolvedAlias.concreteModel : this.resolveModelId(alias);
    const recipe = await this.selectedRecipe(model, false, this.resolveCurrentRoleProfile());
    const record = this.resolveUsageModel(model, recipe ?? null);
    if (this.delegationPosition !== 'main') assertSubagentModelNotDenied(this.config, model, this.models);
    if (resolvedAlias === undefined && typeof requestedThinking === 'string' && !isRecognizedThinkingEffort(requestedThinking)) {
      this.assertThinkingEffortSupported(requestedThinking, record, model);
    }
  }

  async prepareModelSwitchBinding(
    alias: string,
    requestedThinking?: string | null,
    options?: { readonly resolvedAlias?: ResolvedModelAlias },
  ): Promise<import('./profile').PreparedModelSwitchBinding> {
    await this.catalog.ready;
    await this.ensureDelegationPosition();
    if (this.isExternalExecutor) {
      throw new Error2(ErrorCodes.REQUEST_INVALID, 'Model switching requires an executor-specific binding and context adapter.');
    }
    const previous = this.profileState;
    const currentRoleProfile = this.resolveCurrentRoleProfile();
    const resolvedAlias =
      options?.resolvedAlias ??
      this.resolveVirtualAlias(alias, requestedThinking, typeof requestedThinking === 'string' ? 'explicit' : 'target');
    const model = resolvedAlias !== undefined ? resolvedAlias.concreteModel : this.resolveModelId(alias);
    const recipe = await this.selectedRecipe(model, false, currentRoleProfile);
    const record = this.resolveUsageModel(model, recipe ?? null);
    if (this.delegationPosition !== 'main') assertSubagentModelNotDenied(this.config, model, this.models);

    let nextModelBinding: import('./profileOps').ProfileModelBinding;
    let thinkingLevel: string | undefined;
    let resetThinking = false;
    let defaultThinking: string | undefined;
    let thinkingExplicitOverride: boolean | undefined;
    let thinkingEffortAdjustedOverride: boolean | undefined;

    if (resolvedAlias !== undefined) {
      const sameAlias = previous.modelBinding?.kind === 'alias' && previous.modelBinding.ref === resolvedAlias.aliasName;
      const retainedExplicitEffort =
        typeof requestedThinking === 'string'
          ? requestedThinking
          : requestedThinking === null
            ? undefined
            : sameAlias && previous.modelBinding?.kind === 'alias' && previous.modelBinding.effortSource === 'explicit'
              ? previous.modelBinding.requestedEffort ?? undefined
              : !sameAlias && model === previous.modelAlias && previous.thinkingEffortExplicit
                ? previous.thinkingLevel
                : undefined;
      defaultThinking = resolveMainThinkingCandidate({
        personaThinking: this.currentPersona?.definition.thinkingEffort,
        routeLockedThinking: previous.lockedThinkingEffort,
        profileThinking: resolveProfileThinkingDefault(currentRoleProfile, model, (id) => this.models.resolveId(id)),
      });
      const mismatchPolicy =
        resolvedAlias.effortMismatch ??
        this.config.get<ModelSwitchPreferencesConfig>(MODEL_SWITCH_SECTION)?.effortMismatch ??
        'nearest';
      const candidateEffort = retainedExplicitEffort ?? defaultThinking ?? resolvedAlias.targetThinkingEffort;
      thinkingLevel = resolveThinkingEffortNearestForModel(candidateEffort, record, undefined, mismatchPolicy);
      const effortSource: import('./profileOps').ProfileModelBindingEffortSource =
        retainedExplicitEffort !== undefined
          ? 'explicit'
          : resolvedAlias.targetThinkingEffort !== undefined
            ? 'target'
            : 'default';
      nextModelBinding = {
        kind: 'alias',
        ref: resolvedAlias.aliasName,
        revision: resolvedAlias.revision,
        requestedEffort: retainedExplicitEffort ?? null,
        effortSource,
      };
      thinkingExplicitOverride = retainedExplicitEffort !== undefined ? true : requestedThinking === null ? defaultThinking !== undefined : undefined;
      if (candidateEffort !== undefined) {
        const normalizedCandidate = normalizeRequestedThinkingEffort(candidateEffort) ?? candidateEffort.trim().toLowerCase();
        thinkingEffortAdjustedOverride = thinkingLevel !== normalizedCandidate ? true : undefined;
      }
    } else {
      nextModelBinding = { kind: 'concrete', ref: model };
      resetThinking = requestedThinking === null || requestedThinking === undefined && model !== previous.modelAlias;
      defaultThinking = resetThinking ? resolveMainThinkingCandidate({
        personaThinking: this.currentPersona?.definition.thinkingEffort,
        routeLockedThinking: previous.lockedThinkingEffort,
        profileThinking: resolveProfileThinkingDefault(currentRoleProfile, model, (id) => this.models.resolveId(id)),
      }) : undefined;
      const bindingThinking = resetThinking
        ? defaultThinking ?? derivedBindingThinkingEffort(record, this.config.get<ThinkingConfig>(THINKING_SECTION))
        : undefined;
      if (resetThinking) {
        thinkingLevel = this.resolveThinkingEffort(bindingThinking, record, true);
        thinkingEffortAdjustedOverride = false;
      } else if (typeof requestedThinking === 'string') {
        if (!isRecognizedThinkingEffort(requestedThinking)) {
          this.assertThinkingEffortSupported(requestedThinking, record, model);
        }
        const mismatchPolicy =
          this.config.get<ModelSwitchPreferencesConfig>(MODEL_SWITCH_SECTION)?.effortMismatch ?? 'nearest';
        thinkingLevel = resolveThinkingEffortNearestForModel(requestedThinking, record, undefined, mismatchPolicy);
        const normalizedRequested = normalizeRequestedThinkingEffort(requestedThinking) ?? requestedThinking.trim().toLowerCase();
        thinkingEffortAdjustedOverride = thinkingLevel !== normalizedRequested ? true : undefined;
      } else {
        thinkingLevel = undefined;
      }
      thinkingExplicitOverride = requestedThinking === null ? defaultThinking !== undefined : typeof requestedThinking === 'string' ? true : undefined;
    }

    const config = this.resolveConfigPayload({ modelAlias: model, modelBinding: nextModelBinding, thinkingLevel,
      thinkingEffortExplicit: thinkingExplicitOverride,
      thinkingEffortAdjusted: thinkingEffortAdjustedOverride,
      personaOverrides: previous.personaId === undefined ? undefined : {
        ...previous.personaOverrides, model: alias,
        thinking: requestedThinking === null ? undefined : requestedThinking ?? previous.personaOverrides?.thinking,
      },
    }, record);
    if (resetThinking && config.execution !== undefined) {
      config.execution = { ...config.execution,
        selection: { ...config.execution.selection, overrides: { ...config.execution.selection.overrides, thinking: requestedThinking === null ? null : undefined } },
        sources: { ...config.execution.sources, thinking: defaultThinking === undefined ? 'harness-default' : 'profile' },
      };
    }
    const thinking = config.thinkingEffort ?? this.getEffectiveThinkingLevel();
    const switchAliasRef = nextModelBinding.kind === 'alias' ? nextModelBinding.ref : undefined;
    if (this.delegationPosition !== 'main' && switchAliasRef !== undefined) {
      assertSubagentModelNotDenied(this.config, switchAliasRef, this.models);
    }
    this.assertCurrentBindingConstraints(model, thinking, switchAliasRef);
    const base = previous.boundProfile?.promptBase;
    let nextFields: ResolvedPromptFieldOverrides | undefined;
    let nextCognition: CognitionBinding | undefined;
    let nextDiagnostics: AgentPromptDiagnostics | undefined;
    const oldCognition = this.cognitionBinding;
    const oldCognitionRevision = this.cognitionRevision;
    let nextCognitionRevision = oldCognitionRevision;
    const needsPromptAssembly = model !== previous.modelAlias
      || previous.boundProfile?.promptContextPending === true
      || previous.systemPrompt.length === 0;
    if (needsPromptAssembly) {
      if (base !== undefined) {
        try {
          const assembled = await this.assembleModelSwitchPrompt(model, base, recipe, this.asResolvedRoleProfile(currentRoleProfile));
          config.systemPrompt = assembled.text;
          config.environmentDisclosure = assembled.environment;
          config.promptBase = assembled.promptBase;
          config.renderGeneration = previous.renderGeneration + 1;
          nextFields = assembled.promptFields;
          nextDiagnostics = assembled.promptBase.promptDiagnostics;
          nextCognition = this.cognitionBinding;
          nextCognitionRevision = this.cognitionRevision;
        } finally {
          this.cognitionBinding = oldCognition;
          this.cognitionRevision = oldCognitionRevision;
        }
      } else if (this.declaresCognitionOverlay(previous.modelAlias) || this.declaresCognitionOverlay(model)
        || this.declaresModelProfilePrompt(previous.modelAlias, currentRoleProfile) || this.declaresModelProfilePrompt(model, currentRoleProfile)) {
        throw new Error2(ErrorCodes.CONFIG_INVALID, 'The saved prompt base is unavailable; model switching cannot reconstruct its prompt.');
      }
    }
    const assertConstraints = () => {
      if (this.delegationPosition !== 'main') {
        assertSubagentModelNotDenied(this.config, model, this.models);
        if (switchAliasRef !== undefined) assertSubagentModelNotDenied(this.config, switchAliasRef, this.models);
      }
      this.assertCurrentBindingConstraints(model, thinking, switchAliasRef);
    };
    return {
      model, thinking, config, ...this.modelSwitchCapacity(model, record),
      assertCurrent: () => {
        if (this.profileState !== previous) throw new Error2(ErrorCodes.REQUEST_INVALID, 'The agent binding changed during model switch preparation. Retry against its current binding.');
        assertConstraints();
      },
      syncMetadata: async () => {
        this.assertPreparedBindingCommitted(config, previous);
        assertConstraints();
        if (nextCognition !== undefined) {
          this.cognitionBinding = nextCognition;
          this.cognitionRevision = nextCognitionRevision;
        }
        if (nextDiagnostics !== undefined) this.boundPromptDiagnostics = nextDiagnostics;
        if (nextFields !== undefined) this.promptFieldSnapshot = nextFields;
        await this.syncBindingMetadata();
      },
    };
  }

  private assertPreparedBindingCommitted(config: ConfigUpdatePayload, previous: ProfileModelState): void {
    const current = this.profileState;
    if (current.modelAlias !== config.modelAlias || current.thinkingLevel !== (config.thinkingEffort ?? config.thinkingLevel ?? previous.thinkingLevel)
      || current.executorId !== (config.executorId ?? previous.executorId)
      || current.executorDescriptorRevision !== (config.executorDescriptorRevision ?? previous.executorDescriptorRevision)
      || current.profileDefinitionId !== previous.profileDefinitionId || current.routeId !== previous.routeId
      || current.persona !== previous.persona || current.personaOverrides !== (config.personaOverrides ?? previous.personaOverrides)
      || current.allowParentNotify !== (config.allowParentNotify ?? previous.allowParentNotify)
      || JSON.stringify(current.toolOverride) !== JSON.stringify(config.toolOverride ?? previous.toolOverride)
      || (config.systemPrompt !== undefined && (current.systemPrompt !== config.systemPrompt || current.renderGeneration !== config.renderGeneration))) {
      throw new Error2(ErrorCodes.REQUEST_INVALID, 'The prepared model switch no longer matches the committed agent binding. Retry recovery against its current binding.');
    }
  }

  private modelSwitchCapacity(model: string, effectiveModel?: Model): Pick<import('./profile').PreparedModelSwitchBinding, 'maxContextTokens' | 'reservedTokens'> {
    if (this.isExternalExecutor) return { maxContextTokens: undefined, reservedTokens: undefined };
    const record = effectiveModel ?? this.resolveUsageModel(model);
    const loop = this.config.get<LoopControl>('loopControl');
    const parameters = this.resolveModelParameters(record);
    const maxContextTokens = Math.min(record.capabilities.max_input_tokens ?? record.capabilities.max_context_tokens,
      parameters.contextBudget ?? record.capabilities.max_context_tokens);
    const reserve = loop?.reservedContextSize ?? 0;
    return { maxContextTokens, reservedTokens: Math.max(reserve < maxContextTokens ? reserve : 0,
      parameters.maxCompletionTokens ?? record.maxOutputSize ?? 0) };
  }

  async setModel(
    alias: string,
    assertCurrent?: () => void,
    options?: {
      readonly resolvedAlias?: ResolvedModelAlias;
      readonly requestedThinking?: string | null;
    },
  ): Promise<ProfileSetModelResult> {
    if (this.profileState.execution !== undefined && this.isExternalExecutor) {
      await this.bind({ execution: this.profileState.execution.selection, model: alias }, assertCurrent);
      return { model: this.modelAlias! };
    }
    await this.catalog.ready;
    await this.ensureDelegationPosition();
    if (this.isExternalExecutor) {
      const validated = this.requireValidBinding(this.validateBinding({ modelAlias: alias }));
      const externalAlias = validated.modelAlias!;
      if (this.delegationPosition !== 'main') assertSubagentModelNotDenied(this.config, externalAlias);
      this.assertCurrentBindingConstraints(externalAlias, this.thinkingLevel);
      const changed = this.modelAlias !== externalAlias;
      if (changed) {
        const profile = this.asResolvedRoleProfile(this.resolveCurrentRoleProfile()) ?? this.resolveActiveProfile();
        if (profile !== undefined) await this.resolvePromptFieldSnapshot(profile, externalAlias);
        assertCurrent?.();
        this.update({ modelAlias: externalAlias });
        this.telemetry.track2('model_switch', { model: externalAlias });
        await this.refreshSystemPrompt(true);
      }
      this.refreshCurrentBindingAdvisories(
        { source: validated.modelAlias === alias ? 'runtime-explicit' : 'executor-normalized', requestedValue: alias },
        { source: 'resume-existing', requestedValue: this.thinkingLevel },
      );
      if (this.profileState.personaId !== undefined) this.update({ personaOverrides: { ...this.profileState.personaOverrides, model: alias } });
      await this.syncBindingMetadata();
      return { model: externalAlias };
    }
    const requestedThinking = options?.requestedThinking;
    const explicitThinking = typeof requestedThinking === 'string'
      ? requestedThinking
      : requestedThinking === null
        ? undefined
        : this.profileState.thinkingEffortExplicit
          ? this.thinkingLevel
          : undefined;
    const resolvedAlias =
      options?.resolvedAlias ??
      this.resolveVirtualAlias(
        alias,
        explicitThinking,
        explicitThinking !== undefined ? 'explicit' : 'target',
      );
    const canonicalAlias = resolvedAlias !== undefined ? resolvedAlias.concreteModel : this.resolveModelId(alias);
    if (this.delegationPosition !== 'main') {
      assertSubagentModelNotDenied(this.config, canonicalAlias, this.models);
      if (resolvedAlias !== undefined) assertSubagentModelNotDenied(this.config, resolvedAlias.aliasName, this.models);
    }
    const changed = this.modelAlias !== canonicalAlias;
    const nextModelBinding: import('./profileOps').ProfileModelBinding = resolvedAlias !== undefined
      ? {
          kind: 'alias',
          ref: resolvedAlias.aliasName,
          revision: resolvedAlias.revision,
          requestedEffort: explicitThinking ?? null,
          effortSource: explicitThinking !== undefined
            ? 'explicit'
            : resolvedAlias.targetThinkingEffort !== undefined
              ? 'target'
              : 'default',
        }
      : { kind: 'concrete', ref: canonicalAlias };
    const bindingChanged = !canonicalWireEqual(this.profileState.modelBinding, nextModelBinding);
    const hasConversationHistory = (this.contextMemoryRef?.current?.get().length ?? 0) > 0;
    let sameModelAliasEffort: string | undefined;
    let sameModelAliasAdjusted: boolean | undefined;
    if (!changed && resolvedAlias !== undefined && typeof requestedThinking === 'string') {
      const mismatchPolicy =
        resolvedAlias.effortMismatch ??
        this.config.get<ModelSwitchPreferencesConfig>(MODEL_SWITCH_SECTION)?.effortMismatch ??
        'nearest';
      sameModelAliasEffort = resolveThinkingEffortNearestForModel(
        requestedThinking,
        this.tryResolveRawModel(),
        undefined,
        mismatchPolicy,
      );
      const normalizedRequested = normalizeRequestedThinkingEffort(requestedThinking) ?? requestedThinking.trim().toLowerCase();
      sameModelAliasAdjusted = sameModelAliasEffort !== normalizedRequested;
    }
    if (!changed) {
      this.assertCurrentBindingConstraints(
        canonicalAlias,
        sameModelAliasEffort ?? this.thinkingLevel,
        nextModelBinding.kind === 'alias' ? nextModelBinding.ref : undefined,
      );
    }
    if (this.profileName === undefined && this.routeId === undefined) {
      await this.bind({
        profile: DEFAULT_AGENT_PROFILE_NAME,
        model: alias,
        resolvedAlias,
        thinking: requestedThinking,
        bindingSelection: { model: { source: 'runtime-explicit', requestedValue: alias } },
      }, assertCurrent);
      this.telemetry.track2('model_switch', { model: canonicalAlias });
    } else if (changed) {
      const prepared = await this.prepareModelSwitchBinding(alias, requestedThinking, { resolvedAlias });
      prepared.assertCurrent();
      assertCurrent?.();
      await this.dispatcher.dispatch(new ConfigUpdate(prepared.config));
      this.syncOptionalCapabilityTrustTier(canonicalAlias);
      await prepared.syncMetadata();
      this.telemetry.track2('model_switch', { model: canonicalAlias });
    } else if (bindingChanged || sameModelAliasEffort !== undefined) {
      assertCurrent?.();
      await this.dispatcher.dispatch(new ConfigUpdate({
        modelAlias: canonicalAlias,
        modelBinding: nextModelBinding,
        ...(sameModelAliasEffort !== undefined
          ? {
              thinkingEffort: sameModelAliasEffort,
              thinkingEffortExplicit: true,
              thinkingEffortAdjusted: sameModelAliasAdjusted,
            }
          : {}),
      }));
      await this.syncBindingMetadata();
    }
    this.refreshCurrentBindingAdvisories(
      { source: 'runtime-explicit', requestedValue: alias },
      changed
        ? { source: 'model-default', requestedValue: this.thinkingLevel }
        : { source: 'resume-existing', requestedValue: this.thinkingLevel },
    );
    if (this.profileState.personaId !== undefined) this.update({ personaOverrides: { ...this.profileState.personaOverrides, model: alias } });
    await this.syncBindingMetadata();
    const providerName = this.resolveUsageModel(canonicalAlias).providerName;
    const notice = changed && hasConversationHistory && isUntrustedTrustTier(this.effectiveTrustTier(canonicalAlias))
      ? UNTRUSTED_MODEL_SWITCH_NOTICE
      : undefined;
    return notice === undefined
      ? { model: canonicalAlias, providerName }
      : { model: canonicalAlias, providerName, notice };
  }

  setEffort(level: string): ProfileSetEffortResult {
    this.setThinking(level);
    return { effort: this.getEffectiveThinkingLevel() };
  }

  setThinking(level: string): void {
    const external = this.isExternalExecutor;
    const modelAlias = this.modelAlias;
    if (modelAlias !== undefined && this.delegationPosition !== 'main') {
      assertSubagentModelNotDenied(this.config, modelAlias, external ? undefined : this.models);
    }
    let effort: string;
    if (external) {
      const validated = this.requireValidBinding(this.validateBinding({ thinkingEffort: level }));
      effort = validated.thinkingEffort!;
    } else {
      this.assertThinkingEffortSupported(level, this.tryResolveRawModel(), modelAlias ?? '');
      effort = normalizeRequestedThinkingEffort(level) ?? level;
    }
    this.assertCurrentBindingConstraints(
      modelAlias ?? '',
      effort,
      this.profileState.modelBinding?.kind === 'alias' ? this.profileState.modelBinding.ref : undefined,
    );
    const previousEffort = this.thinkingLevel;
    const requestedEffort = normalizeRequestedThinkingEffort(level) ?? level.trim().toLowerCase();
    const nextBinding = this.profileState.modelBinding?.kind === 'alias'
      ? {
          ...this.profileState.modelBinding,
          requestedEffort: effort,
          effortSource: 'explicit' as const,
        }
      : undefined;
    this.update({ thinkingLevel: effort, thinkingEffortExplicit: true, thinkingEffortAdjusted: requestedEffort !== effort,
      ...(nextBinding !== undefined ? { modelBinding: nextBinding } : {}),
      personaOverrides: this.profileState.personaId === undefined ? undefined : { ...this.profileState.personaOverrides, thinking: level },
    });
    this.refreshCurrentBindingAdvisories(
      { source: 'resume-existing', requestedValue: modelAlias },
      { source: external && effort !== requestedEffort ? 'executor-normalized' : 'runtime-explicit', requestedValue: level },
    );
    if (effort !== previousEffort) {
      this.telemetry.track2('thinking_toggle', {
        enabled: effort !== 'off',
        effort,
        from: previousEffort,
      });
    }
  }

  restoreDefaultThinking(): void {
    const existingExecution = this.profileState.execution;
    if (existingExecution !== undefined && existingExecution.selection.executor !== 'native') return;
    const external = this.isExternalExecutor;
    const modelAlias = this.modelAlias;
    if (!external && modelAlias === undefined) return;
    const profile = this.profileState.boundProfile ?? this.activeProfile;
    const resolveId = external ? (id: string) => id : (id: string) => this.models.resolveId(id);
    const profileModelThinking = !external && modelAlias !== undefined
      ? resolveModelProfileEntry(profile?.modelProfiles, modelAlias, resolveId)?.thinkingEffort
      : undefined;
    const nativeDefaults = existingExecution === undefined
      ? undefined
      : this.config.get<AgentExecutorOverridesConfig>(AGENT_EXECUTOR_OVERRIDES_SECTION)?.['native']?.defaults;
    const executionProfile = this.activeProfile ?? (this.profileState.boundProfile !== undefined
      ? normalizeAgentProfile({ ...this.profileState.boundProfile, systemPrompt: () => '' })
      : undefined);
    const nextExecution = existingExecution === undefined ? undefined : resolveSelectedExecutionBinding(
      existingExecution.selection,
      { model: modelAlias !== existingExecution.effective.model ? modelAlias : undefined, thinking: null },
      nativeDefaults,
      executionProfile,
      existingExecution,
      { model: this.nativeEngineDefaultModel(), thinkingFor: (model) => this.nativeEngineDefaultThinking(model) },
    );
    const requestedThinking = nextExecution !== undefined
      ? nextExecution.effective.thinking
      : resolveMainThinkingCandidate({
          personaThinking: this.currentPersona?.definition.thinkingEffort,
          routeLockedThinking: this.profileState.lockedThinkingEffort,
          profileThinking: resolveProfileThinkingDefault(profile, modelAlias ?? '', resolveId),
        });
    const effort = external
      ? requestedThinking ?? 'off'
      : this.resolveThinkingEffort(requestedThinking, this.tryResolveRawModel(), true);
    const thinkingSource = nextExecution !== undefined
      ? nextExecution.sources['thinking'] === 'profile' ? 'profile-default' as const
        : nextExecution.sources['thinking'] === 'harness-settings' ? 'config-default' as const
          : 'model-default' as const
      : this.profileState.lockedThinkingEffort !== undefined ? 'route-default' as const
        : profileModelThinking !== undefined ? 'model-profile-default' as const
          : requestedThinking !== undefined ? 'profile-default' as const
            : 'model-default' as const;
    const explicit = external ? requestedThinking !== undefined : thinkingSource !== 'model-default';
    const previousEffort = this.thinkingLevel;
    const personaOverrides = this.profileState.personaId === undefined
      ? undefined
      : { ...this.profileState.personaOverrides };
    if (personaOverrides !== undefined) delete personaOverrides.thinking;
    const clearedBinding = this.profileState.modelBinding?.kind === 'alias'
      ? {
          ...this.profileState.modelBinding,
          requestedEffort: null,
          effortSource: 'default' as const,
        }
      : undefined;
    this.update({
      thinkingLevel: effort,
      thinkingEffortExplicit: explicit,
      thinkingEffortAdjusted: false,
      ...(clearedBinding !== undefined ? { modelBinding: clearedBinding } : {}),
      personaOverrides,
      ...(nextExecution !== undefined ? { execution: nextExecution } : {}),
    });
    this.refreshCurrentBindingAdvisories(
      { source: 'resume-existing', requestedValue: modelAlias },
      { source: external ? (explicit ? 'profile-default' : 'model-default') : thinkingSource, requestedValue: effort },
    );
    if (effort !== previousEffort) {
      this.telemetry.track2('thinking_toggle', {
        enabled: effort !== 'off',
        effort,
        from: previousEffort,
      });
    }
  }

  private assertThinkingEffortSupported(
    requested: string,
    model: Model | undefined,
    modelAlias: string,
  ): void {
    const normalized = normalizeRequestedThinkingEffort(requested);
    const efforts = model?.supportEfforts ?? [];
    const declared = normalized === 'off'
      ? model?.alwaysThinking !== true
      : efforts.length === 0 || efforts.includes(normalized ?? '');
    if (normalized !== undefined && declared && this.supportsThinkingEffort(normalized, model)) return;
    const supported = efforts.length === 0 ? 'off' : ['off', ...efforts].join(', ');
    throw new ProfileError(
      ProfileErrors.codes.MODEL_CONFIG_INVALID,
      `Thinking effort "${requested}" is not supported by model "${modelAlias}". Supported efforts: ${supported}.`,
    );
  }

  getModel(): string {
    return this.modelAlias ?? '';
  }

  getModelDisplayName(): string | undefined {
    if (this.isExternalExecutor) return undefined;
    const alias = this.modelAlias;
    if (alias === undefined || alias === '') return undefined;
    let configured;
    try {
      configured = this.modelCatalog.get(alias);
    } catch {
      configured = undefined;
    }
    return resolveModelDisplayName(this.models, alias, configured) ?? undefined;
  }

  useProfile(profile: ResolvedAgentProfile, context: SystemPromptContext): void {
    this.activeProfile = profile;
    this.activeProfileDefinitionId = profile.definitionId;
    const rendered = profile.renderSystemPrompt({
      ...context,
      promptVariables: this.config.get<PromptConfig>(PROMPT_SECTION)?.variables,
    });
    const systemPrompt = injectDelegationContext(rendered.text, undefined);
    this.update({
      profileName: profile.name,
      systemPrompt,
      environmentDisclosure: rendered.environment,
      agentsMdPaths: extractAgentsMdPathsFromSystemPrompt(systemPrompt),
      disallowedTools: profile.disallowedTools ?? [],
      disabledToolGroups: profile.disabledToolGroups,
    });
    this.setActiveTools(profile.tools);
  }

  async applyProfile(profile: ResolvedAgentProfile, options?: ApplyProfileOptions): Promise<void> {
    await this.assertProfileToolPatterns(profile);
    const context = await this.buildSystemPromptContext(profile, options);
    this.activeProfile = profile;
    this.activeProfileDefinitionId = profile.definitionId;
    const assembled = await this.assembleBoundSystemPrompt(
      profile,
      context,
      this.modelAlias ?? '',
      undefined,
      this.currentPersona,
      this.profileState.roomPrompt,
    );
    this.promptFieldSnapshot = assembled.promptFields;
    this.promptConfigurationSignature = this.promptFieldSignature(profile, this.modelAlias ?? '', assembled.promptFields);
    this.update({
      profileName: profile.name,
      systemPrompt: assembled.text,
      environmentDisclosure: assembled.environment,
      agentsMdPaths: extractAgentsMdPathsFromSystemPrompt(assembled.text),
      disallowedTools: profile.disallowedTools ?? [],
      disabledToolGroups: profile.disabledToolGroups,
    });
    this.setActiveTools(profile.tools);
    this.seedAgentsMdReminder(assembled.text, context);
    this.cacheAgentsMdWarning(context);
    this.publishAgentsMdWarning();
    this.publishToolPatternWarnings();
  }

  async applyPersonaSettings(restoreDefaults = false): Promise<void> {
    const runApply = async (): Promise<void> => {
      await this.systemPromptRefreshTail.catch(() => undefined);
      const previous = this.profileState;
      if (previous.personaId === undefined) throw new Error2(ErrorCodes.REQUEST_INVALID, 'This conversation has no persona binding.');
      const assertCurrent = () => {
        if (this.profileState !== previous) {
          throw new Error2(ErrorCodes.REQUEST_INVALID, 'Persona settings changed while applying; retry.');
        }
      };
      assertCurrent();
      const persona = await this.loadPersonaSnapshot(previous.personaId);
      const overrides = restoreDefaults ? {} : previous.personaOverrides ?? {
        profile: previous.routeId ?? previous.profileName, model: previous.modelAlias, thinking: previous.thinkingLevel,
      };
      const sameProfile = overrides.profile !== undefined && (overrides.profile === previous.profileName || overrides.profile === previous.routeId);
      const saved = {
        activeProfile: this.activeProfile, activeProfileDefinitionId: this.activeProfileDefinitionId,
        cognition: this.cognitionBinding, cognitionRevision: this.cognitionRevision,
        diagnostics: this.boundPromptDiagnostics, promptFields: this.promptFieldSnapshot,
        signature: this.promptConfigurationSignature, persona: this.personaSnapshot,
        skills: this.frozenSkillListing, plugins: this.frozenPluginSections,
      };
      try {
        await this.bind({
          endpoint: sameProfile && overrides.model === previous.modelAlias ? previous.endpoint : undefined,
          persona: previous.personaId, personaSnapshot: persona, personaOverrides: overrides,
          profile: previous.routeId !== undefined && sameProfile ? undefined : overrides.profile,
          route: previous.routeId !== undefined && sameProfile ? previous.routeId : undefined,
          resolvedProfile: sameProfile && previous.routeId === undefined ? this.resolveActiveProfile() : undefined,
          model: overrides.model, thinking: overrides.thinking, roomPrompt: previous.roomPrompt,
          lease: previous.appliedLease, spawnPolicy: previous.spawnPolicy,
          dispatchDecision: previous.dispatchDecision, executionRestriction: previous.executionRestriction,
          allowParentNotify: previous.allowParentNotify, delegationPosition: this.delegationPosition,
        }, assertCurrent);
      } catch (error) {
        if (this.profileState === previous) {
          this.activeProfile = saved.activeProfile;
          this.activeProfileDefinitionId = saved.activeProfileDefinitionId;
          this.cognitionBinding = saved.cognition;
          this.cognitionRevision = saved.cognitionRevision;
          this.boundPromptDiagnostics = saved.diagnostics;
          this.promptFieldSnapshot = saved.promptFields;
          this.promptConfigurationSignature = saved.signature;
          this.personaSnapshot = saved.persona;
          this.frozenSkillListing = saved.skills;
          this.frozenPluginSections = saved.plugins;
        }
        throw error;
      }
    };
    const loop = this.loopRef?.current;
    if (loop !== undefined && loop.status().state === 'running') {
      await loop.atStepBoundary(async () => {
        await runApply();
      }, { preemptForeground: false });
      return;
    }
    const execution = this.executionRef?.current;
    if (execution !== undefined && execution.status().state !== 'idle') {
      await execution.settled();
    }
    await runApply();
  }

  async rebuildPromptContext(options?: { readonly preserveUnchangedRenderGeneration?: boolean }): Promise<void> {
    await this.systemPromptRefreshTail.catch(() => undefined);
    this.memorySnapshot.invalidate();
    const current = this.profileState;
    const bindingSelection: BindAgentInput['bindingSelection'] = {
      model: { source: 'resume-existing', requestedValue: current.modelAlias },
      thinking: { source: current.thinkingEffortExplicit === true ? 'resume-existing' : 'model-default', requestedValue: current.thinkingLevel },
    };
    if (current.execution !== undefined && this.isExternalExecutor) {
      await this.bind({ execution: current.execution.selection });
      return;
    }
    if (current.execution !== undefined && current.profileName !== undefined && current.execution.selection.profile_file === undefined
      && (this.catalog.get(current.profileName)?.executor ?? 'native') !== current.execution.selection.executor) {
      await this.bind({ execution: current.execution.selection });
      return;
    }
    if (current.execution?.selection.profile_file !== undefined) {
      await this.bind({ endpoint: current.endpoint, execution: current.execution.selection, model: current.modelAlias, modelBinding: current.modelBinding, thinking: current.thinkingLevel,
        personaSnapshot: current.persona ?? this.currentPersona, personaOverrides: current.personaOverrides,
        bindingSelection, delegationPosition: this.delegationPosition });
      return;
    }
    if (current.profileName === undefined) {
      if (current.modelAlias === undefined) return;
      await this.bind({
        profile: DEFAULT_AGENT_PROFILE_NAME,
        endpoint: current.endpoint,
        model: current.modelAlias,
        modelBinding: current.modelBinding,
        thinking: current.thinkingLevel,
        bindingSelection,
        toolOverride: current.disallowedTools?.length
          ? {
              ...current.toolOverride,
              disallowedTools: [...new Set([
                ...(current.toolOverride?.disallowedTools ?? []), ...current.disallowedTools,
              ])],
            }
          : current.toolOverride,
        personaSnapshot: current.persona ?? this.currentPersona,
        personaOverrides: current.personaOverrides,
        lease: current.appliedLease,
        spawnPolicy: current.spawnPolicy,
        dispatchDecision: current.dispatchDecision,
        executionRestriction: current.executionRestriction,
        allowParentNotify: current.allowParentNotify,
        delegationPosition: this.delegationPosition,
      });
      return;
    }
    const liveProfile = this.catalog.get(current.profileName);
    if (liveProfile === undefined || liveProfile.private === true ||
      (current.routeId !== undefined && !this.catalog.listRoutes().some((route) => route.id === current.routeId))) {
      this.frozenSkillListing = undefined;
      this.frozenPluginSections = undefined;
      await this.refreshSystemPromptNow(true, true);
      return;
    }
    this.activeProfile = undefined;
    this.frozenSkillListing = undefined;
    this.frozenPluginSections = undefined;
    this.promptConfigurationSignature = 'invalidated';
    await this.bind({
      endpoint: current.endpoint,
      personaSnapshot: current.persona ?? this.currentPersona,
      personaOverrides: current.personaOverrides,
      profile: current.profileName,
      route: current.routeId,
      model: current.modelAlias,
      modelBinding: current.modelBinding,
      thinking: current.thinkingLevel,
      bindingSelection,
      lease: current.appliedLease,
      spawnPolicy: current.spawnPolicy,
      preserveUnchangedRenderGeneration: options?.preserveUnchangedRenderGeneration,
      delegationPosition: this.delegationPosition,
    });
  }

  async refreshMemorySnapshot(): Promise<void> {
    if (this.states.get(dynamicPromptKey)?.enabled !== true) return;
    this.syncRestoredPersona();
    this.memorySnapshot.invalidate();
    await this.publishMemoryProjection(await this.memorySnapshot.get(this.states.get(dynamicPromptKey)?.context.memory));
  }

  async reconcileSpaceSnapshot(): Promise<void> {
    const previous = this.states.get(dynamicPromptKey);
    if (previous === undefined && this.profileState.profileName === undefined) return;
    const space = projectSpaceIdentity(this.bootstrap);
    if (JSON.stringify(previous?.context.space) === JSON.stringify(space)) return;
    const context = { ...previous?.context, space };
    const content = dynamicPromptContent(context);
    await this.dispatcher.dispatch(new ProfileDynamicSnapshot({ enabled: previous?.enabled ?? false,
      revision: (previous?.revision ?? 0) + 1, context, content, hash: dynamicPromptSnapshotHash(context) }));
  }

  async reconcileMemorySnapshot(): Promise<void> {
    if (this.states.get(dynamicPromptKey)?.enabled !== true) return;
    const memory = await this.memorySnapshot.refreshIfDirty();
    if (memory !== undefined) await this.publishMemoryProjection(memory);
  }

  async reconcilePluginUsage(): Promise<void> {
    if (!this.pluginUsage?.enabled() || !this.pluginUsageDirty) return;
    const previous = this.states.get(dynamicPromptKey);
    if (previous === undefined) return;
    this.pluginUsageDirty = false;
    try {
      await this.skillCatalog.ready;
      const pluginSections = await this.resolvePluginSections();
      const skills = this.skillCatalog.catalog.getModelSkillListing();
      this.frozenSkillListing = skills;
      const context = { ...previous.context, pluginSections, skills, pluginBlocks: Object.fromEntries(this.frozenPluginBlocks ?? []) };
      const content = dynamicPromptContent(context);
      const hash = dynamicPromptSnapshotHash(context);
      if (!previous.enabled) {
        let systemPrompt = this.profileState.systemPrompt;
        for (const [before, after] of [[previous.context.pluginSections ?? '', pluginSections], [previous.context.skills ?? '', skills]] as const) {
          if (before === after) continue;
          systemPrompt = before.length > 0 && systemPrompt.includes(before)
            ? systemPrompt.replace(before, after)
            : after.length > 0 ? `${systemPrompt}\n\n${after}` : systemPrompt;
        }
        if (systemPrompt !== this.profileState.systemPrompt) this.update({ systemPrompt });
      }
      if ((hash !== previous.hash && promptSectionHash(content) !== previous.hash) || previous.context.pluginBlocks === undefined) {
        await this.dispatcher.dispatch(new ProfileDynamicSnapshot({ enabled: previous.enabled, revision: previous.revision + 1, context, content, hash }));
      }
    } catch (error) {
      this.pluginUsageDirty = true;
      throw error;
    }
  }

  private async publishMemoryProjection(memory: string): Promise<void> {
    const previous = this.states.get(dynamicPromptKey);
    if (previous?.enabled !== true || previous.context.memory === memory) return;
    const context = { ...previous.context, memory };
    const content = dynamicPromptContent(context);
    const hash = dynamicPromptSnapshotHash(context);
    if (hash === previous.hash || promptSectionHash(content) === previous.hash) return;
    await this.dispatcher.dispatch(new ProfileDynamicSnapshot({ enabled: true, revision: previous.revision + 1, context, content, hash }));
  }

  refreshSystemPrompt(adoptPromptInputs = false): Promise<void> {
    const refresh = this.systemPromptRefreshTail.catch(() => undefined).then(() => this.refreshSystemPromptNow(adoptPromptInputs));
    this.systemPromptRefreshTail = refresh;
    return refresh;
  }

  private async refreshSystemPromptNow(adoptPromptInputs: boolean, propagate = false): Promise<void> {
    try {
      if (!adoptPromptInputs && this.profileState.boundProfile !== undefined) {
        await this.restoreCommittedPromptProjections();
        if (this.profileState.boundProfile.promptBase?.inputs === undefined) return;
      }
      if (this.profileState.execution !== undefined && this.isExternalExecutor) return;
      this.syncRestoredPersona();
      const profile = this.resolveActiveProfile();
      if (profile === undefined) {
        if (propagate) throw new Error2(ErrorCodes.CONFIG_INVALID, 'The saved profile cannot be resolved for context rebuild.');
        return;
      }
      const renderProfile = { ...profile, ...effectiveToolBinding(this.data().toolPolicyBase ?? profile, this.profileState.toolOverride, this.profileState.boundProfile) };
      const context = await this.buildSystemPromptContext(renderProfile);
      this.activeProfile = profile;
      const assembled = await this.assembleBoundSystemPrompt(
        renderProfile,
        context,
        this.modelAlias ?? '',
        adoptPromptInputs ? undefined : this.profileState.boundProfile?.promptBase,
        this.currentPersona,
        this.profileState.roomPrompt,
      );
      this.promptFieldSnapshot = assembled.promptFields;
      this.promptConfigurationSignature = this.promptFieldSignature(profile, this.modelAlias ?? '', assembled.promptFields);
      const current = this.profileState;
      const agentsMdPaths = extractAgentsMdPathsFromSystemPrompt(assembled.text);
      if (adoptPromptInputs || current.profileName !== profile.name || current.systemPrompt !== assembled.text
        || (current.boundProfile !== undefined && JSON.stringify(current.boundProfile.promptBase) !== JSON.stringify(assembled.promptBase))
        || JSON.stringify(current.environmentDisclosure) !== JSON.stringify(assembled.environment)
        || JSON.stringify(current.agentsMdPaths) !== JSON.stringify(agentsMdPaths)) {
        this.update({
          profileName: profile.name,
          systemPrompt: assembled.text,
          promptBase: assembled.promptBase,
          environmentDisclosure: assembled.environment,
          agentsMdPaths,
        });
      }
      this.seedAgentsMdReminder(assembled.text, context);
      this.cacheAgentsMdWarning(context);
      this.publishAgentsMdWarning();
    } catch (error) {
      void this.dispatcher.dispatch(
        new WarningIssued({
          message: `System prompt refresh skipped: ${error instanceof Error ? error.message : String(error)}`,
          code: 'system-prompt-refresh-failed',
        }),
      );
      if (propagate) throw error;
    }
  }

  private declaresCognitionOverlay(modelAlias: string | undefined): boolean {
    if (modelAlias === undefined || modelAlias.length === 0) return false;
    const cognition = selectCognitionConfig(this.models.get(modelAlias)?.cognition, this.delegationPosition);
    return [cognition?.overlay, cognition?.steering, cognition?.anchor].some(hasCognitionContent);
  }

  private declaresModelProfilePrompt(modelAlias: string | undefined, profile: Pick<ResolvedAgentProfile, 'modelPromptLayers' | 'modelProfiles' | 'sourcePath'> | undefined = this.activeProfile): boolean {
    if (profile === undefined) return false;
    return modelPromptLayers(profile).some((layer) => declaresModelProfilePrompt(
      layer.entries,
      modelAlias,
      this.isExternalExecutor ? (id) => id : (id) => this.models.resolveId(id),
      this.delegationPosition,
    ));
  }

  publishBindingAdvisories(): void {
    for (const advisory of this.profileState.bindingAdvisories ?? []) {
      const key = bindingAdvisoryKey(advisory);
      if (this.emittedBindingAdvisories.has(key)) continue;
      this.emittedBindingAdvisories.add(key);
      void this.dispatcher.dispatch(
        new WarningIssued({
          code: 'profile-binding-advisory',
          message: advisory.message,
          advisory,
        }),
      );
    }
  }

  private collectBindingAdvisories(input: {
    readonly profile?: ResolvedAgentProfile | import('./boundProfile').BoundProfile;
    readonly profileName: string;
    readonly profileIncludesOverlays?: boolean;
    readonly route?: {
      readonly id: string;
      readonly lockedModelAlias?: string;
      readonly lockedThinkingEffort?: string;
    };
    readonly lease?: SubagentLease;
    readonly spawnPolicy?: SpawnConstraints;
    readonly additionalConstraints?: readonly (BindingConstraintInput | SpawnConstraints)[];
    readonly model: string;
    readonly aliasRef?: string;
    readonly thinking: string;
    readonly modelSelection: BindingSelectionValue;
    readonly thinkingSelection: BindingSelectionValue;
    readonly models?: IModelService;
  }): readonly BindingAdvisory[] {
    const layers: BindingConstraintInput[] = [];
    if (input.profile !== undefined) {
      const profileConstraints = input.profileIncludesOverlays === true
        ? roleConstraintsFromProfile(input.profile)
        : roleConstraintsFromProfile({
            ...input.profile,
            modelConstraintProfiles: input.lease?.modelProfiles === undefined
              ? input.profile.modelConstraintProfiles
              : [...(input.profile.modelConstraintProfiles ?? []), ...(input.profile.modelProfiles ?? [])],
            modelProfiles: input.lease?.modelProfiles === undefined ? input.profile.modelProfiles : undefined,
          });
      layers.push({
        constraints: profileConstraints,
        ruleSource: input.profile.fileDefinition === undefined
          ? `profile:${input.profileName}`
          : `profile-file:${input.profile.sourcePath ?? input.profileName}`,
      });
    }
    if (input.profileIncludesOverlays !== true && input.lease !== undefined) {
      layers.push({
        constraints: input.lease,
        ruleSource: `caller-lease:${input.profileName}`,
      });
    }
    if (input.profileIncludesOverlays !== true && input.spawnPolicy !== undefined) {
      layers.push({
        constraints: input.spawnPolicy,
        ruleSource: 'caller-spawn-constraints',
      });
    }
    for (const [index, entry] of (input.additionalConstraints ?? []).entries()) {
      layers.push('constraints' in entry
        ? entry
        : { constraints: entry, ruleSource: `caller-constraint:${String(index + 1)}` });
    }
    const userMain = this.delegationPosition === 'main' && this.agentScope.agentId === MAIN_AGENT_ID;
    const advisories: BindingAdvisory[] = layers.flatMap((layer) =>
      roleBindingAdvisories({
        model: input.model,
        aliasRef: input.aliasRef,
        requestedModel: input.modelSelection.requestedValue,
        thinking: input.thinking,
        requestedThinking: input.thinkingSelection.requestedValue,
        constraints: layer.constraints,
        models: input.models,
        ruleSource: layer.ruleSource,
        modelValueSource: input.modelSelection.source,
        thinkingValueSource: input.thinkingSelection.source,
        position: userMain ? 'main' : 'sub',
      }),
    );
    if (userMain) return advisories;
    if (input.route?.lockedModelAlias !== undefined) {
      const advisory = pinBindingAdvisory({
        dimension: 'model',
        ruleSource: `route:${input.route.id}`,
        pinnedValue: input.route.lockedModelAlias,
        requestedValue: input.modelSelection.requestedValue,
        effectiveValue: input.model,
        valueSource: input.modelSelection.source,
        model: input.model,
        models: input.models,
      });
      if (advisory !== undefined) advisories.push(advisory);
    }
    if (input.route?.lockedThinkingEffort !== undefined) {
      const advisory = pinBindingAdvisory({
        dimension: 'thinking_effort',
        ruleSource: `route:${input.route.id}`,
        pinnedValue: input.route.lockedThinkingEffort,
        requestedValue: input.thinkingSelection.requestedValue,
        effectiveValue: input.thinking,
        valueSource: input.thinkingSelection.source,
        model: input.model,
      });
      if (advisory !== undefined) advisories.push(advisory);
    }
    if (input.route?.lockedModelAlias === undefined && input.lease?.modelAlias !== undefined) {
      const advisory = pinBindingAdvisory({
        dimension: 'model',
        ruleSource: `caller-lease:${input.profileName}`,
        pinnedValue: input.lease.modelAlias,
        requestedValue: input.modelSelection.requestedValue,
        effectiveValue: input.model,
        valueSource: input.modelSelection.source,
        model: input.model,
        models: input.models,
      });
      if (advisory !== undefined) advisories.push(advisory);
    }
    if (input.route?.lockedThinkingEffort === undefined && input.lease?.thinkingEffort !== undefined) {
      const advisory = pinBindingAdvisory({
        dimension: 'thinking_effort',
        ruleSource: `caller-lease:${input.profileName}`,
        pinnedValue: input.lease.thinkingEffort,
        requestedValue: input.thinkingSelection.requestedValue,
        effectiveValue: input.thinking,
        valueSource: input.thinkingSelection.source,
        model: input.model,
      });
      if (advisory !== undefined) advisories.push(advisory);
    }
    return [...new Map(advisories.map((advisory) => [bindingAdvisoryKey(advisory), advisory])).values()];
  }

  assertBindingConstraints(model: string, thinking: string, aliasRef?: string): void {
    this.assertCurrentBindingConstraints(model, thinking, aliasRef);
  }

  private assertCurrentBindingConstraints(model: string, thinking: string, aliasRef?: string): void {
    const data = this.data();
    const forced = this.isExternalExecutor ? undefined
      : this.validatedForcedThinkingEffort(thinking as ThinkingEffort, this.resolveModelForThinking(model), model);
    this.collectBindingAdvisories({
      profile: this.resolveCurrentRoleProfile() ?? this.activeProfile,
      profileName: data.profileName ?? 'saved',
      profileIncludesOverlays: true,
      model,
      aliasRef,
      thinking: forced ?? thinking,
      modelSelection: { source: 'runtime-explicit', requestedValue: aliasRef ?? model },
      thinkingSelection: { source: forced === undefined ? 'runtime-explicit' : 'environment-forced', requestedValue: thinking },
      models: this.isExternalExecutor ? undefined : this.models,
    });
  }

  private refreshCurrentBindingAdvisories(
    modelSelection: BindingSelectionValue,
    thinkingSelection: BindingSelectionValue,
  ): void {
    const data = this.data();
    if (data.modelAlias === undefined) return;
    const effectiveThinkingSelection = data.thinkingEffortSource === 'forced'
      ? { source: 'environment-forced' as const, requestedValue: data.thinkingLevel }
      : thinkingSelection;
    const advisories = this.collectBindingAdvisories({
      profile: this.resolveCurrentRoleProfile() ?? this.activeProfile,
      profileName: data.profileName ?? 'saved',
      profileIncludesOverlays: true,
      route: data.routeId === undefined ? undefined : {
        id: data.routeId,
        lockedModelAlias: data.lockedModelAlias,
        lockedThinkingEffort: data.lockedThinkingEffort,
      },
      lease: data.appliedLease,
      spawnPolicy: data.spawnPolicy,
      model: data.modelAlias,
      aliasRef: data.modelBinding?.kind === 'alias' ? data.modelBinding.ref : undefined,
      thinking: data.effectiveThinkingLevel ?? data.thinkingLevel,
      modelSelection,
      thinkingSelection: effectiveThinkingSelection,
      models: this.isExternalExecutor ? undefined : this.models,
    });
    if (!bindingAdvisoriesEqual(data.bindingAdvisories, advisories)) {
      this.update({ bindingAdvisories: advisories });
    }
    this.publishBindingAdvisories();
  }

  private promptFieldSignature(
    profile: Omit<BoundProfile, 'endpoint'>,
    alias: string,
    snapshot: ResolvedPromptFieldOverrides,
  ): string {
    const config = this.config.get<PromptConfig>(PROMPT_SECTION);
    return JSON.stringify({
      fields: snapshot.fields,
      variables: config?.variables ?? {},
      delegation: this.config.get<AgentsConfig | undefined>(AGENTS_SECTION)?.delegation,
      profile: profile.definitionId ?? profile.name,
      model: alias,
      position: this.delegationPosition,
      cognition: selectCognitionConfig(this.models.get(alias)?.cognition, this.delegationPosition),
    });
  }

  private async selectedRecipe(alias: string, external = this.isExternalExecutor, profile: Omit<BoundProfile, 'endpoint'> | undefined = this.profileState.boundProfile ?? this.resolveActiveProfile(), reportFailure = true): Promise<import('@kiki/protocol').ResolvedRecipe | undefined> {
    if (external) return undefined;
    const model = this.models.get(alias);
    const resolveId = (profile?.executor ?? 'native') === 'native' ? (id: string) => this.models.resolveId(id) : (id: string) => id;
    const matchedRecipeOptions = profile === undefined
      ? undefined
      : mergeRecipeOptions(...modelPromptLayers(profile).map((layer) => resolveModelProfileEntry(layer.entries, alias, resolveId)?.recipeOptions));
    const modelOptions = mergeRecipeOptions(model?.recipeOptions, profile?.recipe === undefined ? profile?.recipeOptions : undefined, matchedRecipeOptions);
    const profileOptions = mergeRecipeOptions(profile?.recipeOptions, matchedRecipeOptions);
    const references = [{ surface: 'model' as const, id: model?.recipe, options: modelOptions }, { surface: 'profile' as const, id: profile?.recipe, options: profileOptions }].filter((entry) => entry.id !== undefined && entry.id !== 'off');
    if (references.length === 0) return undefined;
    const profileBase = profile?.sourcePath === undefined ? undefined : hostPath.dirname(profile.sourcePath);
    const layers: import('@kiki/protocol').RecipeResolvedLayer[] = [];
    for (const reference of references) {
      const raw = reference.id!;
      try {
        if (this.recipes === undefined) throw new ProfileError(ProfileErrors.codes.MODEL_CONFIG_INVALID, 'Recipe service is unavailable');
        const file = isRecipeFileReference(raw);
        const installation_id = file ? reference.surface === 'profile'
          ? resolveRecipeFileLocator(raw, profileBase) : resolveModelRecipeReference(raw, alias, this.config, this.bootstrap)
          : raw.trim().replace(/^installation:/u, '');
        layers.push({ surface: reference.surface, installation_id, resolved: await this.recipes.resolve(installation_id, undefined, reference.options) });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        const details = { ...(error instanceof Error2 ? error.details : undefined), profile: profile?.name, profilePath: profile?.sourcePath, surface: reference.surface, reference: raw, model: alias, reason };
        const message = `Profile "${profile?.name ?? this.profileName ?? 'agent'}" could not apply ${reference.surface} Recipe "${raw}": ${reason}`;
        if (reportFailure) {
          this.log.current?.warn('Profile Recipe resolution failed', details);
          await this.dispatcher.dispatch(new WarningIssued({ code: 'profile.recipe_resolution_failed', message }));
        }
        throw new Error2(error instanceof Error2 ? error.code : ProfileErrors.codes.MODEL_CONFIG_INVALID, message, { cause: error, details });
      }
    }
    return composeRecipeLayers(layers, model?.overrides);
  }

  private async resolvePromptFieldSnapshot(
    profile: Omit<BoundProfile, 'endpoint'>,
    alias: string,
    recipe?: import('@kiki/protocol').ResolvedRecipe | null,
  ): Promise<ResolvedPromptFieldOverrides> {
    await this.ensureDelegationPosition();
    return resolveProfilePromptFields(profile, alias, this.delegationPosition,
      this.config, this.models, this.promptFields, recipe === undefined ? await this.selectedRecipe(alias, (profile.executor ?? 'native') !== 'native', profile) : recipe ?? undefined);
  }

  private async assembleModelSwitchPrompt(
    alias: string,
    base: import('./boundProfile').BoundPromptBase,
    recipe?: import('@kiki/protocol').ResolvedRecipe,
    roleProfile?: ResolvedAgentProfile,
  ) {
    const profile = roleProfile ?? this.resolveActiveProfile();
    if (profile === undefined) throw new Error2(ErrorCodes.CONFIG_INVALID, 'The saved role cannot be resolved for model switching.');
    const dynamic = this.states.get(dynamicPromptKey);
    const tierChanged =
      isUntrustedTrustTier(this.effectiveTrustTier(this.profileState.modelAlias)) !==
      isUntrustedTrustTier(this.effectiveTrustTier(alias));
    let context: SystemPromptContext;
    if (
      dynamic?.enabled === true
      && (profile.executor ?? 'native') === 'native'
      && this.profileState.boundProfile?.promptContextPending !== true
      && !this.promptLayoutMigrationPending
      && !tierChanged
    ) {
      context = stablePromptContext({
        ...dynamic.context,
        skillActive: this.isToolActiveForProfile(profile, 'Skill'),
        persona: this.currentPersona === undefined ? '' : PERSONA_PROMPT_MARKER,
      });
    } else {
      const previousModelAlias = this.profileState.modelAlias;
      if (tierChanged) {
        this.syncOptionalCapabilityTrustTier(alias);
        this.memorySnapshot.invalidate();
      }
      try {
        context = await this.buildSystemPromptContext(profile, undefined, this.currentPersona ?? null, alias);
      } finally {
        if (tierChanged) {
          this.syncOptionalCapabilityTrustTier(previousModelAlias);
          this.memorySnapshot.invalidate();
        }
      }
    }
    const diagnostics = this.boundPromptDiagnostics;
    try {
      return await this.assembleBoundSystemPrompt(profile, context, alias, { ...base, inputs: undefined }, this.currentPersona, this.profileState.roomPrompt, recipe ?? null);
    } finally {
      this.boundPromptDiagnostics = diagnostics;
    }
  }

  private async assembleBoundSystemPrompt(
    profile: ResolvedAgentProfile,
    context: SystemPromptContext,
    alias: string,
    savedBase?: import('./boundProfile').BoundPromptBase,
    persona?: PersonaSnapshot,
    roomPrompt?: string,
    selected?: import('@kiki/protocol').ResolvedRecipe | null,
    preserveUnchangedCognitionRevision = false,
  ): Promise<{ readonly text: string; readonly environment: EnvironmentDisclosureSnapshot; readonly promptBase: import('./boundProfile').BoundPromptBase; readonly promptFields: ResolvedPromptFieldOverrides; readonly personaPositionExplicit: boolean; readonly personaBaseHasIdentity: boolean }> {
    const frozen = savedBase?.inputs;
    const recipe = frozen === undefined ? selected === undefined ? await this.selectedRecipe(alias, (profile.executor ?? 'native') !== 'native', profile) : selected ?? undefined : structuredClone(frozen.cognition.recipe?.resolved) as import('@kiki/protocol').ResolvedRecipe | undefined;
    const promptVariables = frozen?.variables ?? this.config.get<PromptConfig>(PROMPT_SECTION)?.variables;
    const promptFields = frozen?.fields ?? await this.resolvePromptFieldSnapshot(profile, alias, recipe ?? null);
    const rendered = profile.renderSystemPrompt({
      ...context,
      persona: persona === undefined ? '' : PERSONA_PROMPT_MARKER,
      promptVariables,
      promptFields: promptFields.values,
    });
    const dynamic = this.states.get(dynamicPromptKey);
    const environment = dynamic?.enabled === true
      ? profile.renderSystemPrompt({ ...dynamic.context, promptVariables, promptFields: promptFields.values }).environment
      : rendered.environment;
    const withModel = modelPromptLayers(profile).reduce((text, layer) => applyMatchedModelProfilePrompt(
      text,
      layer.entries,
      alias,
      (profile.executor ?? 'native') === 'native'
        ? (id) => this.models.resolveId(id)
        : (id) => id,
      this.delegationPosition,
    ), rendered.text);
    const snippetTemplate = savedBase !== undefined
      ? savedBase.delegationSnippet
      : resolveDelegationSnippet({
          position: this.delegationPosition,
          notice: profile.delegationNotice,
          config: this.config.get<AgentsConfig | undefined>(AGENTS_SECTION)?.delegation,
          fields: promptFields.values,
        });
    const snippet = snippetTemplate === undefined
      ? undefined
      : renderPrompt(snippetTemplate, customPromptVariables(promptVariables));
    const external = (profile.executor ?? 'native') !== 'native';
    const body = external
      ? renderExternalPrompt(
          profile,
          { ...context, persona: persona === undefined ? '' : PERSONA_PROMPT_MARKER, promptVariables, promptFields: promptFields.values },
          promptFields,
          withModel,
        )
      : frozen === undefined ? await this.applyCognitionOverlay(withModel, alias, false, recipe ?? null, profile, preserveUnchangedCognitionRevision)
        : applyOverlay(applyOverlay(withModel, frozen.cognition.slots?.overlay, frozen.cognition.config?.overlayMode),
          frozen.cognition.recipe?.resolved.layers === undefined ? undefined : frozen.cognition.recipe.resolved.branches[this.delegationPosition].system, 'append');
    if (frozen !== undefined) this.cognitionBinding = structuredClone(frozen.cognition);
    else if (external) await this.applyCognitionOverlay('', alias, true, recipe ?? null, profile);
    const personaPositionExplicit = body.includes(PERSONA_PROMPT_MARKER);
    const compose = (value: string) => {
      const personalized = applyPersonaPrompt(value, persona === undefined ? undefined : renderPersonaBlock(persona), roomPrompt);
      return external ? personalized : injectDelegationContext(personalized, snippet);
    };
    const finalBody = compose(body);
    if (this.cognitionBinding?.recipe !== undefined) {
      const binding = this.cognitionBinding;
      const anchor = binding.recipe!.resolved.branches[this.delegationPosition].anchor;
      const anchorBase = binding.recipe!.resolved.layers === undefined ? rendered.text : applyOverlay(withModel, binding.slots?.overlay, binding.config?.overlayMode);
      this.cognitionBinding = { ...binding, recipe: { ...binding.recipe!,
        anchorSystem: anchor === undefined ? undefined : compose(applyOverlay(anchorBase, anchor.content, 'append')) } };
    }
    const promptDiagnostics = frozen === undefined ? this.buildPromptDiagnostics(profile, alias, promptFields) : savedBase!.promptDiagnostics!;
    this.boundPromptDiagnostics = promptDiagnostics;
    if (this.cognitionBinding !== undefined) this.cognitionBinding = { ...this.cognitionBinding, bindingRevision: promptDiagnostics.binding_revision };
    return {
      text: finalBody,
      environment,
      promptBase: { text: rendered.text, environment, delegationSnippet: snippet, promptVariablesRevision: createHash('sha256').update(JSON.stringify(promptVariables ?? {})).digest('hex'), promptDiagnostics,
        inputs: freezePromptInputs(promptFields, this.cognitionBinding!, promptVariables ?? {}) },
      promptFields,
      personaPositionExplicit,
      personaBaseHasIdentity: hasDefaultIdentityParagraph(body),
    };
  }

  private async loadPersonaSnapshot(id: string | null | undefined): Promise<PersonaSnapshot | undefined> {
    if (id === undefined) return this.currentPersona;
    if (id === null) return undefined;
    if (this.personas === undefined) {
      throw new ProfileError(
        ProfileErrors.codes.PERSONA_UNKNOWN,
        `Persona "${id}" is unavailable because the persona store is not configured`,
        { persona: id },
      );
    }
    const snapshot = await this.personas.get(id);
    if (snapshot === undefined) {
      throw new ProfileError(
        ProfileErrors.codes.PERSONA_UNKNOWN,
        `Unknown persona: "${id}"`,
        { persona: id },
      );
    }
    return freezePersonaSnapshot(snapshot);
  }

  private publishPersonaWarnings(
    persona: PersonaSnapshot | undefined,
    assembled: { readonly personaPositionExplicit: boolean; readonly personaBaseHasIdentity: boolean },
    profileName: string,
  ): void {
    if (persona === undefined) return;
    if (personaExamplesWereTruncated(persona) && !this.emittedPersonaWarnings.has('examples')) {
      this.emittedPersonaWarnings.add('examples');
      void this.dispatcher.dispatch(new WarningIssued({
        code: 'persona-examples-oversized',
        message: `Persona "${persona.definition.id}" examples exceed the 1.5k-token budget and were truncated.`,
      }));
    }
    if (!assembled.personaPositionExplicit && !assembled.personaBaseHasIdentity) {
      const key = `position:${profileName}`;
      if (this.emittedPersonaWarnings.has(key)) return;
      this.emittedPersonaWarnings.add(key);
      void this.dispatcher.dispatch(new WarningIssued({
        code: 'persona-position-prepended',
        message: `Profile "${profileName}" does not declare \${persona}; the persona block was prepended.`,
      }));
    }
  }

  private async resolveCurrentDelegationPosition(): Promise<DelegationPosition> {
    if (this.agentScope.isBranch === true) return 'main';
    const meta = await this.metadata.read();
    const agentMeta = meta.agents?.[this.agentScope.agentId];
    return resolveDelegationPosition(this.agentScope.agentId, agentMeta?.delegator, agentMeta?.labels);
  }

  private async ensureDelegationPosition(): Promise<void> {
    if (this.delegationPositionResolved) return;
    this.delegationPosition = await this.resolveCurrentDelegationPosition();
    this.delegationPositionResolved = true;
  }

  private promptBindingRevision(profile: Omit<BoundProfile, 'endpoint'>, alias: string, fields: ResolvedPromptFieldOverrides, cognitionRevision: string | undefined): string {
    return createHash('sha256').update(JSON.stringify({
      signature: this.promptFieldSignature(profile, alias, fields),
      modelPrompts: modelPromptLayers(profile),
      baseBody: profile.fileDefinition?.prompt,
      baseMode: profile.systemPromptMode,
      cognitionRevision,
    })).digest('hex');
  }

  private buildPromptDiagnostics(profile: Omit<BoundProfile, 'endpoint'>, alias: string, fields: ResolvedPromptFieldOverrides): AgentPromptDiagnostics {
    const model = this.models.get(alias);
    const layers = modelPromptLayers(profile);
    const leaseMode = profile.modelPromptBase === undefined ? undefined : layers.some((layer) => layer.source === 'profile') ? 'preserve' as const : 'replace' as const;
    const resolveId = (profile.executor ?? 'native') === 'native' ? (id: string) => this.models.resolveId(id) : (id: string) => id;
    return {
      identity: { delegation_position: this.delegationPosition, profile: profile.name, model_alias: alias, executor: profile.executor ?? 'native' },
      binding_revision: this.promptBindingRevision(profile, alias, fields, this.cognitionBinding?.contentRevision),
      apply_on: 'next-binding-or-context-rebuild',
      lease_model_prompts: leaseMode,
      recipe_model_binding: this.cognitionBinding?.recipe === undefined ? undefined : {
        installation_id: this.cognitionBinding.recipe.installation_id, revision: this.cognitionBinding.recipe.resolved.revision,
        model: this.cognitionBinding.recipe.resolved.model, model_origins: this.cognitionBinding.recipe.resolved.model_origins,
        references: recipeReferences(this.cognitionBinding.recipe.resolved),
        diagnostics: this.cognitionBinding.recipe.resolved.diagnostics,
      },
      channels: promptConfigurationChannels({
        profile, alias, position: this.delegationPosition, cognition: model?.cognition, recipe: this.cognitionBinding?.recipe, fields, resolveId, leaseMode,
        overrideDeclarations: [
          { surface: 'global', overrides: this.config.get<PromptConfig>(PROMPT_SECTION)?.overrides },
          { surface: 'model', overrides: model?.promptOverrides },
          { surface: 'profile', overrides: profile.promptOverrideLayers ?? profile.promptOverrides, path: (profile.promptOverrideLayers?.length ?? 0) > 1 ? undefined : profile.sourcePath },
          ...layers.map((layer) => ({ surface: layer.source === 'lease' ? 'caller-lease-model' : 'profile-model', overrides: resolveModelProfileEntry(layer.entries, alias, resolveId)?.promptOverrides, path: layer.sourcePath })),
        ],
      }),
    };
  }

  async getPromptDiagnostics(options?: { readonly checkAllPromptFiles?: boolean }): Promise<AgentPromptDiagnostics> {
    await this.ensureDelegationPosition();
    const current = this.resolveActiveProfile();
    const alias = this.modelAlias ?? '';
    const binding = await this.getCognitionBinding();
    const bound = this.boundPromptDiagnostics ?? this.profileState.boundProfile?.promptBase?.promptDiagnostics;
    const snapshot = bound ?? (current === undefined ? {
      identity: { delegation_position: this.delegationPosition, profile: this.profileName, model_alias: this.modelAlias, executor: this.profileState.executorId ?? 'native' },
      apply_on: 'next-binding-or-context-rebuild' as const,
      channels: [],
    } : this.buildPromptDiagnostics(current, alias, this.promptFieldSnapshot));
    let diskRevision: string | undefined;
    let diskError: string | undefined;
    let diskRecipe: import('@kiki/protocol').ResolvedRecipe | undefined;
    const live = this.catalog.get(this.profileName ?? '') ?? current;
    const diskProfile = live === undefined ? undefined : applyLease(live, this.profileState.appliedLease, (id) => this.models.resolveId(id));
    const fileChecks = options?.checkAllPromptFiles === true && diskProfile !== undefined ? await checkPromptFiles({
      fs: this.hostFs, homeDir: this.bootstrap.homeDir, pathClass: this.hostEnv.pathClass,
      profile: diskProfile, model: this.models.get(alias), modelAlias: alias,
      global: this.config.get<PromptConfig>(PROMPT_SECTION)?.overrides,
    }) : undefined;
    try {
      if (diskProfile !== undefined) {
        const external = (diskProfile.executor ?? 'native') !== 'native';
        const recipe = await this.selectedRecipe(alias, external, diskProfile, false);
        diskRecipe = recipe;
        const fields = await this.resolvePromptFieldSnapshot(diskProfile, alias, recipe ?? null);
        const previous = this.cognitionBinding;
        const previousRevision = this.cognitionRevision;
        try {
          await this.applyCognitionOverlay('', alias, external, recipe ?? null, diskProfile);
          diskRevision = this.promptBindingRevision(diskProfile, alias, fields, this.cognitionBinding?.contentRevision);
        } finally {
          this.cognitionBinding = previous;
          this.cognitionRevision = previousRevision;
        }
      }
    } catch (error) {
      diskError = error instanceof Error ? error.message : String(error);
    }
    return {
      ...frozenRecipeDiagnostics(snapshot, binding, diskRecipe),
      binding_revision: bound?.binding_revision ?? snapshot.binding_revision ?? binding.bindingRevision,
      disk_revision: diskRevision,
      disk_changed: diskRevision === undefined || snapshot.binding_revision === undefined ? undefined : diskRevision !== snapshot.binding_revision,
      disk_error: diskError,
      request: this.states.get(llmRequestTraceKey).lastRequest,
      file_checks: fileChecks,
    };
  }

  getCognitionSnapshot(): CognitionBinding | undefined {
    return this.cognitionBinding;
  }

  getParentSteering(): string | undefined {
    if (this.delegationPosition !== 'sub') return undefined;
    const raw = this.cognitionBinding?.slots?.parentSteering
      ?? this.profileState.boundProfile?.promptBase?.inputs?.cognition.slots?.parentSteering
      ?? this.profileState.boundProfile?.parentSteering;
    if (raw === undefined) return undefined;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  getRecipeModelSettings(alias = this.modelAlias): Record<string, unknown> | undefined {
    const binding = this.cognitionBinding ?? this.profileState.boundProfile?.promptBase?.inputs?.cognition;
    return binding !== undefined && binding.modelAlias === alias ? binding.modelSettings ?? binding.recipe?.resolved.model : undefined;
  }

  async getRecipeScriptHooks(): Promise<readonly import('#/features/externalHooks/internal/types').HookDef[]> {
    if (this.isExternalExecutor) return [];
    const recipe = (await this.getCognitionBinding()).recipe?.resolved;
    if (recipe === undefined || (recipe.hooks?.length ?? 0) === 0) return [];
    if (this.recipes === undefined) throw new ProfileError(ProfileErrors.codes.MODEL_CONFIG_INVALID, 'Recipe service is unavailable');
    return this.recipes.scriptHooks(structuredClone(recipe) as import('@kiki/protocol').ResolvedRecipe);
  }

  async getCognitionBinding(): Promise<CognitionBinding> {
    await this.restoreCommittedPromptProjections();
    await this.ensureDelegationPosition();
    const alias = this.modelAlias ?? '';
    if (this.cognitionBinding?.modelAlias === alias && this.cognitionBinding.position === this.delegationPosition) return this.cognitionBinding;
    await this.applyCognitionOverlay('', alias);
    return this.cognitionBinding!;
  }

  private async applyCognitionOverlay(
    base: string,
    modelAlias: string,
    external = this.isExternalExecutor,
    selected?: import('@kiki/protocol').ResolvedRecipe | null,
    profile: Omit<BoundProfile, 'endpoint'> | undefined = this.profileState.boundProfile ?? this.resolveActiveProfile(),
    preserveUnchangedRevision = false,
  ): Promise<string> {
    const recipe = selected === undefined ? await this.selectedRecipe(modelAlias, external, profile) : selected ?? undefined;
    const branch = recipe?.branches[this.delegationPosition];
    const manual = external ? undefined : selectCognitionConfig(this.models.get(modelAlias)?.cognition, this.delegationPosition);
    const config = branch === undefined ? manual : { ...manual,
      steering: branch.steering === undefined ? manual?.steering : undefined,
      anchor: branch.anchor === undefined ? manual?.anchor : undefined,
      anchorSteps: branch.anchor?.steps ?? manual?.anchorSteps, anchorScope: branch.anchor?.scope ?? manual?.anchorScope,
      anchorDelivery: branch.anchor === undefined ? manual?.anchorDelivery : undefined,
      steeringOnTurn: branch.steering_on_turn ?? manual?.steeringOnTurn,
      steeringOnInput: branch.steering_on_input ?? manual?.steeringOnInput,
      steeringIntervalSteps: branch.steering_interval_steps ?? manual?.steeringIntervalSteps,
      steeringSameSourceCooldownSteps: branch.steering_same_source_cooldown_steps ?? manual?.steeringSameSourceCooldownSteps };
    try {
      const nativeSlots = await loadCognitionSlots(this.hostFs, this.bootstrap.homeDir, config, this.hostEnv.pathClass);
      const profileParentSteering = profile?.parentSteering !== undefined && profile.parentSteering.trim().length > 0
        ? profile.parentSteering
        : undefined;
      const recipeParentSteering = branch?.parent_steering !== undefined && branch.parent_steering.trim().length > 0
        ? branch.parent_steering
        : undefined;
      const parentSteering = this.delegationPosition === 'sub'
        ? profileParentSteering ?? recipeParentSteering
        : undefined;
      const slots = { ...nativeSlots, steering: branch?.steering ?? nativeSlots.steering, parentSteering, anchor: branch?.anchor?.content ?? nativeSlots.anchor };
      const steeringSources = await loadSteeringSources(this.hostFs, this.bootstrap.homeDir, config, branch, this.hostEnv.pathClass);
      const modelSettings = recipe === undefined ? undefined : snapshotRecipeModelSettings(this.models.get(modelAlias) ?? this.models.getEffective?.(modelAlias) ?? {}, recipe.model);
      const contentRevision = createHash('sha256').update(JSON.stringify({ alias: this.models.resolveId(modelAlias) ?? modelAlias, position: this.delegationPosition, config, slots, steeringSources, recipe: recipe === undefined ? undefined : recipeRevisionContent(recipe), modelSettings })).digest('hex');
      const previousCognition = this.profileState.boundProfile?.promptBase?.inputs?.cognition;
      const unchangedCognition = preserveUnchangedRevision
        && previousCognition !== undefined
        && previousCognition.contentRevision === contentRevision
        && previousCognition.modelAlias === modelAlias
        && previousCognition.position === this.delegationPosition;
      const revision = unchangedCognition
        ? previousCognition.revision
        : Math.max(this.cognitionRevision, previousCognition?.revision ?? 0) + 1;
      this.cognitionRevision = Math.max(this.cognitionRevision, revision);
      this.cognitionBinding = {
        position: this.delegationPosition,
        modelAlias,
        revision,
        contentRevision,
        config: config === undefined ? undefined : structuredClone(config),
        modelSettings,
        recipe: recipe === undefined ? undefined : { installation_id: recipe.layers?.at(-1)?.installation_id ?? this.models.get(modelAlias)?.recipe ?? '', resolved: recipe },
        anchor: slots.anchor,
        steeringSources,
        slots,
      };
      const withNative = applyOverlay(base, slots.overlay, config?.overlayMode ?? 'append');
      return applyOverlay(withNative, branch?.system, 'append');
    } catch (error) {
      if (error instanceof CognitionFileError) {
        throw new ProfileError(
          error.reason === 'missing'
            ? ProfileErrors.codes.COGNITION_FILE_MISSING
            : ProfileErrors.codes.COGNITION_PATH_INVALID,
          error.message,
          { slot: error.slot, path: error.ref, reason: error.reason },
        );
      }
      throw error;
    }
  }

  private seedAgentsMdReminder(
    systemPrompt: string,
    context: Pick<SystemPromptContext, 'cwd'>,
  ): void {
    this.agentsMdReminder.seedInjected(
      extractAgentsMdPathsFromSystemPrompt(systemPrompt),
      context.cwd ?? this.sessionContext.cwd,
    );
  }

  getAgentsMdWarning(): string | undefined {
    return this.agentsMdWarning;
  }

  data(): ProfileData {
    const model = this.tryResolveRawModel();
    const thinking = this.isExternalExecutor
      ? { effective: this.profileState.thinkingLevel as ThinkingEffort, forced: undefined }
      : this.resolveThinkingState(model);
    const lockedModelAlias = this.profileState.lockedModelAlias;
    const lockedThinkingEffort = this.profileState.lockedThinkingEffort;
    const routeModelDetached = lockedModelAlias !== undefined &&
      (this.isExternalExecutor ? lockedModelAlias : this.resolveModelId(lockedModelAlias)) !== this.modelAlias;
    const routeEffortDetached = lockedThinkingEffort !== undefined &&
      (normalizeRequestedThinkingEffort(lockedThinkingEffort) ?? lockedThinkingEffort.trim().toLowerCase()) !== thinking.effective;
    const routeDetached = this.routeId !== undefined && (routeModelDetached || routeEffortDetached);
    const toolPolicyBase = {
      tools: this.baseActiveToolNames,
      toolAllowPolicies: this.profileState.toolAllowPolicies,
      disallowedTools: this.profileState.disallowedTools,
    };
    const toolPolicy = effectiveToolBinding(toolPolicyBase, this.profileState.toolOverride, this.profileState.boundProfile);
    const liveMainProfile = this.resolveLiveMainCatalogProfile();
    const canSpawnSubagents = liveMainProfile !== undefined
      ? executionCanSpawnSubagents(liveMainProfile.canSpawnSubagents, this.profileState.execution)
      : this.profileState.canSpawnSubagents;
    return {
      endpoint: this.profileState.endpoint,
      driver: this.profileState.driver,
      toolOverride: this.profileState.toolOverride,
      toolPolicyBase,
      memoryReadContext: this.profileState.memoryReadContext,
      modelAlias: this.modelAlias,
      modelBinding: this.profileState.modelBinding,
      modelCapabilities: model?.capabilities ?? UNKNOWN_CAPABILITY,
      personaId: this.profileState.personaId,
      personaRevision: this.profileState.personaRevision,
      personaOverrides: this.profileState.personaOverrides,
      persona: this.currentPersona,
      roomPrompt: this.profileState.roomPrompt,
      profileName: this.profileName,
      profileDefinitionId:
        this.activeProfileDefinitionId ??
        this.profileState.profileDefinitionId ??
        (this.profileName === undefined ? undefined : this.catalog.get(this.profileName)?.definitionId),
      routeId: this.routeId,
      lockedModelAlias: this.profileState.lockedModelAlias,
      lockedThinkingEffort: this.profileState.lockedThinkingEffort,
      thinkingEffortExplicit: this.profileState.thinkingEffortExplicit,
      execution: this.profileState.execution,
      executorId: this.profileState.driver === 'external' ? undefined : this.profileState.executorId ?? 'native',
      executorProtocol: this.profileState.driver === 'external' ? undefined : this.profileState.executorProtocol ?? 'native',
      executorOptions:
        this.profileState.executorOptions === undefined
          ? undefined
          : { ...this.profileState.executorOptions },
      executorPrompt: this.profileState.executorPrompt,
      allowKikiSubagents: this.profileState.allowKikiSubagents,
      injectKikiMcp: this.profileState.injectKikiMcp,
      kikiContext: this.profileState.kikiContext,
      executorDescriptorRevision: this.profileState.executorDescriptorRevision,
      executorLaunch: this.profileState.executorLaunch,
      thinkingLevel: this.thinkingLevel,
      effectiveThinkingLevel: thinking.effective,
      thinkingEffortSource: thinking.forced !== undefined
        ? 'forced'
        : this.profileState.thinkingEffortAdjusted ? 'adjusted' : undefined,
      routeDetached,
      profileSource: this.profileState.boundProfile?.fileSources === undefined ? 'registered' : 'profile-file',
      permissionMode: this.profileState.execution?.effective.permission_mode ?? (this.profileState.boundProfile ?? this.activeProfile)?.permissionMode,
      bindingAdvisories: this.profileState.bindingAdvisories,
      systemPrompt: this.systemPrompt,
      agentsMdPaths: this.profileState.agentsMdPaths,
      activeToolNames: this.activeToolNames === undefined ? undefined : [...this.activeToolNames],
      executionRestriction: this.profileState.executionRestriction,
      allowParentNotify: this.profileState.allowParentNotify,
      toolAllowPolicies: this.profileState.executionRestriction === 'research-readonly'
        ? [...(toolPolicy.toolAllowPolicies ?? []), RESEARCH_READONLY_TOOLS]
        : toolPolicy.toolAllowPolicies?.map((policy) => [...policy]),
      disallowedTools: toolPolicy.disallowedTools,
      disabledToolGroups:
        this.profileState.disabledToolGroups === undefined
          ? undefined
          : [...this.profileState.disabledToolGroups],
      canSpawnSubagents,
      allowedSubagents: liveMainProfile !== undefined ? liveMainProfile.allowedSubagents : this.profileState.allowedSubagents,
      preferredSubagents: liveMainProfile !== undefined ? liveMainProfile.preferredSubagents : this.profileState.preferredSubagents,
      denySubagents: liveMainProfile !== undefined ? liveMainProfile.denySubagents : this.profileState.denySubagents,
      subagentLeases: liveMainProfile !== undefined ? liveMainProfile.subagentLeases : this.profileState.subagentLeases,
      dispatchDecision: this.profileState.dispatchDecision,
      spawnPolicy: liveMainProfile !== undefined ? liveMainProfile.spawnConstraints : this.profileState.spawnPolicy,
      appliedLease: this.profileState.appliedLease,
      boundProfile: this.profileState.boundProfile,
      serviceTier: this.serviceTier,
      requestParams:
        this.requestParams === undefined ? undefined : { ...this.requestParams },
      environmentDisclosure: this.profileState.environmentDisclosure,
      renderGeneration: this.profileState.renderGeneration,
    };
  }

  getEffectiveThinkingLevel(): ThinkingEffort {
    if (this.isExternalExecutor) return this.profileState.thinkingLevel as ThinkingEffort;
    return this.resolveThinkingState(this.tryResolveRawModel()).effective;
  }

  resolveContextStrategy(): import('@kiki/agent-profiles/agentProfile').ContextStrategy | undefined {
    const bound = this.profileState.boundProfile ?? this.activeProfile;
    const candidate = this.profileState.profileName === undefined ? undefined : this.catalog.get(this.profileState.profileName);
    const profile = candidate?.definitionId !== undefined && candidate.definitionId === bound?.definitionId
      ? candidate : bound;
    const model = this.tryResolveRawModel();
    const entry = model === undefined ? undefined : resolveModelProfileEntry(
      profile?.modelProfiles, model.id, (id) => this.models.resolveId(id),
    );
    return entry?.contextStrategy ?? profile?.contextStrategy;
  }

  resolveModelContextStrategy(): import('@kiki/agent-profiles/agentProfile').ContextStrategy | undefined {
    const model = this.tryResolveRawModel();
    if (model?.contextStrategy !== undefined) return model.contextStrategy;
    const alias = this.modelAlias;
    if (alias === undefined || this.isExternalExecutor) return undefined;
    const resolvedId = this.models?.resolveId?.(alias) ?? alias;
    const record = this.models?.get?.(resolvedId);
    return record?.overrides?.contextStrategy ?? record?.contextStrategy;
  }

  resolveModelContext(): ProfileModelContext {
    if ((this.profileState.executorId ?? 'native') !== 'native') {
      throw new Error2(
        ErrorCodes.CONFIG_INVALID,
        `resolveModelContext is unsupported for external executor "${this.profileState.executorId}"`,
      );
    }
    const modelAlias = this.model;
    const model = this.resolveUsageModel(modelAlias);
    const loopControl = this.config.get<LoopControl>('loopControl');
    const bound = this.profileState.boundProfile ?? this.activeProfile;
    const candidate = this.profileState.profileName === undefined ? undefined : this.catalog.get(this.profileState.profileName);
    const profile = candidate?.definitionId !== undefined && candidate.definitionId === bound?.definitionId
      ? candidate : bound;
    const entry = resolveModelProfileEntry(profile?.modelProfiles, model.id, (id) => this.models.resolveId(id));
    return {
      modelAlias,
      modelCapabilities: this.getModelCapabilities(),
      maxOutputSize: this.getMaxOutputSize(),
      alwaysThinking: model.alwaysThinking || undefined,
      thinkingLevel: this.resolveThinkingState(model).effective,
      reservedContextSize: loopControl?.reservedContextSize,
      globalAutoCompact: loopControl?.autoCompact,
      modelAutoCompact: model.autoCompact,
      modelContextStrategy: model.contextStrategy,
      profileAutoCompact: entry?.autoCompact ?? profile?.autoCompact,
      compactionTriggerRatio: loopControl?.compactionTriggerRatio,
      compactionMaxAttempts: loopControl?.compactionMaxAttempts,
      compactionSoftContextSize: loopControl?.compactionSoftContextSize,
    };
  }

  resolveRequestParams(): ModelRequestParams {
    if (this.isExternalExecutor) {
      return {
        cacheKey: this.sessionContext.sessionId,
        thinkingEffort: this.profileState.thinkingLevel as ThinkingEffort,
      };
    }
    const model = this.tryResolveRawModel();
    const thinking = this.resolveThinkingState(model);
    const thinkingConfig = this.config.get<ThinkingConfig>(THINKING_SECTION);
    const overrides = this.config.get<ModelOverrides>('modelOverrides');
    const parameters = this.resolveModelParameters(model);
    const profileParameters = this.resolveProfileParameters(model);
    const requestParams = this.profileState.endpoint === undefined ? profileParameters.requestParams : parameters.requestParams;
    const sampling: SamplingOptions = {
      temperature: typeof requestParams?.['temperature'] === 'number' ? requestParams['temperature'] : overrides?.temperature,
      topP: typeof requestParams?.['top_p'] === 'number' ? requestParams['top_p'] : overrides?.topP,
    };
    return {
      cacheKey: this.sessionContext.sessionId,
      sampling:
        sampling.temperature === undefined && sampling.topP === undefined ? undefined : sampling,
      thinkingEffort: thinking.effective,
      thinkingKeep: resolveThinkingKeep(overrides?.thinkingKeep, thinkingConfig?.keep, thinking.effective),
      serviceTier: profileParameters.serviceTier ?? model?.generationParameters?.serviceTier ?? parameters.serviceTier,
      requestParams,
      maxCompletionTokens: parameters.maxCompletionTokens,
      maxContextTokens: parameters.contextBudget === undefined ? undefined : this.getModelCapabilities().max_context_tokens,
    };
  }

  private resolveModelParameters(model: Model | undefined) {
    const parameters = mergeModelParameters(model, this.resolveProfileParameters(model));
    const endpoint = this.profileState.endpoint;
    return endpoint === undefined ? parameters : { ...parameters, requestParams: { ...parameters.requestParams, ...endpoint.request_params } };
  }

  private resolveProfileParameters(model: Model | undefined) {
    const profile = this.profileState.boundProfile ?? this.activeProfile;
    const entry = resolveModelProfileEntry(profile?.modelProfiles, model?.id ?? '', (id) => this.models.resolveId(id));
    return mergeModelParameters(profile ?? { serviceTier: this.serviceTier, requestParams: this.requestParams }, entry);
  }

  getModelCapabilities(): ModelCapability {
    if (this.profileState.driver === 'external') return EXTERNAL_DRIVER_CAPABILITY;
    if (this.isExternalExecutor) return UNKNOWN_CAPABILITY;
    const model = this.tryResolveRawModel();
    if (model === undefined) return UNKNOWN_CAPABILITY;
    const budget = this.resolveModelParameters(model).contextBudget;
    if (budget === undefined) return model.capabilities;
    const total = Math.min(model.capabilities.max_context_tokens, budget);
    return {
      ...model.capabilities,
      max_context_tokens: total,
      max_input_tokens: Math.min(model.capabilities.max_input_tokens ?? total, total),
    };
  }

  getModelProviderType(alias?: string): string | undefined {
    if (this.profileState.driver === 'external') return undefined;
    const effective = alias ?? this.modelAlias ?? this.config.get<string>('defaultModel');
    return this.resolveModelForThinking(effective)?.providerType;
  }

  getMaxOutputSize(): number | undefined {
    if (this.isExternalExecutor) return undefined;
    const model = this.tryResolveRawModel();
    const budget = this.resolveModelParameters(model).maxCompletionTokens;
    if (budget === undefined) return model?.maxOutputSize;
    return Math.min(model?.maxOutputSize ?? budget, budget);
  }

  hasModel(): boolean {
    return this.modelAlias !== undefined;
  }

  isRunnable(): boolean {
    if (this.profileState.driver === 'external') return false;
    return (this.profileName !== undefined || this.profileState.execution !== undefined) && (this.isExternalExecutor || this.hasModel());
  }

  hasProvider(): boolean {
    if (this.profileState.driver === 'external') return false;
    if (this.isExternalExecutor) {
      return this.executors.provider(this.profileState.executorProtocol!) !== undefined;
    }
    return this.tryResolveRawModel() !== undefined;
  }

  getSystemPrompt(options?: { readonly recipeAnchor?: string }): string {
    const variables = customPromptVariables(this.profileState.boundProfile?.promptBase?.inputs?.variables ?? this.config.get<PromptConfig>(PROMPT_SECTION)?.variables);
    const prompt = appendSharedPromptField(options?.recipeAnchor ?? this.systemPrompt, this.promptFieldSnapshot, variables);
    return this.runtime.nativeSshEnabled?.() ? `${prompt}\n\n${NATIVE_SSH_SYSTEM_PROMPT}` : prompt;
  }

  getPromptFieldSnapshot(options?: { readonly anchor?: boolean }): ResolvedPromptFieldOverrides {
    if (options?.anchor !== true || this.cognitionBinding?.recipe?.resolved.branches[this.delegationPosition].anchor !== undefined) return this.promptFieldSnapshot;
    const fields = this.promptFieldSnapshot.fields.map((field) =>
      field.id.startsWith('system.') || field.id.startsWith('delegation.')
        ? { ...field, status: 'inactive' as const }
        : field,
    );
    return {
      values: Object.fromEntries(fields.filter((field) => field.status === 'effective').map((field) => [field.id, field.value])),
      fields,
    };
  }

  private promptConfigurationSignature: string | undefined;

  async preparePromptConfiguration(): Promise<boolean> {
    return timeRestorePhase(this.log.current, { sessionId: this.sessionContext.sessionId, agentId: this.agentScope.agentId }, 'profile_prepare', () => this.preparePromptConfigurationNow());
  }

  private async preparePromptConfigurationNow(): Promise<boolean> {
    if (this.profileState.boundProfile?.promptContextPending === true) {
      const profile = this.resolveActiveProfile();
      if (profile === undefined) throw new Error2(ErrorCodes.CONFIG_INVALID, 'The saved profile cannot be resolved for first-prompt preparation.');
      await this.assertProfileToolPatterns(profile);
      const context = await this.buildSystemPromptContext(profile, undefined, this.currentPersona ?? null);
      const assembled = await this.assembleBoundSystemPrompt(profile, context, this.modelAlias ?? '', this.profileState.boundProfile.promptBase, this.currentPersona, this.profileState.roomPrompt);
      await this.dispatcher.dispatch(new ConfigUpdate({ systemPrompt: assembled.text, environmentDisclosure: assembled.environment, promptBase: assembled.promptBase, agentsMdPaths: extractAgentsMdPathsFromSystemPrompt(assembled.text) }));
      this.seedAgentsMdReminder(assembled.text, context);
      await this.syncBindingMetadata();
      return true;
    }
    if (this.profileState.boundProfile !== undefined) {
      await this.restoreCommittedPromptProjections();
      return false;
    }
    if (this.profileState.execution !== undefined && this.isExternalExecutor) return false;
    const profile = this.resolveActiveProfile();
    if (profile === undefined) {
      if (this.profileName === undefined) return false;
      void this.dispatcher.dispatch(new WarningIssued({
        code: 'prompt-fields-refresh-failed',
        message: 'Prompt field refresh skipped; keeping the last valid snapshot because the saved profile source is unavailable.',
      }));
      return false;
    }
    try {
      const candidate = await this.resolvePromptFieldSnapshot(profile, this.modelAlias ?? '');
      const signature = this.promptFieldSignature(profile, this.modelAlias ?? '', candidate);
      if (this.promptConfigurationSignature === signature) return false;
      const promptConfig = this.config.get<PromptConfig>(PROMPT_SECTION);
      const delegation = this.config.get<AgentsConfig | undefined>(AGENTS_SECTION)?.delegation;
      if (
        this.promptConfigurationSignature === undefined
        && candidate.fields.length === 0
        && this.promptFieldSnapshot.fields.length === 0
        && Object.keys(promptConfig?.variables ?? {}).length === 0
        && delegation === undefined
        && selectCognitionConfig(this.models.get(this.modelAlias ?? '')?.cognition, this.delegationPosition) === undefined
      ) {
        this.promptConfigurationSignature = signature;
        return false;
      }
      const generation = this.profileState.renderGeneration;
      await this.refreshSystemPrompt();
      if (this.profileState.renderGeneration === generation) return false;
      this.promptConfigurationSignature = signature;
      return true;
    } catch (error) {
      void this.dispatcher.dispatch(new WarningIssued({
        code: 'prompt-fields-refresh-failed',
        message: `Prompt field refresh skipped; keeping the last valid snapshot: ${error instanceof Error ? error.message : String(error)}`,
      }));
      return false;
    }
  }

  async inspectToolPolicy(): Promise<import('./profile').ProfileToolPolicyStatus> {
    await this.catalog.ready;
    const binding = this.profileState;
    const activeTools = this.activeToolNames;
    const definitionId = binding.profileDefinitionId;
    if (this.agentScope.agentId !== 'main' || this.agentScope.parentAgentId !== undefined) {
      return { definitionId, activeTools, canRefresh: false, reason: 'main_only' };
    }
    if (this.isExternalExecutor || binding.boundProfile === undefined || binding.toolOverride !== undefined
      || binding.routeId !== undefined || binding.boundProfile.fileSources !== undefined || binding.appliedLease !== undefined) {
      return { definitionId, activeTools, canRefresh: false, reason: 'binding_restricted' };
    }
    const profile = this.catalog.getDefault();
    if (profile.definitionId === undefined || profile.toolsSource === undefined) {
      return { definitionId, activeTools, canRefresh: false, reason: 'source_unavailable' };
    }
    if (profile.definitionId !== definitionId || this.catalog.sourceRejection?.(profile) !== undefined) {
      return { definitionId, activeTools, canRefresh: false, reason: 'source_changed' };
    }
    const revision = createHash('sha256').update(JSON.stringify({ definitionId, source: profile.toolsSource, tools: profile.tools,
      fileDefinition: profile.fileDefinition, sourcePath: profile.sourcePath,
      disallowedTools: profile.disallowedTools, toolAllowPolicies: profile.toolAllowPolicies,
      disabledToolGroups: profile.disabledToolGroups })).digest('hex');
    return { definitionId, source: profile.toolsSource, activeTools, currentTools: profile.tools, revision, canRefresh: true };
  }

  async refreshToolPolicy(revision: string): Promise<import('./profile').ProfileToolPolicyStatus> {
    const previous = this.profileState;
    await this.catalog.ready;
    if (this.catalog.refreshSource === undefined) {
      throw new Error2(ErrorCodes.REQUEST_INVALID, 'The current profile source cannot be verified for tool refresh. No tool policy was applied.');
    }
    await this.catalog.refreshSource(this.catalog.getDefault());
    const status = await this.inspectToolPolicy();
    if (!status.canRefresh || status.revision !== revision || status.definitionId === undefined || status.source === undefined) {
      throw new Error2(ErrorCodes.REQUEST_INVALID, 'The current profile tool policy changed or is unavailable. Read it again before applying.');
    }
    const profile = this.catalog.getDefault();
    await this.assertProfileToolPatterns(profile);
    if (this.profileState !== previous || this.catalog.getDefault() !== profile) {
      throw new Error2(ErrorCodes.REQUEST_INVALID, 'The active binding or tool source changed. No tool policy was applied.');
    }
    await this.dispatcher.dispatch(new ToolsPolicyRefreshed({
      definitionId: status.definitionId, revision, names: status.currentTools, source: status.source,
      disallowedTools: [...new Set([...(previous.disallowedTools ?? []), ...(profile.disallowedTools ?? [])])],
      toolAllowPolicies: [...(previous.toolAllowPolicies ?? []), ...(profile.toolAllowPolicies ?? [])],
      disabledToolGroups: [...new Set([...(previous.disabledToolGroups ?? []), ...(profile.disabledToolGroups ?? [])])],
    }));
    this.activeToolNamesOverlay = undefined;
    this.emitStatusUpdated();
    return this.inspectToolPolicy();
  }

  getActiveToolNames(): readonly string[] | undefined {
    return this.activeToolNames;
  }

  addActiveTool(name: string): void {
    this.extraActiveTools.add(name);
    const activeToolNames = this.activeToolNames;
    if (activeToolNames === undefined || activeToolNames.includes(name)) return;
    this.activeToolNamesOverlay = [...activeToolNames, name];
  }

  removeActiveTool(name: string): void {
    this.extraActiveTools.delete(name);
    const activeToolNames = this.activeToolNames;
    if (activeToolNames === undefined || !activeToolNames.includes(name)) return;
    this.activeToolNamesOverlay = activeToolNames.filter((candidate) => candidate !== name);
  }

  private resolveConfigPayload(
    changed: Omit<ProfileUpdateData, 'activeToolNames'>,
    effectiveModel?: Model,
  ): ConfigUpdatePayload {
    const payload: ConfigUpdatePayload = {};
    if (changed.endpoint !== undefined) payload.endpoint = changed.endpoint;
    if (changed.execution !== undefined) payload.execution = changed.execution;
    else if (this.profileState.execution !== undefined && (changed.modelAlias !== undefined || changed.thinkingLevel !== undefined)) {
      const previous = this.profileState.execution;
      const overrides = { ...previous.selection.overrides };
      const effective = { ...previous.effective };
      const sources = { ...previous.sources };
      if (changed.modelAlias !== undefined) { overrides.model = changed.modelAlias; effective.model = changed.modelAlias; sources['model'] = 'session'; }
      if (changed.thinkingLevel !== undefined) { overrides.thinking = changed.thinkingLevel; effective.thinking = changed.thinkingLevel; sources['thinking'] = 'session'; }
      payload.execution = { ...previous, selection: { ...previous.selection, overrides }, effective, sources, generation: previous.generation + 1 };
    }
    if (changed.personaOverrides !== undefined) payload.personaOverrides = changed.personaOverrides;
    if (changed.promptBase !== undefined) payload.promptBase = changed.promptBase;
    if (changed.modelAlias !== undefined) payload.modelAlias = changed.modelAlias;
    if (changed.modelBinding !== undefined) payload.modelBinding = changed.modelBinding;
    if (changed.profileName !== undefined) payload.profileName = changed.profileName;
    if (changed.bindingAdvisories !== undefined) payload.bindingAdvisories = [...changed.bindingAdvisories];
    if (changed.allowParentNotify !== undefined) payload.allowParentNotify = changed.allowParentNotify;
    if (
      changed.thinkingEffortAdjusted !== undefined &&
      (changed.thinkingEffortAdjusted || this.profileState.thinkingEffortAdjusted === true)
    ) {
      payload.thinkingEffortAdjusted = changed.thinkingEffortAdjusted;
    }
    if (changed.thinkingEffortExplicit !== undefined) {
      payload.thinkingEffortExplicit = changed.thinkingEffortExplicit;
    }
    if (changed.thinkingLevel !== undefined || changed.modelAlias !== undefined) {
      const requested = changed.thinkingLevel;
      if (this.isExternalExecutor) {
        payload.thinkingEffort =
          (requested ?? this.profileState.thinkingLevel) as ThinkingEffort;
      } else {
        const alias = changed.modelAlias ?? this.modelAlias;
        const model = effectiveModel ?? this.resolveModelForThinking(alias);
        const changedModel = alias !== undefined && this.resolveModelId(alias) !== this.modelAlias;
        const candidate = requested ?? (changedModel
          ? resolveProfileThinkingDefault(this.profileState.boundProfile ?? this.resolveActiveProfile(), alias, (id) => this.models.resolveId(id))
          : this.modelAlias === undefined ? undefined : this.thinkingLevel);
        payload.thinkingEffort = this.resolveThinkingEffort(candidate, model,
          changedModel && (this.profileName !== undefined || this.routeId !== undefined) || requested !== undefined && model !== undefined);
        if (changed.thinkingEffortAdjusted === undefined && candidate !== undefined) {
          const normalized = normalizeRequestedThinkingEffort(candidate) ?? candidate.trim().toLowerCase();
          const adjusted = normalized !== payload.thinkingEffort;
          if (adjusted || this.profileState.thinkingEffortAdjusted === true) {
            payload.thinkingEffortAdjusted = adjusted;
          }
        }
      }
    }
    if (changed.systemPrompt !== undefined) {
      payload.systemPrompt = changed.systemPrompt;
      if (changed.environmentDisclosure !== undefined) {
        payload.environmentDisclosure = changed.environmentDisclosure;
      }
    }
    if (changed.agentsMdPaths !== undefined) {
      payload.agentsMdPaths = [...changed.agentsMdPaths];
    }
    if (changed.disallowedTools !== undefined) {
      payload.disallowedTools = [...changed.disallowedTools];
    }
    if (changed.disabledToolGroups !== undefined) {
      payload.disabledToolGroups = [...changed.disabledToolGroups];
    }
    if (changed.executorId !== undefined) payload.executorId = changed.executorId;
    if (changed.executorProtocol !== undefined) payload.executorProtocol = changed.executorProtocol;
    if (changed.executorOptions !== undefined) payload.executorOptions = changed.executorOptions;
    if (changed.executorDescriptorRevision !== undefined) payload.executorDescriptorRevision = changed.executorDescriptorRevision;
    if (changed.executorLaunch !== undefined) payload.executorLaunch = changed.executorLaunch;
    return payload;
  }

  private afterConfigDispatch(changed: Omit<ProfileUpdateData, 'activeToolNames'>): void {
    if (changed.modelAlias !== undefined) {
      this.syncOptionalCapabilityTrustTier(changed.modelAlias);
      this.memorySnapshot.invalidate();
      if (this.isExternalExecutor) {
        this.telemetryContext.set({});
      } else {
        const model = this.tryResolveRawModel();
        this.telemetryContext.set({
          provider_type: model?.providerType ?? model?.protocol,
          protocol: model?.protocol,
        });
      }
    }
    if (changed.modelAlias !== undefined || changed.thinkingLevel !== undefined) {
      this.warnAboutAnthropicThinkingEffort();
    }
    this.emitStatusUpdated(
      changed.modelAlias !== undefined || changed.thinkingLevel !== undefined,
    );
  }

  private warnAboutAnthropicThinkingEffort(): void {
    if (this.isExternalExecutor) return;
    try {
      const model = this.tryResolveRawModel();
      if (model?.protocol !== 'anthropic') return;
      const effort = this.getEffectiveThinkingLevel();
      if (effort === 'on' || effort === 'off') return;

      let code: string;
      let message: string;
      let knownEfforts = '';
      const efforts = model.supportEfforts?.filter((value) => value.length > 0);
      if (efforts === undefined || efforts.length === 0 || efforts.includes(effort)) return;
      knownEfforts = efforts.join(',');
      code = 'anthropic-thinking-effort-not-listed';
      message = `Thinking effort "${effort}" is not listed for model "${model.name}" (known: ${efforts.join(', ')}). The configured value will be sent unchanged to the Anthropic-compatible backend.`;

      const key = [code, model.id, model.name, effort, knownEfforts].join('\u0000');
      if (this.emittedThinkingEffortWarnings.has(key)) return;
      this.emittedThinkingEffortWarnings.add(key);
      void this.dispatcher.dispatch(new WarningIssued({ code, message }));
    } catch {
    }
  }

  private setActiveTools(names: readonly string[] | undefined): void {
    this.activeToolNamesOverlay = undefined;
    if (names === undefined) {
      void this.dispatcher.dispatch(new ToolsResetActiveTools({}));
      return;
    }
    void this.dispatcher.dispatch(new ToolsSetActiveTools({ names: [...names] }));
  }

  private emitStatusUpdated(includeThinkingEffort = false): void {
    const custom = this.optionsValue.emitStatusUpdated;
    if (custom !== undefined) {
      custom();
      return;
    }
    const modelAlias = this.modelAlias;
    if (modelAlias === undefined) return;
    const capabilities = this.isExternalExecutor
      ? undefined
      : this.getModelCapabilities();
    const maxContextTokens = capabilities?.max_input_tokens ?? capabilities?.max_context_tokens;
    void this.dispatcher.dispatch(
      new AgentStatusUpdated({
        model: modelAlias,
        modelName: this.getModelDisplayName(),
        thinkingEffort: includeThinkingEffort
          ? this.isExternalExecutor
            ? this.profileState.thinkingLevel as ThinkingEffort
            : this.getEffectiveThinkingLevel()
          : undefined,
        maxContextTokens: capabilities === undefined ? undefined : maxContextTokens ?? 0,
      }),
    );
  }

  republishStatus(): void {
    this.emitStatusUpdated(true);
  }

  private get profileState(): ProfileModelState {
    return this.states.get(profileKey) as ProfileModelState;
  }

  private get currentPersona(): PersonaSnapshot | undefined {
    return this.personaSnapshot ?? this.profileState.persona;
  }

  private syncRestoredPersona(): void {
    const persona = this.profileState.persona ?? this.personaSnapshot;
    if (persona !== undefined) this.personaSnapshot = freezePersonaSnapshot(persona);
    this.memorySnapshot.configurePersona(this.profileState.memoryReadContext ?? memoryPersonaContext(this.personaSnapshot));
  }

  private get model(): string {
    const modelAlias = this.modelAlias;
    if (modelAlias === undefined) {
      throw new Error2(ErrorCodes.MODEL_NOT_CONFIGURED, 'Model not set');
    }
    return modelAlias;
  }

  private get modelAlias(): string | undefined {
    return this.profileState.modelAlias;
  }

  private get profileName(): string | undefined {
    return this.profileState.profileName;
  }

  private get routeId(): string | undefined {
    return this.profileState.routeId;
  }

  private get serviceTier(): ServiceTier | undefined {
    return this.activeProfile === undefined
      ? this.profileState.serviceTier
      : this.activeProfile.serviceTier;
  }

  private get requestParams(): RequestParams | undefined {
    return this.activeProfile === undefined
      ? this.profileState.requestParams
      : this.activeProfile.requestParams;
  }

  private get systemPrompt(): string {
    return this.profileState.systemPrompt;
  }

  private get thinkingLevel(): ThinkingEffort {
    const stored = this.profileState.thinkingLevel as ThinkingEffort;
    if (this.isExternalExecutor) return stored;
    if (stored === 'off' && this.alwaysThinkingModel) {
      return this.resolveThinkingEffort(stored, this.tryResolveRawModel());
    }
    return stored;
  }

  private resolveThinkingState(model: Model | undefined): {
    readonly effective: ThinkingEffort;
    readonly forced: ThinkingEffort | undefined;
  } {
    const base = this.thinkingLevel;
    if (this.isExternalExecutor) return { effective: base, forced: undefined };
    const forced = this.validatedForcedThinkingEffort(base, model, this.modelAlias);
    return { effective: forced ?? base, forced };
  }

  private validatedForcedThinkingEffort(
    base: ThinkingEffort,
    model: Model | undefined,
    modelAlias: string | undefined,
  ): ThinkingEffort | undefined {
    if (model?.id.startsWith('adhoc:')) return undefined;
    const forced = resolveForcedThinkingEffort(
      this.config.get<ThinkingConfig>(THINKING_SECTION)?.forcedEffort,
      base,
      drivesThinkingThroughTraits(model?.providerType),
    );
    if (forced === undefined || modelAlias === undefined) return forced;
    return forced;
  }

  private strictThinkingValidation(model: Model | undefined): boolean {
    if (model === undefined) return false;
    return requiresStrictThinkingValidation(
      this.protocolAdapters,
      model.protocol,
      model.providerType,
    );
  }

  private resolveThinkingEffort(
    requested: string | undefined,
    model: Model | undefined,
    requireModelDefault = false,
  ): ThinkingEffort {
    if (model?.id.startsWith('adhoc:')) {
      const effort = model.capabilities.thinking ? requested ?? model.defaultEffort ?? 'medium' : 'off';
      if (effort !== 'off' && !model.supportEfforts?.includes(effort)) throw new Error2(ErrorCodes.REQUEST_INVALID, 'Unsupported endpoint thinking effort.');
      return effort as ThinkingEffort;
    }
    return resolveThinkingEffortForModel(
      requested,
      this.config.get<ThinkingConfig>(THINKING_SECTION),
      model,
      this.strictThinkingValidation(model),
      requireModelDefault,
      model?.id,
    );
  }

  private supportsThinkingEffort(effort: ThinkingEffort, model: Model | undefined): boolean {
    return modelSupportsThinkingEffort(effort, model, this.strictThinkingValidation(model));
  }

  private get isExternalExecutor(): boolean {
    return this.profileState.driver === 'external' ||
      (this.profileState.executorId !== undefined && this.profileState.executorId !== 'native');
  }

  private requireValidBinding(result: ExecutorValidationResult): ExecutorBinding {
    if (!result.ok) {
      throw new Error2(ErrorCodes.CONFIG_INVALID, result.diagnostic);
    }
    return result.binding;
  }

  private get alwaysThinkingModel(): boolean {
    if (this.isExternalExecutor) return false;
    return this.tryResolveRawModel()?.alwaysThinking === true;
  }

  private resolveVirtualAlias(
    alias: string,
    requestedEffort?: string | null,
    effortSource?: import('./profileOps').ProfileModelBindingEffortSource,
  ): ResolvedModelAlias | undefined {
    const service = this.modelAliasesRef?.current;
    if (service === undefined || !service.has(alias)) return undefined;
    return service.resolvePrimary(alias, { requestedEffort, effortSource });
  }

  private resolveModelId(alias: string): string {
    return this.models.resolveId(alias) ?? alias;
  }

  private nativeEngineDefaultModel(): string | undefined {
    const configured = this.config.get<string>('defaultModel')?.trim();
    if (configured === undefined || configured.length === 0) return undefined;
    return this.resolveModelId(configured);
  }

  private nativeEngineDefaultThinking(model: string): string {
    return this.resolveThinkingEffort(undefined, this.resolveUsageModel(model), true);
  }

  private tryResolveRawModel(): Model | undefined {
    if (this.isExternalExecutor) return undefined;
    const alias = this.modelAlias;
    return this.resolveModelForThinking(alias);
  }

  private resolveModelForThinking(alias: string | undefined): Model | undefined {
    if (alias === undefined) return undefined;
    try {
      return this.resolveUsageModel(alias);
    } catch {
      return undefined;
    }
  }

  private resolveUsageModel(alias: string, recipe?: import('@kiki/protocol').ResolvedRecipe | null): Model {
    const settings = recipe === undefined ? this.getRecipeModelSettings(alias) : recipe?.model;
    return modelWithUsage(this.getRuntimeModel(alias, settings), this.delegationPosition);
  }

  getRuntimeModel(alias = this.model, settings?: Record<string, unknown>): Model {
    const endpoint = this.profileState.endpoint;
    return endpoint !== undefined && alias === adhocEndpointModelId(endpoint)
      ? materializeAdhocModel(endpoint, this.endpointVault) : this.modelCatalog.get(alias, settings);
  }

  getRuntimeRequester(alias = this.model, settings?: Record<string, unknown>): import('#/kosong/model/modelRequester').ModelRequester {
    const endpoint = this.profileState.endpoint;
    if (endpoint === undefined || alias !== adhocEndpointModelId(endpoint)) return this.modelCatalog.getRequester(alias, settings);
    const key = JSON.stringify(endpoint);
    if (this.endpointRequester?.key !== key) this.endpointRequester = { key,
      requester: materializeAdhocRequester(endpoint, this.endpointVault, this.protocolAdapters, this.requestAdmission) };
    return this.endpointRequester.requester;
  }

  private assertRouteBindable(requestedRoute?: string): void {
    const currentRoute = this.routeId;
    const bound = this.profileName !== undefined || currentRoute !== undefined;
    if (bound && currentRoute !== requestedRoute) {
      throw new Error2(
        ErrorCodes.ROUTE_SWITCH_FORBIDDEN,
        `agent route is already bound to "${currentRoute ?? 'base'}"; cannot switch to "${requestedRoute ?? 'base'}" in this session`,
        { details: { currentRoute, requestedRoute } },
      );
    }
  }

  resolveCurrentRoleProfile(): ResolvedAgentProfile | import('./boundProfile').BoundProfile | undefined {
    const state = this.profileState;
    const bound = state.boundProfile;
    if (
      bound?.fileSources !== undefined ||
      state.execution?.selection.profile_file !== undefined ||
      state.dispatchDecision?.selectionKind === 'profile_file'
    ) {
      return bound ?? this.resolveActiveProfile();
    }
    const profileName = this.profileName;
    if (profileName === undefined && this.routeId === undefined) {
      return bound ?? this.resolveActiveProfile();
    }
    let selection: { readonly profile: AgentProfile; readonly baseProfile: AgentProfile; readonly route?: ResolvedAgentProfileRoute } | undefined;
    if (this.routeId !== undefined) {
      try {
        selection = this.catalog.resolveSelection({ route: this.routeId });
      } catch {
        selection = undefined;
      }
    } else if (profileName !== undefined) {
      const snapshot = this.catalog.snapshot?.();
      const catalogProfile =
        state.profileDefinitionId !== undefined && snapshot !== undefined
          ? resolveSnapshotProfileDefinition(snapshot, state.profileDefinitionId, profileName) ?? this.catalog.get(profileName)
          : profileName === DEFAULT_AGENT_PROFILE_NAME
            ? this.catalog.getDefault()
            : this.catalog.get(profileName);
      if (catalogProfile !== undefined && this.catalog.sourceRejection?.(catalogProfile) === undefined) {
        selection = { profile: catalogProfile, baseProfile: catalogProfile };
      }
    }
    if (selection === undefined) {
      return bound ?? this.resolveActiveProfile();
    }
    const executorId = state.executorId ?? selection.profile.executor ?? 'native';
    const external = executorId !== 'native';
    const resolveId = external ? (id: string) => id : aliasIdentity(this.models);
    const baseProfile = captureProfileModelMenu(
      selection.baseProfile,
      external ? (id) => id : (id) => this.models.resolveId(id),
    );
    const restrictModelsToMenu = bound !== undefined ? bound.restrictModelsToMenu : baseProfile.restrictModelsToMenu;
    const modelMenuConstraint = bound !== undefined ? bound.modelMenuConstraint : baseProfile.modelMenuConstraint;
    const modelMenuDiagnostics = bound !== undefined ? bound.modelMenuDiagnostics : baseProfile.modelMenuDiagnostics;
    const routedProfile: AgentProfile = {
      ...selection.profile,
      restrictModelsToMenu,
      modelMenuConstraint,
      modelMenuDiagnostics,
      thinkingEffort: selection.route === undefined
        ? selection.profile.thinkingEffort
        : selection.route.lockedThinkingEffort ?? resolveProfileThinkingDefault(
            baseProfile,
            selection.profile.modelAlias ?? '',
            resolveId ?? ((id) => id),
          ),
    };
    const leased = applyLease(routedProfile, state.appliedLease, resolveId);
    const effective = applyFileCallerCeiling(applySpawnPolicy(leased, state.spawnPolicy, resolveId));
    const restricted: ResolvedAgentProfile = state.executionRestriction === 'research-readonly'
      ? { ...effective, toolAllowPolicies: [...(effective.toolAllowPolicies ?? []), RESEARCH_READONLY_TOOLS] }
      : effective;
    const active = this.resolveActiveProfile();
    return active === undefined
      ? restricted
      : { ...restricted, systemPrompt: active.systemPrompt, renderSystemPrompt: active.renderSystemPrompt };
  }

  private asResolvedRoleProfile(
    profile: ResolvedAgentProfile | import('./boundProfile').BoundProfile | undefined,
  ): ResolvedAgentProfile | undefined {
    if (profile === undefined) return undefined;
    if ('renderSystemPrompt' in profile && typeof profile.renderSystemPrompt === 'function') {
      return profile;
    }
    const active = this.resolveActiveProfile();
    if (active === undefined) return undefined;
    return { ...profile, systemPrompt: active.systemPrompt, renderSystemPrompt: active.renderSystemPrompt };
  }

  private resolveLiveMainCatalogProfile(): AgentProfile | undefined {
    if (this.delegationPosition !== 'main' || this.agentScope.agentId !== MAIN_AGENT_ID) return undefined;
    const state = this.profileState;
    const bound = state.boundProfile;
    if (
      bound?.fileSources !== undefined ||
      bound?.fileDefinition?.source === 'explicit' ||
      state.execution?.selection.profile_file !== undefined ||
      state.dispatchDecision?.selectionKind === 'profile_file'
    ) {
      return undefined;
    }
    if (this.routeId !== undefined) {
      try {
        return this.catalog.resolveSelection({ route: this.routeId }).profile;
      } catch {
        return undefined;
      }
    }
    const profileName = this.profileName;
    if (profileName === undefined) return undefined;
    const catalogProfile = profileName === DEFAULT_AGENT_PROFILE_NAME
      ? this.catalog.getDefault()
      : this.catalog.get(profileName);
    if (catalogProfile !== undefined && this.catalog.sourceRejection?.(catalogProfile) !== undefined) {
      return undefined;
    }
    return catalogProfile;
  }

  private resolveActiveProfile(): ResolvedAgentProfile | undefined {
    if (this.activeProfile !== undefined) return this.activeProfile;
    const bound = this.profileState.boundProfile;
    if (bound !== undefined) {
      if (this.profileState.execution?.selection.profile_file !== undefined && bound.systemPromptMode === 'inherit' && bound.promptBase !== undefined) {
        const base = bound.promptBase;
        return { ...bound, systemPrompt: () => base.text, renderSystemPrompt: () => ({ text: base.text, environment: base.environment }) };
      }
      const basePrompt = (context: AgentProfileContext) =>
        this.catalog.getDefault().renderSystemPrompt(context);
      const restored = bound.fileSources !== undefined
        ? restoreProfileFileSources(bound.fileSources, basePrompt, bound.definitionId,
          (context) => this.builtinProfiles.getDefault().renderSystemPrompt(context))
        : bound.fileDefinition !== undefined
          ? agentProfileFromFile(bound.fileDefinition, basePrompt)
          : bound.routeDefinition !== undefined ? this.catalog.get(bound.routeDefinition.profile) : undefined;
      if (restored !== undefined) {
        const rendered = bound.routeDefinition === undefined ? restored : resolveAgentProfileRoute(bound.routeDefinition, restored).effectiveProfile;
        return { ...bound, systemPrompt: rendered.systemPrompt, renderSystemPrompt: rendered.renderSystemPrompt };
      }
      if (bound.promptBase !== undefined) {
        const base = bound.promptBase;
        return { ...bound, systemPrompt: () => base.text, renderSystemPrompt: () => ({ text: base.text, environment: base.environment }) };
      }
    }
    const profileName = this.profileName;
    if (profileName === undefined) return undefined;
    if (this.routeId !== undefined) {
      try {
        const restored = this.catalog.resolveSelection({ route: this.routeId }).profile;
        return bound === undefined ? { ...restored, restrictModelsToMenu: false, modelMenuConstraint: undefined } : { ...bound, systemPrompt: restored.systemPrompt, renderSystemPrompt: restored.renderSystemPrompt };
      } catch { return undefined; }
    }
    const definitionId = this.profileState.profileDefinitionId;
    const catalogProfile =
      definitionId === undefined
        ? profileName === DEFAULT_AGENT_PROFILE_NAME
          ? this.catalog.getDefault()
          : this.catalog.get(profileName)
        : this.catalog.snapshot === undefined
          ? undefined
          : resolveSnapshotProfileDefinition(this.catalog.snapshot(), definitionId, profileName);
    if (catalogProfile === undefined) return undefined;
    const resolveId = aliasIdentity(modelAliasResolverForExecutor(this.profileState.executorId ?? catalogProfile.executor, this.models));
    const restored = applySpawnPolicy(
      applyLease({ ...catalogProfile, restrictModelsToMenu: false, modelMenuConstraint: undefined }, this.profileState.appliedLease, resolveId),
      this.profileState.spawnPolicy,
      resolveId,
    );
    return bound === undefined ? restored : { ...bound, systemPrompt: restored.systemPrompt, renderSystemPrompt: restored.renderSystemPrompt };
  }

  private cacheAgentsMdWarning(context: Pick<SystemPromptContext, 'agentsMdWarning'>): void {
    this.agentsMdWarning = context.agentsMdWarning;
  }

  private publishAgentsMdWarning(): void {
    const warning = this.agentsMdWarning;
    if (warning === undefined) return;
    void this.dispatcher.dispatch(
      new WarningIssued({
        message: warning,
        code: 'agents-md-oversized',
      }),
    );
  }

  private knownToolNames(additionalNames?: readonly string[]): Set<string> {
    const known = new Set(additionalNames);
    for (const contribution of getAgentToolContributions()) known.add(contribution.options.name);
    for (const contribution of this.toolContributions.items) known.add(contribution.options.name);
    for (const ref of this.toolRegistry.listReferences()) known.add(ref.name);
    for (const builtin of this.builtinProfiles.list()) {
      for (const name of literalToolNames(builtin.tools ?? [])) {
        known.add(name);
      }
    }
    return known;
  }

  private profileToolPatternChecks(profile: Pick<ResolvedAgentProfile, 'name' | 'routeId' | 'tools' | 'toolAllowPolicies' | 'disallowedTools'>): {
    context: string;
    field: string;
    patterns: readonly string[] | undefined;
  }[] {
    const checks: {
      context: string;
      field: string;
      patterns: readonly string[] | undefined;
    }[] = [
      { context: `profile "${profile.name}"`, field: 'tools', patterns: profile.tools?.filter((name) => name !== '*') },
      {
        context: `profile "${profile.name}"`,
        field: 'disallowedTools',
        patterns: profile.disallowedTools,
      },
    ];
    for (const [index, patterns] of (profile.toolAllowPolicies ?? []).entries()) {
      checks.push({
        context:
          profile.routeId === undefined
            ? `profile "${profile.name}"`
            : `profile route "${profile.routeId}"`,
        field: `tools policy layer ${String(index + 1)}`,
        patterns: patterns.filter((name) => name !== '*'),
      });
    }
    return checks;
  }

  async warnRestoredUnavailableTools(): Promise<void> {
    const data = this.data();
    const known = await this.knownToolNamesWithPlugins();
    const patterns = [
      ...(data.activeToolNames ?? []),
      ...(data.toolPolicyBase?.tools ?? []),
      ...(data.boundProfile?.tools ?? []),
    ];
    this.warnUnknownRestoredTools(patterns, known);
  }

  private async assertProfileToolPatterns(
    profile: Pick<ResolvedAgentProfile, 'name' | 'routeId' | 'tools' | 'toolAllowPolicies' | 'disallowedTools'>,
    inheritedUserToolNames?: readonly string[],
    unavailableTools?: 'restore',
  ): Promise<void> {
    const known = await this.knownToolNamesWithPlugins(inheritedUserToolNames);
    const fatal: string[] = [];
    const restored: InactiveToolPattern[] = [];
    for (const { context, field, patterns } of this.profileToolPatternChecks(profile)) {
      if (patterns === undefined) continue;
      for (const issue of findInactiveToolPatterns(patterns, (name) => known.has(name))) {
        if (unavailableTools === 'restore' && issue.kind === 'unknown-tool') restored.push(issue);
        else fatal.push(describeInactiveToolPattern(context, field, issue));
      }
    }
    if (unavailableTools === 'restore') {
      this.warnUnknownRestoredTools(restored.map((issue) => issue.pattern), known);
    }
    if (fatal.length === 0) return;
    throw new ProfileError(
      ProfileErrors.codes.TOOL_PATTERN_INACTIVE,
      fatal.join(' '),
      { profile: profile.name, issues: fatal },
    );
  }

  private warnUnknownRestoredTools(patterns: readonly string[], known: ReadonlySet<string>): void {
    const seen = new Set<string>();
    for (const issue of findInactiveToolPatterns(patterns, (name) => known.has(name))) {
      if (issue.kind !== 'unknown-tool' || seen.has(issue.pattern)) continue;
      seen.add(issue.pattern);
      const key = `restore|${issue.pattern}`;
      if (this.emittedToolPatternWarnings.has(key)) continue;
      this.emittedToolPatternWarnings.add(key);
      void this.dispatcher.dispatch(new WarningIssued({
        code: 'restore-tool-unavailable',
        message: describeInactiveToolPattern('the restored profile', 'tools', issue),
      }));
    }
  }

  private async knownToolNamesWithPlugins(additionalNames?: readonly string[]): Promise<Set<string>> {
    const known = this.knownToolNames(additionalNames);
    for (const name of await this.enabledPluginToolNames()) known.add(name);
    return known;
  }

  private async enabledPluginToolNames(): Promise<readonly string[]> {
    const installed = await this.plugins.listPlugins();
    const names: string[] = [];
    for (const plugin of installed) {
      if (!plugin.enabled || plugin.state !== 'ok') continue;
      const info = await this.plugins.getPluginInfo({ id: plugin.id });
      for (const tool of info.manifest?.kiki?.tools ?? []) {
        names.push(`plugin__${plugin.id.replaceAll('-', '_')}__${tool.name}`);
      }
    }
    return names;
  }

  private publishToolPatternWarnings(): void {
    const known = this.knownToolNames();
    const global = this.config.get<ToolsConfig>(TOOLS_SECTION);
    const checks: {
      context: string;
      field: string;
      patterns: readonly string[] | undefined;
    }[] = [
      { context: 'the global [tools] config', field: 'enabled', patterns: global?.enabled?.filter((name) => name !== '*') },
      { context: 'the global [tools] config', field: 'disabled', patterns: global?.disabled },
    ];
    for (const { context, field, patterns } of checks) {
      if (patterns === undefined) continue;
      for (const issue of findInactiveToolPatterns(patterns, (name) => known.has(name))) {
        const key = `${context}|${field}|${issue.pattern}`;
        if (this.emittedToolPatternWarnings.has(key)) continue;
        this.emittedToolPatternWarnings.add(key);
        void this.dispatcher.dispatch(
          new WarningIssued({
            code: 'tool-pattern-no-match',
            message: describeInactiveToolPattern(context, field, issue),
          }),
        );
      }
    }
  }

  private async buildSystemPromptContext(
    profile: ResolvedAgentProfile | undefined,
    options?: ApplyProfileOptions,
    personaOverride?: PersonaSnapshot | null,
    modelAliasOverride?: string,
    memoryReadContextOverride?: MemoryPersonaContext,
  ): Promise<SystemPromptContext> {
    const excludeGlobalAgentsMd = isUntrustedTrustTier(this.effectiveTrustTier(modelAliasOverride));
    const preloadedAgentsMd = await this.workspaceInstructionsSnapshot(excludeGlobalAgentsMd);
    const fsAvailable = this.runtime.isAvailable(['fs']);
    const lease = this.runtime.acquire(fsAvailable ? ['fs'] : []);
    const env = lease.runtime.environment;
    const runtimeId = lease.runtime.identity.runtimeId;
    const inheritedRoots = inspectAgentWorkspaceRoots(this.runtime, this.workspace);
    const view = new RuntimeWorkspaceView(lease.runtime, {
      workDir: inheritedRoots.workDir,
      additionalDirs: options?.additionalDirs ?? inheritedRoots.additionalDirs,
    });
    const previous = this.states.get(dynamicPromptKey);
    const sampled = previous?.context.cwd === view.workDir ? previous.context : undefined;
    let base: SystemPromptContext;
    try {
      base = !fsAvailable
        ? {}
        : await prepareSystemPromptContext(
            { fs: lease.runtime.fs!, homeDir: env.homeDir },
            view.workDir,
            this.bootstrap.homeDir,
            {
              additionalDirs: view.additionalDirs,
              preloadedAgentsMd,
              excludeGlobal: excludeGlobalAgentsMd,
              cwdListing: sampled?.cwdListing,
              additionalDirsInfo: sampled?.additionalDirsInfo !== undefined &&
                JSON.stringify([...sampled.additionalDirsInfo.matchAll(/^### (.+)$/gm)].map((match) => match[1])) === JSON.stringify(view.additionalDirs)
                ? sampled.additionalDirsInfo : undefined,
            },
          );
    } finally {
      lease.dispose();
    }
    const skills = await this.resolveSkillListing();
    const pluginSections = await this.resolvePluginSections();
    const now = this.clock.now();
    const timeZone = this.clock.timeZone();
    const memory = await this.readMemoryForPersonaOverride(personaOverride, memoryReadContextOverride);
    const context: SystemPromptContext = {
      ...base,
      space: projectSpaceIdentity(this.bootstrap),
      agentsMdFiles: base.agentsMdFiles?.map((file) => ({ ...file, runtimeId })),
      cwd: view.workDir,
      osKind: env.osKind,
      shellName: env.shellName,
      shellPath: env.shellPath,
      now: now.toISOString(),
      timeZone,
      skills,
      pluginSections,
      pluginBlocks: this.frozenPluginBlocks === undefined ? undefined : Object.fromEntries(this.frozenPluginBlocks),
      memory,
      persona: this.currentPersona === undefined ? '' : PERSONA_PROMPT_MARKER,
      skillActive: profile !== undefined && this.isToolActiveForProfile(profile, 'Skill'),
      productName: (await this.identity.resolved()).displayName,
      replyStyleGuide: this.bootstrap.args.replyStyleGuide,
    };
    const enabled = previous?.enabled === true || this.profileState.renderGeneration === 0 || this.profileState.boundProfile?.promptContextPending === true || this.promptLayoutMigrationPending || this.memorySnapshot.workingSet === true;
    this.promptLayoutMigrationPending = false;
    const effective = enabled ? context : legacyEnvironmentContext(context, this.profileState.systemPrompt, previous?.context);
    const content = dynamicPromptContent(effective);
    const hash = dynamicPromptSnapshotHash(effective);
    if ((previous?.hash !== hash && previous?.hash !== promptSectionHash(content)) || previous.enabled !== enabled) {
      await this.dispatcher.dispatch(new ProfileDynamicSnapshot({ enabled, revision: (previous?.revision ?? 0) + 1, context: effective, content, hash }));
    }
    return enabled && (profile?.executor ?? 'native') === 'native' ? stablePromptContext(effective) : effective;
  }

  private async readMemoryForPersonaOverride(
    persona: PersonaSnapshot | null | undefined,
    memoryReadContext?: MemoryPersonaContext,
  ): Promise<string> {
    const lastKnown = this.states.get(dynamicPromptKey)?.context.memory;
    if (persona === undefined && memoryReadContext === undefined) return this.memorySnapshot.get(lastKnown);
    const previous = this.memorySnapshot.getPersona();
    this.memorySnapshot.configurePersona(memoryReadContext ?? memoryPersonaContext(persona));
    try {
      return await this.memorySnapshot.get(lastKnown);
    } finally {
      this.memorySnapshot.configurePersona(previous);
    }
  }

  private effectiveTrustTier(alias = this.modelAlias): ProviderTrustTier {
    return resolveAgentEffectiveTrustTier({
      modelAlias: alias,
      scope: this.agentScope,
      models: this.models,
      providers: this.providersRef?.current,
      lifecycle: this.lifecycleRef?.current,
      metadata: this.metadata,
    });
  }

  private syncOptionalCapabilityTrustTier(alias = this.modelAlias): void {
    const policy = this.optionalCapabilityRef?.current;
    if (policy === undefined || typeof policy.retain !== 'function') return;
    policy.retain(this.sessionContext.sessionId, this.agentScope.agentId, {
      workspaceId: this.sessionContext.workspaceId,
      agentKind: this.agentScope.parentAgentId === undefined || this.agentScope.isBranch === true ? 'main' : 'child',
      modelAlias: alias,
      parentAgentId: this.agentScope.parentAgentId,
      trustTier: this.effectiveTrustTier(alias),
    });
  }

  private async workspaceInstructionsSnapshot(excludeGlobal = false): Promise<LoadedAgentsMd> {
    await this.instructions.ready;
    const loaded: LoadedAgentsMd = {
      content: this.instructions.agentsMd ?? '',
      warning: this.instructions.agentsMdWarning,
      paths: this.instructions.agentsMdPaths ?? [],
      files: this.instructions.agentsMdFiles,
      entries: this.instructions.agentsMdEntries,
    };
    if (!excludeGlobal) return loaded;
    return filterGlobalAgentsMd(loaded, [
      this.bootstrap.homeDir,
      this.bootstrap.baseHomeDir,
      hostPath.join(this.hostEnv.homeDir, '.kiki'),
    ]);
  }

  private isToolActiveForProfile(
    profile: ResolvedAgentProfile,
    name: string,
    source: ToolSource = 'builtin',
  ): boolean {
    return isToolActiveComposed(
      {
        workspaceDisabledTools: this.toolPolicyGate.disabledTools,
        profile,
        global: this.config.get<ToolsConfig>(TOOLS_SECTION),
        sessionDisabledTools: this.sessionToolPolicy.disabledTools(),
      },
      name,
      source,
    );
  }

  private async resolveSkillListing(): Promise<string> {
    const live = this.states.get(dynamicPromptKey)?.enabled === true || this.profileState.renderGeneration === 0 || this.promptLayoutMigrationPending;
    if (!live && this.frozenSkillListing !== undefined) return this.frozenSkillListing;
    try {
      await this.skillCatalog.ready;
      const listing = this.skillCatalog.catalog.getModelSkillListing();
      if (!live) this.frozenSkillListing = listing;
      return listing;
    } catch {
      return '';
    }
  }

  private async resolvePluginSections(): Promise<string> {
    if (this.frozenPluginSections !== undefined) return this.frozenPluginSections;
    const sections = await this.plugins.enabledSystemPrompts(
      this.sessionContext.workspaceId,
      this.sessionContext.sessionId,
    );
    if (this.pluginUsage?.enabled()) {
      const saved = this.states.get(dynamicPromptKey)?.context;
      this.frozenPluginBlocks ??= saved?.pluginBlocks !== undefined
        ? new Map(Object.entries(saved.pluginBlocks)) : restoredPluginBlocks(saved?.pluginSections ?? '');
      const available = new Map(sections.map((section) => [section.pluginId, section.content]));
      const refresh = this.pluginBlockRefresh;
      for (const id of refresh === 'all' ? this.frozenPluginBlocks.keys() : refresh) {
        if (!available.has(id)) this.frozenPluginBlocks.delete(id);
      }
      for (const section of sections) {
        if (!this.frozenPluginBlocks.has(section.pluginId) || refresh === 'all' || refresh.has(section.pluginId)) {
          this.frozenPluginBlocks.set(section.pluginId, section.content);
        }
      }
      this.pluginBlockRefresh = new Set();
    }
    const parts: string[] = [];
    const skipped: string[] = [];
    let totalBytes = 0;
    for (const section of sections) {
      if (this.pluginUsage !== undefined && !await this.pluginUsage.allows(
        this.sessionContext.workspaceId,
        section.pluginId,
        this.sessionContext.sessionId,
      )) continue;
      const content = this.frozenPluginBlocks?.get(section.pluginId) ?? section.content;
      const block = `<!-- From: plugin ${section.pluginId} -->\n${content}`;
      const bytes = Buffer.byteLength(block, 'utf8');
      if (totalBytes + bytes > PLUGIN_SECTIONS_MAX_BYTES) {
        skipped.push(section.pluginId);
        continue;
      }
      totalBytes += bytes;
      parts.push(block);
    }
    if (skipped.length > 0) {
      const newlySkipped = skipped.filter((id) => !this.emittedPluginBudgetWarnings.has(id));
      if (newlySkipped.length > 0) {
        for (const id of newlySkipped) this.emittedPluginBudgetWarnings.add(id);
        void this.dispatcher.dispatch(
          new WarningIssued({
            message:
              `Plugin system-prompt contributions from ${newlySkipped.map((id) => `"${id}"`).join(', ')} ` +
              `were skipped: the aggregate ${PLUGIN_SECTIONS_MAX_BYTES / 1024} KB budget is exhausted.`,
            code: 'plugin-sections-oversized',
          }),
        );
      }
    }
    const resolved = parts.join('\n\n');
    if (this.plugins.hasLoadedSnapshot()) this.frozenPluginSections = resolved;
    return resolved;
  }
}

function executionCanSpawnSubagents(profileAllows: boolean | undefined, execution: ExecutionBinding | undefined): boolean | undefined {
  if (profileAllows === false || execution === undefined) return profileAllows;
  if (execution.selection.executor === 'native' && execution.sources['allow_kiki_subagents'] === 'harness-default') return profileAllows;
  return execution.effective.allow_kiki_subagents;
}

function executionSelectionProfile<T extends AgentProfile>(
  profile: T,
  executor: string,
  effective: { readonly model?: string; readonly thinking?: string },
): T {
  if ((profile.executor ?? 'native') === executor) return profile;
  const native = executor === 'native';
  return {
    ...profile,
    executor,
    executorOptions: undefined,
    modelAlias: effective.model,
    thinkingEffort: effective.thinking,
    modelProfiles: undefined,
    modelPromptLayers: undefined,
    serviceTier: native ? profile.serviceTier : undefined,
    requestParams: native ? profile.requestParams : undefined,
    contextBudget: native ? profile.contextBudget : undefined,
    maxCompletionTokens: native ? profile.maxCompletionTokens : undefined,
    autoCompact: native ? profile.autoCompact : undefined,
  };
}

function restoredPluginBlocks(sections: string): Map<string, string> {
  const markers = [...sections.matchAll(/^<!-- From: plugin ([a-zA-Z0-9][a-zA-Z0-9._-]*) -->\n/gm)];
  return new Map(markers.map((marker, index) => {
    const start = marker.index! + marker[0].length;
    const next = markers[index + 1]?.index;
    const end = next === undefined ? sections.length : next - (sections.slice(next - 2, next) === '\n\n' ? 2 : 0);
    return [marker[1]!, sections.slice(start, end)];
  }));
}

function freezePersonaSnapshot(snapshot: PersonaSnapshot | undefined): PersonaSnapshot | undefined {
  if (snapshot === undefined) return undefined;
  return freezeValue(structuredClone(snapshot));
}

function freezeValue<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value as Record<string, unknown>)) freezeValue(child);
    Object.freeze(value);
  }
  return value;
}

function memoryPersonaContext(snapshot: PersonaSnapshot | null | undefined): { readonly id: string; readonly shared: readonly ('global' | 'workspace')[] } | undefined {
  if (snapshot === null || snapshot === undefined) return undefined;
  return {
    id: snapshot.definition.id,
    shared: snapshot.definition.memory?.shared ?? ['global', 'workspace'],
  };
}

function bindingAdvisoriesEqual(
  left: readonly BindingAdvisory[] | undefined,
  right: readonly BindingAdvisory[],
): boolean {
  if ((left?.length ?? 0) !== right.length) return false;
  return right.every((advisory, index) =>
    left?.[index] !== undefined && bindingAdvisoryKey(left[index]) === bindingAdvisoryKey(advisory),
  );
}

function canonicalWireEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index++) {
      if (!canonicalWireEqual(left[index], right[index])) return false;
    }
    return true;
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  let leftDefined = 0;
  for (const key of Object.keys(leftRecord)) {
    const leftValue = leftRecord[key];
    if (leftValue === undefined) continue;
    leftDefined++;
    const rightValue = rightRecord[key];
    if (rightValue === undefined || !canonicalWireEqual(leftValue, rightValue)) return false;
  }
  let rightDefined = 0;
  for (const key of Object.keys(rightRecord)) {
    if (rightRecord[key] !== undefined) rightDefined++;
  }
  return leftDefined === rightDefined;
}

registerScopedService(
  LifecycleScope.Agent,
  IAgentProfileService,
  AgentProfileService,
  ScopeActivation.OnScopeCreated,
  'profile',
);
