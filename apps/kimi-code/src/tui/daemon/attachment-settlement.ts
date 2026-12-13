import type { PromptStatus } from '@kiki/protocol';

import type { SessionController } from '@kiki/session-core/session/sessionController';
import type { SessionViewState } from '@kiki/session-core/session/transcript/types';

function durableReceipt(ingress: SessionViewState['durableIngress'], agentId: string, promptId: string) {
  return ingress?.findLast((item) => (item.agent_id ?? 'main') === agentId && item.prompt_id === promptId);
}

export function steerOwnsMedia(
  controller: SessionController,
  agentId: string,
  { outcome, promptId }: Awaited<ReturnType<SessionController['sendPromptNow']>>,
): boolean {
  if (outcome === 'accepted' || outcome === 'steered' || outcome === 'started' || outcome === 'queued') return true;
  // Durable ingress persists the payload before returning, even while admission is deferred.
  return durableReceipt(controller.getDurableIngress(), agentId, promptId)?.admission !== undefined;
}

export interface AttachmentSettlementIdentity {
  readonly agentId?: string;
  readonly promptId?: string;
  readonly turnId?: string;
  readonly promptState?: PromptStatus;
  readonly seenQueued?: boolean;
}

export type AttachmentSettlementProjection = 'pending' | 'active' | 'terminal';

export function projectAttachmentSettlement(
  identity: AttachmentSettlementIdentity,
  view: SessionViewState,
  viewAgentId = 'main',
): AttachmentSettlementProjection {
  if (view.resyncing || view.resyncFailed) return 'pending';
  const { agentId = 'main', promptId, turnId } = identity;
  if (turnId !== undefined) {
    return agentId === viewAgentId && view.turnTail?.turnId === turnId ? 'terminal' : 'pending';
  }
  if (promptId === undefined) return 'pending';
  // Main publishes the session's receipts, including cancellations with no agent transcript op.
  if (viewAgentId === 'main') {
    const receipt = durableReceipt(view.durableIngress, agentId, promptId);
    if (receipt?.admission === 'failed' || receipt?.admission === 'cancelled' ||
        receipt?.delivery_state === 'failed' || receipt?.delivery_state === 'cancelled' ||
        receipt?.turn_result !== undefined || (receipt?.admission === 'admitted' && receipt.status === 'blocked')) {
      return 'terminal';
    }
  }
  if (agentId !== viewAgentId) return 'pending';
  if (view.activePromptId === promptId || view.queuedPromptIds.includes(promptId)) return 'active';
  // A delivered steer can carry the client prompt ID only as its turn-owned message ID.
  const user = view.blocks.find((block) => block.kind === 'user' &&
    (block.promptId === promptId || (block.promptId === undefined && block.turnId !== undefined && block.userMessageId === promptId)));
  if (user?.kind !== 'user') {
    if (identity.seenQueued) return 'terminal';
    return identity.promptState === undefined ? 'pending' : 'active';
  }
  return user.promptStatus === undefined && user.steerStatus === undefined ? 'terminal' : 'active';
}
