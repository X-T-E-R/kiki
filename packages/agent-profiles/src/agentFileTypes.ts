import type { AdhocEndpointInput } from '@kiki/protocol';

import type {
  AgentModelProfile,
  AgentProfile,
  ContextStrategy,
  AgentProfileRouteDefinition,
  AgentSubagentPolicy,
  AgentSystemPromptMode,
  RequestParams,
  ServiceTier,
  SubagentDeclaration,
} from './agentProfile';
import type { SkippedAgentFile } from './agentProfileContribution';
import type { ExecutorPrompt } from './executorPrompt';
import type { PromptOverrides } from './promptOverrides';
import type { AgentProfileDiagnostic } from './scopedAgentProfile';
import type { SpawnConstraints, SubagentLease, SourceSubagentLease } from './subagentLease';
import type { ToolGroupId } from './toolGroups';

export type { SkippedAgentFile } from './agentProfileContribution';

export type AgentFileSource = 'plugin' | 'project' | 'user' | 'extra' | 'explicit' | 'inherited';

export interface AgentFileRoot {
  readonly path: string;
  readonly source: AgentFileSource;
  readonly lowPrioritySubdirectories?: readonly string[];
  /**
   * Marks a foreign-harness shared root (e.g. `.agents/agents` written for
   * Claude Code / Cursor / Codex). Files under it parse leniently: unknown
   * frontmatter keys are ignored instead of fatal, and a lone foreign `model`
   * key (without endpoint fields) is not treated as an endpoint declaration.
   */
  readonly generic?: boolean;
}

export interface AgentFileDefinition {
  readonly recipe?: string;
  readonly recipeOptions?: Readonly<Record<string, boolean>>;
  readonly endpoint?: AdhocEndpointInput;
  readonly autoCompact?: number;
  readonly contextStrategy?: ContextStrategy;
  readonly contextBudget?: number;
  readonly maxCompletionTokens?: number;
  readonly name: string;
  readonly definitionId: string;
  readonly contributionRoot: string;
  readonly private: boolean;
  readonly allowParentNotify?: boolean;
  readonly parentSteering?: string;
  readonly permissionMode?: import('./agentProfile').AgentPermissionMode;
  readonly description: string;
  readonly whenToUse?: string;
  readonly override: boolean;
  readonly main?: boolean;
  readonly tools?: readonly string[];
  readonly disallowedTools?: readonly string[];
  readonly disabledToolGroups?: readonly ToolGroupId[];
  readonly subagentPolicy?: AgentSubagentPolicy;
  readonly subagentDeclaration?: SubagentDeclaration;
  readonly canSpawnSubagents?: boolean;
  readonly allowedSubagents?: readonly string[];
  readonly preferredSubagents?: readonly string[];
  readonly denySubagents?: readonly string[];
  readonly subagents?: readonly string[];
  readonly subagentLeases?: Readonly<Record<string, SubagentLease>>;
  readonly spawnConstraints?: SpawnConstraints;
  readonly executor?: string;
  readonly executorOptions?: Readonly<Record<string, string | number | boolean>>;
  readonly executorInstance?: import('@kiki/protocol').ExecutorInstanceChoice;
  readonly executorLaunch?: import('@kiki/protocol').ExecutorLaunchPatch;
  readonly executorPrompt?: ExecutorPrompt;
  readonly allowKikiSubagents?: boolean;
  readonly kikiContext?: AgentProfile['kikiContext'];
  readonly injectKikiMcp?: boolean;
  readonly modelSelection?: AgentProfile['modelSelection'];
  readonly modelAlias?: string;
  readonly restrictModelsToMenu?: boolean;
  readonly thinkingEffort?: string;
  readonly preferredModels?: readonly string[];
  readonly discouragedModels?: readonly string[];
  readonly preferredEfforts?: readonly string[];
  readonly allowedModels?: readonly string[];
  readonly denyModels?: readonly string[];
  readonly allowedEfforts?: readonly string[];
  readonly modelProfiles?: readonly AgentModelProfile[];
  readonly serviceTier?: ServiceTier;
  readonly requestParams?: RequestParams;
  readonly promptOverrides?: PromptOverrides;
  readonly systemPromptMode?: AgentSystemPromptMode;
  readonly prompt: string;
  readonly path: string;
  readonly source: AgentFileSource;
  readonly delegationNotice?: 'auto' | 'off';
}

export interface AgentFileScopedBinding {
  readonly parentDefinitionId: string;
  readonly alias: string;
  readonly source: string;
  readonly lease: SourceSubagentLease;
  readonly status: 'ready' | 'unavailable';
  readonly sourceDefinitionId?: string;
  readonly definition?: AgentFileDefinition;
  readonly diagnostic?: AgentProfileDiagnostic;
}

export interface AgentFileDiscoveryResult {
  readonly agents: readonly AgentFileDefinition[];
  readonly shadowedFiles?: ReadonlyMap<string, readonly string[]>;
  readonly routes: readonly AgentProfileRouteDefinition[];
  readonly skipped: readonly SkippedAgentFile[];
  readonly scannedRoots: readonly string[];
  readonly scopedBindings: ReadonlyMap<string, ReadonlyMap<string, AgentFileScopedBinding>>;
  readonly sourceDefinitions: ReadonlyMap<string, AgentFileDefinition>;
  readonly dependencyIndex: ReadonlyMap<string, readonly string[]>;
  readonly diagnostics: readonly AgentProfileDiagnostic[];
}
