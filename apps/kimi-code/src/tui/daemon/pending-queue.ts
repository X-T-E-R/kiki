import { latestTurnId } from '@kiki/session-core/session';
import {
  isQuarantinedDeliveryReason,
  projectSessionQueue,
} from '@kiki/session-core/session/modelSwitchQueue';
import {
  isOrdinaryQueueItem,
  queuedPromptPreviews,
} from '@kiki/session-core/session/transcript/selectors';
import type { PendingSteer } from '@kiki/session-core/session/transcript/steer';
import type { Block, SessionViewState, UserBlock } from '@kiki/session-core/session/transcript/types';

import type { QueueBannerItem, QueueBannerPhase } from '#/tui/components/chrome/queue-banner';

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

export interface FocusedPendingProjection {
  readonly bannerItems: readonly QueueBannerItem[];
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
): FocusedPendingProjection {
  const isMain = focusedAgentId === 'main';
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
      withdrawable: isMain && isWaiting && !recoveryHeld,
      acceleratable: isMain && isWaiting && !recoveryHeld,
    });
  }

  if (isMain && Array.isArray(view.queuedPromptIds) && view.queuedPromptIds.length > 0) {
    const queueView =
      view.queuedPromptMeta === undefined ? { ...view, queuedPromptMeta: {} } : view;
    const previews = queuedPromptPreviews(queueView).filter(isOrdinaryQueueItem);
    const projection = projectSessionQueue({
      messages: previews.map((item) => ({
        promptId: item.promptId,
        queuePosition: item.queuePosition,
        appendTiming: item.appendTiming,
        deliveryReason: item.deliveryReason,
        steerAccepted: item.steerAccepted,
      })),
      tasks: view.tasks,
    });
    const projectedById = new Map(projection.rows.map((row) => [row.itemId, row]));
    const legacyGlobalHold = recoveryHeld && projection.review.length === 0;
    for (const item of previews) {
      if (isSeen(item.promptId, item.userMessageId)) continue;
      markSeen(item.promptId, item.userMessageId);

      const isCron = item.originKind === 'cron_job';
      const projected = projectedById.get(item.promptId);
      const quarantined = isQuarantinedDeliveryReason(item.deliveryReason);
      const phase: QueueBannerPhase =
        projected?.band === 'review' || quarantined
          ? 'needs_review'
          : projected?.band === 'waiting'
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
      entries.push({
        promptId: item.promptId,
        userMessageId: item.userMessageId,
        phase,
        preview,
        createdAt: userBlock?.createdAt,
        queuePosition: item.queuePosition,
        orderIndex: entries.length,
        withdrawable: !isCron && !legacyGlobalHold && !quarantined,
        acceleratable: !isCron && !legacyGlobalHold && !quarantined,
      });
    }
  }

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

  const bannerItems: QueueBannerItem[] = entries.map((entry) => ({
    id: entry.promptId,
    phase: entry.phase,
    preview: entry.preview,
    withdrawable: entry.withdrawable,
    acceleratable: entry.acceleratable,
    recallTarget: entry.promptId === recallCandidateId,
  }));

  return {
    bannerItems,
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
