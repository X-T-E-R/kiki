/* oxlint-disable typescript-eslint/no-unsafe-declaration-merging, eslint-plugin-import/namespace -- Event2 class+payload-interface declaration merging is the sanctioned event-declaration idiom. */
import { castDraft, nothing, original } from 'immer';
import { z } from 'zod';
import { boundEndpointSchema, executionBindingSchema, executorLaunchSchema, type ExecutionBinding, type ExecutorLaunch, type ModelBinding } from '@kiki/protocol';

import type { BindingAdvisory } from '@kiki/agent-profiles/bindingAdvisory';
import { upgradePersistedSubagentPermissions } from '@kiki/agent-profiles/persistedSubagentPermissions';

import type { EnvironmentDisclosureSnapshot } from '#/app/agentProfileCatalog/agentProfileCatalog';
import type { SpawnConstraints, SubagentLease } from '#/app/agentProfileCatalog/subagentLease';
import { Event2 } from '#/app/event/event2';
import type { RequestParams } from '@kiki/agent-profiles/agentProfile';
import type { ServiceTier, ThinkingEffort } from '#/kosong/contract/provider';
import { defineState } from '#/state/state';
import { AgentModelSwitch } from '#/agent/modelSwitch/modelSwitchEvent';
import { TOOL_GROUP_ID_SCHEMA, type ToolGroupId } from '@kiki/agent-profiles/toolGroups';

import { ProfileError, ProfileErrors } from './profile';

const ServiceTierSchema = z.enum(['auto', 'default', 'flex', 'priority']);
const RequestParamsSchema = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.boolean()]),
);
const ExecutorOptionsSchema = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.boolean()]),
);

export type ProfileModelBindingEffortSource = 'explicit' | 'target' | 'default';

export type ProfileModelBinding =
  | {
      readonly kind: 'alias';
      readonly ref: string;
      readonly revision?: string;
      readonly requestedEffort?: string | null;
      readonly effortSource?: ProfileModelBindingEffortSource;
    }
  | {
      readonly kind: 'concrete';
      readonly ref: string;
    };

export const profileModelBindingSchema = z.union([
  z.object({
    kind: z.literal('alias'),
    ref: z.string().min(1),
    revision: z.string().min(1).optional(),
    requestedEffort: z.string().nullable().optional(),
    effortSource: z.enum(['explicit', 'target', 'default']).optional(),
  }).readonly(),
  z.object({
    kind: z.literal('concrete'),
    ref: z.string().min(1),
  }).readonly(),
]);

/** Converts internal camelCase model binding state to the REST snake_case wire shape. */
export function profileModelBindingToWire(binding: ProfileModelBinding | undefined): ModelBinding | undefined {
  if (binding === undefined) return undefined;
  if (binding.kind === 'concrete') {
    return { kind: 'concrete', ref: binding.ref };
  }
  return {
    kind: 'alias',
    ref: binding.ref,
    ...(binding.revision !== undefined ? { revision: binding.revision } : {}),
    ...(binding.requestedEffort !== undefined ? { requested_effort: binding.requestedEffort } : {}),
    ...(binding.effortSource !== undefined ? { effort_source: binding.effortSource } : {}),
  };
}

export interface ProfileModelState {
  readonly endpoint?: import('@kiki/protocol').BoundEndpoint;
  readonly driver?: 'external';
  readonly toolOverride?: import('./profile').ToolBindingOverride;
  readonly memoryReadContext?: import('#/app/memory/memorySnapshot').MemoryPersonaContext;
  readonly personaId?: string;
  readonly personaRevision?: string;
  readonly personaOverrides?: import('./profile').ProfileData['personaOverrides'];
  readonly persona?: import('@kiki/agent-profiles/personaFile').PersonaSnapshot;
  readonly roomPrompt?: string;
  readonly modelAlias?: string;
  readonly modelBinding?: ProfileModelBinding;
  readonly profileName?: string;
  readonly profileDefinitionId?: string;
  readonly routeId?: string;
  readonly lockedModelAlias?: string;
  readonly lockedThinkingEffort?: string;
  readonly thinkingEffortExplicit?: boolean;
  readonly executionRestriction?: import('./executionRestriction').ExecutionRestriction;
  readonly allowParentNotify?: boolean;
  readonly execution?: ExecutionBinding;
  readonly executorId?: string;
  readonly executorProtocol?: string;
  readonly executorOptions?: Readonly<Record<string, string | number | boolean>>;
  readonly executorPrompt?: import('@kiki/agent-profiles/executorPrompt').ExecutorPrompt;
  readonly allowKikiSubagents?: boolean;
  readonly injectKikiMcp?: boolean;
  readonly kikiContext?: import('@kiki/agent-profiles/agentProfile').AgentProfile['kikiContext'];
  readonly executorDescriptorRevision?: string;
  readonly executorLaunch?: ExecutorLaunch;
  readonly thinkingLevel: string;
  readonly thinkingEffortAdjusted?: boolean;
  readonly bindingAdvisories?: readonly BindingAdvisory[];
  readonly serviceTier?: ServiceTier;
  readonly requestParams?: RequestParams;
  readonly systemPrompt: string;
  readonly environmentDisclosure?: EnvironmentDisclosureSnapshot;
  readonly renderGeneration: number;
  readonly agentsMdPaths?: readonly string[];
  readonly disallowedTools?: readonly string[];
  readonly disabledToolGroups?: readonly ToolGroupId[];
  readonly subagentPolicy?: import('#/app/agentProfileCatalog/agentProfileCatalog').AgentSubagentPolicy;
  readonly subagentDeclaration?: import('#/app/agentProfileCatalog/agentProfileCatalog').SubagentDeclaration;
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
  readonly toolAllowPolicies?: readonly (readonly string[])[];
}

const personaOverridesSchema = z.object({ profile: z.string().optional(), model: z.string().optional(), thinking: z.string().optional() }).readonly();

const toolOverrideSchema = z.object({ tools: z.array(z.string()).readonly().optional(), disallowedTools: z.array(z.string()).readonly().optional() }).readonly();
const memoryReadContextSchema = z.object({ id: z.string(), shared: z.array(z.enum(['global', 'workspace'])).readonly().optional() }).readonly();

const profileBindSchema = z.object({
  endpoint: boundEndpointSchema.optional(),
  driver: z.literal('external').optional(),
  execution: executionBindingSchema.optional(),
  toolOverride: toolOverrideSchema.optional(),
  memoryReadContext: memoryReadContextSchema.optional(),
  personaOverrides: personaOverridesSchema.optional(),
  personaId: z.string().optional(),
  personaRevision: z.string().optional(),
  persona: z.custom<import('@kiki/agent-profiles/personaFile').PersonaSnapshot>().optional(),
  roomPrompt: z.string().optional(),
  modelAlias: z.string().optional(),
  modelBinding: profileModelBindingSchema.optional(),
  profileName: z.string().optional(),
  profileDefinitionId: z.string().optional(),
  routeId: z.string().optional(),
  lockedModelAlias: z.string().optional(),
  lockedThinkingEffort: z.string().optional(),
  thinkingEffortExplicit: z.boolean().optional(),
  executionRestriction: z.literal('research-readonly').optional(),
  allowParentNotify: z.boolean().optional(),
  executorId: z.string().optional(),
  executorProtocol: z.string().optional(),
  executorOptions: ExecutorOptionsSchema.readonly().optional(),
  executorPrompt: z.custom<import('@kiki/agent-profiles/executorPrompt').ExecutorPrompt>().optional(),
  allowKikiSubagents: z.boolean().optional(),
  injectKikiMcp: z.boolean().optional(),
  kikiContext: z.array(z.enum(['memory', 'board', 'cron', 'threads', 'history', 'hooks'])).readonly().optional(),
  executorDescriptorRevision: z.string().optional(),
  executorLaunch: executorLaunchSchema.optional(),
  thinkingEffort: z.custom<ThinkingEffort>(),
  thinkingEffortAdjusted: z.boolean().optional(),
  bindingAdvisories: z.array(z.custom<BindingAdvisory>()).readonly().optional(),
  serviceTier: ServiceTierSchema.optional(),
  requestParams: RequestParamsSchema.readonly().optional(),
  systemPrompt: z.string(),
  environmentDisclosure: z.custom<EnvironmentDisclosureSnapshot>().optional(),
  renderGeneration: z.number().optional(),
  agentsMdPaths: z.array(z.string()).readonly().optional(),
  activeToolNames: z.array(z.string()).readonly().optional(),
  toolAllowPolicies: z.array(z.array(z.string()).readonly()).readonly().optional(),
  disallowedTools: z.array(z.string()).readonly(),
  disabledToolGroups: z.array(TOOL_GROUP_ID_SCHEMA).readonly().optional(),
  subagentPolicy: z.enum(['advisory', 'strict']).optional(),
  subagentDeclaration: z.custom<import('#/app/agentProfileCatalog/agentProfileCatalog').SubagentDeclaration>().optional(),
  canSpawnSubagents: z.boolean().optional(),
  allowedSubagents: z.array(z.string()).readonly().optional(),
  preferredSubagents: z.array(z.string()).readonly().optional(),
  denySubagents: z.array(z.string()).readonly().optional(),
  subagents: z.array(z.string()).readonly().optional(),
  subagentLeases: z.custom<Readonly<Record<string, SubagentLease>>>().optional(),
  dispatchDecision: z.custom<import('#/app/agentProfileCatalog/subagentDispatch').SubagentDispatchDecision>().optional(),
  spawnPolicy: z.custom<SpawnConstraints>().optional(),
  appliedLease: z.custom<SubagentLease>().optional(),
  boundProfile: z.custom<import('./boundProfile').BoundProfile>().optional(),
}).transform(upgradePersistedSubagentPermissions);

export type ProfileBindPayload = z.infer<typeof profileBindSchema>;

export class ProfileBind extends Event2<ProfileBindPayload> {
  static override readonly type = 'profile.bind';
  static override readonly durable = true;
  static override readonly schema = profileBindSchema;
}
export interface ProfileBind extends ProfileBindPayload {}

const configUpdateSchema = z.object({
  endpoint: boundEndpointSchema.nullable().optional(),
  execution: executionBindingSchema.optional(),
  executorId: z.string().optional(),
  executorProtocol: z.string().optional(),
  executorOptions: ExecutorOptionsSchema.readonly().nullable().optional(),
  executorDescriptorRevision: z.string().optional(),
  executorLaunch: executorLaunchSchema.nullable().optional(),
  toolOverride: toolOverrideSchema.optional(),
  personaOverrides: personaOverridesSchema.optional(),
  promptBase: z.custom<import('./boundProfile').BoundPromptBase>().optional(),
  modelAlias: z.string().optional(),
  modelBinding: profileModelBindingSchema.nullable().optional(),
  profileName: z.string().optional(),
  thinkingEffort: z.custom<ThinkingEffort>().optional(),
  thinkingLevel: z.custom<ThinkingEffort>().optional(),
  thinkingEffortExplicit: z.boolean().optional(),
  thinkingEffortAdjusted: z.boolean().optional(),
  bindingAdvisories: z.array(z.custom<BindingAdvisory>()).readonly().optional(),
  allowParentNotify: z.boolean().optional(),
  systemPrompt: z.string().optional(),
  environmentDisclosure: z.custom<EnvironmentDisclosureSnapshot>().optional(),
  renderGeneration: z.number().optional(),
  agentsMdPaths: z.array(z.string()).readonly().optional(),
  disallowedTools: z.array(z.string()).readonly().optional(),
  disabledToolGroups: z.array(TOOL_GROUP_ID_SCHEMA).readonly().optional(),
});

export type ConfigUpdatePayload = z.infer<typeof configUpdateSchema>;

export class ConfigUpdate extends Event2<ConfigUpdatePayload> {
  static override readonly type = 'config.update';
  static override readonly durable = true;
  static override readonly schema = configUpdateSchema;
}
export interface ConfigUpdate extends ConfigUpdatePayload {}

const toolsSetActiveToolsSchema = z.object({ names: z.array(z.string()).readonly() });

export class ToolsSetActiveTools extends Event2<z.infer<typeof toolsSetActiveToolsSchema>> {
  static override readonly type = 'tools.set_active_tools';
  static override readonly durable = true;
  static override readonly schema = toolsSetActiveToolsSchema;
}
export interface ToolsSetActiveTools extends z.infer<typeof toolsSetActiveToolsSchema> {}

const toolsPolicyRefreshedSchema = z.object({
  definitionId: z.string().min(1),
  revision: z.string().min(1),
  names: z.array(z.string()).readonly().optional(),
  source: z.enum(['declared', 'inherited-default', 'builtin-default']),
  disallowedTools: z.array(z.string()).readonly(),
  toolAllowPolicies: z.array(z.array(z.string()).readonly()).readonly(),
  disabledToolGroups: z.array(TOOL_GROUP_ID_SCHEMA).readonly(),
});

export class ToolsPolicyRefreshed extends Event2<z.infer<typeof toolsPolicyRefreshedSchema>> {
  static override readonly type = 'tools.policy_refreshed';
  static override readonly durable = true;
  static override readonly schema = toolsPolicyRefreshedSchema;
}
export interface ToolsPolicyRefreshed extends z.infer<typeof toolsPolicyRefreshedSchema> {}

const toolsResetActiveToolsSchema = z.object({});

export class ToolsResetActiveTools extends Event2<z.infer<typeof toolsResetActiveToolsSchema>> {
  static override readonly type = 'tools.reset_active_tools';
  static override readonly durable = true;
  static override readonly schema = toolsResetActiveToolsSchema;
}
export interface ToolsResetActiveTools extends z.infer<typeof toolsResetActiveToolsSchema> {}

export interface WarningIssuedPayload {
  readonly message: string;
  readonly code?: string;
  readonly advisory?: BindingAdvisory;
}

export class WarningIssued extends Event2<WarningIssuedPayload> {
  static override readonly type = 'warning';
  static override readonly observable = true;
}
export interface WarningIssued extends WarningIssuedPayload {}

export function foldProfileBind(
  s: ProfileModelState,
  e: ProfileBindPayload,
): ProfileModelState {
  return {
    endpoint: e.endpoint,
    driver: e.driver,
    toolOverride: e.toolOverride,
    memoryReadContext: e.memoryReadContext,
    personaId: e.personaId,
    personaRevision: e.personaRevision,
    personaOverrides: e.personaOverrides,
    persona: e.persona,
    roomPrompt: e.roomPrompt,
    execution: e.execution,
    modelAlias: e.driver === 'external' ? undefined : e.execution === undefined ? e.modelAlias ?? s.modelAlias : e.modelAlias,
    modelBinding: e.driver === 'external' ? undefined : e.modelBinding ?? (e.execution === undefined ? s.modelBinding : undefined),
    profileName: e.execution === undefined ? e.profileName ?? s.profileName : e.profileName,
    profileDefinitionId: e.profileDefinitionId,
    routeId: e.routeId,
    lockedModelAlias: e.lockedModelAlias,
    lockedThinkingEffort: e.lockedThinkingEffort,
    thinkingEffortExplicit: e.thinkingEffortExplicit,
    executionRestriction: s.executionRestriction ?? e.executionRestriction,
    allowParentNotify: e.allowParentNotify ?? s.allowParentNotify,
    executorId: e.executorId,
    executorProtocol: e.executorProtocol,
    executorOptions: e.executorOptions,
    executorPrompt: e.executorPrompt,
    allowKikiSubagents: e.allowKikiSubagents,
    injectKikiMcp: e.injectKikiMcp,
    kikiContext: e.kikiContext,
    executorDescriptorRevision: e.executorDescriptorRevision,
    executorLaunch: e.executorLaunch,
    thinkingLevel: e.thinkingEffort,
    thinkingEffortAdjusted: e.thinkingEffortAdjusted ?? false,
    bindingAdvisories: e.bindingAdvisories ?? [],
    serviceTier: e.serviceTier,
    requestParams: e.requestParams,
    systemPrompt: e.systemPrompt,
    environmentDisclosure: e.environmentDisclosure,
    renderGeneration: e.renderGeneration ?? s.renderGeneration + 1,
    agentsMdPaths: e.agentsMdPaths ?? s.agentsMdPaths,
    disallowedTools: e.disallowedTools,
    disabledToolGroups: e.disabledToolGroups,
    canSpawnSubagents: e.canSpawnSubagents,
    allowedSubagents: e.allowedSubagents,
    preferredSubagents: e.preferredSubagents,
    denySubagents: e.denySubagents,
    subagentLeases: e.subagentLeases,
    dispatchDecision: e.dispatchDecision,
    spawnPolicy: e.spawnPolicy,
    appliedLease: e.appliedLease,
    boundProfile: e.boundProfile,
    toolAllowPolicies: e.toolAllowPolicies,
  };
}

export function foldProfileActiveToolsBind(
  _s: ActiveToolsState,
  e: Pick<ProfileBindPayload, 'activeToolNames'>,
): ActiveToolsState {
  return e.activeToolNames;
}

export const profileKey = defineState(
  'profile',
  (): ProfileModelState => ({
    thinkingLevel: 'off',
    thinkingEffortAdjusted: false,
    systemPrompt: '',
    renderGeneration: 0,
  }),
).replayable({ schema: z.custom<ProfileModelState>() })
  .on(ProfileBind, (s, e) => foldProfileBind(s, e))
  .on(ConfigUpdate, applyConfigUpdate)
  .on(ToolsSetActiveTools, (s, e) => {
    if (s.boundProfile !== undefined) s.boundProfile = { ...s.boundProfile, tools: castDraft(e.names), toolsSource: 'declared' };
  })
  .on(ToolsResetActiveTools, (s) => {
    if (s.boundProfile !== undefined) s.boundProfile = { ...s.boundProfile, tools: undefined, toolsSource: 'declared' };
  })
  .on(ToolsPolicyRefreshed, (s, e) => {
    if (s.profileDefinitionId !== e.definitionId || s.boundProfile === undefined) return;
    s.disallowedTools = castDraft(e.disallowedTools);
    s.toolAllowPolicies = castDraft(e.toolAllowPolicies);
    s.disabledToolGroups = castDraft(e.disabledToolGroups);
    s.boundProfile = { ...s.boundProfile, tools: castDraft(e.names), toolsSource: e.source,
      disallowedTools: castDraft(e.disallowedTools), toolAllowPolicies: castDraft(e.toolAllowPolicies),
      disabledToolGroups: castDraft(e.disabledToolGroups) };
  })
  .on(AgentModelSwitch, (s, e) => applyConfigUpdate(s, e.config));

function applyConfigUpdate(s: import('immer').Draft<ProfileModelState>, e: ConfigUpdatePayload): void {
    if (e.execution !== undefined) s.execution = castDraft(e.execution);
    if (e.executorId !== undefined) s.executorId = e.executorId;
    if (e.executorProtocol !== undefined) s.executorProtocol = e.executorProtocol;
    if (e.executorOptions !== undefined) s.executorOptions = e.executorOptions === null ? undefined : castDraft(e.executorOptions);
    if (e.executorDescriptorRevision !== undefined) s.executorDescriptorRevision = e.executorDescriptorRevision;
    if (e.executorLaunch !== undefined) s.executorLaunch = e.executorLaunch === null ? undefined : castDraft(e.executorLaunch);
    if (e.toolOverride !== undefined) s.toolOverride = castDraft(e.toolOverride);
    if (e.personaOverrides !== undefined) s.personaOverrides = e.personaOverrides;
    if (e.promptBase !== undefined && s.boundProfile !== undefined) s.boundProfile = { ...s.boundProfile, promptBase: castDraft(e.promptBase), promptContextPending: undefined };
    if (e.modelAlias !== undefined && e.modelAlias !== s.modelAlias) {
      s.modelAlias = e.modelAlias;
      s.endpoint = undefined;
      if (s.boundProfile !== undefined) s.boundProfile.endpoint = undefined;
    }
    if (e.modelBinding !== undefined) {
      s.modelBinding = e.modelBinding === null ? undefined : castDraft(e.modelBinding);
    }
    if (e.endpoint !== undefined) {
      s.endpoint = e.endpoint === null ? undefined : castDraft(e.endpoint);
      if (s.boundProfile !== undefined) s.boundProfile.endpoint = s.endpoint;
    }
    if (e.profileName !== undefined && e.profileName !== s.profileName) {
      s.profileName = e.profileName;
    }
    const thinkingLevel = configUpdateThinkingLevel(e);
    if (thinkingLevel !== undefined && thinkingLevel !== s.thinkingLevel) {
      s.thinkingLevel = thinkingLevel;
    }
    if (e.thinkingEffortExplicit !== undefined) {
      s.thinkingEffortExplicit = e.thinkingEffortExplicit;
    }
    if (e.thinkingEffortAdjusted !== undefined) {
      s.thinkingEffortAdjusted = e.thinkingEffortAdjusted;
    }
    if (e.bindingAdvisories !== undefined) {
      s.bindingAdvisories = structuredClone(e.bindingAdvisories) as typeof s.bindingAdvisories;
    }
    if (e.allowParentNotify !== undefined) {
      s.allowParentNotify = e.allowParentNotify;
    }
    if (
      e.systemPrompt !== undefined &&
      (e.systemPrompt !== s.systemPrompt ||
        e.environmentDisclosure !== undefined ||
        e.renderGeneration !== undefined)
    ) {
      s.systemPrompt = e.systemPrompt;
      s.environmentDisclosure = e.environmentDisclosure;
      s.renderGeneration = e.renderGeneration ?? s.renderGeneration + 1;
    }
    if (e.agentsMdPaths !== undefined && !stringArrayEqual(e.agentsMdPaths, s.agentsMdPaths)) {
      s.agentsMdPaths = e.agentsMdPaths as string[];
    }
    if (
      e.disallowedTools !== undefined &&
      !stringArrayEqual(e.disallowedTools, s.disallowedTools)
    ) {
      s.disallowedTools = e.disallowedTools as string[];
    }
    if (
      e.disabledToolGroups !== undefined &&
      !stringArrayEqual(e.disabledToolGroups, s.disabledToolGroups)
    ) {
      s.disabledToolGroups = e.disabledToolGroups as ToolGroupId[];
    }
}

function stringArrayEqual(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function configUpdateThinkingLevel(e: ConfigUpdatePayload): ThinkingEffort | undefined {
  if (e.thinkingEffort !== undefined && e.thinkingLevel !== undefined) {
    if (e.thinkingEffort !== e.thinkingLevel) {
      throw new ProfileError(
        ProfileErrors.codes.THINKING_ALIAS_CONFLICT,
        `config.update has conflicting thinkingEffort (${e.thinkingEffort}) and legacy thinkingLevel (${e.thinkingLevel})`,
        {
          type: 'config.update',
          thinkingEffort: e.thinkingEffort,
          thinkingLevel: e.thinkingLevel,
        },
      );
    }
    return e.thinkingEffort;
  }
  if (e.thinkingEffort !== undefined) return e.thinkingEffort;
  return e.thinkingLevel;
}

export type ActiveToolsState = readonly string[] | undefined;

export const profileActiveToolsKey = defineState(
  'profile.activeTools',
  (): ActiveToolsState => undefined,
).replayable({ schema: z.custom<ActiveToolsState>() })
  .on(ToolsSetActiveTools, (s, e) => {
    if (s !== undefined && e.names === original(s)) return;
    return e.names;
  })
  .on(ToolsResetActiveTools, (s) => {
    if (s === undefined) return;
    return nothing as unknown as ActiveToolsState;
  })
  .on(ToolsPolicyRefreshed, (_s, e) => e.names === undefined ? nothing as unknown as ActiveToolsState : e.names)
  .on(ProfileBind, (s, e) => {
    const next = foldProfileActiveToolsBind(s, e);
    return next === undefined && s !== undefined
      ? (nothing as unknown as ActiveToolsState)
      : next;
  });
