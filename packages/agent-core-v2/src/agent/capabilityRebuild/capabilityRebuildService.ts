import { Service } from '#/_base/di/service';
import { IInstantiationService } from '#/_base/di/instantiation';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { LifecycleScope } from '#/app/scopes';
import { ICapabilitySnapshotService } from '#/app/capabilitySnapshot/capabilitySnapshot';
import { admitSendMessageCapability } from '#/app/optionalCapability/admit';
import { IOptionalCapabilityPolicy } from '#/app/optionalCapability/policy';
import { IAgentContextInjectorService } from '#/agent/contextInjector/contextInjector';
import { IAgentProfileService } from '#/agent/profile/profile';
import { resolveAgentEffectiveTrustTier } from '#/agent/profile/trustTier';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IAgentToolActivationService } from '#/agent/toolActivation/toolActivation';
import { IModelService } from '#/kosong/model/model';
import { IProviderService } from '#/kosong/provider/provider';
import { isUntrustedTrustTier, type ProviderTrustTier } from '#/kosong/provider/trustTier';
import { IAgentLifecycleService } from '#/session/agentLifecycle/agentLifecycle';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionDeliveryService } from '#/session/delivery/delivery';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { IAgentCapabilityRebuildService } from './capabilityRebuild';

export class AgentCapabilityRebuildService extends Service implements IAgentCapabilityRebuildService {
  declare readonly _serviceBrand: undefined;
  private optionalSeen = false;
  private optionalMemory = false;
  private optionalThread = false;
  private optionalSendMessage = false;
  private optionalUntrusted = false;
  constructor(
    @ICapabilitySnapshotService capabilities: ICapabilitySnapshotService,
    @ISessionContext session: ISessionContext,
    @IAgentProfileService profile: IAgentProfileService,
    @IAgentContextInjectorService injector: IAgentContextInjectorService,
    @IAgentToolActivationService toolActivation: IAgentToolActivationService,
    @IInstantiationService instantiation?: IInstantiationService,
  ) {
    super();
    capabilities.memoryAvailable(session.workspaceId, session.sessionId);
    this._register(injector.register('capabilities_rebuilt', async () => {
      await capabilities.ready;
      const changed = capabilities.refresh(session.workspaceId, session.sessionId);
      const optional = await this.readOptional(instantiation, session, profile);
      let memoryChanged = changed.memory;
      let threadChanged = changed.thread;
      let sendMessageChanged = false;
      let untrustedChanged = false;
      if (optional !== undefined) {
        if (this.optionalSeen) {
          memoryChanged = memoryChanged || optional.memory !== this.optionalMemory;
          threadChanged = threadChanged || optional.thread !== this.optionalThread;
          sendMessageChanged = optional.sendMessage !== this.optionalSendMessage;
          untrustedChanged = optional.untrusted !== this.optionalUntrusted;
        }
        this.optionalSeen = true;
        this.optionalMemory = optional.memory;
        this.optionalThread = optional.thread;
        this.optionalSendMessage = optional.sendMessage;
        this.optionalUntrusted = optional.untrusted;
      }
      if (!memoryChanged && !threadChanged && !sendMessageChanged && !untrustedChanged) return undefined;
      await toolActivation.activate();
      if (memoryChanged) await profile.refreshMemorySnapshot();
      if (untrustedChanged || !memoryChanged) await profile.refreshSystemPrompt(untrustedChanged);
      const features = [memoryChanged ? 'memory' : undefined, threadChanged ? 'thread communication' : undefined, sendMessageChanged ? 'send message' : undefined].filter(Boolean);
      if (features.length === 0) return undefined;
      return `Capability settings changed (${features.join(', ')}). Use the currently available tools; runtime permissions remain enforced.`;
    }));
  }

  private async readOptional(
    instantiation: IInstantiationService | undefined,
    session: ISessionContext,
    profile: IAgentProfileService,
  ): Promise<{ readonly memory: boolean; readonly thread: boolean; readonly sendMessage: boolean; readonly untrusted: boolean } | undefined> {
    if (instantiation === undefined) return undefined;
    let policy: IOptionalCapabilityPolicy | undefined;
    let scope: IAgentScopeContext | undefined;
    let deliveryMode: 'reply' | 'message' = 'reply';
    let models: IModelService | undefined;
    let providers: IProviderService | undefined;
    let lifecycle: IAgentLifecycleService | undefined;
    let metadata: ISessionMetadata | undefined;
    let modelsLookupFailed = false;
    let providersLookupFailed = false;
    let lifecycleLookupFailed = false;
    let metadataLookupFailed = false;
    try {
      instantiation.invokeFunction((accessor) => {
        const found = accessor.get(IOptionalCapabilityPolicy);
        if (found !== undefined && typeof found.admit === 'function' && typeof found.load === 'function') policy = found;
        scope = accessor.get(IAgentScopeContext);
        deliveryMode = accessor.get(ISessionDeliveryService)?.effectiveMode() ?? 'reply';
        try { models = accessor.get(IModelService); } catch { modelsLookupFailed = true; }
        try { providers = accessor.get(IProviderService); } catch { providersLookupFailed = true; }
        try { lifecycle = accessor.get(IAgentLifecycleService); } catch { lifecycleLookupFailed = true; }
        try { metadata = accessor.get(ISessionMetadata); } catch { metadataLookupFailed = true; }
      });
    } catch {
      return undefined;
    }
    if (policy === undefined) return undefined;
    const hasProfileData = typeof profile.data === 'function';
    let modelAlias: string | undefined;
    let profileLookupFailed = false;
    if (hasProfileData) {
      try {
        modelAlias = profile.data()?.modelAlias;
      } catch {
        profileLookupFailed = true;
      }
    }
    const hasParent = scope?.parentAgentId !== undefined && scope.parentAgentId.trim().length > 0;
    const hasModel = modelAlias !== undefined && modelAlias.trim().length > 0;
    const trustLookupBroken =
      profileLookupFailed
      || (hasModel && (modelsLookupFailed || providersLookupFailed))
      || (hasParent && (lifecycleLookupFailed || metadataLookupFailed));
    let trustTier: ProviderTrustTier | undefined;
    if (trustLookupBroken) {
      trustTier = 'untrusted_ephemeral';
    } else if (hasProfileData || hasParent) {
      trustTier = resolveAgentEffectiveTrustTier({
        modelAlias,
        scope,
        models,
        providers,
        lifecycle,
        metadata,
      });
    }
    if (scope !== undefined && typeof policy.retain === 'function') {
      const retained = {
        workspaceId: session.workspaceId,
        agentKind: scope.parentAgentId === undefined || scope.isBranch === true ? 'main' : 'child',
        parentAgentId: scope.parentAgentId,
        trustTier,
      } as const;
      policy.retain(
        session.sessionId,
        scope.agentId,
        hasProfileData ? { ...retained, modelAlias } : retained,
      );
    }
    await policy.load(session.sessionId).catch(() => undefined);
    const request = { sessionId: session.sessionId, workspaceId: session.workspaceId, agentId: scope?.agentId };
    const memoryDecision = policy.admit('memory', request);
    return {
      memory: memoryDecision.admitted,
      thread: policy.admit('thread', request).admitted,
      sendMessage: admitSendMessageCapability(policy, request, deliveryMode).admitted,
      untrusted: isUntrustedTrustTier(trustTier) || memoryDecision.reason === 'untrusted_tier',
    };
  }
}
registerScopedService(LifecycleScope.Agent, IAgentCapabilityRebuildService, AgentCapabilityRebuildService, ScopeActivation.OnScopeCreated, 'capabilityRebuild');
