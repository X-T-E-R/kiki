import { Disposable } from '#/_base/di/lifecycle';
import { IInstantiationService, ref, type LiveRef } from '#/_base/di/instantiation';
import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { IAgentProfileService, ProfileError, ProfileErrors, type ProfileData } from '#/agent/profile/profile';
import { TOOLS_SECTION, type ToolsConfig } from './configSection';
import { IAgentToolExecutorService } from '#/agent/toolExecutor/toolExecutor';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IConfigService } from '#/app/config/config';
import { ICapabilitySnapshotService } from '#/app/capabilitySnapshot/capabilitySnapshot';
import { MEMORY_SECTION, type MemoryConfig } from '#/app/memory/configSection';
import { admitSendMessageCapability, capabilityToolsSource, optionalCapabilityForTool } from '#/app/optionalCapability/admit';
import { IOptionalCapabilityPolicy } from '#/app/optionalCapability/policy';
import { IShippedAgentProfileManager } from '#/app/shippedAgentProfiles/shippedAgentProfileManager';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionDeliveryService } from '#/session/delivery/delivery';
import { ISessionToolPolicy } from '#/session/sessionToolPolicy/sessionToolPolicy';
import { ISessionToolPolicyGate } from '#/session/sessionToolPolicyGate/sessionToolPolicyGate';
import { CALL_TOOL_NAME, SELECT_TOOLS_TOOL_NAME } from '#/agent/toolSelect/toolSelect';
import type { ToolSource } from '#/tool/toolContract';
import type { MobilePlatform } from '#/_base/node/resourceDefaults';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { MAIN_AGENT_ID } from '#/session/agentLifecycle/agentLifecycle';
import { SUBAGENT_SECTION, type SubagentConfig } from '#/session/subagent/configSection';
import type { SubagentToolPolicy } from '@kiki/agent-profiles/subagentToolPolicy';

import { isToolActiveComposed, type ToolActivationPolicy } from './evaluate';
import { isPlatformDefaultDisabledTool, platformDefaultDisabledTools } from './platformDefaults';
import { IAgentToolPolicyService } from './toolPolicy';
import { isLegacyShippedMessageBinding } from './sendMessageAdmission';

export class AgentToolPolicyService extends Disposable implements IAgentToolPolicyService {
  declare readonly _serviceBrand: undefined;
  private closing = false;
  private noted = false;
  private snapshot: {
    profile?: ProfileData;
    optional?: { value: IOptionalCapabilityPolicy | undefined };
    mobilePlatform?: { value: MobilePlatform | undefined };
    toolsConfig?: { value: ToolsConfig | undefined };
    subagentAllowedTools?: { value: SubagentConfig['allowedTools'] };
    memoryApproval?: { value: MemoryConfig['approval'] };
    computerServers?: readonly string[];
    sessionDisabledTools?: readonly string[];
    explicitProfileGrants?: { profile: ProfileData; value: readonly string[] | undefined };
    cleanPaths?: Map<string, boolean>;
    optionalAdmissions?: Map<string, boolean>;
    sendMessageOverride?: boolean;
  } | undefined;
  private cachedBootstrap: { readonly value: IBootstrapService | undefined } | undefined;
  private cachedOptionalPolicy: { readonly value: IOptionalCapabilityPolicy | undefined } | undefined;
  private cachedShippedProfileManager: { readonly value: IShippedAgentProfileManager | undefined } | undefined;

  constructor(
    @IAgentProfileService private readonly profile: IAgentProfileService,
    @IConfigService private readonly config: IConfigService,
    @ISessionToolPolicy private readonly sessionToolPolicy: ISessionToolPolicy,
    @ISessionToolPolicyGate private readonly toolPolicyGate: ISessionToolPolicyGate,
    @IAgentToolExecutorService toolExecutor: IAgentToolExecutorService,
    @IAgentScopeContext private readonly scope: IAgentScopeContext,
    @IAgentToolRegistryService private readonly registry: IAgentToolRegistryService,
    @ref(ISessionContext) private readonly session: LiveRef<ISessionContext>,
    @ref(ISessionDeliveryService) private readonly delivery: LiveRef<ISessionDeliveryService>,
    @ref(ICapabilitySnapshotService) private readonly capabilities: LiveRef<ICapabilitySnapshotService>,
    @IInstantiationService private readonly instantiation: IInstantiationService,
  ) {
    super();
    if (this.instantiation.onWillDispose !== undefined) {
      this._register(this.instantiation.onWillDispose(() => {
        this.closing = true;
      }));
    }
    this._register(
      toolExecutor.registerToolCallGuard(({ name, source }) => {
        const active =
          name === SELECT_TOOLS_TOOL_NAME || name === CALL_TOOL_NAME
            ? this.isToolActiveForDisclosure(name, source)
            : this.isToolActive(name, source);
        if (active) return undefined;
        const mobilePlatform = this.mobilePlatform();
        if (mobilePlatform === 'ios' && isPlatformDefaultDisabledTool(mobilePlatform, name)) {
          return `Tool "${name}" is disabled by default on iOS because the app sandbox blocks local subprocess execution. Enable it via [tools] restored = ["${name}"], an explicit custom agent profile, or run shell commands on a paired remote Space host.`;
        }
        return `Tool "${name}" is disabled by the active tool policy`;
      }),
    );
  }

  withSnapshot<T>(evaluate: () => T): T {
    if (this.snapshot !== undefined) return evaluate();
    this.snapshot = {};
    try {
      return evaluate();
    } finally {
      this.snapshot = undefined;
    }
  }

  private profileData(): ProfileData {
    if (this.snapshot === undefined) return this.profile.data();
    return this.snapshot.profile ??= this.profile.data();
  }

  isToolActive(name: string, source: ToolSource = 'builtin'): boolean {
    if (source === 'builtin') {
      if (name === 'Merge' && this.scope.isBranch !== true) return false;
      if (name === 'Branch' && (this.scope.isBranch === true || this.scope.agentId !== MAIN_AGENT_ID)) return false;
    }
    const profile = this.profileData();
    const isMainOrBranch = this.scope.parentAgentId === undefined || this.scope.isBranch === true;
    const baseTools = name === 'Merge' && this.scope.isBranch === true && profile.activeToolNames !== undefined && !profile.activeToolNames.includes('Merge') && !profile.activeToolNames.includes('*')
      ? [...profile.activeToolNames, 'Merge']
      : profile.activeToolNames;
    return this.evaluate(
      {
        tools: baseTools,
        toolAllowPolicies: profile.toolAllowPolicies,
        disallowedTools: profile.disallowedTools,
        disabledToolGroups: profile.disabledToolGroups,
        executionRestriction: profile.executionRestriction,
      },
      name,
      source,
      isMainOrBranch ? undefined : this.subagentPolicy(profile.toolOverride?.tools ?? (profile.boundProfile === undefined ? profile.activeToolNames : profile.boundProfile.tools)),
      profile,
    );
  }

  isToolActiveForDisclosure(name: string, source: ToolSource = 'builtin'): boolean {
    if (name !== SELECT_TOOLS_TOOL_NAME && name !== CALL_TOOL_NAME) return this.isToolActive(name, source);
    const profile = this.profileData();
    const isMainOrBranch = this.scope.parentAgentId === undefined || this.scope.isBranch === true;
    return this.evaluate(
      {
        disallowedTools: profile.disallowedTools,
        disabledToolGroups: profile.disabledToolGroups,
        executionRestriction: profile.executionRestriction,
      },
      name,
      source,
      isMainOrBranch ? undefined : this.subagentPolicy(profile.toolOverride?.tools ?? (profile.boundProfile === undefined ? profile.activeToolNames : profile.boundProfile.tools)),
      profile,
    );
  }

  isToolActiveForProfile(
    profile: ToolActivationPolicy,
    name: string,
    source: ToolSource = 'builtin',
  ): boolean {
    if (source === 'builtin' && (name === 'Branch' || name === 'Merge')) return false;
    const data = this.profileData();
    return this.evaluate(
      {
        ...profile,
        executionRestriction: data.executionRestriction ?? profile.executionRestriction,
      },
      name,
      source,
      this.subagentPolicy(profile.tools),
      data,
      profile.tools === undefined ? undefined : profile.tools.filter((entry) => entry !== '*'),
    );
  }

  private subagentPolicy(explicitProfileTools: readonly string[] | undefined): SubagentToolPolicy {
    const allowedTools = this.snapshot === undefined
      ? this.config.get<SubagentConfig>(SUBAGENT_SECTION)?.allowedTools
      : (this.snapshot.subagentAllowedTools ??= {
          value: this.config.get<SubagentConfig>(SUBAGENT_SECTION)?.allowedTools,
        }).value;
    return {
      explicitProfileTools,
      allowedTools,
    };
  }

  private explicitProfileGrants(data: ProfileData): readonly string[] | undefined {
    if (this.snapshot?.explicitProfileGrants?.profile === data) {
      return this.snapshot.explicitProfileGrants.value;
    }
    const grants = new Set<string>();
    for (const item of data.toolOverride?.tools ?? []) {
      if (item !== '*') grants.add(item);
    }
    const bound = data.boundProfile;
    const source = capabilityToolsSource(bound?.toolsSource, bound, (path) => this.cleanDefaultPath(path));
    if (source === 'declared') {
      for (const item of data.toolPolicyBase?.tools ?? bound?.tools ?? []) {
        if (item !== '*') grants.add(item);
      }
    }
    const value = grants.size > 0 ? [...grants] : undefined;
    if (this.snapshot !== undefined) {
      this.snapshot.explicitProfileGrants = { profile: data, value };
    }
    return value;
  }

  private evaluate(
    profile: ToolActivationPolicy,
    name: string,
    source: ToolSource,
    subagent: SubagentToolPolicy | undefined,
    data: ProfileData,
    prospectiveExplicitTools?: readonly string[],
  ): boolean {
    const capabilities = this.capabilities.current;
    const session = this.session.current;
    const optional = this.optionalPolicy();
    const computerServers = this.snapshot === undefined
      ? (typeof optional?.computerServerNames === 'function' ? optional.computerServerNames() : [])
      : (this.snapshot.computerServers ??= typeof optional?.computerServerNames === 'function' ? optional.computerServerNames() : []);
    const capability = optionalCapabilityForTool(name, computerServers);
    const policy = session === undefined || capability === undefined ? undefined : optional;
    let sendMessageAllowListOverride = false;
    if (policy !== undefined && session !== undefined && capability !== undefined) {
      this.note(policy, session.sessionId, session.workspaceId, data);
      const admitKey = `${capability}\0${session.sessionId}\0${session.workspaceId}\0${this.scope.agentId}`;
      let admitted: boolean;
      if (this.snapshot !== undefined && this.snapshot.optionalAdmissions?.has(admitKey)) {
        admitted = this.snapshot.optionalAdmissions.get(admitKey)!;
      } else {
        const request = { sessionId: session.sessionId, workspaceId: session.workspaceId, agentId: this.scope.agentId };
        const admission = capability === 'send_message'
          ? admitSendMessageCapability(policy, request, this.delivery.current?.effectiveMode() ?? 'reply')
          : policy.admit(capability, request);
        admitted = admission.admitted;
        if (this.snapshot !== undefined) {
          (this.snapshot.optionalAdmissions ??= new Map()).set(admitKey, admitted);
        }
      }
      if (!admitted) {
        if (name === 'SendMessage') this.note(policy, session.sessionId, session.workspaceId, data, false);
        return false;
      }
      if (name === 'SendMessage') {
        if (this.snapshot !== undefined && this.snapshot.sendMessageOverride !== undefined) {
          sendMessageAllowListOverride = this.snapshot.sendMessageOverride;
        } else {
          const choice = policy.choice(session.sessionId, 'send_message');
          sendMessageAllowListOverride = choice === 'on' ||
            (choice === 'inherit' && (policy.globalState('send_message').defaultOn || isLegacyShippedMessageBinding(
              data,
              this.delivery.current?.effectiveMode() ?? 'reply',
              (path) => this.cleanDefaultPath(path),
            )));
          if (this.snapshot !== undefined) this.snapshot.sendMessageOverride = sendMessageAllowListOverride;
        }
      }
      if (name === 'MemoryWrite') {
        const approval = this.snapshot === undefined
          ? this.config.get<MemoryConfig>(MEMORY_SECTION)?.approval
          : (this.snapshot.memoryApproval ??= {
              value: this.config.get<MemoryConfig>(MEMORY_SECTION)?.approval,
            }).value;
        if (approval === 'off') return false;
      }
    } else if (capabilities !== undefined && session !== undefined &&
      !capabilities.toolAvailable(name, session.workspaceId, session.sessionId)) return false;
    const effectiveProfile = name === 'SendMessage' && (sendMessageAllowListOverride || isLegacyShippedMessageBinding(
      data,
      this.delivery.current?.effectiveMode() ?? 'reply',
      (path) => this.cleanDefaultPath(path),
    )) ? { ...profile, tools: undefined, toolAllowPolicies: undefined } : profile;
    const globalTools = this.snapshot === undefined
      ? this.config.get<ToolsConfig>(TOOLS_SECTION)
      : (this.snapshot.toolsConfig ??= { value: this.config.get<ToolsConfig>(TOOLS_SECTION) }).value;
    const sessionDisabledTools = this.snapshot === undefined
      ? this.sessionToolPolicy.disabledTools()
      : (this.snapshot.sessionDisabledTools ??= this.sessionToolPolicy.disabledTools());
    const active = isToolActiveComposed(
      {
        workspaceDisabledTools: this.toolPolicyGate.disabledTools,
        platformDefaultDisabledTools: platformDefaultDisabledTools(this.mobilePlatform()),
        profileExplicitlyGrantedTools: prospectiveExplicitTools ?? this.explicitProfileGrants(data),
        profile: effectiveProfile,
        global: globalTools,
        sessionDisabledTools,
        subagent,
        subagentDefault: this.registry.resolve(name)?.subagentDefault,
      },
      name,
      source,
    );
    if (policy !== undefined && session !== undefined && name === 'SendMessage') {
      this.note(policy, session.sessionId, session.workspaceId, data, active);
    }
    return active;
  }

  private mobilePlatform(): MobilePlatform | undefined {
    if (this.snapshot === undefined) return this.lookupMobilePlatform();
    return (this.snapshot.mobilePlatform ??= { value: this.lookupMobilePlatform() }).value;
  }

  private lookupMobilePlatform(): MobilePlatform | undefined {
    if (this.cachedBootstrap === undefined) {
      try {
        this.cachedBootstrap = { value: this.instantiation.invokeFunction((accessor) => accessor.get(IBootstrapService)) ?? undefined };
      } catch {
        this.cachedBootstrap = { value: undefined };
      }
    }
    return this.cachedBootstrap.value?.mobilePlatform;
  }

  private optionalPolicy(): IOptionalCapabilityPolicy | undefined {
    if (this.snapshot === undefined) return this.lookupOptionalPolicy();
    return (this.snapshot.optional ??= { value: this.lookupOptionalPolicy() }).value;
  }

  private lookupOptionalPolicy(): IOptionalCapabilityPolicy | undefined {
    if (this.cachedOptionalPolicy === undefined) {
      try {
        this.cachedOptionalPolicy = { value: this.instantiation.invokeFunction((accessor) => accessor.get(IOptionalCapabilityPolicy)) ?? undefined };
      } catch {
        this.cachedOptionalPolicy = { value: undefined };
      }
    }
    return this.cachedOptionalPolicy.value;
  }

  private cleanDefaultPath(path: string): boolean {
    if (this.snapshot !== undefined) {
      const cached = this.snapshot.cleanPaths?.get(path);
      if (cached !== undefined) return cached;
    }
    if (this.cachedShippedProfileManager === undefined) {
      try {
        this.cachedShippedProfileManager = { value: this.instantiation.invokeFunction((accessor) => accessor.get(IShippedAgentProfileManager)) ?? undefined };
      } catch {
        this.cachedShippedProfileManager = { value: undefined };
      }
    }
    const clean = this.cachedShippedProfileManager.value?.isCleanActivePath(path) === true;
    if (this.snapshot !== undefined) {
      (this.snapshot.cleanPaths ??= new Map()).set(path, clean);
    }
    return clean;
  }

  private note(policy: IOptionalCapabilityPolicy, sessionId: string, workspaceId: string, profile: ProfileData, sendMessageActive?: boolean): void {
    if (this.closing) return;
    const bound = profile.boundProfile;
    const source = capabilityToolsSource(bound?.toolsSource, bound, (path) => this.cleanDefaultPath(path));
    policy.retain(sessionId, this.scope.agentId, {
      workspaceId,
      agentKind: this.scope.parentAgentId === undefined || this.scope.isBranch === true ? 'main' : 'child',
      toolsSource: source,
      declaredTools: source === 'declared' ? [...(profile.toolPolicyBase?.tools ?? bound?.tools ?? [])] : undefined,
      taskTools: profile.toolOverride?.tools === undefined ? undefined : [...profile.toolOverride.tools],
      deliveryMode: this.delivery.current?.effectiveMode() ?? 'reply',
      sendMessageActive,
      modelAlias: profile.modelAlias,
      parentAgentId: this.scope.parentAgentId,
    });
    if (this.noted) return;
    this.noted = true;
    const agentId = this.scope.agentId;
    this._register({ dispose: () => { policy.release(sessionId, agentId); } });
  }

  async setSessionDisabledTools(names: readonly string[]): Promise<void> {
    if (this.profile.data().profileName === undefined) {
      throw new ProfileError(
        ProfileErrors.codes.PROFILE_NOT_BOUND,
        'Cannot set session disabled tools: agent profile is not bound',
      );
    }
    await this.sessionToolPolicy.setDisabledTools(names);
  }

  override dispose(): void | Promise<void> {
    this.closing = true;
    return super.dispose();
  }
}

registerScopedService(
  LifecycleScope.Agent,
  IAgentToolPolicyService,
  AgentToolPolicyService,
  ScopeActivation.OnScopeCreated,
  'toolPolicy',
);
