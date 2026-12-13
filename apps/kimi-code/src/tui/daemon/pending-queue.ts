import type { SessionController } from '@kiki/session-core/session/sessionController';
import { latestTurnId } from '@kiki/session-core/session';
import {
  isModelSwitchQueueId,
  isQuarantinedDeliveryReason,
  modelSwitchOperationIdFromQueueId,
  projectSessionQueue,
  resolveModelSwitchQueueIndex,
} from '@kiki/session-core/session/modelSwitchQueue';
import {
  isOrdinaryQueueItem,
  queuedPromptPreviews,
} from '@kiki/session-core/session/transcript/selectors';
import type { PendingSteer } from '@kiki/session-core/session/transcript/steer';
import type { Block, SessionViewState, UserBlock } from '@kiki/session-core/session/transcript/types';

import type { QueueBannerItem, QueueBannerPhase } from '#/tui/components/chrome/queue-banner';
import { DURABLE_STEER_ADMISSION_WAIT_MS } from '#/tui/constant/rendering';

interface PendingQueueEntry {
  readonly promptId: string;
  readonly userMessageId?: string;
  readonly phase: QueueBannerPhase;
  readonly preview: string;
  readonly createdAt?: string;
  readonly queuePosition?: number;
  readonly orderIndex: number;
  readonly withdrawable: boolean;
  readonly acceleratable: boolean;
}

interface QueuedEntry extends PendingQueueEntry {
  readonly canonicalIndex: number;
  readonly editable: boolean;
}

export interface FocusedPendingProjection {
  readonly bannerItems: readonly QueueBannerItem[];
  readonly ingress?: ReturnType<SessionController['getDurableIngress']>;
  readonly queuedItems: readonly QueuedEntry[];
  readonly bannerOwnedPromptIds: ReadonlySet<string>;
  readonly bannerOwnedUserMessageIds: ReadonlySet<string>;
  readonly recallCandidateId: string | undefined;
  readonly acceleratablePromptIds: readonly string[];
}

function compareSubmissionOrder(a: PendingQueueEntry, b: PendingQueueEntry): number {
  const aTime = a.createdAt === undefined ? Number.NaN : Date.parse(a.createdAt);
  const bTime = b.createdAt === undefined ? Number.NaN : Date.parse(b.createdAt);
  if (Number.isFinite(aTime) && Number.isFinite(bTime) && aTime !== bTime) {
    return aTime - bTime;
  }
  if (a.queuePosition !== undefined && b.queuePosition !== undefined && a.queuePosition !== b.queuePosition) {
    return a.queuePosition - b.queuePosition;
  }
  return a.orderIndex - b.orderIndex;
}

function hasVisibleRunningTool(view: SessionViewState): boolean {
  if (!view.busy) return false;
  const liveTurnId = latestTurnId(view.blocks);
  return view.blocks.some(
    (block) =>
      block.kind === 'tool' &&
      block.status === 'running' &&
      (liveTurnId === undefined || block.turnId === undefined || block.turnId === liveTurnId),
  );
}

/**
 * Reconciles live ordinary pending steers and queued prompts for the focused
 * agent into a single projection shared by QueueBanner, transcript filtering,
 * `↑` recall eligibility, and guarded `Ctrl+S` / `Ctrl+Enter` acceleration.
 *
 * Exceptional receipts (`unconfirmed`, `held`, `failed`, `blocked`, `cancelled`)
 * are intentionally excluded so they remain single transcript receipts.
 */
export function buildFocusedPendingProjection(
  focusedAgentId: string,
  view: SessionViewState,
  pendingSteers: readonly PendingSteer[],
  nativeBranch = false,
  editing?: { readonly promptId: string; readonly hint: string },
  ingress?: ReturnType<SessionController['getDurableIngress']>,
): FocusedPendingProjection {
  const canManage = focusedAgentId === 'main' || nativeBranch;
  const runningTool = hasVisibleRunningTool(view);
  const recoveryHeld =
    view.promptQueueHold?.reason === 'recovery' && view.promptQueueHold.count > 0;

  const entries: PendingQueueEntry[] = [];
  const seenPromptIds = new Set<string>();
  const seenUserMessageIds = new Set<string>();
  const isSeen = (promptId: string, userMessageId?: string): boolean =>
    seenPromptIds.has(promptId) ||
    (userMessageId !== undefined && seenUserMessageIds.has(userMessageId));
  const markSeen = (promptId: string, userMessageId?: string): void => {
    seenPromptIds.add(promptId);
    if (userMessageId !== undefined) seenUserMessageIds.add(userMessageId);
  };

  for (const steer of pendingSteers) {
    if (steer.phase === 'unconfirmed' || steer.phase === 'held') continue;
    if (isSeen(steer.promptId, steer.userMessageId)) continue;
    markSeen(steer.promptId, steer.userMessageId);

    const phase: QueueBannerPhase =
      steer.phase === 'sending'
        ? 'sending'
        : steer.phase === 'preparing'
          ? 'preparing'
          : runningTool
            ? 'waiting_tool'
            : 'waiting_step';
    const isWaiting = steer.phase === 'waiting';
    const preview =
      steer.text.trim().length > 0
        ? steer.text
        : (steer.media?.length ?? 0) > 0
          ? '[attachment]'
          : '(empty)';
    entries.push({
      promptId: steer.promptId,
      userMessageId: steer.userMessageId,
      phase,
      preview,
      createdAt: steer.createdAt,
      orderIndex: entries.length,
      withdrawable: canManage && isWaiting && !recoveryHeld,
      acceleratable: canManage && isWaiting && !recoveryHeld,
    });
  }

  const queuedItems: QueuedEntry[] = [];
  if (canManage && Array.isArray(view.queuedPromptIds)) {
    const queueView =
      view.queuedPromptMeta === undefined ? { ...view, queuedPromptMeta: {} } : view;
    const previews = queuedPromptPreviews(queueView).filter(isOrdinaryQueueItem);
    const byId = new Map(previews.map((item) => [item.promptId, item]));
    // Switch slots live in metadata, not queuedPromptIds. An older move receipt
    // may still carry a control ID in the array; the live slot wins over it.
    const switchIds = new Set([
      ...Object.keys(queueView.queuedPromptMeta).filter(isModelSwitchQueueId),
      ...view.queuedPromptIds.filter(isModelSwitchQueueId),
    ]);
    // Accepted steers keep engine slots until delivery but are not ordinary queue rows.
    const hiddenSteers = nativeBranch ? pendingSteers.filter((steer) =>
      steer.phase === 'waiting' && !view.queuedPromptIds.includes(steer.promptId)).length : 0;
    const switches = nativeBranch ? [...switchIds].map((id) => {
      const operationId = modelSwitchOperationIdFromQueueId(id);
      const index = view.queuedPromptIds.indexOf(id);
      return {
        operationId,
        queueIndex: resolveModelSwitchQueueIndex(operationId, (index < 0 ? previews.length : index) + hiddenSteers, queueView.queuedPromptMeta),
      };
    }) : [];
    const messages = hiddenSteers === 0 ? previews : previews.map((item, index) => ({
      ...item, queuePosition: item.queuePosition ?? index + hiddenSteers + switches.filter((sw) => sw.queueIndex <= index + hiddenSteers).length,
    }));
    const projection = projectSessionQueue({ messages, switches, tasks: view.tasks, editingItemId: editing?.promptId });
    const legacyGlobalHold = recoveryHeld && projection.review.length === 0;
    for (const projected of projection.rows) {
      if (projected.kind === 'modelSwitch') {
        queuedItems.push({
          promptId: projected.id, phase: 'model_switch', preview: projected.itemId,
          canonicalIndex: queueView.queuedPromptMeta[projected.id]?.queuePosition ?? projected.canonicalIndex + hiddenSteers,
          orderIndex: entries.length + queuedItems.length,
          editable: false, withdrawable: false, acceleratable: false,
        });
        continue;
      }
      const item = byId.get(projected.itemId)!;
      if (isSeen(item.promptId, item.userMessageId)) continue;
      markSeen(item.promptId, item.userMessageId);

      const isCron = item.originKind === 'cron_job';
      const quarantined = isQuarantinedDeliveryReason(item.deliveryReason);
      const phase: QueueBannerPhase =
        projected.band === 'review' || quarantined
          ? 'needs_review'
          : projected.band === 'waiting'
            ? item.appendTiming === 'subagents_done'
              ? 'waiting_subagents'
              : 'waiting_tasks'
            : 'queued';
      const userBlock = view.blocks.find(
        (block): block is UserBlock =>
          block.kind === 'user' &&
          (block.promptId === item.promptId ||
            (item.userMessageId !== undefined && block.userMessageId === item.userMessageId)),
      );
      const hasAttachment =
        (item.media?.length ?? 0) > 0 ||
        item.content?.some((part) => part.type !== 'text') === true;
      const preview =
        item.text.trim().length > 0
          ? item.text
          : hasAttachment
            ? '[attachment]'
            : 'Queued message…';
      const actionable = !isCron && !legacyGlobalHold && !quarantined;
      queuedItems.push({
        promptId: item.promptId,
        canonicalIndex: item.queuePosition ?? projected.canonicalIndex + hiddenSteers,
        userMessageId: item.userMessageId,
        phase,
        preview,
        createdAt: userBlock?.createdAt,
        queuePosition: item.queuePosition,
        orderIndex: entries.length + queuedItems.length,
        editable: actionable && !item.steerAccepted,
        withdrawable: actionable,
        acceleratable: actionable,
      });
    }
  }

  if (nativeBranch) {
    for (const receipt of ingress ?? []) {
      if (receipt.admission !== 'restoring' && receipt.admission !== 'waiting_switch') continue;
      if (isSeen(receipt.prompt_id, receipt.user_message_id) || view.activePromptId === receipt.prompt_id ||
          view.queuedPromptIds.includes(receipt.prompt_id) || view.blocks.some((block) => block.kind === 'user' &&
            (block.promptId === receipt.prompt_id || (receipt.user_message_id !== undefined && block.userMessageId === receipt.user_message_id)))) continue;
      markSeen(receipt.prompt_id, receipt.user_message_id);
      const text = receipt.content.filter((part) => part.type === 'text').map((part) => part.text).join(' ');
      entries.push({
        promptId: receipt.prompt_id, phase: 'preparing', preview: text || '[attachment]',
        orderIndex: entries.length, withdrawable: false, acceleratable: false,
      });
    }
  }
  entries.push(...queuedItems);
  const withdrawableEntries = entries.filter((entry) => entry.withdrawable);
  let recallCandidate: PendingQueueEntry | undefined;
  for (const candidate of withdrawableEntries) {
    if (recallCandidate === undefined || compareSubmissionOrder(recallCandidate, candidate) <= 0) {
      recallCandidate = candidate;
    }
  }
  const recallCandidateId = recallCandidate?.promptId;

  const acceleratablePromptIds = entries
    .filter((entry) => entry.acceleratable)
    .toSorted(compareSubmissionOrder)
    .map((entry) => entry.promptId);

  const bannerItems: QueueBannerItem[] = entries.map((entry) => editing?.promptId === entry.promptId ? {
    id: entry.promptId, phase: 'editing', preview: editing.hint, recallTarget: true,
  } : ({
    id: entry.promptId,
    phase: entry.phase,
    preview: entry.preview,
    withdrawable: !editing && entry.withdrawable,
    acceleratable: !editing && entry.acceleratable,
    recallTarget: !editing && entry.promptId === recallCandidateId,
  }));

  return {
    bannerItems,
    ingress,
    queuedItems,
    bannerOwnedPromptIds: seenPromptIds,
    bannerOwnedUserMessageIds: seenUserMessageIds,
    recallCandidateId,
    acceleratablePromptIds,
  };
}

/**
 * Filters out ONLY undelivered, nonterminal pending user echoes/queued previews
 * currently owned by QueueBanner. Delivered turn-owned user messages and
 * exceptional receipts (`unconfirmed`, `held`, `failed`, `blocked`, `cancelled`)
 * always remain in the transcript.
 */
export function filterBannerOwnedBlocks(
  blocks: readonly Block[],
  projection: FocusedPendingProjection,
): readonly Block[] {
  if (
    projection.bannerOwnedPromptIds.size === 0 &&
    projection.bannerOwnedUserMessageIds.size === 0
  ) {
    return blocks;
  }

  let changed = false;
  const filtered: Block[] = [];
  for (const block of blocks) {
    if (
      block.kind === 'user' &&
      block.promptOutcome === undefined &&
      block.promptStatus !== 'blocked' &&
      block.steerStatus !== 'unconfirmed' &&
      block.steerStatus !== 'held' &&
      (block.steerStatus === 'sending' ||
        block.steerStatus === 'preparing' ||
        block.steerStatus === 'waiting' ||
        (block.promptStatus === 'queued' && block.turnId === undefined)) &&
      ((block.promptId !== undefined && projection.bannerOwnedPromptIds.has(block.promptId)) ||
        (block.userMessageId !== undefined &&
          projection.bannerOwnedUserMessageIds.has(block.userMessageId)))
    ) {
      changed = true;
      continue;
    }
    filtered.push(block);
  }
  return changed ? filtered : blocks;
}

export function agentIngress(controller: SessionController, agentId: string) {
  const records = controller.getDurableIngress();
  return records.length === 0 ? records : records.filter((item) => (item.agent_id ?? 'main') === agentId);
}

function draftAdmission(controller: SessionController, agentId: string, promptId: string) {
  const steer = controller.getPendingSteers(agentId).find((item) => item.promptId === promptId);
  if (steer?.phase === 'waiting') return 'accepted';
  if (steer?.phase === 'held') return 'held';
  const view = agentId === 'main' ? controller.getState() : controller.getAgentState(agentId);
  if (view.queuedPromptIds.includes(promptId)) return 'queued';
  if (view.activePromptId === promptId) return 'started';
  const ingress = agentIngress(controller, agentId).find((item) => item.prompt_id === promptId);
  if (ingress?.admission === 'held' || ingress?.admission === 'failed' || ingress?.admission === 'cancelled') return ingress.admission;
  if (ingress?.admission !== 'admitted') return undefined;
  if (ingress.delivery_state === 'accepted' || ingress.delivery_state === 'steered') return ingress.delivery_state;
  return ingress.status === 'queued' ? 'queued' : 'started';
}

export async function waitForDurableDraftAdmission(controller: SessionController, agentId: string, promptId: string) {
  const inspect = () => draftAdmission(controller, agentId, promptId);
  const immediate = inspect();
  if (immediate !== undefined) return immediate;
  const { resolve, promise } = Promise.withResolvers<ReturnType<typeof draftAdmission>>();
  const check = () => {
    const next = inspect();
    if (next !== undefined) resolve(next);
  };
  // Durable ingress is published on the session shell, pending steers on the agent.
  const unsubscribe = controller.subscribe(check);
  const unsubscribeAgent = agentId === 'main' ? undefined : controller.subscribeAgent(agentId, check);
  const timer = setTimeout(() => { resolve(inspect()); }, DURABLE_STEER_ADMISSION_WAIT_MS);
  timer.unref();
  try {
    return await promise;
  } finally {
    clearTimeout(timer);
    unsubscribe();
    unsubscribeAgent?.();
  }
}
