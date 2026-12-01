import { IAgentProfileService } from '#/agent/profile/profile';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import {
  resolveEffectiveTrustTier,
  type ProviderTrustTier,
  type TrustTierModelSource,
  type TrustTierProviderSource,
} from '#/kosong/provider/trustTier';
import type { IAgentLifecycleService } from '#/session/agentLifecycle/agentLifecycle';
import type { AgentMeta, ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';

const FAIL_CLOSED_TRUST_TIER: ProviderTrustTier = 'untrusted_ephemeral';

/** Resolves an agent's effective trust tier by combining its own model tier with its ancestor chain floor, failing closed on incomplete ancestry or lookup errors. */
export function resolveAgentEffectiveTrustTier(input: {
  readonly modelAlias?: string;
  readonly scope?: Pick<IAgentScopeContext, 'agentId' | 'parentAgentId'>;
  readonly models?: TrustTierModelSource;
  readonly providers?: TrustTierProviderSource;
  readonly lifecycle?: Pick<IAgentLifecycleService, 'get'>;
  readonly metadata?: Pick<ISessionMetadata, 'snapshot'>;
}): ProviderTrustTier {
  const hasBoundModel = input.modelAlias !== undefined && input.modelAlias.trim().length > 0;
  if (input.scope === undefined && hasBoundModel) {
    return FAIL_CLOSED_TRUST_TIER;
  }
  const selfTier = resolveEffectiveTrustTier({
    modelAlias: input.modelAlias,
    models: input.models,
    providers: input.providers,
  });
  if (selfTier === FAIL_CLOSED_TRUST_TIER) return FAIL_CLOSED_TRUST_TIER;
  let cursor: string | undefined = input.scope?.parentAgentId;
  if (cursor === undefined || cursor.trim().length === 0) {
    return selfTier;
  }
  let agents: Readonly<Record<string, AgentMeta>> | undefined;
  if (input.metadata?.snapshot !== undefined) {
    try {
      agents = input.metadata.snapshot().agents;
    } catch {
      return FAIL_CLOSED_TRUST_TIER;
    }
  }
  const ancestorModelAliases: (string | undefined)[] = [];
  const visited = new Set<string>();
  if (input.scope?.agentId !== undefined) visited.add(input.scope.agentId);
  while (cursor !== undefined && cursor.trim().length > 0) {
    const currentId: string = cursor;
    if (visited.has(currentId)) return FAIL_CLOSED_TRUST_TIER;
    visited.add(currentId);
    let handle: ReturnType<IAgentLifecycleService['get']>;
    try {
      handle = input.lifecycle?.get(currentId);
    } catch {
      return FAIL_CLOSED_TRUST_TIER;
    }
    const meta: AgentMeta | undefined = agents !== undefined && Object.hasOwn(agents, currentId)
      ? agents[currentId]
      : undefined;
    let liveModel: string | undefined;
    let liveParent: string | undefined;
    let hasLiveProfile = false;
    let hasLiveScope = false;
    if (handle !== undefined) {
      try {
        const profile = handle.accessor.get(IAgentProfileService);
        if (profile !== undefined) {
          hasLiveProfile = true;
          liveModel = profile.data().modelAlias;
        }
        const scope = handle.accessor.get(IAgentScopeContext);
        if (scope !== undefined) {
          hasLiveScope = true;
          liveParent = scope.parentAgentId;
        }
      } catch {
        return FAIL_CLOSED_TRUST_TIER;
      }
    }
    if (meta === undefined && (!hasLiveProfile || !hasLiveScope)) {
      return FAIL_CLOSED_TRUST_TIER;
    }
    const model = hasLiveProfile ? liveModel ?? meta?.model : meta?.model;
    if (model !== undefined) ancestorModelAliases.push(model);
    cursor = hasLiveScope
      ? liveParent
      : meta?.delegator?.kind === 'agent'
        ? meta.delegator.agentId
        : meta?.parentAgentId ?? undefined;
  }
  return resolveEffectiveTrustTier({
    modelAlias: input.modelAlias,
    models: input.models,
    providers: input.providers,
    ancestorModelAliases,
  });
}
