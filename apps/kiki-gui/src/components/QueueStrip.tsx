/**
 * QueueStrip — the parked-prompt queue's detail, grown inside the composer card
 * (see ComposerHeader; the row summary itself is QueueHeaderSummary):
 *
 *   - one row per queued prompt, in drain order (#1 runs first), each with a
 *     truncated preview and a hover/focus-revealed action set:
 *       Timing   — dropdown picking when the prompt starts (when idle / after
 *                  subagents / after all tasks; wire `:timing`);
 *       Send now — steer: the server injects the prompt into the RUNNING turn
 *                    immediately (wire `:steer`), it does not wait for the turn
 *                    to end;
 *       Edit     — hands the prompt's text to the composer for a round-trip
 *                    edit; confirming there replaces the queued prompt AT ITS
 *                    ORIGINAL position (wire `:replace`, no requeue). While the
 *                    edit is open the engine holds that prompt AND every prompt
 *                    behind it (wire `:hold`); prompts ahead of it still run.
 *                    The detail says so: a notice line, the edited row's own
 *                    readiness ("ready — sends when you finish"), and a
 *                    "waits for your edit" hint on each row behind it;
 *       Remove   — two-step: the first click arms the button ("Remove?"), the
 *                    second actually aborts the queued prompt. The engine
 *                    drops the before-start transcript block, so nothing stays
 *                    behind on the timeline.
 *   - with more than one parked prompt a drag handle (⠿) leads each row: drag
 *     onto another row to land before/after it, or focus the handle and move
 *     with ↑/↓ — both go through `:move` (prompt.moved) and the strip
 *     repaints from the server's authoritative order;
 *   - a header with the count plus Clear all.
 *
 * Scheduled occurrences remain readable and removable. A `queue` cron record
 * keeps the person's send-order controls. Idle occurrences share one leading
 * region, whose label names their timing; different jobs keep their own rows
 * inside it. A held `steer` row names its timing individually. Neither held
 * mode offers reordering or Send now. Remove cancels that pending occurrence,
 * not the recurring job.
 *
 * An empty queue keeps its disclosure when prompt coverage is partial. The
 * continuation reads one canonical entity page per press, including completed
 * records, without counting them as pending or discarding existing rows.
 * Queue rows leave by reconcile (promotion, steer, abort), never locally.
 */

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';

import type { CronDeliveryMode, DeferredAppendTiming, Task } from '@kiki/protocol';
import type { I18nKey } from '@kiki/session-core/i18n';
import { parseSelectionCarryovers, selectionCarryoverPreviewText } from '@kiki/session-core/composer';
import type { MediaRef } from '@kiki/session-core/composer/media';
import { isOrdinaryQueueItem, replaceAgentRefs, type QueuedPromptPreview, type TranscriptDetailStatus } from '@kiki/session-core/session';
import type { TranscriptGlobalEntityCoverage } from '@kiki/transcript';
import {
  pendingModelSwitchChange,
  projectSessionQueue,
  resolveCanonicalMoveTargetIndex,
  resolveModelSwitchQueueIndex,
  type ProjectedSessionQueueRow,
  type SessionQueueBand,
  type SessionQueueProjection,
} from '@kiki/session-core/session/modelSwitchQueue';
import { useI18n } from '../i18n';
import type { QueuedModelSwitch } from '../lib/client';
import { useCoarsePointer } from '../lib/layoutHooks';
import { AgentRefResolutionProvider, AgentRefText } from './AgentRefChip';
import { ContentContinuation } from './ContentContinuation';
import { QuoteChip } from './ContextChips';
import { SentAnnotationsBubble } from './SentAnnotationsBubble';
import { SearchableSelect } from './SearchableSelect';
import { ThreadRefText } from './ThreadRefChip';
import { Icon } from './icons';
import { useMediaPreview } from './mediaPreviewContext';
import { useSessionMedia } from './mediaParts';

export type QueueRuntimeControls = NonNullable<QueuedPromptPreview['runtimeControls']>;

/** The armed remove falls back to idle after this long without the second click. */
const REMOVE_ARM_TIMEOUT_MS = 5_000;

const QUEUE_TIMINGS: readonly DeferredAppendTiming[] = ['agent_idle', 'subagents_done', 'tasks_done'];

import { TIMING_HINT_KEY, TIMING_SHORT_KEY } from './queueTimingKeys';

export { TIMING_HINT_KEY, TIMING_SHORT_KEY };

function QueueMediaItem({
  media,
  sessionId,
}: {
  readonly media: MediaRef & {
    readonly file_id?: string;
    readonly source?: { readonly kind?: string; readonly file_id?: string; readonly url?: string };
  };
  readonly sessionId?: string;
}) {
  const { t } = useI18n();
  const preview = useMediaPreview();
  const [attempt, setAttempt] = useState(0);
  const [failedUrl, setFailedUrl] = useState<string | undefined>(undefined);
  const fileId = media.fileId ?? media.file_id ?? (media.source?.kind === 'session_media' || media.source?.kind === 'file' ? media.source.file_id : undefined);
  const rawUrl = media.url ?? (media.source?.kind === 'url' ? media.source.url : undefined);
  const normalizedMedia = useMemo(() => ({
    ...media,
    fileId: fileId ?? media.fileId,
    url: rawUrl ?? media.url,
  }), [media, fileId, rawUrl]);
  const enabled = normalizedMedia.kind === 'image' && normalizedMedia.url === undefined && (normalizedMedia.fileId !== undefined || normalizedMedia.path !== undefined);
  const load = useSessionMedia(normalizedMedia, sessionId, enabled, true, attempt);
  if (normalizedMedia.kind !== 'image') return null;
  const src = normalizedMedia.url ?? (load.status === 'ready' ? load.url : undefined);
  const failed = load.status === 'failed' || (src !== undefined && failedUrl === src);
  if (failed) {
    return (
      <button
        type="button"
        data-queue-media-retry
        onClick={(event) => {
          event.stopPropagation();
          setFailedUrl(undefined);
          setAttempt((value) => value + 1);
        }}
        className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-ink-faint hover:text-ink-subtle"
        title={t('common.retry')}
        aria-label={t('common.retry')}
      >
        <Icon name="file" size={12} />
      </button>
    );
  }
  if (normalizedMedia.url === undefined && load.status === 'loading') {
    return <span aria-busy="true" className="h-4 w-4 shrink-0 animate-pulse rounded bg-ink/[0.08]" />;
  }
  if (src === undefined) return null;
  const imgElement = (
    <img
      src={src}
      alt={normalizedMedia.name ?? ''}
      referrerPolicy="no-referrer"
      className="h-4 w-4 rounded object-cover"
      onError={() => { setFailedUrl(src); }}
    />
  );
  if (preview === null) return imgElement;
  return (
    <button
      type="button"
      onClick={(event) => {
        event.stopPropagation();
        preview.openImage(src, normalizedMedia.name);
      }}
      className="flex shrink-0 items-center justify-center rounded transition-opacity hover:opacity-85 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-selected-ink"
      title={normalizedMedia.name}
    >
      {imgElement}
    </button>
  );
}

/**
 * The queue sheet's label behind the composer card: "N 条待发送" on the left,
 * then the next prompt's preview and its timing, the disclosure chevron on the
 * right. Quick actions stay in the detail; the strip only reads.
 */
export function QueueHeaderSummary({
  count,
  heldCount = 0,
  reviewCount = 0,
  waitingCount = 0,
  first,
}: {
  readonly count: number;
  readonly heldCount?: number;
  readonly reviewCount?: number;
  readonly waitingCount?: number;
  /** Next eligible prompt in drain order; absent when all queued prompts are waiting or need review. */
  readonly first?: Pick<QueuedPromptPreview, 'text' | 'presentation' | 'media'> & {
    readonly timing?: DeferredAppendTiming;
    readonly cronDeliveryMode?: CronDeliveryMode;
  };
}) {
  const { t, tp } = useI18n();
  const previewText = useMemo(() => {
    if (first === undefined) return '';
    const carry = parseSelectionCarryovers(first.text, first.presentation);
    return selectionCarryoverPreviewText(carry).trim();
  }, [first]);
  const hasMedia = (first?.media?.length ?? 0) > 0;
  const heldDeliveryMode =
    first?.cronDeliveryMode === 'idle' || first?.cronDeliveryMode === 'steer'
      ? first.cronDeliveryMode
      : undefined;
  return (
    <span className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
      {count > 0 ? (
        <span data-queue-count className="shrink-0 font-normal text-section-ink tabular-nums">
          {tp('composer.queueStack.count', count)}
        </span>
      ) : null}
      {reviewCount > 0 ? (
        <span data-queue-review-count className="shrink-0 font-normal text-attention tabular-nums">
          {t('queue.reviewSummary', { count: reviewCount })}
        </span>
      ) : null}
      {first === undefined && waitingCount > 0 ? (
        <span data-queue-waiting-count className="shrink-0 font-normal text-ink-soft tabular-nums">
          {t('queue.waitingSummary', { count: waitingCount })}
        </span>
      ) : null}
      {heldCount > 0 ? (
        <span data-queue-held-count className="shrink-0 font-normal text-ink-soft tabular-nums">
          {count > 0 ? t('queue.heldSummary', { count: heldCount }) : t('queue.heldOnlySummary', { count: heldCount })}
        </span>
      ) : null}
      {first !== undefined ? (
        <>
          {previewText !== '' ? (
            <span data-queue-first-preview className="min-w-0 flex-1 truncate text-ink-faint">
              {replaceAgentRefs(previewText)}
            </span>
          ) : hasMedia ? (
            <span data-queue-first-preview className="min-w-0 flex-1 truncate text-ink-faint">
              {t('sv.queueNoText')}
            </span>
          ) : null}
          <span data-queue-first-timing className="shrink-0 text-ink-faint">
            {heldDeliveryMode !== undefined
              ? t(`cron.delivery.${heldDeliveryMode}`)
              : t(TIMING_SHORT_KEY[first.timing ?? 'agent_idle'])}
          </span>
        </>
      ) : null}
      <Icon name="chevron" size={12} className="ml-auto shrink-0 -rotate-90 text-ink-faint" />
    </span>
  );
}

/** Canonical prompt collection coverage and one-page read state, separate from the pending queue count. */
export interface QueuePromptContinuation {
  readonly coverage: TranscriptGlobalEntityCoverage;
  readonly status?: TranscriptDetailStatus;
  readonly onRequest: () => void;
}

const QUEUED_CONTENT_ROOTS: readonly string[] = ['content'];

function QueuedMessageContent({ item }: { readonly item: QueuedPromptPreview }) {
  const { t } = useI18n();
  const carry = parseSelectionCarryovers(item.text, item.presentation);
  const body = carry.body;
  const hasBody = body.trim() !== '';
  const hasCarry = carry.quotes.length > 0 || carry.annotations.length > 0;
  const hasMedia = (item.media?.length ?? 0) > 0;
  const source = useMemo(() => ({ kind: 'prompt' as const, id: item.promptId }), [item.promptId]);
  return <div className="min-w-0 flex-1 basis-36 text-[13px] text-ink">
    {hasBody ? (
      <div className="truncate" title={body}>
        <AgentRefText
          text={body}
          references={[]}
          messageId={item.userMessageId}
          projectSegment={(text) => <ThreadRefText text={text} projectSegment={(segment) => segment} />}
        />
      </div>
    ) : !hasCarry && hasMedia ? (
      <div className="truncate">{t('sv.queueNoText')}</div>
    ) : null}
    {hasCarry ? <div className={`${hasBody ? 'mt-1 ' : ''}flex flex-wrap items-center gap-1.5`}>
      {carry.quotes.map((quote, index) => <QuoteChip key={index} quote={quote.quote} />)}
      {carry.annotations.length > 0 ? <SentAnnotationsBubble blockId={`user-${item.userMessageId ?? item.promptId}`} annotations={carry.annotations} /> : null}
    </div> : null}
    <ContentContinuation source={source} roots={QUEUED_CONTENT_ROOTS} label={t('subagent.message')} />
  </div>;
}

export function QueueStrip({
  items,
  projection: providedProjection,
  modelSwitches,
  queuedPromptMeta,
  resolveModelId,
  onSendNow,
  onRemove,
  onRemoveAttachment,
  onClearAll,
  onEdit,
  editingPromptId,
  onMove,
  onChangeTiming,
  onEditModelSwitch,
  onCancelModelSwitch,
  sendNowDisabled = false,
  sendNowUnavailable,
  timingReady,
  promptContinuation,
  agentRefTasks,
  onOpenAgent,
}: {
  readonly items: readonly QueuedPromptPreview[];
  /** Shared projection computed by `useConversationQueue` when available. */
  readonly projection?: SessionQueueProjection;
  readonly promptContinuation?: QueuePromptContinuation;
  /**
   * Agent-reference resolution for the chips in queued messages: the session's
   * task list a delegation lands in, and the entry that opens a child run.
   * Absent on read-only surfaces, the chips stay status reads.
   */
  readonly agentRefTasks?: readonly Task[];
  readonly onOpenAgent?: (agentId: string) => void;
  /**
   * Queued model-switch control items. They share this list's drain order and
   * never render as messages: each keeps its own row with edit/cancel while
   * pending. A preparing item shows its state without a cancel button — by
   * contract only a pending operation can be cancelled.
   */
  readonly modelSwitches?: readonly QueuedModelSwitch[];
  readonly queuedPromptMeta?: Readonly<Record<string, { readonly queuePosition?: number }>>;
  readonly resolveModelId?: (value: string) => string;
  readonly onSendNow: (promptId: string) => Promise<void> | void;
  readonly onRemove: (promptId: string) => Promise<void> | void;
  readonly onRemoveAttachment?: (promptId: string, index: number, attachment?: MediaRef) => Promise<void> | void;
  readonly onClearAll: () => void;
  /**
   * Start the composer round-trip edit for this row. Optional: the row edit
   * affordance only appears when wired.
   */
  readonly onEdit?: (promptId: string) => void;
  /** Row whose text is currently parked in the composer for editing. */
  readonly editingPromptId?: string;
  /**
   * Reorder (wire `:move`; `targetIndex` is the post-removal slot, matching
   * the engine's splice-out-then-insert semantics). Optional: drag handles
   * only appear when wired.
   */
  readonly onMove?: (promptId: string, targetIndex: number) => Promise<void> | void;
  /**
   * Re-time a parked prompt (wire `:timing`). Optional: the per-row timing
   * dropdown only appears when wired.
   */
  readonly onChangeTiming?: (promptId: string, timing: DeferredAppendTiming) => Promise<void> | void;
  /** Steer is a send-equivalent; disable it while the session is resyncing. */
  readonly sendNowDisabled?: boolean;
  readonly sendNowUnavailable?: string;
  /**
   * Whether a timing condition is met right now (agent idle and the awaited
   * work done). Only used to tell the user an edited prompt would already be
   * sending; absent means "unknown" and the row just shows its timing.
   */
  readonly timingReady?: (timing: DeferredAppendTiming) => boolean;
  /** Reopen the switch panel for a pending control item. */
  readonly onEditModelSwitch?: (operationId: string) => void;
  /** Cancel a pending control item (clears the queued switch). */
  readonly onCancelModelSwitch?: (operationId: string) => Promise<void> | void;
}) {
  const { t } = useI18n();
  const preview = useMediaPreview();
  const noticeId = useId();
  // A row with an in-flight action stays disabled until the action settles
  // (success removes the row via reconcile; failure keeps it, re-enabled,
  // with the view-level error line explaining why).
  const [pendingIds, setPendingIds] = useState<readonly string[]>([]);
  // Two-step remove: the first click arms the row's button, the second runs.
  const [armedRemoveId, setArmedRemoveId] = useState<string | null>(null);
  // Touch has no hover: a row's ⋯ toggle opens its actions instead.
  const [touchOpenId, setTouchOpenId] = useState<string | null>(null);
  // Reorder mode (coarse pointers): an explicit mode so a drag never races
  // the sheet's scroll. Grips grow to a thumb target and drive the row order
  // by pointer; everything else in the row rests until Done.
  const coarsePointer = useCoarsePointer();
  const [sortMode, setSortMode] = useState(false);
  const listRef = useRef<HTMLOListElement>(null);
  const pointerDragRef = useRef<{
    promptId: string; pointerId: number; x: number; y: number; active: boolean;
  } | null>(null);
  const armTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Drag reorder: the dragged row's id plus the stable row anchor and side
  // the pointer currently hovers (resolved back to canonical queueOrder index).
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ readonly targetId: string; readonly placement: 'before' | 'after' } | null>(null);
  const computedProjection = useMemo(
    () =>
      providedProjection !== undefined
        ? undefined
        : projectSessionQueue({
            messages: items.map((item) => ({
              promptId: item.promptId,
              queuePosition: item.queuePosition,
              appendTiming: item.appendTiming,
              deliveryReason: item.deliveryReason,
              steerAccepted: item.steerAccepted,
            })),
            switches: (modelSwitches ?? [])
              .filter((entry) => entry.queueIndex >= 0)
              .map((entry) => ({
                operationId: entry.input.operationId,
                queueIndex: resolveModelSwitchQueueIndex(entry.input.operationId, entry.queueIndex, queuedPromptMeta),
                state: entry.receipt.state,
                quarantineReason: entry.quarantineReason,
              })),
            tasks: agentRefTasks,
            editingItemId: editingPromptId,
            isTimingReady: agentRefTasks === undefined && timingReady !== undefined ? timingReady : undefined,
          }),
    [providedProjection, items, modelSwitches, queuedPromptMeta, agentRefTasks, editingPromptId, timingReady],
  );
  const projection = providedProjection ?? computedProjection!;
  const rows = projection.rows;
  const itemById = useMemo(() => new Map(items.map((item) => [item.promptId, item])), [items]);
  const idleIds = useMemo(() => new Set(items.filter((item) => item.originKind === 'cron_job' && !item.steerAccepted && item.cronDeliveryMode === 'idle').map((item) => item.promptId)), [items]);
  const bandRows = useMemo<Readonly<Record<SessionQueueBand, readonly ProjectedSessionQueueRow[]>>>(() => {
    const ready: ProjectedSessionQueueRow[] = [];
    const waiting: ProjectedSessionQueueRow[] = [];
    const review: ProjectedSessionQueueRow[] = [];
    for (const row of rows) {
      if (row.kind === 'message' && idleIds.has(row.itemId)) continue;
      if (row.band === 'ready') ready.push(row);
      else if (row.band === 'waiting') waiting.push(row);
      else review.push(row);
    }
    return { ready, waiting, review };
  }, [rows, idleIds]);
  const displayedRows = useMemo<readonly ProjectedSessionQueueRow[]>(
    () => [...bandRows.ready, ...bandRows.waiting, ...bandRows.review],
    [bandRows],
  );
  const showBandHeaders = bandRows.waiting.length > 0 || bandRows.review.length > 0;
  const switchById = useMemo(
    () => new Map((modelSwitches ?? []).map((entry) => [entry.input.operationId, entry])),
    [modelSwitches],
  );
  const rowKeys = useMemo(
    () => new Set(rows.map((row) => row.itemId)),
    [rows],
  );
  useEffect(() => {
    setPendingIds((current) => {
      const next = current.filter((id) => rowKeys.has(id));
      return next.length === current.length ? current : next;
    });
  }, [rowKeys]);
  // Sort mode ends with the conditions it exists for (a reorderable list, no
  // parked edit holding rows) instead of outliving them.
  const editHold = editingPromptId !== undefined;
  useEffect(() => {
    if (sortMode && (editHold || onMove === undefined || rows.length <= 1)) setSortMode(false);
  }, [sortMode, editHold, onMove, rows.length]);
  // Disarm a remove whose row left the queue underneath it.
  useEffect(() => {
    if (armedRemoveId !== null && !items.some((item) => item.promptId === armedRemoveId)) {
      setArmedRemoveId(null);
    }
  }, [items, armedRemoveId]);
  useEffect(
    () => () => {
      if (armTimerRef.current !== null) clearTimeout(armTimerRef.current);
    },
    [],
  );

  const hasPromptContinuation = promptContinuation !== undefined
    && (promptContinuation.coverage.hasMore || promptContinuation.status !== undefined);
  // The chips in queued messages read the same task list the timeline's
  // delegation cards use, and open a child through the same entry.
  const queueAgentRefResolution = useMemo(() => ({ tasks: agentRefTasks ?? [], onOpenAgent }), [agentRefTasks, onOpenAgent]);
  if (rows.length === 0 && !hasPromptContinuation) return null;

  // An in-flight action locks drag reordering: a second move computed against
  // the pre-move order would land on a stale slot.
  const interactionLocked = pendingIds.length > 0;
  const draggable = onMove !== undefined && rows.length > 1;
  // HTML5 drag never fires on a touch screen: outside sort mode the grips
  // stay hidden there, and the header's sort toggle is the way in.
  const gripsVisible = draggable && (!coarsePointer || sortMode);
  // Edit hold: the edited row always waits; rows behind it wait only when the
  // edited row would otherwise be eligible right now (matching narrow editHold).
  const editIndex = editingPromptId === undefined
    ? -1
    : rows.findIndex((row) => row.kind === 'message' && row.itemId === editingPromptId);
  const editBlocksTail = editIndex >= 0 && projection.editHoldBlocksTail;

  const run = (promptId: string, action: (promptId: string) => Promise<void> | void) => {
    if (pendingIds.includes(promptId)) return;
    setPendingIds([...pendingIds, promptId]);
    void Promise.resolve(action(promptId)).finally(() => {
      setPendingIds((current) => current.filter((id) => id !== promptId));
    });
  };

  const armRemove = (promptId: string) => {
    setArmedRemoveId(promptId);
    if (armTimerRef.current !== null) clearTimeout(armTimerRef.current);
    armTimerRef.current = setTimeout(() => { setArmedRemoveId(null); }, REMOVE_ARM_TIMEOUT_MS);
  };

  const clickRemove = (promptId: string) => {
    if (armedRemoveId !== promptId) {
      armRemove(promptId);
      return;
    }
    if (armTimerRef.current !== null) clearTimeout(armTimerRef.current);
    setArmedRemoveId(null);
    run(promptId, onRemove);
  };

  const engineSlot = (row: ProjectedSessionQueueRow) => {
    if (row.kind === 'message') return itemById.get(row.itemId)?.queuePosition ?? row.canonicalIndex;
    const entry = switchById.get(row.itemId);
    return resolveModelSwitchQueueIndex(row.itemId, entry?.queueIndex ?? row.canonicalIndex, queuedPromptMeta);
  };
  const moveTo = (promptId: string, targetId: string, placement: 'before' | 'after') => {
    if (onMove === undefined || interactionLocked) return;
    const target = resolveCanonicalMoveTargetIndex(rows, promptId, targetId, placement);
    const anchor = rows.find(row => row.itemId === targetId);
    const moving = rows.find(row => row.itemId === promptId);
    if (target === undefined || !anchor || !moving || target === moving.canonicalIndex) return;
    // Accepted steers occupy engine slots without contributing visible rows.
    const slot = engineSlot(anchor) + (target - anchor.canonicalIndex);
    if (slot !== engineSlot(moving)) run(promptId, id => onMove(id, slot));
  };
  const moveBy = (promptId: string, delta: -1 | 1) => {
    const movingRow = displayedRows.find((row) => row.kind === 'message' && row.itemId === promptId);
    if (movingRow === undefined || movingRow.band === 'review') return;
    const bandRows = displayedRows.filter((row) => row.band === movingRow.band);
    const bandIndex = bandRows.findIndex((row) => row.kind === 'message' && row.itemId === promptId);
    if (bandIndex < 0) return;
    const neighbor = bandRows[bandIndex + delta];
    if (neighbor === undefined) return;
    moveTo(promptId, neighbor.itemId, delta < 0 ? 'before' : 'after');
  };

  const clearDrag = () => {
    pointerDragRef.current = null;
    setDragId(null);
    setDropTarget(null);
  };

  // Keep internal sorting out of native HTML5/OLE drag-and-drop: on Windows
  // Tauri owns that drop target for OS files, so HTML5 drops never reach rows.
  const handlePointerDown = (event: PointerEvent<HTMLButtonElement>, promptId: string) => {
    if (event.button !== 0 || !event.isPrimary || onMove === undefined || interactionLocked || editingPromptId === promptId) return;
    event.preventDefault();
    event.currentTarget.focus();
    event.currentTarget.setPointerCapture(event.pointerId);
    pointerDragRef.current = { promptId, pointerId: event.pointerId, x: event.clientX, y: event.clientY, active: false };
  };

  const pointerDropTarget = (
    event: PointerEvent<HTMLButtonElement>,
    dragPromptId: string,
  ): { readonly targetId: string; readonly placement: 'before' | 'after' } | null => {
    const list = listRef.current;
    if (list === null) return null;
    const dragRow = displayedRows.find((row) => row.kind === 'message' && row.itemId === dragPromptId);
    if (dragRow === undefined || dragRow.band === 'review') return null;
    const rect = list.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) return null;
    const viewport = list.closest<HTMLElement>('.composer-header-scroll')?.getBoundingClientRect();
    if (viewport !== undefined && (event.clientY < viewport.top || event.clientY > viewport.bottom)) return null;
    const rowElements = Array.from(list.querySelectorAll<HTMLElement>('[data-queue-item], [data-queue-model-switch]'))
      .filter((element) => element.dataset['queueBand'] === dragRow.band);
    if (rowElements.length === 0) return null;
    const hit = rowElements.find((element) => {
      const box = element.getBoundingClientRect();
      return event.clientY < box.top + box.height / 2;
    });
    if (hit !== undefined) {
      const targetId = hit.dataset['queueItem'] ?? hit.dataset['queueModelSwitch'];
      return targetId === undefined ? null : { targetId, placement: 'before' };
    }
    if (!showBandHeaders && rows.length > 0) {
      return { targetId: rows.at(-1)!.itemId, placement: 'after' };
    }
    const last = rowElements.at(-1)!;
    const targetId = last.dataset['queueItem'] ?? last.dataset['queueModelSwitch'];
    return targetId === undefined ? null : { targetId, placement: 'after' };
  };

  const handlePointerMove = (event: PointerEvent<HTMLButtonElement>) => {
    const drag = pointerDragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    if (!drag.active && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 4) return;
    drag.active = true;
    setDragId(drag.promptId);
    const scroll = listRef.current?.closest<HTMLElement>('.composer-header-scroll');
    if (scroll !== null && scroll !== undefined) {
      const rect = scroll.getBoundingClientRect();
      if (event.clientY < rect.top + 24) scroll.scrollTop -= 12;
      else if (event.clientY > rect.bottom - 24) scroll.scrollTop += 12;
    }
    setDropTarget(pointerDropTarget(event, drag.promptId));
  };

  const handlePointerUp = (event: PointerEvent<HTMLButtonElement>) => {
    const drag = pointerDragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    const target = drag.active ? pointerDropTarget(event, drag.promptId) : null;
    clearDrag();
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    if (editingPromptId !== drag.promptId && target !== null) moveTo(drag.promptId, target.targetId, target.placement);
  };

  const handleKeyDown = (event: KeyboardEvent, promptId: string) => {
    if (event.key === 'Escape' && pointerDragRef.current !== null) {
      event.preventDefault();
      event.stopPropagation();
      clearDrag();
    } else if (pointerDragRef.current !== null) {
      return;
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      moveBy(promptId, -1);
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      moveBy(promptId, 1);
    }
  };

  const rowNodes: ReactNode[] = [];
  const idleNodes: ReactNode[] = [];
  const renderRow = (row: ProjectedSessionQueueRow, rankInBand: number | undefined): ReactNode => {
    const index = engineSlot(row);
    if (row.kind === 'modelSwitch') {
      const entry = switchById.get(row.itemId);
      if (entry === undefined) return null;
      const pending = pendingIds.includes(row.itemId);
      const waitsForEdit = row.editHeld && editBlocksTail;
      const change = pendingModelSwitchChange({
        from: resolveModelId?.(entry.receipt.fromModel) ?? entry.receipt.fromModel,
        to: resolveModelId?.(entry.input.model) ?? entry.input.model,
        mode: entry.input.mode,
        originalThinking: entry.originalBinding.thinking,
        targetThinking: entry.input.thinking,
      });
      const effort = entry.input.thinking === null ? t('composer.execution.defaultEffort') : entry.input.thinking ?? '';
      const pendingLabel = t(change === 'model' ? 'modelSwitch.pendingLine' : `modelSwitch.pendingLine.${change}` as I18nKey,
        { model: entry.receipt.toModel, effort, mode: t(`modelSwitch.modeName.${entry.input.mode}` as I18nKey) });
      return (
        <li
          key={`switch-${row.itemId}`}
          data-queue-model-switch={row.itemId}
          data-queue-index={index}
          data-queue-band={row.band}
          data-queue-next={row.id === projection.nextToRunId ? '' : undefined}
          data-queue-quarantine={row.quarantineReason}
          data-model-switch-state={entry.receipt.state}
          data-queue-waits-edit={waitsForEdit ? '' : undefined}
          className="anim-enter group flex min-h-8 items-center gap-2 rounded-md px-1.5 py-0.5 transition-colors duration-[var(--kiki-motion-quick)] hover:bg-ink/[0.04] focus-within:bg-ink/[0.04]"
        >
          {/* Same widths as a message row's grip + index so the drain-order
              numbers line up; a control item does not reorder. */}
          {gripsVisible ? <span aria-hidden className={sortMode ? 'h-11 w-11 shrink-0' : 'h-5 w-4 shrink-0'} /> : null}
          <span aria-hidden className="w-4 shrink-0 text-right text-[12px] text-ink-faint tabular-nums">
            {rankInBand !== undefined ? rankInBand : '·'}
          </span>
          <Icon name="arrowRight" size={12} className="shrink-0 text-ink-faint" />
          <span className="min-w-0 flex-1 truncate text-[13px] text-ink-soft" title={entry.input.model}>
            {entry.receipt.state === 'preparing'
              ? change === 'effort' ? t('modelSwitch.preparingEffort', { effort }) : t(
                change === 'binding' ? 'transcript.modelSwitch.preparing.binding' : entry.input.mode === 'compact' ? 'transcript.modelSwitch.preparing.compact' : entry.input.mode === 'fresh'
                  ? 'transcript.modelSwitch.preparing.fresh'
                  : 'transcript.modelSwitch.preparing.direct',
                { from: entry.receipt.fromModel, to: entry.receipt.toModel },
              )
              : pendingLabel}
          </span>
          {row.quarantineReason === 'interrupted_turn' ? (
            <span data-queue-quarantine-badge="interrupted_turn" className="shrink-0 rounded-[4px] bg-attention/10 px-1.5 py-0.5 text-[11px] text-attention">
              {t('queue.quarantine.interruptedTurn')}
            </span>
          ) : null}
          {waitsForEdit ? (
            <span data-queue-waits-hint className="shrink-0 text-[12px] text-ink-faint">
              {t('queue.waitsForEdit')}
            </span>
          ) : null}
          {entry.receipt.state === 'pending' ? (
            <span data-queue-model-switch-actions className="ml-auto flex shrink-0 items-center gap-0.5">
              {onEditModelSwitch !== undefined && row.quarantineReason === undefined ? (
                <button
                  type="button"
                  disabled={pending}
                  onClick={() => { onEditModelSwitch(row.itemId); }}
                  className="h-7 rounded-md px-2 text-[12px] font-normal text-ink-soft transition-colors duration-[var(--kiki-motion-quick)] hover:bg-ink/[0.05] hover:text-ink disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none"
                >
                  {t('modelSwitch.action.edit')}
                </button>
              ) : null}
              {onCancelModelSwitch !== undefined ? (
                <button
                  type="button"
                  disabled={pending}
                  onClick={() => { run(row.itemId, (id) => onCancelModelSwitch(id)); }}
                  className="h-7 rounded-md px-2 text-[12px] font-normal text-ink-soft transition-colors duration-[var(--kiki-motion-quick)] hover:bg-ink/[0.05] hover:text-ink disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none"
                >
                  {t('modelSwitch.action.cancel')}
                </button>
              ) : null}
            </span>
          ) : null}
        </li>
      );
    }
    const item = itemById.get(row.itemId);
    if (item === undefined) return null;
    const pending = pendingIds.includes(item.promptId);
    const isEditing = editingPromptId === item.promptId;
    const editLocked = editingPromptId !== undefined && !isEditing;
    const armed = armedRemoveId === item.promptId;
    const quarantined = row.quarantineReason !== undefined;
    // Priority cron deliveries do not wait for the ordinary queue's edit hold.
    const waitsForEdit = isOrdinaryQueueItem(item) && row.editHeld && !isEditing;
    const timing = item.appendTiming ?? 'agent_idle';
    const controls = item.runtimeControls;
    const controlProfile = controls?.profile ?? controls?.execution?.profile;
    const controlModel = controls?.model ?? (typeof controls?.execution?.overrides?.model === 'string' ? controls.execution.overrides.model : undefined);
    const controlThinking = controls?.thinking ?? (typeof controls?.execution?.overrides?.thinking === 'string' ? controls.execution.overrides.thinking : undefined);
    const controlParts = controls === undefined ? [] : [
      controlProfile,
      controlModel === undefined ? undefined : resolveModelId?.(controlModel) ?? controlModel,
      controlThinking,
    ].filter((value): value is string => value !== undefined);
    const held = !isOrdinaryQueueItem(item);
    const idle = idleIds.has(item.promptId);
    const effectiveCronMode = item.steerAccepted ? 'steer' : item.cronDeliveryMode;
    const heldMode = held && !idle ? effectiveCronMode : undefined;
    const reordering = draggable && !held && !quarantined;
    return (
      <li
        key={item.promptId}
        data-queue-item={item.promptId}
        data-queue-index={index}
        data-queue-band={row.band}
        data-queue-next={row.id === projection.nextToRunId ? '' : undefined}
        data-queue-quarantine={row.quarantineReason}
        data-queue-held={held ? effectiveCronMode : undefined}
        data-queue-waits-edit={waitsForEdit ? '' : undefined}
        className={`anim-enter group flex min-h-8 flex-wrap items-center gap-2 rounded-md px-1.5 py-0.5 transition-colors duration-[var(--kiki-motion-quick)] ${
          isEditing ? 'bg-ink/[0.05]' : 'hover:bg-ink/[0.04] focus-within:bg-ink/[0.04]'
        } ${dragId === item.promptId ? 'opacity-50' : ''}`}
      >
        {gripsVisible && reordering ? (
          <button
            type="button"
            onPointerDown={(event) => { handlePointerDown(event, item.promptId); }}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={clearDrag}
            onLostPointerCapture={clearDrag}
            style={{ touchAction: 'none' }}
            onKeyDown={(event) => { handleKeyDown(event, item.promptId); }}
            disabled={pending || interactionLocked || isEditing}
            title={t('queue.dragHandleTitle')}
            aria-label={t('queue.dragHandleAria')}
            className={`flex shrink-0 cursor-grab items-center justify-center text-ink-faint transition-colors hover:bg-ink/[0.05] hover:text-ink disabled:cursor-not-allowed disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none active:cursor-grabbing ${
              sortMode ? 'h-11 w-11 rounded-md text-ink-soft' : 'h-5 w-4 rounded text-[11px] leading-none'
            }`}
          >
            <Icon name="grip" size={sortMode ? 16 : 12} />
          </button>
        ) : gripsVisible && !idle ? (
          <span aria-hidden className={sortMode ? 'h-11 w-11 shrink-0' : 'h-5 w-4 shrink-0'} />
        ) : null}
        {idle ? null : <span aria-hidden className="w-4 shrink-0 text-right text-[12px] text-ink-faint tabular-nums">
          {rankInBand !== undefined ? rankInBand : '·'}
        </span>}
        {item.originKind === 'cron_job' ? (
          <details className="group/cron min-w-0 flex-1 basis-36 text-[13px] text-ink">
            <summary className="flex cursor-pointer items-center gap-2 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-selected-ink/40">
              <span className="shrink-0 rounded bg-ink/[0.05] px-1.5 py-0.5 text-[11px] text-ink-soft">{t('transcript.marker.cron')}</span>
              {heldMode === undefined
                ? null
                : <span data-queue-held-mode className="shrink-0 text-[11px] text-ink-faint">
                  {t('queue.scheduledMode', { mode: t(`cron.delivery.${heldMode}`) })}
                </span>}
              <span className="min-w-0 truncate">{item.text}</span>
              <Icon name="chevron" size={12} className="shrink-0 transition-transform group-open/cron:rotate-90" />
            </summary>
            <p className="mt-2 whitespace-pre-wrap break-words pl-1 text-ink-soft">{item.text}</p>
          </details>
        ) : (
          <QueuedMessageContent item={item} />
        )}
        {item.media?.map((media, mediaIndex) => {
          const label = media.name ?? media.mime ?? t('media.attachment');
          return (
            <span key={`${item.promptId}-media-${mediaIndex}`} className="inline-flex max-w-28 shrink-0 items-center gap-1 rounded-[4px] bg-paper px-1.5 py-0.5 text-[12px] text-ink-soft" title={label}>
              <QueueMediaItem media={media} sessionId={preview?.sessionId} />
              <span className="truncate">{label}</span>
              {onRemoveAttachment !== undefined && item.content !== undefined && !isEditing ? (
                <button
                  type="button"
                  aria-label={`${t('sv.queueRemove')} ${label}`}
                  disabled={pending || editLocked || (item.text.trim() === '' && item.media?.length === 1)}
                  onClick={() => { run(item.promptId, (id) => onRemoveAttachment(id, mediaIndex, media)); }}
                  className="flex h-4 w-4 items-center justify-center rounded hover:bg-hairline disabled:opacity-40"
                ><Icon name="close" size={12} /></button>
              ) : null}
            </span>
          );
        })}
        {controlParts.length > 0 ? (
          <span data-queue-runtime-controls className="min-w-0 max-w-64 shrink-0 truncate rounded-[4px] bg-accent/[0.08] px-1.5 py-0.5 text-[11px] text-accent-ink" title={controlParts.join(' · ')}>
            {controlParts.join(' · ')}
          </span>
        ) : null}
        {row.quarantineReason !== undefined ? (
          <span
            data-queue-quarantine-badge={row.quarantineReason}
            className="shrink-0 rounded-[4px] bg-attention/10 px-1.5 py-0.5 text-[11px] text-attention"
          >
            {t(row.quarantineReason === 'external_retry' ? 'queue.quarantine.externalRetry' : 'queue.quarantine.interruptedTurn')}
          </span>
        ) : row.band === 'waiting' && !isEditing && !held && !armed && touchOpenId !== item.promptId ? (
          <span
            data-queue-waiting-timing={timing}
            className="shrink-0 text-[11px] text-ink-faint group-hover:hidden"
          >
            {t(TIMING_SHORT_KEY[timing])}
          </span>
        ) : null}
        {isEditing ? (
          <span data-queue-edit-status className="shrink-0 text-[12px] text-ink-soft">
            {timingReady?.(timing) === true
              ? t('queue.editReady')
              : t('queue.editWaiting', { timing: t(TIMING_SHORT_KEY[timing]) })}
          </span>
        ) : sortMode ? (
          waitsForEdit ? (
            <span data-queue-waits-hint className="shrink-0 text-[12px] text-ink-faint">
              {t('queue.waitsForEdit')}
            </span>
          ) : null
        ) : (
          <>
          <button
            type="button"
            aria-label={t('queue.rowActionsAria')}
            aria-expanded={touchOpenId === item.promptId}
            onClick={() => { setTouchOpenId((current) => (current === item.promptId ? null : item.promptId)); }}
            className="dock-more ml-auto h-7 w-7 shrink-0 items-center justify-center rounded-md text-ink-faint transition-colors hover:bg-ink/[0.05] hover:text-ink"
          >
            <Icon name="more" size={14} />
          </button>
          {waitsForEdit ? (
            <span data-queue-waits-hint className="shrink-0 text-[12px] text-ink-faint">
              {t('queue.waitsForEdit')}
            </span>
          ) : null}
          <span
            data-queue-row-actions
            data-shown={armed || touchOpenId === item.promptId || quarantined ? '' : undefined}
            className="dock-reveal ml-auto flex shrink-0 items-center gap-0.5"
          >
            {onChangeTiming !== undefined && !held && !quarantined ? (
              <SearchableSelect
                ariaLabel={t('queue.timingAria')}
                triggerData={{ 'data-timing-picker': item.promptId }}
                disabled={pending}
                title={t(TIMING_HINT_KEY[item.appendTiming ?? 'agent_idle'])}
                value={item.appendTiming ?? 'agent_idle'}
                align="end"
                placement="above"
                options={QUEUE_TIMINGS.map((optionTiming) => ({
                  value: optionTiming,
                  label: t(TIMING_SHORT_KEY[optionTiming]),
                  dataAttrs: { 'data-timing': optionTiming },
                }))}
                onChange={(next) => {
                  const nextTiming = next as DeferredAppendTiming;
                  if (nextTiming === (item.appendTiming ?? 'agent_idle')) return;
                  run(item.promptId, (id) => onChangeTiming(id, nextTiming));
                }}
                buttonClassName="flex h-7 items-center gap-1 rounded-md border border-transparent bg-transparent px-1.5 text-[12px] text-ink-soft transition-colors duration-[var(--kiki-motion-quick)] hover:bg-ink/[0.05] hover:text-ink disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none"
              />
            ) : null}
            {onEdit !== undefined && !held && !quarantined && item.originKind !== 'cron_job' && (item.text !== '' || (item.media?.length ?? 0) > 0) ? (
              <button
                type="button"
                disabled={pending || editLocked}
                onClick={() => { onEdit(item.promptId); }}
                title={t('queue.editTitle')}
                aria-label={t('sv.queueEditAria')}
                className="h-7 rounded-md px-2 text-[12px] font-normal text-ink-soft transition-colors duration-[var(--kiki-motion-quick)] hover:bg-ink/[0.05] hover:text-ink disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none"
              >
                {t('sv.queueEdit')}
              </button>
            ) : null}
            {held ? null : (
              <button
                type="button"
                data-queue-retry-action={row.quarantineReason === 'external_retry' ? '' : undefined}
                disabled={pending || sendNowDisabled || sendNowUnavailable !== undefined}
                onClick={() => { run(item.promptId, onSendNow); }}
                title={sendNowDisabled ? t('sv.sendPaused') : sendNowUnavailable ?? t('sv.queueSendNowTitle')}
                aria-label={row.quarantineReason === 'external_retry' ? t('queue.retryAction') : t('sv.queueSendNow')}
                className="h-7 rounded-md px-2 text-[12px] font-normal text-ink transition-colors duration-[var(--kiki-motion-quick)] hover:bg-ink/[0.05] disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none"
              >
                {row.quarantineReason === 'external_retry' ? t('queue.retryAction') : t('sv.queueSendNow')}
              </button>
            )}
            <button
              type="button"
              disabled={pending}
              onClick={() => { clickRemove(item.promptId); }}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && armed) {
                  event.preventDefault();
                  event.stopPropagation();
                  setArmedRemoveId(null);
                }
              }}
              title={armed ? t('queue.removeConfirmTitle') : t('sv.queueRemoveTitle')}
              aria-label={armed ? t('queue.removeConfirm') : quarantined ? t('queue.discardAction') : t('sv.queueRemove')}
              className={`h-7 rounded-md px-2 text-[12px] font-normal transition-colors disabled:opacity-50 focus-visible:ring-2 focus-visible:outline-none ${
                armed
                  ? 'bg-danger/10 text-danger hover:bg-danger/15 focus-visible:ring-danger/50'
                  : 'text-ink-soft hover:bg-ink/[0.05] hover:text-ink focus-visible:ring-selected-ink/40'
              }`}
            >
              {armed ? t('queue.removeConfirm') : quarantined ? t('queue.discardAction') : t('sv.queueRemove')}
            </button>
          </span>
          </>
        )}
      </li>
    );
  };

  for (const row of rows) {
    if (row.kind === 'message' && idleIds.has(row.itemId)) {
      const node = renderRow(row, undefined);
      if (node !== null) idleNodes.push(node);
    }
  }

  const bandOrder: readonly SessionQueueBand[] = ['ready', 'waiting', 'review'];
  for (const band of bandOrder) {
    const members = bandRows[band];
    if (members.length === 0) continue;
    if (showBandHeaders) {
      rowNodes.push(
        <li
          key={`band-${band}`}
          aria-hidden
          data-queue-band-header={band}
          className={`flex items-center gap-1.5 px-1.5 pt-1.5 pb-0.5 text-[11px] font-normal first:pt-0 ${
            band === 'review' ? 'text-attention' : 'text-ink-faint'
          }`}
        >
          <span>{t(`queue.band.${band}` as I18nKey)}</span>
          <span className="tabular-nums opacity-70">{members.length}</span>
        </li>,
      );
    }
    members.forEach((row, indexInBand) => {
      if (dropTarget !== null && dropTarget.placement === 'before' && dropTarget.targetId === row.itemId) {
        rowNodes.push(<li key={`drop-before-${row.itemId}`} aria-hidden className="pointer-events-none mx-1 h-0.5 rounded-full bg-accent" />);
      }
      const node = renderRow(row, band === 'ready' ? indexInBand + 1 : undefined);
      if (node !== null) rowNodes.push(node);
      if (dropTarget !== null && dropTarget.placement === 'after' && dropTarget.targetId === row.itemId) {
        rowNodes.push(<li key={`drop-after-${row.itemId}`} aria-hidden className="pointer-events-none mx-1 h-0.5 rounded-full bg-accent" />);
      }
    });
  }

  return (
    <AgentRefResolutionProvider value={queueAgentRefResolution}>
    <section
      data-queue-strip
      data-queue-sort-mode={sortMode ? '' : undefined}
      data-queue-edit-hold={editIndex >= 0 ? '' : undefined}
      aria-label={t(rows.length === 0 ? 'queue.records' : 'sv.queueAria')}
      aria-describedby={editIndex >= 0 ? noticeId : undefined}
    >
      {idleNodes.length > 0 ? (
        <div data-queue-idle-region className="mb-1 rounded-md bg-ink/[0.025] px-1 py-1">
          <div className="flex min-h-7 items-center gap-2 px-1.5 text-[12px] font-normal text-ink-soft">
            <Icon name="clock" size={12} />
            {t('queue.scheduledMode', { mode: t('cron.delivery.idle') })}
          </div>
          <ol className="flex flex-col gap-0.5">{idleNodes}</ol>
        </div>
      ) : null}
      <header className="flex min-h-7 items-center gap-1.5 pl-1.5">
        {/* The row already names the count; the header reads as drain order. */}
        <span className="min-w-0 flex-1 text-[12px] text-ink-faint">
          {sortMode ? t('queue.sortHint') : t('queue.drainOrder')}
        </span>
        {draggable && coarsePointer && editingPromptId === undefined ? (
          <button
            type="button"
            data-queue-sort-toggle
            aria-pressed={sortMode}
            onClick={() => { setSortMode((value) => !value); setTouchOpenId(null); }}
            className={`h-9 shrink-0 rounded-md px-3 text-[12px] font-normal transition-colors duration-[var(--kiki-motion-quick)] focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none ${
              sortMode ? 'bg-ink/[0.07] text-ink hover:bg-ink/[0.09]' : 'text-ink-soft hover:bg-ink/[0.05] hover:text-ink'
            }`}
          >
            {sortMode ? t('queue.sortDone') : t('queue.sortMode')}
          </button>
        ) : null}
        {hasPromptContinuation && promptContinuation !== undefined ? (
          <button
            type="button"
            data-content-continuation-action=""
            disabled={promptContinuation.status?.status === 'loading'}
            onClick={() => { promptContinuation.onRequest(); }}
            title={
              promptContinuation.status?.status === 'error'
                ? t('queue.recordsFailed')
                : promptContinuation.coverage.total > 0
                  ? t('queue.recordsLoaded', { shown: promptContinuation.coverage.returned, total: promptContinuation.coverage.total })
                  : t('queue.moreRecords')
            }
            aria-label={promptContinuation.status?.status === 'error' ? t('queue.recordsFailed') : t('queue.records')}
            className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-ink/[0.05] focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none disabled:opacity-50 pointer-coarse:h-9 pointer-coarse:w-9 ${
              promptContinuation.status?.status === 'error' ? 'text-danger' : 'text-ink-faint hover:text-ink'
            }`}
          >
            <Icon name="refresh" size={12} className={promptContinuation.status?.status === 'loading' ? 'spinner' : undefined} />
          </button>
        ) : null}
        {sortMode || rows.length === 0 ? null : (
          <button
            type="button"
            onClick={onClearAll}
            title={t('sv.queueClearAllTitle')}
            className="h-7 shrink-0 rounded-md px-2 text-[12px] text-ink-soft transition-colors duration-[var(--kiki-motion-quick)] hover:bg-ink/[0.05] hover:text-ink disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none pointer-coarse:h-9 pointer-coarse:px-3"
          >
            {t('sv.queueClearAll')}
          </button>
        )}
      </header>
      {editBlocksTail ? (
        <p id={noticeId} role="status" data-queue-hold-notice className="flex items-center gap-1.5 px-1.5 pb-1 text-[12px] text-ink-soft">
          <Icon name="hold" size={12} className="shrink-0 text-ink-faint" />
          <span className="min-w-0">
            {editIndex > 0 ? t('queue.holdNoticeAhead', { count: editIndex }) : t('queue.holdNotice')}
          </span>
        </p>
      ) : null}
      <ol ref={listRef} className="flex flex-col gap-0.5 pb-1">
        {rowNodes}
      </ol>
    </section>
    </AgentRefResolutionProvider>
  );
}
