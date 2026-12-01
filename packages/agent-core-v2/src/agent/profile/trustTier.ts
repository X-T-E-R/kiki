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

/** Resolves an agent's effective trust tier by combining its own model tier with its ancestor chain floor. */
export function resolveAgentEffectiveTrustTier(input: {
  readonly modelAlias?: string;
  readonly scope?: Pick<IAgentScopeContext, 'agentId' | 'parentAgentId'>;
  readonly models?: TrustTierModelSource;
  readonly providers?: TrustTierProviderSource;
  readonly lifecycle?: Pick<IAgentLifecycleService, 'get'>;
  readonly metadata?: Pick<ISessionMetadata, 'snapshot'>;
}): ProviderTrustTier {
  const ancestorModelAliases: (string | undefined)[] = [];
  const visited = new Set<string>();
  if (input.scope?.agentId !== undefined) visited.add(input.scope.agentId);
  let cursor: string | undefined = input.scope?.parentAgentId;
  if (cursor === undefined || cursor.length === 0) {
    return resolveEffectiveTrustTier({
      modelAlias: input.modelAlias,
      models: input.models,
      providers: input.providers,
    });
  }
  let agents: Readonly<Record<string, AgentMeta>> | undefined;
  try {
    agents = input.metadata?.snapshot?.().agents;
  } catch {
  }
  while (cursor !== undefined && cursor.length > 0 && !visited.has(cursor)) {
    const currentId: string = cursor;
    visited.add(currentId);
    const handle = input.lifecycle?.get(currentId);
    let liveModel: string | undefined;
    let liveParent: string | undefined;
    if (handle !== undefined) {
      try {
        liveModel = handle.accessor.get(IAgentProfileService)?.data().modelAlias;
      } catch {
      }
      try {
        liveParent = handle.accessor.get(IAgentScopeContext)?.parentAgentId;
      } catch {
      }
    }
    const meta: AgentMeta | undefined = agents?.[currentId];
    const model = liveModel ?? meta?.model;
    if (model !== undefined) ancestorModelAliases.push(model);
    cursor = liveParent ?? (meta?.delegator?.kind === 'agent' ? meta.delegator.agentId : meta?.parentAgentId ?? undefined);
  }
  return resolveEffectiveTrustTier({
    modelAlias: input.modelAlias,
    models: input.models,
    providers: input.providers,
    ancestorModelAliases,
  });
}
