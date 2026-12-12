import { z } from 'zod';
import { createDecorator } from '#/_base/di/instantiation';
import { Service } from '#/_base/di/service';
import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { ILogService } from '#/_base/log/log';
import { IAgentContextInjectorService } from '#/agent/contextInjector/contextInjector';
import { IAgentToolPolicyService } from '#/agent/toolPolicy/toolPolicy';
import { ISessionAgentProfileCatalog } from '#/session/sessionAgentProfileCatalog/sessionAgentProfileCatalog';

import { ISubagentTool } from './agent';
import type {
  AgentDispatchDirectorySnapshot,
  DispatchCapabilitiesSummary,
  DispatchDirectoryEntry,
} from './dispatchDirectory';

type VisibleProfiles = ReadonlyMap<string, DispatchDirectoryEntry>;

const directoryEntries = z.array(z.tuple([z.string(), z.object({ line: z.string(), signature: z.string() })]));
const directoryDisclosure = z.object({
  version: z.literal(2),
  capabilities: z.object({
    canSpawnSubagents: z.boolean(), canRunInBackground: z.boolean(), timeout: z.string(),
    parentNotifyEnabled: z.boolean(), dispatchQueryAvailable: z.boolean(),
  }),
  capabilitiesSignature: z.string(),
  entries: directoryEntries,
  omittedProfiles: z.number(),
  routes: directoryEntries,
  omittedRoutes: z.number(),
  modelSummary: z.string().optional(),
  modelSignature: z.string(),
});
export type ProfileDirectoryDisclosure = z.infer<typeof directoryDisclosure>;

/** Describes incremental profile availability changes between two visible profile maps. */
export function describeProfileDelta(
  before: VisibleProfiles, after: VisibleProfiles, kind: 'profiles' | 'routes' = 'profiles',
  omitted = 0, remaining?: ReadonlySet<string>,
): string | undefined {
  const added: string[] = [];
  const updated: string[] = [];
  const unavailable: string[] = [];
  for (const [name, profile] of after) {
    const old = before.get(name);
    if (old === undefined) added.push(profile.line);
    else if (old.signature !== profile.signature) updated.push(profile.line);
  }
  const displaced: string[] = [];
  for (const name of before.keys()) {
    if (!after.has(name)) (omitted && remaining?.has(name) ? displaced : unavailable).push(name);
  }
  if (added.length === 0 && updated.length === 0 && unavailable.length === 0 && displaced.length === 0) return undefined;
  const routes = kind === 'routes';
  return [
    added.length > 0 ? `${routes ? 'Routes available now' : 'Available now'}:\n${added.join('\n')}` : '',
    updated.length > 0 ? `${routes ? 'Routes updated' : 'Updated'}:\n${updated.join('\n')}` : '',
    unavailable.length > 0 ? `${routes ? 'Routes now' : 'Now'} unavailable to this caller:\n${unavailable.join('\n')}` : '',
    displaced.length > 0 ? `Still available but omitted from the short ${kind} list: ${displaced.join(', ')}` : '',
    after.size === 0 ? `Available ${kind}: (none)` : '',
  ].filter(Boolean).join('\n\n');
}

function formatCapabilitiesBlock(capabilities: DispatchCapabilitiesSummary): string {
  const lines = [
    capabilities.dispatchQueryAvailable ? 'AgentList dispatch lookup: enabled.' : 'AgentList dispatch lookup: unavailable.',
    `Subagent timeout: ${capabilities.timeout}.`,
    capabilities.canRunInBackground
      ? 'Background child launch: enabled.'
      : 'Background child launch: unavailable (TaskList, TaskOutput, and TaskStop are not enabled; use background=false for synchronous subagents).',
    `AgentNotify: ${capabilities.parentNotifyEnabled ? 'enabled' : 'disabled by configuration'}.`,
  ];
  if (!capabilities.canSpawnSubagents) {
    lines.push('Spawn policy: this profile cannot create new subagents (can_spawn_subagents: false). Existing children may still be resumed.');
  }
  return lines.join('\n');
}

function omittedTargetNote(kind: 'profiles' | 'routes', count: number, dispatchQueryAvailable: boolean): string {
  const hint = dispatchQueryAvailable
    ? 'use AgentList({ view: "dispatch" }) to query or pass an exact name.'
    : 'use an exact name supplied by the user.';
  return `${count} more ${kind} omitted; ${hint}`;
}

/** Formats the full bounded caller-scoped dispatch directory for initial or post-compaction disclosure. */
export function formatDispatchDirectory(snapshot: AgentDispatchDirectorySnapshot): string {
  const sections: string[] = [
    `AgentRun dispatch directory for this caller (replaces any earlier AgentRun directory snapshot):\n${formatCapabilitiesBlock(snapshot.capabilities)}`,
  ];
  if (snapshot.capabilities.canSpawnSubagents) {
    const profileLines = [...snapshot.profiles.values()].map((entry) => entry.line);
    if (profileLines.length === 0) {
      sections.push('Available profiles (pass via profile; preferred first):\n(none)');
    } else {
      const omitted = snapshot.omittedProfiles > 0
        ? `\n${omittedTargetNote('profiles', snapshot.omittedProfiles, snapshot.capabilities.dispatchQueryAvailable)}`
        : '';
      sections.push(`Available profiles (pass via profile; preferred first):\n${profileLines.join('\n')}${omitted}`);
    }
    const routeLines = [...snapshot.routes.values()].map((entry) => entry.line);
    if (routeLines.length === 0) sections.push('Available routes: (none)');
    else {
      const omitted = snapshot.omittedRoutes > 0
        ? `\n${omittedTargetNote('routes', snapshot.omittedRoutes, snapshot.capabilities.dispatchQueryAvailable)}`
        : '';
      sections.push(`Available routes (pass via route):\n${routeLines.join('\n')}${omitted}`);
    }
    if (snapshot.modelSummary !== undefined) {
      sections.push(snapshot.modelSummary);
    }
  }
  return sections.join('\n\n');
}

/** Describes incremental dispatch directory changes across capabilities, profiles, routes, and models. */
export function describeDispatchDirectoryDelta(
  before: ProfileDirectoryDisclosure,
  after: AgentDispatchDirectorySnapshot,
): string | undefined {
  const sections: string[] = [];

  if (before.capabilitiesSignature !== after.capabilitiesSignature) {
    sections.push(`Dispatch capabilities updated:\n${formatCapabilitiesBlock(after.capabilities)}`);
  }

  for (const kind of ['profiles', 'routes'] as const) {
    const profiles = kind === 'profiles';
    const previous = new Map(profiles ? before.entries : before.routes);
    const count = profiles ? after.omittedProfiles : after.omittedRoutes;
    const delta = describeProfileDelta(previous, after[kind], kind, count,
      profiles ? after.availableProfiles : after.availableRoutes);
    if (delta) sections.push(delta);
    if (count !== (profiles ? before.omittedProfiles : before.omittedRoutes)) {
      sections.push(count ? omittedTargetNote(kind, count, after.capabilities.dispatchQueryAvailable) : `No more ${kind} omitted.`);
    }
  }

  if (before.modelSignature !== after.modelSignature) {
    sections.push(
      `Model aliases updated:\n${after.modelSummary ?? 'Model aliases available across targets: (none)'}`,
    );
  }

  if (sections.length === 0) return undefined;
  return [
    'The dispatchable AgentRun directory for this caller changed. These entries replace the corresponding earlier entries; unavailability does not mean a file was deleted.',
    ...sections,
  ].join('\n\n');
}

function toDisclosure(snapshot: AgentDispatchDirectorySnapshot): ProfileDirectoryDisclosure {
  return {
    version: 2,
    capabilities: snapshot.capabilities,
    capabilitiesSignature: snapshot.capabilitiesSignature,
    entries: [...snapshot.profiles],
    omittedProfiles: snapshot.omittedProfiles,
    routes: [...snapshot.routes],
    omittedRoutes: snapshot.omittedRoutes,
    modelSummary: snapshot.modelSummary,
    modelSignature: snapshot.modelSignature,
  };
}

export interface IAgentProfileAnnouncementsService {
  readonly _serviceBrand: undefined;
}
export const IAgentProfileAnnouncementsService = createDecorator<IAgentProfileAnnouncementsService>('agentProfileAnnouncementsService');

export class AgentProfileAnnouncementsService extends Service implements IAgentProfileAnnouncementsService {
  declare readonly _serviceBrand: undefined;

  constructor(
    @ISessionAgentProfileCatalog catalog: ISessionAgentProfileCatalog,
    @ISubagentTool agentRun: ISubagentTool,
    @IAgentToolPolicyService policy: IAgentToolPolicyService,
    @IAgentContextInjectorService injector: IAgentContextInjectorService,
    @ILogService log: ILogService,
  ) {
    super();
    this._register(injector.register('agent_profile_changes', async ({ lastDisclosure }) => {
      const previous = directoryDisclosure.safeParse(lastDisclosure);
      if (!policy.isToolActive('AgentRun')) {
        return previous.success
          ? { content: 'AgentRun is no longer available. Discard the earlier dispatch directory.' }
          : undefined;
      }
      try {
        await catalog.ready;
      } catch (error) {
        log.warn('failed to read the visible agent profiles for change announcements', { error });
        return undefined;
      }
      const current = agentRun.dispatchDirectorySnapshot();
      if (!previous.success) {
        return { content: formatDispatchDirectory(current), disclosure: toDisclosure(current) };
      }
      const delta = describeDispatchDirectoryDelta(previous.data, current);
      if (delta === undefined) return undefined;
      return { content: delta, disclosure: toDisclosure(current) };
    }));
  }
}

registerScopedService(
  LifecycleScope.Agent,
  IAgentProfileAnnouncementsService,
  AgentProfileAnnouncementsService,
  ScopeActivation.OnScopeCreated,
  'agent',
);
