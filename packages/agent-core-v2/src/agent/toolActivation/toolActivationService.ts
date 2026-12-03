import { type CollectionView } from '#/_base/di/collection';
import { IInstantiationService } from '#/_base/di/instantiation';
import { DisposableStore, type IDisposable } from '#/_base/di/lifecycle';
import { isPromiseLike } from '#/_base/lifecycle/disposer';
import { onUnexpectedError } from '#/_base/errors/unexpectedError';
import { Service } from '#/_base/di/service';
import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { IConfigService } from '#/app/config/config';
import { IEventBus } from '#/app/event/eventBus';
import { IShippedAgentProfileManager } from '#/app/shippedAgentProfiles/shippedAgentProfileManager';
import { IAgentProfileService } from '#/agent/profile/profile';
import { AgentStatusUpdated } from '#/agent/usage/usageEvents';
import { isToolActive } from '#/agent/toolPolicy/evaluate';
import {
  isLegacyShippedMessageBinding as isLegacyShippedSendMessageBinding,
  isSendMessageCapabilityAdmitted,
} from '#/agent/toolPolicy/sendMessageAdmission';
import { IAgentToolPolicyService, withToolPolicySnapshot } from '#/agent/toolPolicy/toolPolicy';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { AgentToolContribution } from '#/agent/toolRegistry/toolContribution';
import { ISessionToolPolicyGate } from '#/session/sessionToolPolicyGate/sessionToolPolicyGate';
import { ISessionDeliveryService } from '#/session/delivery/delivery';
import { IAgentRuntimeService } from '#/agent/runtimeBinding/agentRuntime';

import { IOptionalCapabilityPolicy } from '#/app/optionalCapability/policy';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { IAgentToolActivationService } from './toolActivation';
import { toolGroupForName } from '#/agent/toolRegistry/toolGroups';

const SEND_MESSAGE_TOOL_NAME = 'SendMessage';
const METER_STATUS_KEYS: ReadonlySet<string> = new Set([
  'usage',
  'contextTokens',
  'maxContextTokens',
  'contextStrategy',
  'contextStrategySource',
  'autoCompactTokens',
  'autoCompactSource',
  'effectiveMaxContextTokens',
  'reservedContextTokens',
  'thinkingEffort',
]);

function isMeterOnlyStatus(event: AgentStatusUpdated | undefined): boolean {
  if (event === undefined) return false;
  let meter = false;
  for (const [key, value] of Object.entries(event)) {
    if (key === 'type' || key === 'time' || value === undefined) continue;
    if (!METER_STATUS_KEYS.has(key)) return false;
    meter = true;
  }
  return meter;
}

export class AgentToolActivationService extends Service implements IAgentToolActivationService {
  declare readonly _serviceBrand: undefined;
  private closing = false;
  private readonly externalSubscriptions = this._register(new DisposableStore());

  private readonly registrations = new Map<AgentToolContribution, IDisposable>();

  constructor(
    @IInstantiationService private readonly instantiationService: IInstantiationService,
    @IAgentToolRegistryService private readonly toolRegistry: IAgentToolRegistryService,
    @IAgentProfileService private readonly profile: IAgentProfileService,
    @IAgentToolPolicyService private readonly policyService: IAgentToolPolicyService,
    @ISessionToolPolicyGate private readonly toolPolicyGate: ISessionToolPolicyGate,
    @IAgentRuntimeService private readonly runtime: IAgentRuntimeService,
    @IEventBus eventBus: IEventBus,
    @IConfigService config: IConfigService,
    @ISessionDeliveryService private readonly delivery: ISessionDeliveryService,
    @IShippedAgentProfileManager private readonly shippedProfiles: IShippedAgentProfileManager,
    @AgentToolContribution private readonly contributions: CollectionView<AgentToolContribution>,
  ) {
    super();
    if (this.instantiationService.onWillDispose !== undefined) {
      this._register(this.instantiationService.onWillDispose(() => {
        this.closing = true;
        const cleared = this.externalSubscriptions.clear();
        if (isPromiseLike(cleared)) cleared.catch(onUnexpectedError);
      }));
    }
    this.externalSubscriptions.add(
      eventBus.subscribe(AgentStatusUpdated, (event) => {
        if (isMeterOnlyStatus(event)) return;
        this.refreshConditionalRecords();
      }),
    );
    this.externalSubscriptions.add(delivery.onDidChangeEffective(() => {
      this.refreshConditionalRecords();
    }));
    this.externalSubscriptions.add(this.runtime.onDidChange(() => {
      this.refreshRuntimeRecords();
    }));
    this.externalSubscriptions.add(config.onDidSectionChange(() => {
      this.refreshConditionalRecords();
    }));
    this.externalSubscriptions.add(
      this.contributions.onDidChange((change) => {
        this.activateRecords(change.added);
        for (const record of change.removed) {
          this.deactivateRecord(record);
        }
      }),
    );
    const capability = this.optionalCapabilityPolicy();
    if (capability !== undefined) this.externalSubscriptions.add(capability.onDidChange(() => { this.refreshConditionalRecords(); }));
    this.externalSubscriptions.add(this.toolPolicyGate.onDidChange(() => { this.refreshConditionalRecords(); }));
    this._register(this.toolRegistry.registerPreparation(() => this.activate()));
  }

  async activate(): Promise<void> {
    if (this.closing) return;
    await this.shippedProfiles.ready;
    if (this.closing) return;
    await this.awaitCapabilityDocument();
    if (this.closing) return;
    this.refreshConditionalRecords();
  }

  override dispose(): void | Promise<void> {
    this.closing = true;
    const cleared = this.externalSubscriptions.clear();
    if (isPromiseLike(cleared)) cleared.catch(onUnexpectedError);
    return super.dispose();
  }

  private optionalCapabilityPolicy(): IOptionalCapabilityPolicy | undefined {
    try {
      return this.instantiationService.invokeFunction((accessor) => accessor.get(IOptionalCapabilityPolicy)) ?? undefined;
    } catch {
      return undefined;
    }
  }

  private async awaitCapabilityDocument(): Promise<void> {
    const policy = this.optionalCapabilityPolicy();
    if (policy === undefined) return;
    let sessionId: string | undefined;
    try {
      sessionId = this.instantiationService.invokeFunction((accessor) => accessor.get(ISessionContext))?.sessionId;
    } catch {
      sessionId = undefined;
    }
    if (sessionId === undefined) return;
    await policy.load(sessionId).catch(() => undefined);
  }

  capabilities(): ReturnType<IAgentToolActivationService['capabilities']> {
    return this.instantiationService.invokeFunction((accessor) => this.contributions.items.map((record) => ({
      name: record.options.name,
      source: record.options.source ?? 'builtin',
      category: record.options.domain ?? 'other',
      group: toolGroupForName(record.options.name),
      runtimeAvailable: this.runtimeAllows(record),
      conditionAvailable: record.options.when?.(accessor) ?? true,
    })));
  }

  private activateRecords(records: readonly AgentToolContribution[]): void {
    if (this.closing || records.length === 0) return;
    withToolPolicySnapshot(this.policyService, () => { this.activateRecordsInSnapshot(records); });
  }

  private activateRecordsInSnapshot(records: readonly AgentToolContribution[]): void {
    if (this.closing) return;
    const data = this.profile.data();
    const policy = {
      tools: data.activeToolNames,
      toolAllowPolicies: data.toolAllowPolicies,
      disallowedTools: data.disallowedTools,
      disabledToolGroups: data.disabledToolGroups,
    };
    const workspaceVeto = { disallowedTools: this.toolPolicyGate.disabledTools };
    this.instantiationService.invokeFunction((accessor) => {
      for (const record of records) {
        const { id, options } = record;
        const source = options.source ?? 'builtin';
        if (this.toolRegistry.resolve(options.name) !== undefined) continue;
        if (!this.runtimeAllows(record)) continue;
        if (!isToolActive(workspaceVeto, options.name, source)) continue;
        const policyActive = this.policyService.isToolActiveForDisclosure(options.name, source);
        const compatibilityActive = options.name === SEND_MESSAGE_TOOL_NAME &&
          isSendMessageCapabilityAdmitted(accessor) &&
          this.isLegacyShippedMessageBinding(policy, options.name, source);
        if (!policyActive && !compatibilityActive) continue;
        if (options.when !== undefined && !options.when(accessor)) continue;
        const tool = accessor.get(id);
        const registration = this.toolRegistry.register(tool, {
          source: options.source,
          disclosure: options.disclosure,
        });
        this.registrations.set(record, registration);
        this._register(registration);
      }
    });
  }

  private isLegacyShippedMessageBinding(
    policy: {
      readonly tools?: readonly string[];
      readonly toolAllowPolicies?: readonly (readonly string[])[];
      readonly disallowedTools?: readonly string[];
      readonly disabledToolGroups?: readonly import('@kiki/agent-profiles/toolGroups').ToolGroupId[];
    },
    name: string,
    source: 'builtin' | 'user' | 'mcp' | 'plugin',
  ): boolean {
    if (name !== SEND_MESSAGE_TOOL_NAME) return false;
    if (
      !isLegacyShippedSendMessageBinding(
        this.profile.data(),
        this.delivery.effectiveMode(),
        (definitionId) => this.shippedProfiles.isCleanActivePath(definitionId),
      )
    ) return false;
    return this.policyService.isToolActiveForProfile({ ...policy, tools: undefined }, name, source);
  }

  private refreshRuntimeRecords(): void {
    this.refreshConditionalRecords();
  }

  private refreshConditionalRecords(): void {
    if (this.closing) return;
    const records = this.contributions.items;
    if (records.length === 0) return;
    withToolPolicySnapshot(this.policyService, () => {
      const data = this.profile.data();
      const policy = {
        tools: data.activeToolNames,
        toolAllowPolicies: data.toolAllowPolicies,
        disallowedTools: data.disallowedTools,
        disabledToolGroups: data.disabledToolGroups,
      };
      const workspaceVeto = { disallowedTools: this.toolPolicyGate.disabledTools };
      this.instantiationService.invokeFunction((accessor) => {
        for (const record of records) {
          const { id, options } = record;
          const source = options.source ?? 'builtin';
          const runtimeAllowed = this.runtimeAllows(record);
          const workspaceAllowed = runtimeAllowed && isToolActive(workspaceVeto, options.name, source);
          const policyActive = workspaceAllowed && this.policyService.isToolActiveForDisclosure(options.name, source);
          const whenAllowed = policyActive ? (options.when?.(accessor) ?? true) : false;
          if (!policyActive || !whenAllowed) {
            this.deactivateRecord(record);
            if (
              !runtimeAllowed ||
              !workspaceAllowed ||
              options.name !== SEND_MESSAGE_TOOL_NAME ||
              this.toolRegistry.resolve(options.name) !== undefined ||
              !isSendMessageCapabilityAdmitted(accessor) ||
              !this.isLegacyShippedMessageBinding(policy, options.name, source) ||
              (options.when !== undefined && !options.when(accessor))
            ) {
              continue;
            }
          }
          if (this.toolRegistry.resolve(options.name) !== undefined) continue;
          const tool = accessor.get(id);
          const registration = this.toolRegistry.register(tool, {
            source: options.source,
            disclosure: options.disclosure,
          });
          this.registrations.set(record, registration);
          this._register(registration);
        }
      });
    });
  }

  private runtimeAllows(record: AgentToolContribution): boolean {
    const required = record.options.requiredRuntimeCapabilities;
    return required === undefined || this.runtime.isAvailable(required);
  }

  private deactivateRecord(record: AgentToolContribution): void {
    if (this.closing) return;
    const registration = this.registrations.get(record);
    if (registration === undefined) return;
    this.registrations.delete(record);
    const result = registration.dispose();
    if (isPromiseLike(result)) result.catch(onUnexpectedError);
  }
}

registerScopedService(
  LifecycleScope.Agent,
  IAgentToolActivationService,
  AgentToolActivationService,
  ScopeActivation.OnScopeCreated,
  'toolActivation',
);
