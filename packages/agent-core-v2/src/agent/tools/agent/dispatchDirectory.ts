import { createHash } from 'node:crypto';
import type { AgentCapabilityReasonCode } from '@kiki/protocol';

import type {
  AgentProfile,
  AgentProfileRouteCatalogEntry,
} from '#/app/agentProfileCatalog/agentProfileCatalog';
import {
  evaluateSubagentDispatchDecision,
  type SubagentRecommendationStatus,
} from '#/app/agentProfileCatalog/subagentDispatch';
import type { IConfigService } from '#/app/config/config';
import type { IModelService } from '#/kosong/model/model';
import {
  SUBAGENT_SECTION,
  type SubagentConfig,
} from '#/session/subagent/configSection';
import { projectSubagentModelCatalog } from '#/session/subagent/modelCatalogProjection';

import {
  projectSubagentCapabilities,
  type SubagentCapabilityCatalog,
  type SubagentCapabilityServices,
  type SubagentCapabilityTarget,
} from './subagentCapabilities';
import {
  compactProfileDescriptions,
  compactRouteDescriptions,
  resolveAgentRunAdvertisedModelsLimit,
  resolveAgentRunAdvertisedProfilesLimit,
  resolveAgentRunAdvertisedRoutesLimit,
  resolveAgentRunProfileMenuModelsLimit,
  selectAdvertisedModelAliases,
} from './subagentDescription';

function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function publicModel(alias: string | undefined): string | undefined {
  return alias?.startsWith('adhoc:') ? undefined : alias;
}

const DEFAULT_FIRST_SCREEN_MODELS_CAP = 16;
const DEFAULT_DISPATCH_QUERY_LIMIT = 20;
const MAX_DETAIL_MODEL_ALIASES = 200;

export interface DispatchDirectoryEntry {
  readonly line: string;
  readonly signature: string;
}

export interface DispatchCapabilitiesSummary {
  readonly canSpawnSubagents: boolean;
  readonly canRunInBackground: boolean;
  readonly timeout: string;
  readonly parentNotifyEnabled: boolean;
  readonly dispatchQueryAvailable: boolean;
}

export interface AgentDispatchDirectorySnapshot {
  readonly capabilities: DispatchCapabilitiesSummary;
  readonly capabilitiesSignature: string;
  readonly profiles: ReadonlyMap<string, DispatchDirectoryEntry>;
  readonly availableProfiles?: ReadonlySet<string>;
  readonly availableRoutes?: ReadonlySet<string>;
  readonly omittedProfiles: number;
  readonly routes: ReadonlyMap<string, DispatchDirectoryEntry>;
  readonly omittedRoutes: number;
  readonly modelSummary?: string;
  readonly modelSignature: string;
}

export interface DispatchCatalogQueryInput {
  readonly query?: string;
  readonly profile?: string;
  readonly route?: string;
  readonly limit?: number;
  readonly offset?: number;
}

export interface DispatchCatalogProfileItem {
  readonly profile: string;
  readonly description?: string;
  readonly when_to_use?: string;
  readonly executor: string;
  readonly recommendation_status: SubagentRecommendationStatus;
  readonly dispatch_allowed: boolean;
  readonly defaults_available?: boolean;
  readonly default_model?: string;
  readonly default_effort?: string;
  readonly restrict_models_to_menu: boolean;
  readonly effective_model_aliases?: readonly string[];
  readonly effective_model_aliases_omitted?: number;
  readonly diagnostics?: readonly string[];
  readonly unavailable_reason?: string;
  readonly unavailable_reason_code?: AgentCapabilityReasonCode;
}

export interface DispatchCatalogRouteItem {
  readonly route: string;
  readonly profile: string;
  readonly description?: string;
  readonly when_to_use?: string;
  readonly executor: string;
  readonly recommendation_status: SubagentRecommendationStatus;
  readonly dispatch_allowed: boolean;
  readonly defaults_available?: boolean;
  readonly default_model?: string;
  readonly default_effort?: string;
  readonly allowed_models?: readonly string[];
  readonly allowed_models_omitted?: number;
  readonly unavailable_reason?: string;
  readonly unavailable_reason_code?: AgentCapabilityReasonCode;
}

export interface DispatchCatalogQueryOutput {
  readonly view: 'dispatch';
  readonly caller: {
    readonly can_spawn_subagents: boolean;
    readonly can_run_in_background: boolean;
    readonly timeout: string;
    readonly parent_notify_enabled: boolean;
  };
  readonly profiles: readonly DispatchCatalogProfileItem[];
  readonly routes: readonly DispatchCatalogRouteItem[];
  readonly models: readonly string[];
  readonly models_omitted?: number;
  readonly total_profiles: number;
  readonly total_routes: number;
  readonly omitted_profiles: number;
  readonly omitted_routes: number;
  readonly offset: number;
  readonly limit: number;
  readonly note?: string;
}

export interface DispatchDirectoryProjectionInput {
  readonly dispatchCatalog: SubagentCapabilityCatalog;
  readonly models: IModelService;
  readonly config: IConfigService;
  readonly capabilities: DispatchCapabilitiesSummary;
  readonly capabilityServices?: SubagentCapabilityServices;
}

interface ProjectedCallerView {
  readonly orderedProfiles: readonly AgentProfile[];
  readonly orderedRoutes: readonly (AgentProfileRouteCatalogEntry & { readonly allowedModels: readonly string[] })[];
  readonly aliases: readonly string[];
  readonly profileCapabilities: ReadonlyMap<string, SubagentCapabilityTarget>;
  readonly routeCapabilities: ReadonlyMap<string, SubagentCapabilityTarget>;
}

function projectCallerView(input: DispatchDirectoryProjectionInput): ProjectedCallerView {
  const { dispatchCatalog, models, config, capabilityServices } = input;
  const { catalog, caller, profiles, routes, snapshot } = dispatchCatalog;
  if (!input.capabilities.canSpawnSubagents) return {
    orderedProfiles: [], orderedRoutes: [], aliases: [], profileCapabilities: new Map(), routeCapabilities: new Map(),
  };
  const projected = projectSubagentModelCatalog(
    catalog,
    caller,
    { profiles, routes, snapshot },
    models,
    config,
  );
  const rankProfile = (name: string): number => {
    const status = evaluateSubagentDispatchDecision(catalog, caller, name).recommendationStatus;
    return status === 'preferred' ? 0 : status === 'unconfigured' ? 1 : status === 'allowed_nonpreferred' ? 2 : 3;
  };
  const orderedProfiles = projected.profiles.toSorted((a, b) => rankProfile(a.name) - rankProfile(b.name));
  const orderedRoutes = projected.routes.toSorted((a, b) => rankProfile(a.profile) - rankProfile(b.profile));
  const profileCapabilities = new Map<string, SubagentCapabilityTarget>();
  const routeCapabilities = new Map<string, SubagentCapabilityTarget>();
  if (capabilityServices !== undefined) {
    for (const target of projectSubagentCapabilities(dispatchCatalog, capabilityServices, false)) {
      if (!target.dispatchAllowed) continue;
      if (target.route === undefined) profileCapabilities.set(target.profile, target);
      else routeCapabilities.set(target.route, target);
    }
  }
  return {
    orderedProfiles,
    orderedRoutes,
    aliases: projected.aliases.filter(alias => publicModel(alias) !== undefined),
    profileCapabilities,
    routeCapabilities,
  };
}

function collectPriorityModelAliases(
  models: IModelService,
  config: IConfigService,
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
    const resolved = models.resolveId?.(trimmed) ?? trimmed;
    if (seen.has(resolved)) return;
    seen.add(resolved);
    out.push(resolved);
  };
  add(models.getDefaultModel?.());
  add(config.get<SubagentConfig | undefined>(SUBAGENT_SECTION)?.defaultModel);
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

function formatDefaultSuffix(
  target: SubagentCapabilityTarget | undefined,
  fallbackModel: string | undefined,
  fallbackEffort: string | undefined,
): string {
  if (target !== undefined && !target.defaultsAvailable) {
    const reason = target.unavailableReason ?? 'explicit model_alias and effort required';
    return ` [default unavailable: ${reason}]`;
  }
  const model = publicModel(target === undefined ? fallbackModel : target.modelAlias);
  const effort = target === undefined ? fallbackEffort : target.thinkingEffort;
  const parts = [
    model === undefined ? undefined : `model=${model}`,
    effort === undefined ? undefined : `effort=${effort}`,
  ].filter((part): part is string => part !== undefined);
  return parts.length === 0 ? '' : ` [default: ${parts.join(', ')}]`;
}

function buildProfileEntries(
  profiles: readonly AgentProfile[],
  profileCapabilities: ReadonlyMap<string, SubagentCapabilityTarget>,
  catalog: SubagentCapabilityCatalog['catalog'],
  caller: SubagentCapabilityCatalog['caller'],
): ReadonlyMap<string, DispatchDirectoryEntry> {
  const map = new Map<string, DispatchDirectoryEntry>();
  for (const profile of profiles) {
    const cap = profileCapabilities.get(profile.name);
    const recommendationStatus = cap?.recommendationStatus
      ?? evaluateSubagentDispatchDecision(catalog, caller, profile.name).recommendationStatus;
    const baseLine = compactProfileDescriptions([profile], 1);
    const defaultSuffix = formatDefaultSuffix(cap, profile.modelAlias, profile.thinkingEffort);
    const line = `${baseLine}${defaultSuffix}${recommendationStatus === 'preferred' ? ' [preferred]' : ''}`;
    const signature = fingerprint([line, profile.restrictModelsToMenu ? profile.effectiveModelAliases : undefined]);
    map.set(profile.name, { line, signature });
  }
  return map;
}

function buildRouteEntries(
  routes: readonly (AgentProfileRouteCatalogEntry & { readonly allowedModels: readonly string[] })[],
  routeCapabilities: ReadonlyMap<string, SubagentCapabilityTarget>,
): ReadonlyMap<string, DispatchDirectoryEntry> {
  const map = new Map<string, DispatchDirectoryEntry>();
  for (const route of routes) {
    const cap = routeCapabilities.get(route.id);
    const baseLine = compactRouteDescriptions([route], 1);
    const defaultSuffix = formatDefaultSuffix(cap, route.modelAlias, route.thinkingEffort);
    const line = `${baseLine} (base: ${route.profile})${defaultSuffix}`;
    const signature = fingerprint(line);
    map.set(route.id, { line, signature });
  }
  return map;
}

function formatFirstScreenModels(
  aliases: readonly string[],
  priorityAliases: readonly string[],
  dispatchQueryAvailable: boolean,
): string {
  if (aliases.length === 0) return 'Model aliases available across targets: (none)';
  const envLimit = resolveAgentRunAdvertisedModelsLimit();
  const limit = process.env['KIKI_AGENT_RUN_ADVERTISED_MODELS_LIMIT']?.trim()
    ? envLimit
    : Math.min(envLimit, Math.max(DEFAULT_FIRST_SCREEN_MODELS_CAP, priorityAliases.length));
  const { advertised, omitted } = selectAdvertisedModelAliases(aliases, priorityAliases, limit);
  const hint = dispatchQueryAvailable
    ? 'use AgentList({ view: "dispatch" }) to query more'
    : 'pass an exact configured model_alias';
  const suffix = omitted > 0 ? `, ... and ${omitted} more configured models (${hint})` : '';
  return `Model aliases available across the targets above: ${advertised.join(', ')}${suffix}`;
}

/** Builds a bounded caller-scoped dispatch directory snapshot for AgentRun capability announcements. */
export function buildDispatchDirectorySnapshot(
  input: DispatchDirectoryProjectionInput,
): AgentDispatchDirectorySnapshot {
  const { dispatchCatalog, models, config, capabilities } = input;
  const view = projectCallerView(input);
  const profileLimit = resolveAgentRunAdvertisedProfilesLimit();
  const routeLimit = resolveAgentRunAdvertisedRoutesLimit();
  const advertisedProfiles = view.orderedProfiles.slice(0, profileLimit);
  const advertisedRoutes = view.orderedRoutes.slice(0, routeLimit);
  const profiles = buildProfileEntries(
    advertisedProfiles,
    view.profileCapabilities,
    dispatchCatalog.catalog,
    dispatchCatalog.caller,
  );
  const routes = buildRouteEntries(advertisedRoutes, view.routeCapabilities);
  const omittedProfiles = Math.max(0, view.orderedProfiles.length - advertisedProfiles.length);
  const omittedRoutes = Math.max(0, view.orderedRoutes.length - advertisedRoutes.length);
  const priorityAliases = collectPriorityModelAliases(
    models,
    config,
    dispatchCatalog.caller.modelAlias,
    advertisedProfiles,
    advertisedRoutes,
  );
  const modelSummary = capabilities.canSpawnSubagents
    ? formatFirstScreenModels(view.aliases, priorityAliases, capabilities.dispatchQueryAvailable)
    : undefined;
  const capabilitiesSignature = JSON.stringify(capabilities);
  const modelSignature = fingerprint({
    summary: modelSummary,
    totalAliases: view.aliases.length,
    aliases: view.aliases,
  });
  return {
    capabilities,
    capabilitiesSignature,
    availableProfiles: omittedProfiles ? new Set(view.orderedProfiles.map(profile => profile.name)) : undefined,
    availableRoutes: omittedRoutes ? new Set(view.orderedRoutes.map(route => route.id)) : undefined,
    profiles,
    omittedProfiles,
    routes,
    omittedRoutes,
    modelSummary,
    modelSignature,
  };
}

/** Queries the caller-scoped dispatch catalog on demand without exposing raw profiles, config, or credentials. */
export function queryDispatchDirectory(
  input: DispatchDirectoryProjectionInput,
  queryInput: DispatchCatalogQueryInput,
): DispatchCatalogQueryOutput {
  const limit = Math.max(1, Math.min(200, queryInput.limit ?? DEFAULT_DISPATCH_QUERY_LIMIT));
  const offset = Math.max(0, queryInput.offset ?? 0);
  const callerSummary = {
    can_spawn_subagents: input.capabilities.canSpawnSubagents,
    can_run_in_background: input.capabilities.canRunInBackground,
    timeout: input.capabilities.timeout,
    parent_notify_enabled: input.capabilities.parentNotifyEnabled,
  };
  if (!input.capabilities.canSpawnSubagents) {
    return {
      view: 'dispatch',
      caller: callerSummary,
      profiles: [],
      routes: [],
      models: [],
      total_profiles: 0,
      total_routes: 0,
      omitted_profiles: 0,
      omitted_routes: 0,
      offset,
      limit,
      note: 'This profile cannot create new subagents (can_spawn_subagents: false). Existing children may still be resumed.',
    };
  }
  const view = projectCallerView(input);
  const exactProfile = queryInput.profile?.trim();
  const exactRoute = queryInput.route?.trim();
  const textQuery = queryInput.query?.trim().toLowerCase() ?? '';
  const detailMenuCap = exactProfile !== undefined || exactRoute !== undefined ? MAX_DETAIL_MODEL_ALIASES : resolveAgentRunProfileMenuModelsLimit();

  const allProfiles: DispatchCatalogProfileItem[] = view.orderedProfiles
    .filter((profile) => {
      if (exactRoute !== undefined) return false;
      if (exactProfile !== undefined) return profile.name === exactProfile;
      if (textQuery === '') return true;
      const cap = view.profileCapabilities.get(profile.name);
      return matchesDispatchQuery(textQuery, [
        profile.name,
        profile.description,
        profile.whenToUse,
        profile.executor ?? 'native',
        publicModel(cap === undefined ? profile.modelAlias : cap.modelAlias),
        ...(profile.effectiveModelAliases ?? []),
      ]);
    })
    .map((profile) => {
      const cap = view.profileCapabilities.get(profile.name);
      const decision = evaluateSubagentDispatchDecision(
        input.dispatchCatalog.catalog,
        input.dispatchCatalog.caller,
        profile.name,
      );
      const rawAliases = (profile.effectiveModelAliases ?? []).filter(alias => publicModel(alias) !== undefined);
      const shownAliases = rawAliases.slice(0, detailMenuCap);
      const omittedAliases = Math.max(0, rawAliases.length - shownAliases.length);
      return {
        profile: profile.name,
        description: profile.description,
        when_to_use: profile.whenToUse,
        executor: cap?.executor ?? profile.executor ?? 'native',
        recommendation_status: cap?.recommendationStatus ?? decision.recommendationStatus,
        dispatch_allowed: cap?.dispatchAllowed ?? decision.allowed,
        defaults_available: cap?.defaultsAvailable,
        default_model: publicModel(cap === undefined ? profile.modelAlias : cap.modelAlias),
        default_effort: cap === undefined ? profile.thinkingEffort : cap.thinkingEffort,
        restrict_models_to_menu: profile.restrictModelsToMenu === true,
        effective_model_aliases: shownAliases.length > 0 ? shownAliases : undefined,
        effective_model_aliases_omitted: omittedAliases > 0 ? omittedAliases : undefined,
        diagnostics: profile.modelMenuDiagnostics !== undefined && profile.modelMenuDiagnostics.length > 0
          ? [...profile.modelMenuDiagnostics]
          : undefined,
        unavailable_reason: cap?.unavailableReason,
        unavailable_reason_code: cap?.unavailableReasonCode,
      };
    });

  const allRoutes: DispatchCatalogRouteItem[] = view.orderedRoutes
    .filter((route) => {
      if (exactRoute !== undefined) return route.id === exactRoute;
      if (exactProfile !== undefined) return route.profile === exactProfile;
      if (textQuery === '') return true;
      const cap = view.routeCapabilities.get(route.id);
      return matchesDispatchQuery(textQuery, [
        route.id,
        route.profile,
        route.description,
        route.whenToUse,
        publicModel(cap === undefined ? route.modelAlias : cap.modelAlias),
        ...route.allowedModels,
      ]);
    })
    .map((route) => {
      const cap = view.routeCapabilities.get(route.id);
      const decision = evaluateSubagentDispatchDecision(
        input.dispatchCatalog.catalog,
        input.dispatchCatalog.caller,
        route.profile,
        { selectionKind: 'route' },
      );
      const shownModels = route.allowedModels.filter(alias => publicModel(alias) !== undefined).slice(0, detailMenuCap);
      const omittedModels = Math.max(0, route.allowedModels.length - shownModels.length);
      return {
        route: route.id,
        profile: route.profile,
        description: route.description,
        when_to_use: route.whenToUse,
        executor: cap?.executor ?? 'native',
        recommendation_status: cap?.recommendationStatus ?? decision.recommendationStatus,
        dispatch_allowed: cap?.dispatchAllowed ?? decision.allowed,
        defaults_available: cap?.defaultsAvailable,
        default_model: publicModel(cap === undefined ? route.modelAlias : cap.modelAlias),
        default_effort: cap === undefined ? route.thinkingEffort : cap.thinkingEffort,
        allowed_models: shownModels.length > 0 ? shownModels : undefined,
        allowed_models_omitted: omittedModels > 0 ? omittedModels : undefined,
        unavailable_reason: cap?.unavailableReason,
        unavailable_reason_code: cap?.unavailableReasonCode,
      };
    });

  const pagedProfiles = allProfiles.slice(offset, offset + limit);
  const pagedRoutes = allRoutes.slice(offset, offset + limit);
  const filteredModels = exactProfile !== undefined || exactRoute !== undefined
    ? [...new Set([
        ...view.orderedProfiles.filter(profile => exactRoute === undefined && profile.name === exactProfile).flatMap(profile => profile.effectiveModelAliases ?? []),
        ...view.orderedRoutes.filter(route => exactRoute !== undefined ? route.id === exactRoute : route.profile === exactProfile).flatMap(route => route.allowedModels),
      ])]
    : textQuery === ''
      ? view.aliases
      : view.aliases.filter((alias) => alias.toLowerCase().includes(textQuery));
  const pagedModels = filteredModels.filter(alias => publicModel(alias) !== undefined).slice(offset, offset + limit);
  const modelsOmitted = Math.max(0, filteredModels.length - offset - pagedModels.length);

  return {
    view: 'dispatch',
    caller: callerSummary,
    profiles: pagedProfiles,
    routes: pagedRoutes,
    models: pagedModels,
    models_omitted: modelsOmitted > 0 ? modelsOmitted : undefined,
    total_profiles: allProfiles.length,
    total_routes: allRoutes.length,
    omitted_profiles: Math.max(0, allProfiles.length - (offset + pagedProfiles.length)),
    omitted_routes: Math.max(0, allRoutes.length - (offset + pagedRoutes.length)),
    offset,
    limit,
  };
}

function matchesDispatchQuery(query: string, fields: readonly (string | undefined)[]): boolean {
  return fields.some((field) => field !== undefined && field.toLowerCase().includes(query));
}
