/**
 * Model-switch control items share the prompt queue's drain order with user
 * messages but are not messages: the engine parks them under reserved prompt
 * ids (`\u0000model-switch:<operationId>`). Session state keeps user prompts
 * only — these helpers are the single filter/interleave rule so a control id
 * never renders as an empty queue row, and a switch row lands at its real
 * shared-order slot beside the messages.
 */

import type { DeferredAppendTiming, PromptDeliveryReason } from '@kiki/protocol';

/** Mirrors `MODEL_SWITCH_QUEUE_PREFIX` in agent-core-v2's promptService. */
export const MODEL_SWITCH_QUEUE_ID_PREFIX = '\u0000model-switch:';

export function isModelSwitchQueueId(promptId: string): boolean {
  return promptId.startsWith(MODEL_SWITCH_QUEUE_ID_PREFIX);
}

export function modelSwitchQueueId(operationId: string): string {
  return `${MODEL_SWITCH_QUEUE_ID_PREFIX}${operationId}`;
}

export function modelSwitchOperationIdFromQueueId(promptId: string): string {
  return promptId.slice(MODEL_SWITCH_QUEUE_ID_PREFIX.length);
}

export function resolveModelSwitchQueueIndex(
  operationId: string,
  fallbackQueueIndex: number,
  queuedPromptMeta?: Readonly<Record<string, { readonly queuePosition?: number }>>,
): number {
  if (fallbackQueueIndex < 0) return fallbackQueueIndex;
  const liveSlot = queuedPromptMeta?.[modelSwitchQueueId(operationId)]?.queuePosition;
  return liveSlot ?? fallbackQueueIndex;
}

export interface ModelSwitchQueueRowData {
  readonly operationId: string;
  readonly queueIndex: number;
}

export interface MessageQueueRowData {
  readonly promptId: string;
  readonly queuePosition?: number;
}

export type SessionQueueRow =
  | { readonly kind: 'message'; readonly promptId: string }
  | { readonly kind: 'modelSwitch'; readonly operationId: string };

/**
 * Interleave parked messages and model-switch control items into one drain
 * order. Messages keep their state order (the authoritative relative order);
 * a switch claims its engine-computed shared `queueIndex` ahead of the first
 * message that sits behind it.
 *
 * A message without a known position is a locally echoed one: it landed at
 * the tail of the shared order as it stood then, so its effective position is
 * "one past everything already emitted". That keeps a switch queued earlier in
 * front of it and a switch queued later behind it, without inventing engine
 * state — the next authoritative list/event read corrects any transient slot.
 */
export function mergeSessionQueueRows(
  messages: readonly MessageQueueRowData[],
  switches: readonly ModelSwitchQueueRowData[],
): readonly SessionQueueRow[] {
  const rows: SessionQueueRow[] = [];
  const pendingSwitches = switches.toSorted((left, right) => left.queueIndex - right.queueIndex);
  for (const message of messages) {
    const effectivePosition = message.queuePosition ?? rows.length + 1;
    while (pendingSwitches.length > 0 && pendingSwitches[0]!.queueIndex < effectivePosition) {
      rows.push({ kind: 'modelSwitch', operationId: pendingSwitches.shift()!.operationId });
    }
    rows.push({ kind: 'message', promptId: message.promptId });
  }
  for (const rest of pendingSwitches) {
    rows.push({ kind: 'modelSwitch', operationId: rest.operationId });
  }
  return rows;
}

export interface PendingModelSwitch {
  readonly from?: string;
  readonly to: string;
  readonly mode: 'direct' | 'compact' | 'fresh';
  readonly originalThinking?: string;
  readonly targetThinking?: string | null;
}

export function pendingModelSwitchChange(input: PendingModelSwitch): 'model' | 'effort' | 'fresh' | 'compact' | 'binding' {
  if (input.from === undefined || input.from !== input.to) return 'model';
  if (input.targetThinking === null || input.targetThinking !== undefined && input.originalThinking !== undefined && input.targetThinking !== input.originalThinking) return 'effort';
  return input.mode === 'direct' ? 'binding' : input.mode;
}

const NON_RETRYABLE_MODEL_SWITCH_ERROR_CODES = new Set([
  'config.invalid',
  'request.invalid',
  'route.binding_conflict',
]);

/**
 * Whether a failed model/effort switch error is a deterministic validation or
 * configuration rejection where retrying the identical payload will always fail.
 */
export function isNonRetryableModelSwitchError(
  error: { readonly code?: string; readonly message?: string } | undefined,
): boolean {
  return error?.code !== undefined && NON_RETRYABLE_MODEL_SWITCH_ERROR_CODES.has(error.code);
}

export type QueueQuarantineReason = 'external_retry' | 'interrupted_turn';

export function isQuarantinedDeliveryReason(
  reason: PromptDeliveryReason | undefined,
): reason is QueueQuarantineReason {
  return reason === 'external_retry' || reason === 'interrupted_turn';
}

export interface QueueTaskTimingInput {
  readonly kind?: string;
  readonly task_kind?: string;
  readonly status?: string;
  readonly lifetime?: string;
  readonly cleanupPending?: boolean;
  readonly cleanup_pending?: boolean;
}

/**
 * Shared engine-parity deferred-append timing check:
 * - `subagents_done` waits on active/cleaning `agent` / `subagent` tasks;
 * - `tasks_done` waits on active/cleaning subagents and finite non-service `process` / `bash` / `media` tasks;
 * - resident `service` tasks and `question` tasks never block deferred prompts.
 */
export function isTimingReadyForTasks(
  timing: DeferredAppendTiming | undefined,
  tasks: readonly QueueTaskTimingInput[],
): boolean {
  const effective = timing ?? 'agent_idle';
  if (effective === 'agent_idle') return true;
  const isActive = (task: QueueTaskTimingInput): boolean =>
    task.status === 'running' || task.cleanupPending === true || task.cleanup_pending === true;
  const isSubagent = (task: QueueTaskTimingInput): boolean =>
    task.task_kind === 'agent' || task.kind === 'agent' || task.kind === 'subagent';
  const isQuestion = (task: QueueTaskTimingInput): boolean =>
    task.task_kind === 'question' || task.kind === 'question';
  const isBlockingFinite = (task: QueueTaskTimingInput): boolean => {
    if (isSubagent(task)) return true;
    if (isQuestion(task) || task.lifetime === 'service') return false;
    return (
      task.task_kind === 'process' ||
      task.task_kind === 'media' ||
      task.kind === 'process' ||
      task.kind === 'media' ||
      task.kind === 'bash' ||
      (task.kind === 'tool' && task.task_kind === undefined)
    );
  };
  if (tasks.some((task) => isActive(task) && isSubagent(task))) return false;
  if (effective === 'subagents_done') return true;
  return !tasks.some((task) => isActive(task) && isBlockingFinite(task));
}

export type SessionQueueBand = 'ready' | 'waiting' | 'review';

export interface SessionQueueMessageInput extends MessageQueueRowData {
  readonly appendTiming?: DeferredAppendTiming;
  readonly deliveryReason?: PromptDeliveryReason;
  readonly afterModelSwitch?: string;
  readonly steerAccepted?: boolean;
}

export interface SessionQueueSwitchInput extends ModelSwitchQueueRowData {
  readonly state?: 'pending' | 'preparing' | 'completed' | 'failed' | 'cancelled';
  readonly quarantineReason?: 'interrupted_turn';
}

export interface ProjectedSessionQueueRow {
  readonly kind: 'message' | 'modelSwitch';
  /** Canonical queue slot identifier (`promptId` or `\u0000model-switch:<operationId>`). */
  readonly id: string;
  /** Stable domain identifier (`promptId` for messages, `operationId` for model switches). */
  readonly itemId: string;
  /** Zero-based position in the merged canonical `queueOrder`. */
  readonly canonicalIndex: number;
  readonly band: SessionQueueBand;
  readonly timingReady: boolean;
  readonly quarantineReason?: QueueQuarantineReason;
  readonly editHeld: boolean;
  readonly waitingForSwitchId?: string;
}

export interface SessionQueueProjection {
  readonly rows: readonly ProjectedSessionQueueRow[];
  readonly ready: readonly ProjectedSessionQueueRow[];
  readonly waiting: readonly ProjectedSessionQueueRow[];
  readonly review: readonly ProjectedSessionQueueRow[];
  /** Canonical `id` of the first eligible row to launch next, or `undefined` when none is ready. */
  readonly nextToRunId: string | undefined;
  /** True when the edited row would itself be eligible now (holding rows behind it). */
  readonly editHoldBlocksTail: boolean;
}

export interface ProjectSessionQueueInput {
  readonly messages: readonly SessionQueueMessageInput[];
  readonly switches?: readonly SessionQueueSwitchInput[];
  readonly tasks?: readonly QueueTaskTimingInput[];
  readonly editingItemId?: string;
  readonly completedSwitchIds?: ReadonlySet<string>;
  readonly isTimingReady?: (timing: DeferredAppendTiming) => boolean;
}

/**
 * Unified queue projection shared by GUI and TUI:
 * interleaves messages and model switches in canonical `queueOrder`, evaluates
 * engine-parity timing/dependency/quarantine eligibility and narrow edit-hold,
 * and groups rows into `ready`, `waiting`, and `review` bands without
 * mislabeling waiting or quarantined rows as next-to-run.
 */
export function projectSessionQueue(input: ProjectSessionQueueInput): SessionQueueProjection {
  const switches = input.switches ?? [];
  const tasks = input.tasks ?? [];
  const messageById = new Map(input.messages.map((item) => [item.promptId, item]));
  const switchById = new Map(switches.map((item) => [item.operationId, item]));
  const merged = mergeSessionQueueRows(input.messages, switches);

  interface DraftRow {
    readonly kind: 'message' | 'modelSwitch';
    readonly id: string;
    readonly itemId: string;
    readonly canonicalIndex: number;
    readonly timingReady: boolean;
    readonly quarantineReason?: QueueQuarantineReason;
    readonly waitingForSwitchId?: string;
    readonly intrinsicallyEligible: boolean;
  }

  const drafts: DraftRow[] = merged.map((row, canonicalIndex) => {
    if (row.kind === 'modelSwitch') {
      const sw = switchById.get(row.operationId);
      const quarantineReason = sw?.quarantineReason;
      const activeSwitch = sw?.state === undefined || sw.state === 'pending' || sw.state === 'preparing';
      return {
        kind: 'modelSwitch',
        id: modelSwitchQueueId(row.operationId),
        itemId: row.operationId,
        canonicalIndex,
        timingReady: true,
        quarantineReason,
        intrinsicallyEligible: quarantineReason === undefined && activeSwitch,
      };
    }
    const msg = messageById.get(row.promptId);
    const quarantineReason = isQuarantinedDeliveryReason(msg?.deliveryReason)
      ? msg.deliveryReason
      : undefined;
    const depId = msg?.afterModelSwitch;
    const depSwitch = depId === undefined ? undefined : switchById.get(depId);
    const waitingForSwitchId =
      depId !== undefined &&
      input.completedSwitchIds?.has(depId) !== true &&
      (depSwitch === undefined || depSwitch.state !== 'completed')
        ? depId
        : undefined;
    const timingReady =
      msg?.steerAccepted === true ||
      (input.isTimingReady !== undefined
        ? input.isTimingReady(msg?.appendTiming ?? 'agent_idle')
        : isTimingReadyForTasks(msg?.appendTiming, tasks));
    return {
      kind: 'message',
      id: row.promptId,
      itemId: row.promptId,
      canonicalIndex,
      timingReady,
      quarantineReason,
      waitingForSwitchId,
      intrinsicallyEligible:
        quarantineReason === undefined && waitingForSwitchId === undefined && timingReady,
    };
  });

  const edited =
    input.editingItemId === undefined
      ? undefined
      : drafts.find(
          (row) => row.itemId === input.editingItemId || row.id === input.editingItemId,
        );
  const editHoldBlocksTail = edited !== undefined && edited.intrinsicallyEligible;

  const rows: ProjectedSessionQueueRow[] = [];
  const ready: ProjectedSessionQueueRow[] = [];
  const waiting: ProjectedSessionQueueRow[] = [];
  const review: ProjectedSessionQueueRow[] = [];
  let nextToRunId: string | undefined;

  for (const draft of drafts) {
    const isEdited = edited !== undefined && draft.id === edited.id;
    const editHeld =
      isEdited || (editHoldBlocksTail && edited !== undefined && draft.canonicalIndex > edited.canonicalIndex);
    const band: SessionQueueBand =
      draft.quarantineReason !== undefined
        ? 'review'
        : draft.intrinsicallyEligible
          ? 'ready'
          : 'waiting';
    const projected: ProjectedSessionQueueRow = {
      kind: draft.kind,
      id: draft.id,
      itemId: draft.itemId,
      canonicalIndex: draft.canonicalIndex,
      band,
      timingReady: draft.timingReady,
      quarantineReason: draft.quarantineReason,
      editHeld,
      waitingForSwitchId: draft.waitingForSwitchId,
    };
    rows.push(projected);
    if (band === 'review') review.push(projected);
    else if (band === 'ready') ready.push(projected);
    else waiting.push(projected);
    if (nextToRunId === undefined && band === 'ready' && !editHeld) {
      nextToRunId = projected.id;
    }
  }

  return {
    rows,
    ready,
    waiting,
    review,
    nextToRunId,
    editHoldBlocksTail,
  };
}

/**
 * Map a reorder gesture expressed in stable item ids back to the authoritative
 * zero-based `target_index` in canonical `queueOrder`.
 */
export function resolveCanonicalMoveTargetIndex(
  canonicalRows: readonly ProjectedSessionQueueRow[],
  movingItemId: string,
  targetItemId: string,
  placement: 'before' | 'after' = 'before',
): number | undefined {
  const fromIndex = canonicalRows.findIndex(
    (row) => row.itemId === movingItemId || row.id === movingItemId,
  );
  const anchorIndex = canonicalRows.findIndex(
    (row) => row.itemId === targetItemId || row.id === targetItemId,
  );
  if (fromIndex < 0 || anchorIndex < 0 || fromIndex === anchorIndex) return undefined;
  const rawTarget = placement === 'before' ? anchorIndex : anchorIndex + 1;
  const adjusted = fromIndex < rawTarget ? rawTarget - 1 : rawTarget;
  return Math.max(0, Math.min(canonicalRows.length - 1, adjusted));
}
