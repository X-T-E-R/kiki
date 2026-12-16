import type { BindingAdvisory, BindingValueSource } from '@kiki/agent-profiles/bindingAdvisory';
import type {
  ExecutorBinding,
  ExecutorValidationResult,
} from '@kiki/agent-profiles/ports';

import type {
  AgentProfile,
  AgentProfileContext,
  EnvironmentDisclosureSnapshot,
  ResolvedAgentProfileRoute,
} from '#/app/agentProfileCatalog/agentProfileCatalog';
import type { SpawnConstraints, SubagentLease } from '#/app/agentProfileCatalog/subagentLease';
import type { ModelCapability } from '#/kosong/contract/capability';
import type { RequestParams } from '@kiki/agent-profiles/agentProfile';
import type { ServiceTier, ThinkingEffort } from '#/kosong/contract/provider';
import type { ModelRequestParams } from '#/kosong/model/modelRequester';
import type { ToolGroupId } from '@kiki/agent-profiles/toolGroups';

import { createDecorator } from "#/_base/di/instantiation";
import type { ErrorCode } from '#/errors';
import { Error2 } from '#/_base/errors/errors';

import { ProfileErrors } from './errors';

export { ProfileErrors } from './errors';

export type ProfileErrorCode = (typeof ProfileErrors.codes)[keyof typeof ProfileErrors.codes];

export class ProfileError extends Error2 {
  constructor(code: ProfileErrorCode, message: string, details?: Record<string, unknown>) {
    super(code as ErrorCode, message, { details });
    this.name = 'ProfileError';
  }
}

export interface AgentConfigData {
  readonly endpoint?: import('@kiki/protocol').BoundEndpoint;
  driver?: 'external';
  modelAlias?: string;
  modelBinding?: import('./profileOps').ProfileModelBinding;
  modelCapabilities: ModelCapability;
  profileName?: string;
  profileDefinitionId?: string;
  routeId?: string;
  readonly lockedModelAlias?: string;
  readonly lockedThinkingEffort?: string;
  thinkingLevel: string;
  systemPrompt: string;
}

export type AgentConfigUpdateData = Partial<{
  modelAlias: string;
  profileName: string;
  thinkingLevel: string;
  systemPrompt: string;
}>;

export interface SystemPromptContext extends AgentProfileContext {
  readonly pluginBlocks?: Readonly<Record<string, string>>;
  readonly agentsMdWarning?: string;
  readonly agentsMdPaths?: readonly string[];
  readonly agentsMdFiles?: readonly import('#/agent/agentsMdReminder/instructionCoverage').InstructionFile[];
}

export type ResolvedAgentProfile = AgentProfile;

export type ThinkingEffortSource = 'forced' | 'adjusted';
export type ProfileBindingSource = 'registered' | 'profile-file';

export interface ToolBindingOverride {
  readonly tools?: readonly string[];
  readonly disallowedTools?: readonly string[];
}

export interface ProfileToolPolicyStatus {
  readonly definitionId?: string;
  readonly source?: AgentProfile['toolsSource'];
  readonly activeTools?: readonly string[];
  readonly currentTools?: readonly string[];
  readonly revision?: string;
  readonly canRefresh: boolean;
  readonly reason?: 'main_only' | 'binding_restricted' | 'source_changed' | 'source_unavailable';
}

export interface ProfileToolPolicyBase {
  readonly tools?: readonly string[];
  readonly toolAllowPolicies?: readonly (readonly string[])[];
  readonly disallowedTools?: readonly string[];
}

export interface ProfileData extends AgentConfigData {
  readonly toolOverride?: ToolBindingOverride;
  readonly toolPolicyBase?: ProfileToolPolicyBase;
  readonly memoryReadContext?: import('#/app/memory/memorySnapshot').MemoryPersonaContext;
  readonly personaId?: string;
  readonly personaRevision?: string;
  readonly personaOverrides?: Readonly<{ profile?: string; model?: string; thinking?: string }>;
  readonly persona?: import('@kiki/agent-profiles/personaFile').PersonaSnapshot;
  readonly roomPrompt?: string;
  readonly effectiveThinkingLevel?: ThinkingEffort;
  readonly thinkingEffortSource?: ThinkingEffortSource;
  readonly thinkingEffortExplicit?: boolean;
  readonly routeDetached?: boolean;
  readonly profileSource?: ProfileBindingSource;
  readonly permissionMode?: import('@kiki/agent-profiles/agentProfile').AgentPermissionMode;
  readonly bindingAdvisories?: readonly BindingAdvisory[];
  readonly executionRestriction?: import('./executionRestriction').ExecutionRestriction;
  readonly allowParentNotify?: boolean;
  readonly execution?: import('@kiki/protocol').ExecutionBinding;
  readonly executorId?: string;
  readonly executorProtocol?: string;
  readonly executorOptions?: Readonly<Record<string, string | number | boolean>>;
  readonly executorPrompt?: import('@kiki/agent-profiles/executorPrompt').ExecutorPrompt;
  readonly allowKikiSubagents?: boolean;
  readonly injectKikiMcp?: boolean;
  readonly kikiContext?: AgentProfile['kikiContext'];
  readonly executorDescriptorRevision?: string;
  readonly executorLaunch?: import('@kiki/protocol').ExecutorLaunch;
  readonly agentsMdPaths?: readonly string[];
  readonly activeToolNames?: readonly string[];
  readonly toolAllowPolicies?: readonly (readonly string[])[];
  readonly disallowedTools?: readonly string[];
  readonly disabledToolGroups?: readonly ToolGroupId[];
  readonly subagentPolicy?: AgentProfile['subagentPolicy'];
  readonly subagentDeclaration?: AgentProfile['subagentDeclaration'];
  readonly canSpawnSubagents?: boolean;
  readonly allowedSubagents?: readonly string[];
  readonly preferredSubagents?: readonly string[];
  readonly denySubagents?: readonly string[];
  readonly subagents?: readonly string[];
  readonly subagentLeases?: Readonly<Record<string, SubagentLease>>;
  readonly dispatchDecision?: import('#/app/agentProfileCatalog/subagentDispatch').SubagentDispatchDecision;
  readonly spawnPolicy?: SpawnConstraints;
  readonly appliedLease?: SubagentLease;
  readonly boundProfile?: import('./boundProfile').BoundProfile;
  readonly serviceTier?: ServiceTier;
  readonly requestParams?: RequestParams;
  readonly environmentDisclosure?: EnvironmentDisclosureSnapshot;
  readonly renderGeneration?: number;
}

export type ProfileUpdateData = Partial<{
  endpoint: import('@kiki/protocol').BoundEndpoint | null;
  execution: import('@kiki/protocol').ExecutionBinding;
  executorId: string;
  executorProtocol: string;
  executorOptions: Readonly<Record<string, string | number | boolean>> | null;
  executorDescriptorRevision: string;
  executorLaunch: import('@kiki/protocol').ExecutorLaunch | null;
  personaOverrides: NonNullable<ProfileData['personaOverrides']>;
  promptBase: import('./boundProfile').BoundPromptBase;
  modelAlias: string;
  modelBinding: import('./profileOps').ProfileModelBinding | null;
  profileName: string;
  thinkingLevel: string;
  thinkingEffortExplicit: boolean;
  thinkingEffortAdjusted: boolean;
  bindingAdvisories: readonly BindingAdvisory[];
  allowParentNotify: boolean;
  systemPrompt: string;
  environmentDisclosure: EnvironmentDisclosureSnapshot;
  agentsMdPaths: readonly string[];
  disallowedTools: readonly string[];
  disabledToolGroups: readonly ToolGroupId[];
  activeToolNames: readonly string[];
}>;

export interface ProfileBindingSnapshot {
  readonly endpoint?: import('@kiki/protocol').BoundEndpoint;
  readonly driver?: 'external';
  readonly toolOverride?: ToolBindingOverride;
  readonly toolPolicyBase?: ProfileToolPolicyBase;
  readonly memoryReadContext?: import('#/app/memory/memorySnapshot').MemoryPersonaContext;
  readonly personaId?: string;
  readonly personaRevision?: string;
  readonly personaOverrides?: Readonly<{ profile?: string; model?: string; thinking?: string }>;
  readonly persona?: import('@kiki/agent-profiles/personaFile').PersonaSnapshot;
  readonly roomPrompt?: string;
  readonly modelAlias?: string;
  readonly modelBinding?: import('./profileOps').ProfileModelBinding;
  readonly profileName?: string;
  readonly profileDefinitionId?: string;
  readonly routeId?: string;
  readonly permissionMode?: import('@kiki/agent-profiles/agentProfile').AgentPermissionMode;
  readonly lockedModelAlias?: string;
  readonly lockedThinkingEffort?: string;
  readonly thinkingEffortExplicit?: boolean;
  readonly executionRestriction?: import('./executionRestriction').ExecutionRestriction;
  readonly allowParentNotify?: boolean;
  readonly execution?: import('@kiki/protocol').ExecutionBinding;
  readonly executorId?: string;
  readonly executorProtocol?: string;
  readonly executorOptions?: Readonly<Record<string, string | number | boolean>>;
  readonly executorPrompt?: import('@kiki/agent-profiles/executorPrompt').ExecutorPrompt;
  readonly allowKikiSubagents?: boolean;
  readonly injectKikiMcp?: boolean;
  readonly kikiContext?: AgentProfile['kikiContext'];
  readonly executorDescriptorRevision?: string;
  readonly executorLaunch?: import('@kiki/protocol').ExecutorLaunch;
  readonly thinkingLevel: string;
  readonly thinkingEffortAdjusted?: boolean;
  readonly bindingAdvisories?: readonly BindingAdvisory[];
  readonly serviceTier?: ServiceTier;
  readonly requestParams?: RequestParams;
  readonly systemPrompt: string;
  readonly environmentDisclosure?: EnvironmentDisclosureSnapshot;
  readonly renderGeneration?: number;
  readonly agentsMdPaths?: readonly string[];
  readonly activeToolNames?: readonly string[];
  readonly toolAllowPolicies?: readonly (readonly string[])[];
  readonly disallowedTools?: readonly string[];
  readonly disabledToolGroups?: readonly ToolGroupId[];
  readonly subagentPolicy?: AgentProfile['subagentPolicy'];
  readonly subagentDeclaration?: AgentProfile['subagentDeclaration'];
  readonly canSpawnSubagents?: boolean;
  readonly allowedSubagents?: readonly string[];
  readonly preferredSubagents?: readonly string[];
  readonly denySubagents?: readonly string[];
  readonly subagents?: readonly string[];
  readonly subagentLeases?: Readonly<Record<string, SubagentLease>>;
  readonly dispatchDecision?: import('#/app/agentProfileCatalog/subagentDispatch').SubagentDispatchDecision;
  readonly spawnPolicy?: SpawnConstraints;
  readonly appliedLease?: SubagentLease;
  readonly boundProfile?: import('./boundProfile').BoundProfile;
}

export interface ProfileServiceOptions {
  readonly emitStatusUpdated?: () => void;
}

export interface ApplyProfileOptions {
  readonly additionalDirs?: readonly string[];
}

export interface ProfileModelContext {
  readonly modelAlias: string;
  readonly modelCapabilities: ModelCapability;
  readonly maxOutputSize: number | undefined;
  readonly alwaysThinking: boolean | undefined;
  readonly thinkingLevel: ThinkingEffort;
  readonly reservedContextSize: number | undefined;
  readonly globalAutoCompact?: string;
  readonly modelAutoCompact?: number;
  readonly modelContextStrategy?: import('@kiki/agent-profiles/agentProfile').ContextStrategy;
  readonly profileAutoCompact?: number;
  readonly sessionAutoCompact?: number;
  readonly compactionTriggerRatio: number | undefined;
  readonly compactionMaxAttempts: number | undefined;
  readonly compactionSoftContextSize: number | undefined;
}

export interface ProfileSetModelResult {
  readonly model: string;
  readonly providerName?: string | undefined;
  readonly notice?: string;
}

export interface ProfileSetEffortResult {
  readonly effort: string;
}

export interface PreparedModelSwitchBinding {
  readonly model: string;
  readonly thinking: string;
  readonly config: import('./profileOps').ConfigUpdatePayload;
  readonly maxContextTokens: number | undefined;
  readonly reservedTokens: number | undefined;
  assertCurrent(): void;
  syncMetadata(): Promise<void>;
}

export interface BindingSelectionValue {
  readonly source: BindingValueSource;
  readonly requestedValue?: string;
}

export interface BindingSelectionInput {
  readonly model: BindingSelectionValue;
  readonly thinking?: BindingSelectionValue;
}

export interface BindingConstraintInput {
  readonly constraints: SpawnConstraints | SubagentLease;
  readonly ruleSource: string;
}

export interface BindAgentInput {
  readonly endpoint?: import('@kiki/protocol').BoundEndpoint;
  readonly deferPromptContext?: boolean;
  readonly driver?: 'external' | 'local';
  readonly execution?: import('@kiki/protocol').ExecutionSelection;
  readonly executorInstance?: import('@kiki/protocol').ExecutorInstanceChoice | null;
  readonly executorLaunch?: import('@kiki/protocol').ExecutorLaunchPatch | null;
  readonly lockedExecutorId?: string;
  readonly toolOverride?: ToolBindingOverride;
  readonly memoryReadContext?: import('#/app/memory/memorySnapshot').MemoryPersonaContext;
  readonly persona?: string | null;
  readonly personaSnapshot?: import('@kiki/agent-profiles/personaFile').PersonaSnapshot;
  readonly personaOverrides?: NonNullable<ProfileData['personaOverrides']>;
  readonly roomPrompt?: string;
  readonly executionRestriction?: import('./executionRestriction').ExecutionRestriction;
  readonly allowParentNotify?: boolean;
  readonly profile?: string;
  readonly route?: string;
  readonly resolvedProfile?: AgentProfile;
  readonly resolvedRoute?: ResolvedAgentProfileRoute;
  readonly model?: string;
  readonly modelBinding?: import('./profileOps').ProfileModelBinding;
  readonly resolvedAlias?: import('#/app/modelAliases/modelAlias').ResolvedModelAlias;
  readonly thinking?: string | null;
  readonly bindingSelection?: BindingSelectionInput;
  readonly strictThinking?: boolean;
  readonly inheritedUserToolNames?: readonly string[];
  readonly unavailableTools?: 'restore';
  readonly preserveUnchangedRenderGeneration?: boolean;
  readonly delegationPosition?: 'main' | 'sub' | 'independent';
  readonly lease?: SubagentLease;
  readonly spawnPolicy?: SpawnConstraints;
  readonly dispatchDecision?: import('#/app/agentProfileCatalog/subagentDispatch').SubagentDispatchDecision;
}

export interface IAgentProfileService {
  readonly _serviceBrand: undefined;

  configure(options: ProfileServiceOptions): void;
  update(changed: ProfileUpdateData): void;
  applyBindingSnapshot(snapshot: ProfileBindingSnapshot): void;
  /** Runs the optional guard synchronously before committing a prepared binding; throwing prevents the commit. */
  bind(input: BindAgentInput, assertCurrent?: () => void): Promise<void>;
  /** Validates that `bind(input)` would resolve a valid executor, profile, model, thinking effort, and tool policy without mutating agent state. */
  validateBind(input: BindAgentInput): Promise<void>;
  warnRestoredUnavailableTools(): Promise<void>;
  resolveFile(path: string): Promise<ResolvedAgentProfile>;
  applyPersonaSettings(restoreDefaults?: boolean): Promise<void>;
  /** Runs the optional guard synchronously before committing a prepared model; throwing prevents the commit. */
  setModel(
    model: string,
    assertCurrent?: () => void,
    options?: {
      readonly resolvedAlias?: import('#/app/modelAliases/modelAlias').ResolvedModelAlias;
      readonly requestedThinking?: string | null;
    },
  ): Promise<ProfileSetModelResult>;
  assertBindingConstraints(model: string, thinking: string, aliasRef?: string): void;
  prepareModelSwitchBinding(
    model: string,
    thinking?: string | null,
    options?: {
      readonly resolvedAlias?: import('#/app/modelAliases/modelAlias').ResolvedModelAlias;
    },
  ): Promise<PreparedModelSwitchBinding>;
  /**
   * Validates that the model/thinking target of a model switch can be resolved against the
   * current configuration without preparing a binding: unknown or misconfigured models,
   * subagent-denied models, and unsupported thinking efforts reject with their natural
   * configuration error. External-executor agents have an opaque model space and validate nothing.
   */
  validateModelSwitchTarget(model: string, thinking?: string | null): Promise<void>;
  setEffort(level: string): ProfileSetEffortResult;
  setThinking(level: string): void;
  /** Drops a user effort pin and stores the profile or model default. An execution binding clears through that binding instead. */
  restoreDefaultThinking(): void;
  resolveCurrentRoleProfile(): ResolvedAgentProfile | import('./boundProfile').BoundProfile | undefined;
  validateBinding(binding: ExecutorBinding): ExecutorValidationResult;
  prepareResumeBinding(input: {
    readonly endpoint?: import('@kiki/protocol').BoundEndpoint;
    readonly toolOverride?: ToolBindingOverride;
    readonly modelAlias?: string;
    readonly thinkingEffort?: string;
    readonly allowModelChange?: boolean;
    readonly newWindow?: boolean;
    readonly contextMode?: import('#/agent/modelSwitch/modelSwitch').ModelSwitchMode;
    readonly executorInstance?: import('@kiki/protocol').ExecutorInstanceChoice;
    readonly allowParentNotify?: boolean;
    readonly callerConstraints?: readonly (BindingConstraintInput | SpawnConstraints)[];
  }): Promise<PreparedModelSwitchBinding>;
  syncBindingMetadata(): Promise<void>;
  runWithBindingMetadataMerge?(
    merge: (current: import('#/session/sessionMetadata/sessionMetadata').AgentMeta) => Partial<import('#/session/sessionMetadata/sessionMetadata').AgentMeta>,
    run: () => Promise<void>,
  ): Promise<{ readonly synced: boolean; readonly found: boolean }>;
  publishBindingAdvisories(): void;
  republishStatus(): void;
  inspectToolPolicy(): Promise<ProfileToolPolicyStatus>;
  refreshToolPolicy(revision: string): Promise<ProfileToolPolicyStatus>;
  getModel(): string;
  getModelDisplayName?(): string | undefined;
  getRuntimeModel(alias?: string, settings?: Record<string, unknown>): import('#/kosong/model/catalog').Model;
  getRuntimeRequester(alias?: string, settings?: Record<string, unknown>): import('#/kosong/model/modelRequester').ModelRequester;
  useProfile(profile: ResolvedAgentProfile, context: SystemPromptContext): void;
  applyProfile(profile: ResolvedAgentProfile, options?: ApplyProfileOptions): Promise<void>;
  refreshSystemPrompt(adoptPromptInputs?: boolean): Promise<void>;
  refreshMemorySnapshot(): Promise<void>;
  reconcileMemorySnapshot(): Promise<void>;
  reconcileSpaceSnapshot?(): Promise<void>;
  reconcilePluginUsage?(): Promise<void>;
  rebuildPromptContext(options?: { readonly preserveUnchangedRenderGeneration?: boolean }): Promise<void>;
  preparePromptConfiguration(): Promise<boolean>;
  getCognitionBinding(): Promise<import('#/agent/cognition/cognitionConfig').CognitionBinding>;
  getCognitionSnapshot(): import('#/agent/cognition/cognitionConfig').CognitionBinding | undefined;
  getParentSteering(): string | undefined;
  getRecipeModelSettings(alias?: string): Record<string, unknown> | undefined;
  getRecipeScriptHooks(): Promise<readonly import('#/features/externalHooks/internal/types').HookDef[]>;
  getPromptDiagnostics(options?: { readonly checkAllPromptFiles?: boolean }): Promise<import('@kiki/protocol').AgentPromptDiagnostics>;
  getAgentsMdWarning(): string | undefined;
  data(): ProfileData;
  getEffectiveThinkingLevel(): ThinkingEffort;
  resolveModelContext(): ProfileModelContext;
  resolveContextStrategy(): import('@kiki/agent-profiles/agentProfile').ContextStrategy | undefined;
  resolveModelContextStrategy(): import('@kiki/agent-profiles/agentProfile').ContextStrategy | undefined;
  resolveRequestParams(): ModelRequestParams;
  getModelCapabilities(): ModelCapability;
  /**
   * The provider type (`providers.<name>.type`, e.g. `kimi`) of the alias in
   * effect: an explicit `alias`, else the bound model, else the configured
   * default model. `undefined` when none of them resolves.
   */
  getModelProviderType(alias?: string): string | undefined;
  getMaxOutputSize(): number | undefined;
  hasModel(): boolean;
  isRunnable(): boolean;
  hasProvider(): boolean;
  getSystemPrompt(options?: { readonly recipeAnchor?: string }): string;
  getPromptFieldSnapshot(options?: { readonly anchor?: boolean }): import('#/app/promptField/promptFieldRegistry').ResolvedPromptFieldOverrides;
  getActiveToolNames(): readonly string[] | undefined;
  addActiveTool(name: string): void;
  removeActiveTool(name: string): void;
}

export const IAgentProfileService = createDecorator<IAgentProfileService>('agentProfileService');
