import { Disposable } from '#/_base/di/lifecycle';
import { IInstantiationService, ref, type LiveRef } from '#/_base/di/instantiation';
import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { IAgentProfileService, ProfileError, ProfileErrors, type ProfileData } from '#/agent/profile/profile';
import { TOOLS_SECTION, type ToolsConfig } from './configSection';
import { IAgentToolExecutorService } from '#/agent/toolExecutor/toolExecutor';
import { getAgentToolContributions } from '#/agent/toolRegistry/toolContribution';
import { knownGroupedToolNames } from '#/agent/toolRegistry/toolGroups';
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
import {
  isToolActive as isProfileToolActive,
  isToolExplicitlyNamed,
} from '@kiki/agent-profiles/toolPolicy';
import {
  stripDeniedNativeEffectsFromDescriptor,
  type NativeToolDescriptor,
  type NativeToolEffect,
} from '#/kosong/protocol/nativeTools';
import picomatch from 'picomatch';
import { OPTIONAL_CAPABILITIES_SECTION, type OptionalCapabilitiesConfig } from '#/app/optionalCapability/configSection';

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
  private nativeSuppressedLocalToolKeys: ReadonlySet<string> = new Set();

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

  isToolActive(name: string, source: ToolSource = 'builtin', computerActions?: readonly string[]): boolean {
    if (source === 'builtin') {
      if (name === 'Merge' && this.scope.isBranch !== true) return false;
      if (name === 'Branch' && (this.scope.isBranch === true || this.scope.agentId !== MAIN_AGENT_ID)) return false;
    }
    const profile = this.profileData();
    const isMainOrBranch = name.startsWith('plugin__kiki_dive__') ? this.scope.agentId === MAIN_AGENT_ID
      : this.scope.parentAgentId === undefined || this.scope.isBranch === true;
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
      undefined,
      computerActions,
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

  setNativeSuppressedLocalTools(names: readonly string[]): void {
    const next = new Set(names.map((name) => name.toLowerCase()));
    if (
      next.size === this.nativeSuppressedLocalToolKeys.size &&
      [...next].every((key) => this.nativeSuppressedLocalToolKeys.has(key))
    ) {
      return;
    }
    this.nativeSuppressedLocalToolKeys = next;
  }

  isLocalToolSuppressedByNative(name: string): boolean {
    return this.nativeSuppressedLocalToolKeys.has(name.toLowerCase());
  }

  isNativeToolAllowed(descriptor: NativeToolDescriptor): boolean {
    return this.admitNativeToolDescriptor(descriptor) !== undefined;
  }

  admitNativeToolDescriptor(descriptor: NativeToolDescriptor): NativeToolDescriptor | undefined {
    return this.withSnapshot(() => {
      const data = this.profileData();
      const effects = this.nativeEffectsForDescriptor(descriptor);
      if (effects.length === 0) return undefined;
      const deniedEffects: NativeToolEffect[] = [];
      for (const effect of effects) {
        if (!this.isNativeEffectAllowed(effect, data, descriptor.mcpServerLabel)) deniedEffects.push(effect);
      }
      if (deniedEffects.length === 0) return descriptor;
      if (deniedEffects.length === effects.length) return undefined;
      return stripDeniedNativeEffectsFromDescriptor(
        descriptor.effects !== undefined && descriptor.effects.length > 0
          ? descriptor
          : { ...descriptor, effects },
        deniedEffects,
      );
    });
  }

  private nativeEffectsForDescriptor(descriptor: NativeToolDescriptor): readonly NativeToolEffect[] {
    if (Array.isArray(descriptor.effects) && descriptor.effects.length > 0) {
      return descriptor.effects;
    }
    const categories: readonly NativeToolEffect['category'][] = descriptor.categories.length > 0
      ? descriptor.categories
      : descriptor.category !== undefined
        ? [descriptor.category]
        : ['custom'];
    return categories.map((category) => ({
      category,
      policyNames: uniqueNonEmptyStrings([
        descriptor.policyName,
        descriptor.rawType,
        descriptor.rawName,
        ...descriptor.matchNames,
      ]),
      source: 'explicit',
    }));
  }

  private isNativeEffectAllowed(
    effect: NativeToolEffect,
    data: ProfileData,
    mcpServerLabel: string | undefined,
  ): boolean {
    const category = effect.category;
    const names = uniqueNonEmptyStrings(effect.policyNames);
    if (names.length === 0) return false;
    if (data.executionRestriction === 'research-readonly' && category !== 'web') {
      return false;
    }
    if (category === 'web' && !this.isNativeWebCapabilityAdmitted(data)) {
      return false;
    }

    const disabledGroups = data.disabledToolGroups;
    if (disabledGroups !== undefined && disabledGroups.length > 0) {
      const explicitlyNamed = names.some((name) =>
        isToolExplicitlyNamed(data.activeToolNames, name, 'builtin'));
      if (category === 'web' && disabledGroups.includes('web') && !explicitlyNamed) {
        return false;
      }
      if (category === 'code' && disabledGroups.includes('shell') && !explicitlyNamed) {
        return false;
      }
    }

    const globalTools = this.nativeGlobalToolsConfig();
    const sessionDisabledTools = this.snapshot === undefined
      ? this.sessionToolPolicy.disabledTools()
      : (this.snapshot.sessionDisabledTools ??= this.sessionToolPolicy.disabledTools());
    const denyLists: (readonly string[] | undefined)[] = [
      this.toolPolicyGate.disabledTools,
      platformDefaultDisabledTools(this.mobilePlatform()),
      data.disallowedTools,
      globalTools?.disabled,
      sessionDisabledTools,
    ];
    if (category === 'mcp') {
      for (const denyList of denyLists) {
        if (denyList === undefined || denyList.length === 0) continue;
        if (isMcpEffectDeniedByList(denyList, mcpServerLabel, names)) {
          return false;
        }
      }
    } else {
      for (const denyList of denyLists) {
        if (denyList === undefined || denyList.length === 0) continue;
        if (
          hasNativeWildcard(denyList) ||
          names.some((name) => !isProfileToolActive({ disallowedTools: denyList }, name, 'builtin'))
        ) {
          return false;
        }
      }
    }

    const isMainOrBranch = this.scope.parentAgentId === undefined || this.scope.isBranch === true;
    const subagentAllowed = isMainOrBranch ? undefined : this.subagentPolicy(undefined).allowedTools;
    const allowLists: (readonly string[] | undefined)[] = [
      data.activeToolNames,
      ...(data.toolAllowPolicies ?? []),
      globalTools?.enabled !== undefined && globalTools.enabled.length > 0 ? globalTools.enabled : undefined,
      subagentAllowed !== undefined && subagentAllowed.length > 0 ? subagentAllowed : undefined,
    ];
    for (const allowList of allowLists) {
      if (allowList === undefined || allowList.includes('*')) continue;
      const permitted = category === 'mcp'
        ? this.isMcpEffectAllowedByList(allowList, mcpServerLabel, names)
        : hasNativeWildcard(allowList) ||
          names.some((name) => isProfileToolActive({ tools: allowList }, name, 'builtin'));
      if (!permitted) return false;
    }
    return true;
  }

  private isMcpEffectAllowedByList(
    allowList: readonly string[],
    serverLabel: string | undefined,
    names: readonly string[],
  ): boolean {
    const rawAllowTargets = serverLabel !== undefined
      ? uniqueNonEmptyStrings([serverLabel, 'mcp', 'NativeMcp'])
      : names;
    for (const rawPattern of allowList) {
      const trimmed = rawPattern.trim();
      if (trimmed.length === 0) continue;
      const lower = trimmed.toLowerCase();
      if (lower.startsWith('mcp__')) {
        if (matchesMcpNamespacePattern(trimmed, serverLabel)) return true;
        continue;
      }
      if (isReservedNonMcpNamespace(lower) || NATIVE_NAME_GLOB_RE.test(trimmed)) {
        continue;
      }
      if (
        rawAllowTargets.some((target) => target.toLowerCase() === lower) &&
        !this.isReservedNonMcpAllowLiteral(lower)
      ) {
        return true;
      }
    }
    return false;
  }

  private isReservedNonMcpAllowLiteral(lower: string): boolean {
    if (RESERVED_NON_MCP_ALLOW_LOWER_NAMES.has(lower) || isReservedNativeProtocolName(lower)) {
      return true;
    }
    for (const contribution of getAgentToolContributions()) {
      if (contribution.options.source !== 'mcp' && contribution.options.name.toLowerCase() === lower) {
        return true;
      }
    }
    if (typeof this.registry.listReferences === 'function') {
      for (const ref of this.registry.listReferences()) {
        if (ref.source !== 'mcp' && ref.name.toLowerCase() === lower) {
          return true;
        }
      }
    }
    return false;
  }

  private isNativeWebCapabilityAdmitted(data: ProfileData): boolean {
    const session = this.session.current;
    const optional = this.optionalPolicy();
    if (session !== undefined && optional !== undefined) {
      this.note(optional, session.sessionId, session.workspaceId, data);
      const admitKey = `web\0${session.sessionId}\0${session.workspaceId}\0${this.scope.agentId}`;
      if (this.snapshot !== undefined && this.snapshot.optionalAdmissions?.has(admitKey)) {
        return this.snapshot.optionalAdmissions.get(admitKey)!;
      }
      const admitted = optional.admit('web', {
        sessionId: session.sessionId,
        workspaceId: session.workspaceId,
        agentId: this.scope.agentId,
      }).admitted;
      if (this.snapshot !== undefined) {
        (this.snapshot.optionalAdmissions ??= new Map()).set(admitKey, admitted);
      }
      return admitted;
    }
    try {
      return this.config.get<OptionalCapabilitiesConfig>(OPTIONAL_CAPABILITIES_SECTION)?.web?.allowed !== false;
    } catch {
      return false;
    }
  }

  private nativeGlobalToolsConfig(): ToolsConfig | undefined {
    return this.snapshot === undefined
      ? this.config.get<ToolsConfig>(TOOLS_SECTION)
      : (this.snapshot.toolsConfig ??= { value: this.config.get<ToolsConfig>(TOOLS_SECTION) }).value;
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
    computerActions?: readonly string[],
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
      if (name.startsWith('plugin__kiki_dive__') && policy.choice(session.sessionId, 'computer') === 'off') return false;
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
        computerActions,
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

const NATIVE_NAME_GLOB_RE = /[*?[\]{}]/;
const NATIVE_WILDCARD_PATTERN = 'native__*';
const RESERVED_NON_MCP_ALLOW_LOWER_NAMES: ReadonlySet<string> = new Set([
  ...knownGroupedToolNames().map((name) => name.toLowerCase()),
  'clock',
  'newcontextwindow',
  'readmessagehistory',
  'nativeimage',
  'nativecode',
  'nativefiles',
  'googlesearchretrieval',
]);

const RESERVED_NATIVE_PROTOCOL_PREFIXES: readonly string[] = [
  'web_search',
  'web_fetch',
  'code_execution',
  'code_interpreter',
  'image_generation',
  'file_search',
  'x_search',
  'google_search',
  'googlesearch',
  'url_context',
  'urlcontext',
  'codeexecution',
  'filesearch',
];

function isReservedNativeProtocolName(lower: string): boolean {
  for (const prefix of RESERVED_NATIVE_PROTOCOL_PREFIXES) {
    if (lower === prefix || lower.startsWith(`${prefix}_`) || lower.startsWith(`${prefix}-`)) {
      return true;
    }
  }
  return false;
}

function hasNativeWildcard(patterns: readonly string[]): boolean {
  return patterns.some((pattern) => pattern.trim().toLowerCase() === NATIVE_WILDCARD_PATTERN);
}

function isReservedNonMcpNamespace(lowerPattern: string): boolean {
  return (
    lowerPattern.startsWith('native__') ||
    lowerPattern.startsWith('browser__') ||
    lowerPattern.startsWith('plugin__')
  );
}

function matchesMcpNamespacePattern(pattern: string, serverLabel: string | undefined): boolean {
  const lower = pattern.toLowerCase();
  if (lower === 'mcp__*') return true;
  if (!pattern.endsWith('__*')) return false;
  const serverPattern = pattern.slice('mcp__'.length, -'__*'.length);
  if (serverPattern.length === 0 || serverLabel === undefined || serverLabel.length === 0) {
    return false;
  }
  if (!NATIVE_NAME_GLOB_RE.test(serverPattern)) {
    return serverLabel.toLowerCase() === serverPattern.toLowerCase();
  }
  if (!serverPattern.includes('__') && serverLabel.includes('__')) {
    return false;
  }
  try {
    return picomatch.isMatch(serverLabel, serverPattern, { nocase: true });
  } catch {
    return false;
  }
}

function isMcpEffectDeniedByList(
  denyList: readonly string[],
  serverLabel: string | undefined,
  names: readonly string[],
): boolean {
  const labelTargets = serverLabel !== undefined
    ? uniqueNonEmptyStrings(['mcp', 'NativeMcp', serverLabel, ...names])
    : uniqueNonEmptyStrings(['mcp', 'NativeMcp', ...names]);
  for (const rawPattern of denyList) {
    const trimmed = rawPattern.trim();
    if (trimmed.length === 0) continue;
    const lower = trimmed.toLowerCase();
    if (trimmed === '*' || lower === NATIVE_WILDCARD_PATTERN) return true;
    if (lower.startsWith('mcp__')) {
      if (lower === 'mcp__*' || trimmed.endsWith('__*')) {
        if (matchesMcpNamespacePattern(trimmed, serverLabel)) return true;
        continue;
      }
      if (
        !NATIVE_NAME_GLOB_RE.test(trimmed) &&
        serverLabel !== undefined &&
        serverLabel.toLowerCase() === lower
      ) {
        return true;
      }
      continue;
    }
    if (isReservedNonMcpNamespace(lower)) {
      if (
        !NATIVE_NAME_GLOB_RE.test(trimmed) &&
        serverLabel !== undefined &&
        serverLabel.toLowerCase() === lower
      ) {
        return true;
      }
      continue;
    }
    if (labelTargets.some((target) => matchesNativeToolPattern(target, trimmed))) {
      return true;
    }
  }
  return false;
}

function uniqueNonEmptyStrings(values: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (value === undefined || value.length === 0 || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function matchesNativeToolPattern(name: string, pattern: string): boolean {
  const trimmed = pattern.trim();
  if (trimmed.length === 0 || name.length === 0) return false;
  if (trimmed.toLowerCase() === name.toLowerCase()) return true;
  if (!NATIVE_NAME_GLOB_RE.test(trimmed)) return false;
  try {
    return picomatch.isMatch(name, trimmed, { nocase: true });
  } catch {
    return false;
  }
}

registerScopedService(
  LifecycleScope.Agent,
  IAgentToolPolicyService,
  AgentToolPolicyService,
  ScopeActivation.OnScopeCreated,
  'toolPolicy',
);
