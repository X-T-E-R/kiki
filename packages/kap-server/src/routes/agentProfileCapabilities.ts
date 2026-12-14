import {
  IAgentExecutorRegistry,
  IAtomicDocumentStore,
  IAgentLifecycleService,
  IAgentProfileService,
  IAgentProfileRegistry,
  IAgentStateService,
  IAgentToolPolicyService,
  IConfigService,
  IBootstrapService,
  IHostFileSystem,
  IHostEnvironment,
  IInstantiationService,
  ILogService,
  IMcpRegistryService,
  IModelCatalog,
  IModelService,
  IProtocolAdapterRegistry,
  ISessionAgentProfileCatalog,
  ISessionAgentProfileCatalogSeed,
  ISessionContext,
  ISessionIndex,
  ISessionManager,
  ISessionMetadata,
  ISessionToolPolicy,
  ISubagentTool,
  IWorkspaceInstanceManager,
  IWorkspaceService,
  readPersistedSessionMcpToolPredicate,
  readUnstartedSessionMcpToolPredicate,
  ServiceCollection,
  SessionAgentProfileCatalogService,
  type Scope,
  type SessionMeta,
} from '@kiki/agent-core-v2';
import { projectSubagentCapabilities, type SubagentCapabilityCatalog } from '@kiki/agent-core-v2/agent/tools/agent/subagentCapabilities';
import { isToolActiveComposed, type GlobalToolsPolicy } from '@kiki/agent-core-v2/agent/toolPolicy/evaluate';
import { ISessionDispatchService } from '@kiki/agent-core-v2/session/dispatch/dispatch';
import { evaluateDispatchAdmission } from '@kiki/agent-core-v2/session/dispatch/launchPolicy';
import { subagentParentAgentId } from '@kiki/agent-core-v2/session/agentLifecycle/subagentMetadata';
import { resolveDelegationPosition } from '@kiki/agent-core-v2/agent/profile/delegationContext';
import type { AgentCapabilitiesQuery, AgentCapabilitiesProducerResponse, AgentPanelMetrics } from '@kiki/protocol';
import {
  livePanelCapabilities,
  panelSkills,
  projectBindingAdvisories,
  READ_ONLY_DISPLAY_TOOL_NAMES,
  resolvePanelProfile,
  snapshotPanelCapabilities,
} from './agentPanelCapabilities';
import { readAgentPanelMetrics, readPersistedAgentPanelMetrics } from './agentPanelMetrics';
import { PERSISTED_AGENT_PROFILE_INLINE_BYTE_BUDGET, readPersistedAgentProfileSnapshot, type PersistedAgentProfileSnapshot } from './agentProfileSnapshot';
import { projectAgentModelMenu } from './agentModelMenu';
import { readExecutorAuth } from './executorAuth';
import { IModelPricingService } from '../pricing/modelPricingService';
import { readColdSessionMeta } from '../services/snapshot/coldSessionMeta';
import { ISessionSkillCatalog } from '@kiki/agent-core-v2/session/sessionSkillCatalog/skillCatalog';
import { ISessionToolPolicyGate } from '@kiki/agent-core-v2/session/sessionToolPolicyGate/sessionToolPolicyGate';
import { getAgentToolContributions } from '@kiki/agent-core-v2/agent/toolRegistry/toolContribution';
import { toolGroupForName } from '@kiki/agent-core-v2/agent/toolRegistry/toolGroups';
import { panelAccountingKey } from '@kiki/agent-core-v2/agent/usage/panelAccounting';
import { checkPromptFiles } from '@kiki/agent-core-v2/agent/profile/promptFileChecks';
import { PROMPT_SECTION, type PromptConfig } from '@kiki/agent-core-v2/app/prompt/configSection';
import { createUnscopedAgentProfileCatalog } from '@kiki/agent-core-v2/workspace/workspaceAgentProfileLoader/unscopedAgentProfileCatalog';

export async function acquireDraftProfileCatalog(
  core: Scope,
  query: { workspace_id?: string; cwd?: string },
  allowUnregisteredLocal = true,
) {
  if (query.workspace_id !== undefined) return acquireWorkspaceProfileCatalog(core, query);
  const preview = await acquireDirectoryProfileCatalog(core, query.cwd!, true, allowUnregisteredLocal);
  return preview === undefined ? undefined : {
    workspaceId: preview.workspaceId, registry: preview.registry, catalog: preview.catalog,
    skills: preview.skills!.catalog, dispose: preview.dispose,
  };
}

export async function acquireDraftProfileListCatalog(
  core: Scope,
  query: { workspace_id?: string; cwd?: string },
  allowUnregisteredLocal = true,
) {
  if (query.workspace_id !== undefined) return acquireWorkspaceProfileCatalog(core, query);
  return acquireDirectoryProfileCatalog(core, query.cwd!, false, allowUnregisteredLocal);
}

async function acquireDirectoryProfileCatalog(
  core: Scope,
  cwd: string,
  includeSkills: boolean,
  allowUnregisteredLocal = true,
) {
  const workspaceId = (await core.accessor.get(IWorkspaceService).findRegisteredByRoot(cwd))?.id;
  if (workspaceId === undefined && !allowUnregisteredLocal) return undefined;
  try {
    if (!(await core.accessor.get(IHostFileSystem).stat(cwd)).isDirectory) return undefined;
  } catch {
    return undefined;
  }
  const preview = createUnscopedAgentProfileCatalog(core.accessor.get(IInstantiationService), cwd, workspaceId, includeSkills);
  try {
    await Promise.all([preview.catalog.ready, preview.skills?.ready]);
    return preview;
  } catch (error) {
    await preview.dispose();
    throw error;
  }
}

interface WorkspaceCatalogEntry {
  readonly catalog: SessionAgentProfileCatalogService;
  readonly dispose: () => Promise<void>;
  users: number;
}

const workspaceCatalogCaches = new WeakMap<Scope, Map<string, WorkspaceCatalogEntry>>();
const MAX_WORKSPACE_CATALOGS = 32;

function workspaceCatalogCache(core: Scope): Map<string, WorkspaceCatalogEntry> {
  let entries = workspaceCatalogCaches.get(core);
  if (entries !== undefined) return entries;
  entries = new Map();
  workspaceCatalogCaches.set(core, entries);
  const cache = entries;
  const manager = core.accessor.get(IWorkspaceInstanceManager);
  const closeListener = manager.onDidChange(async ({ workspaceId, instance }) => {
    if (instance !== undefined) return;
    const entry = cache.get(workspaceId);
    if (entry !== undefined) {
      cache.delete(workspaceId);
      await entry.dispose();
    }
  });
  core.accessor.get(IInstantiationService).onWillDispose(async () => {
    closeListener.dispose();
    for (const entry of cache.values()) await entry.dispose();
    cache.clear();
    workspaceCatalogCaches.delete(core);
  });
  return cache;
}

async function trimWorkspaceCatalogCache(entries: Map<string, WorkspaceCatalogEntry>): Promise<void> {
  while (entries.size > MAX_WORKSPACE_CATALOGS) {
    const oldest = [...entries].find(([, entry]) => entry.users === 0);
    if (oldest === undefined) return;
    entries.delete(oldest[0]);
    await oldest[1].dispose();
  }
}

export async function acquireWorkspaceProfileCatalog(
  core: Scope,
  query: { workspace_id?: string; cwd?: string },
) {
  const startedAt = Date.now();
  const log = core.accessor.get(ILogService);
  if (query.workspace_id !== undefined && await core.accessor.get(IWorkspaceService).get(query.workspace_id) === undefined) {
    log.info('workspace profile catalog acquisition completed', {
      outcome: 'workspace_not_found', duration_ms: Date.now() - startedAt,
    });
    return undefined;
  }
  let lease: Awaited<ReturnType<IWorkspaceInstanceManager['acquire']>>;
  try {
    lease = await core.accessor.get(IWorkspaceInstanceManager).acquire(
      query.workspace_id !== undefined ? { workspaceId: query.workspace_id } : { root: query.cwd! },
    );
  } catch (error) {
    log.warn('workspace profile catalog acquisition failed', {
      cache_state: 'miss', duration_ms: Date.now() - startedAt,
      error_type: error instanceof Error ? error.name : 'unknown',
    });
    throw error;
  }
  let entry: WorkspaceCatalogEntry | undefined;
  let cacheState: 'hit' | 'miss' = 'miss';
  try {
    await lease.instance.program.ready;
    const workspaceId = lease.instance.id;
    const entries = workspaceCatalogCache(core);
    entry = entries.get(workspaceId);
    if (entry !== undefined) {
      cacheState = 'hit';
      entries.delete(workspaceId);
      entries.set(workspaceId, entry);
    } else {
      const container = core.accessor.get(IInstantiationService).createChild(new ServiceCollection([
        ISessionAgentProfileCatalogSeed,
        { _serviceBrand: undefined, workspaceKey: workspaceId },
      ]));
      try {
        const catalog = container.createInstance(SessionAgentProfileCatalogService);
        entry = {
          catalog,
          users: 0,
          dispose: async () => {
            await catalog.dispose();
            await container.dispose();
          },
        };
        entries.set(workspaceId, entry);
      } catch (error) {
        await container.dispose();
        throw error;
      }
    }
    const acquired = entry;
    acquired.users += 1;
    try {
      await acquired.catalog.ready;
    } catch (error) {
      if (entries.get(workspaceId) === acquired) {
        entries.delete(workspaceId);
        await acquired.dispose();
      }
      throw error;
    }
    log.info('workspace profile catalog acquisition completed', {
      workspace_id: workspaceId, cache_state: cacheState, outcome: 'ready',
      complete: acquired.catalog.complete, duration_ms: Date.now() - startedAt,
    });
    await trimWorkspaceCatalogCache(entries);
    return { workspaceId, catalog: acquired.catalog, skills: lease.instance.program.skills.catalog,
      instance: lease.instance,
      dispose: async () => { acquired.users -= 1; lease.dispose(); await trimWorkspaceCatalogCache(entries); } };
  } catch (error) {
    if (entry !== undefined) entry.users -= 1;
    lease.dispose();
    log.warn('workspace profile catalog acquisition failed', {
      cache_state: cacheState, duration_ms: Date.now() - startedAt,
      error_type: error instanceof Error ? error.name : 'unknown',
    });
    throw error;
  }
}

interface SavedWorkspaceCatalogFlight {
  readonly promise: Promise<{
    readonly catalog: SessionAgentProfileCatalogService;
    readonly skills: NonNullable<ReturnType<typeof createUnscopedAgentProfileCatalog>['skills']>['catalog'];
    readonly dispose: () => void | Promise<void>;
  }>;
  users: number;
  settled?: {
    readonly dispose: () => void | Promise<void>;
  };
}

const savedWorkspaceCatalogFlights = new WeakMap<Scope, Map<string, SavedWorkspaceCatalogFlight>>();

function savedWorkspaceCatalogFlightMap(core: Scope): Map<string, SavedWorkspaceCatalogFlight> {
  let flights = savedWorkspaceCatalogFlights.get(core);
  if (flights !== undefined) return flights;
  flights = new Map();
  savedWorkspaceCatalogFlights.set(core, flights);
  const map = flights;
  core.accessor.get(IInstantiationService).onWillDispose(async () => {
    const entries = [...map.values()];
    map.clear();
    savedWorkspaceCatalogFlights.delete(core);
    for (const entry of entries) {
      await Promise.resolve(entry.settled?.dispose()).catch(() => undefined);
    }
  });
  return map;
}

async function acquireSavedWorkspaceProfileCatalog(
  core: Scope,
  workspaceId: string,
  summary: { readonly cwd?: string; readonly worktree?: { readonly sourceRoot: string } } | undefined,
  meta: { readonly cwd?: string; readonly worktree?: { readonly sourceRoot: string } } | undefined,
) {
  const indexedRoot = summary?.worktree?.sourceRoot ?? meta?.worktree?.sourceRoot ?? summary?.cwd ?? meta?.cwd;
  const registered = indexedRoot === undefined
    ? await core.accessor.get(IWorkspaceService).findRegisteredById(workspaceId)
    : undefined;
  const root = indexedRoot ?? registered?.root;
  if (root === undefined) return undefined;
  const cwd = summary?.cwd ?? meta?.cwd ?? root;
  const flights = savedWorkspaceCatalogFlightMap(core);
  const key = `${workspaceId}\0${root}`;
  let flight = flights.get(key);
  if (flight === undefined) {
    let created!: SavedWorkspaceCatalogFlight;
    const promise = (async () => {
      const preview = createUnscopedAgentProfileCatalog(core.accessor.get(IInstantiationService), root, workspaceId);
      try {
        for (const entry of core.accessor.get(IAgentProfileRegistry).entries()) {
          if (entry.workspaceKey === undefined) preview.registry.register(entry);
        }
        await Promise.all([preview.catalog.ready, preview.skills!.ready]);
        created.settled = { dispose: preview.dispose };
        return { catalog: preview.catalog, skills: preview.skills!.catalog, dispose: preview.dispose };
      } catch (error) {
        if (flights.get(key) === created) flights.delete(key);
        await preview.dispose();
        throw error;
      }
    })();
    created = { promise, users: 0 };
    flight = created;
    flights.set(key, flight);
  }
  const active = flight;
  active.users += 1;
  let acquired: Awaited<SavedWorkspaceCatalogFlight['promise']>;
  try {
    acquired = await active.promise;
  } catch (error) {
    active.users -= 1;
    if (active.users <= 0 && flights.get(key) === active) {
      flights.delete(key);
    }
    throw error;
  }
  let released = false;
  return {
    cwd,
    catalog: acquired.catalog,
    skills: acquired.skills,
    dispose: async () => {
      if (released) return;
      released = true;
      active.users -= 1;
      if (active.users <= 0 && flights.get(key) === active) {
        flights.delete(key);
        await acquired.dispose();
      }
    },
  };
}

async function persistedPromptDiagnostics(core: Scope, snapshot: PersistedAgentProfileSnapshot | undefined, checkAllPromptFiles?: boolean): Promise<import('@kiki/protocol').AgentPromptDiagnostics | undefined> {
  const prompt = snapshot?.boundProfile?.promptBase?.promptDiagnostics;
  if (prompt === undefined) return undefined;
  const fileChecks = checkAllPromptFiles === true && snapshot?.boundProfile !== undefined ? await checkPromptFiles({
    fs: core.accessor.get(IHostFileSystem), homeDir: core.accessor.get(IBootstrapService).homeDir,
    pathClass: core.accessor.get(IHostEnvironment).pathClass,
    profile: snapshot.boundProfile, model: core.accessor.get(IModelService).get(snapshot.modelAlias ?? ''),
    modelAlias: snapshot.modelAlias ?? '', global: core.accessor.get(IConfigService).get<PromptConfig>(PROMPT_SECTION)?.overrides,
  }) : undefined;
  return { ...prompt, request: snapshot?.promptRequest, file_checks: fileChecks };
}

export function persistedPanelMetricAgentIds(query: {
  readonly agent_id: string;
  readonly metrics_settle?: boolean;
  readonly metrics_agent_ids?: readonly string[];
}): readonly string[] {
  if (query.metrics_settle === true && query.metrics_agent_ids !== undefined && query.metrics_agent_ids.length > 0) {
    return [...new Set(query.metrics_agent_ids)];
  }
  return [query.agent_id];
}

function branchOwnerFields(metadata: NonNullable<SessionMeta['agents']>[string] | undefined): {
  readonly parent_agent_id?: string;
  readonly is_branch?: boolean;
  readonly branch_sealed?: boolean;
  readonly tools_locked?: boolean;
  readonly branch_seed?: 'fresh' | 'compact' | 'verbatim';
  readonly branch_title?: string;
} {
  if (metadata === undefined) return {};
  const labels = metadata.labels;
  const parent_agent_id = subagentParentAgentId(metadata);
  if (labels?.['branch'] !== 'true') {
    return parent_agent_id === undefined ? {} : { parent_agent_id };
  }
  const rawSeed = labels['branchSeed'];
  const branch_seed = rawSeed === 'fresh' || rawSeed === 'compact' || rawSeed === 'verbatim' ? rawSeed : undefined;
  const rawTitle = metadata.userLabel ?? labels['branchTitle'] ?? metadata.displayName;
  const branch_title = typeof rawTitle === 'string' && rawTitle.trim() !== '' ? rawTitle.trim() : undefined;
  return {
    parent_agent_id,
    is_branch: true,
    branch_sealed: labels['branchSealed'] === 'true',
    tools_locked: labels['toolsLocked'] === 'true',
    branch_seed,
    branch_title,
  };
}

export async function agentCapabilities(
  core: Scope,
  query: AgentCapabilitiesQuery,
  signal?: AbortSignal,
  allowUnregisteredLocal = true,
): Promise<AgentCapabilitiesProducerResponse | 'workspace-not-found' | 'profile-not-found'> {
  const result = await readAgentCapabilities(core, query, signal, allowUnregisteredLocal);
  if (typeof result === 'string' || !('session_id' in query) || query.metrics_only === true) return result;
  return { ...result, executor_auth: await readExecutorAuth(core, query.session_id, query.agent_id) };
}

async function readAgentCapabilities(
  core: Scope,
  query: AgentCapabilitiesQuery,
  signal?: AbortSignal,
  allowUnregisteredLocal = true,
): Promise<AgentCapabilitiesProducerResponse | 'workspace-not-found' | 'profile-not-found'> {
  if ('session_id' in query) {
    const session = core.accessor.get(ISessionManager).get(query.session_id);
    const context = session?.accessor.get(ISessionContext);
    const summary = context === undefined ? await core.accessor.get(ISessionIndex).get(query.session_id) : undefined;
    const workspaceId = context?.workspaceId ?? summary?.workspaceId;
    const isPrivate = context?.isPrivate?.() === true || summary?.private === true;
    const lifecycle = session?.accessor.get(IAgentLifecycleService);
    const agent = lifecycle?.get(query.agent_id);
    const pricing = core.accessor.get(IModelPricingService);
    const skipAgentIds: string[] = [];
    const mutableAgentIds: string[] = [];
    const mutableUsageRecords: Record<string, number> = Object.create(null);
    for (const handle of isPrivate ? [] : lifecycle?.list() ?? []) {
      const accounting = handle.accessor.get(IAgentStateService).get(panelAccountingKey);
      if (accounting.incomplete && (accounting.knownRecords === undefined || accounting.knownByModel === undefined)) {
        mutableAgentIds.push(handle.id);
        mutableUsageRecords[handle.id] = accounting.records;
      }
      else skipAgentIds.push(handle.id);
    }
    const metricAgentIds = persistedPanelMetricAgentIds(query);
    const sessionScope = context?.scope();
    const ephemeral = context?.ephemeral === true;
    const liveMetadataSnapshot = session?.accessor.get(ISessionMetadata).snapshot();
    const persistedPromise = workspaceId === undefined || isPrivate ? Promise.resolve<Readonly<Record<string, AgentPanelMetrics>>>({}) : readPersistedAgentPanelMetrics(
      core,
      workspaceId,
      query.session_id,
      pricing,
      {
        signal,
        agentIds: metricAgentIds,
        skipAgentIds,
        mutableAgentIds,
        mutableUsageRecords,
        settle: query.metrics_settle === true,
        complete: query.metrics_settle === true,
        sessionScope,
        ephemeral,
        sessionMetadata: liveMetadataSnapshot,
      },
    );
    void persistedPromise.catch(() => undefined);
    if (query.metrics_only === true) {
      const persisted = await persistedPromise;
      const metrics = { ...persisted };
      for (const handle of lifecycle?.list() ?? []) {
        if (!metricAgentIds.includes(handle.id)) continue;
        metrics[handle.id] = mergeAgentPanelMetrics(persisted[handle.id], readAgentPanelMetrics(handle, pricing, isPrivate));
      }
      return {
        context: 'live', live: agent !== undefined, owner: { agent_id: query.agent_id },
        available: false, targets: [], metrics,
      };
    }
    if (agent === undefined) {
      if (workspaceId === undefined) {
        return {
          context: 'live', live: false, owner: { agent_id: query.agent_id }, available: false,
          unavailable_reason: 'Session or agent is not live; dispatch capabilities are unavailable',
          unavailable_reason_code: 'session_or_agent_not_live', targets: [],
          metrics: await persistedPromise,
        };
      }
      const meta = session === undefined
        ? await readColdSessionMeta(core, workspaceId, query.session_id)
        : await session.accessor.get(ISessionMetadata).read();
      const metadata = meta?.agents?.[query.agent_id];
      const delegationPosition = resolveDelegationPosition(query.agent_id, metadata?.delegator, metadata?.labels);
      const toolsLocked = metadata?.labels?.['branch'] === 'true' && metadata.labels['toolsLocked'] === 'true';
      const workspacePromise = session === undefined ? acquireSavedWorkspaceProfileCatalog(core, workspaceId, summary, meta) : Promise.resolve(undefined);
      let snapshot: Awaited<ReturnType<typeof readPersistedAgentProfileSnapshot>>;
      let workspace: Awaited<typeof workspacePromise>;
      try {
        [snapshot, workspace] = await Promise.all([
          readPersistedAgentProfileSnapshot(
            core,
            workspaceId,
            query.session_id,
            query.agent_id,
            metadata,
            signal,
            { inlineByteBudget: PERSISTED_AGENT_PROFILE_INLINE_BYTE_BUDGET, sessionScope },
          ),
          workspacePromise,
        ]);
      } catch (error) {
        void workspacePromise.then((handle) => handle?.dispose()).catch(() => undefined);
        throw error;
      }
      if (snapshot === undefined) {
        await workspace?.dispose();
        return {
          context: 'live', live: false,
          owner: { agent_id: query.agent_id, ...branchOwnerFields(metadata) },
          available: false,
          unavailable_reason: 'Persisted agent capability metadata is unavailable',
          unavailable_reason_code: 'persisted_metadata_unavailable', targets: [],
          metrics: await persistedPromise,
        };
      }
      if (session === undefined && workspace === undefined) {
        await persistedPromise.catch(() => undefined);
        return 'workspace-not-found';
      }
      try {
        const catalog = session === undefined ? workspace!.catalog : session.accessor.get(ISessionAgentProfileCatalog);
        await catalog.ready;
        const profileName = snapshot.profileName ?? snapshot.boundProfile?.name ?? snapshot.execution?.selection.profile ??
          (delegationPosition === 'main' ? catalog.snapshot?.().defaultProfile?.name : undefined);
        const resolution = resolvePanelProfile(catalog, profileName, snapshot.profileDefinitionId, {
          bound: snapshot.boundProfile,
          metadataMain: delegationPosition === 'main' && (snapshot.source === 'metadata' || (snapshot.profileName === undefined && snapshot.boundProfile === undefined)),
        });
        if (resolution.profile === undefined) return {
          context: 'live', live: false,
          owner: { profile: snapshot.profileName ?? profileName, agent_id: query.agent_id, ...branchOwnerFields(metadata) },
          available: false,
          unavailable_reason: 'Persisted agent profile is unavailable in the workspace catalog',
          unavailable_reason_code: 'persisted_profile_unavailable',
          targets: [],
          metrics: await persistedPromise,
        };
        if (snapshot.source === 'metadata') snapshot = { ...snapshot, profileName: resolution.profile.name };
        const skillCatalog = session?.accessor.get(ISessionSkillCatalog);
        const sessionPolicy = session?.accessor.get(ISessionToolPolicy);
        await Promise.all([skillCatalog?.ready, sessionPolicy?.ready]);
        const savedPolicy = session === undefined ? await core.accessor.get(IAtomicDocumentStore).get<{ disabledTools: readonly string[] }>(
          `sessions/${workspaceId}/${query.session_id}/tool-policy`, 'state.json',
        ) : undefined;
        const mcpToolAllowed = (snapshot.mcpTools?.length ?? 0) === 0
          ? undefined
          : session === undefined
            ? await readPersistedSessionMcpToolPredicate(
                query.session_id,
                workspace!.cwd,
                core.accessor.get(IMcpRegistryService),
                core.accessor.get(IAtomicDocumentStore),
              )
            : await readUnstartedSessionMcpToolPredicate(session);
        const [panel, persisted, prompt] = await Promise.all([
          snapshotPanelCapabilities(session ?? core, snapshot, {
            profile: resolution.profile,
            sourceId: resolution.sourceId,
          }, subagentParentAgentId(metadata) !== undefined, {
            skills: (skillCatalog?.catalog ?? workspace!.skills).listSkills(),
            workspaceDisabledTools: session?.accessor.get(ISessionToolPolicyGate).disabledTools,
            sessionDisabledTools: sessionPolicy?.disabledTools() ?? savedPolicy?.disabledTools,
            mcpToolAllowed,
            delegationPosition: delegationPosition === 'sub' ? 'sub' : 'main',
            toolsLocked,
          }),
          persistedPromise,
          persistedPromptDiagnostics(core, snapshot, query.check_all_prompt_files),
        ]);
        const persistedBinding = snapshot.source === 'wire';
        const input: SubagentCapabilityCatalog = {
          catalog,
          caller: {
            profileName: snapshot.profileName ?? resolution.profile.name,
            modelAlias: snapshot.modelAlias,
            thinkingLevel: snapshot.thinkingLevel,
            profileDefinitionId: snapshot.profileDefinitionId ?? resolution.profile.definitionId,
            canSpawnSubagents: persistedBinding ? snapshot.canSpawnSubagents : resolution.profile.canSpawnSubagents,
            allowedSubagents: persistedBinding ? snapshot.allowedSubagents : resolution.profile.allowedSubagents,
            preferredSubagents: persistedBinding ? snapshot.preferredSubagents : resolution.profile.preferredSubagents,
            denySubagents: persistedBinding ? snapshot.denySubagents : resolution.profile.denySubagents,
            subagentLeases: persistedBinding ? snapshot.subagentLeases
              : snapshot.subagentLeases ?? resolution.profile.subagentLeases,
            spawnPolicy: persistedBinding ? snapshot.spawnPolicy
              : snapshot.spawnPolicy ?? resolution.profile.spawnConstraints,
          },
          profiles: catalog.list().filter((candidate) => candidate.main !== true),
          routes: catalog.listRoutes(),
          snapshot: catalog.snapshot?.(),
        };
        const dispatchEnabled = input.caller.canSpawnSubagents !== false && panel.tools?.some((tool) =>
          tool.name === 'AgentRun' && tool.policy_allowed === true) === true;
        return {
          context: 'live',
          live: false,
          owner: { profile: snapshot.profileName ?? resolution.profile.name, agent_id: query.agent_id, ...branchOwnerFields(metadata) },
          available: true,
          targets: project(core, input, delegationPosition === 'sub' ? 'sub' : 'main').map((target) => ({
            ...target,
            launch_allowed: false,
            launch_unavailable_reason: dispatchEnabled && target.launch_allowed !== false
              ? 'Agent is not live; snapshot capabilities cannot launch subagents'
              : target.launch_unavailable_reason ?? 'AgentRun is not active for this agent',
            launch_unavailable_reason_code: dispatchEnabled && target.launch_allowed !== false
              ? 'snapshot_launch_unavailable' : target.launch_unavailable_reason_code ?? 'agent_run_inactive',
          })),
          ...panel,
          metrics: persisted,
          prompt,
        };
      } finally {
        await workspace?.dispose();
      }
    }
    const persisted = await persistedPromise;
    const liveMetadata = session!.accessor.get(ISessionMetadata).snapshot().agents?.[agent.id];
    const owner = {
      profile: agent.accessor.get(IAgentProfileService).data().profileName,
      agent_id: agent.id,
      ...branchOwnerFields(liveMetadata),
    };
    const liveDelegationPosition = resolveDelegationPosition(agent.id, liveMetadata?.delegator, liveMetadata?.labels);
    const liveToolsLocked = liveMetadata?.labels?.['branch'] === 'true' && liveMetadata.labels['toolsLocked'] === 'true';
    const panel = await livePanelCapabilities(agent, {
      delegationPosition: liveDelegationPosition === 'sub' ? 'sub' : 'main',
      toolsLocked: liveToolsLocked,
    });
    const available = !liveToolsLocked && agent.accessor.get(IAgentToolPolicyService).isToolActive('AgentRun');
    const policy = session!.accessor.get(ISessionDispatchService).readLaunchPolicy(agent.id);
    const baseAdmission = evaluateDispatchAdmission(policy, 'spawn');
    const unavailable_reason = available ? undefined
      : baseAdmission.reason ?? 'AgentRun is not active for this agent';
    const unavailable_reason_code = available ? undefined
      : baseAdmission.reasonCode ?? 'agent_run_inactive';
    const input = agent.accessor.get(ISubagentTool).dispatchCatalog();
    const targets = project(agent, input, liveDelegationPosition === 'sub' ? 'sub' : 'main').map((target) => {
      const admission = evaluateDispatchAdmission(policy, 'spawn', target.executor);
      const launchUnavailableReason = target.launch_unavailable_reason ?? unavailable_reason ?? admission.reason;
      const launchUnavailableReasonCode = target.launch_unavailable_reason_code
        ?? unavailable_reason_code ?? admission.reasonCode;
      return {
        ...target,
        launch_allowed: target.launch_allowed !== false && available && admission.allowed,
        launch_unavailable_reason: launchUnavailableReason,
        launch_unavailable_reason_code: launchUnavailableReasonCode,
        execution_restriction: admission.executionRestriction,
      };
    });
    const metricIdSet = new Set(metricAgentIds);
    const liveMetrics = Object.fromEntries(session!.accessor.get(IAgentLifecycleService).list()
      .filter((handle) => agent.id === 'main' || handle.id === agent.id || metricIdSet.has(handle.id))
      .map((handle) => [handle.id, readAgentPanelMetrics(handle, pricing, isPrivate)]));
    const metrics = { ...persisted };
    for (const [id, value] of Object.entries(liveMetrics)) {
      metrics[id] = mergeAgentPanelMetrics(persisted[id], value);
    }
    return {
      context: 'live', live: true, owner, available, unavailable_reason, unavailable_reason_code,
      targets, ...panel, metrics,
      prompt: await agent.accessor.get(IAgentProfileService).getPromptDiagnostics({ checkAllPromptFiles: query.check_all_prompt_files }),
    };
  }
  const workspace = await acquireDraftProfileCatalog(core, query, allowUnregisteredLocal);
  if (workspace === undefined) return 'workspace-not-found';
  try {
    const snapshot = workspace.catalog.snapshot();
    const defaultProfile = snapshot.defaultProfile;
    const visible = workspace.catalog.list();
    const caller = query.caller_profile === undefined ? undefined
      : visible.find((candidate) => candidate.name === query.caller_profile)
        ?? (defaultProfile?.name === query.caller_profile ? defaultProfile : undefined);
    if (query.caller_profile !== undefined && caller === undefined) return 'profile-not-found';
    const scoped = caller?.definitionId === undefined ? undefined
      : snapshot.scopedBindings.get(caller.definitionId)?.get(query.profile);
    const profile = scoped === undefined
      ? visible.find((candidate) => candidate.name === query.profile)
        ?? (defaultProfile?.name === query.profile ? defaultProfile : undefined)
      : scoped.status === 'ready' && scoped.profile !== undefined
        ? { ...scoped.profile, name: scoped.alias }
        : undefined;
    if (profile === undefined) return 'profile-not-found';
    const policy = { profile, global: core.accessor.get(IConfigService).get<GlobalToolsPolicy>('tools') };
    const available = isToolActiveComposed(policy, 'AgentRun');
    const unavailable_reason = available ? undefined : 'AgentRun is disabled by the draft profile or global tool policy';
    const unavailable_reason_code = available ? undefined : 'agent_run_draft_disabled';
    const input: SubagentCapabilityCatalog = {
      catalog: workspace.catalog,
      caller: { profileName: profile.name, profileDefinitionId: profile.definitionId,
        canSpawnSubagents: profile.canSpawnSubagents, allowedSubagents: profile.allowedSubagents,
        preferredSubagents: profile.preferredSubagents, denySubagents: profile.denySubagents,
        subagentLeases: profile.subagentLeases,
        spawnPolicy: profile.spawnConstraints },
      profiles: workspace.catalog.list().filter((candidate) => candidate.main !== true),
      routes: workspace.catalog.listRoutes(),
      snapshot,
    };
    const position = profile.main === true ? 'main' : 'sub';
    return {
      context: 'draft', owner: { profile: profile.name }, available, unavailable_reason, unavailable_reason_code,
      targets: project(core, input, position).map((target) => ({ ...target,
        launch_allowed: target.launch_allowed === false || !available ? false : undefined,
        launch_unavailable_reason: target.launch_unavailable_reason ?? unavailable_reason,
        launch_unavailable_reason_code: target.launch_unavailable_reason_code
          ?? unavailable_reason_code })),
      profile: {
        ...projectAgentModelMenu(core, profile, position),
        name: profile.name, description: profile.description,
        source: workspace.catalog.inspect(profile.name)?.sourceId ?? profile.fileDefinition?.source,
        source_file: profile.sourcePath, definition_id: profile.definitionId,
        model: profile.modelAlias, model_source: profile.modelAlias === undefined ? undefined : 'profile',
        thinking_effort: profile.thinkingEffort,
        effort_source: profile.thinkingEffort === undefined ? undefined : 'profile', executor: profile.executor,
        service_tier: profile.serviceTier,
        tools: profile.tools === undefined ? undefined : [...profile.tools],
        disallowed_tools: profile.disallowedTools === undefined ? undefined : [...profile.disallowedTools],
        disabled_tool_groups: profile.disabledToolGroups === undefined ? undefined : [...profile.disabledToolGroups],
        can_spawn_subagents: profile.canSpawnSubagents,
        allowed_subagents: profile.allowedSubagents === undefined ? undefined : [...profile.allowedSubagents],
        preferred_subagents: profile.preferredSubagents === undefined ? undefined : [...profile.preferredSubagents],
        deny_subagents: profile.denySubagents === undefined ? undefined : [...profile.denySubagents],
      },
      tools: getAgentToolContributions().map(({ options }) => {
        const active = isToolActiveComposed(policy, options.name, options.source);
        return { name: options.name, source: options.source ?? 'builtin', category: options.domain ?? 'other',
          group: toolGroupForName(options.name),
          policy_allowed: active,
          state: active ? 'unknown' : 'disabled', unavailable_reason: active
            ? 'Draft inventory only; runtime connection and invocation approval are not evaluated'
            : 'Disabled by draft profile or global tool policy',
          unavailable_reason_code: active ? 'draft_inventory_only' : 'draft_policy_disabled',
          read_only: READ_ONLY_DISPLAY_TOOL_NAMES.has(options.name) ? true : undefined };
      }),
      skills: panelSkills(workspace.skills.listSkills(), isToolActiveComposed(policy, 'Skill')),
    };
  } finally {
    await workspace.dispose();
  }
}

function mergeAgentPanelMetrics(
  persisted: AgentPanelMetrics | undefined,
  live: AgentPanelMetrics,
): AgentPanelMetrics {
  if (persisted === undefined) return live;
  const usePersistedUsage = live.totalTokens === null && persisted.totalTokens !== null;
  const usePersistedCost = live.totalCostUsd === null && persisted.totalCostUsd !== null;
  return {
    ...live,
    inputTokens: usePersistedUsage ? persisted.inputTokens : live.inputTokens,
    outputTokens: usePersistedUsage ? persisted.outputTokens : live.outputTokens,
    cacheReadTokens: usePersistedUsage ? persisted.cacheReadTokens : live.cacheReadTokens,
    cacheWriteTokens: usePersistedUsage ? persisted.cacheWriteTokens : live.cacheWriteTokens,
    totalTokens: usePersistedUsage ? persisted.totalTokens : live.totalTokens,
    totalCostUsd: usePersistedCost ? persisted.totalCostUsd : live.totalCostUsd,
    usagePartial: usePersistedUsage ? live.usagePartial || persisted.usagePartial : live.usagePartial,
    costPartial: usePersistedCost ? live.costPartial || persisted.costPartial : live.costPartial,
    usageSource: usePersistedUsage || usePersistedCost ? 'persisted' : live.usageSource,
  };
}

function project(core: Pick<Scope, 'accessor'>, input: SubagentCapabilityCatalog,
  _position: 'main' | 'sub'): AgentCapabilitiesProducerResponse['targets'] {
  return projectSubagentCapabilities(input, {
    models: core.accessor.get(IModelService), modelCatalog: core.accessor.get(IModelCatalog),
    config: core.accessor.get(IConfigService), executors: core.accessor.get(IAgentExecutorRegistry),
    protocols: core.accessor.get(IProtocolAdapterRegistry),
  }).map((target) => {
    const catalog = input.catalog as ISessionAgentProfileCatalog;
    const scoped = input.snapshot?.scopedBindings.get(input.caller.profileDefinitionId ?? '')?.get(target.profile);
    const profile = scoped?.profile ?? catalog.get(target.profile);
    return {
      profile: target.profile,
      caller_profile: input.caller.profileName,
      source: catalog.inspect(target.profile)?.sourceId ?? profile?.fileDefinition?.source,
      source_root: profile?.fileDefinition?.contributionRoot,
      source_file: profile?.sourcePath,
      route: target.route, description: target.description, executor: target.executor,
      model_alias: target.modelAlias, model_source: target.modelSource,
      thinking_effort: target.thinkingEffort, effort_source: target.effortSource,
      dispatch_policy: target.dispatchPolicy, recommendation_status: target.recommendationStatus,
      advisory_deviation: target.advisoryDeviation,
      defaults_available: target.defaultsAvailable,
      binding_advisories: projectBindingAdvisories(target.bindingAdvisories),
      unavailable_reason: target.unavailableReason,
      unavailable_reason_code: target.unavailableReasonCode,
      launch_allowed: target.dispatchAllowed,
      launch_unavailable_reason: target.dispatchAllowed ? undefined : 'Blocked by strict subagent policy',
      launch_unavailable_reason_code: target.dispatchAllowed ? undefined : 'strict_subagent_policy_blocked',
    };
  });
}
