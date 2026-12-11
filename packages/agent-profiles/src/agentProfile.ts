import { z } from 'zod';

import type { AdhocEndpointInput } from '@kiki/protocol';

import type { ExecutorPrompt } from './executorPrompt';
import type { PromptOverrides } from './promptOverrides';
import type { SpawnConstraints, SubagentLease } from './subagentLease';
import type { ToolGroupId } from './toolGroups';

export type ServiceTier = 'auto' | 'default' | 'flex' | 'priority';
export type RequestParamValue = string | number | boolean;
export type RequestParams = Readonly<Record<string, RequestParamValue>>;

export const DEFAULT_AGENT_PROFILE_NAME = 'agent';

export const KikiContextSchema = z.array(z.enum(['memory', 'board', 'cron', 'threads', 'history', 'hooks']));

export const AgentSystemPromptModeSchema = z.enum(['replace', 'prepend', 'append', 'inherit']);
export type AgentSystemPromptMode = z.infer<typeof AgentSystemPromptModeSchema>;

export const AgentSubagentPolicySchema = z.enum(['advisory', 'strict']);
export type AgentSubagentPolicy = z.infer<typeof AgentSubagentPolicySchema>;
export type PersistedAgentSubagentPolicy = AgentSubagentPolicy | 'legacy';
export type SubagentDeclaration =
  | { readonly kind: 'inherit' }
  | { readonly kind: 'all' }
  | { readonly kind: 'set'; readonly names: readonly string[] };

export type AgentModelProfilePromptMode = 'prepend' | 'append' | 'wrap';
export type ContextStrategy = 'summarize' | 'auto' | 'fresh';
export type AgentPermissionMode = 'manual' | 'auto' | 'review' | 'yolo';

export interface AgentModelParameters {
  readonly autoCompact?: number;
  readonly contextBudget?: number;
  readonly maxCompletionTokens?: number;
  readonly serviceTier?: ServiceTier;
  readonly requestParams?: RequestParams;
}

export interface AgentModelConstraints {
  readonly allowedModels?: readonly string[];
  readonly denyModels?: readonly string[];
  readonly allowedEfforts?: readonly string[];
  readonly preferredModels?: readonly string[];
  readonly discouragedModels?: readonly string[];
  readonly preferredEfforts?: readonly string[];
}

export interface AgentModelPromptContent {
  readonly promptMode?: AgentModelProfilePromptMode;
  readonly prompt?: string;
}

export interface AgentModelPromptLayer {
  readonly source: 'profile' | 'lease';
  readonly sourcePath?: string;
  readonly entries: readonly AgentModelProfile[];
}

export interface AgentModelProfile extends AgentModelParameters, AgentModelConstraints {
  readonly alias: string;
  readonly contextStrategy?: ContextStrategy;
  readonly when?: string;
  readonly thinkingEffort?: string;
  readonly allowedEfforts?: readonly string[];
  readonly promptMode?: AgentModelProfilePromptMode;
  readonly prompt?: string;
  readonly promptOverrides?: PromptOverrides;
  readonly recipeOptions?: Readonly<Record<string, boolean>>;
  readonly main?: import('./promptOverrides').PromptIdentityBranch<AgentModelPromptContent>;
  readonly independent?: import('./promptOverrides').PromptIdentityBranch<AgentModelPromptContent>;
}

export type AgentRecommendedModel = AgentModelProfile;

export interface AgentProfileSummaryPolicy {
  readonly minChars: number;
  readonly continuationPrompt: string;
  readonly retries: number;
}

export interface KikiSpaceContext {
  readonly id: string;
  readonly name: string;
  readonly kind: 'main' | 'space' | 'unavailable';
  readonly homeDir: string;
  readonly baseHomeDir?: string;
}

export interface AgentProfileContext {
  readonly space?: KikiSpaceContext;
  readonly cwd?: string;
  readonly cwdListing?: string;
  readonly agentsMd?: string;
  readonly memory?: string;
  readonly persona?: string;
  readonly additionalDirsInfo?: string;
  readonly osKind?: string;
  readonly shellName?: string;
  readonly shellPath?: string;
  readonly now?: string;
  readonly timeZone?: string;
  readonly skills?: string;
  readonly skillActive?: boolean;
  readonly pluginSections?: string;
  readonly productName?: string;
  readonly replyStyleGuide?: string;
  readonly promptVariables?: Readonly<Record<string, string>>;
  readonly promptFields?: Readonly<Record<string, string>>;
  readonly [key: string]: unknown;
}

export interface EnvironmentDisclosureSnapshot {
  readonly cwd: string;
  readonly date:
    | { readonly disclosed: true; readonly value: { readonly localDate: string; readonly timeZone: string } }
    | { readonly disclosed: false };
}

export interface SystemPromptRenderResult {
  readonly text: string;
  readonly environment: EnvironmentDisclosureSnapshot;
}

export interface ProfileModelMenuConstraint {
  readonly source: string;
  readonly defaultAlias?: string;
  readonly aliases: readonly string[];
  readonly profileAliases?: readonly string[];
  readonly identities: readonly string[];
}

export function captureProfileModelMenu<T extends Pick<AgentProfile,
  'name' | 'modelAlias' | 'modelProfiles' | 'restrictModelsToMenu' | 'modelMenuConstraint' | 'allowedModels' | 'denyModels' | 'modelMenuDiagnostics'
>>(profile: T, resolveId: (alias: string) => string | undefined = (alias) => alias): T {
  if (profile.modelMenuConstraint !== undefined) return profile;
  const profileAliases = (profile.modelProfiles ?? []).map((entry) => entry.alias);
  const aliases = [...new Set([
    ...profileAliases,
    ...(profile.modelAlias === undefined ? [] : [profile.modelAlias]),
  ])];
  const resolve = (entries: readonly string[]) => [...new Set(entries.flatMap((alias) => {
    try {
      const identity = resolveId(alias);
      return identity === undefined || identity.trim() === '' ? [] : [identity];
    } catch {
      return [];
    }
  }))];
  const identities = resolve(aliases);
  const allowed = profile.allowedModels === undefined ? undefined : resolve(profile.allowedModels);
  const denied = new Set(resolve(profile.denyModels ?? []));
  const source = profile.restrictModelsToMenu === true
    ? `profile:${profile.name}.restrict_models_to_menu`
    : `profile:${profile.name}.model_menu`;
  const diagnostics = [...(profile.modelMenuDiagnostics ?? [])];
  if (profile.restrictModelsToMenu === true) {
    if (allowed !== undefined && allowed.length === identities.length && allowed.every((id) => identities.includes(id))) {
      diagnostics.push(`${source} and allowed_models declare equivalent hard domains; remove the redundant allowed_models declaration.`);
    }
    if (!identities.some((id) => !denied.has(id) && (allowed === undefined || allowed.includes(id)))) {
      diagnostics.push(`${source} has no effective model candidates after profile hard allow/deny constraints; binding is unavailable.`);
    }
  }
  return {
    ...profile,
    modelMenuConstraint: { source, defaultAlias: profile.modelAlias, aliases, profileAliases, identities },
    modelMenuDiagnostics: diagnostics.length === 0 ? profile.modelMenuDiagnostics : diagnostics,
  };
}

export interface AgentProfile extends AgentModelParameters, AgentModelConstraints {
  readonly recipe?: string;
  readonly recipeOptions?: Readonly<Record<string, boolean>>;
  readonly endpoint?: AdhocEndpointInput;
  readonly restrictModelsToMenu?: boolean;
  readonly modelMenuConstraint?: ProfileModelMenuConstraint;
  readonly effectiveModelAliases?: readonly string[];
  readonly modelMenuDiagnostics?: readonly string[];
  readonly modelConstraintProfiles?: readonly AgentModelProfile[];
  readonly contextStrategy?: ContextStrategy;
  readonly fileDefinition?: import('./agentFileTypes').AgentFileDefinition;
  readonly routeDefinition?: AgentProfileRouteDefinition;
  readonly name: string;
  readonly definitionId?: string;
  readonly routeId?: string;
  readonly description?: string;
  readonly sourcePath?: string;
  readonly shadowedFiles?: readonly string[];
  readonly whenToUse?: string;
  readonly override?: boolean;
  readonly private?: boolean;
  readonly allowParentNotify?: boolean;
  readonly parentSteering?: string;
  readonly permissionMode?: AgentPermissionMode;
  readonly main?: boolean;
  readonly tools?: readonly string[];
  readonly toolsSource?: 'declared' | 'inherited-default' | 'builtin-default';
  readonly toolAllowPolicies?: readonly (readonly string[])[];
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
  readonly configuration?: 'native';
  readonly executor?: string;
  readonly executorOptions?: Readonly<Record<string, string | number | boolean>>;
  readonly executorInstance?: import('@kiki/protocol').ExecutorInstanceChoice;
  readonly executorLaunch?: import('@kiki/protocol').ExecutorLaunchPatch;
  readonly executorPrompt?: ExecutorPrompt;
  readonly allowKikiSubagents?: boolean;
  readonly kikiContext?: readonly ('memory' | 'board' | 'cron' | 'threads' | 'history' | 'hooks')[];
  /** Explicit profile choice for the Kiki MCP lease. Absent inherits the executor default. */
  readonly injectKikiMcp?: boolean;
  readonly modelSelection?: 'static' | 'auto';
  readonly modelAlias?: string;
  readonly thinkingEffort?: string;
  readonly allowedModels?: readonly string[];
  readonly denyModels?: readonly string[];
  readonly allowedEfforts?: readonly string[];
  readonly modelProfiles?: readonly AgentModelProfile[];
  readonly modelPromptLayers?: readonly AgentModelPromptLayer[];
  readonly modelPromptBase?: readonly AgentModelPromptLayer[];
  readonly serviceTier?: ServiceTier;
  readonly requestParams?: RequestParams;
  readonly promptOverrides?: PromptOverrides;
  readonly promptOverrideLayers?: readonly PromptOverrides[];
  readonly systemPromptMode?: AgentSystemPromptMode;
  readonly systemPrompt: (context: AgentProfileContext) => string;
  readonly renderSystemPrompt: (context: AgentProfileContext) => SystemPromptRenderResult;
  readonly summaryPolicy?: AgentProfileSummaryPolicy;
  readonly delegationNotice?: 'auto' | 'off';
}

export type AgentProfileRoutePromptMode = 'inherit' | 'prepend' | 'append' | 'wrap';

export interface AgentProfileRouteDefinition {
  readonly id: string;
  readonly profile: string;
  readonly description: string;
  readonly whenToUse?: string;
  readonly promptMode: AgentProfileRoutePromptMode;
  readonly prompt: string;
  readonly tools?: readonly string[];
  readonly disallowedTools?: readonly string[];
  readonly canSpawnSubagents?: boolean;
  readonly allowedSubagents?: readonly string[];
  readonly preferredSubagents?: readonly string[];
  readonly denySubagents?: readonly string[];
  readonly subagents?: readonly string[];
  readonly modelAlias?: string;
  readonly thinkingEffort?: string;
  readonly serviceTier?: ServiceTier | null;
  readonly requestParams?: RequestParams | null;
  readonly overriddenFields: readonly string[];
  readonly path: string;
}

export interface AgentProfileRouteCatalogEntry {
  readonly id: string;
  readonly profile: string;
  readonly description: string;
  readonly whenToUse?: string;
  readonly modelAlias?: string;
  readonly thinkingEffort?: string;
  readonly overriddenFields: readonly string[];
}

export interface ResolvedAgentProfileRoute extends AgentProfileRouteCatalogEntry {
  readonly effectiveProfile: AgentProfile;
  readonly lockedModelAlias?: string;
  readonly lockedThinkingEffort?: string;
}

export type AgentProfileInput = Omit<AgentProfile, 'systemPrompt' | 'renderSystemPrompt'> &
  (
    | {
        readonly systemPrompt: (context: AgentProfileContext) => string;
        readonly renderSystemPrompt?: (
          context: AgentProfileContext,
        ) => SystemPromptRenderResult;
      }
    | {
        readonly systemPrompt?: (context: AgentProfileContext) => string;
        readonly renderSystemPrompt: (context: AgentProfileContext) => SystemPromptRenderResult;
      }
  );

export function normalizeAgentProfile(input: AgentProfileInput): AgentProfile {
  if (input.renderSystemPrompt !== undefined) {
    const render = input.renderSystemPrompt.bind(input);
    return {
      ...input,
      restrictModelsToMenu: input.restrictModelsToMenu ?? false,
      executor: input.executor ?? 'native',
      executorOptions:
        input.executorOptions === undefined
          ? undefined
          : { ...input.executorOptions },
      renderSystemPrompt: render,
      systemPrompt: (context) => render(context).text,
    };
  }
  if (input.systemPrompt !== undefined) {
    const systemPrompt = input.systemPrompt.bind(input);
    return {
      ...input,
      restrictModelsToMenu: input.restrictModelsToMenu ?? false,
      executor: input.executor ?? 'native',
      executorOptions:
        input.executorOptions === undefined
          ? undefined
          : { ...input.executorOptions },
      systemPrompt,
      renderSystemPrompt: (context) => ({
        text: systemPrompt(context),
        environment: { cwd: context.cwd ?? '', date: { disclosed: false } },
      }),
    };
  }
  throw new Error(
    `Agent profile "${input.name}" must define systemPrompt or renderSystemPrompt.`,
  );
}
