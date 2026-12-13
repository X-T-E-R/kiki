import { Disposable } from '#/_base/di/lifecycle';
import { Emitter, type Event } from '#/_base/event';
import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { ILogService } from '#/_base/log/log';
import { BugIndicatingError, Error2, ErrorCodes } from '#/errors';
import type {
  AgentProfile,
  AgentProfileRouteCatalogEntry,
  ResolvedAgentProfileRoute,
} from '#/app/agentProfileCatalog/agentProfileCatalog';
import {
  scopedBinding,
  type AgentProfileCatalogSnapshot,
  type AgentProfileDiagnostic,
  type ScopedAgentProfileBinding,
} from '#/app/agentProfileCatalog/scopedAgentProfile';
import { AGENT_PROFILE_ROUTES_FLAG_ID } from '#/app/agentProfileCatalog/flag';
import { IFlagService } from '#/app/flag/flag';
import { DEFAULT_AGENT_PROFILE_NAME } from '#/app/agentProfileCatalog/agentProfileCatalog';
import {
  IAgentProfileRegistry,
  type AgentProfileRegistration,
} from '#/app/agentProfileCatalog/agentProfileRegistry';
import { projectAgentProfileCatalog } from '@kiki/agent-profiles/profileCatalog';
import { nativeTargets } from '@kiki/agent-profiles/nativeTarget';
import { IAgentExecutorRegistry } from '#/app/agentExecutor/agentExecutor';
import { AGENT_EXECUTORS_SECTION } from '#/app/agentExecutor/configSection';
import { IConfigService } from '#/app/config/config';
import {
  DISABLED_NAMED_PROFILES_SECTION,
  type DisabledNamedProfilesConfig,
} from '#/workspace/workspaceAgentProfileLoader/configSection';

import { ISessionAgentProfileCatalogSeed } from './agentProfileCatalogSeed';
import {
  ISessionAgentProfileCatalog,
  type AgentProfileInspection,
  type AgentProfileRouteDiagnostic,
  type AgentProfileSelection,
} from './sessionAgentProfileCatalog';

const duplicateWarningsByLog = new WeakMap<ILogService, Set<string>>();

function warnCatalog(log: ILogService, message: string): void {
  if (!message.startsWith('Duplicate agent profile ')) {
    log.warn(message);
    return;
  }
  let warnings = duplicateWarningsByLog.get(log);
  if (warnings === undefined) {
    warnings = new Set();
    duplicateWarningsByLog.set(log, warnings);
  }
  if (warnings.has(message)) return;
  warnings.add(message);
  log.warn(message);
}

export class SessionAgentProfileCatalogService
  extends Disposable
  implements ISessionAgentProfileCatalog
{
  declare readonly _serviceBrand: undefined;

  private resolvable = new Map<string, AgentProfile>();
  private publicProfiles = new Map<string, AgentProfile>();
  private defaultBindingProfile: AgentProfile | undefined;
  private inspections = new Map<string, AgentProfileInspection>();
  private routes = new Map<string, ResolvedAgentProfileRoute>();
  private publicRoutes = new Map<string, ResolvedAgentProfileRoute>();
  private routeDiagnosticsValue: AgentProfileRouteDiagnostic[] = [];
  private snapshotValue: AgentProfileCatalogSnapshot | undefined;
  private readonly contributions = new Map<string, AgentProfileRegistration>();
  private readonly readyPromise: Promise<void>;
  private readonly tracksSourceReadiness: boolean;
  private sourceReadyValue = false;
  private completeValue = false;
  private readonly onDidChangeEmitter = this._register(new Emitter<string>());
  readonly onDidChange: Event<string> = this.onDidChangeEmitter.event;

  constructor(
    @IAgentProfileRegistry private readonly registry: IAgentProfileRegistry,
    @ISessionAgentProfileCatalogSeed private readonly seed: ISessionAgentProfileCatalogSeed,
    @IConfigService private readonly config: IConfigService,
    @ILogService private readonly log: ILogService,
    @IFlagService private readonly flags: IFlagService,
    @IAgentExecutorRegistry private readonly executors: IAgentExecutorRegistry,
  ) {
    super();
    this.tracksSourceReadiness = this.registry.hasSourceReadiness(this.seed.workspaceKey);
    if (!this.tracksSourceReadiness) this.reproject();
    this.readyPromise = Promise.all([
      this.config.ready,
      this.registry.whenSourcesReady(this.seed.workspaceKey),
    ]).then(() => {
      this.sourceReadyValue = true;
      this.reproject();
    });
    this._register(
      this.registry.onDidChange((change) => {
        if (change.workspaceKey !== undefined && change.workspaceKey !== this.seed.workspaceKey) {
          return;
        }
        if (this.tracksSourceReadiness && !this.sourceReadyValue) return;
        if (this.reproject()) this.onDidChangeEmitter.fire(change.sourceId);
      }),
    );
    this._register(
      this.config.onDidSectionChange((change) => {
        if (change.domain !== DISABLED_NAMED_PROFILES_SECTION && change.domain !== AGENT_EXECUTORS_SECTION) return;
        if (this.tracksSourceReadiness && !this.sourceReadyValue) return;
        if (this.reproject()) this.onDidChangeEmitter.fire('catalog');
      }),
    );
  }

  get ready(): Promise<void> {
    return this.readyPromise;
  }

  get complete(): boolean {
    return this.completeValue;
  }

  get(name: string): AgentProfile | undefined {
    return this.resolvable.get(name);
  }

  getDefault(): AgentProfile {
    const profile = this.get(DEFAULT_AGENT_PROFILE_NAME) ?? this.defaultBindingProfile;
    if (profile === undefined) {
      const failure = this.snapshotValue?.diagnostics.find((diagnostic) =>
        diagnostic.code === 'agent_executor.invalid_profile' && diagnostic.alias === DEFAULT_AGENT_PROFILE_NAME);
      throw new Error2(
        ErrorCodes.PROFILE_UNKNOWN,
        failure === undefined
          ? `Default agent profile "${DEFAULT_AGENT_PROFILE_NAME}" is not available. Restore the shipped profile at <profile home>/agents/builtin/agent.md, keep a SYSTEM.md, or add your own agents/agent.md.`
          : `Default agent profile "${DEFAULT_AGENT_PROFILE_NAME}" is unavailable: ${failure.message}`,
        { details: { profileName: DEFAULT_AGENT_PROFILE_NAME } },
      );
    }
    return profile;
  }

  list(): readonly AgentProfile[] {
    return [...this.publicProfiles.values()];
  }

  listRoutes(): readonly AgentProfileRouteCatalogEntry[] {
    if (!this.flags.enabled(AGENT_PROFILE_ROUTES_FLAG_ID)) return [];
    return [...this.publicRoutes.values()].map(
      ({
        effectiveProfile: _profile,
        lockedModelAlias: _alias,
        lockedThinkingEffort: _effort,
        ...entry
      }) => entry,
    );
  }

  routeDiagnostics(): readonly AgentProfileRouteDiagnostic[] {
    return this.flags.enabled(AGENT_PROFILE_ROUTES_FLAG_ID)
      ? this.routeDiagnosticsValue
      : [];
  }

  diagnostics(): readonly AgentProfileDiagnostic[] {
    return this.snapshot().diagnostics;
  }

  sourceRejection(profile: AgentProfile): AgentProfileDiagnostic | undefined {
    for (const { contribution } of this.relevantEntries()) {
      const diagnostic = contribution.diagnostics?.find((item) =>
        item.code === 'agent_executor.source_not_allowed' &&
        ((item.path !== undefined && item.path === profile.sourcePath) ||
          (item.path === undefined && item.source === 'project' && profile.fileDefinition?.source === 'project')));
      if (diagnostic !== undefined) return diagnostic;
      const skipped = contribution.skipped?.find((item) =>
        item.code === 'agent_executor.source_not_allowed' && item.path === profile.sourcePath);
      if (skipped !== undefined) return {
        code: skipped.code!, severity: 'error', message: skipped.reason, path: skipped.path,
      };
    }
    return undefined;
  }

  snapshot(): AgentProfileCatalogSnapshot {
    const snapshot = this.snapshotValue;
    if (snapshot === undefined) throw new BugIndicatingError('Agent profile catalog snapshot is unavailable');
    return snapshot;
  }

  getScopedBinding(
    parentDefinitionId: string | undefined,
    alias: string,
  ): ScopedAgentProfileBinding | undefined {
    return scopedBinding(this.snapshot(), parentDefinitionId, alias);
  }

  resolveSelection(input: {
    readonly profile?: string;
    readonly route?: string;
  }): AgentProfileSelection {
    if (input.route === undefined) {
      const profile = input.profile === undefined ? undefined : this.get(input.profile);
      if (profile === undefined) {
        const available = this.list().map((item) => item.name).join(', ');
        const requested = input.profile?.replaceAll('_', '-').toLowerCase();
        const skipped = requested === undefined ? [] : this.relevantEntries().flatMap((entry) =>
          (entry.contribution.skipped ?? []).filter((file) => {
            const stem = file.path.split(/[\\/]/).pop()?.replace(/\.md$/i, '').replaceAll('_', '-').toLowerCase();
            const invalidName = /Invalid agent name "([^"]+)"/.exec(file.reason)?.[1]?.replaceAll('_', '-').toLowerCase();
            return file.profileName?.replaceAll('_', '-').toLowerCase() === requested || stem === requested || invalidName === requested;
          }),
        );
        const explanation = skipped.length > 0
          ? ` Skipped matching agent files: ${skipped.map((file) => `${file.path} was skipped: ${file.reason}`).join('; ')}`
          : '';
        throw new Error2(
          ErrorCodes.PROFILE_UNKNOWN,
          `Unknown agent profile: "${input.profile ?? ''}".${explanation} Available agent profiles: ${available}`,
          { details: { profileName: input.profile, available } },
        );
      }
      return { profile, baseProfile: profile };
    }
    if (!this.flags.enabled(AGENT_PROFILE_ROUTES_FLAG_ID)) {
      throw new Error2(
        ErrorCodes.ROUTE_FEATURE_DISABLED,
        `Agent profile route "${input.route}" cannot be used because agent-profile-routes is disabled`,
        { details: { route: input.route } },
      );
    }
    if (!/^[a-z0-9]+(?:[-_][a-z0-9]+)*(?:\.[a-z0-9]+(?:-[a-z0-9]+)*)+$/.test(input.route)) {
      throw new Error2(ErrorCodes.ROUTE_INVALID_ID, `Invalid agent profile route id: "${input.route}"`, {
        details: { route: input.route },
      });
    }
    const route = this.routes.get(input.route);
    if (route === undefined) {
      const missingBase = this.routeDiagnosticsValue.find(
        (diagnostic) =>
          diagnostic.routeId === input.route && diagnostic.code === ErrorCodes.ROUTE_BASE_MISSING,
      );
      if (missingBase !== undefined) {
        throw new Error2(ErrorCodes.ROUTE_BASE_MISSING, missingBase.message, {
          details: { route: input.route },
        });
      }
      throw new Error2(ErrorCodes.ROUTE_UNKNOWN, `Unknown agent profile route: "${input.route}"`, {
        details: { route: input.route },
      });
    }
    if (input.profile !== undefined && input.profile !== route.profile) {
      throw new Error2(
        ErrorCodes.ROUTE_BASE_MISMATCH,
        `Agent profile route "${route.id}" belongs to "${route.profile}", not "${input.profile}"`,
        { details: { route: route.id, expectedProfile: route.profile, profile: input.profile } },
      );
    }
    return { profile: route.effectiveProfile, baseProfile: this.get(route.profile)!, route };
  }

  inspect(name: string): AgentProfileInspection | undefined {
    return this.inspections.get(name);
  }

  setContribution(id: string, contribution: AgentProfileRegistration['contribution'], priority: number): void {
    this.contributions.set(id, { sourceId: id, priority, contribution });
    if ((!this.tracksSourceReadiness || this.sourceReadyValue) && this.reproject()) {
      this.onDidChangeEmitter.fire(id);
    }
  }

  removeContribution(id: string): void {
    if (!this.contributions.delete(id)) return;
    if ((!this.tracksSourceReadiness || this.sourceReadyValue) && this.reproject()) {
      this.onDidChangeEmitter.fire(id);
    }
  }

  async load(): Promise<void> {
    await this.ready;
  }

  async reload(): Promise<void> {
    await this.ready;
    if (this.reproject()) this.onDidChangeEmitter.fire('catalog');
  }

  async refreshSource(profile: AgentProfile): Promise<void> {
    await this.ready;
    const owner = this.inspect(profile.name);
    if (owner?.profile.definitionId !== profile.definitionId || owner === undefined) {
      throw new Error2(ErrorCodes.REQUEST_INVALID, 'The current profile source is unavailable for tool refresh');
    }
    try {
      await this.registry.refreshSource(owner.sourceId, this.seed.workspaceKey, profile.sourcePath);
      if (!this.reproject()) throw new Error('The current profile catalog could not be projected');
    } catch (error) {
      throw new Error2(ErrorCodes.REQUEST_INVALID, 'The current profile source could not be verified. No tool policy was applied.', { cause: error });
    }
    this.onDidChangeEmitter.fire(owner.sourceId);
  }

  private relevantEntries(): AgentProfileRegistration[] {
    const key = this.seed.workspaceKey;
    return [
      ...this.registry
        .entries()
        .filter((e) => e.workspaceKey === undefined || e.workspaceKey === key),
      ...this.contributions.values(),
    ];
  }

  private disabledNamedProfileNames(): ReadonlySet<string> {
    return new Set(
      this.config.get<DisabledNamedProfilesConfig>(DISABLED_NAMED_PROFILES_SECTION) ?? [],
    );
  }

  private reproject(): boolean {
    try {
      const disabledNamedProfiles = this.disabledNamedProfileNames();
      const projection = projectAgentProfileCatalog({
        entries: this.relevantEntries(),
        disabledNamedProfiles,
        routeBaseMissingCode: ErrorCodes.ROUTE_BASE_MISSING,
        warn: (message) => warnCatalog(this.log, message),
      });
      const resolvable = new Map(projection.resolvableProfiles);
      const publicProfiles = new Map(projection.profiles);
      const inspections = new Map(projection.inspections);
      const routes = new Map(projection.routes);
      const publicRoutes = new Map(projection.publicRoutes);
      const routeDiagnostics = [...projection.routeDiagnostics];
      for (const target of nativeTargets(this.executors.list())) {
        if (disabledNamedProfiles.has(target.name)) continue;
        if (resolvable.has(target.name)) {
          warnCatalog(this.log, `Duplicate agent profile "${target.name}" conflicts with the reserved native engine target; keeping the registered definition.`);
          continue;
        }
        resolvable.set(target.name, target);
        publicProfiles.set(target.name, target);
      }
      const snapshot: AgentProfileCatalogSnapshot = { ...projection.snapshot,
        publicProfiles, resolvableProfiles: resolvable };
      this.resolvable = resolvable;
      this.publicProfiles = publicProfiles;
      this.defaultBindingProfile = projection.snapshot.defaultProfile;
      this.inspections = inspections;
      this.routes = routes;
      this.publicRoutes = publicRoutes;
      this.routeDiagnosticsValue = routeDiagnostics;
      this.snapshotValue = snapshot;
      if (this.sourceReadyValue) this.completeValue = true;
      return true;
    } catch (error) {
      this.log.warn('agent profile catalog reload failed; keeping the last good catalog', {
        error: String(error),
      });
      return false;
    }
  }
}

registerScopedService(
  LifecycleScope.Session,
  ISessionAgentProfileCatalog,
  SessionAgentProfileCatalogService,
  ScopeActivation.OnScopeCreated,
  'sessionAgentProfileCatalog',
);
