/**
 * Transcript — journal-style rendering of the session blocks: generous
 * whitespace, assistant answers set as unframed prose, soft paper user
 * bubbles, quiet italic thinking lines, tool steps as a compact timeline,
 * dark shell islands, and inline decision strips for approvals/questions.
 *
 * The variable-height block list is windowed with TanStack Virtual under a
 * single viewport/follow state machine (`timeline/timelineViewport.ts` +
 * `timeline/useTimelineFollow.ts`) that owns append follow, streaming growth,
 * prepend anchoring, older-history directional intent, and full-measurement
 * reset restoration. Runs of ≥2 consecutive
 * tool blocks fold into a "Steps · N" group (aionui's
 * MessageToolGroupSummary, Apache-2.0; kiki auto-expands on error only, not
 * while running).
 */

import {
  Fragment,
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type UIEvent as ReactUIEvent,
} from 'react';
import {
  rowAgentNamesEqual,
  rowBlockOrderEqual,
  rowChildBlocksEqual,
  rowFailedTailTurnEqual,
  rowForestEqual,
  rowForkableAssistantEqual,
  rowLatestFinalAssistantEqual,
  rowLatestRegeneratableTargetEqual,
  rowPromotedReplyEqual,
  rowSenderIdentitiesEqual,
  rowStoppedTailTurnEqual,
  rowSubagentFormOverridesEqual,
  TranscriptRowDispatcher,
  type TopEdgeViewState,
  type TranscriptRowDispatcherSharedProps,
  type TranscriptRowRenderers,
  type TranscriptTopEdgeProps,
} from './timeline/TranscriptRowDispatcher';
import {
  findDisclosureTrigger,
  useDisclosureHold,
  type DisclosureHoldHandle,
} from './timeline/useDisclosureHold';
import { MessageFooterSlots } from './plugins/WorkbenchPluginSlots';
import { NativeFactsRow } from './timeline/NativeFactsRow';
import {
  AGENT_LANE,
  EMPTY_STRING_ARRAY,
  EMPTY_STRING_SET,
  EMPTY_CUT_STEPS,
  EMPTY_TRANSCRIPT_ITEM_KEY,
  TranscriptEditingProvider,
  USER_MESSAGE_DETAILS_ROOTS,
  USER_MESSAGE_ROOTS,
  useRowEditingState,
  anchorIdentityForNode,
  collectDisplayNodeTurnIds,
  dedupeBoundaryUserBlocks,
  displayNodeTurnId,
  locateIndexFor,
  mergeSubagentRows,
  messageSpeakerKey,
  nodeKey,
  nodeMatchesStepId,
  queuedPromptsLast,
  sameTurn,
  timelineLane,
  timelineNodesEqual,
  useEditingBlockPins,
  useStableCutStepsEntries,
  useStableForest,
  useStableStringArray,
  useTimelineRows,
  virtualNodeKey,
  type CutStepsTurnEntry,
  type HistoryFoldMemberNode,
  type RenderHistoryFold,
  type RenderNode,
  type SenderIdentity,
  type TimelineNode,
  type TranscriptVirtualNode,
} from './timeline/useTimelineRows';
import { isUndoAnchorOrigin, type TextPresentation, type ContentRef } from '@kiki/transcript';
import { defaultRangeExtractor, useVirtualizer, type Virtualizer } from '@tanstack/react-virtual';

import type { QuestionAnswer, SessionInterruptedWork, SessionSeedMode } from '@kiki/protocol';
import { cssZoomFactor } from '../lib/uiZoom';
import type { TimelineOffshootItem } from './fork/forkLineageModel';
import { useActiveTranscriptMedia } from './ActiveTranscriptMediaPill';

import type { I18nKey } from '@kiki/session-core/i18n';
import { API_CODES, isSessionLockedMessage, type SessionCursor } from '@kiki/session-core/transport';
import {
  getAnnotationOverride,
  writeAnnotationOverride,
  sourceTextVersion,
  parseSelectionCarryovers,
  buildQuotePrefix,
  isNativeExecutor,
  type TimelineAnnotation,
  type ComposerAttachment,
  appendToDraft,
} from '@kiki/session-core/composer';
import {
  subscribeSettings,
  settingsServerSnapshot,
  settingsSnapshot,
  type CatalogModelLike,
} from '@kiki/session-core/settings';
import {
  agentRefsOfBlock,
  assistantMessageIdFromBlock,
  buildSupersededIncidentState,
  classifyNoticePlacement,
  groupHasError,
  groupHasRunning,
  groupSummary,
  interactiveInputRemainingMs,
  isCrossThreadUserBlock,
  isMediaTool,
  isRoomUserBlock,
  MAIN_AGENT_ID,
  type AgentForest,
  type AssistantBlock,
  type Block,
  type LatestRegeneratableAssistantTarget,
  type MediaRun,
  type NoticeBlock,
  type TimelinePlacement,
  type SubagentEnding,
  type SessionController,
  type SessionViewState,
  type SubagentBlock,
  type SystemBlock,
  type ThinkingBlock,
  type ToolBlock,
  type ToolGroup,
  type TurnExecutionInfo,
  type TurnGap,
  type TurnReplyGap,
  type TurnRetryInfo,
  type TurnTailInfo,
  type UserBlock,
  type ActivitySummary,
  type MessageBlock,
} from '@kiki/session-core/session';
import { plainInline } from '@kiki/session-core/util';
import { useI18n } from '../i18n';
import { useEmbedMode } from '../embed/embedContext';
import { anySignal } from '../lib/abortSignal';
import {
  locateInTimeline,
  blockIdForMessage,
  normalizeTurnId,
  registerTimelineLocator,
  timelineBecameVisible,
  timelineTargetKey,
  type LocateOutcome,
  type TimelineTarget,
} from '../lib/timelineLocate';
import { timelineSnapshotKey, type TimelineReadingSnapshot } from '../lib/navViewState';
import { restoreTimelineReading, type TimelineReadingAdapter } from '../lib/timelineReading';
import { useNavSnapshotAdapter } from '../lib/useNavSnapshot';
import { useTimelineVisitLocator } from '../lib/useTimelineNavigation';
import { useCollapsibleOverflow } from '../lib/collapsibleOverflow';
import { usePhoneMode } from '../lib/layoutHooks';
import { HistoryLine } from './ActivityHistory';
import {
  ActivityRow,
  ACTIVITY_GUTTER,
  TimelineDivider,
} from './timeline/ActivityRow';
import { lazyComponent } from '../lib/lazyComponent';
import type { AnnotationPopoverOpen } from './AnnotationPopover';
import type { ConversationAnnotationStore } from './agent-workspace/useConversationAnnotations';
import {
  TranscriptAnnotationsContext,
  TranscriptAnnotationTargetStore,
  useBlockAnnotationMarks,
  useTranscriptAnnotationById,
} from './timeline/transcriptAnnotationStore';
import { QuoteChip } from './ContextChips';
import { ModelDisplayProvider, useResolvedModelDisplay } from './timeline/ModelDisplayContext';
import { useOptionalConnection } from '../state/connection';
import {
  TRANSCRIPT_END_THRESHOLD,
  TRANSCRIPT_ROW_GAP,
  TRANSCRIPT_TAIL_GAP,
  captureMeasuredItemSizes,
  estimateTranscriptRowHeight,
  measureTranscriptRow,
  observeRowMutations,
  reconcileMountedRows,
  type TranscriptVirtualizer,
} from './transcriptVirtualizer';
import {
  DEFAULT_TRANSCRIPT_VIEWPORT_WIDTH,
} from './timeline/rowHeightEstimate';
import {
  TRANSCRIPT_CACHE_WIDTH_TOLERANCE_PX,
  buildInitialMeasurementsCache,
  getTranscriptSessionCache,
  invalidateTranscriptSessionMeasurements,
  isTranscriptMeasurementCacheValid,
  peekTranscriptSessionCache,
  setTranscriptSessionCache,
  transcriptSessionCacheKey,
  type TranscriptSessionCacheEntry,
} from './timeline/transcriptSessionCache';
import { TIMELINE_BOTTOM_LANDING_PX } from './timeline/timelineViewport';
import { useTimelineFollow, type TimelineScrollOps } from './timeline/useTimelineFollow';
import { useOlderHistoryPagination } from './timeline/useOlderHistoryPagination';
import { useInteractionPlacement } from './interactionPlacementContext';
import { AssistantOutputContent } from './output-layer/AssistantOutputContent';
import { useOutputLayer } from './output-layer/outputLayerStore';
import { buildFindItems } from './timeline/findItems';
import { createFindRevealStore, FindRevealContext, useFindReveal } from './timeline/findReveal';
import { parseKikiHookEvent } from './harness/kikiHook';
import {
  attrSelector,
  findRanges,
  paintFindHighlights,
  rangeIsClipped,
  registerFindHost,
  scrollRangeIntoView,
  turnOrdinal,
  type FindHost,
  type FindItem,
  type FindMatch,
} from '../lib/timelineFind';
import {
  EarlierPromptOutcomesRow,
  PromptOutcomeActionsContext,
  PromptOutcomeLine,
  usePromptOutcomeActions,
  type PromptOutcomeActions,
} from './timeline/PromptOutcome';
import { AdmissionLine, useAdmissionView } from './timeline/AdmissionLine';
import { Markdown } from './Markdown';
import { AgentRefResolutionProvider } from './AgentRefChip';
import { RenderedImageScope, useRenderedImageTargets } from './markdown/renderedImages';
import { MediaPart, MediaPartList, useActiveDraftKey, type MediaFailureKind } from './mediaParts';
import { mediaOutcomeKey } from './imageActions';
import { basenameOf, extractToolOutputMedia, toolResultMedia, type MediaRef } from '@kiki/session-core/composer/media';
import { matchesMediaRef } from './mediaGallery';
import { MediaGalleryOrder, useMediaPreview } from './mediaPreviewContext';
import { ElapsedClock, RelativeTime } from './RelativeTime';
import { formatWorkingDuration } from './composerWorking';
import { NestedFoldContext, NestedFoldStore } from './timeline/nestedFold';
import {
  CompactionRecoveryContext,
  InvocationContext,
  latestLineOf,
  NoticePlacementCtx,
  parseTimelineMs,
  subagentAutoForm,
  subagentStatusTone,
  useSharedSecondClock,
  type SubagentCardForm,
} from './timeline/subagentShared';
import { plainFailure } from './agent-panel/failureText';
import { CopyButton } from './timeline/ContentCopyButton';
import { MessageLinkContext, MessageRowActions, messageLinkHref, useMessageLink, useMessageRowTapActions } from './RowActions';

import {
  activityOutcomeLabels,
  DURATION_WORTH_SHOWING_MS,
  extractPendingThreadMessageId,
  hasTurnTailSurfaceContent,
  TranscriptDeliveryProvider,
} from './timeline/transcriptDeliveryContext';
import { DisclosureChevron, Icon, OutcomeMark, Spinner } from './icons';
import { Wordmark } from './Wordmark';
import { useAutomaticContentRead, useContentContinuation, useTranscriptController, useTranscriptTarget } from './transcriptDetail';
import { useSessionRemainderPending } from './SessionRemainder';
import { ContentContinuation, ContentOriginalDownload, ContinuationRow, frameContentSource, MESSAGE_TEXT_ROOTS, TURN_STEP_ARRAY_PATHS, TURN_STEP_ROOTS } from './ContentContinuation';
import { ContentRangeText } from './ContentRangeText';
import { displayUserMessageText, isInboundCommUserBlock, stripLeadingPeerPrefix } from './message/messageSource';
import { speakerOf } from './message/messageTimeline';
import { writeTimelineView, type TimelineView } from './message/messageViewMode';

export { subagentAutoForm, type SubagentCardForm } from './timeline/subagentShared';
export { mergeSubagentRows, queuedPromptsLast, useStableForest, type SenderIdentity } from './timeline/useTimelineRows';

const AnnotationPopover = lazyComponent(() => import('./AnnotationPopover').then((m) => m.AnnotationPopover));
const SentAnnotationsBubble = lazyComponent(() => import('./SentAnnotationsBubble').then((m) => m.SentAnnotationsBubble));
const ApprovalCard = lazyComponent(() => import('./Interactions').then((m) => m.ApprovalCard));
const QuestionCard = lazyComponent(() => import('./Interactions').then((m) => m.QuestionCard));
const InteractionRecord = lazyComponent(() => import('./Interactions').then((m) => m.InteractionRecord));
const MergedInteractionRecord = lazyComponent(() => import('./Interactions').then((m) => m.MergedInteractionRecord));
const FindBar = lazyComponent(() => import('./timeline/FindBar').then((m) => m.FindBar));
const ToolCard = lazyComponent(() => import('./ToolCard').then((m) => m.ToolCard));
const ExecutorNoteRow = lazyComponent(() => import('./timeline/ExecutorNotes').then((m) => m.ExecutorNoteRow));
const TurnExecutionBadge = lazyComponent(() => import('./timeline/ExecutorNotes').then((m) => m.TurnExecutionBadge));
const SubagentEndedRow = lazyComponent(() => import('./timeline/FoldRows').then((m) => m.SubagentEndedRow));
const SubagentGroupRow = lazyComponent(() => import('./timeline/FoldRows').then((m) => m.SubagentGroupRow));
const ModelSwitchNotice = lazyComponent(() => import('./model-switch/ModelSwitchNotice').then((m) => m.ModelSwitchNotice));
const TimelineErrorCallout = lazyComponent(() => import('./timeline/TimelineErrorCallout').then((m) => m.TimelineErrorCallout));
const TurnTailSurface = lazyComponent(() => import('./timeline/TurnTailSurface').then((m) => m.TurnTailSurface));
const FloorNavRail = lazyComponent(() => import('./FloorNavRail').then((m) => m.FloorNavRail));
const EditUserRow = lazyComponent(() => import('./message/EditUserRow').then((m) => m.EditUserRow));
export const ShellMessage = lazyComponent(() => import('./timeline/TranscriptProcessBlocks').then((m) => m.ShellMessage));
const SubagentCard = lazyComponent(() => import('./timeline/TranscriptProcessBlocks').then((m) => m.SubagentCard));
const SubagentEventRow = lazyComponent(() => import('./timeline/TranscriptProcessBlocks').then((m) => m.SubagentEventRow));
const SystemReminderMessage = lazyComponent(() => import('./timeline/TranscriptProcessBlocks').then((m) => m.SystemReminderMessage));
const PlainSystemMessage = lazyComponent(() => import('./timeline/TranscriptProcessBlocks').then((m) => m.PlainSystemMessage));
const SkillMessage = lazyComponent(() => import('./timeline/TranscriptProcessBlocks').then((m) => m.SkillMessage));
const Notice = lazyComponent(() => import('./timeline/TranscriptProcessBlocks').then((m) => m.Notice));
const TimelineOffshootRail = lazyComponent(() => import('./fork/TimelineOffshootRail').then((m) => m.TimelineOffshootRail));
const ActiveTranscriptMediaPill = lazyComponent(() => import('./ActiveTranscriptMediaPill').then((m) => m.ActiveTranscriptMediaPill));
const ExternalTextRow = lazyComponent(() => import('./timeline/ExternalTextRow').then((m) => m.ExternalTextRow));
const KikiHookRow = lazyComponent(() => import('./timeline/KikiHookRow').then((m) => m.KikiHookRow));
const PeerThreadSource = lazyComponent(() => import('./PeerThreadSource').then((m) => m.PeerThreadSource));
const BridgedOriginRow = lazyComponent(() => import('./message/BridgedOriginLine').then((m) => m.BridgedOriginRow));
const MessageRow = lazyComponent(() => import('./message/MessageRow').then((m) => m.MessageRow));
const SpeakerHead = lazyComponent(() => import('./message/MessageRow').then((m) => m.SpeakerHead));
const ActivitySummaryRow = lazyComponent(() => import('./message/MessageTimelineRows').then((m) => m.ActivitySummaryRow));
const HandoffRow = lazyComponent(() => import('./message/MessageTimelineRows').then((m) => m.HandoffRow));
const OutcomeLine = lazyComponent(() => import('./message/MessageTimelineRows').then((m) => m.OutcomeLine));
const PresenceLine = lazyComponent(() => import('./message/MessageTimelineRows').then((m) => m.PresenceLine));
const InboundCommRow = lazyComponent(() => import('./timeline/TimelineCommRow').then((m) => m.InboundCommRow));
const MessageInboundCommRow = lazyComponent(() => import('./timeline/TimelineCommRow').then((m) => m.MessageInboundCommRow));
const MessageOutboundToolCommRow = lazyComponent(() => import('./timeline/TimelineCommRow').then((m) => m.MessageOutboundToolCommRow));

const CORE_TIMELINE_PRELOAD_BATCHES: readonly (readonly { preload(): Promise<unknown> }[])[] = [
  [ToolCard, SubagentGroupRow, SubagentEndedRow],
  [SubagentCard, SubagentEventRow, ShellMessage, SystemReminderMessage, PlainSystemMessage, SkillMessage, Notice],
  [MessageRow, SpeakerHead, ActivitySummaryRow, HandoffRow, OutcomeLine, PresenceLine],
  [InboundCommRow, MessageInboundCommRow, MessageOutboundToolCommRow, ExecutorNoteRow, TurnExecutionBadge],
  [ModelSwitchNotice, TimelineErrorCallout, ExternalTextRow, KikiHookRow, BridgedOriginRow, PeerThreadSource],
];
let nextTimelinePreloadBatch = 0;

/**
 * Warm lazy timeline row chunks strictly off the critical first-paint path:
 * schedule immediately on real browser idle after first paint, yielding only
 * while the user is actively typing/IME.
 */
function scheduleCoreTimelineRowPreload(): () => void {
  if (nextTimelinePreloadBatch >= CORE_TIMELINE_PRELOAD_BATCHES.length) return () => {};
  let cancelled = false;
  let rafId: number | null = null;
  let idleId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;

  const scheduleIdle = (): void => {
    if (cancelled || nextTimelinePreloadBatch >= CORE_TIMELINE_PRELOAD_BATCHES.length) return;
    const runBatch = (): void => {
      if (cancelled || nextTimelinePreloadBatch >= CORE_TIMELINE_PRELOAD_BATCHES.length) return;
      const typingMs = interactiveInputRemainingMs();
      if (typingMs > 0) {
        timerId = setTimeout(() => {
          timerId = null;
          scheduleIdle();
        }, typingMs);
        return;
      }
      const batch = CORE_TIMELINE_PRELOAD_BATCHES[nextTimelinePreloadBatch]!;
      nextTimelinePreloadBatch += 1;
      for (const component of batch) void component.preload();
      if (nextTimelinePreloadBatch < CORE_TIMELINE_PRELOAD_BATCHES.length) {
        scheduleIdle();
      }
    };
    const ric = (globalThis as {
      readonly requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    }).requestIdleCallback;
    if (typeof ric === 'function') {
      idleId = ric(() => {
        idleId = null;
        runBatch();
      }, { timeout: 1500 });
    } else {
      timerId = setTimeout(() => {
        timerId = null;
        runBatch();
      }, 0);
    }
  };

  if (typeof requestAnimationFrame === 'function') {
    rafId = requestAnimationFrame(() => {
      rafId = null;
      scheduleIdle();
    });
  } else {
    scheduleIdle();
  }

  return () => {
    cancelled = true;
    if (rafId !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
    const cic = (globalThis as { readonly cancelIdleCallback?: (id: number) => void }).cancelIdleCallback;
    if (idleId !== null && typeof cic === 'function') cic(idleId);
    if (timerId !== null) clearTimeout(timerId);
  };
}

if (import.meta.env.MODE === 'test') {
  await Promise.all([
    AnnotationPopover.preload(),
    SentAnnotationsBubble.preload(),
    ApprovalCard.preload(),
    QuestionCard.preload(),
    InteractionRecord.preload(),
    MergedInteractionRecord.preload(),
    FindBar.preload(),
    ToolCard.preload(),
    ExecutorNoteRow.preload(),
    TurnExecutionBadge.preload(),
    SubagentEndedRow.preload(),
    SubagentGroupRow.preload(),
    ModelSwitchNotice.preload(),
    TimelineErrorCallout.preload(),
    TurnTailSurface.preload(),
    FloorNavRail.preload(),
    EditUserRow.preload(),
    ShellMessage.preload(),
    SubagentCard.preload(),
    SubagentEventRow.preload(),
    SystemReminderMessage.preload(),
    PlainSystemMessage.preload(),
    SkillMessage.preload(),
    Notice.preload(),
    TimelineOffshootRail.preload(),
    ActiveTranscriptMediaPill.preload(),
    ExternalTextRow.preload(),
    KikiHookRow.preload(),
    PeerThreadSource.preload(),
    BridgedOriginRow.preload(),
    MessageRow.preload(),
    SpeakerHead.preload(),
    ActivitySummaryRow.preload(),
    HandoffRow.preload(),
    OutcomeLine.preload(),
    PresenceLine.preload(),
    InboundCommRow.preload(),
    MessageInboundCommRow.preload(),
    MessageOutboundToolCommRow.preload(),
  ]);
}
import { useMessageViewContext } from './message/messageViewContext';

/**
 * Decorate `@subagent` tokens in user prose as accent chips
 * (deepseek-harness's projectUserText, MIT — token shape only, no
 * lexicon). Presentation-only: every slice comes from the original string at
 * exact offsets, so selection/copy keeps the verbatim text.
 *
 * Slash-looking tokens are deliberately NOT chipped: a leading `/` is plain
 * prose unless the submit-time command resolution matched a registered
 * skill/command (that path renders from the activation record as a SkillBlock
 * instead), so text shape alone is never sufficient evidence for a skill
 * label.
 */
export function projectUserText(text: string): ReactNode {
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const match of text.matchAll(/(^|\s)(@[\w-]+)(?=\s|$)/g)) {
    const tokenStart = match.index + (match[1]?.length ?? 0);
    const label = match[2] ?? '';
    if (tokenStart > cursor) parts.push(text.slice(cursor, tokenStart));
    parts.push(
      <span
        key={tokenStart}
        data-ref-chip="subagent"
        className="rounded-md bg-ink/[0.05] px-1 py-px font-mono text-[12px] font-normal text-ink"
      >
        {label}
      </span>,
    );
    cursor = tokenStart + label.length;
  }
  if (parts.length === 0) return text;
  if (cursor < text.length) parts.push(text.slice(cursor));
  return <>{parts}</>;
}

/**
 * Row-level action surface handed down from SessionView. Absent on read-only
 * or subagent transcripts — no hover actions render there.
 */
export interface TranscriptRowActions {
  /** Resyncing / resync failed: mutating actions render but disable. */
  disabled: boolean;
  /** Specific reason mutating actions are disabled (resyncing vs resync failed). */
  disabledReason?: string;
  onEditMessage: (
    block: UserBlock,
    text: string,
    attachments?: readonly ComposerAttachment[],
    presentation?: TextPresentation,
    expectedCursor?: SessionCursor,
  ) => boolean | void | Promise<boolean | void>;
  loadEditAttachments?: (block: UserBlock, signal: AbortSignal) => Promise<readonly ComposerAttachment[]>;
  onRegenerate: (block: AssistantBlock, targetMessageId?: string) => void;
  canRewrite?: (block: UserBlock | AssistantBlock) => boolean;
  onAccelerate?: (promptId: string) => void;
  onFork?: (block: UserBlock | AssistantBlock, seed?: SessionSeedMode) => void | Promise<unknown>;
  onBranchHead?: (seed?: SessionSeedMode) => void;
  forkBusy?: boolean;
  /** False when the session's engine cannot fork (external handshake said no): the fork action leaves the row. */
  canFork?: boolean;
  /** Re-run the stopped turn (regenerate its assistant reply). */
  onResumeStopped?: (block: AssistantBlock) => void;
}

function sliceClampedTextPresentation(
  presentation: TextPresentation | undefined,
  offset: number,
  totalLength: number,
): TextPresentation | undefined {
  if (presentation === undefined || totalLength <= 0) return undefined;
  const endLimit = offset + totalLength;
  const spans = presentation.spans
    .filter((span) => span.end > offset && span.start < endLimit)
    .map((span) => {
      const start = Math.max(0, span.start - offset);
      const end = Math.min(totalLength, span.end - offset);
      return { ...span, start, end };
    })
    .filter((span) => span.end > span.start);
  return spans.length > 0 ? { spans } : undefined;
}

function canChangeUserRow(block: UserBlock): boolean {
  return block.userMessageId !== undefined && block.promptStatus === undefined && block.steerStatus === undefined &&
    (block.promptOutcome === undefined || (block.promptOutcome.inHistory ?? block.promptOutcome.delivered)) &&
    block.contentPending !== true && isUndoAnchorOrigin(block.sourceOrigin);
}

const UserMessage = memo(function UserMessage({
  block,
  onCancelQueued,
  onRetryPending,
  rowActions,
  annotations,
  senderIdentities,
  onOpenAgent,
  superseded = false,
}: {
  block: UserBlock;
  onCancelQueued?: (promptId: string) => void;
  onRetryPending?: (promptId: string) => void;
  rowActions?: TranscriptRowActions;
  /** Timeline annotations anchored to this message's text (identity-stable). */
  annotations?: readonly TimelineAnnotation[];
  /** senderAgentId → role profile / model, for the injected-message label. */
  senderIdentities?: ReadonlyMap<string, SenderIdentity>;
  /**
   * Opens an agent's own timeline — the same entry the timeline's subagent
   * cards use. The injected sender's name calls it with the sender's real
   * agent id; with no opener (a read-only surface) that name stays a label.
   */
  onOpenAgent?: (agentId: string) => void;
  superseded?: boolean;
}) {
  const { t, time } = useI18n();
  const { sessionId } = useMessageViewContext();
  const scopedAnnotations = useBlockAnnotationMarks(block.id);
  const effectiveAnnotations = annotations ?? scopedAnnotations;
  const sourceVersion = useMemo(() => sourceTextVersion(block.text), [block.text]);
  const outcomeActions = usePromptOutcomeActions();
  const messageLink = useMessageLink();
  const { editing, startEditing, stopEditing } = useRowEditingState(block.id);
  const tapActions = useMessageRowTapActions<HTMLDivElement>();
  const { contentRef, contentId, isOverflowing, expanded, toggle } =
    useCollapsibleOverflow<HTMLDivElement>(block.text);
  const clipped = !expanded && isOverflowing;
  useFindReveal(`clamp:${block.id}`, expanded, useCallback((open: boolean) => { if (open) toggle(); }, [toggle]));

  const continuation = useContentContinuation(block.contentSource, USER_MESSAGE_ROOTS);
  const retryTextRead = useAutomaticContentRead(block.contentSource, MESSAGE_TEXT_ROOTS);
  const retryDetailsRead = useAutomaticContentRead(
    block.contentSource?.kind === 'prompt' || block.contentSource?.kind === 'marker' ? block.contentSource : undefined,
    USER_MESSAGE_DETAILS_ROOTS,
  );
  const reader = useTranscriptController();
  const target = useTranscriptTarget();
  const textRange = continuation.pending.some((ref) => MESSAGE_TEXT_ROOTS.includes(String(ref.path[0])) &&
    reader !== undefined && target !== undefined && reader.isContentRange(target.agentId, ref));
  const detailsRangeRefs = useMemo(
    () =>
      reader === undefined || target === undefined
        ? []
        : continuation.pending.filter(
            (ref) =>
              ((ref.path[0] === 'content' && ref.kind === 'text') ||
                (ref.path[0] === 'payload' && ref.path[1] === 'text' && ref.kind === 'text')) &&
              reader.isContentRange(target.agentId, ref),
          ),
    [continuation.pending, reader, target],
  );
  const promptTextRange = detailsRangeRefs.length > 0;
  const promptRangeMap = useMemo(() => {
    const map = new Map<number, ContentRef>();
    for (const ref of detailsRangeRefs) {
      if (ref.path[0] === 'content' && typeof ref.path[1] === 'number' && ref.path[2] === 'text') {
        map.set(ref.path[1], ref);
      }
    }
    return map;
  }, [detailsRangeRefs]);
  const orderedPromptSegments = useMemo(() => {
    if (!promptTextRange || promptRangeMap.size === 0 || block.promptTextParts === undefined || block.promptTextParts.length <= 1) {
      return undefined;
    }
    const items: (
      | { readonly kind: 'bubble'; readonly key: string; readonly text: string }
      | { readonly kind: 'range'; readonly key: string; readonly ref: ContentRef; readonly presentation?: TextPresentation }
    )[] = [];
    let pendingTexts: string[] = [];
    let pendingStart = 0;
    const flushBubble = () => {
      if (pendingTexts.length === 0) return;
      items.push({ kind: 'bubble', key: `bubble-${pendingStart}`, text: pendingTexts.join('\n') });
      pendingTexts = [];
    };
    for (const part of block.promptTextParts) {
      const rangeRef = promptRangeMap.get(part.partIndex);
      const totalLength = rangeRef !== undefined ? Math.max(part.totalLength, rangeRef.total) : part.totalLength;
      const partPresentation =
        part.hasOwnPresentation
          ? sliceClampedTextPresentation(part.presentation, 0, totalLength)
          : sliceClampedTextPresentation(block.presentation, part.offset, totalLength);
      if (rangeRef !== undefined) {
        flushBubble();
        items.push({
          kind: 'range',
          key: JSON.stringify([rangeRef.source, rangeRef.path, rangeRef.revision]),
          ref: rangeRef,
          presentation: partPresentation,
        });
      } else {
        const projected = displayUserMessageText({
          ...block,
          text: part.text,
          presentation: partPresentation,
        });
        const partBody = parseSelectionCarryovers(projected.text, projected.presentation).body;
        if (partBody.trim() !== '') {
          if (pendingTexts.length === 0) pendingStart = part.partIndex;
          pendingTexts.push(partBody);
        }
      }
    }
    flushBubble();
    return items;
  }, [promptTextRange, promptRangeMap, block]);
  const serverRef = textRange ? undefined : continuation.pending.find((ref) => MESSAGE_TEXT_ROOTS.includes(String(ref.path[0])));
  const serverRemaining = serverRef !== undefined;
  const serverStatus = serverRef !== undefined ? continuation.statusOf(serverRef) : undefined;
  const automaticTextRead = reader !== undefined && target !== undefined;
  const isServerFailed = serverStatus?.status === 'error';
  const isServerLoading = !isServerFailed && serverRemaining && (automaticTextRead || serverStatus?.status === 'loading');
  const anyRange = continuation.pending.some((ref) => reader !== undefined && target !== undefined && reader.isContentRange(target.agentId, ref));
  const incomplete = block.contentPending === true || continuation.pending.length > 0;
  const canMutate = rowActions !== undefined && !incomplete && canChangeUserRow(block) && rowActions.canRewrite?.(block) !== false;
  const canLoadIncomplete = continuation.pending.length > 0 && continuation.canRequest === true && !anyRange;
  const anyContinuationFailed = continuation.pending.some((ref) => continuation.statusOf(ref)?.status === 'error');
  const errorSignature = continuation.pending
    .map((ref) => {
      const status = continuation.statusOf(ref);
      return status?.status === 'error' ? `${JSON.stringify(ref.path)}:${status.message}` : '';
    })
    .join('|');
  const [retryWaitingState, setRetryWaitingState] = useState<{
    readonly blockId: string;
    readonly dismissedErrorSignature: string;
  } | null>(null);
  const retryWaiting = retryWaitingState?.blockId === block.id;

  const handleContinue = useCallback(() => {
    if (clipped) {
      toggle();
      return;
    }
    if (serverRemaining && serverRef !== undefined) {
      if (automaticTextRead) retryTextRead(); else continuation.request(serverRef);
    }
  }, [clipped, toggle, serverRemaining, serverRef, continuation, automaticTextRead, retryTextRead]);
  const branchFold = block.branchFold;
  const senderAgentId = block.agentMessage?.senderAgentId ?? branchFold?.branchId;
  const senderIdentity = senderAgentId === undefined ? undefined : senderIdentities?.get(senderAgentId);
  const branchLabelName = branchFold === undefined ? undefined : (senderIdentity?.title ?? branchFold.branchTitle ?? branchFold.branchId);
  const senderLabel = branchFold !== undefined
    ? `${t(branchFold.done !== false ? 'transcript.branch.mergedFrom' : 'transcript.branch.foldedFrom')} · ${branchLabelName}`
    : block.agentMessage === undefined ? undefined
    : senderAgentId === 'main' ? t('agentMessage.fromMain')
    : t('agentMessage.fromAgent', { name: senderIdentity?.title ?? block.agentMessage.senderTaskName ?? senderAgentId ?? t('agentMessage.agent') });
  const senderModelDisplay = useResolvedModelDisplay(senderIdentity?.model);
  const senderMeta = branchFold !== undefined ? '' : [
    senderIdentity?.profile === undefined
      ? undefined
      : t('agentMessage.senderProfile', { profile: senderIdentity.profile }),
    senderIdentity?.model === undefined
      ? undefined
      : t('agentMessage.senderModel', { model: senderModelDisplay.label }),
  ].filter((part): part is string => part !== undefined).join(' · ');
  const [senderDetailsOpen, setSenderDetailsOpen] = useState(false);
  const senderDetailsId = useId();
  const senderModelRaw = senderIdentity?.model;
  const unknownDetail = t('agentMessage.detailsUnknown');
  const senderDetails =
    senderAgentId === undefined
      ? undefined
      : [senderIdentity?.title !== block.agentMessage?.senderTaskName ? senderIdentity?.title : undefined,
        t('agentMessage.senderDetails', {
          agentId: senderAgentId,
          profile: senderIdentity?.profile ?? unknownDetail,
          model: senderIdentity?.model ?? unknownDetail,
          task: block.agentMessage?.senderTaskName ?? branchFold?.branchTitle ?? unknownDetail,
        })].filter((part) => part !== undefined).join('\n');
  const senderOpen = senderAgentId === undefined || onOpenAgent === undefined
    ? undefined
    : () => { onOpenAgent(senderAgentId); };
  const senderAttrs = {
    'data-agent-message-sender': block.agentMessage?.senderAgentId,
    'data-peer-thread': block.peerThread?.sessionId,
    'data-branch-fold-sender': branchFold?.branchId,
  };
  const isPeerDialog = isCrossThreadUserBlock(block);
  // The bubble reads the body only: a message from another agent or thread
  // states its source in the header strip, while the durable text keeps
  // the producer's envelope for the model to read.
  const display = useMemo(() => displayUserMessageText(block), [block]);
  const carry = useMemo(() => parseSelectionCarryovers(display.text, display.presentation), [display.text, display.presentation]);
  const bodyText = isPeerDialog ? stripLeadingPeerPrefix(carry.body, true, false) : carry.body;
  const quoteItems = carry.quotes.length > 0
    ? carry.quotes
    : carry.quote !== null
      ? [{ quote: carry.quote, source: carry.quoteSource }]
      : [];
  const typedText = [
    ...carry.annotations.map((annotation) => `${buildQuotePrefix(annotation.quote)}${annotation.comment}\n\n`),
    ...quoteItems.map((item) => buildQuotePrefix(item.quote)),
    bodyText,
  ].join('');
  useEffect(() => {
    if (!retryWaiting || retryWaitingState === null) return;
    if (!incomplete) {
      setRetryWaitingState(null);
      if (typedText.trim() !== '') outcomeActions.onRetry?.(typedText);
      return;
    }
    if (!canLoadIncomplete) {
      setRetryWaitingState(null);
      return;
    }
    if (!anyContinuationFailed && retryWaitingState.dismissedErrorSignature !== '') {
      setRetryWaitingState({ blockId: block.id, dismissedErrorSignature: '' });
      return;
    }
    if (anyContinuationFailed && errorSignature !== retryWaitingState.dismissedErrorSignature) {
      setRetryWaitingState(null);
    }
  }, [retryWaiting, retryWaitingState, anyContinuationFailed, errorSignature, incomplete, canLoadIncomplete, block.id, typedText, outcomeActions]);
  const handleOutcomeRetry = useCallback(() => {
    if (outcomeActions.onRetry === undefined) return;
    if (!incomplete) {
      if (typedText.trim() !== '') outcomeActions.onRetry(typedText);
      return;
    }
    if (!canLoadIncomplete) return;
    setRetryWaitingState({ blockId: block.id, dismissedErrorSignature: anyContinuationFailed ? errorSignature : '' });
    if (automaticTextRead) {
      retryTextRead();
      retryDetailsRead();
    } else {
      for (const ref of continuation.pending) {
        if (continuation.statusOf(ref)?.status !== 'loading') continuation.request(ref);
      }
    }
  }, [
    outcomeActions,
    incomplete,
    typedText,
    canLoadIncomplete,
    block.id,
    anyContinuationFailed,
    errorSignature,
    automaticTextRead,
    retryTextRead,
    retryDetailsRead,
    continuation,
  ]);
  const carried = carry.annotations.length > 0 || quoteItems.length > 0;
  const media = block.media ?? [];
  const agentRefs = useMemo(() => agentRefsOfBlock(block), [block]);
  const messageId = block.userMessageId ?? block.clientRequestId;
  const userRefs = useMemo(
    () => ({ agentReferences: agentRefs, messageId }),
    [agentRefs, messageId],
  );
  const projectBody = useCallback(
    (segment: string, annotations?: readonly TimelineAnnotation[]) => (
      <Markdown
        text={segment}
        mode="static"
        variant="user"
        userRefs={userRefs}
        annotationTargets={annotations}
      />
    ),
    [userRefs],
  );
  const admission = useAdmissionView(block.promptId);
  const optimisticStatusLabel = block.optimisticStatus === 'offline'
    ? t('transcript.sendUnconfirmed')
    : block.optimisticStatus === 'server'
      ? block.optimisticRetryable ? t('transcript.serverHeld') : t('transcript.sending')
      : t('transcript.sending');
  const optimisticStatusTitle = block.optimisticStatus === 'sending'
    ? block.optimisticSlow
      ? t(block.optimisticPreserved ? 'transcript.sendingSlowTitle' : 'transcript.sendingSlowNoBackupTitle')
      : undefined
    : block.optimisticStatus === 'offline'
      ? t(block.optimisticPreserved ? 'transcript.sendUnconfirmedTitle' : 'transcript.sendUnconfirmedNoBackupTitle')
      : block.optimisticRetryable ? t('transcript.serverHeldTitle') : undefined;
  const optimisticStatusIcon = block.optimisticStatus === 'offline'
    ? <Icon name="warning" size={12} />
    : block.optimisticStatus === 'server' && block.optimisticRetryable
      ? <Icon name="hold" size={12} />
      : <Spinner label={optimisticStatusLabel} size={12} />;
  return (
    <div
      ref={tapActions.rowRef}
      data-kiki-part="message"
      data-actions-open={tapActions.open ? 'true' : undefined}
      data-branch-fold={branchFold?.branchId}
      className="anim-enter group/msg relative flex flex-col items-end"
      title={time.absoluteTime(block.createdAt)}
      onClick={tapActions.onClick}
    >
      {/* Meta line mounts in-flow only when sender, peer-thread, or bridged-origin
          metadata is present; ordinary human bubbles float their hover timestamp
          with zero layout height. */}
      {senderLabel !== undefined || (block.agentMessage === undefined && block.peerThread !== undefined) || (!editing && block.bridgedPeer !== undefined) ? (
        <span data-peer-meta={isPeerDialog ? '' : undefined} className="mb-1 flex min-h-[18px] max-w-full items-baseline gap-1.5 pr-1">
          {block.bridgedPeer !== undefined ? (
            <BridgedOriginRow block={block} compact />
          ) : block.agentMessage === undefined && block.peerThread !== undefined ? (
            <PeerThreadSource source={block.peerThread} />
          ) : null}
          {senderLabel === undefined ? null : senderOpen === undefined ? (
            <span
              {...senderAttrs}
              className="text-[12px] font-normal text-ink-soft"
              title={senderDetails}
            >
              {senderLabel}
            </span>
          ) : (
            <button
              type="button"
              {...senderAttrs}
              onClick={senderOpen}
              title={senderDetails}
              className="-mx-1 cursor-pointer rounded-md px-1 text-[12px] font-normal text-ink-soft transition-colors duration-[var(--kiki-motion-quick)] hover:bg-ink/[0.05] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink"
            >
              {senderLabel}
            </button>
          )}
          {senderMeta === '' ? null : (
            <span
              data-agent-message-sender-meta={block.agentMessage?.senderAgentId}
              className="text-[12px] font-normal text-ink-faint"
              title={senderDetails}
            >
              {senderMeta}
            </span>
          )}
          {senderDetails !== undefined && (senderModelRaw !== undefined || senderMeta !== '') ? (
            <button
              type="button"
              data-agent-message-sender-details-toggle={block.agentMessage?.senderAgentId ?? senderAgentId}
              aria-expanded={senderDetailsOpen}
              aria-controls={senderDetailsId}
              aria-label={t('transcript.promptOutcome.details')}
              onClick={() => { setSenderDetailsOpen((value) => !value); }}
              className="inline-flex min-h-6 min-w-6 cursor-pointer items-center justify-center rounded-[6px] px-1 text-[12px] font-normal text-ink-faint transition-colors hover:bg-ink/[0.05] hover:text-ink focus-visible:outline-2 focus-visible:outline-selected-ink pointer-coarse:min-h-11 pointer-coarse:min-w-11"
            >
              <DisclosureChevron open={senderDetailsOpen} />
            </button>
          ) : null}
          {branchFold !== undefined && senderOpen !== undefined ? (
            <button
              type="button"
              data-branch-fold-open={branchFold.branchId}
              onClick={senderOpen}
              className="cursor-pointer rounded-md px-1.5 py-0.5 text-[11.5px] text-ink-faint transition-colors hover:bg-ink/[0.05] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink"
            >
              {t('transcript.branch.openBranch')}
            </button>
          ) : null}
          <span data-user-time className="text-[12px] text-ink-faint tabular-nums">
            <RelativeTime at={block.createdAt} />
          </span>
        </span>
      ) : (
        <span
          data-user-time
          className="pointer-events-none absolute -top-4 right-1 text-[11.5px] leading-4 text-ink-faint tabular-nums opacity-0 transition-opacity duration-[var(--kiki-motion-quick)] group-hover/msg:opacity-100 group-focus-within/msg:opacity-100"
        >
          <RelativeTime at={block.createdAt} />
        </span>
      )}
      {senderDetailsOpen && senderDetails !== undefined ? (
        <div
          id={senderDetailsId}
          data-agent-message-sender-details={block.agentMessage?.senderAgentId ?? senderAgentId}
          className="mb-1.5 flex max-w-full items-start gap-2 rounded-[6px] border border-hairline bg-panel px-2.5 py-1.5 text-[12px] leading-[16px] text-ink-soft"
        >
          <div className="min-w-0 flex-1 space-y-0.5">
            {senderModelRaw !== undefined ? (
              <code data-sender-model-raw className="block select-text font-mono [overflow-wrap:anywhere] text-ink">
                {senderModelRaw}
              </code>
            ) : null}
            <p className="select-text whitespace-pre-wrap [overflow-wrap:anywhere] text-ink-faint">{senderDetails}</p>
          </div>
          <CopyButton text={senderModelRaw ?? senderDetails} label={t('cb.copy')} showLabel />
        </div>
      ) : null}
      {carried && !editing ? (
        <div data-user-context className="mb-1.5 flex max-w-[80%] flex-wrap items-center justify-end gap-1.5">
          {quoteItems.map((item, index) => (
            <QuoteChip key={index} quote={item.quote} />
          ))}
          {/* Sent notes fold into one bubble beside the message; the timeline
              itself only marks notes still riding the composer's draft. */}
          {carry.annotations.length > 0 ? (
            <SentAnnotationsBubble blockId={block.id} annotations={carry.annotations} />
          ) : null}
        </div>
      ) : null}
      {media.length > 0 ? <div data-user-media className="mb-1.5"><MediaPartList media={media} align="end" /></div> : null}
      {editing && canMutate && rowActions !== undefined ? (
        <EditUserRow block={block} rowActions={rowActions} onClose={stopEditing} />
      ) : orderedPromptSegments !== undefined ? (
        <div className="flex w-full flex-col items-end gap-1.5">
          {orderedPromptSegments.map((segment) =>
            segment.kind === 'bubble' ? (
              <div
                key={segment.key}
                data-steer-status={block.steerStatus}
                data-peer-dialog={isPeerDialog ? (block.bridgedPeer !== undefined ? 'bridged' : block.peerThread !== undefined ? 'thread' : 'agent') : undefined}
                className={`kiki-user-text max-w-[80%] rounded-[12px] rounded-br-[6px] px-4 py-2 text-ink steer-bubble ${
                  isPeerDialog
                    ? 'border border-hairline bg-bubble-peer'
                    : block.steerStatus === undefined
                      ? 'bg-bubble-user'
                      : 'steer-bubble-pending border-dashed'
                }`}
              >
                {projectBody(isPeerDialog ? stripLeadingPeerPrefix(segment.text, true, false) : segment.text)}
              </div>
            ) : (
              <div key={segment.key} className="w-full max-w-[80%]">
                <ContentRangeText
                  contentRef={segment.ref}
                  label={
                    segment.ref.path.length === 1
                      ? t('subagent.message')
                      : `${t('subagent.message')} · ${segment.ref.path.slice(1).join('.')}`
                  }
                  presentation={segment.presentation}
                  renderText={(text) => projectBody(displayUserMessageText({ ...block, text, presentation: undefined }).text)}
                />
                <ContentOriginalDownload ref={segment.ref} label={t('subagent.message')} />
              </div>
            ),
          )}
        </div>
      ) : textRange || promptTextRange || (bodyText.trim() === '' && !serverRemaining) ? null : (
        <div
          data-steer-status={block.steerStatus}
          data-peer-dialog={isPeerDialog ? (block.bridgedPeer !== undefined ? 'bridged' : block.peerThread !== undefined ? 'thread' : 'agent') : undefined}
          className={`kiki-user-text max-w-[80%] rounded-[12px] rounded-br-[6px] px-4 py-2 text-ink steer-bubble ${
            isPeerDialog
              ? 'border border-hairline bg-bubble-peer'
              : block.steerStatus === undefined
                ? 'bg-bubble-user'
                : 'steer-bubble-pending border-dashed'
          }`}
        >
          <div
            ref={contentRef}
            id={contentId}
            data-source-block-id={block.id}
            data-source-version={sourceVersion}
            data-collapsible-content
            className={
              isPeerDialog
                ? clipped
                  ? 'max-h-36 overflow-hidden relative collapsed-content-fade'
                  : !expanded
                    ? 'max-h-36 overflow-hidden'
                    : undefined
                : clipped
                  ? 'max-h-60 overflow-hidden relative collapsed-content-fade'
                  : undefined
            }
          >
            {projectBody(bodyText, effectiveAnnotations)}
            {!clipped && serverRemaining ? (
              <span
                data-content-continuation={isServerFailed ? 'error' : isServerLoading ? 'loading' : 'idle'}
                className="inline-block ml-1 select-none"
              >
                <button
                  type="button"
                  data-user-ellipsis
                  data-content-continuation-action
                  onClick={handleContinue}
                  disabled={isServerLoading}
                  aria-busy={isServerLoading}
                  aria-label={t(
                    isServerFailed
                      ? 'transcript.detail.retry'
                      : isServerLoading
                        ? 'transcript.content.loading'
                        : 'transcript.loadMoreSegment',
                  )}
                  title={t(
                    isServerFailed
                      ? 'transcript.detail.retry'
                      : isServerLoading
                        ? 'transcript.content.loading'
                        : 'transcript.loadMoreSegment',
                  )}
                  className="cursor-pointer font-mono tracking-widest text-[13px] leading-none text-ink-faint transition-colors hover:text-ink focus-visible:outline-2 focus-visible:outline-selected-ink"
                >
                  {isServerLoading ? '…' : isServerFailed ? '… ↺' : '……'}
                </button>
              </span>
            ) : null}
          </div>
          {clipped ? (
            <div
              data-content-continuation={serverRemaining ? (isServerFailed ? 'error' : isServerLoading ? 'loading' : 'idle') : undefined}
              className="mt-1 flex justify-end select-none"
            >
              {isPeerDialog ? (
                <button
                  type="button"
                  data-user-ellipsis
                  data-collapsible-toggle
                  data-content-continuation-action={serverRemaining ? '' : undefined}
                  onClick={handleContinue}
                  disabled={isServerLoading}
                  aria-busy={isServerLoading}
                  aria-expanded={false}
                  aria-controls={contentId}
                  aria-label={t(
                    isServerFailed
                      ? 'transcript.detail.retry'
                      : isServerLoading
                        ? 'transcript.content.loading'
                        : 'transcript.expandFull',
                  )}
                  className="inline-flex cursor-pointer items-center gap-1 text-[12px] leading-4 font-normal text-ink-soft transition-colors hover:text-ink focus-visible:outline-2 focus-visible:outline-selected-ink"
                >
                  <span>
                    {isServerLoading
                      ? '…'
                      : isServerFailed
                        ? t('transcript.detail.retry')
                        : t('transcript.expandFull')}
                  </span>
                  {!isServerLoading && !isServerFailed ? (
                    <Icon name="chevron" size={12} className="rotate-90" />
                  ) : null}
                </button>
              ) : (
                <button
                  type="button"
                  data-user-ellipsis
                  data-collapsible-toggle
                  data-content-continuation-action={serverRemaining ? '' : undefined}
                  onClick={handleContinue}
                  disabled={isServerLoading}
                  aria-busy={isServerLoading}
                  aria-label={t(
                    isServerFailed
                      ? 'transcript.detail.retry'
                      : isServerLoading
                        ? 'transcript.content.loading'
                        : 'transcript.expandContent',
                  )}
                  title={t(
                    isServerFailed
                      ? 'transcript.detail.retry'
                      : isServerLoading
                        ? 'transcript.content.loading'
                        : 'transcript.expandContent',
                  )}
                  className="cursor-pointer font-mono tracking-widest text-[13px] leading-none text-ink-faint transition-colors hover:text-ink focus-visible:outline-2 focus-visible:outline-selected-ink"
                >
                  {isServerLoading ? '…' : isServerFailed ? '… ↺' : '……'}
                </button>
              )}
            </div>
          ) : null}
        </div>
      )}
      {!editing && orderedPromptSegments === undefined && isOverflowing && expanded ? (
        <button
          type="button"
          data-collapsible-toggle
          onClick={toggle}
          aria-expanded={expanded}
          aria-controls={contentId}
          className="mt-1 mr-1 inline-flex items-center gap-1 text-[12px] font-normal text-ink-faint transition-colors hover:text-ink cursor-pointer"
        >
          {t('transcript.showLess')}
          <Icon name="chevron" size={12} className="-rotate-90" />
        </button>
      ) : null}
      {textRange ? <ContentContinuation source={block.contentSource} roots={MESSAGE_TEXT_ROOTS} presentation={block.presentation}
        renderText={(text) => projectBody(displayUserMessageText({ ...block, text, presentation: undefined }).text)}
        label={t('subagent.message')} className="mt-1 max-w-[80%]" /> : null}
      <ContentContinuation source={block.contentSource} roots={USER_MESSAGE_DETAILS_ROOTS} excludeRanges={orderedPromptSegments !== undefined} presentation={block.presentation}
        renderText={(text) => projectBody(displayUserMessageText({ ...block, text, presentation: undefined }).text)}
        label={t('subagent.message')} className={`mt-1 justify-end ${promptTextRange && orderedPromptSegments === undefined ? 'max-w-[80%]' : ''}`.trimEnd()} />
      {/* Row actions hang under the bubble they belong to, flush right: an
          overlay off the row's bottom edge that reserves no height and never
          sits over the bubble's own inline links. */}
      {(rowActions !== undefined || messageLink !== undefined) && !editing ? (
        <MessageRowActions
          align="right"
          role="user"
          messageId={block.id}
          copyText={incomplete ? undefined : typedText}
          linkHref={messageLink?.(block.id)}
          canEdit={canMutate}
          canFork={canMutate && rowActions?.onFork !== undefined && rowActions.canFork !== false}
          forkBusy={rowActions?.forkBusy}
          disabled={rowActions?.disabled}
          disabledTitle={rowActions?.disabledReason}
          onEdit={startEditing}
          onFork={(seed) => rowActions?.onFork?.(block, seed)}
        />
      ) : null}

      {admission !== undefined ? <AdmissionLine view={admission} /> : block.optimisticStatus !== undefined ? (
        <span
          role="status"
          data-optimistic-status={block.optimisticStatus}
          data-optimistic-slow={block.optimisticSlow === true ? '' : undefined}
          title={optimisticStatusTitle}
          className={`mt-1 mr-1 flex items-center gap-1.5 text-[12px] leading-[16px] font-normal ${block.optimisticStatus === 'offline' || block.optimisticRetryable ? 'text-amber-ink' : 'text-ink-faint'}`}
        >
          {optimisticStatusIcon}
          <span>{optimisticStatusLabel}</span>
          {block.optimisticRetryable && block.promptId !== undefined && onRetryPending !== undefined ? (
            <button
              type="button"
              data-pending-retry
              aria-label={t('transcript.retryEarlier')}
              onClick={(event) => { event.stopPropagation(); onRetryPending(block.promptId!); }}
              className="rounded px-1 text-selected-ink transition-colors hover:bg-ink/[0.05] focus-visible:outline-2 focus-visible:outline-selected-ink"
            >
              {t('transcript.retryEarlier')}
            </button>
          ) : null}
        </span>
      ) : null}
      {block.steerStatus !== undefined ? (
        <span className="mt-1 mr-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] leading-[16px] font-normal">
          <span role="status" data-steer-line={block.steerStatus} className="flex items-center gap-1.5"
            title={block.steerStatus === 'waiting' ? t('transcript.steerWaitingTitle') : undefined}>
            <span aria-hidden className="steer-mark" />
            {block.steerStatus === 'waiting' ? (
              <>
                <span className="text-selected-ink">{t('transcript.steerWaiting')}</span>
                <span className="text-ink-soft">· {t('transcript.steerWaitingHint')}</span>
              </>
            ) : (
              <span className="text-ink-soft">{t(block.steerStatus === 'unconfirmed' ? 'transcript.steerUnconfirmed'
                : block.steerStatus === 'preparing' ? 'transcript.steerPreparing'
                : block.steerStatus === 'held' ? 'transcript.admission.held' : 'transcript.steerSending')}</span>
            )}
          </span>
          {block.steerStatus === 'waiting' && block.promptId !== undefined && rowActions?.onAccelerate !== undefined ? (
            <button type="button" data-accelerate-steer className="rounded px-1 text-ink-soft hover:bg-ink/[0.05] hover:text-ink focus-visible:outline-2 focus-visible:outline-selected-ink"
              onClick={() => rowActions.onAccelerate?.(block.promptId!)}>{t('sv.queueSendNow')}</button>
          ) : null}
          {onCancelQueued !== undefined && block.promptId !== undefined && block.steerStatus !== 'sending' ? (
            <button type="button" className="rounded px-1 text-ink-soft transition-colors hover:bg-ink/[0.05] hover:text-danger focus-visible:outline-2 focus-visible:outline-selected-ink"
              onClick={() => onCancelQueued(block.promptId!)}>
              {t('common.cancel')}
            </button>
          ) : null}
        </span>
      ) : null}
      {block.promptStatus === 'queued' && admission === undefined && block.optimisticStatus === undefined ? (
        <span role="status" data-prompt-queued className="mt-1 mr-1 flex items-center gap-1.5 text-[12px] leading-[16px] font-normal text-ink-faint">
          <Icon name="clock" size={12} />
          <span>{t('transcript.queued')}</span>
        </span>
      ) : null}
      {(block.promptOutcome !== undefined || block.promptStatus === 'blocked') && !editing ? (
        <PromptOutcomeLine
          outcome={block.promptOutcome ?? { status: 'blocked', delivered: false, at: block.createdAt }}
          onRetry={outcomeActions.onRetry === undefined || (!incomplete && typedText.trim() === '')
            ? undefined
            : handleOutcomeRetry}
          retryLoading={retryWaiting && incomplete && !anyContinuationFailed}
          retryDisabled={outcomeActions.disabled === true || (incomplete && !canLoadIncomplete)}
          superseded={superseded}
        />
      ) : null}
      <MessageFooterSlots role="user" sessionId={sessionId} />
    </div>
  );
});

export { matchesMediaRef };

function filterIndexedMediaNotRenderedInText(
  media: readonly MediaRef[] | undefined,
  targets: readonly string[],
): { readonly media: readonly MediaRef[]; readonly indices: readonly number[] } | undefined {
  if (media === undefined || media.length === 0) return undefined;
  if (targets.length === 0) {
    return { media, indices: media.map((_, index) => index) };
  }
  const remainingTargets = [...targets];
  const filtered: MediaRef[] = [];
  const indices: number[] = [];
  for (let index = 0; index < media.length; index += 1) {
    const item = media[index]!;
    if (item.kind !== 'image') {
      filtered.push(item);
      indices.push(index);
      continue;
    }
    const matchIndex = remainingTargets.findIndex((target) => matchesMediaRef(item, target));
    if (matchIndex >= 0) {
      remainingTargets.splice(matchIndex, 1);
    } else {
      filtered.push(item);
      indices.push(index);
    }
  }
  return filtered.length > 0 ? { media: filtered, indices } : undefined;
}

export function filterMediaNotRenderedInText(
  media: readonly MediaRef[] | undefined,
  targets: readonly string[],
): readonly MediaRef[] | undefined {
  return filterIndexedMediaNotRenderedInText(media, targets)?.media;
}

function DedupedAssistantMedia({ media }: { readonly media: readonly MediaRef[] | undefined }) {
  const targets = useRenderedImageTargets();
  const visible = filterIndexedMediaNotRenderedInText(media, targets);
  if (visible === undefined) return null;
  return <MediaPartList media={visible.media} galleryIndices={visible.indices} />;
}

const AssistantMessage = memo(function AssistantMessage({
  block,
  rowActions,
  isLatestFinal = false,
  canRegenerateReply = false,
  latestRegeneratableTarget,
  canForkReply = false,
  annotations,
  stopShownByTail = false,
  deliveredReply = false,
}: {
  block: AssistantBlock;
  rowActions?: TranscriptRowActions;
  /** Latest completed turn's final reply — the regenerate/branch anchor. */
  isLatestFinal?: boolean;
  /** Settled final reply of a completed user turn after compaction — eligible for `:regenerate`. */
  canRegenerateReply?: boolean;
  /** Active or settled regenerate anchor for the latest turn. */
  latestRegeneratableTarget?: LatestRegeneratableAssistantTarget;
  /** Any completed turn's final tool-less reply — eligible for `:fork`. */
  canForkReply?: boolean;
  /** The visible turn tail already carries this turn's stop. */
  stopShownByTail?: boolean;
  /** This assistant text is the reply the message view speaks. */
  deliveredReply?: boolean;
  /** Timeline annotations anchored to this message's text (identity-stable). */
  annotations?: readonly TimelineAnnotation[];
}) {
  const { t, time } = useI18n();
  const scopedAnnotations = useBlockAnnotationMarks(block.id);
  const effectiveAnnotations = annotations ?? scopedAnnotations;
  const messageLink = useMessageLink();
  const tapActions = useMessageRowTapActions<HTMLDivElement>();
  const source = frameContentSource(block);
  const incomplete = useContentContinuation(source, MESSAGE_TEXT_ROOTS).pending.length > 0;
  const { sessionId } = useMessageViewContext();
  const { isOutputLayerActive } = useOutputLayer(sessionId);
  const [readingText, setReadingText] = useState(block.text);
  useEffect(() => {
    if (!isOutputLayerActive) {
      setReadingText(block.text);
    }
  }, [isOutputLayerActive, block.text]);
  const internalProse = useMessageViewContext().internalProse && block.text !== '' && !deliveredReply;
  const streaming = block.streaming && block.text !== '';
  const isLiveRegenerateTarget =
    latestRegeneratableTarget?.isLiveTurn === true && latestRegeneratableTarget.blockId === block.id;
  const regenerateMessageId =
    latestRegeneratableTarget?.blockId === block.id ? latestRegeneratableTarget.messageId : undefined;
  const canRegenerateHere =
    rowActions !== undefined && (canRegenerateReply || isLiveRegenerateTarget) && rowActions.canRewrite?.(block) !== false;
  const showActions =
    (!block.streaming && (block.text !== '' || (rowActions !== undefined && (canRegenerateReply || canForkReply)))) ||
    (block.streaming && canRegenerateHere);
  return (
    <div
      ref={tapActions.rowRef}
      data-kiki-part="message"
      data-actions-open={tapActions.open ? 'true' : undefined}
      className="anim-enter group/msg relative"
      title={time.absoluteTime(block.createdAt)}
      onClick={tapActions.onClick}
    >
      {/* Bot mode: plain prose never reaches the user; the process view marks
          it once, in the margin, without restyling the text itself. */}
      {internalProse ? (
        <span data-assistant-internal className="mb-0.5 block text-[12px] leading-4 font-normal text-ink-faint">
          {t('message.internal')}
        </span>
      ) : null}
      {/* No leading marker: the right-aligned user bubble already carries
          the turn boundary, so the answer sits on the page as prose. */}
      <div
        data-assistant-prose
        data-streaming={streaming ? 'true' : undefined}
        data-streaming-caret={streaming && !isOutputLayerActive ? 'native' : undefined}
        className="kiki-prose min-w-0 [&_.kiki-md:not(.kiki-md--edges)>*:first-child]:!mt-0 [&_.kiki-md:not(.kiki-md--edges)>*:last-child]:!mb-0 [&_.kiki-md:not(.kiki-md--edges)>div>*:first-child]:!mt-0 [&_.kiki-md:not(.kiki-md--edges)>div>*:last-child]:!mb-0"
      >
        <RenderedImageScope>
        {isOutputLayerActive && block.text !== '' ? (
          <AssistantOutputContent
            messageId={block.id}
            sessionId={sessionId}
            sourceText={block.text}
            isStreamingSource={streaming}
            annotations={effectiveAnnotations}
            onReadingTextChange={setReadingText}
          />
        ) : block.text !== '' ? (
          <Markdown
            text={block.text}
            streaming={streaming}
            sourceBlockId={block.id}
            annotationTargets={effectiveAnnotations}
          />
        ) : null}
        <DedupedAssistantMedia media={block.media} />
        </RenderedImageScope>
        <NativeFactsRow
          facts={block.nativeFacts}
          usage={block.serverToolUsage}
          streaming={block.streaming}
        />
        {/* The turn tail's "Stopped by you" divider already states the stop
            of the latest turn; the inline mark stays for older stopped turns. */}
        {block.stopped === true && !stopShownByTail ? (
          <span className="mt-1.5 inline-flex items-center gap-1.5 font-sans text-[12px] leading-4 font-normal text-ink-faint">
            <span aria-hidden className="h-2 w-2 rounded-[2px] bg-ink-faint/70" />
            {t('transcript.stopped')}
          </span>
        ) : null}
      </div>
      <ContentContinuation source={source} roots={MESSAGE_TEXT_ROOTS} label={t('subagent.message')} className="mt-1" />
      {showActions ? (
        <MessageRowActions
          align="left"
          role="assistant"
          messageId={block.id}
          copyText={block.streaming || incomplete ? undefined : (isOutputLayerActive ? readingText : block.text)}
          linkHref={messageLink?.(block.id)}
          canRegenerate={canRegenerateHere}
          canFork={!block.streaming && rowActions !== undefined && rowActions.onFork !== undefined && rowActions.canFork !== false && (isLatestFinal || canForkReply)}
          forkBusy={rowActions?.forkBusy}
          disabled={rowActions?.disabled ?? false}
          disabledTitle={rowActions?.disabledReason}
          onRegenerate={() => {
            if (regenerateMessageId === undefined) rowActions?.onRegenerate(block);
            else rowActions?.onRegenerate(block, regenerateMessageId);
          }}
          onFork={(seed) => rowActions?.onFork?.(block, seed)}
          onBranch={!block.streaming && rowActions !== undefined && rowActions.canFork !== false && isLatestFinal ? rowActions.onBranchHead : undefined}
        />
      ) : null}
      <MessageFooterSlots role="assistant" sessionId={sessionId} />
    </div>
  );
});

function firstLineOf(text: string): string {
  const newline = text.indexOf('\n');
  return newline === -1 ? text : text.slice(0, newline);
}

const ThinkingMessage = memo(function ThinkingMessage({ block }: { block: ThinkingBlock }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  useFindReveal(block.fragments?.map((fragment) => fragment.id) ?? block.id, open, setOpen);
  // deepseek-harness's ReasoningRow summary rule: while tokens are streaming
  // the collapsed line tracks the LATEST line; once settled it pins the first.
  const summary = plainInline(block.streaming ? latestLineOf(block.text) : firstLineOf(block.text));
  // Thinking is the one activity row set in italic: it is the agent's voice,
  // not an action it performed, so it reads adjacent to the prose while still
  // keeping the lane's glyph column and rhythm.
  return (
    <ActivityRow
      className="thinking-row"
      attrs={{ 'data-streaming': block.streaming || undefined }}
      glyph={<Icon name="think" />}
      label={
        <span className="font-normal text-ink-faint italic">
          {t('transcript.thinking')}{block.streaming ? '…' : ''}
        </span>
      }
      detail={summary === '' ? undefined : <span className="text-ink-faint italic">{summary}</span>}
      expanded={open}
      onToggle={() => { setOpen((value) => !value); }}
    >
      {open ? (
        <div className="kiki-thinking-md border-l border-hairline pl-3 text-[length:calc(var(--kiki-prose-font-size,15.5px)-1.5px)] leading-[1.6] text-ink-soft italic">
          {(block.fragments ?? [block]).map((fragment, index) => (
            <div key={fragment.id} data-block-id={fragment.id} className={index === 0 ? undefined : 'mt-3'}>
              <Markdown text={fragment.text} mode={block.streaming ? 'streaming' : 'static'} variant="compact" />
              <ContentContinuation source={frameContentSource(fragment)} roots={MESSAGE_TEXT_ROOTS} label={t('transcript.thinking')} className="mt-1 not-italic" />
            </div>
          ))}
        </div>
      ) : undefined}
    </ActivityRow>
  );
});

const SystemMessage = memo(function SystemMessage({ block, superseded = false }: { block: SystemBlock; superseded?: boolean }) {
  const hook = block.variant === 'hook_result' ? parseKikiHookEvent(block.hookEvent) : undefined;
  if (hook !== undefined) return <KikiHookRow block={block} hook={hook} />;
  return <PlainSystemMessage block={block} superseded={superseded} />;
});

/**
 * A turn whose structure did not fit the window: its step list — and one
 * step's own frames — can be cut as an array, so the turn's tail carries the
 * outlet. The row names the turn it belongs to, never an array index it would
 * have to guess (nor the place of the gap inside the turn, which the window
 * does not say).
 *
 * An incomplete turn (`incomplete`) is read by the transcript itself while any
 * of its rows is in the window, whatever its folds, so this outlet only
 * reports on that read. It is never silent while the turn is incomplete: a
 * running read says so, and anything else — not started yet, failed, or
 * cancelled — says steps are missing and offers to load them.
 *
 * A complete turn can still have cut step frames; those sit behind the turn's
 * folds, so they read only while their steps are on screen (`autoRead`).
 */
/**
 * A gap row placed where a turn's content is missing (`start`, `between`, or
 * `turn`). An incomplete turn is read by the transcript itself while any of its
 * rows is in the window, whatever its folds, so this row reports on that read
 * and offers a retry when needed.
 */
function TurnGapRow({
  agentId,
  turnId,
  gap,
  status,
}: {
  agentId: string;
  turnId: string;
  gap: TurnGap;
  status: 'idle' | 'loading' | 'error';
}) {
  const { t } = useI18n();
  const controller = useTranscriptController();
  const progress = t(gap.reason === 'stale' ? 'transcript.turnStale' : 'transcript.stepsPending');
  return (
    <div
      data-turn-structure={status}
      data-turn-gap={gap.at}
      data-turn-gap-reason={gap.reason}
    >
      <ContinuationRow
        kind="steps"
        state={status}
        progress={progress}
        error={t('transcript.content.failed')}
        label={t('transcript.content.steps')}
        onRequest={() => { controller?.retryTurnStructureRead(agentId, turnId); }}
      />
    </div>
  );
}

/**
 * A complete turn can have two kinds of structural cuts:
 * - turn-level `['steps']` cuts omit whole steps (including user steers,
 *   assistant prose, and subagent cards that sit outside any tool fold), so
 *   they read as soon as the turn is on screen even when its fold is closed;
 * - per-step `['steps', i, 'frames']` cuts sit behind the turn's folds and
 *   read only while the fold is open (`foldOpen`).
 */
function TurnStepsContinuation({ turnId, visible, foldOpen }: {
  turnId: string;
  visible: boolean;
  foldOpen: boolean;
}) {
  const { t } = useI18n();
  const source = useMemo(() => ({ kind: 'turn' as const, id: turnId }), [turnId]);
  const paths = foldOpen ? undefined : TURN_STEP_ARRAY_PATHS;
  const continuation = useContentContinuation(source, TURN_STEP_ROOTS, undefined, paths);
  if (continuation.pending.length === 0 || !visible) return null;
  return (
    <div data-transcript-lane="agent" className={AGENT_LANE}>
      <ContentContinuation source={source} roots={TURN_STEP_ROOTS} paths={paths} autoRead={visible} label={t('transcript.content.steps')} />
    </div>
  );
}

/** Holds a turn's step-structure reader for as long as it is mounted, e.g. while an activity summary is open. */
function TurnStructureReader({ turnId }: { turnId: string }) {
  useAutomaticContentRead(useMemo(() => ({ kind: 'turn' as const, id: turnId }), [turnId]), TURN_STEP_ROOTS);
  return null;
}

interface TurnLocateHint {
  readonly stepId?: string;
  readonly query?: string;
}
const turnLocateHints = new Map<string, TurnLocateHint>();
const EXCLUDED_SESSION_CACHE_ROW_KEYS: ReadonlySet<string> = new Set([EMPTY_TRANSCRIPT_ITEM_KEY]);

/**
 * Attach optional `step` / `q` precision to a `?turn=` deep-link jump without
 * changing the core `TimelineTarget` union. Consumed once the target turn resolves.
 */
export function registerTurnLocateHint(
  sessionId: string,
  agentId: string,
  turnId: string,
  hint: TurnLocateHint,
): void {
  const key = `${sessionId}\0${agentId}\0${normalizeTurnId(turnId)}`;
  if ((hint.stepId === undefined || hint.stepId === '') && (hint.query === undefined || hint.query.trim() === '')) {
    turnLocateHints.delete(key);
    return;
  }
  turnLocateHints.set(key, hint);
  if (turnLocateHints.size > 32) {
    const oldest = turnLocateHints.keys().next().value;
    if (oldest !== undefined) turnLocateHints.delete(oldest);
  }
}

function nodeSearchableText(node: TimelineNode): string {
  switch (node.kind) {
    case 'assistant':
    case 'thinking':
    case 'message':
    case 'user':
    case 'notice':
    case 'system':
      return node.text;
    case 'tool': {
      const out = typeof node.output === 'string' ? node.output : JSON.stringify(node.output ?? '');
      return `${node.name} ${out}`;
    }
    case 'shell':
      return `${node.command} ${node.output ?? ''}`;
    default:
      return '';
  }
}

function findTurnHintMatch(
  virtualNodes: readonly TranscriptVirtualNode[],
  normalizedTurnId: string,
  hint: TurnLocateHint,
): { index: number; foldId?: string; blockId?: string } | undefined {
  const stepId = hint.stepId?.trim() || undefined;
  const query = hint.query?.trim().toLowerCase() || undefined;
  let queryMatch: { index: number; foldId?: string; blockId?: string } | undefined;
  let userQueryMatch: { index: number; foldId?: string; blockId?: string } | undefined;

  const inspect = (
    node: TimelineNode | HistoryFoldMemberNode,
    index: number,
    foldId: string | undefined,
  ): { index: number; foldId?: string; blockId?: string } | undefined => {
    if (node.kind === 'history-fold-member') {
      return inspect(node.member, index, undefined);
    }
    const turnId = displayNodeTurnId(node);
    const inTurn = turnId !== undefined && normalizeTurnId(turnId) === normalizedTurnId;
    if (node.kind === 'history-fold') {
      const next = virtualNodes[index + 1];
      if (next?.kind === 'history-fold-member' && next.foldId === node.id) {
        return undefined;
      }
      for (const member of node.members) {
        const hit = inspect(member, index, node.id);
        if (hit !== undefined) return hit;
      }
      return undefined;
    }
    if (node.kind === 'subagent-group' || node.kind === 'media-run' || node.kind === 'activity-summary') {
      for (const member of node.members) {
        const hit = inspect(member, index, foldId);
        if (hit !== undefined) return hit;
      }
      return undefined;
    }
    if (node.kind === 'tool-group') {
      for (const member of node.members) {
        const hit = inspect(member, index, foldId);
        if (hit !== undefined) return hit;
      }
      return undefined;
    }
    if (!inTurn) return undefined;
    if (stepId !== undefined && nodeMatchesStepId(node, stepId)) {
      return { index, foldId, blockId: node.id };
    }
    if (query !== undefined && queryMatch === undefined) {
      if (nodeSearchableText(node).toLowerCase().includes(query)) {
        if (node.kind === 'user') {
          userQueryMatch ??= { index, foldId, blockId: node.id };
        } else {
          queryMatch = { index, foldId, blockId: node.id };
        }
      }
    }
    return undefined;
  };

  for (let index = 0; index < virtualNodes.length; index += 1) {
    const node = virtualNodes[index];
    if (node === undefined) continue;
    const stepHit = inspect(node, index, undefined);
    if (stepHit !== undefined) return stepHit;
  }
  return queryMatch ?? userQueryMatch;
}

function humanizeTimelineError(raw: string | undefined, locale: string): string | undefined {
  const plain = plainFailure(raw);
  if (plain === undefined) return undefined;
  const zh = locale === 'zh';
  if (/MEDIA_PIPELINE_FAILED|empty media buffer/i.test(plain)) {
    return zh ? '生成失败：上游返回空结果' : 'Generation failed: upstream returned empty data';
  }
  if (/file or media data is empty|unable to process input.*media/i.test(plain)) {
    return zh ? '请求被拒绝：历史附件不可用' : 'Request rejected: attachment data unavailable';
  }
  if (/502 Bad Gateway|upstream asset expired/i.test(plain)) {
    return zh ? '上游服务暂时不可用（502）' : 'Upstream service unavailable (502)';
  }
  return plain;
}

/**
 * Folded read run (opt-in, `foldSteps`): ≥3 consecutive pure reads collapse
 * into one line that still names every object it looked at — "read plan.ts,
 * notes.md · searched TODO" — so folding hides the rows, never the facts.
 * Spinner while a member runs, auto-expands on error only, and the duration
 * sums real framed timings (unknown timings never fabricate a total).
 */
function ReadRunSummary({ group }: { group: ToolGroup }) {
  const { t } = useI18n();
  const parts = groupSummary(group);
  return (
    <>
      {parts.map((part, index) => (
        <span key={index} data-read-run-part={part.verb}>
          {index > 0 ? <span aria-hidden className="text-ink-faint/70"> · </span> : null}
          {/* Read runs only ever hold read / list / search / fetch verbs. */}
          {t(`transcript.step.${part.verb}` as I18nKey)}
          {part.targets.length > 0 ? (
            <span className="font-mono text-ink-soft"> {part.targets.join(', ')}</span>
          ) : null}
          {part.more > 0 ? <span> {t('transcript.step.more', { count: part.more })}</span> : null}
        </span>
      ))}
    </>
  );
}

/**
 * Every original block hands the image gallery its own place in the session's
 * blocks: `order` is that block's index in `state.blocks`, never the position
 * of the row a projection put it in, so an image keeps its true sequence
 * whether its block stands alone, sits inside a fold, or rides a merged run.
 * The agent is the timeline's own — the scope the gallery filters by. A block
 * with no original index (a card synthesized from the forest) keeps the
 * enclosing block's order instead of inventing one.
 */
function withGalleryOrder(
  blockId: string | undefined,
  agentId: string,
  blockOrder: ReadonlyMap<string, number>,
  content: ReactNode,
): ReactNode {
  if (blockId === undefined) return content;
  const order = blockOrder.get(blockId);
  if (order === undefined) return content;
  return <MediaGalleryOrder agentId={agentId} order={order} blockId={blockId}>{content}</MediaGalleryOrder>;
}

/**
 * The block whose place in the gallery a row's content takes. Projected
 * SendMessage blocks that live directly in `state.blocks` (including batch
 * `${tool.id}:message:${index}` rows) own their own `block.id`; views projected
 * on top of `state.blocks` (like `ordinary_final` replies backed by an
 * assistant block or legacy raw-ToolBlock SendMessage rows) fall back to their
 * source block's id.
 */
function galleryBlockId(
  block: {
    readonly kind: string;
    readonly id: string;
    readonly sourceTool?: { readonly id: string };
    readonly sourceBlock?: { readonly id: string };
  },
  blockOrder: ReadonlyMap<string, number>,
): string {
  if (blockOrder.has(block.id)) return block.id;
  return block.kind === 'message' ? block.sourceTool?.id ?? block.sourceBlock?.id ?? block.id : block.id;
}

const ToolGroupRow = memo(
  function ToolGroupRow({
    group,
    agentId,
    agentNames,
    onOpenAgent,
    blockOrder,
  }: {
    group: ToolGroup;
    agentId: string;
    agentNames?: ReadonlyMap<string, string>;
    onOpenAgent?: (agentId: string) => void;
    /** blockId → index in `state.blocks`: a member's real place in the gallery. */
    blockOrder: ReadonlyMap<string, number>;
  }) {
  const { t, time } = useI18n();
  const running = groupHasRunning(group);
  const hasError = groupHasError(group);
  const [expanded, setExpanded] = useState(false);
  useFindReveal(group.id, expanded, setExpanded);
  // Auto-expand on error (once per error arrival), never auto-collapse.
  useEffect(() => {
    if (hasError) setExpanded(true);
  }, [hasError]);

  // Unlike a bare "N actions" lid, the line names every object the run looked
  // at and sits ON the run it describes; the count rides the aria label.
  return (
    <ActivityRow
      attrs={{ 'data-read-run': group.count }}
      glyph={<DisclosureChevron open={expanded} className="text-ink-faint" />}
      chevronInGlyph
      label={t('transcript.readRun')}
      detail={<ReadRunSummary group={group} />}
      expanded={expanded}
      onToggle={() => { setExpanded((value) => !value); }}
      ariaLabel={t('transcript.stepsAria', { count: group.count })}
      meta={
        !running && !hasError && group.durationMs !== undefined && group.durationMs >= DURATION_WORTH_SHOWING_MS
          ? time.formatDuration(group.durationMs)
          : undefined
      }
      status={
        <OutcomeMark
          state={running ? 'running' : hasError ? 'failed' : 'done'}
          labels={activityOutcomeLabels(t)}
        />
      }
    >
      {expanded ? (
        // Members hang off a hairline spine in the glyph column — a timeline,
        // not a box inside a box. Their own glyphs keep the shared axis, and
        // their hover wash stops at the spine (`nested`).
        <div className="ml-[8.5px] border-l border-hairline pl-[17.5px]">
          {group.tools.map((member) => (
            <Fragment key={member.id}>
              {withGalleryOrder(member.id, agentId, blockOrder, (
                <ToolCard nested block={member} agentId={agentId} agentNames={agentNames} onOpenAgent={onOpenAgent} />
              ))}
            </Fragment>
          ))}
        </div>
      ) : undefined}
    </ActivityRow>
  );
  },
  // groupBlocks rebuilds the wrapper per publish; the step blocks themselves
  // keep identity, so element-wise comparison preserves the memo. Every
  // ordered member compares — the aggregations alone would miss a shell
  // turning failed or a thinking block's streaming text.
  (prev, next) =>
    prev.agentId === next.agentId &&
    prev.group.members.length === next.group.members.length &&
    prev.group.members.every((member, index) => member === next.group.members[index]) &&
    prev.group.durationMs === next.group.durationMs &&
    prev.group.startedAt === next.group.startedAt &&
    prev.agentNames === next.agentNames &&
    prev.onOpenAgent === next.onOpenAgent &&
    prev.group.tools.every((tool, index) =>
      tool === next.group.tools[index] &&
      prev.blockOrder.get(tool.id) === next.blockOrder.get(tool.id),
    ),
);

/** The end row with its agent's name, model and run time (live node first). */
function EndedRow({
  ending,
  forest,
  childBlocks,
  onOpenAgent,
  onLocateDispatch,
}: {
  ending: SubagentEnding;
  forest: AgentForest | undefined;
  childBlocks: ReadonlyMap<string, SubagentBlock>;
  onOpenAgent?: (agentId: string) => void;
  onLocateDispatch?: (agentId: string) => void;
}) {
  const { time } = useI18n();
  const node = forest?.byId[ending.agentId];
  const card = ending.dispatchCardId === undefined ? undefined : childBlocks.get(ending.dispatchCardId);
  const start = parseTimelineMs(ending.task?.started_at);
  const end = parseTimelineMs(ending.task?.completed_at);
  const elapsed = start === undefined || end === undefined ? undefined : Math.max(0, end - start);
  const model = ending.task?.model ?? card?.model;
  const resolvedModel = useResolvedModelDisplay(model, {
    externalExecutor: card?.executorId !== undefined && !isNativeExecutor(card.executorId),
  });
  const effort = ending.task?.thinking_effort ?? card?.thinkingEffort;
  return (
    <SubagentEndedRow
      ending={ending}
      name={card?.name ?? node?.label ?? ending.agentId}
      model={model === undefined ? undefined : [resolvedModel.label, effort].filter(Boolean).join(' · ')}
      modelRawId={resolvedModel.rawId}
      summary={ending.task?.output_preview}
      elapsed={elapsed === undefined ? undefined : time.formatDuration(elapsed)}
      onOpenAgent={onOpenAgent}
      onLocateDispatch={onLocateDispatch}
      renderReceipt={(markdown) => <Markdown text={markdown} />}
    />
  );
}

/**
 * Folded history header (adapted from Codeg's settled-turn fold & T3 Code's
 * steer attempt fold without card chrome): a finished stretch of process rows
 * reads as one quiet, borderless hairline `ActivityRow` ("Worked · 8 steps ·
 * 2 thoughts" or "Worked before steer · 3 steps"). Expanding it projects each
 * member directly into the outer primary virtualizer on a continuous left
 * hairline spine so even 120-step folds stay virtualized with zero nested
 * scrollbars.
 */
function HistoryFoldRow({
  fold,
  expanded,
  incomplete,
  quietSettledErrors = false,
  onToggle,
}: {
  fold: RenderHistoryFold;
  expanded: boolean;
  /**
   * The fold's turn has steps the window did not carry. The counts below are
   * of the loaded members only, so the line says they are not final.
   */
  incomplete: boolean;
  /** Suppress the red failure count on the collapsed fold summary line. */
  quietSettledErrors?: boolean;
  onToggle: (id: string) => void;
}) {
  const { t, tp, time } = useI18n();
  const sentParts = (fold.sentMessages ?? []).map((item) =>
    t('transcript.fold.sentTo', { name: item.name, count: item.count }),
  );
  const parts = [
    fold.steps > 0 ? tp('transcript.fold.steps', fold.steps) : null,
    fold.thoughts > 0 ? tp('transcript.fold.thoughts', fold.thoughts) : null,
    fold.agents > 0 ? tp('transcript.fold.agents', fold.agents) : null,
    fold.agentsDone > 0 ? tp('transcript.fold.agentsDone', fold.agentsDone) : null,
    ...sentParts,
    fold.notes > 0 ? tp('transcript.fold.notes', fold.notes) : null,
  ].filter((part): part is string => part !== null);
  const summary = parts.join(' · ');
  const incompleteNote = incomplete ? t('transcript.fold.incomplete') : undefined;
  const hasSystemOriginMember = fold.members.some(
    (member) =>
      member.kind === 'system' ||
      member.kind === 'system-reminder' ||
      member.kind === 'skill' ||
      member.kind === 'subagent-ended' ||
      member.kind === 'subagent-event',
  );
  const label = fold.reason === 'steer'
    ? t('transcript.fold.workedBeforeSteer')
    : t('transcript.fold.worked');
  return (
    <ActivityRow
      attrs={{
        'data-history-fold': fold.members.length,
        'data-history-fold-open': expanded || undefined,
        'data-history-fold-origin': hasSystemOriginMember ? 'system' : undefined,
        'data-history-fold-reason': fold.reason,
      }}
      glyph={<DisclosureChevron open={expanded} className="text-ink-faint" />}
      chevronInGlyph
      label={label}
      detail={
        <>
          <span className="text-ink-faint">{summary}</span>
          {!quietSettledErrors && fold.failed > 0 ? (
            <span data-history-fold-failed className="text-danger"> · {t('transcript.fold.failed', { count: fold.failed })}</span>
          ) : null}
          {incompleteNote !== undefined ? (
            <span data-history-fold-incomplete className="text-ink-faint"> · {incompleteNote}</span>
          ) : null}
        </>
      }
      meta={
        fold.durationMs !== undefined && fold.durationMs >= DURATION_WORTH_SHOWING_MS
          ? time.formatDuration(fold.durationMs)
          : undefined
      }
      expanded={expanded}
      onToggle={() => { onToggle(fold.id); }}
      ariaLabel={t('transcript.fold.aria', { summary: incompleteNote === undefined ? summary : `${summary} · ${incompleteNote}` })}
    />
  );
}

const PhoneMergedPendingLeadContext = createContext<string | undefined>(undefined);

const BlockView = memo(function BlockView({
  block,
  onResolveApproval,
  onAnswerQuestion,
  onDismissQuestion,
  onCancelQueued,
  onRetryPending,
  agentNames,
  senderIdentities,
  approvalShortcutHints,
  readOnly,
  forest,
  childBlocks,
  subagentFormOverride,
  onToggleSubagentForm,
  onOpenAgent,
  rowActions,
  latestFinalAssistantId,
  latestRegeneratableTarget,
  canRegenerateReply = false,
  canForkReply = false,
  annotations,
  stoppedTailTurnId,
  deliveredReply = false,
  superseded = false,
  nested = false,
  crossThreadBubble = true,
}: {
  block: Exclude<Block, ToolBlock>;
  /** Turn whose stop the visible tail divider already states. */
  stoppedTailTurnId?: string;
  /** This assistant text is the reply the message view speaks. */
  deliveredReply?: boolean;
  /** Older turn / superseded failure: render failures in quiet paper-and-ink. */
  superseded?: boolean;
  /** Rendered inside a HistoryFold spine. */
  nested?: boolean;
  /** Render inbound cross-thread peer/agent messages as distinct colleague dialog boxes when on the main timeline. */
  crossThreadBubble?: boolean;
  /** Settled final reply of a completed user turn after compaction — eligible for `:regenerate`. */
  canRegenerateReply?: boolean;
  /** Settled final reply of a completed turn — eligible for `:fork`. */
  canForkReply?: boolean;
  readOnly: boolean;
  onResolveApproval: SessionController['resolveApproval'];
  onAnswerQuestion: (questionId: string, answers: Record<string, QuestionAnswer>) => Promise<void>;
  onDismissQuestion: (questionId: string) => Promise<void>;
  onCancelQueued?: (promptId: string) => void;
  onRetryPending?: (promptId: string) => void;
  /** subagentId → display name, for tagging child-origin interaction cards. */
  agentNames?: ReadonlyMap<string, string>;
  /** senderAgentId → role profile / model, for the injected-message label. */
  senderIdentities?: ReadonlyMap<string, SenderIdentity>;
  /** y/n shortcut hints show on every pending approval card. */
  approvalShortcutHints?: boolean;
  forest?: AgentForest;
  childBlocks?: ReadonlyMap<string, SubagentBlock>;
  subagentFormOverride?: SubagentCardForm;
  onToggleSubagentForm?: (agentId: string, form: SubagentCardForm) => void;
  onOpenAgent?: (agentId: string) => void;
  rowActions?: TranscriptRowActions;
  latestFinalAssistantId?: string;
  latestRegeneratableTarget?: LatestRegeneratableAssistantTarget;
  annotations?: readonly TimelineAnnotation[];
}) {
  const { t } = useI18n();
  // Pending interactions answer in the composer's tray when it is mounted;
  // the transcript then keeps a one-line record per item.
  const placement = useInteractionPlacement();
  const phoneMode = usePhoneMode();
  const mergedPendingLeadId = useContext(PhoneMergedPendingLeadContext);
  const pendingItems = placement.pendingItems;
  const renderMergedPending = (recordId: string, fallbackKind: 'approval' | 'question') => {
    const count = pendingItems !== undefined && pendingItems.length > 0 ? pendingItems.length : 1;
    const target = pendingItems?.[0] ?? { kind: fallbackKind, id: recordId };
    return (
      <MergedInteractionRecord
        id={recordId}
        count={count}
        onReview={
          placement.onReview === undefined
            ? undefined
            : () => { placement.onReview?.(target.kind, target.id); }
        }
      />
    );
  };
  const originUnknown =
    (block.kind === 'approval' || block.kind === 'question') && block.originUnknown === true;
  // Only a subagent origin is named (as its timeline row names it); the
  // main agent's own asks carry no prefix.
  const originAgentName =
    !originUnknown &&
    (block.kind === 'approval' || block.kind === 'question') &&
    block.originAgentId !== undefined &&
    block.originAgentId !== MAIN_AGENT_ID
      ? (agentNames?.get(block.originAgentId) ?? block.originAgentId)
      : undefined;
  // An unknown origin says nothing actionable: show no provenance at all
  // (read-only child transcripts still name their context).
  const originFallback = originUnknown && readOnly ? t('ia.originCurrentContext') : undefined;
  const liveRowActions = readOnly ? undefined : rowActions;
  switch (block.kind) {
    case 'user':
      return isRoomUserBlock(block) || (isInboundCommUserBlock(block) && (nested || !crossThreadBubble)) ? (
        <InboundCommRow
          block={block}
          rowActions={liveRowActions}
          annotations={annotations}
          senderIdentities={senderIdentities}
          onOpenAgent={onOpenAgent}
          superseded={superseded}
          nested={nested}
        />
      ) : (
        <UserMessage
          block={block}
          onCancelQueued={readOnly ? undefined : onCancelQueued}
          onRetryPending={readOnly ? undefined : onRetryPending}
          rowActions={liveRowActions}
          annotations={annotations}
          senderIdentities={senderIdentities}
          onOpenAgent={onOpenAgent}
          superseded={superseded}
        />
      );
    case 'system-reminder':
      return <SystemReminderMessage block={block} />;
    case 'system':
      return <SystemMessage block={block} superseded={superseded} />;
    case 'skill':
      return <SkillMessage block={block} />;
    case 'assistant':
      return nested ? (
        <div
          data-fold-mid-turn-prose={block.id}
          className="kiki-prose py-1 text-[13px] leading-[1.6] text-ink-soft [overflow-wrap:anywhere]"
        >
          <Markdown text={block.text} mode="static" />
          <NativeFactsRow
            nested
            facts={block.nativeFacts}
            usage={block.serverToolUsage}
            streaming={block.streaming}
          />
        </div>
      ) : (
        <AssistantMessage
          block={block}
          rowActions={liveRowActions}
          isLatestFinal={block.id === latestFinalAssistantId}
          canRegenerateReply={canRegenerateReply}
          latestRegeneratableTarget={latestRegeneratableTarget}
          canForkReply={canForkReply}
          annotations={annotations}
          stopShownByTail={stoppedTailTurnId !== undefined && sameTurn(block.turnId, stoppedTailTurnId)}
          deliveredReply={deliveredReply}
        />
      );
    case 'thinking':
      return <ThinkingMessage block={block} />;
    case 'message':
      return <ProcessMessage block={block} />;
    case 'shell':
      return <ShellMessage block={block} />;
    case 'subagent':
      return (
        <SubagentCard
          block={block}
          forest={forest}
          childBlocks={childBlocks}
          onOpenAgent={onOpenAgent}
          formOverride={subagentFormOverride}
          onToggleForm={onToggleSubagentForm}
          superseded={superseded}
        />
      );
    case 'subagent-event':
      return <SubagentEventRow block={block} onOpenAgent={onOpenAgent} superseded={superseded} />;
    case 'notice':
      return block.executor !== undefined
        ? <ExecutorNoteRow note={block.executor} createdAt={block.createdAt} />
        : block.externalText !== undefined
          ? <ExternalTextRow note={block.externalText} createdAt={block.createdAt} />
          : block.earlierPromptOutcomes !== undefined
            ? <EarlierPromptOutcomesRow block={block} />
            : block.modelSwitch !== undefined
              ? <ModelSwitchNotice block={block} superseded={superseded} />
              : <Notice block={block} superseded={superseded} />;
    case 'approval':
      // Terminal facts stay inline as one compact history line (readOnly or
      // not); only a PENDING approval keeps the full interactive card.
      return block.resolution !== undefined ? (
        <HistoryLine node={block} originName={originAgentName ?? originFallback} />
      ) : readOnly ? (
        <Notice
          block={{
            kind: 'notice',
            id: `${block.id}-readonly`,
            text: t('transcript.approvalReadonly', { action: block.request.action }),
            tone: 'neutral',
          }}
        />
      ) : placement.inTray ? (
        phoneMode && mergedPendingLeadId !== undefined
          ? mergedPendingLeadId === block.request.approval_id
            ? renderMergedPending(block.request.approval_id, 'approval')
            : null
          : (
            <InteractionRecord
              block={block}
              originName={originAgentName ?? originFallback}
              onReview={
                placement.onReview === undefined
                  ? undefined
                  : () => { placement.onReview?.('approval', block.request.approval_id); }
              }
            />
          )
      ) : (
        <ApprovalCard
          block={block}
          originAgentName={originAgentName ?? originFallback}
          showShortcutHints={approvalShortcutHints === true}
          onResolve={(...args) => onResolveApproval(block.request.approval_id, ...args)}
        />
      );
    case 'question':
      return block.outcome !== undefined ? (
        <HistoryLine node={block} originName={originAgentName ?? originFallback} />
      ) : readOnly ? (
        <Notice
          block={{
            kind: 'notice',
            id: `${block.id}-readonly`,
            text: t('transcript.questionReadonly'),
            tone: 'neutral',
          }}
        />
      ) : placement.inTray ? (
        phoneMode && mergedPendingLeadId !== undefined
          ? mergedPendingLeadId === block.request.question_id
            ? renderMergedPending(block.request.question_id, 'question')
            : null
          : (
            <InteractionRecord
              block={block}
              originName={originAgentName ?? originFallback}
              onReview={
                placement.onReview === undefined
                  ? undefined
                  : () => { placement.onReview?.('question', block.request.question_id); }
              }
            />
          )
      ) : (
        <QuestionCard
          block={block}
          originAgentName={originAgentName ?? originFallback}
          onAnswer={(answers) => onAnswerQuestion(block.request.question_id, answers)}
          onDismiss={() => onDismissQuestion(block.request.question_id)}
        />
      );
  }
});

/**
 * Defensive fallback for `MessageBlock` inside `BlockView`: renders the exact
 * same persona speech / handoff row as `MessageViewRow`.
 */
function ProcessMessage({ block }: { block: MessageBlock }) {
  const { t } = useI18n();
  const context = useMessageViewContext();
  const preview = useMediaPreview();
  const speaker = speakerOf(block, context.persona, t('agentMessage.agent'));
  if (block.handoff !== undefined && block.status === 'sent') {
    const handoff = block.handoff;
    return (
      <HandoffRow
        icon="arrowUpRight"
        from={speaker.name}
        to={handoff.targetName}
        text={block.text}
        sourceBlockId={block.id}
        openLabel={t('message.openHandoff', { name: handoff.targetName })}
        onOpen={context.onOpenSession === undefined ? undefined : () => { context.onOpenSession?.(handoff.targetSessionId); }}
      />
    );
  }
  return (
    <MessageRow
      block={block}
      speaker={speaker}
      continued={false}
      currentSessionId={context.sessionId ?? preview?.sessionId}
    />
  );
}

function QuestionSpeakerHead() {
  const { t } = useI18n();
  const { persona } = useMessageViewContext();
  return <SpeakerHead persona={persona ?? { id: 'kiki-agent', name: t('agentMessage.agent') }} />;
}

const MessageViewRow = memo(function MessageViewRow({
  node,
  previousSpeakerKey,
  quotedBlock,
  agentId,
  agentNames,
  senderIdentities,
  childBlocks,
  forest,
  onOpenAgent,
  onLocateDispatch,
  onOpenProcess,
  blockOrder,
  rowActions,
  latestFinalAssistantId: _latestFinalAssistantId,
  latestRegeneratableTarget,
  regeneratableAssistantIds,
  forkableAssistantIds,
  superseded = false,
  quietSettledErrors = false,
}: {
  node: MessageBlock | ActivitySummary | NoticeBlock | UserBlock | ToolBlock;
  previousSpeakerKey?: string;
  quotedBlock?: Block;
  agentId: string;
  agentNames: ReadonlyMap<string, string>;
  senderIdentities?: ReadonlyMap<string, SenderIdentity>;
  childBlocks: ReadonlyMap<string, SubagentBlock>;
  forest?: AgentForest;
  onOpenAgent?: (agentId: string) => void;
  onLocateDispatch?: (agentId: string, cardId?: string) => void;
  onOpenProcess?: (turnId: string | undefined, blockId?: string) => void;
  /** blockId → index in `state.blocks`: a row's real place in the gallery. */
  blockOrder: ReadonlyMap<string, number>;
  rowActions?: TranscriptRowActions;
  latestFinalAssistantId?: string;
  latestRegeneratableTarget?: LatestRegeneratableAssistantTarget;
  regeneratableAssistantIds?: ReadonlySet<string>;
  forkableAssistantIds: ReadonlySet<string>;
  superseded?: boolean;
  quietSettledErrors?: boolean;
}) {
  const { t } = useI18n();
  const context = useMessageViewContext();
  const preview = useMediaPreview();
  const tap = useMessageRowTapActions<HTMLDivElement>();
  const messageLink = useMessageLink();
  const { editing, startEditing, stopEditing } = useRowEditingState(node.id);
  const handoffInput = node.kind === 'user' ? node : undefined;
  const continuation = useContentContinuation(handoffInput?.contentSource, USER_MESSAGE_ROOTS);
  const mutateHandoff = rowActions !== undefined && handoffInput !== undefined && canChangeUserRow(handoffInput) && rowActions.canRewrite?.(handoffInput) !== false && continuation.pending.length === 0;
  const agentLabel = t('agentMessage.agent');
  const turnId = displayNodeTurnId(node);
  const reply = node.kind === 'message' ? node.sourceBlock : undefined;
  const isLiveRegenerateReply =
    reply !== undefined &&
    latestRegeneratableTarget?.isLiveTurn === true &&
    latestRegeneratableTarget.blockId === reply.id;
  const mutateReply =
    rowActions !== undefined &&
    reply !== undefined &&
    (assistantMessageIdFromBlock(reply) !== undefined || isLiveRegenerateReply);
  let body: ReactNode;
  if (node.kind === 'message') {
    const speaker = speakerOf(node, context.persona, agentLabel);
    if (node.handoff !== undefined && node.status === 'sent') {
      const handoff = node.handoff;
      body = (
        <HandoffRow
          icon="arrowUpRight"
          from={speaker.name}
          to={handoff.targetName}
          text={node.text}
          sourceBlockId={node.id}
          openLabel={t('message.openHandoff', { name: handoff.targetName })}
          onOpen={context.onOpenSession === undefined ? undefined : () => { context.onOpenSession?.(handoff.targetSessionId); }}
        />
      );
    } else {
      const replyToText = quotedBlock?.kind === 'user' ? displayUserMessageText(quotedBlock).text : quotedBlock?.kind === 'message' ? quotedBlock.text : undefined;
      const currentSpeakerKey = messageSpeakerKey(node);
      body = (
        <MessageRow
          block={node}
          speaker={speaker}
          continued={previousSpeakerKey !== undefined && previousSpeakerKey === currentSpeakerKey}
          replyToText={replyToText}
          currentSessionId={context.sessionId ?? preview?.sessionId}
          onOpenProcess={onOpenProcess === undefined ? undefined : () => { onOpenProcess(turnId, node.id); }}
        />
      );
    }
  } else if (node.kind === 'user') {
    body = editing && mutateHandoff
      ? <EditUserRow block={node} rowActions={rowActions} onClose={stopEditing} />
      : (
        <MessageInboundCommRow
          block={node}
          senderIdentities={senderIdentities}
          onOpenAgent={onOpenAgent}
        />
      );
  } else if (node.kind === 'tool') {
    body = (
      <MessageOutboundToolCommRow
        block={node}
        onOpenAgent={onOpenAgent}
      />
    );
  } else if (node.kind === 'notice') {
    const placement = classifyNoticePlacement(node);
    body = node.externalText !== undefined
      ? <ExternalTextRow note={node.externalText} createdAt={node.createdAt} />
      : node.modelSwitch !== undefined
        ? <ModelSwitchNotice block={node} superseded={superseded} />
        : node.earlierPromptOutcomes !== undefined
          ? <EarlierPromptOutcomesRow block={node} />
          : node.compactionPhase !== undefined || placement === 'epoch' || placement === 'visible-activity'
            ? <Notice block={node} superseded={superseded} />
            : <OutcomeLine notice={node} superseded={superseded} onOpenProcess={onOpenProcess === undefined ? undefined : () => { onOpenProcess(turnId, node.id); }} />;
  } else {
    const readerTurnIds = node.turnIds ?? (node.turnId === undefined ? [] : [node.turnId]);
    body = (
      <ActivitySummaryRow
        summary={node}
        quietSettledErrors={quietSettledErrors}
        onOpenProcess={onOpenProcess === undefined ? undefined : () => { onOpenProcess(turnId, node.members[0]?.id); }}
        openReader={readerTurnIds.length === 0
          ? undefined
          : <>{readerTurnIds.map((id) => <TurnStructureReader key={id} turnId={id} />)}</>}
        renderMember={(member) =>
          withGalleryOrder(member.kind === 'subagent-ended' ? member.note.id : member.id, agentId, blockOrder, member.kind === 'tool' ? (
            <ToolCard nested block={member} agentId={agentId} agentNames={agentNames} onOpenAgent={onOpenAgent} />
          ) : member.kind === 'user' ? (
            <InboundCommRow block={member} nested senderIdentities={senderIdentities} onOpenAgent={onOpenAgent} />
          ) : member.kind === 'shell' ? (
            <ShellMessage block={member} />
          ) : member.kind === 'thinking' ? (
            <ThinkingMessage block={member} />
          ) : member.kind === 'assistant' ? (
            <div className="space-y-1">
              {member.text !== '' ? (
                <p className="line-clamp-3 text-[12.5px] leading-snug text-ink-faint">
                  <span className="mr-1.5 text-[11px] font-normal">{t('message.internal')}</span>
                  {member.text}
                </p>
              ) : null}
              <NativeFactsRow
                nested
                facts={member.nativeFacts}
                usage={member.serverToolUsage}
                streaming={member.streaming}
              />
            </div>
          ) : member.kind === 'subagent' ? (
            <SubagentEventLine block={member} onOpen={onOpenAgent === undefined ? undefined : () => { onOpenAgent(member.subagentId); }} />
          ) : member.kind === 'subagent-ended' ? (
            <EndedRow ending={member} forest={forest} childBlocks={childBlocks} onOpenAgent={onOpenAgent} onLocateDispatch={onLocateDispatch} />
          ) : member.kind === 'subagent-event' ? (
            <SubagentEventRow block={member} onOpenAgent={onOpenAgent} />
          ) : member.kind === 'notice' ? (
            <Notice block={member} />
          ) : null)
        }
      />
    );
  }
  // A delivered message, a handoff it received and a stored record are each
  // exactly one original block, so the row body wears that block's place in
  // the gallery — a delivered message wears its source call's, a promoted
  // reply its assistant block's, the block that really lives in `state.blocks`;
  // an activity summary is a projection of many, so its members carry their own
  // above and the summary itself has no index to hand over.
  const galleryId = galleryBlockId(node, blockOrder);
  const showActions = mutateReply || (mutateHandoff && !editing);
  return (
    <div data-block-id={node.id} data-turn-id={turnId} data-message-view-row={node.kind}
      ref={showActions ? tap.rowRef : undefined} onClick={showActions ? tap.onClick : undefined}
      data-actions-open={showActions && tap.open ? 'true' : undefined} className={showActions ? 'group/msg relative' : undefined}>
      {withGalleryOrder(galleryId, agentId, blockOrder, body)}
      {mutateHandoff && !editing ? <MessageRowActions role="user" messageId={handoffInput.id}
        copyText={displayUserMessageText(handoffInput).text} linkHref={messageLink?.(handoffInput.id)}
        canEdit canFork={rowActions.onFork !== undefined && rowActions.canFork !== false} disabled={rowActions.disabled} disabledTitle={rowActions.disabledReason} forkBusy={rowActions.forkBusy}
        onEdit={startEditing} onFork={(seed) => rowActions.onFork?.(handoffInput, seed)} /> : null}
      {mutateReply ? <MessageRowActions role="assistant" messageId={reply.id} copyText={reply.streaming ? undefined : reply.text} linkHref={messageLink?.(reply.id)}
        canRegenerate={(regeneratableAssistantIds?.has(reply.id) === true || isLiveRegenerateReply) && rowActions.canRewrite?.(reply) !== false}
        canFork={!reply.streaming && rowActions.onFork !== undefined && rowActions.canFork !== false && forkableAssistantIds.has(reply.id)}
        disabled={rowActions.disabled} disabledTitle={rowActions.disabledReason} forkBusy={rowActions.forkBusy}
        onRegenerate={() => {
          if (isLiveRegenerateReply && latestRegeneratableTarget.messageId !== undefined) {
            rowActions.onRegenerate(reply, latestRegeneratableTarget.messageId);
          } else {
            rowActions.onRegenerate(reply);
          }
        }}
        onFork={(seed) => rowActions.onFork?.(reply, seed)} /> : null}
    </div>
  );
}, (prev, next) =>
  timelineNodesEqual(prev.node, next.node) &&
  prev.previousSpeakerKey === next.previousSpeakerKey &&
  prev.quotedBlock === next.quotedBlock &&
  prev.agentId === next.agentId &&
  rowAgentNamesEqual(prev.node, prev.agentNames, next.agentNames) &&
  rowSenderIdentitiesEqual(prev.node, prev.senderIdentities, next.senderIdentities) &&
  rowChildBlocksEqual(prev.node, prev.childBlocks, next.childBlocks, prev.forest, next.forest) &&
  rowForestEqual(prev.node, prev.forest, next.forest) &&
  prev.onOpenAgent === next.onOpenAgent &&
  prev.onLocateDispatch === next.onLocateDispatch &&
  prev.onOpenProcess === next.onOpenProcess &&
  rowBlockOrderEqual(prev.node, prev.blockOrder, next.blockOrder) &&
  prev.rowActions === next.rowActions &&
  rowLatestFinalAssistantEqual(prev.node, prev.latestFinalAssistantId, next.latestFinalAssistantId) &&
  rowLatestRegeneratableTargetEqual(prev.node, prev.latestRegeneratableTarget, next.latestRegeneratableTarget) &&
  rowForkableAssistantEqual(prev.node, prev.regeneratableAssistantIds, next.regeneratableAssistantIds) &&
  rowForkableAssistantEqual(prev.node, prev.forkableAssistantIds, next.forkableAssistantIds) &&
  prev.superseded === next.superseded &&
  prev.quietSettledErrors === next.quietSettledErrors,
);

function SubagentEventLine({ block, onOpen }: { block: SubagentBlock; onOpen?: () => void }) {
  const { t } = useI18n();
  const busy = block.status === 'running' || block.status === 'suspended';
  const failed = block.status === 'failed';
  const detail = failed && block.error !== undefined && block.error.trim() !== ''
    ? plainFailure(block.error) ?? block.error
    : block.description !== undefined && block.description.trim() !== ''
      ? block.description.trim()
      : block.summary !== undefined && block.summary.trim() !== ''
        ? block.summary.trim()
        : undefined;
  const statusLabel = block.status === 'running'
    ? t('inspector.running')
    : block.status === 'suspended'
      ? t('subagent.status.suspended')
      : block.status === 'failed'
        ? t('subagent.status.failed')
        : block.status === 'cancelled'
          ? t('subagent.status.cancelled')
          : block.status === 'completed'
            ? t('subagent.status.completed')
            : undefined;
  const at = block.endedAt ?? block.startedAt;
  const dotClass = block.status === 'running'
    ? 'bg-success status-dot-busy'
    : block.status === 'completed'
      ? 'border border-ink-faint/75 bg-transparent'
      : `${subagentStatusTone(block.status)} ${busy ? 'status-dot-busy' : ''}`;
  return (
    <button
      type="button"
      data-message-subagent-row={block.subagentId}
      onClick={onOpen}
      disabled={onOpen === undefined}
      title={detail !== undefined ? `${block.name} — ${detail}` : block.name}
      className="flex min-h-7 w-full min-w-0 items-center gap-2 rounded-md px-1 text-left text-[12.5px] text-ink-soft transition-colors hover:bg-ink/[0.04] hover:text-ink focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-default"
    >
      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`} />
      <Icon name="agent" size={12} className="shrink-0 text-ink-faint" />
      <span
        className={`min-w-0 truncate font-normal text-ink ${detail !== undefined ? 'max-sm:flex-1 sm:max-w-[16rem] sm:shrink' : 'flex-1'}`}
      >
        {block.name}
      </span>
      {detail !== undefined ? (
        <span className={`min-w-0 flex-1 truncate max-sm:hidden ${failed ? 'text-danger' : 'text-ink-faint'}`}>{detail}</span>
      ) : null}
      {statusLabel !== undefined ? (
        <span className={`shrink-0 text-[11.5px] ${failed ? 'text-danger' : 'text-ink-faint'}`}>{statusLabel}</span>
      ) : null}
      {at !== undefined ? (
        <RelativeTime at={at} className="shrink-0 text-[11.5px] text-ink-faint tabular-nums" />
      ) : null}
      {onOpen !== undefined ? <Icon name="arrowUpRight" size={12} className="shrink-0 text-ink-faint" /> : null}
    </button>
  );
}

const TRANSCRIPT_OVERSCAN = 6;
/** An older-history wait this long shows its elapsed time and a way to stop it. */
const OLDER_WAIT_NOTICE_MS = 3_000;
/** Row-offset tolerance for "the reader is still at that locate target". */
const TRANSCRIPT_ANCHOR_SLACK_PX = 24;

type TranscriptViewportAnchor = {
  atEnd: boolean;
  key: string | undefined;
  offset: number;
  /** First stable member block id when `key` is a fold or group that may re-key. */
  memberId?: string;
  /** Normalized turn id for fallback anchoring across window resets. */
  turnId?: string;
};

type PendingResetRestore = {
  version: number;
  anchor: TranscriptViewportAnchor;
  intent: number;
  frame: number | null;
};

/**
 * Converge on the reader's row after an offset restore. A freshly mounted
 * timeline resolves the row's start from estimates until the rows are
 * measured, so the first scroll can land a few rows off; this corrects against
 * the measured row until it sits at the saved offset from the viewport top.
 */
async function settleRestoredAnchor(
  scroll: HTMLDivElement | null,
  resolveAnchor: () => { index: number; blockId?: string } | undefined,
  offset: number,
  cancelled: () => boolean,
  virtualizer: Virtualizer<HTMLDivElement, HTMLDivElement>,
  settledFrames = 1,
  scrollOps?: TimelineScrollOps,
): Promise<void> {
  let requestedIndex: number | undefined;
  let stableFrames = 0;
  for (let frame = 0; frame < 120; frame += 1) {
    await new Promise<void>((resolve) => { requestAnimationFrame(() => { resolve(); }); });
    if (cancelled() || scroll === null || !scroll.isConnected) throw new Error('Reading restore cancelled');
    const hit = resolveAnchor();
    if (hit === undefined) continue;
    // An estimated row can already be at the right DOM offset. Its first
    // measurement still compensates scroll and positions on the following
    // frame; drain that existing measurement path before accepting geometry.
    if (reconcileMountedRows(virtualizer)) { stableFrames = 0; continue; }
    const row = scroll.querySelector<HTMLElement>(`[data-transcript-virtual-item][data-index="${hit.index}"]`);
    if (row === null) {
      if (hit.index !== requestedIndex) {
        requestedIndex = hit.index;
        if (scrollOps !== undefined) scrollOps.scrollToIndex(requestedIndex, { align: 'start' });
        else virtualizer.scrollToIndex(requestedIndex, { align: 'start' });
      }
      continue;
    }
    const block = [...row.querySelectorAll<HTMLElement>('[data-block-id]')]
      .find((candidate) => candidate.dataset['blockId'] === hit.blockId);
    if (block === undefined && hit.blockId !== undefined) continue;
    const element = block ?? row;
    // offset = scrollTop - blockStart, so the block belongs at -offset.
    const delta = (element.getBoundingClientRect().top - scroll.getBoundingClientRect().top) / cssZoomFactor() + offset;
    if (Math.abs(delta) < 2) {
      stableFrames += 1;
      if (stableFrames >= settledFrames) return;
      continue;
    }
    stableFrames = 0;
    // Replace the estimate-based command as well as the DOM position, so its
    // pending reconcile cannot later undo an exact fold-member correction.
    if (scrollOps !== undefined) scrollOps.scrollToOffset(scroll.scrollTop + delta, { align: 'start' });
    else virtualizer.scrollToOffset(scroll.scrollTop + delta, { align: 'start' });
  }
  throw new Error('Reading anchor is not measured yet');
}

function captureTranscriptAnchor(
  virtualizer: Virtualizer<HTMLDivElement, HTMLDivElement>,
  measured = false,
  virtualNodes?: readonly TranscriptVirtualNode[],
  followingEnd = true,
): TranscriptViewportAnchor {
  const scroll = virtualizer.scrollElement;
  const scrollOffset = virtualizer.scrollOffset ?? scroll?.scrollTop ?? 0;
  const item = virtualizer.getVirtualItemForOffset(scrollOffset);
  const rawItemKey = typeof item?.key === 'string' ? item.key : undefined;
  const modelNode = item !== undefined && virtualNodes !== undefined ? virtualNodes[item.index] : undefined;
  const modelNodeMatches =
    modelNode !== undefined && rawItemKey !== undefined && virtualNodeKey(modelNode) === rawItemKey;
  const key = virtualNodes === undefined ? rawItemKey : modelNodeMatches ? rawItemKey : undefined;
  const modelMeta = modelNodeMatches ? anchorIdentityForNode(modelNode) : {};
  const modelAnchor: TranscriptViewportAnchor = {
    atEnd: followingEnd,
    key,
    offset: item === undefined || key === undefined ? 0 : scrollOffset - item.start,
    ...modelMeta,
  };
  if (!measured || scroll === null || modelAnchor.atEnd) return modelAnchor;
  const top = scroll.getBoundingClientRect().top;
  // Direct DOM updates and the model can settle on different frames. Select
  // the row the reader actually sees, never an unmounted model-only key.
  let row: HTMLElement | undefined;
  let nearestBelowTop = Number.POSITIVE_INFINITY;
  for (const candidate of scroll.querySelectorAll<HTMLElement>('[data-transcript-virtual-item]')) {
    const box = candidate.getBoundingClientRect();
    if (box.top <= top && box.bottom > top) {
      row = candidate;
      break;
    }
    if (box.top >= top && box.top < nearestBelowTop) {
      nearestBelowTop = box.top;
      row = candidate;
    }
  }
  if (row === undefined) return modelAnchor;
  const rowIndex = Number(row.dataset['index']);
  const domRowKey = row.dataset['rowKey'];
  const committedNode =
    virtualNodes !== undefined && Number.isInteger(rowIndex) ? virtualNodes[rowIndex] : undefined;
  const committedKey = committedNode !== undefined ? virtualNodeKey(committedNode) : undefined;
  // Prefer the committed DOM row key over virtualizer.options.getItemKey(rowIndex):
  // during pre-commit useInsertionEffect cleanup on a Process <-> Message or session
  // swap, setOptions() has already advanced getItemKey to the incoming view's nodes.
  const rowKey =
    domRowKey !== undefined && domRowKey !== ''
      ? domRowKey
      : committedKey ?? virtualizer.options.getItemKey(rowIndex);
  const matchedNode =
    committedNode !== undefined && committedKey === rowKey
      ? committedNode
      : typeof rowKey === 'string'
        ? virtualNodes?.find((node) => virtualNodeKey(node) === rowKey)
        : undefined;
  const rowMeta = matchedNode !== undefined ? anchorIdentityForNode(matchedNode) : {};
  const block = [...row.querySelectorAll<HTMLElement>('[data-block-id]')]
    .find((candidate) => candidate.dataset['blockId'] === rowKey);
  return {
    atEnd: followingEnd && scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= TRANSCRIPT_END_THRESHOLD,
    key: typeof rowKey === 'string' ? rowKey : undefined,
    offset: (top - (block ?? row).getBoundingClientRect().top) / cssZoomFactor(),
    ...rowMeta,
  };
}

type TranscriptRowProps = {
  node: RenderNode | HistoryFoldMemberNode;
  agentId: string;
  readOnly: boolean;
  approvalShortcutHints: boolean;
  agentNames: ReadonlyMap<string, string>;
  /** senderAgentId → role profile / model, for the injected-message label. */
  senderIdentities: ReadonlyMap<string, SenderIdentity>;
  childBlocks: ReadonlyMap<string, SubagentBlock>;
  forest?: AgentForest;
  rowActions?: TranscriptRowActions;
  latestFinalAssistantId?: string;
  latestRegeneratableTarget?: LatestRegeneratableAssistantTarget;
  annotations?: readonly TimelineAnnotation[];
  /** External-executor badge shown above the first row of the turn. */
  executionBadge?: TurnExecutionInfo;
  /** Turn whose stop the visible tail divider already states. */
  stoppedTailTurnId?: string;
  /** True when a newer turn (or later step/reply for tool rows) supersedes this failure. */
  superseded?: boolean;
  /** Active failed tail turn id, used to calm raw tool failure bars above TurnTailLine. */
  failedTailTurnId?: string;
  /** Manual subagent card form overrides, keyed by subagentId (empty = auto). */
  subagentFormOverrides: ReadonlyMap<string, SubagentCardForm>;
  onToggleSubagentForm?: (agentId: string, form: SubagentCardForm) => void;
  /** History folds the reader (or a locate request) opened, by fold id. */
  openFolds: ReadonlySet<string>;
  /** This row is a history fold whose turn's structure is incomplete. */
  foldIncomplete: boolean;
  /** Read state for a turn-gap row (or a fold containing one). */
  gapReadStatus?: 'idle' | 'loading' | 'error';
  onToggleFold: (foldId: string) => void;
  onResolveApproval: SessionController['resolveApproval'];
  onAnswerQuestion: (questionId: string, answers: Record<string, QuestionAnswer>) => Promise<void>;
  onDismissQuestion: (questionId: string) => Promise<void>;
  onCancelQueued?: (promptId: string) => void;
  onRetryPending?: (promptId: string) => void;
  onOpenAgent?: (agentId: string) => void;
  /** Scroll back to a subagent's dispatch card (the end row's "Dispatch ↑"). */
  onLocateDispatch?: (agentId: string) => void;
  /** blockId → index in `state.blocks`, the gallery's one ordering source. */
  blockOrder: ReadonlyMap<string, number>;
  /**
   * Assistant blocks whose text the message view already speaks. The process
   * view keeps its "internal" label for ordinary prose but not for what the
   * reader was told.
   */
  promotedReplyIds?: ReadonlySet<string>;
  regeneratableAssistantIds?: ReadonlySet<string>;
  forkableAssistantIds?: ReadonlySet<string>;
  nonUserTurn?: boolean;
  noticePlacement?: TimelinePlacement;
  quietSettledErrors?: boolean;
  crossThreadBubble?: boolean;
};

/**
 * One transcript row. This memo boundary is what keeps a streaming delta
 * from re-rendering the whole tree: the reducer preserves block identity
 * for untouched blocks, so with stable map/callback props a delta re-renders
 * only the row whose block actually changed.
 */
const TRANSCRIPT_MEDIA_STRIP_MAX = 6;
const STRIP_MEDIA_FAILURE_CACHE_MAX = 512;
const STRIP_MEDIA_FAILURE_CACHE = new Map<string, MediaFailureKind>();

function stripMediaFailureCacheKey(sessionId: string | undefined, entry: { readonly key: string; readonly item: MediaRef }): string | undefined {
  if (sessionId === undefined || sessionId === '') return undefined;
  const identity = mediaOutcomeKey({
    sessionId,
    url: entry.item.url,
    fileId: entry.item.fileId,
    path: entry.item.path,
  }) ?? entry.key;
  return `${sessionId}\0${identity}`;
}

function rememberPermanentStripFailure(cacheKey: string | undefined, kind: MediaFailureKind): void {
  // Only cache provably permanent missing local/session files (`missing`).
  // Never freeze ambiguous `img.onerror` (`decode`) or `transient` failures
  // across remounts or across sessions.
  if (cacheKey === undefined || kind !== 'missing') return;
  if (STRIP_MEDIA_FAILURE_CACHE.has(cacheKey)) {
    STRIP_MEDIA_FAILURE_CACHE.set(cacheKey, kind);
    return;
  }
  if (STRIP_MEDIA_FAILURE_CACHE.size >= STRIP_MEDIA_FAILURE_CACHE_MAX) {
    const oldest = STRIP_MEDIA_FAILURE_CACHE.keys().next().value;
    if (oldest !== undefined) STRIP_MEDIA_FAILURE_CACHE.delete(oldest);
  }
  STRIP_MEDIA_FAILURE_CACHE.set(cacheKey, kind);
}

function mediaRunEntries(run: MediaRun, agentId: string) {
  return run.members.flatMap((tool) => {
    const media = toolResultMedia(tool.media, extractToolOutputMedia(tool.output)?.media, agentId, true, tool.outputPending === true);
    const argPath = (tool.args as { path?: unknown } | undefined)?.path;
    return media.flatMap((item, index) => {
      if (item.kind !== 'image' && !(item.kind === 'file' && item.detail !== undefined && isMediaTool(tool))) return [];
      const path = item.path ?? (typeof argPath === 'string' ? argPath : undefined);
      return [{
        key: `${tool.id}:${index}`,
        blockId: tool.id,
        index,
        item: path === undefined || item.path !== undefined ? item : { ...item, name: item.name ?? basenameOf(path), origin: item.origin ?? { path, trusted: true } },
        name: item.name ?? (path === undefined ? tool.name : basenameOf(path)),
      }];
    });
  });
}

const TranscriptMediaRunRow = memo(function TranscriptMediaRunRow({
  run,
  agentId,
  blockOrder,
  superseded = false,
}: {
  run: MediaRun;
  agentId: string;
  blockOrder?: ReadonlyMap<string, number>;
  superseded?: boolean;
}) {
  const { t, tp, locale } = useI18n();
  const previewSessionId = useMediaPreview()?.sessionId;
  const items = mediaRunEntries(run, agentId);
  const latest = run.latest;
  const shown = latest ? items : items.slice(0, TRANSCRIPT_MEDIA_STRIP_MAX);
  const [stripFailures, setStripFailures] = useState<Readonly<Record<string, MediaFailureKind>>>(() => {
    if (latest || previewSessionId === undefined || previewSessionId === '') return {};
    const initial: Record<string, MediaFailureKind> = {};
    for (const entry of shown) {
      const cacheKey = stripMediaFailureCacheKey(previewSessionId, entry);
      const cached = cacheKey === undefined ? undefined : STRIP_MEDIA_FAILURE_CACHE.get(cacheKey);
      if (cached !== undefined) initial[entry.key] = cached;
    }
    return initial;
  });
  const more = items.length - shown.length;
  const names = items.map((entry) => entry.name).join(', ');
  const failed = run.members.some((tool) => tool.status === 'error' || tool.isError === true);
  const failedStripCount = !latest
    ? shown.filter((entry) => stripFailures[entry.key] !== undefined).length
    : 0;
  const allStripFailed = !latest && shown.length > 0 && failedStripCount === shown.length;
  const missingStrip = !latest && Object.values(stripFailures).some((kind) => kind === 'missing');
  const stripMetaNote = failedStripCount > 0
    ? (missingStrip
      ? (locale === 'zh' ? '原文件已不在' : 'Original file unavailable')
      : (locale === 'zh' ? '未生成图片' : 'Image unavailable'))
    : undefined;
  const detail = (
    <span className="text-ink-faint">
      {tp('transcript.media.count', items.length)}
      {stripMetaNote !== undefined ? ` · ${stripMetaNote}` : ''}
    </span>
  );
  const statusNode = failed ? (
    <span
      aria-label={t('transcript.failedAria')}
      title={t('transcript.failedAria')}
      className={superseded ? 'text-ink-faint' : 'text-danger/80'}
    >
      <Icon name="warning" size={12} />
    </span>
  ) : undefined;
  return (
    <div data-media-run={run.members.length} data-media-run-latest={latest || undefined}>
      <ActivityRow
        glyph={<Icon name="eye" />}
        label={t('transcript.media.label')}
        detail={detail}
        tone="plain"
        status={statusNode}
        title={names}
      />
      {!allStripFailed && shown.length > 0 ? (
        <ul
          aria-label={t('transcript.media.aria', { names })}
          className={`flex items-center overflow-x-auto pb-1 pl-6 [scrollbar-width:thin] ${latest ? 'gap-2 pt-1' : 'gap-1.5'}`}
        >
          {shown.map((entry) => {
            if (!latest && stripFailures[entry.key] !== undefined) return null;
            const order = blockOrder?.get(entry.blockId);
            const thumb = (
              <MediaPart
                item={entry.item}
                agentId={agentId}
                size={latest ? 'preview' : 'strip'}
                galleryIndex={entry.index}
                onStripFailure={!latest ? (kind) => {
                  rememberPermanentStripFailure(stripMediaFailureCacheKey(previewSessionId, entry), kind);
                  setStripFailures((prev) => (prev[entry.key] === kind ? prev : { ...prev, [entry.key]: kind }));
                } : undefined}
              />
            );
            return (
              <li key={entry.key} data-media-thumb className="shrink-0" title={entry.name}>
                {order === undefined
                  ? thumb
                  : <MediaGalleryOrder agentId={agentId} order={order} blockId={entry.blockId}>{thumb}</MediaGalleryOrder>}
              </li>
            );
          })}
          {more > 0 ? (
            <li className="shrink-0 pl-1 text-[12px] text-ink-faint tabular-nums">{t('transcript.media.more', { count: more })}</li>
          ) : null}
        </ul>
      ) : null}
    </div>
  );
});

const TranscriptRow = memo(
  function TranscriptRow({
    node,
    agentId,
    readOnly,
    approvalShortcutHints,
    agentNames,
    senderIdentities,
    childBlocks,
    forest,
    rowActions,
    latestFinalAssistantId,
    latestRegeneratableTarget,
    annotations,
    executionBadge,
    stoppedTailTurnId,
    superseded = false,
    failedTailTurnId,
    subagentFormOverrides,
    onToggleSubagentForm,
    openFolds,
    foldIncomplete,
    gapReadStatus,
    onToggleFold,
    onResolveApproval,
    onAnswerQuestion,
    onDismissQuestion,
    onCancelQueued,
    onRetryPending,
    onOpenAgent,
    onLocateDispatch,
    blockOrder,
    promotedReplyIds,
    regeneratableAssistantIds,
    forkableAssistantIds,
    nonUserTurn,
    noticePlacement,
    quietSettledErrors = false,
    crossThreadBubble = true,
  }: TranscriptRowProps) {
    const { locale } = useI18n();
    // data-turn-id makes a turn addressable from outside the transcript (the
    // /usage drilldown's ?turn= locator scrolls to it); absent on turn-less
    // nodes, so the attribute simply doesn't render there.
    const rowTurnId = displayNodeTurnId(node);
    // Inside a live group every agent is one compact line until the reader
    // opens it; elsewhere a running card takes its full form.
    const renderNode = (member: RenderNode, cardForm?: SubagentCardForm, inFold = false): ReactNode =>
      member.kind === 'turn-gap' ? (
        <TurnGapRow
          agentId={agentId}
          turnId={member.turnId}
          gap={member.gap}
          status={gapReadStatus ?? 'idle'}
        />
      ) : member.kind === 'history-fold' ? (
        <HistoryFoldRow
          fold={member}
          expanded={openFolds.has(member.id)}
          incomplete={foldIncomplete}
          quietSettledErrors={quietSettledErrors}
          onToggle={onToggleFold}
        />
      ) : member.kind === 'subagent-ended' ? (
        withGalleryOrder(member.note.id, agentId, blockOrder, (
          <EndedRow ending={member} forest={forest} childBlocks={childBlocks} onOpenAgent={onOpenAgent} onLocateDispatch={onLocateDispatch} />
        ))
      ) : member.kind === 'media-run' ? (
        <TranscriptMediaRunRow run={member} agentId={agentId} blockOrder={blockOrder} superseded={superseded} />
      ) : member.kind === 'subagent-group' ? (
        <SubagentGroupRow group={member} forest={forest} childBlocks={childBlocks} renderMember={(agent) => renderNode(agent, 'compact', inFold)} />
      ) : member.kind === 'tool-group' ? (
        <ToolGroupRow group={member} agentId={agentId} agentNames={agentNames} onOpenAgent={onOpenAgent} blockOrder={blockOrder} />
      ) : member.kind === 'tool' ? (
        withGalleryOrder(member.id, agentId, blockOrder, (() => {
          const isCalmedError =
            member.status === 'error' && (
              superseded ||
              (failedTailTurnId !== undefined && sameTurn(member.turnId, failedTailTurnId)) ||
              (typeof member.output === 'string' && /MEDIA_PIPELINE_FAILED/i.test(member.output))
            );
          const rawOutput = typeof member.output === 'string' && member.output.trim() !== ''
            ? member.output.trim()
            : undefined;
          return (
            <ToolCard
              nested={inFold}
              block={member}
              agentId={agentId}
              agentNames={agentNames}
              onOpenAgent={onOpenAgent}
              calmed={isCalmedError}
              superseded={superseded}
              calmedErrorSummary={isCalmedError ? humanizeTimelineError(rawOutput, locale) : undefined}
            />
          );
        })())
      ) : member.kind === 'shell' ? (
        withGalleryOrder(member.id, agentId, blockOrder, <ShellMessage block={member} />)
      ) : (
        withGalleryOrder(galleryBlockId(member, blockOrder), agentId, blockOrder, (
          <BlockView
            block={member}
            nested={inFold}
            crossThreadBubble={crossThreadBubble}
            onResolveApproval={onResolveApproval}
            onAnswerQuestion={onAnswerQuestion}
            onDismissQuestion={onDismissQuestion}
            onCancelQueued={onCancelQueued}
            onRetryPending={onRetryPending}
            agentNames={agentNames}
            senderIdentities={senderIdentities}
            approvalShortcutHints={approvalShortcutHints}
            readOnly={readOnly}
            forest={forest}
            childBlocks={childBlocks}
            subagentFormOverride={
              member.kind === 'subagent' ? subagentFormOverrides.get(member.subagentId) ?? cardForm : undefined
            }
            onToggleSubagentForm={onToggleSubagentForm}
            onOpenAgent={onOpenAgent}
            rowActions={rowActions}
            latestFinalAssistantId={latestFinalAssistantId}
            latestRegeneratableTarget={latestRegeneratableTarget}
            canRegenerateReply={regeneratableAssistantIds?.has(member.id) === true}
            canForkReply={forkableAssistantIds?.has(member.id) === true}
            annotations={member.id === node.id ? annotations : undefined}
            stoppedTailTurnId={stoppedTailTurnId}
            deliveredReply={promotedReplyIds?.has(member.id) === true}
            superseded={superseded}
          />
        ))
      );
    // Conversation keeps the full content column; everything the agent DID is
    // inset into the shared activity lane, so a scan follows one glyph axis.
    // Dividers span the column by design and are therefore not inset.
    const lane = timelineLane(node, noticePlacement, crossThreadBubble);
    if (node.kind === 'history-fold-member') {
      const memberPadding =
        node.memberIndex === 0 && node.totalMembers === 1
          ? 'pt-0.5 pb-1.5'
          : node.memberIndex === 0
            ? 'pt-0.5 pb-[1px]'
            : node.memberIndex === node.totalMembers - 1
              ? 'pt-[1px] pb-1.5'
              : 'py-[1px]';
      return (
        <div
          data-block-id={node.member.id}
          data-turn-id={rowTurnId}
          data-turn-origin={nonUserTurn ? 'non-user' : undefined}
          data-timeline-lane={lane}
          data-fold-member=""
          data-fold-parent={node.foldId}
          className={`${ACTIVITY_GUTTER} ml-[8.5px] min-h-[26px] border-l border-hairline pl-[17.5px] ${memberPadding}`}
        >
          {renderNode(node.member, undefined, true)}
        </div>
      );
    }
    return (
      <div
        data-block-id={nodeKey(node)}
        data-turn-id={rowTurnId}
        data-turn-origin={nonUserTurn ? 'non-user' : undefined}
        data-timeline-lane={lane}
        className={lane === 'activity' ? ACTIVITY_GUTTER : undefined}
      >
        {executionBadge !== undefined ? <TurnExecutionBadge execution={executionBadge} /> : null}
        {renderNode(node)}
      </div>
    );
  },
  (prev, next) =>
    timelineNodesEqual(prev.node, next.node) &&
    prev.agentId === next.agentId &&
    prev.readOnly === next.readOnly &&
    prev.approvalShortcutHints === next.approvalShortcutHints &&
    prev.onRetryPending === next.onRetryPending &&
    rowAgentNamesEqual(prev.node, prev.agentNames, next.agentNames) &&
    rowSenderIdentitiesEqual(prev.node, prev.senderIdentities, next.senderIdentities) &&
    rowChildBlocksEqual(prev.node, prev.childBlocks, next.childBlocks, prev.forest, next.forest) &&
    rowForestEqual(prev.node, prev.forest, next.forest) &&
    prev.rowActions === next.rowActions &&
    rowLatestFinalAssistantEqual(prev.node, prev.latestFinalAssistantId, next.latestFinalAssistantId) &&
    rowLatestRegeneratableTargetEqual(prev.node, prev.latestRegeneratableTarget, next.latestRegeneratableTarget) &&
    prev.annotations === next.annotations &&
    prev.executionBadge === next.executionBadge &&
    rowStoppedTailTurnEqual(prev.node, prev.stoppedTailTurnId, next.stoppedTailTurnId) &&
    prev.superseded === next.superseded &&
    rowFailedTailTurnEqual(prev.node, prev.failedTailTurnId, next.failedTailTurnId) &&
    rowSubagentFormOverridesEqual(prev.node, prev.subagentFormOverrides, next.subagentFormOverrides) &&
    rowBlockOrderEqual(prev.node, prev.blockOrder, next.blockOrder) &&
    prev.onToggleSubagentForm === next.onToggleSubagentForm &&
    (prev.node.kind !== 'history-fold' || prev.openFolds.has(prev.node.id) === next.openFolds.has(next.node.id)) &&
    prev.foldIncomplete === next.foldIncomplete &&
    prev.gapReadStatus === next.gapReadStatus &&
    prev.onToggleFold === next.onToggleFold &&
    prev.onResolveApproval === next.onResolveApproval &&
    prev.onAnswerQuestion === next.onAnswerQuestion &&
    prev.onDismissQuestion === next.onDismissQuestion &&
    prev.onCancelQueued === next.onCancelQueued &&
    prev.onOpenAgent === next.onOpenAgent &&
    prev.onLocateDispatch === next.onLocateDispatch &&
    rowPromotedReplyEqual(prev.node, prev.promotedReplyIds, next.promotedReplyIds) &&
    rowForkableAssistantEqual(prev.node, prev.regeneratableAssistantIds, next.regeneratableAssistantIds) &&
    rowForkableAssistantEqual(prev.node, prev.forkableAssistantIds, next.forkableAssistantIds) &&
    prev.nonUserTurn === next.nonUserTurn &&
    prev.noticePlacement === next.noticePlacement &&
    prev.quietSettledErrors === next.quietSettledErrors &&
    prev.crossThreadBubble === next.crossThreadBubble,
);

const JUMP_TO_BOTTOM_SHOW_DELAY_MS = 150;

/**
 * Jump-to-bottom pill driven by the virtualizer's end state. Away from the
 * end it also says whether anything arrived below since the reader left: a
 * new last row, or a reply still being written. It only signals; moving the
 * reader stays their own click.
 */
function JumpToBottom({
  virtualizer,
  following,
  tailKey,
  streaming,
  failedTail,
  tailSlotElement,
  scopeKey,
  onJump,
}: {
  virtualizer: Virtualizer<HTMLDivElement, HTMLDivElement>;
  /** True while the follow FSM is actively pinned to the live end. */
  following: boolean;
  /** Key of the newest row; a different one means a row arrived. */
  tailKey: string;
  /** A reply or its reasoning is still streaming in. */
  streaming: boolean;
  /** True when the active tail row is an unresolved turn failure. */
  failedTail?: boolean;
  /** Measured tail slot element so we never float the pill on top of visible tail actions. */
  tailSlotElement?: HTMLDivElement | null;
  /** Session/agent scope key so switching visits resets pending show timers cleanly. */
  scopeKey: string;
  onJump: () => void;
}) {
  const { t, locale } = useI18n();
  // The newest row when the reader left the end, and whether anything has
  // arrived since. Kept here rather than in the transcript so the signal
  // costs the transcript no render of its own; it is dropped whenever the
  // reader is back at the end, whatever brought them there.
  const [away, setAway] = useState<{ tailKey: string; hasNew: boolean } | null>(null);
  const [shownScope, setShownScope] = useState<string | null>(null);
  const scrollEl = virtualizer.scrollElement;
  const atEnd = following || virtualizer.isAtEnd(tailSlotElement ? TIMELINE_BOTTOM_LANDING_PX : TRANSCRIPT_END_THRESHOLD);
  const tailVisibleInViewport = (() => {
    if (tailSlotElement === null || tailSlotElement === undefined || scrollEl === null) return false;
    const scrollRect = scrollEl.getBoundingClientRect();
    const tailRect = tailSlotElement.getBoundingClientRect();
    if (scrollRect.height <= 0 || tailRect.height <= 0) return false;
    return tailRect.bottom <= scrollRect.bottom && tailRect.bottom > scrollRect.top;
  })();
  // Show has 150ms hysteresis so transient detaches during open/settle never flash;
  // hide is always immediate (0ms) when following or tail becomes visible.
  const wantShow = !atEnd && !tailVisibleInViewport;
  useLayoutEffect(() => {
    if (!wantShow) {
      setShownScope(null);
      return;
    }
    const timer = setTimeout(() => {
      setShownScope(scopeKey);
    }, JUMP_TO_BOTTOM_SHOW_DELAY_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [wantShow, scopeKey]);
  if (atEnd) {
    if (away !== null) setAway(null);
    return null;
  }
  const hasNew = away === null ? streaming : away.hasNew || away.tailKey !== tailKey || streaming;
  if (away === null) setAway({ tailKey, hasNew });
  else if (hasNew !== away.hasNew) setAway({ tailKey: away.tailKey, hasNew });
  // Never float "Jump to latest" directly on top of an already-visible TurnTailLine,
  // and wait for the 150ms show hysteresis before painting.
  if (!wantShow || shownScope !== scopeKey) {
    return null;
  }
  const showFailedCue = failedTail === true && !streaming;
  return (
    <button
      type="button"
      data-jump-to-latest
      data-jump-has-new={hasNew || undefined}
      data-jump-failed={showFailedCue || undefined}
      aria-label={hasNew ? t('transcript.jumpToLatestNew') : undefined}
      onClick={onJump}
      className="absolute bottom-3.5 left-1/2 z-10 flex min-h-8 -translate-x-1/2 pointer-coarse:min-h-11 items-center gap-1.5 rounded-full border border-hairline bg-panel/95 px-3 text-[12px] font-normal text-ink-soft shadow-[0_2px_6px_rgb(var(--kiki-shadow-ink)/.08),0_10px_24px_-12px_rgb(var(--kiki-shadow-ink)/.22)] backdrop-blur-sm transition-colors duration-[var(--kiki-motion-quick)] hover:border-hairline-strong hover:text-ink"
    >
      {showFailedCue ? (
        <>
          <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-danger" />
          <span>{locale === 'zh' ? '本轮失败' : t('notice.turnFailed')}</span>
          <Icon name="arrowDown" size={12} />
        </>
      ) : (
        <>
          <Icon name="arrowDown" size={12} /> {t('transcript.jumpToLatest')}
          {/* Breathing means "working" everywhere else in the app (motion.css),
              so the dot breathes only while a reply is still streaming; content
              that already arrived is marked by a still dot. */}
          {hasNew ? <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full bg-ink-soft ${streaming ? 'status-dot-busy' : ''}`} /> : null}
        </>
      )}
    </button>
  );
}

/**
 * One row's own preview read. A turn's step-structure read is not reported
 * here: it now runs on its own for every incomplete turn in the window, and
 * its state is said once, at the turn's tail (`TurnStepsContinuation`), not
 * above each of the turn's rows.
 */
function TurnPreviewLease({ agentId, turnId }: { agentId: string; turnId: string }) {
  const controller = useTranscriptController();
  useEffect(() => controller?.retainHistoryPreview(agentId, turnId), [controller, agentId, turnId]);
  return null;
}

function RefreshingStatusLine() {
  const { t } = useI18n();
  return (
    <div
      role="status"
      aria-live="polite"
      data-transcript-refreshing
      className="anim-enter flex min-h-6 items-center gap-2 text-[12px] text-ink-faint"
    >
      <span aria-hidden className="status-dot-busy h-1.5 w-1.5 rounded-full bg-ink-soft" />
      <span>{t('transcript.catchingUp')}</span>
    </div>
  );
}

/**
 * The older-history wait. There is no timeout: it lasts until the page lands,
 * the read fails, or the history runs out. So past a few seconds it says how
 * long it has waited and, when the wait is the reader's own scroll, offers to
 * stop it. Its owner restarts it whenever a page lands, so the clock measures
 * the page being waited for, not the whole run.
 */
function OlderLoadingStatus({ onCancel }: { onCancel?: () => void }) {
  const { t } = useI18n();
  const [startedAt] = useState(Date.now);
  const [long, setLong] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => { setLong(true); }, OLDER_WAIT_NOTICE_MS);
    return () => { clearTimeout(timer); };
  }, []);
  const formatElapsed = useCallback(
    (elapsedMs: number) => t('transcript.loadingEarlierElapsed', { seconds: Math.floor(elapsedMs / 1000) }),
    [t],
  );
  return (
    <div role="status" aria-live="polite" data-top-edge="loading" className="flex items-center justify-center gap-2 text-[12px] text-ink-soft">
      <span className="status-dot-busy h-1.5 w-1.5 rounded-full bg-ink-soft" />
      {long ? (
        <ElapsedClock startedAt={startedAt} format={formatElapsed} className="tabular-nums" />
      ) : (
        t('transcript.loadingEarlier')
      )}
      {long && onCancel !== undefined ? (
        <button
          type="button"
          data-older-load-cancel
          onClick={onCancel}
          className="min-h-7 shrink-0 whitespace-nowrap rounded-full border border-hairline px-2.5 font-normal text-ink-soft transition-colors hover:border-hairline-strong hover:text-ink"
        >
          {t('common.cancel')}
        </button>
      ) : null}
    </div>
  );
}

function TopEdge({ state, onLoadOlder, onCancel, reserveFeedback = false }: {
  state: TopEdgeViewState;
  onLoadOlder: (signal?: AbortSignal) => Promise<boolean>;
  /** Stops the reader's own older-history run; undefined when the wait is not theirs to stop. */
  onCancel?: () => void;
  reserveFeedback?: boolean;
}) {
  const { t } = useI18n();
  if (reserveFeedback && (state.loadingOlder || state.olderError !== undefined)) return (
    <button type="button" disabled aria-hidden="true" data-history-edge-placeholder
      className="invisible mx-auto block rounded-full border border-hairline px-3 py-1 text-[12px] font-normal">
      {t('transcript.loadEarlier')}
    </button>
  );
  if (state.historyCoverageKind === 'unknown' && !state.hasMoreHistory && !state.loadingOlder && state.olderError === undefined) {
    return (
      <div role="status" data-top-edge="unverified" className="flex items-center justify-center gap-1.5 pb-1 font-sans text-[12px] leading-[16px] font-normal text-ink-faint">
        <Icon name="partial" size={12} />
        <span>{t('transcript.historyPartial')}</span>
      </div>
    );
  }

  // Keyed by the oldest loaded block: a page that lands changes it (a live
  // reply arriving at the other end does not), restarting the wait's clock.
  if (state.loadingOlder) return <OlderLoadingStatus key={state.firstBlockId} onCancel={onCancel} />;
  if (state.olderError !== undefined) {
    return (
      <div role="alert" data-top-edge="error" className="flex flex-col items-center justify-center gap-1.5 text-center">
        <p className="text-[12px] text-danger">{t('transcript.olderFailed')}</p>
        <p className="max-w-[360px] font-mono text-[11px] text-danger/80">{state.olderError}</p>
        <button
          type="button"
          onClick={() => { void onLoadOlder(); }}
          className="rounded-full border border-hairline px-2 py-0.5 text-[11px] font-normal text-ink-soft transition-colors hover:border-hairline-strong hover:text-ink"
        >
          {t('transcript.retryEarlier')}
        </button>
      </div>
    );
  }
  if (!state.hasMoreHistory && state.fetchedOlder && !state.topAlreadyEpoch) {
    return (
      <TimelineDivider attrs={{ role: 'status', 'data-top-edge': 'beginning' }}>
        {t('transcript.beginning')}
      </TimelineDivider>
    );
  }
  if (state.hasMoreHistory) {
    return (
      <button
        type="button"
        data-mobile-load-older=""
        onClick={() => { void onLoadOlder(); }}
        className="mx-auto block min-h-9 rounded-full border border-hairline px-3.5 py-1.5 text-[12px] font-normal text-ink-soft transition-colors hover:border-hairline-strong hover:text-ink pointer-coarse:min-h-11"
      >
        {t('transcript.loadEarlier')}
      </button>
    );
  }
  return null;
}

/** The running clock appears only once the wait is visibly long. */
const TURN_CLOCK_AFTER_MS = 15_000;

/**
 * Turn-level running signal (deepseek-harness's TurnStatus, MIT): a
 * status line for the gaps where no token is streaming (first-token wait,
 * tool execution between steps), with a cumulative clock once the turn has
 * run ≥15s. The clock anchors ONLY to the live `turn.started` frame — when
 * no real start is known (e.g. a mid-turn reload whose snapshot carries no
 * running-turn timestamp) the line still names the wait but shows no clock
 * rather than timing from an arbitrary mount point.
 */
const TurnStatusLine = memo(function TurnStatusLine({
  startedAt,
  retry,
}: {
  startedAt: number | undefined;
  retry?: TurnRetryInfo;
}) {
  const { t, time } = useI18n();
  const formatTurnElapsed = useCallback(
    (elapsedMs: number) => (elapsedMs >= TURN_CLOCK_AFTER_MS ? formatWorkingDuration(elapsedMs, t) : ''),
    [t],
  );
  // A provider retry names the wait: cause + attempt counter + backoff delay,
  // in warn tone, so a failing relay reads as such instead of a stuck tool.
  const retryText =
    retry === undefined
      ? undefined
      : t('transcript.turnRetrying', {
          cause: retry.statusCode !== undefined ? String(retry.statusCode) : (retry.errorName ?? '?'),
          attempt: String(retry.failedAttempt),
          max: String(retry.maxAttempts),
          delay: time.formatDuration(retry.delayMs),
        });
  return (
    <div
      role="status"
      aria-live="polite"
      data-turn-status
      className={`anim-enter flex min-h-6 items-center gap-2 text-[13px] ${retryText === undefined ? 'text-ink-faint' : 'text-amber-ink'}`}
    >
      <span className={`status-dot-busy h-1.5 w-1.5 rounded-full ${retryText === undefined ? 'bg-ink-soft' : 'bg-amber-ink'}`} />
      <span>{retryText ?? t('transcript.turnWorking')}</span>
      {startedAt !== undefined ? (
        <ElapsedClock
          startedAt={startedAt}
          format={formatTurnElapsed}
          aria-hidden
          className="text-[12px] tabular-nums text-ink-faint empty:hidden"
        />
      ) : null}
    </div>
  );
});

export { TurnExecutionBadge };

export const TurnTailLine = memo(function TurnTailLine({
  tail,
  gap: replyGap,
  onResume,
  resumeDisabled = false,
  resumeIsRecovery = false,
  recoveringInterruption = false,
  onRetry,
  retryDisabled = false,
  onContinueFailed,
  onRetryFailed,
  failedHasWork,
  errorOpen,
  onToggleErrorOpen,
}: {
  tail: TurnTailInfo;
  gap?: TurnReplyGap;
  onResume?: () => void;
  resumeDisabled?: boolean;
  resumeIsRecovery?: boolean;
  recoveringInterruption?: boolean;
  onRetry?: () => void;
  retryDisabled?: boolean;
  onContinueFailed?: () => void;
  onRetryFailed?: () => void;
  failedHasWork?: boolean;
  errorOpen?: boolean;
  onToggleErrorOpen?: () => void;
}) {
  return (
    <TurnTailSurface
      agentId="main"
      tail={tail}
      gap={replyGap}
      footnoteAttachedInline={false}
      failedHasWork={failedHasWork}
      hasOriginalRetry={onRetryFailed !== undefined}
      hasDraftRestore={onRetry !== undefined}
      retryDisabled={retryDisabled}
      resumeDisabled={resumeDisabled}
      recoveringInterruption={recoveringInterruption}
      onContinueFailed={onContinueFailed}
      onRetryFailed={onRetryFailed === undefined ? undefined : () => { onRetryFailed(); }}
      onRestoreDraft={onRetry}
      onResumeStopped={resumeIsRecovery ? undefined : onResume}
      onRecoverInterruption={resumeIsRecovery ? onResume : undefined}
      errorOpen={errorOpen}
      onToggleErrorOpen={onToggleErrorOpen}
    />
  );
});

export function TranscriptLoading({ rootRef }: { rootRef?: React.Ref<HTMLDivElement> } = {}) {
  const { t } = useI18n();
  const [startedAt] = useState(Date.now);
  const now = useSharedSecondClock(true);
  const elapsedSeconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  return (
    <div ref={rootRef} data-transcript-loading role="status" aria-live="polite" className="flex flex-1 items-center justify-center gap-2 text-[12px] text-ink-faint">
      <span aria-hidden="true" className="status-dot-busy h-1 w-1 rounded-full bg-ink-faint" />
      <span>{elapsedSeconds >= 3
        ? t('transcript.openingElapsed', { seconds: elapsedSeconds })
        : t('transcript.opening')}</span>
    </div>
  );
}

function TranscriptAnnotationPopover({
  state,
  store,
  onSaveDraft,
  onRemoveDraft,
  onClose,
}: {
  readonly state: AnnotationPopoverOpen;
  readonly store: TranscriptAnnotationTargetStore;
  readonly onSaveDraft?: (id: string, comment: string) => void;
  readonly onRemoveDraft?: (id: string) => void;
  readonly onClose: () => void;
}) {
  const openAnnotation = useTranscriptAnnotationById(state.annotationId);
  useEffect(() => {
    if (openAnnotation === undefined) onClose();
  }, [openAnnotation, onClose]);
  if (openAnnotation === undefined) return null;
  return (
    <AnnotationPopover
      state={state}
      annotation={openAnnotation}
      onSave={(id, comment) => {
        if (store.isDraftAnnotation(id)) onSaveDraft?.(id, comment);
        else writeAnnotationOverride(id, { ...getAnnotationOverride(id), comment });
        onClose();
      }}
      onRemove={(id) => {
        if (store.isDraftAnnotation(id)) onRemoveDraft?.(id);
        else writeAnnotationOverride(id, { ...getAnnotationOverride(id), deleted: true });
        onClose();
      }}
      onClose={onClose}
    />
  );
}

export interface TranscriptProps {
  state: SessionViewState;
  agentId?: string;
  /**
   * Keep queued user prompts on the timeline (with a queued line) instead of
   * leaving them to a separate queue strip.
   */
  showQueuedPrompts?: boolean;
  /** `message`: only delivered speech, your cards and one-line activity summaries. */
  view?: TimelineView;
  /**
   * False while the timeline sits in a hidden tab or collapsed panel: its
   * presentation snapshot and viewport anchor are frozen (zero streaming
   * projection/Markdown/virtualizer work while hidden), and showing it again
   * immediately flushes to live state and restores the reader's place.
   */
  visible?: boolean;
  /**
   * Whether this window can still vouch for the session's live work facts.
   * Undefined (or true) trusts them; false keeps unknown facts unknown.
   */
  connected?: boolean;
  onLoadOlder: (signal?: AbortSignal) => Promise<boolean>;
  onResolveApproval: SessionController['resolveApproval'];
  onAnswerQuestion: (questionId: string, answers: Record<string, QuestionAnswer>) => Promise<void>;
  onDismissQuestion: (questionId: string) => Promise<void>;
  onCancelQueued?: (promptId: string) => void;
  onRetryPending?: (promptId: string) => void;
  onRetryLoad?: () => void;
  readOnly?: boolean;
  forest?: AgentForest;
  onOpenAgent?: (agentId: string) => void;
  rowActions?: TranscriptRowActions;
  offshootsByBlockId?: ReadonlyMap<string, readonly TimelineOffshootItem[]>;
  onOpenForkSession?: (sessionId: string) => void;
  onOpenBranchAgent?: (agentId: string) => void;
  /**
   * Composer draft annotations: while the draft quotes part of a message, the
   * quoted range is marked in the timeline and the popover edits the draft
   * annotation itself. Sent notes also remain marked on their source.
   */
  draftAnnotations?: readonly TimelineAnnotation[];
  /** Scoped draft annotation store so draft edits bypass full Transcript re-renders. */
  draftAnnotationStore?: ConversationAnnotationStore;
  onSaveDraftAnnotation?: (id: string, comment: string) => void;
  onRemoveDraftAnnotation?: (id: string) => void;
  /** 1-click Continue when a failed turn already completed partial tool/subagent steps. */
  onContinueFailedTurn?: () => void;
  /** 1-click Retry/regenerate for a failed turn. */
  onRetryFailedTurn?: (failedUserBlock: UserBlock | undefined) => void;
  /** 1-click inline recovery for an unresolved `compaction.failed` notice. */
  onRetryCompaction?: (strategy: 'summarize' | 'relay') => void;
  /** Session-level persisted restart interruption summary, when present. */
  interruptedWork?: SessionInterruptedWork;
  /** 1-click lossless restart recovery via `POST /sessions/:id/recover`. */
  onRecoverInterruption?: () => void;
  recoveringInterruption?: boolean;
  /** Suppress queue-only TurnTailSurface recovery callout when the composer dock RecoveryHoldBar owns it. */
  suppressQueueOnlyRecovery?: boolean;
  modelCatalog?: readonly CatalogModelLike[];
  modelCatalogScope?: string;
  externalExecutor?: boolean;
  onOpenModelPicker?: () => void;
  onOpenProviderSettings?: () => void;
  onCompactContext?: () => void;
}

/**
 * Paseo-style hidden-tab stream pause comparator: while a transcript stays
 * hidden (`visible === false`) for the same `(sessionId, agentId, view)`, skip
 * all intermediate streaming re-renders (`0` row projections, `0` Markdown
 * parses, `0` virtualizer updates). When `visible` is `true` (default), uses
 * standard shallow prop equality with zero extra renders or latency.
 */
function areTranscriptOuterPropsEqual(prev: TranscriptProps, next: TranscriptProps): boolean {
  if (
    prev.visible === false &&
    next.visible === false &&
    prev.state.sessionId === next.state.sessionId &&
    (prev.agentId ?? 'main') === (next.agentId ?? 'main') &&
    (prev.view ?? 'process') === (next.view ?? 'process')
  ) {
    return true;
  }
  const prevKeys = Object.keys(prev) as (keyof TranscriptProps)[];
  const nextKeys = Object.keys(next) as (keyof TranscriptProps)[];
  if (prevKeys.length !== nextKeys.length) return false;
  for (const key of prevKeys) {
    if (!Object.is(prev[key], next[key])) return false;
  }
  return true;
}

export const Transcript = memo(function Transcript(props: TranscriptProps) {
  const visible = props.visible ?? true;
  const identityKey = `${props.state.sessionId}\0${props.agentId ?? 'main'}\0${props.view ?? 'process'}`;
  const frozenRef = useRef<{
    readonly key: string;
    readonly state: SessionViewState;
    readonly forest: AgentForest | undefined;
  } | null>(null);
  let presentedState = props.state;
  let presentedForest = props.forest;
  if (visible) {
    frozenRef.current = { key: identityKey, state: props.state, forest: props.forest };
  } else if (frozenRef.current !== null && frozenRef.current.key === identityKey) {
    presentedState = frozenRef.current.state;
    presentedForest = frozenRef.current.forest;
  } else {
    frozenRef.current = { key: identityKey, state: props.state, forest: props.forest };
  }
  return (
    <TranscriptBody
      {...props}
      state={presentedState}
      forest={presentedForest}
      visible={visible}
    />
  );
}, areTranscriptOuterPropsEqual);

const TranscriptBody = memo(function TranscriptBody({
  state,
  agentId = 'main',
  onLoadOlder,
  onResolveApproval,
  onAnswerQuestion,
  onDismissQuestion,
  onCancelQueued,
  onRetryPending,
  onRetryLoad,
  readOnly = false,
  forest,
  onOpenAgent,
  rowActions,
  offshootsByBlockId,
  onOpenForkSession,
  onOpenBranchAgent,
  visible = true,
  connected,
  view = 'process',
  draftAnnotations,
  draftAnnotationStore,
  onSaveDraftAnnotation,
  onRemoveDraftAnnotation,
  showQueuedPrompts = false,
  onContinueFailedTurn,
  onRetryFailedTurn,
  onRetryCompaction,
  interruptedWork,
  onRecoverInterruption,
  recoveringInterruption = false,
  suppressQueueOnlyRecovery = false,
  modelCatalog,
  modelCatalogScope,
  externalExecutor = false,
  onOpenModelPicker,
  onOpenProviderSettings,
  onCompactContext,
}: TranscriptProps) {
  const { t } = useI18n();
  const embedMode = useEmbedMode();
  const controller = useTranscriptController();
  const connection = useOptionalConnection();
  const sessionCacheKey = state.sessionId === ''
    ? null
    : transcriptSessionCacheKey(connection?.scopeId, state.sessionId, agentId, view);
  const sessionCacheKeyRef = useRef(sessionCacheKey);
  sessionCacheKeyRef.current = sessionCacheKey;
  const [initialCacheHydration] = useState<{
    readonly key: string | null;
    readonly entry: TranscriptSessionCacheEntry | undefined;
  }>(() => ({
    key: sessionCacheKey,
    entry: sessionCacheKey === null ? undefined : getTranscriptSessionCache(sessionCacheKey),
  }));
  const stateRef = useRef(state);
  stateRef.current = state;
  const readSeekStructure = useCallback(async (signal: AbortSignal): Promise<boolean | undefined> => {
    const ref = stateRef.current.contentRefs?.findLast((candidate) => candidate.source.kind === 'turn' &&
      candidate.path[0] === 'steps' && (candidate.path.length === 1 || candidate.path.length === 3 && candidate.path[2] === 'frames'));
    if (ref === undefined || controller === undefined) return undefined;
    const key = JSON.stringify(ref);
    const lease = controller.beginContentRead(agentId, ref.source, ['steps']);
    try {
      while (stateRef.current.contentRefs?.some((candidate) => JSON.stringify(candidate) === key)) {
        if (signal.aborted || stateRef.current.detailLoads[`content:${key}`]?.status === 'error') return false;
        await new Promise<void>((resolve) => { requestAnimationFrame(() => { resolve(); }); });
      }
      return !signal.aborted;
    } finally { lease.release(); }
  }, [controller, agentId]);
  // Once a session/agent transcript has mounted ready state, keep [data-transcript-scroll]
  // permanently mounted across transient cold->live sends or resyncs (where `state.loaded`,
  // `state.transcriptReady`, or `state.blocks` momentarily flicker) so the screen never
  // unmounts into <TranscriptLoading /> or <Wordmark /> and never drops scroll offset to 0.
  const readyTranscriptKeyRef = useRef<string | null>(null);
  const lastNonEmptyBlocksRef = useRef<{ key: string; blocks: readonly Block[] } | null>(null);
  const transcriptIdentityKey = `${state.sessionId}\0${agentId}`;
  if (state.loaded && state.transcriptReady && !(state.refreshing === true && state.blocks.length === 0 && !state.busy)) {
    readyTranscriptKeyRef.current = transcriptIdentityKey;
  }
  if (state.blocks.length > 0) {
    lastNonEmptyBlocksRef.current = { key: transcriptIdentityKey, blocks: state.blocks };
  }
  const hasPriorReadyTranscript = readyTranscriptKeyRef.current === transcriptIdentityKey;
  const loaded = (state.loaded && state.transcriptReady) || hasPriorReadyTranscript;
  const blocks =
    hasPriorReadyTranscript
    && (!state.loaded || !state.transcriptReady)
    && state.blocks.length === 0
    && lastNonEmptyBlocksRef.current?.key === transcriptIdentityKey
      ? lastNonEmptyBlocksRef.current.blocks
      : state.blocks;
  const loadError = state.loadError ?? (!loaded && state.resyncFailed ? state.resyncError?.message : undefined);
  const sessionIdForLocate = state.sessionId === '' ? undefined : state.sessionId;
  const activeDraftKey = useActiveDraftKey(sessionIdForLocate, agentId);
  const retryDraftKey = activeDraftKey ?? sessionIdForLocate;
  // Failed / aborted prompts: send again puts the text back in the active
  // workspace's composer (main session, subagent, or branch) without rewriting
  // or re-running behind the reader's back; an earlier one is reached through
  // the one locate entry point.
  const promptOutcomeActions = useMemo<PromptOutcomeActions>(() => {
    if (readOnly || sessionIdForLocate === undefined) return {};
    return {
      disabled: rowActions?.disabled === true,
      onRetry: retryDraftKey === undefined ? undefined : (text) => { appendToDraft(retryDraftKey, text); },
      onLocate: (userMessageId) => {
        void locateInTimeline({ kind: 'block', blockId: `user-${userMessageId}` }, { sessionId: sessionIdForLocate, agentId });
      },
    };
  }, [readOnly, sessionIdForLocate, retryDraftKey, rowActions?.disabled, agentId]);
  // "link" on a message row copies the same `?block=` deep link this
  // session's route resolves through locateInTimeline.
  const messageLink = useMemo(
    () => (sessionIdForLocate === undefined
      ? undefined
      : (blockId: string) => messageLinkHref(sessionIdForLocate, agentId, blockId, connection?.scopeId)),
    [sessionIdForLocate, agentId, connection?.scopeId],
  );
  // Main and writable native branches list parked prompts in the composer;
  // a timeline without that strip (workers or read-only views) keeps
  // them in place, marked as queued.
  const effectiveShowQueuedPrompts = showQueuedPrompts || readOnly;
  const queuedPromptIds = state.queuedPromptIds;
  const timelineBlocks = useMemo(() => {
    const deduped = dedupeBoundaryUserBlocks(blocks);
    if (effectiveShowQueuedPrompts) return queuedPromptsLast(deduped);
    const queuedIds = queuedPromptIds.length > 0 ? new Set(queuedPromptIds) : undefined;
    return deduped.filter((block) => {
      if (block.kind !== 'user') return true;
      if (block.promptStatus === 'queued') return false;
      if (
        queuedIds !== undefined &&
        block.promptId !== undefined &&
        queuedIds.has(block.promptId) &&
        block.turnId === undefined &&
        block.steerStatus === undefined &&
        block.promptStatus !== 'blocked' &&
        block.promptOutcome === undefined &&
        !block.id.startsWith('admission-')
      ) {
        return false;
      }
      return true;
    });
  }, [blocks, effectiveShowQueuedPrompts, queuedPromptIds]);
  const annotationStoreRef = useRef<TranscriptAnnotationTargetStore | null>(null);
  if (annotationStoreRef.current === null) {
    annotationStoreRef.current = new TranscriptAnnotationTargetStore();
  }
  const annotationStore = annotationStoreRef.current;
  annotationStore.syncInputs(blocks, timelineBlocks, draftAnnotationStore, draftAnnotations);
  useLayoutEffect(() => {
    annotationStore.flushPendingNotifications();
  });
  useEffect(
    () => annotationStore.bindSubscriptions(draftAnnotationStore),
    [annotationStore, draftAnnotationStore],
  );
  const [annotationPopover, setAnnotationPopover] = useState<AnnotationPopoverOpen | null>(null);
  const closeAnnotationPopover = useCallback(() => { setAnnotationPopover(null); }, []);
  const openAnnotationMark = useCallback((mark: HTMLElement) => {
    const annotationId = mark.dataset['annotationRef'];
    if (annotationId === undefined) return;
    const rect = mark.getBoundingClientRect();
    setAnnotationPopover({
      annotationId,
      anchor: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
    });
  }, []);
  const handleAnnotationClick = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (!(event.target instanceof Element)) return;
    const mark = event.target.closest<HTMLElement>('[data-annotation-ref]');
    if (mark === null || !event.currentTarget.contains(mark)) return;
    event.preventDefault();
    event.stopPropagation();
    openAnnotationMark(mark);
  }, [openAnnotationMark]);
  const handleAnnotationKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    if (!(event.target instanceof HTMLElement) || !event.target.matches('[data-annotation-ref]')) return;
    event.preventDefault();
    event.stopPropagation();
    openAnnotationMark(event.target);
  }, [openAnnotationMark]);
  const handleAnnotationScroll = useCallback((event: ReactUIEvent<HTMLDivElement>) => {
    if (annotationPopover === null) return;
    const transcript = event.currentTarget;
    setAnnotationPopover((current) => {
      if (current === null) return null;
      const mark = [...transcript.querySelectorAll<HTMLElement>('[data-annotation-ref]')].find(
        (candidate) => candidate.dataset['annotationRef'] === current.annotationId,
      );
      if (mark === undefined) return null;
      const rect = mark.getBoundingClientRect();
      const anchor = { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
      return current.anchor.left === anchor.left &&
        current.anchor.top === anchor.top &&
        current.anchor.right === anchor.right &&
        current.anchor.bottom === anchor.bottom
        ? current
        : { ...current, anchor };
    });
  }, [annotationPopover]);
  // Timeline display preferences are app-global chrome (Settings' Timeline card
  // writes them), so the transcript reacts immediately via its pub/sub snapshot.
  const desktopSettings = useSyncExternalStore(
    subscribeSettings,
    settingsSnapshot,
    settingsServerSnapshot,
  );
  const {
    foldSteps,
    timelineCrossThread,
    timelineRoomMessage,
    timelineMidTurnProse,
    timelineSettledErrors,
    timelineExpandActiveSteps,
  } = desktopSettings;
  const quietSettledErrors = timelineSettledErrors === 'quiet';
  const crossThreadBubble = timelineCrossThread === 'bubble';
  const [openFolds, setOpenFolds] = useState<ReadonlySet<string>>(
    () => new Set(initialCacheHydration.entry?.openFolds ?? []),
  );
  const [cardForms, setCardForms] = useState<ReadonlyMap<string, SubagentCardForm>>(
    () => new Map(initialCacheHydration.entry?.cardForms ?? []),
  );
  // While `!loaded`, `state.transcriptResetVersion` is still the initial pre-load
  // placeholder (0) before the first snapshot/reset arrives. Seed cached heights
  // optimistically when `!loaded`, then validate `transcriptResetVersion` and
  // actual viewport width synchronously once `loaded === true` before first paint.
  const initialMeasurementsValid =
    initialCacheHydration.entry !== undefined &&
    initialCacheHydration.entry.measurementsByKey.size > 0 &&
    (!loaded || isTranscriptMeasurementCacheValid(
      initialCacheHydration.entry,
      undefined,
      state.transcriptResetVersion,
    ));
  const [initialMeasurementsCache] = useState(() =>
    initialMeasurementsValid
      ? buildInitialMeasurementsCache(initialCacheHydration.entry?.measurementsByKey)
      : [],
  );
  const activeCachedMeasurementsRef = useRef(
    initialMeasurementsValid ? (initialCacheHydration.entry?.measurementsByKey ?? null) : null,
  );
  const seededCacheMetaRef = useRef(
    initialMeasurementsValid && initialCacheHydration.key !== null && initialCacheHydration.entry !== undefined
      ? {
          key: initialCacheHydration.key,
          viewportWidth: initialCacheHydration.entry.viewportWidth,
          transcriptResetVersion: initialCacheHydration.entry.transcriptResetVersion,
        }
      : null,
  );
  const pendingCacheAnchorRef = useRef(
    initialCacheHydration.entry !== undefined && !initialCacheHydration.entry.scrollAnchor.atEnd
      ? initialCacheHydration.entry.scrollAnchor
      : null,
  );
  const viewportWidthRef = useRef(
    initialCacheHydration.entry !== undefined && initialCacheHydration.entry.viewportWidth > 0
      ? initialCacheHydration.entry.viewportWidth
      : DEFAULT_TRANSCRIPT_VIEWPORT_WIDTH,
  );
  const lastLaidOutViewportWidthRef = useRef(initialCacheHydration.entry?.viewportWidth ?? 0);
  const lastLaidOutScrollTopRef = useRef(initialCacheHydration.entry?.scrollAnchor.scrollTop);
  const inPlaceCacheSwapRef = useRef<{
    readonly key: string | null;
    readonly measurementsByKey: ReadonlyMap<string, number> | null;
  } | null>(null);
  const [hydratedCacheKey, setHydratedCacheKey] = useState(sessionCacheKey);
  if (hydratedCacheKey !== sessionCacheKey) {
    setHydratedCacheKey(sessionCacheKey);
    const nextEntry = sessionCacheKey === null ? undefined : getTranscriptSessionCache(sessionCacheKey);
    setOpenFolds(new Set(nextEntry?.openFolds ?? []));
    setCardForms(new Map(nextEntry?.cardForms ?? []));
    const knownWidth = lastLaidOutViewportWidthRef.current > 0 ? lastLaidOutViewportWidthRef.current : undefined;
    const nextValid = isTranscriptMeasurementCacheValid(nextEntry, knownWidth, state.transcriptResetVersion);
    activeCachedMeasurementsRef.current = nextValid ? (nextEntry?.measurementsByKey ?? null) : null;
    seededCacheMetaRef.current =
      nextValid && sessionCacheKey !== null && nextEntry !== undefined
        ? {
            key: sessionCacheKey,
            viewportWidth: nextEntry.viewportWidth,
            transcriptResetVersion: nextEntry.transcriptResetVersion,
          }
        : null;
    pendingCacheAnchorRef.current =
      nextEntry !== undefined && !nextEntry.scrollAnchor.atEnd ? nextEntry.scrollAnchor : null;
    inPlaceCacheSwapRef.current = {
      key: sessionCacheKey,
      measurementsByKey: nextValid ? (nextEntry?.measurementsByKey ?? null) : null,
    };
  }
  const handleToggleFold = useCallback((foldId: string) => {
    setOpenFolds((previous) => {
      const next = new Set(previous);
      if (next.has(foldId)) next.delete(foldId);
      else next.add(foldId);
      return next;
    });
  }, []);
  const messageContext = useMessageViewContext();
  const mediaPreview = useMediaPreview();
  const registerAgentBlocks = mediaPreview?.registerAgentBlocks;
  const galleryBlocksOwner = useMemo(() => ({}), []);
  useLayoutEffect(() => {
    if (registerAgentBlocks === undefined) return;
    registerAgentBlocks(agentId, galleryBlocksOwner, state.blocks);
  }, [registerAgentBlocks, agentId, galleryBlocksOwner, state.blocks]);
  useLayoutEffect(() => {
    if (registerAgentBlocks === undefined) return;
    return () => {
      registerAgentBlocks(agentId, galleryBlocksOwner, undefined);
    };
  }, [registerAgentBlocks, agentId, galleryBlocksOwner]);
  const phoneMode = usePhoneMode();
  const placement = useInteractionPlacement();
  const {
    stableForest,
    turnBusy,
    stoppedTailTurnId,
    failedTailTurnId,
    nonUserTurns,
    baseProcessNodes,
    baseMessageNodes,
    mergedPendingLeadId,
    expandedTurnIds,
    closedFoldTurns,
    effectiveOpenFolds,
    promotedReplyIds,
    blockById,
    presence,
    childBlocks,
    agentNames,
    senderIdentities,
    blockOrder,
    hasUnresolvedApproval,
    streamingNow,
    showTurnStatus,
    latestFinalAssistantId,
    latestRegeneratableTarget,
    regeneratableAssistantIds,
    forkableAssistantIds,
    executionBadges,
    virtualNodes,
    virtualNodeKeys,
    lastWorkOrReplyVirtualIndex,
    nodeIndexes,
    lastKey,
    incompleteTurnCandidates,
    turnsWithUserBlock,
    failedTurnUserBlock,
    failedTurnHasWork,
    failedTailText,
    replyGap,
    gapTailText,
    latestUnresolvedCompactionFailureId,
    noticePlacementContext,
    knownAgentIds,
    invocationTools,
  } = useTimelineRows({
    state,
    blocks,
    timelineBlocks,
    agentId,
    view,
    readOnly,
    connected,
    foldSteps,
    timelineCrossThread,
    timelineRoomMessage,
    timelineMidTurnProse,
    timelineExpandActiveSteps,
    forest,
    phoneMode,
    placementInTray: placement.inTray,
    personaName: messageContext.persona?.name,
    internalProse: messageContext.internalProse,
    openFolds,
    setOpenFolds,
    onRetryCompaction,
  });
  // Snapshot of the last committed render's cache metadata, updated strictly in
  // `useLayoutEffect` so `useInsertionEffect` cleanup on unmount, hide, or
  // in-place cache-key swap always persists the outgoing render's exact state.
  const committedCacheStateRef = useRef<{
    readonly key: string | null;
    readonly loaded: boolean;
    readonly loadError: string | undefined;
    readonly readingRestoreFailed: string | null;
    readonly resetVersion: number;
    readonly openFolds: ReadonlySet<string>;
    readonly cardForms: ReadonlyMap<string, SubagentCardForm>;
    readonly virtualNodes: readonly TranscriptVirtualNode[];
  }>({
    key: sessionCacheKey,
    loaded: false,
    loadError: undefined,
    readingRestoreFailed: null,
    resetVersion: state.transcriptResetVersion,
    openFolds: effectiveOpenFolds,
    cardForms,
    virtualNodes,
  });
  const effectiveOpenFoldsRef = useRef(effectiveOpenFolds);
  effectiveOpenFoldsRef.current = effectiveOpenFolds;
  const cardFormsRef = useRef(cardForms);
  cardFormsRef.current = cardForms;
  // Nested agents settled at first sight fold for this view only; the store
  // lives as long as this Transcript (keyed per session and agent).
  const nestedFolds = useMemo(() => new NestedFoldStore(), [state.sessionId, agentId, visible]);
  if (visible) {
    for (const node of Object.values(stableForest?.byId ?? {})) nestedFolds.see(node.agentId, node.status);
    for (const block of blocks) {
      if (block.kind === 'subagent') nestedFolds.see(block.subagentId, stableForest?.byId[block.subagentId]?.status ?? block.status);
    }
  }
  const invocationContext = useMemo(() => ({ callerAgentId: agentId, tools: invocationTools, hasMore: state.hasMoreHistory, loadOlder: onLoadOlder }), [agentId, invocationTools, state.hasMoreHistory, onLoadOlder]);
  // Agent-reference chips read the same task list the delegation cards use,
  // and open a child through the same entry. Read-only surfaces keep the
  // status read but no jump (onOpenAgent stays undefined there).
  const agentRefResolution = useMemo(() => ({ tasks: state.tasks, onOpenAgent }), [state.tasks, onOpenAgent]);
  const handleToggleSubagentForm = useCallback((agentId: string, form: SubagentCardForm) => {
    setCardForms((previous) => {
      const next = new Map(previous);
      next.set(agentId, form);
      return next;
    });
  }, []);
  const noticePlacementValue = useMemo(
    () => ({
      placement: noticePlacementContext,
      blocks,
      onOpenAgent,
      knownAgentIds,
    }),
    [noticePlacementContext, blocks, onOpenAgent, knownAgentIds],
  );
  const compactionRecoveryValue = useMemo(
    () => ({
      latestFailedNoticeId: latestUnresolvedCompactionFailureId,
      onRetryCompaction: readOnly || state.busy ? undefined : onRetryCompaction,
    }),
    [latestUnresolvedCompactionFailureId, readOnly, state.busy, onRetryCompaction],
  );
  const expandedStructureReads = useRef(new Map<string, ReturnType<SessionController['beginContentRead']>>());
  useEffect(() => {
    const reads = expandedStructureReads.current;
    return () => { for (const lease of reads.values()) lease.release(); reads.clear(); };
  }, [controller, agentId, state.sessionId]);
  useEffect(() => {
    const reads = expandedStructureReads.current;
    const wanted = visible && controller !== undefined ? expandedTurnIds : EMPTY_STRING_SET;
    for (const [turnId, lease] of reads) if (!wanted.has(turnId)) { lease.release(); reads.delete(turnId); }
    if (controller !== undefined) for (const turnId of wanted) if (!reads.has(turnId))
      reads.set(turnId, controller.beginContentRead(agentId, { kind: 'turn', id: turnId }, ['steps']));
  }, [controller, agentId, state.sessionId, visible, expandedTurnIds]);
  // "查看过程" / "在过程中查看": flip this session to the process view, then
  // let the process timeline (same locator key) scroll to the turn.
  const pendingProcessTarget = useRef<{ turnId?: string; blockId?: string } | null>(null);
  const openProcessAt = useCallback((turnId: string | undefined, blockId?: string) => {
    if (sessionIdForLocate === undefined) return;
    pendingProcessTarget.current = { turnId, blockId };
    writeTimelineView(sessionIdForLocate, 'process');
  }, [sessionIdForLocate]);
  // Resume = regenerate the stopped turn's reply; offered only when that reply
  // exists and the session is writable.
  const stoppedAssistant = useMemo(
    () =>
      stoppedTailTurnId === undefined
        ? undefined
        : blocks.findLast(
          (block): block is AssistantBlock => block.kind === 'assistant' && sameTurn(block.turnId, stoppedTailTurnId),
        ),
    [blocks, stoppedTailTurnId],
  );
  const onResumeStopped = readOnly ? undefined : rowActions?.onResumeStopped;
  const resumeStopped = useMemo(
    () =>
      stoppedAssistant === undefined || assistantMessageIdFromBlock(stoppedAssistant) === undefined || onResumeStopped === undefined
        ? undefined
        : () => { onResumeStopped(stoppedAssistant); },
    [stoppedAssistant, onResumeStopped],
  );
  const onRetryPrompt = promptOutcomeActions.onRetry;
  const retryFailed = useMemo(
    () =>
      failedTailText === undefined || onRetryPrompt === undefined
        ? undefined
        : () => { onRetryPrompt(failedTailText); },
    [failedTailText, onRetryPrompt],
  );
  const retryGap = useMemo(
    () =>
      gapTailText === undefined || onRetryPrompt === undefined
        ? undefined
        : () => { onRetryPrompt(gapTailText); },
    [gapTailText, onRetryPrompt],
  );
  // One send-again control per tail: the failure's own line first, then an
  // empty turn that has nothing left running.
  const tailRetry = state.turnTail?.state === 'failed' ? retryFailed : retryGap;
  // A blank transcript is only blank when the session has nothing left
  // unloaded: the snapshot's own structures count as pending reading here.
  const sessionRemainderPending = useSessionRemainderPending();
  const nodeIndexesRef = useRef(nodeIndexes);
  nodeIndexesRef.current = nodeIndexes;
  // The rows the latest render laid out; `locateIndexFor` reads the block and
  // turn index against them when a rare action asks for it.
  const virtualNodesRef = useRef(virtualNodes);
  virtualNodesRef.current = virtualNodes;
  const virtualNodeKeysRef = useRef(virtualNodeKeys);
  virtualNodeKeysRef.current = virtualNodeKeys;
  const placementInTrayRef = useRef(placement.inTray);
  placementInTrayRef.current = placement.inTray;
  const resolveFloorBlockLocation = useCallback(
    (blockId: string) => locateIndexFor(virtualNodesRef.current).blocks.get(blockId),
    [],
  );
  // Rows after the previous commit's last row are arriving in this one (an
  // append at the end). Any other row that mounts is coming back into view,
  // or the session is being opened, and does not play an entrance.
  const previousLastKeyRef = useRef<string | undefined>(undefined);
  const previousLastIndex = previousLastKeyRef.current === undefined ? undefined : nodeIndexes.get(previousLastKeyRef.current);
  useLayoutEffect(() => { previousLastKeyRef.current = loaded ? lastKey : undefined; });
  const { editingBlockIds, registerEditingBlock } = useEditingBlockPins();
  const editingScopeKey = `${state.sessionId}\0${agentId}`;
  const tailSignature = useMemo(() => {
    const parts: string[] = [];
    for (const block of state.blocks) {
      if (block.kind === 'user' && block.promptStatus === undefined && block.optimisticStatus === undefined) {
        parts.push(`u:${block.id}:${block.text.length}`);
      } else if (block.kind === 'assistant' && !block.streaming) {
        parts.push(`a:${block.id}`);
      } else if (block.kind === 'notice' && block.compactionPhase === 'completed') {
        parts.push(`c:${block.id}`);
      }
    }
    return `${state.transcriptResetVersion}#${parts.join('|')}`;
  }, [state.blocks, state.transcriptResetVersion]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null);
  const activeTranscriptMedia = useActiveTranscriptMedia({
    scrollElement,
    nodeIndexes,
    scopeKey: `${sessionIdForLocate ?? ''}\0${agentId}`,
  });
  const [resizePinnedKeys, setResizePinnedKeys] = useState(EMPTY_STRING_ARRAY);
  const resizePinFramesRef = useRef<{ outer: number | null; inner: number | null }>({ outer: null, inner: null });
  const cancelResizePinFrames = useCallback(() => {
    const frames = resizePinFramesRef.current;
    if (frames.outer !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(frames.outer);
    }
    if (frames.inner !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(frames.inner);
    }
    frames.outer = null;
    frames.inner = null;
  }, []);
  const clearResizePinnedKeys = useCallback(() => {
    cancelResizePinFrames();
    setResizePinnedKeys((prev) => (prev.length === 0 ? prev : EMPTY_STRING_ARRAY));
  }, [cancelResizePinFrames]);
  const pinnedIndexes = useMemo(() => {
    const indexes = new Set<number>();
    if (!placement.inTray && !readOnly) {
      virtualNodes.forEach((rawNode, index) => {
        const node = rawNode?.kind === 'history-fold-member' ? rawNode.member : rawNode;
        if (
          (node?.kind === 'approval' && node.resolution === undefined) ||
          (node?.kind === 'question' && node.outcome === undefined)
        ) {
          indexes.add(index);
        }
      });
    }
    for (const blockId of editingBlockIds) {
      const index = nodeIndexes.get(blockId) ?? locateIndexFor(virtualNodes).blocks.get(blockId)?.index;
      if (index !== undefined) indexes.add(index);
    }
    for (const rowKey of activeTranscriptMedia.pinnedRowKeys) {
      const index = nodeIndexes.get(rowKey);
      if (index !== undefined) indexes.add(index);
    }
    for (const rowKey of resizePinnedKeys) {
      const index = nodeIndexes.get(rowKey);
      if (index !== undefined) indexes.add(index);
    }
    return [...indexes].toSorted((left, right) => left - right);
  }, [activeTranscriptMedia.pinnedRowKeys, editingBlockIds, nodeIndexes, placement.inTray, readOnly, resizePinnedKeys, virtualNodes]);
  const rangeExtractor = useCallback((range: Parameters<typeof defaultRangeExtractor>[0]) => {
    if (pinnedIndexes.length === 0) return defaultRangeExtractor(range);
    const indexes = new Set(defaultRangeExtractor(range));
    for (const index of pinnedIndexes) indexes.add(index);
    return [...indexes].toSorted((left, right) => left - right);
  }, [pinnedIndexes]);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const readingIntentRef = useRef(0);
  const seekRequestRef = useRef<AbortController | null>(null);
  const loadOlderRef = useRef(onLoadOlder);
  loadOlderRef.current = onLoadOlder;
  const viewportAnchorRef = useRef<TranscriptViewportAnchor>(
    pendingCacheAnchorRef.current !== null
      ? {
          atEnd: false,
          key: pendingCacheAnchorRef.current.key,
          offset: pendingCacheAnchorRef.current.offset,
          memberId: pendingCacheAnchorRef.current.memberId,
          turnId: pendingCacheAnchorRef.current.turnId,
        }
      : {
          atEnd: true,
          key: undefined,
          offset: 0,
        },
  );
  const navViewportAnchorRef = useRef<TranscriptViewportAnchor | null>(null);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const initialScrollFrameRef = useRef<number | null>(null);
  const measuredResetRef = useRef(state.transcriptResetVersion);
  const resetVersionRef = useRef(state.transcriptResetVersion);
  resetVersionRef.current = state.transcriptResetVersion;
  const pendingResetRestoreRef = useRef<PendingResetRestore | null>(null);
  const navVisitRef = useRef<string | null>(null);
  const navRestoredVisitRef = useRef<string | null>(null);
  const navRestorePendingRef = useRef(false);
  // Measurement + anchoring model: see transcriptVirtualizer.ts and timeline/useTimelineFollow.ts.
  const virtualizerRef = useRef<Virtualizer<HTMLDivElement, HTMLDivElement> | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const olderInflightPrependRef = useRef<() => boolean>(() => false);
  const olderOwningPrependRef = useRef<() => boolean>(() => false);
  const supersededIncidents = useMemo(
    () => buildSupersededIncidentState(blocks, state.turnTerminals, state.turnTail),
    [blocks, state.turnTerminals, state.turnTail],
  );
  const effectivePromptQueueHold = suppressQueueOnlyRecovery ? undefined : state.promptQueueHold;
  const hasTailSurface = hasTurnTailSurfaceContent({
    agentId,
    tail: state.turnTail,
    interruptedWork,
    promptQueueHold: effectivePromptQueueHold,
    busy: turnBusy,
    footnoteAttachedInline: false,
  });
  // Reserve a constant-height status lane across the entire active turn in
  // process view (Pi Desktop `runtimeStatusLane` pattern) so swapping between
  // working / retrying / streaming never oscillates `tailSlotHeight` mid-turn.
  const reserveStatusLane = turnBusy && view !== 'message';
  const hasTailContent =
    (view === 'message' && presence !== undefined)
    || reserveStatusLane
    || hasTailSurface
    || state.refreshing === true;
  const [tailSlotElement, setTailSlotElement] = useState<HTMLDivElement | null>(null);
  const handleTailSlotRef = useCallback((node: HTMLDivElement | null) => {
    setTailSlotElement(node);
  }, []);
  const tailErrorKey = state.turnTail === undefined
    ? null
    : `${state.turnTail.turnId ?? ''}\0${state.turnTail.error ?? ''}\0${state.turnTail.errorDetails ?? ''}`;
  const [tailErrorOpenKey, setTailErrorOpenKey] = useState<string | null>(null);
  const tailErrorOpen = tailErrorKey !== null && tailErrorOpenKey === tailErrorKey;
  const handleToggleTailErrorOpen = useCallback(() => {
    if (tailErrorKey === null) return;
    setTailErrorOpenKey((prev) => (prev === tailErrorKey ? null : tailErrorKey));
  }, [tailErrorKey]);
  const [tailSlotHeight, setTailSlotHeight] = useState(0);
  useLayoutEffect(() => {
    if (!hasTailContent) {
      setTailSlotHeight(0);
      return;
    }
    if (tailSlotElement === null) return;
    const readHeight = (entry?: ResizeObserverEntry): number => {
      const boxHeight = entry?.borderBoxSize?.[0]?.blockSize ?? entry?.contentRect?.height ?? 0;
      if (boxHeight > 0) return Math.ceil(boxHeight);
      const rectHeight = Math.ceil(tailSlotElement.getBoundingClientRect().height / cssZoomFactor());
      return rectHeight > 0 ? rectHeight : Math.ceil(tailSlotElement.offsetHeight);
    };
    const sync = (entries?: readonly ResizeObserverEntry[]) => {
      const next = readHeight(entries?.[0]);
      setTailSlotHeight((prev) => (prev === next ? prev : next));
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => { sync(entries); });
    observer.observe(tailSlotElement);
    return () => { observer.disconnect(); };
  }, [hasTailContent, tailSlotElement]);
  // Breathing room at the bottom of the scroll pane (clears the 20px scroll
  // feather at full opacity), plus independent bottom reservation for the
  // non-virtualized tail slot (status / error / recovery surface).
  const TRANSCRIPT_END_GUTTER = 28;
  const effectiveTailHeight = hasTailContent ? tailSlotHeight : 0;
  const tailPaddingEnd = TRANSCRIPT_END_GUTTER + (effectiveTailHeight > 0 ? effectiveTailHeight + TRANSCRIPT_TAIL_GAP : 0);

  const disclosureHoldRef = useRef<DisclosureHoldHandle | null>(null);
  const handleViewportWidthResize = useCallback((resize: { readonly nextWidth: number }) => {
    if (resize.nextWidth > 0) {
      viewportWidthRef.current = resize.nextWidth;
      if (visibleRef.current) lastLaidOutViewportWidthRef.current = resize.nextWidth;
      const seeded = seededCacheMetaRef.current;
      if (
        seeded !== null &&
        seeded.viewportWidth > 0 &&
        Math.abs(resize.nextWidth - seeded.viewportWidth) > TRANSCRIPT_CACHE_WIDTH_TOLERANCE_PX
      ) {
        activeCachedMeasurementsRef.current = null;
        seededCacheMetaRef.current = null;
        if (sessionCacheKeyRef.current !== null) {
          invalidateTranscriptSessionMeasurements(
            sessionCacheKeyRef.current,
            resize.nextWidth,
            resetVersionRef.current,
          );
        }
      }
    }
    const instance = virtualizerRef.current;
    if (instance === null) return;
    const scroll = scrollRef.current;
    const items = instance.getVirtualItems();
    const viewportTop = instance.scrollOffset ?? scroll?.scrollTop ?? 0;
    const viewportHeight = scroll?.clientHeight ?? 0;
    const visibleItems = viewportHeight > 0
      ? items.filter((item) => item.end > viewportTop && item.start < viewportTop + viewportHeight)
      : items;
    const sourceItems = visibleItems.length > 0 ? visibleItems : items;
    const keys = sourceItems
      .map((item) => String(item.key))
      .filter((key) => key.length > 0);
    if (keys.length === 0) return;
    setResizePinnedKeys(keys);
    cancelResizePinFrames();
    if (typeof requestAnimationFrame !== 'function') {
      setResizePinnedKeys(EMPTY_STRING_ARRAY);
      return;
    }
    resizePinFramesRef.current.outer = requestAnimationFrame(() => {
      resizePinFramesRef.current.outer = null;
      resizePinFramesRef.current.inner = requestAnimationFrame(() => {
        resizePinFramesRef.current.inner = null;
        setResizePinnedKeys((prev) => (prev.length === 0 ? prev : EMPTY_STRING_ARRAY));
      });
    });
  }, [cancelResizePinFrames]);
  useEffect(() => {
    clearResizePinnedKeys();
    return () => {
      cancelResizePinFrames();
    };
  }, [transcriptIdentityKey, clearResizePinnedKeys, cancelResizePinFrames]);

  const timelineFollow = useTimelineFollow({
    scrollElement,
    scrollRef,
    contentRef,
    virtualizerRef,
    visible,
    visibleRef,
    visitKey: transcriptIdentityKey,
    tailPaddingEnd,
    isResetPending: () =>
      measuredResetRef.current !== resetVersionRef.current || pendingResetRestoreRef.current !== null,
    isOlderOwningPrepend: () => olderOwningPrependRef.current(),
    isNavRestorePending: () => navRestorePendingRef.current,
    isDisclosureHoldActive: () => disclosureHoldRef.current?.isActive() === true,
    onDisclosureReconcile: () => {
      disclosureHoldRef.current?.reconcile();
    },
    onViewportWidthResize: handleViewportWidthResize,
    onAnchorChanged: (instance, following) => {
      const modelAnchor = captureTranscriptAnchor(instance, false, virtualNodesRef.current, following);
      viewportAnchorRef.current = modelAnchor;
      const el = scrollRef.current;
      if (el !== null && el.isConnected && instance.scrollElement === el) {
        if (instance.isScrolling) {
          // Avoid per-frame querySelectorAll + getBoundingClientRect() walks
          // during active scrolling; refresh exact DOM anchor once scroll settles.
          navViewportAnchorRef.current = modelAnchor;
          const cachedHeight = instance.scrollRect?.height ?? 0;
          if (cachedHeight > 0) {
            lastLaidOutScrollTopRef.current = instance.scrollOffset ?? el.scrollTop;
            const cachedWidth = instance.scrollRect?.width ?? 0;
            if (cachedWidth > 0) {
              viewportWidthRef.current = cachedWidth;
              lastLaidOutViewportWidthRef.current = cachedWidth;
            }
          }
          return;
        }
        navViewportAnchorRef.current = captureTranscriptAnchor(instance, true, virtualNodesRef.current, following);
        if (el.clientHeight > 0) {
          lastLaidOutScrollTopRef.current = el.scrollTop;
          if (el.clientWidth > 0) {
            viewportWidthRef.current = el.clientWidth;
            lastLaidOutViewportWidthRef.current = el.clientWidth;
          }
        }
      }
    },
  });
  const {
    isFollowing: isFollowingBottom,
    landAtEnd,
    releaseFollow,
    captureProseAnchor,
    compensateProseAnchor,
    scrollOps,
    syncContentHeight,
    scrollToOffset,
    scrollToIndex,
    holdProgrammaticScroll,
    recordProgrammaticWrite,
    initialScrollDoneRef,
    onScrollElementChanged,
    onContentElementChanged,
  } = timelineFollow;
  const disclosureHold = useDisclosureHold({
    scrollElement,
    scrollRef,
    viewportRef: timelineFollow.viewportRef,
    virtualizerRef,
    syncContentHeight,
    onSettled: captureProseAnchor,
    scopeKey: transcriptIdentityKey,
  });
  disclosureHoldRef.current = disclosureHold;
  const handleScrollRef = useCallback((node: HTMLDivElement | null) => {
    const previous = scrollRef.current;
    scrollRef.current = node;
    onScrollElementChanged(node, previous);
    setScrollElement((prev) => (prev === node ? prev : node));
  }, [onScrollElementChanged]);
  const handleContentRef = useCallback((node: HTMLDivElement | null) => {
    contentRef.current = node;
    onContentElementChanged(node);
  }, [onContentElementChanged]);

  const prevVirtualNodesRef = useRef<readonly TranscriptVirtualNode[] | null>(null);
  const pendingPrependAnchorRef = useRef<{
    readonly key: string;
    readonly turnId?: string;
    readonly memberId?: string;
    readonly offset: number;
  } | null>(null);
  const followingEndNow =
    viewportAnchorRef.current.atEnd &&
    isFollowingBottom();
  const wasAtEndBeforeRender =
    initialScrollDoneRef.current ? followingEndNow : viewportAnchorRef.current.atEnd;
  // Detect prefix shifts BEFORE `useVirtualizer` updates `getItemKey` /
  // `measurementsCache` to the new `virtualNodes`, so `prevInstance` still
  // maps `currentOffset` to the previous render's top visible item.
  const prevVirtualNodes = prevVirtualNodesRef.current;
  if (
    prevVirtualNodes !== null &&
    prevVirtualNodes !== virtualNodes &&
    prevVirtualNodes.length > 0 &&
    virtualNodes.length > 0 &&
    virtualizerRef.current !== null &&
    scrollRef.current !== null &&
    scrollRef.current.isConnected &&
    !followingEndNow &&
    !olderInflightPrependRef.current() &&
    measuredResetRef.current === state.transcriptResetVersion &&
    pendingResetRestoreRef.current === null
  ) {
    const prevInstance = virtualizerRef.current;
    const currentOffset = prevInstance.scrollOffset ?? scrollRef.current.scrollTop;
    const topItem = prevInstance.getVirtualItemForOffset(currentOffset);
    if (topItem !== undefined && typeof topItem.key === 'string' && topItem.index < prevVirtualNodes.length) {
      let prefixChanged = virtualNodes.length <= topItem.index;
      if (!prefixChanged) {
        for (let i = 0; i <= topItem.index; i += 1) {
          if (virtualNodeKey(prevVirtualNodes[i]) !== virtualNodeKey(virtualNodes[i])) {
            prefixChanged = true;
            break;
          }
        }
      }
      if (prefixChanged) {
        const identity = anchorIdentityForNode(prevVirtualNodes[topItem.index]);
        pendingPrependAnchorRef.current = {
          key: topItem.key,
          turnId: identity.turnId,
          memberId: identity.memberId,
          offset: currentOffset - topItem.start,
        };
      }
    }
  }
  prevVirtualNodesRef.current = virtualNodes;

  const observeTimelineScrollRect = timelineFollow.observeScrollRect;
  const observeScrollRect = useCallback(
    (
      instance: Virtualizer<HTMLDivElement, HTMLDivElement>,
      cb: (rect: { width: number; height: number }) => void,
    ) =>
      observeTimelineScrollRect(instance, (rect) => {
        if (rect.width > 0) {
          viewportWidthRef.current = rect.width;
          if (visibleRef.current) lastLaidOutViewportWidthRef.current = rect.width;
        }
        cb(rect);
      }),
    [observeTimelineScrollRect],
  );
  const estimateRowSize = useCallback((index: number): number => {
    const key = virtualNodeKeysRef.current[index];
    if (key !== undefined) {
      const cachedHeight = activeCachedMeasurementsRef.current?.get(key);
      if (cachedHeight !== undefined && cachedHeight > 0) {
        return cachedHeight;
      }
    }
    return estimateTranscriptRowHeight(
      virtualNodesRef.current[index],
      viewportWidthRef.current,
      { inTray: placementInTrayRef.current },
    );
  }, []);

  const getItemKey = useCallback(
    (index: number) => virtualNodeKeys[index] ?? virtualNodeKey(virtualNodesRef.current[index]),
    [virtualNodeKeys],
  );

  const olderVirtualLayoutNotifyRef = useRef<(() => void) | null>(null);
  const handleVirtualizerChangeWithOlder = useCallback(
    (instance: TranscriptVirtualizer) => {
      timelineFollow.handleVirtualizerChange(instance);
      olderVirtualLayoutNotifyRef.current?.();
    },
    [timelineFollow.handleVirtualizerChange],
  );
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: virtualNodes.length,
    getScrollElement: () => scrollRef.current,
    observeElementRect: observeScrollRect,
    estimateSize: estimateRowSize,
    initialMeasurementsCache,
    measureElement: measureTranscriptRow,
    getItemKey,
    scrollEndThreshold: TRANSCRIPT_END_THRESHOLD,
    overscan: TRANSCRIPT_OVERSCAN,
    rangeExtractor,
    paddingStart: 24,
    paddingEnd: tailPaddingEnd,
    // The base gap; rowSpacing tightens or widens it per lane transition.
    gap: TRANSCRIPT_ROW_GAP,
    initialRect: { width: 760, height: 600 },
    useAnimationFrameWithResizeObserver: false,
    useFlushSync: false,
    directDomUpdates: false,
    scrollToFn: timelineFollow.scrollToFn,
    onChange: handleVirtualizerChangeWithOlder,
  });
  // The instance field (not an option), installed before ResizeObserver delivery.
  virtualizerRef.current = virtualizer;
  const flushVirtualRange = useCallback(() => {
    const prevStart = virtualizer.range?.startIndex ?? null;
    const prevEnd = virtualizer.range?.endIndex ?? null;
    const next = virtualizer.calculateRange();
    if ((next?.startIndex ?? null) !== prevStart || (next?.endIndex ?? null) !== prevEnd) {
      virtualizer.options.onChange?.(virtualizer, false);
    }
  }, [virtualizer]);
  useEffect(() => scheduleCoreTimelineRowPreload(), []);
  useEffect(() => {
    activeTranscriptMedia.updateVisibleRange(virtualizer.range);
  }, [activeTranscriptMedia.updateVisibleRange, virtualizer.range?.startIndex, virtualizer.range?.endIndex]);

  const olderPagination = useOlderHistoryPagination({
    viewportRef: timelineFollow.viewportRef,
    scrollElement,
    scrollRef,
    virtualizerRef,
    controller,
    agentId,
    state,
    stateRef,
    visible,
    visibleRef,
    loaded,
    loadError,
    virtualNodesLength: virtualNodes.length,
    readingIntentRef,
    onLoadOlder,
    captureMeasuredAnchor: (instance) =>
      captureTranscriptAnchor(instance, true, virtualNodesRef.current, isFollowingBottom()),
    resolveFoldMemberId: (key) => {
      const directIndex = nodeIndexesRef.current.get(key);
      if (directIndex !== undefined) {
        const directNode = virtualNodesRef.current[directIndex];
        if (directNode?.kind === 'history-fold') {
          return anchorIdentityForNode(directNode).memberId;
        }
      }
      for (const [id, hit] of locateIndexFor(virtualNodesRef.current).blocks) {
        if (hit.foldId === key) return id;
      }
      return undefined;
    },
    resolveSettledRow: (key, member, instance) => {
      const index =
        nodeIndexesRef.current.get(key) ??
        (member === undefined ? undefined : locateIndexFor(virtualNodesRef.current).blocks.get(member)?.index);
      const currentKey = index === undefined ? undefined : instance.options.getItemKey(index);
      return index === undefined || typeof currentKey !== 'string' ? undefined : { index, blockId: currentKey };
    },
    settleAnchor: (scroll, resolveAnchor, offset, cancelled, instance, settledFrames) =>
      settleRestoredAnchor(scroll, resolveAnchor, offset, cancelled, instance, settledFrames, scrollOps),
    holdProgrammaticScroll,
    onUserDirection: (direction) => {
      seekRequestRef.current?.abort();
      if (direction === 'up' && viewportAnchorRef.current.atEnd && !isFollowingBottom()) {
        viewportAnchorRef.current = { ...viewportAnchorRef.current, atEnd: false };
      }
    },
  });
  const {
    olderBatchActive,
    requestOlderAtReadingAnchor,
    cancelOlderRun,
    clearOlderIntent,
    abortOlderRequest,
    isOlderInflight,
    isOwningPrepend,
    notifyVirtualLayoutChange,
  } = olderPagination;
  olderInflightPrependRef.current = isOlderInflight;
  olderOwningPrependRef.current = isOwningPrepend;
  olderVirtualLayoutNotifyRef.current = notifyVirtualLayoutChange;

  const virtualItems = virtualizer.getVirtualItems();
  const virtualTotalSize = virtualizer.getTotalSize();
  const firstVirtualItem = virtualItems[0];
  const lastVirtualItem = virtualItems.at(-1);
  const virtualWindowStart = firstVirtualItem === undefined ? 0 : firstVirtualItem.start - virtualizer.options.scrollMargin;
  const endIsMounted =
    virtualNodes.length === 0 ||
    (lastVirtualItem !== undefined && lastVirtualItem.index === virtualNodes.length - 1);
  const rangeKey = virtualizer.range === null ? 'empty' : `${virtualizer.range.startIndex}:${virtualizer.range.endIndex}`;
  // Reconcile mounted row heights after window/node commits, apply prepend
  // anchor preservation when scrolled into history (unless older-history
  // pagination already owns the measured correction), and keep bottom pinned
  // synchronously while the follow FSM is in `following` mode.
  useLayoutEffect(() => {
    if (!loaded || loadError !== undefined || !visible || scrollRef.current === null) return;
    const scroll = scrollRef.current;
    // Measure only newly mounted unmeasured/provisional rows once before paint
    // with batched scrollTop compensation so flex-col never paints a torn frame;
    // already-measured rows are skipped in O(1) with zero layout reads.
    reconcileMountedRows(virtualizer);
    syncContentHeight(virtualizer);
    // Re-sync the frozen width-reflow reading anchor (or pending intra-row prose
    // inset) right after React commits a new virtualWindowStart / row layout so
    // the browser never paints one torn frame between winTop and scrollTop.
    compensateProseAnchor();
    const pendingPrepend = pendingPrependAnchorRef.current;
    if (pendingPrepend !== null) {
      pendingPrependAnchorRef.current = null;
      if (
        !isOwningPrepend() &&
        !navRestorePendingRef.current &&
        pendingResetRestoreRef.current === null &&
        !(disclosureHoldRef.current?.isActive() === true) &&
        !isFollowingBottom()
      ) {
        let nextIndex = nodeIndexesRef.current.get(pendingPrepend.key);
        let matchedByFallback = false;
        if (nextIndex === undefined && pendingPrepend.memberId !== undefined) {
          nextIndex = locateIndexFor(virtualNodesRef.current).blocks.get(pendingPrepend.memberId)?.index;
          if (nextIndex !== undefined) matchedByFallback = true;
        }
        if (nextIndex === undefined && pendingPrepend.turnId !== undefined) {
          nextIndex = locateIndexFor(virtualNodesRef.current).turns.get(pendingPrepend.turnId);
          if (nextIndex !== undefined) matchedByFallback = true;
        }
        if (nextIndex !== undefined) {
          syncContentHeight(virtualizer);
          const nextStart = virtualizer.measurementsCache[nextIndex]?.start
            ?? virtualizer.getOffsetForIndex(nextIndex, 'start')?.[0];
          if (nextStart !== undefined) {
            const targetTop = Math.max(0, nextStart + (matchedByFallback ? Math.max(0, pendingPrepend.offset) : pendingPrepend.offset));
            scrollToOffset(targetTop, { align: 'start' });
            viewportAnchorRef.current = captureTranscriptAnchor(virtualizer, false, virtualNodesRef.current, false);
            return;
          }
        }
      }
    }
    if (
      !isOwningPrepend() &&
      initialScrollDoneRef.current &&
      measuredResetRef.current === state.transcriptResetVersion &&
      wasAtEndBeforeRender &&
      isFollowingBottom() &&
      !navRestorePendingRef.current &&
      pendingResetRestoreRef.current === null
    ) {
      if (scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop > 0.5) {
        landAtEnd();
      }
      viewportAnchorRef.current = captureTranscriptAnchor(virtualizer, false, virtualNodesRef.current, true);
    }
  }, [loaded, loadError, visible, scrollElement, virtualizer, virtualNodes, virtualTotalSize, virtualWindowStart, rangeKey, state.transcriptResetVersion, wasAtEndBeforeRender, isFollowingBottom, landAtEnd, isOlderInflight, isOwningPrepend, syncContentHeight, compensateProseAnchor, scrollToOffset, initialScrollDoneRef]);
  // ---- incomplete turns read their own structure while they are in view ----
  // A turn the window cut (its step list does not reach back to its opening)
  // reads its structure as soon as any of its rows is in the virtual window,
  // whatever its folds: the missing steps are not inside a fold, so a closed
  // fold is no reason to wait (and used to leave the gap unread and unsaid).
  // The read is let go only once none of the turn's rows is in the window, or
  // the timeline is hidden — never because a fold closed.
  const windowTurnIds = new Set<string>();
  const windowRawTurnIds = new Map<string, string>();
  for (const item of virtualItems) {
    const node = virtualNodes[item.index];
    if (node === undefined) continue;
    const nodeTurnIds: string[] = [];
    collectDisplayNodeTurnIds(node, nodeTurnIds);
    for (const turnId of nodeTurnIds) {
      const normalized = normalizeTurnId(turnId);
      windowTurnIds.add(normalized);
      if (!windowRawTurnIds.has(normalized)) windowRawTurnIds.set(normalized, turnId);
    }
  }
  // The one place the timeline asks which turns are incomplete: the published
  // set plus any explicit gap in `turnGaps`, narrowed to the turns in the
  // window and stabilized structurally so scrolling within the same incomplete
  // turns never restarts their reads or allocates JSON keys.
  const visibleIncompleteTurnIds = useStableStringArray(
    controller === undefined
      ? EMPTY_STRING_ARRAY
      : incompleteTurnCandidates.filter((turnId) => windowTurnIds.has(normalizeTurnId(turnId))),
  );
  const incompleteTurns = useMemo(
    () => (visibleIncompleteTurnIds.length === 0 ? EMPTY_STRING_SET : new Set(visibleIncompleteTurnIds.map(normalizeTurnId))),
    [visibleIncompleteTurnIds],
  );
  const incompleteStructureReads = useRef(new Map<string, ReturnType<SessionController['beginContentRead']>>());
  useEffect(() => {
    const reads = incompleteStructureReads.current;
    return () => { for (const lease of reads.values()) lease.release(); reads.clear(); };
  }, [controller, agentId, state.sessionId]);
  useEffect(() => {
    const reads = incompleteStructureReads.current;
    const wanted = new Set<string>(visible && controller !== undefined ? visibleIncompleteTurnIds : EMPTY_STRING_ARRAY);
    for (const [turnId, lease] of reads) if (!wanted.has(turnId)) { lease.release(); reads.delete(turnId); }
    if (controller !== undefined) for (const turnId of wanted) if (!reads.has(turnId))
      reads.set(turnId, controller.beginContentRead(agentId, { kind: 'turn', id: turnId }, ['steps']));
  }, [controller, agentId, state.sessionId, visible, visibleIncompleteTurnIds]);
  // Bounded turns with >8 steps arrive with a turn-level `['steps']` ContentRef
  // (without `stepsPartial: true`), and steps whose tail frame slice excluded an
  // earlier user frame arrive with a `['steps', i, 'frames']` ContentRef.
  // Hydrate turn-level `['steps']` for visible turns while leaving per-step
  // frame cuts gated behind fold expansion UNLESS the visible turn currently
  // has no rendered user block yet — so user messages never stay hidden behind
  // a closed `Worked` fold on cold open.
  const isTurnStepsCut = (ref: ContentRef): boolean =>
    ref.path.length === 1 && ref.path[0] === 'steps';
  const isStepFramesCut = (ref: ContentRef): boolean =>
    ref.path.length === 3 && ref.path[0] === 'steps' && ref.path[2] === 'frames';
  const cutStepsTurnCandidates: CutStepsTurnEntry[] = [];
  if (controller !== undefined) {
    const candidatesByKey = new Map<string, CutStepsTurnEntry>();
    const considerRef = (ref: ContentRef, rawTurnId: string) => {
      const key = normalizeTurnId(rawTurnId);
      if (!windowTurnIds.has(key) || incompleteTurns.has(key)) return;
      const missingUser = !turnsWithUserBlock.has(key);
      const matchFull = missingUser && isStepFramesCut(ref);
      const matchSteps = isTurnStepsCut(ref);
      if (!matchFull && !matchSteps) return;
      const existing = candidatesByKey.get(key);
      if (existing === undefined) {
        const entry: CutStepsTurnEntry = { turnId: rawTurnId, includeFrames: matchFull };
        candidatesByKey.set(key, entry);
        cutStepsTurnCandidates.push(entry);
      } else if (matchFull && !existing.includeFrames) {
        existing.includeFrames = true;
      }
    };
    for (const ref of state.contentRefs ?? []) {
      if (ref.source.kind !== 'turn') continue;
      considerRef(ref, ref.source.id);
    }
    for (const [key, rawTurnId] of windowRawTurnIds) {
      if (incompleteTurns.has(key)) continue;
      for (const ref of controller.contentRefsFor(agentId, { kind: 'turn', id: rawTurnId })) {
        considerRef(ref, rawTurnId);
      }
      if (rawTurnId !== key) {
        for (const ref of controller.contentRefsFor(agentId, { kind: 'turn', id: key })) {
          considerRef(ref, rawTurnId);
        }
      }
    }
  }
  const visibleCutStepsEntries = useStableCutStepsEntries(
    controller === undefined ? EMPTY_CUT_STEPS : cutStepsTurnCandidates,
  );
  const cutStepsReads = useRef(new Map<string, ReturnType<SessionController['beginContentRead']>>());
  useEffect(() => {
    const reads = cutStepsReads.current;
    return () => { for (const lease of reads.values()) lease.release(); reads.clear(); };
  }, [controller, agentId, state.sessionId]);
  useEffect(() => {
    const reads = cutStepsReads.current;
    const entries = visible && controller !== undefined ? visibleCutStepsEntries : EMPTY_CUT_STEPS;
    const wanted = new Map<string, CutStepsTurnEntry>(
      entries.map((entry) => [`${entry.turnId}:${entry.includeFrames ? 'full' : 'steps'}`, entry]),
    );
    for (const [key, lease] of reads) if (!wanted.has(key)) { lease.release(); reads.delete(key); }
    if (controller !== undefined) {
      for (const [key, entry] of wanted) {
        if (!reads.has(key)) {
          reads.set(
            key,
            entry.includeFrames
              ? controller.beginContentRead(agentId, { kind: 'turn', id: entry.turnId }, ['steps'], true)
              : controller.beginContentRead(agentId, { kind: 'turn', id: entry.turnId }, ['steps'], true, TURN_STEP_ARRAY_PATHS),
          );
        }
      }
    }
  }, [controller, agentId, state.sessionId, visible, visibleCutStepsEntries]);
  /**
   * A click on a row's own disclosure is the reader choosing to read that row,
   * not content arriving at the end. Immediately release follow mode and lock
   * the clicked trigger's pre-toggle screen Y across the resulting layout commit
   * so expanding or collapsing grows/shrinks around the clicked header without
   * pulling the viewport out from under the reader's cursor.
   */
  const handleDisclosureClick = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    const trigger = findDisclosureTrigger(event.target, scrollRef.current);
    if (trigger === null) return;
    releaseFollow();
    if (viewportAnchorRef.current.atEnd) {
      viewportAnchorRef.current = { ...viewportAnchorRef.current, atEnd: false };
    }
    disclosureHold.begin(trigger);
  }, [disclosureHold, releaseFollow]);
  // Reconcile mounted rows on media decode/load completions.
  useEffect(() => {
    const element = scrollRef.current;
    if (element === null) return;
    let mediaFrame: number | null = null;
    const onMediaSettled = (event: Event) => {
      if (!(event.target instanceof HTMLImageElement || event.target instanceof HTMLVideoElement)) return;
      if (mediaFrame !== null) return;
      mediaFrame = requestAnimationFrame(() => {
        mediaFrame = null;
        if (element.isConnected) reconcileMountedRows(virtualizer, undefined, { deferWhileScrolling: true });
      });
    };
    element.addEventListener('load', onMediaSettled, true);
    element.addEventListener('error', onMediaSettled, true);
    return () => {
      element.removeEventListener('load', onMediaSettled, true);
      element.removeEventListener('error', onMediaSettled, true);
      if (mediaFrame !== null) cancelAnimationFrame(mediaFrame);
    };
  }, [scrollElement, loaded, loadError, virtualizer]);
  // Content that grows a mounted row after it painted (a tool card's output,
  // a code block finishing highlighting, a nested disclosure) is re-measured
  // at the mutation microtask boundary before the next ResizeObserver frame.
  useLayoutEffect(() => {
    if (!loaded || loadError !== undefined) return;
    return observeRowMutations(scrollRef.current, virtualizer);
  }, [scrollElement, loadError, loaded, virtualizer]);

  const resolveSurvivingAnchor = useCallback((anchor: TranscriptViewportAnchor): { index: number; exactKey: boolean } | undefined => {
    const exact = anchor.key === undefined ? undefined : nodeIndexesRef.current.get(anchor.key);
    if (exact !== undefined) return { index: exact, exactKey: true };
    const locateIdx = locateIndexFor(virtualNodesRef.current);
    if (anchor.memberId !== undefined) {
      const memberHit = locateIdx.blocks.get(anchor.memberId);
      if (memberHit !== undefined) return { index: memberHit.index, exactKey: false };
    }
    if (anchor.turnId !== undefined) {
      const turnIndex = locateIdx.turns.get(anchor.turnId);
      if (turnIndex !== undefined) return { index: turnIndex, exactKey: false };
    }
    return virtualNodesRef.current.length > 0 ? { index: 0, exactKey: false } : undefined;
  }, []);

  // A saved row key may no longer be a row: a raw process row that was current
  // when the reader left can be folded into a settled-turn history fold while
  // the turn keeps streaming. The block still exists, so the anchor resolves
  // through the existing locate index (and opens that fold) instead of reading
  // as a deleted position.
  const resolveAnchorRow = useCallback((
    key: string,
    fallback?: { readonly memberId?: string; readonly turnId?: string },
  ): { index: number; foldId?: string; blockId?: string; exactKey: boolean } | undefined => {
    const rowIndex = nodeIndexesRef.current.get(key);
    if (rowIndex !== undefined) return { index: rowIndex, exactKey: true };
    const { blocks, turns } = locateIndexFor(virtualNodesRef.current);
    const hit = blocks.get(key);
    if (hit !== undefined) return { ...hit, blockId: key, exactKey: true };
    if (fallback?.memberId !== undefined && fallback.memberId !== key) {
      const memberIndex = nodeIndexesRef.current.get(fallback.memberId);
      if (memberIndex !== undefined) return { index: memberIndex, exactKey: false };
      const memberHit = blocks.get(fallback.memberId);
      if (memberHit !== undefined) return { ...memberHit, blockId: fallback.memberId, exactKey: false };
    }
    if (fallback?.turnId !== undefined) {
      const turnIndex = turns.get(fallback.turnId);
      if (turnIndex !== undefined) return { index: turnIndex, exactKey: false };
    }
    return undefined;
  }, []);
  const restoreReadingRef = useRef<((snapshot: TimelineReadingSnapshot, signal: AbortSignal) => Promise<void>) | null>(null);
  const cachePagingRestoreAbortRef = useRef<AbortController | null>(null);

  useLayoutEffect(() => {
    if (!loaded || loadError !== undefined || !visible || scrollElement === null || scrollRef.current === null) return;
    const scroll = scrollRef.current;
    // Prefer TanStack Virtualizer's ResizeObserver-maintained viewport width
    // (or the last RO-observed width) so mounting/streaming rows in this layout
    // effect do not trigger a synchronous forced layout via `scroll.clientWidth`.
    const roWidth = Math.round(virtualizer.scrollRect?.width ?? 0);
    const actualWidth =
      roWidth > 0
        ? roWidth
        : viewportWidthRef.current > 0
          ? viewportWidthRef.current
          : scroll.clientWidth;
    if (actualWidth > 0) {
      viewportWidthRef.current = actualWidth;
      lastLaidOutViewportWidthRef.current = actualWidth;
    }

    // Handle an in-place cache-key switch (e.g. Process <-> Message view toggle
    // on the same mounted Transcript): clear outgoing view's measured sizes and
    // re-seed any valid cached sizes for the incoming key.
    const swap = inPlaceCacheSwapRef.current;
    if (swap !== null && swap.key === sessionCacheKey) {
      inPlaceCacheSwapRef.current = null;
      virtualizer.measure();
      if (swap.measurementsByKey !== null) {
        for (const [key, size] of swap.measurementsByKey) {
          virtualizer.itemSizeCache.set(key, size);
        }
      }
      if (pendingProcessTarget.current === null) {
        initialScrollDoneRef.current = false;
      }
    }

    // Guard seeded cached measurements against width shifts (>8px) or transcript
    // resets: invalidate cached heights ONLY while keeping openFolds & scrollAnchor.
    const seeded = seededCacheMetaRef.current;
    if (seeded !== null) {
      const resetMismatch = seeded.transcriptResetVersion !== state.transcriptResetVersion;
      const widthMismatch =
        actualWidth > 0 &&
        seeded.viewportWidth > 0 &&
        Math.abs(actualWidth - seeded.viewportWidth) > TRANSCRIPT_CACHE_WIDTH_TOLERANCE_PX;
      if (resetMismatch || widthMismatch) {
        activeCachedMeasurementsRef.current = null;
        seededCacheMetaRef.current = null;
        if (sessionCacheKey !== null) {
          invalidateTranscriptSessionMeasurements(
            sessionCacheKey,
            actualWidth > 0 ? actualWidth : undefined,
            state.transcriptResetVersion,
          );
        }
        virtualizer.measure();
      }
    }

    // A visit being restored owns the viewport: its saved anchor lands after
    // the folds are applied and the rows it needs are paged in, so the
    // initial landing must not claim the position first.
    if (navRestorePendingRef.current) {
      pendingCacheAnchorRef.current = null;
      return;
    }
    if (!initialScrollDoneRef.current) {
      initialScrollDoneRef.current = true;
      measuredResetRef.current = state.transcriptResetVersion;
      const cachedAnchor = pendingCacheAnchorRef.current;
      pendingCacheAnchorRef.current = null;
      if (cachedAnchor !== null && !cachedAnchor.atEnd) {
        releaseFollow();
        const fallback = { memberId: cachedAnchor.memberId, turnId: cachedAnchor.turnId };
        const hit = cachedAnchor.key !== undefined ? resolveAnchorRow(cachedAnchor.key, fallback) : undefined;
        if (hit !== undefined) {
          if (hit.foldId !== undefined) {
            const foldId = hit.foldId;
            setOpenFolds((previous) => (previous.has(foldId) ? previous : new Set(previous).add(foldId)));
          }
          syncContentHeight(virtualizer);
          const rowStart =
            virtualizer.measurementsCache[hit.index]?.start ??
            virtualizer.getOffsetForIndex(hit.index, 'start')?.[0];
          const restoredOffset = hit.exactKey ? cachedAnchor.offset : 0;
          if (rowStart !== undefined) {
            const estimatedTarget = Math.max(0, rowStart + restoredOffset);
            // `captureTranscriptAnchor` measures `offset` relative to the inner `[data-block-id]`
            // element, which may carry negative `rowSpacing` margin (e.g. `-mt-4`) relative to
            // the outer virtual row `start`. When cached heights are valid and the saved
            // `scrollTop` agrees within that margin band, start directly on `scrollTop` for
            // zero-jitter frame-0 placement; the rAF pass below verifies exact block geometry.
            const frame0Target =
              hit.exactKey &&
              activeCachedMeasurementsRef.current !== null &&
              cachedAnchor.scrollTop !== undefined &&
              Math.abs(estimatedTarget - cachedAnchor.scrollTop) <= 32
                ? Math.max(0, cachedAnchor.scrollTop)
                : estimatedTarget;
            scrollToOffset(frame0Target, { align: 'start' });
          }
          const targetNode = virtualNodesRef.current[hit.index];
          const restoredAnchor: TranscriptViewportAnchor = {
            atEnd: false,
            key: hit.blockId ?? virtualNodeKey(targetNode),
            offset: restoredOffset,
            ...anchorIdentityForNode(targetNode),
          };
          viewportAnchorRef.current = restoredAnchor;
          navViewportAnchorRef.current = restoredAnchor;
          const restoreIntent = readingIntentRef.current;
          if (typeof requestAnimationFrame === 'function') {
            if (initialScrollFrameRef.current !== null) cancelAnimationFrame(initialScrollFrameRef.current);
            const verifyCachedAnchor = () => {
              initialScrollFrameRef.current = null;
              if (
                readingIntentRef.current !== restoreIntent ||
                isFollowingBottom() ||
                navRestorePendingRef.current ||
                !visibleRef.current ||
                scrollRef.current === null ||
                !scrollRef.current.isConnected
              ) {
                return;
              }
              const currentHit = cachedAnchor.key !== undefined ? resolveAnchorRow(cachedAnchor.key, fallback) : undefined;
              if (currentHit === undefined) return;
              const liveScroll = scrollRef.current;
              const row = liveScroll.querySelector<HTMLElement>(`[data-transcript-virtual-item][data-index="${currentHit.index}"]`);
              if (row !== null) {
                const targetBlockId = currentHit.blockId ?? (currentHit.exactKey ? cachedAnchor.key : undefined);
                const block = targetBlockId === undefined
                  ? undefined
                  : [...row.querySelectorAll<HTMLElement>('[data-block-id]')]
                      .find((candidate) => candidate.dataset['blockId'] === targetBlockId);
                const el = block ?? row;
                const expectedOffset = currentHit.exactKey ? cachedAnchor.offset : 0;
                const delta = (el.getBoundingClientRect().top - liveScroll.getBoundingClientRect().top) / cssZoomFactor() + expectedOffset;
                if (Math.abs(delta) >= 1) {
                  scrollToOffset(Math.max(0, liveScroll.scrollTop + delta), { align: 'start' });
                }
              }
              captureProseAnchor();
            };
            // Wait one full animation frame so the browser's post-rAF ResizeObserver
            // step delivers initial row measurements and TanStack Virtual applies its
            // own `applyScrollAdjustment` first, preventing double-compensation.
            initialScrollFrameRef.current = requestAnimationFrame(() => {
              initialScrollFrameRef.current = requestAnimationFrame(verifyCachedAnchor);
            });
          } else {
            captureProseAnchor();
          }
          return;
        }
        if (cachedAnchor.key !== undefined && state.hasMoreHistory && restoreReadingRef.current !== null) {
          cachePagingRestoreAbortRef.current?.abort();
          const ac = new AbortController();
          cachePagingRestoreAbortRef.current = ac;
          void restoreReadingRef.current(
            {
              anchor: {
                atEnd: false,
                key: cachedAnchor.key,
                offset: cachedAnchor.offset,
                memberId: cachedAnchor.memberId,
                turnId: cachedAnchor.turnId,
              },
              openFolds: [...effectiveOpenFoldsRef.current],
              cardForms: Object.fromEntries(cardFormsRef.current),
            },
            ac.signal,
          ).catch(() => undefined);
          return;
        }
        if (cachedAnchor.scrollTop !== undefined && activeCachedMeasurementsRef.current !== null) {
          syncContentHeight(virtualizer);
          scrollToOffset(Math.max(0, cachedAnchor.scrollTop), { align: 'start' });
          viewportAnchorRef.current = captureTranscriptAnchor(virtualizer, false, virtualNodesRef.current, false);
          return;
        }
      }
      landAtEnd();
      flushVirtualRange();
      // One more landing after the first measured frame, unless something
      // moved the viewport off the end in between (a floor jump, a reader
      // scroll) — that intent wins over the initial placement.
      initialScrollFrameRef.current = requestAnimationFrame(() => {
        initialScrollFrameRef.current = null;
        // First measurements keep the end pinned (following → compensate), so
        // a real distance past the threshold or an upward user gesture means
        // someone else moved it.
        if (!isFollowingBottom() || navRestorePendingRef.current) return;
        landAtEnd();
        viewportAnchorRef.current = { atEnd: true, key: undefined, offset: 0 };
      });
      viewportAnchorRef.current = { atEnd: true, key: undefined, offset: 0 };
      return;
    }
    if (measuredResetRef.current !== state.transcriptResetVersion) {
      measuredResetRef.current = state.transcriptResetVersion;
      const previousPending = pendingResetRestoreRef.current;
      if (previousPending?.frame !== null && previousPending?.frame !== undefined) {
        cancelAnimationFrame(previousPending.frame);
      }
      const anchor = previousPending?.anchor ?? viewportAnchorRef.current;
      // Keys survive a reset, so cached sizes stay valid for unchanged rows;
      // mounted rows whose content changed are re-read in place. (A full
      // `measure()` here would drop every cached size while mounted rows keep
      // their height — the observer then never fires and estimates stick.)
      reconcileMountedRows(virtualizer);
      pendingResetRestoreRef.current = {
        version: state.transcriptResetVersion,
        anchor,
        intent: readingIntentRef.current,
        frame: null,
      };
    }
    const pending = pendingResetRestoreRef.current;
    if (pending === null || pending.frame !== null) return;
    pending.frame = requestAnimationFrame(() => {
      if (pendingResetRestoreRef.current !== pending) return;
      if (readingIntentRef.current !== pending.intent) {
        pendingResetRestoreRef.current = null;
        return;
      }
      clearOlderIntent();
      const { anchor } = pending;
      if (anchor.atEnd) {
        landAtEnd();
        pendingResetRestoreRef.current = null;
        return;
      }
      // Reader was scrolled away from the end: NEVER snap to bottom on reset.
      // Recover by exact key, surviving fold member, same turn, or stay at the
      // top of the current window while keeping `atEnd = false`.
      releaseFollow();
      const survived = resolveSurvivingAnchor(anchor);
      if (survived !== undefined) {
        syncContentHeight(virtualizer);
        const offset = virtualizer.getOffsetForIndex(survived.index, 'start')?.[0] ?? 0;
        const survivedSize = virtualizer.measurementsCache[survived.index]?.size;
        const resolvedOffset = survived.exactKey
          ? (survivedSize !== undefined && survivedSize > 0 && anchor.offset > survivedSize
            ? Math.max(0, survivedSize - 1)
            : anchor.offset)
          : 0;
        const targetOffset = Math.max(0, offset + resolvedOffset);
        scrollToOffset(targetOffset, { align: 'start' });
        const targetNode = virtualNodesRef.current[survived.index];
        viewportAnchorRef.current = {
          atEnd: false,
          key: virtualNodeKey(targetNode),
          offset: resolvedOffset,
          ...anchorIdentityForNode(targetNode),
        };
      }
      pendingResetRestoreRef.current = null;
    });
  }, [loadError, loaded, visible, scrollElement, sessionCacheKey, state.hasMoreHistory, resolveAnchorRow, resolveSurvivingAnchor, state.transcriptResetVersion, virtualNodes.length, virtualizer, landAtEnd, flushVirtualRange, isFollowingBottom, initialScrollDoneRef, clearOlderIntent, releaseFollow, captureProseAnchor, syncContentHeight, scrollToOffset]);

  // ---- visibility: a hidden tab keeps its reader's place ----
  // While hidden the scroll box has no layout, so its scroll events report a
  // meaningless offset; the anchor captured before hiding is what counts.
  // Showing it again lands on the latest message when the reader was there
  // (the new rows that arrived meanwhile included), else restores the row.
  const wasVisibleRef = useRef(visible);
  useLayoutEffect(() => {
    const was = wasVisibleRef.current;
    wasVisibleRef.current = visible;
    if (!visible || was || !initialScrollDoneRef.current) return;
    const anchor = viewportAnchorRef.current;
    reconcileMountedRows(virtualizer);
    if (anchor.atEnd) {
      landAtEnd();
      // Recompute the visible virtual range synchronously before first paint so
      // revealing a hidden tab that grew while paused never flashes a 1-frame blank gap.
      flushVirtualRange();
      viewportAnchorRef.current = { atEnd: true, key: undefined, offset: 0 };
      if (typeof requestAnimationFrame === 'function') {
        if (initialScrollFrameRef.current !== null) cancelAnimationFrame(initialScrollFrameRef.current);
        initialScrollFrameRef.current = requestAnimationFrame(() => {
          initialScrollFrameRef.current = null;
          if (!visibleRef.current || !isFollowingBottom() || navRestorePendingRef.current) return;
          landAtEnd();
          viewportAnchorRef.current = { atEnd: true, key: undefined, offset: 0 };
        });
      }
    } else {
      releaseFollow();
      const survived = resolveSurvivingAnchor(anchor);
      if (survived !== undefined) {
        syncContentHeight(virtualizer);
        const offset = virtualizer.getOffsetForIndex(survived.index, 'start')?.[0] ?? 0;
        const targetOffset = Math.max(0, offset + (survived.exactKey ? anchor.offset : 0));
        scrollToOffset(targetOffset, { align: 'start' });
        flushVirtualRange();
        const targetNode = virtualNodesRef.current[survived.index];
        viewportAnchorRef.current = {
          atEnd: false,
          key: virtualNodeKey(targetNode),
          offset: survived.exactKey ? anchor.offset : 0,
          ...anchorIdentityForNode(targetNode),
        };
      }
    }
    if (sessionIdForLocate !== undefined) timelineBecameVisible(sessionIdForLocate, agentId);
  }, [visible, virtualizer, agentId, sessionIdForLocate, resolveSurvivingAnchor, landAtEnd, flushVirtualRange, isFollowingBottom, initialScrollDoneRef, releaseFollow, syncContentHeight, scrollToOffset]);

  // ---- unified locate entry (see lib/timelineLocate.ts) ----
  const liveRef = useRef({ loaded, loadError, hasMore: state.hasMoreHistory, fetchedOlder: state.fetchedOlder, olderError: state.olderError, coverage: state.historyCoverageKind, visible });
  liveRef.current = { loaded, loadError, hasMore: state.hasMoreHistory, fetchedOlder: state.fetchedOlder, olderError: state.olderError, coverage: state.historyCoverageKind, visible };
  const nextFrame = useCallback(() => new Promise<void>((resolve) => { requestAnimationFrame(() => { resolve(); }); }), []);
  // Where the last explicit locate put the reader. A repeated jump to the same
  // place is recognized from this (view geometry), not from the URL, so it does
  // not open another visit for a position the reader never left.
  const locateTargetRef = useRef<{ key: string; anchor: TranscriptViewportAnchor } | null>(null);
  const recordLocateTarget = useCallback((target: TimelineTarget): void => {
    locateTargetRef.current = { key: timelineTargetKey(target), anchor: { ...viewportAnchorRef.current } };
  }, []);
  const isAtRecordedTarget = useCallback((target: TimelineTarget): boolean => {
    const recorded = locateTargetRef.current;
    if (recorded === null || recorded.key !== timelineTargetKey(target)) return false;
    const anchor = viewportAnchorRef.current;
    if (anchor.atEnd !== recorded.anchor.atEnd) return false;
    if (anchor.atEnd) return true;
    return anchor.key !== undefined && anchor.key === recorded.anchor.key &&
      Math.abs(anchor.offset - recorded.anchor.offset) <= TRANSCRIPT_ANCHOR_SLACK_PX;
  }, []);
  // `quiet` (find steps): land on the row without the flash or the
  // whole-block centering — the find landing scrolls to the match itself.
  const locate = useCallback(async (
    target: TimelineTarget,
    options?: { quiet?: boolean; signal?: AbortSignal },
  ): Promise<LocateOutcome> => {
    const intent = ++readingIntentRef.current;
    clearOlderIntent();
    seekRequestRef.current?.abort();
    abortOlderRequest();
    const request = new AbortController();
    seekRequestRef.current = request;
    const signal = options?.signal === undefined ? request.signal : anySignal([request.signal, options.signal]);
    const cancelled = () => signal.aborted || intent !== readingIntentRef.current || !visibleRef.current;
    const cancelOutcome = (): LocateOutcome => ({ status: 'no-timeline' });
    while (!liveRef.current.loaded || !initialScrollDoneRef.current) {
      if (cancelled()) return cancelOutcome();
      if (liveRef.current.loadError !== undefined) return { status: 'load-failed' };
      await nextFrame();
    }
    if (cancelled()) return cancelOutcome();
    if (liveRef.current.loadError !== undefined) return { status: 'load-failed' };
    if (target.kind === 'latest') {
      if (target.respectReader === true && !viewportAnchorRef.current.atEnd) return { status: 'kept' };
      landAtEnd();
      viewportAnchorRef.current = { atEnd: true, key: undefined, offset: 0 };
      await nextFrame();
      if (cancelled()) return cancelOutcome();
      landAtEnd();
      viewportAnchorRef.current = { atEnd: true, key: undefined, offset: 0 };
      await nextFrame();
      if (cancelled()) return cancelOutcome();
      landAtEnd();
      viewportAnchorRef.current = { atEnd: true, key: undefined, offset: 0 };
      locateTargetRef.current = { key: timelineTargetKey(target), anchor: { ...viewportAnchorRef.current } };
      return { status: 'found' };
    }
    releaseFollow();
    const turnHintKey = target.kind === 'turn' && sessionIdForLocate !== undefined
      ? `${sessionIdForLocate}\0${agentId}\0${normalizeTurnId(target.turnId)}`
      : undefined;
    const turnHint = turnHintKey === undefined ? undefined : turnLocateHints.get(turnHintKey);
    const resolve = (): { index: number; foldId?: string; blockId?: string } | undefined => {
      const { blocks, turns, subagents } = locateIndexFor(virtualNodesRef.current);
      switch (target.kind) {
        case 'block':
        case 'annotation': {
          const blockId = blocks.has(target.blockId) || target.kind === 'annotation'
            ? target.blockId : blockIdForMessage(stateRef.current.blocks, target.blockId);
          return blockId && blocks.has(blockId) ? { ...blocks.get(blockId)!, blockId } : undefined;
        }
        case 'turn': {
          const normalized = normalizeTurnId(target.turnId);
          if (turnHint !== undefined) {
            const precise = findTurnHintMatch(virtualNodesRef.current, normalized, turnHint);
            if (precise !== undefined) return precise;
          }
          const index = turns.get(normalized);
          return index === undefined ? undefined : { index };
        }
        case 'subagent': {
          const hit = subagents.get(target.agentId);
          // Land on the card itself, even when it sits inside a fold or group.
          return hit === undefined ? undefined : { ...hit, blockId: `subagent-${target.agentId}` };
        }
        case 'interaction':
          for (const blockId of [`approval-${target.id}`, `question-${target.id}`]) {
            const hit = blocks.get(blockId);
            if (hit !== undefined) return { ...hit, blockId };
          }
          return undefined;
      }
    };
    let hit = resolve();
    while (hit === undefined) {
      if (cancelled()) return cancelOutcome();
      if (liveRef.current.loadError !== undefined) return { status: 'load-failed' };
      const structure = target.kind === 'turn' ? undefined : await readSeekStructure(signal);
      if (cancelled()) return cancelOutcome();
      if (liveRef.current.loadError !== undefined) return { status: 'load-failed' };
      const currentCtrlState = typeof controller?.getAgentState === 'function' ? controller.getAgentState(agentId) : undefined;
      const currentHasMore = currentCtrlState?.hasMoreHistory ?? liveRef.current.hasMore;
      const currentOlderError = currentCtrlState !== undefined ? currentCtrlState.olderError : liveRef.current.olderError;
      if (structure === undefined && !currentHasMore) {
        return { status: currentOlderError !== undefined ? 'load-failed' : 'not-found' };
      }
      let loadKind: 'advanced' | 'exhausted' | 'preparing' | 'failed' | 'cancelled' | undefined;
      const loadedMore = structure ?? (target.kind === 'turn' && controller !== undefined
        ? await (async () => {
          const result = await controller.locateTurn(agentId, normalizeTurnId(target.turnId), signal);
          loadKind = result.kind;
          if (result.changed) return true;
          if (result.kind !== 'preparing' || cancelled()) return false;
          await new Promise<void>((resolve) => { setTimeout(resolve, 80); });
          return !cancelled();
        })()
        : controller !== undefined
          ? await (async () => {
            const result = await controller.loadOlderHistory(agentId, signal);
            loadKind = result.kind;
            if (result.changed) return true;
            if (result.kind !== 'preparing' || cancelled()) return false;
            await new Promise<void>((resolve) => { setTimeout(resolve, 80); });
            return !cancelled();
          })()
          : await loadOlderRef.current(signal));
      if (loadedMore) {
        for (let frame = 0; frame < (target.kind === 'turn' && controller !== undefined ? 2 : 4); frame += 1) {
          await nextFrame();
          if (cancelled()) return cancelOutcome();
        }
      } else if (cancelled() || loadKind === 'cancelled') {
        return cancelOutcome();
      }
      const postCtrlState = typeof controller?.getAgentState === 'function' ? controller.getAgentState(agentId) : undefined;
      const postHasMore = postCtrlState?.hasMoreHistory ?? liveRef.current.hasMore;
      const postOlderError = postCtrlState !== undefined ? postCtrlState.olderError : liveRef.current.olderError;
      if (loadKind === 'failed' || liveRef.current.loadError !== undefined || (loadKind !== 'exhausted' && postOlderError !== undefined)) {
        return { status: 'load-failed' };
      }
      hit = resolve();
      if (!loadedMore && hit === undefined) {
        return { status: loadKind === 'exhausted' || !postHasMore ? 'not-found' : 'load-failed' };
      }
    }
    if (hit.foldId !== undefined) {
      const foldId = hit.foldId;
      setOpenFolds((previous) => (previous.has(foldId) ? previous : new Set(previous).add(foldId)));
      await nextFrame();
    }
    // Row first (virtualized: it may not be mounted), then the exact element
    // (a fold member or an annotation mark inside a tall row).
    if (cancelled()) return cancelOutcome();
    hit = resolve();
    if (hit === undefined) return { status: 'not-found' };
    let requestedIndex = hit.index;
    scrollToIndex(requestedIndex, { align: 'center' });
    let element: HTMLElement | null = null;
    for (let frame = 0; frame < 120 && element === null; frame += 1) {
      await nextFrame();
      if (cancelled()) return cancelOutcome();
      hit = resolve();
      const scroll = scrollRef.current;
      if (scroll === null) return cancelOutcome();
      if (hit === undefined) return { status: 'not-found' };
      // Let the virtualizer settle its existing scroll; only a changed row
      // index needs a new request, not a reset of its reconciliation each frame.
      if (hit.index !== requestedIndex) {
        requestedIndex = hit.index;
        scrollToIndex(requestedIndex, { align: 'center' });
      }
      const row = scroll.querySelector<HTMLElement>(`[data-transcript-virtual-item][data-index="${hit.index}"]`);
      if (row === null) continue;
      const blockId = hit.blockId;
      element =
        target.kind === 'annotation'
          ? ([...row.querySelectorAll<HTMLElement>('[data-annotation-ref]')].find(
            (mark) => mark.dataset['annotationRef'] === target.annotationId && mark.tagName === 'MARK',
          ) ?? null)
          : blockId === undefined
            ? row
            : ([...row.querySelectorAll<HTMLElement>('[data-block-id]')].find(
              (candidate) => candidate.dataset['blockId'] === blockId,
            ) ?? row);
    }
    if (element === null) return { status: 'not-found' };
    if (cancelled()) return cancelOutcome();
    if (turnHintKey !== undefined) turnLocateHints.delete(turnHintKey);
    if (options?.quiet === true) return { status: 'found' };
    const releaseScrollIntoViewHold = holdProgrammaticScroll();
    try {
      element.scrollIntoView?.({ block: 'center' });
      recordProgrammaticWrite();
    } finally {
      releaseScrollIntoViewHold();
    }
    captureProseAnchor();
    viewportAnchorRef.current = captureTranscriptAnchor(virtualizer, false, virtualNodesRef.current, isFollowingBottom());
    if (target.kind === 'annotation') element.focus({ preventScroll: true });
    recordLocateTarget(target);
    const flashed = element;
    flashed.classList.add('settings-card-flash');
    window.setTimeout(() => { flashed.classList.remove('settings-card-flash'); }, 1800);
    return { status: 'found' };
  }, [virtualizer, readSeekStructure, controller, agentId, isFollowingBottom, landAtEnd, initialScrollDoneRef, clearOlderIntent, abortOlderRequest, releaseFollow, captureProseAnchor, scrollToIndex, holdProgrammaticScroll, recordProgrammaticWrite, nextFrame, recordLocateTarget, sessionIdForLocate]);
  const locateFloorBlock = useCallback(
    (blockId: string) => { void locate({ kind: 'block', blockId }); },
    [locate],
  );
  useEffect(() => {
    if (sessionIdForLocate === undefined) return undefined;
    return registerTimelineLocator(sessionIdForLocate, agentId, {
      // `hidden` tabpanels and display:none panels both leave the box
      // unrendered; either means the timeline is not what the reader sees.
      isVisible: () => {
        const element = scrollRef.current ?? surfaceRef.current;
        if (!liveRef.current.visible || element === null || !element.isConnected) return false;
        return element.closest('[hidden], [style*="display: none"]') === null;
      },
      locate: (target, options) => locate(target, options),
      isAtTarget: isAtRecordedTarget,
    });
  }, [sessionIdForLocate, agentId, locate, isAtRecordedTarget]);
  const handleLocateDispatch = useCallback((target: string) => {
    if (target.startsWith('subagent-')) {
      void locate({ kind: 'block', blockId: target });
      return;
    }
    void locate({ kind: 'subagent', agentId: target });
  }, [locate]);

  // ---- per-visit reading snapshot (see lib/navViewState.ts) ----
  // The reader's place belongs to a visit, not to the page: coming back to an
  // earlier visit restores that visit's own anchor and folds, while a new visit
  // still starts at the latest message.
  const [readingRestoreFailed, setReadingRestoreFailed] = useState<string | null>(null);
  const departingReadingAnchorRef = useRef<TranscriptViewportAnchor | null>(null);
  const readingKey = sessionIdForLocate === undefined ? 'timeline:unsessioned' : timelineSnapshotKey(sessionIdForLocate, agentId);
  const restoreReading = useCallback(async (snapshot: TimelineReadingSnapshot, restoreSignal: AbortSignal): Promise<void> => {
    setReadingRestoreFailed(null);
    const intent = ++readingIntentRef.current;
    clearOlderIntent();
    seekRequestRef.current?.abort();
    abortOlderRequest();
    const request = new AbortController();
    seekRequestRef.current = request;
    const signal = anySignal([request.signal, restoreSignal]);
    let lastLoadKind: 'advanced' | 'exhausted' | 'preparing' | 'failed' | 'cancelled' | undefined;
    const cancelled = () => lastLoadKind === 'cancelled' || signal.aborted || intent !== readingIntentRef.current || !visibleRef.current ||
      (scrollRef.current !== null && !scrollRef.current.isConnected);
    const liveOlderState = () => {
      const ctrlState = typeof controller?.getAgentState === 'function' ? controller.getAgentState(agentId) : undefined;
      return {
        hasMore: ctrlState?.hasMoreHistory ?? liveRef.current.hasMore,
        olderError: ctrlState !== undefined ? ctrlState.olderError : liveRef.current.olderError,
        contentRefs: ctrlState?.contentRefs ?? stateRef.current.contentRefs,
      };
    };
    const anchorFallback = { memberId: snapshot.anchor.memberId, turnId: snapshot.anchor.turnId };
    const adapter: TimelineReadingAdapter = {
      applyFolds: async (value) => {
        setOpenFolds(new Set(value.openFolds));
        setCardForms(new Map(Object.entries(value.cardForms ?? {})));
        // Two measured frames: the restored folds change the row set the
        // anchor key has to resolve against.
        await nextFrame();
        await nextFrame();
      },
      hasAnchor: (key) => resolveAnchorRow(key, anchorFallback) !== undefined,
      hasMore: () => {
        if (lastLoadKind === 'exhausted') return false;
        const current = liveOlderState();
        return (
          current.hasMore ||
          current.olderError !== undefined ||
          (controller === undefined && liveRef.current.coverage === 'unknown' && !liveRef.current.fetchedOlder) ||
          current.contentRefs?.some((ref) => ref.source.kind === 'turn' && ref.path[0] === 'steps') === true
        );
      },
      loadOlder: async () => {
        lastLoadKind = undefined;
        const structure = await readSeekStructure(signal);
        if (cancelled()) return false;
        if (structure !== undefined) return structure;
        if (controller !== undefined) {
          const result = await controller.loadOlderHistory(agentId, signal);
          lastLoadKind = result.kind;
          if (result.changed || cancelled()) return result.changed;
          if (result.kind !== 'preparing') return false;
          await new Promise<void>((resolve) => { setTimeout(resolve, 80); });
          return !cancelled();
        }
        return loadOlderRef.current(signal);
      },
      hasLoadError: () => lastLoadKind === 'failed' || (lastLoadKind !== 'exhausted' && liveOlderState().olderError !== undefined),
      nextFrame,
      restoreAnchor: async (anchor) => {
        // The saved anchor is the reader's place even while this timeline sits
        // in a hidden tab: showing it again re-applies it (visibility effect).
        viewportAnchorRef.current = {
          atEnd: anchor.atEnd,
          key: anchor.key,
          offset: anchor.offset,
          memberId: anchor.memberId,
          turnId: anchor.turnId,
        };
        if (!visibleRef.current) return;
        if (anchor.atEnd) {
          landAtEnd();
          return;
        }
        releaseFollow();
        const hit = anchor.key === undefined ? undefined : resolveAnchorRow(anchor.key, anchorFallback);
        if (hit === undefined) return;
        if (hit.foldId !== undefined) {
          // Same automatic reveal the locate entry performs: the reader's row
          // is inside a fold now, so that fold opens for this visit.
          const foldId = hit.foldId;
          setOpenFolds((previous) => (previous.has(foldId) ? previous : new Set(previous).add(foldId)));
          await nextFrame();
        }
        if (cancelled()) return;
        const resolve = () => anchor.key === undefined ? undefined : resolveAnchorRow(anchor.key, anchorFallback);
        const current = resolve();
        const restoredOffset = current?.exactKey === false ? 0 : anchor.offset;
        const releaseRestoreHold = holdProgrammaticScroll();
        try {
          syncContentHeight(virtualizer);
          const offset = current === undefined ? undefined : virtualizer.getOffsetForIndex(current.index, 'start')?.[0];
          if (offset !== undefined) scrollToOffset(Math.max(0, offset + restoredOffset), { align: 'start' });
          await settleRestoredAnchor(scrollRef.current, resolve, restoredOffset, cancelled, virtualizer, 1, scrollOps);
        } finally {
          releaseRestoreHold();
        }
        captureProseAnchor();
      },
      beginRestore: () => {
        navRestorePendingRef.current = true;
        if (initialScrollFrameRef.current !== null) {
          cancelAnimationFrame(initialScrollFrameRef.current);
          initialScrollFrameRef.current = null;
        }
      },
      endRestore: (outcome) => {
        if (restoreSignal.aborted || (outcome.status !== 'found' && outcome.status !== 'not-found' && intent === readingIntentRef.current)) return;
        navRestorePendingRef.current = false;
        navRestoredVisitRef.current = navVisitRef.current;
        initialScrollDoneRef.current = true;
        measuredResetRef.current = state.transcriptResetVersion;
        const scroll = scrollRef.current;
        if (
          visibleRef.current &&
          isFollowingBottom() &&
          scroll !== null &&
          scroll.isConnected &&
          scroll.clientHeight > 0 &&
          scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop > 0.5
        ) {
          landAtEnd();
        }
      },
      isCancelled: cancelled,
    };
    const outcome = await restoreTimelineReading(snapshot, adapter);
    if (cancelled()) return;
    if (outcome.status === 'found') {
      // Focus returns to the reading surface when the control that started the
      // jump is gone (a removed trigger leaves focus on <body>).
      const active = document.activeElement;
      if (active === null || active === document.body) scrollRef.current?.focus({ preventScroll: true });
      return;
    }
    if (outcome.status === 'not-found') {
      // History reached the beginning cleanly without a load error: settle at
      // the top of the available timeline instead of showing a false load-error
      // toast or a retry pill that cannot find a removed/rekeyed anchor.
      releaseFollow();
      if (virtualNodesRef.current.length > 0) {
        scrollToOffset(0, { align: 'start' });
        const firstNode = virtualNodesRef.current[0];
        viewportAnchorRef.current = {
          atEnd: false,
          key: virtualNodeKey(firstNode),
          offset: 0,
          ...anchorIdentityForNode(firstNode),
        };
      }
      return;
    }
    const failure = t('locate.failedLoad');
    setReadingRestoreFailed(failure);
    throw new Error(failure);
  }, [nextFrame, resolveAnchorRow, state.transcriptResetVersion, t, virtualizer, readSeekStructure, controller, agentId, isFollowingBottom, landAtEnd, initialScrollDoneRef, clearOlderIntent, abortOlderRequest, releaseFollow, captureProseAnchor, holdProgrammaticScroll, syncContentHeight, scrollToOffset, scrollOps]);
  restoreReadingRef.current = restoreReading;
  const reading = useNavSnapshotAdapter<TimelineReadingSnapshot>(readingKey, {
    // Reading a place back only makes sense once this transcript has rows: a
    // not-yet-loaded timeline would page history for an anchor it cannot see.
    ready: loaded && loadError === undefined && visible,
    capture: () => ({
      anchor: departingReadingAnchorRef.current ?? (visibleRef.current && scrollRef.current?.isConnected === true && virtualizer.scrollElement === scrollRef.current
        ? captureTranscriptAnchor(virtualizer, true, virtualNodesRef.current, isFollowingBottom()) : { ...(navViewportAnchorRef.current ?? viewportAnchorRef.current) }),
      openFolds: [...openFolds],
      cardForms: Object.fromEntries(cardForms),
    }),
    restore: (snapshot, signal) => restoreReading(snapshot, signal),
    onRestoreError: () => { setReadingRestoreFailed((previous) => previous ?? t('locate.failedLoad')); },
  });
  navVisitRef.current = reading.visitId;
  // A fresh visit with no saved snapshot is already settled for this visitId;
  // mark it restored so capturing a snapshot later (e.g. when a PreviewWorkspace
  // tab hides and reveals on the same visitId) never traps navRestorePendingRef=true.
  if (reading.visitId !== null && !reading.hasSnapshot && loaded && loadError === undefined && visible) {
    navRestoredVisitRef.current = reading.visitId;
  }
  navRestorePendingRef.current =
    reading.hasSnapshot && navRestoredVisitRef.current !== reading.visitId;

  useLayoutEffect(() => {
    committedCacheStateRef.current = {
      key: sessionCacheKey,
      loaded,
      loadError,
      readingRestoreFailed,
      resetVersion: state.transcriptResetVersion,
      openFolds: effectiveOpenFolds,
      cardForms,
      virtualNodes,
    };
  }, [sessionCacheKey, loaded, loadError, readingRestoreFailed, state.transcriptResetVersion, effectiveOpenFolds, cardForms, virtualNodes]);

  const persistSessionCache = useCallback((targetKey: string | null) => {
    if (targetKey === null) return;
    const committed = committedCacheStateRef.current;
    if (
      committed.key !== targetKey ||
      !committed.loaded ||
      committed.loadError !== undefined ||
      committed.readingRestoreFailed !== null
    ) {
      return;
    }
    const instance = virtualizerRef.current;
    const scroll = scrollRef.current;
    const sameLiveKey = sessionCacheKeyRef.current === targetKey;
    const hasLiveBox =
      sameLiveKey &&
      scroll !== null &&
      scroll.isConnected &&
      scroll.clientHeight > 0 &&
      instance !== null &&
      instance.scrollElement === scroll;
    const existing = peekTranscriptSessionCache(targetKey);
    const rawMeasured = instance !== null
      ? captureMeasuredItemSizes(instance, EXCLUDED_SESSION_CACHE_ROW_KEYS)
      : new Map<string, number>();
    let measured = rawMeasured;
    if (!sameLiveKey && rawMeasured.size > 0) {
      const committedKeys = new Set(committed.virtualNodes.map(virtualNodeKey));
      measured = new Map<string, number>();
      for (const [key, size] of rawMeasured) {
        if (committedKeys.has(key)) measured.set(key, size);
      }
    }
    const viewportWidth =
      hasLiveBox && scroll.clientWidth > 0
        ? scroll.clientWidth
        : lastLaidOutViewportWidthRef.current > 0
          ? lastLaidOutViewportWidthRef.current
          : (existing?.viewportWidth ?? 0);
    const measurementsByKey =
      measured.size > 0
        ? measured
        : existing !== undefined &&
            existing.transcriptResetVersion === committed.resetVersion &&
            (viewportWidth <= 0 ||
              existing.viewportWidth <= 0 ||
              Math.abs(existing.viewportWidth - viewportWidth) <= TRANSCRIPT_CACHE_WIDTH_TOLERANCE_PX)
          ? existing.measurementsByKey
          : measured;
    const capturedAnchor: TranscriptViewportAnchor =
      hasLiveBox
        ? captureTranscriptAnchor(instance, true, committed.virtualNodes, isFollowingBottom())
        : (departingReadingAnchorRef.current ?? navViewportAnchorRef.current ?? viewportAnchorRef.current);
    const scrollTop =
      hasLiveBox
        ? scroll.scrollTop
        : (lastLaidOutScrollTopRef.current ?? existing?.scrollAnchor.scrollTop);
    setTranscriptSessionCache(targetKey, {
      measurementsByKey,
      viewportWidth,
      transcriptResetVersion: committed.resetVersion,
      openFolds: new Set(committed.openFolds),
      cardForms: new Map(committed.cardForms),
      scrollAnchor: {
        atEnd: capturedAnchor.atEnd,
        key: capturedAnchor.key,
        memberId: capturedAnchor.memberId,
        turnId: capturedAnchor.turnId,
        offset: capturedAnchor.offset,
        scrollTop,
      },
    });
  }, [isFollowingBottom]);

  // Freeze source geometry before the virtualizer's layout cleanup detaches
  // its scroll element and publishes a temporary end anchor.
  useInsertionEffect(() => () => {
    readingIntentRef.current += 1;
    clearOlderIntent();
    const committed = committedCacheStateRef.current;
    const sameKey = committed.key !== null && sessionCacheKeyRef.current === committed.key;
    departingReadingAnchorRef.current =
      sameKey && visibleRef.current && scrollRef.current?.isConnected === true && virtualizer.scrollElement === scrollRef.current
        ? captureTranscriptAnchor(virtualizer, true, committed.virtualNodes, isFollowingBottom())
        : navViewportAnchorRef.current;
  }, [reading.visitId, virtualizer, isFollowingBottom, clearOlderIntent]);
  // Capture the latest live reading anchor and persist the 16-session LRU cache
  // entry before unmount, cache-key change, or hiding (`visible: true -> false`),
  // while the scroll box still has live layout.
  useInsertionEffect(() => {
    if (!visible) return undefined;
    return () => {
      const instance = virtualizerRef.current;
      const scroll = scrollRef.current;
      const committed = committedCacheStateRef.current;
      const sameKey = sessionCacheKeyRef.current === sessionCacheKey;
      const committedMatches = committed.key === sessionCacheKey;
      // Only read the live scroll DOM when the cache key did not swap in place
      // (same-key hide or unmount): on an in-place Process <-> Message or
      // session swap, React's bottom-up commitMutationEffects has already
      // mutated child `[data-row-key]` DOM nodes and `virtualizer.options` to
      // the incoming view, so we must persist from the departing view's saved
      // `navViewportAnchorRef` and `lastLaidOutScrollTopRef` instead.
      if (
        sameKey &&
        committedMatches &&
        initialScrollDoneRef.current &&
        scroll !== null &&
        scroll.isConnected &&
        scroll.clientHeight > 0 &&
        instance !== null &&
        instance.scrollElement === scroll
      ) {
        const following = isFollowingBottom();
        const committedNodes = committed.virtualNodes;
        viewportAnchorRef.current = captureTranscriptAnchor(instance, false, committedNodes, following);
        navViewportAnchorRef.current = captureTranscriptAnchor(instance, true, committedNodes, following);
        lastLaidOutScrollTopRef.current = scroll.scrollTop;
        if (scroll.clientWidth > 0) {
          viewportWidthRef.current = scroll.clientWidth;
          lastLaidOutViewportWidthRef.current = scroll.clientWidth;
        }
      }
      if (sessionCacheKey !== null) {
        persistSessionCache(sessionCacheKey);
      }
    };
  }, [sessionCacheKey, visible, persistSessionCache, isFollowingBottom, initialScrollDoneRef]);
  useLayoutEffect(() => {
    departingReadingAnchorRef.current = null;
  }, [reading.visitId]);
  useEffect(() => { setReadingRestoreFailed(null); }, [reading.visitId]);
  useEffect(() => () => {
    seekRequestRef.current?.abort();
    cachePagingRestoreAbortRef.current?.abort();
    abortOlderRequest();
  }, [reading.visitId, visible, abortOlderRequest]);
  useTimelineVisitLocator(sessionIdForLocate, agentId);

  // ---- find in this conversation (Ctrl/⌘+F; lib/timelineFind.ts) ----
  const [findRequest, setFindRequest] = useState<{ prefill?: string; nonce: number } | null>(null);
  const [findHighlightActive, setFindHighlightActive] = useState(false);
  const [findIncludeToolOutput, setFindIncludeToolOutput] = useState(false);
  const findReturnFocusRef = useRef<HTMLElement | null>(null);
  const findStepRef = useRef<((direction: 1 | -1) => void) | null>(null);
  const [findReveal] = useState(createFindRevealStore);
  const [findOwner] = useState(() => Symbol('transcript-find'));
  const findOpen = findRequest !== null;
  // Find reads what the rows show. A message-view activity summary is one
  // collapsed line, but the tool output inside it is loaded and the tool
  // checkbox selects it: it is searched here too, and the items carry the
  // "process view only" mark that routes their landing below.
  const findSourceNodes = view === 'message' ? baseMessageNodes : baseProcessNodes;
  const findItems = useMemo(
    () => (findOpen
      ? buildFindItems(findSourceNodes, true)
      : []),
    [findOpen, findSourceNodes],
  );
  const loadedTurns = useMemo(() => {
    const turns = new Set<number>();
    for (const item of findItems) {
      const ordinal = turnOrdinal(item.turnId);
      if (ordinal !== undefined) turns.add(ordinal);
    }
    return turns;
  }, [findItems]);
  const findHostRef = useRef<FindHost | null>(null);
  useEffect(() => {
    const host: FindHost = {
      isVisible: () => {
        const scroll = scrollRef.current;
        if (!liveRef.current.visible || scroll === null || !scroll.isConnected) return false;
        return scroll.closest('[hidden], [style*="display: none"]') === null;
      },
      root: () => scrollRef.current?.parentElement ?? null,
      open: ({ prefill, returnFocus }) => {
        // Re-pressing Ctrl+F inside the bar keeps the original return target.
        if (returnFocus !== null && returnFocus.closest('[data-find-bar]') === null) findReturnFocusRef.current = returnFocus;
        setFindRequest((previous) => ({ prefill, nonce: (previous?.nonce ?? 0) + 1 }));
      },
      step: (direction, returnFocus) => {
        if (findStepRef.current !== null) findStepRef.current(direction);
        else host.open({ returnFocus });
      },
      lastUsedAt: 0,
    };
    findHostRef.current = host;
    const unregister = registerFindHost(host);
    const box = scrollRef.current?.parentElement;
    const touch = () => { host.lastUsedAt = Date.now(); };
    box?.addEventListener('pointerdown', touch, true);
    box?.addEventListener('focusin', touch);
    return () => {
      unregister();
      box?.removeEventListener('pointerdown', touch, true);
      box?.removeEventListener('focusin', touch);
    };
  }, [loaded, loadError]);
  const clearFindPaint = useCallback(() => {
    paintFindHighlights(findOwner, [], undefined);
    scrollRef.current?.querySelectorAll<HTMLElement>('[data-virtual-table-scroll]').forEach((el) => {
      delete el.dataset['findTargetRow'];
      delete el.dataset['findTargetOcc'];
    });
  }, [findOwner]);
  const closeFind = useCallback(() => {
    setFindRequest(null);
    setFindHighlightActive(false);
    setFindIncludeToolOutput(false);
    findStepRef.current = null;
    clearFindPaint();
    const target = findReturnFocusRef.current;
    findReturnFocusRef.current = null;
    // Back to where Ctrl+F was pressed (the composer included); a target that
    // left the page falls back to the timeline itself.
    if (target !== null && target.isConnected) target.focus({ preventScroll: true });
    else scrollRef.current?.focus({ preventScroll: true });
  }, [clearFindPaint]);
  useEffect(() => clearFindPaint, [clearFindPaint]);

  // The current match, re-resolved against the DOM on every paint: rows
  // remount as the virtualizer scrolls, so a stored Range would go stale.
  const findCurrentRef = useRef<{ match: FindMatch; pattern: RegExp; rangeKey?: string } | null>(null);
  const findLandTokenRef = useRef(0);
  const findScope = useCallback((match: FindMatch): HTMLElement | null => {
    const scroll = scrollRef.current;
    if (scroll === null) return null;
    const selector = match.item.toolCallId !== undefined
      ? attrSelector('data-tool-id', match.item.toolCallId)
      : attrSelector('data-block-id', match.item.blockId);
    return scroll.querySelector<HTMLElement>(selector);
  }, []);
  const paintFind = useCallback((): Range | undefined => {
    const scroll = scrollRef.current;
    const current = findCurrentRef.current;
    if (scroll === null || current === null) {
      clearFindPaint();
      return undefined;
    }
    const row = findScope(current.match);
    const scope = current.rangeKey === undefined ? row : [...(row?.querySelectorAll<HTMLElement>('[data-content-range-key]') ?? [])].find((element) => element.dataset['contentRangeKey'] === current.rangeKey) ?? null;
    const rangesForItem = (root: HTMLElement | null, item: FindItem): Range[] => {
      if (root === null) return [];
      if (item.textSelector === undefined) return findRanges(root, current.pattern);
      return [...root.querySelectorAll<HTMLElement>(item.textSelector)].flatMap((field) => findRanges(field, current.pattern));
    };
    const all = rangesForItem(scope, current.match.item);
    // An opened row repeats its first line in the summary above the body;
    // the current match is the one in the body the model text came from.
    // Rendering can also drop or add text around the model's (labels,
    // markup), so the occurrence is clamped to what the row really shows.
    const inBody = all.filter((candidate) => candidate.startContainer.parentElement?.closest('[data-activity-toggle]') === null);
    const own = inBody.length > 0 ? inBody : all;
    let range: Range | undefined;
    const targetedTable = scope?.querySelector<HTMLElement>('[data-virtual-table-scroll][data-find-target-row]') ?? null;
    if (targetedTable !== null) {
      const targetRowIndex = targetedTable.dataset['findTargetRow'];
      const targetOcc = Number(targetedTable.dataset['findTargetOcc'] ?? '0');
      const targetRow = targetRowIndex !== undefined
        ? targetedTable.querySelector<HTMLElement>(`tbody tr[data-index="${targetRowIndex}"]`)
        : null;
      if (targetRow !== null) {
        const rowRanges = findRanges(targetRow, current.pattern);
        range = rowRanges.length === 0 ? undefined : rowRanges[Math.min(Math.max(0, targetOcc), rowRanges.length - 1)];
      }
    } else {
      let adjustedOccurrence = current.match.occurrence;
      if (scope !== null && own.length > 0) {
        const virtualTables = scope.querySelectorAll<HTMLElement>('[data-virtual-table-scroll]');
        if (virtualTables.length > 0) {
          for (const vTable of virtualTables) {
            const detail = { pattern: current.pattern, count: -1 };
            vTable.dispatchEvent(new CustomEvent('kiki:count-table-matches', { detail }));
            if (detail.count < 0) continue;
            const domMatchesInTable = own.filter((r) => vTable.contains(r.startContainer)).length;
            if (adjustedOccurrence >= detail.count) {
              adjustedOccurrence -= detail.count - domMatchesInTable;
            } else {
              break;
            }
          }
        }
      }
      range = own.length === 0 ? undefined : own[Math.min(Math.max(0, adjustedOccurrence), own.length - 1)];
    }
    const others = findItems.filter((item) => !item.toolOutput || findIncludeToolOutput).flatMap((item) => rangesForItem(findScope({ item, occurrence: 0, start: 0 }), item)).filter((candidate) =>
      range === undefined ||
      candidate.compareBoundaryPoints(Range.START_TO_START, range) !== 0 ||
      candidate.compareBoundaryPoints(Range.END_TO_END, range) !== 0);
    paintFindHighlights(findOwner, others, range);
    return range;
  }, [clearFindPaint, findOwner, findScope, findItems, findIncludeToolOutput]);
  const landFind = useCallback(async (match: FindMatch, pattern: RegExp, contentRange?: { ref: ContentRef; offset: number }): Promise<boolean> => {
    const token = findLandTokenRef.current + 1;
    findLandTokenRef.current = token;
    findCurrentRef.current = { match: contentRange === undefined ? match : { ...match, occurrence: 0 }, pattern, rangeKey: contentRange === undefined ? undefined : JSON.stringify([contentRange.ref.source, contentRange.ref.path, contentRange.ref.revision]) };
    setFindHighlightActive(true);
    findReveal.set(match.item.reveal);
    const outcome = await locate({ kind: 'block', blockId: match.item.blockId }, { quiet: true });
    if (findLandTokenRef.current !== token) return false;
    if (outcome.status !== 'found') {
      paintFind();
      return false;
    }
    // The row's own disclosure opens on the next commit; wait for its text.
    let range: Range | undefined;
    for (let frame = 0; frame < (contentRange === undefined ? 12 : 60); frame += 1) {
      const matchScope = findScope(match);
      if (contentRange === undefined) {
        matchScope?.querySelectorAll('[data-virtual-tool-text]').forEach((element) => { element.dispatchEvent(new CustomEvent('kiki:reveal-tool-match', { detail: { pattern, occurrence: match.occurrence } })); });
        matchScope?.querySelectorAll('[data-virtual-table-scroll]').forEach((element) => { element.dispatchEvent(new CustomEvent('kiki:reveal-table-match', { detail: { pattern, occurrence: match.occurrence, blockRoot: matchScope } })); });
      } else {
        matchScope?.querySelectorAll('[data-content-range-text] > div').forEach((element) => { element.dispatchEvent(new CustomEvent('kiki:reveal-content-match', { detail: { key: JSON.stringify([contentRange.ref.source, contentRange.ref.path, contentRange.ref.revision]), offset: contentRange.offset } })); });
      }
      range = paintFind();
      if (range !== undefined) break;
      await nextFrame();
      if (findLandTokenRef.current !== token) return false;
    }
    if (range !== undefined && rangeIsClipped(range)) {
      findReveal.set([...match.item.reveal, `clamp:${match.item.blockId}`]);
      await nextFrame();
      await nextFrame();
      if (findLandTokenRef.current !== token) return false;
      range = paintFind();
    }
    const scroll = scrollRef.current;
    if (range === undefined || scroll === null) return false;
    const releaseFindHold = holdProgrammaticScroll('navigation');
    try {
      scrollRangeIntoView(range, scroll);
      recordProgrammaticWrite('navigation');
    } finally {
      releaseFindHold();
    }
    captureProseAnchor();
    viewportAnchorRef.current = captureTranscriptAnchor(virtualizer, false, virtualNodesRef.current, isFollowingBottom());
    paintFind();
    return true;
  }, [findReveal, locate, findScope, paintFind, virtualizer, isFollowingBottom, captureProseAnchor, holdProgrammaticScroll, recordProgrammaticWrite, nextFrame]);
  const handleFindClear = useCallback(() => {
    findLandTokenRef.current += 1;
    findCurrentRef.current = null;
    setFindHighlightActive(false);
    clearFindPaint();
  }, [clearFindPaint]);
  // Start from the first match at or below the top of what the reader sees.
  const findStartIndex = useCallback((matches: readonly FindMatch[]) => {
    const top = virtualizer.getVirtualItemForOffset(virtualizer.scrollOffset ?? 0)?.index ?? 0;
    const { blocks: rows } = locateIndexFor(virtualNodesRef.current);
    const at = matches.findIndex((match) => (rows.get(match.item.blockId)?.index ?? -1) >= top);
    return at === -1 ? 0 : at;
  }, [virtualizer]);
  const findLocateTurn = useCallback(async (ordinal: number) => {
    const outcome = await locate({ kind: 'turn', turnId: normalizeTurnId(ordinal) });
    return outcome.status === 'found';
  }, [locate]);
  const findLoadOlder = useCallback(() => loadOlderRef.current(), []);
  // Rows mount and unmount as the reader scrolls: repaint what is on screen.
  // Strictly dormant when Find is closed or has no active query/match so normal
  // streaming runs with zero transcript-wide MutationObservers.
  useEffect(() => {
    if (!findOpen || !findHighlightActive) return undefined;
    const content = scrollRef.current;
    if (content === null) return undefined;
    let frame: number | null = null;
    const schedule = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        if (findCurrentRef.current !== null) paintFind();
      });
    };
    const observer = new MutationObserver(schedule);
    observer.observe(content, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [findOpen, findHighlightActive, paintFind]);
  // Esc with focus back in the timeline (after clicking a result) closes too.
  const handleFindKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!findOpen || event.key !== 'Escape' || event.defaultPrevented) return;
    if (event.target instanceof HTMLElement && event.target.closest('input, textarea, [contenteditable="true"]') !== null) return;
    event.preventDefault();
    event.stopPropagation();
    closeFind();
  }, [findOpen, closeFind]);

  // The message view asked to see a turn's process: once the process rows
  // are on the page, land on the exact block (or the turn when it has none).
  useEffect(() => {
    const target = pendingProcessTarget.current;
    if (view !== 'process' || target === null) return;
    pendingProcessTarget.current = null;
    const blockTarget = target.blockId !== undefined && locateIndexFor(virtualNodesRef.current).blocks.has(target.blockId);
    void locate(blockTarget
      ? { kind: 'block', blockId: target.blockId! }
      : target.turnId !== undefined ? { kind: 'turn', turnId: target.turnId } : { kind: 'latest' });
  }, [view, locate]);

  useEffect(() => () => {
    const initialFrame = initialScrollFrameRef.current;
    if (initialFrame !== null) cancelAnimationFrame(initialFrame);
    const resetFrame = pendingResetRestoreRef.current?.frame;
    if (resetFrame !== null && resetFrame !== undefined) cancelAnimationFrame(resetFrame);
  }, []);

  const emptyAutoLoadKey = `${state.sessionId}:${agentId}:${state.transcriptResetVersion}`;
  const [emptyAutoLoadDoneKey, setEmptyAutoLoadDoneKey] = useState<string | null>(null);
  const emptyAutoLoadRoundsRef = useRef<{ key: string; rounds: number }>({ key: '', rounds: 0 });
  const [blankRetrying, setBlankRetrying] = useState(false);

  useEffect(() => {
    if (!loaded || loadError !== undefined || !visible || readingRestoreFailed !== null || emptyAutoLoadDoneKey === emptyAutoLoadKey) return;
    if (timelineBlocks.length > 0 || !state.hasMoreHistory || state.loadingOlder || state.olderError !== undefined || olderBatchActive) return;
    if (emptyAutoLoadRoundsRef.current.key !== emptyAutoLoadKey) {
      emptyAutoLoadRoundsRef.current = { key: emptyAutoLoadKey, rounds: 0 };
    }
    if (emptyAutoLoadRoundsRef.current.rounds >= 8) {
      if (emptyAutoLoadDoneKey !== emptyAutoLoadKey) setEmptyAutoLoadDoneKey(emptyAutoLoadKey);
      return;
    }
    emptyAutoLoadRoundsRef.current.rounds += 1;
    void requestOlderAtReadingAnchor(true).then((changed) => {
      if (!changed || stateRef.current.blocks.length > 0 || !stateRef.current.hasMoreHistory || stateRef.current.olderError !== undefined || emptyAutoLoadRoundsRef.current.rounds >= 8) {
        setEmptyAutoLoadDoneKey(emptyAutoLoadKey);
      }
    });
  }, [
    loaded,
    loadError,
    visible,
    readingRestoreFailed,
    timelineBlocks.length,
    state.hasMoreHistory,
    state.loadingOlder,
    state.olderError,
    olderBatchActive,
    emptyAutoLoadKey,
    emptyAutoLoadDoneKey,
    requestOlderAtReadingAnchor,
  ]);

  const floorRailVirtualizer = useMemo(
    () => new Proxy(virtualizer, {
      get(target, prop, receiver) {
        if (prop === 'scrollToIndex') {
          return (
            index: number,
            options?: { align?: 'start' | 'center' | 'end' | 'auto'; behavior?: ScrollBehavior },
          ) => {
            releaseFollow();
            scrollToIndex(index, options);
          };
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }),
    [virtualizer, releaseFollow, scrollToIndex],
  );

  const pendingThreadMessageIds = useMemo(() => {
    const ids: string[] = [];
    for (const block of state.blocks) {
      if (block.kind !== 'tool') continue;
      const messageId = extractPendingThreadMessageId(block);
      if (messageId !== undefined) ids.push(messageId);
    }
    return ids;
  }, [state.blocks]);

  const shouldAutoLoadEmptyHistory =
    loaded &&
    loadError === undefined &&
    visible &&
    readingRestoreFailed === null &&
    timelineBlocks.length === 0 &&
    state.hasMoreHistory &&
    !state.loadingOlder &&
    state.olderError === undefined &&
    emptyAutoLoadDoneKey !== emptyAutoLoadKey;
  const firstStateBlock = state.blocks[0];
  const topEdgeFirstBlockId = firstStateBlock?.id;
  const topEdgeAlreadyEpoch = firstStateBlock?.kind === 'notice' && (
    firstStateBlock.markerKind === 'context.clear' ||
    firstStateBlock.markerKind === 'branch.base' ||
    firstStateBlock.branchBase !== undefined
  );
  const topEdgeLoadingOlder =
    state.loadingOlder ||
    ((olderBatchActive || shouldAutoLoadEmptyHistory) && state.olderError === undefined && state.hasMoreHistory);
  const topEdgeState = useMemo<TopEdgeViewState>(
    () => ({
      hasMoreHistory: state.hasMoreHistory,
      loadingOlder: topEdgeLoadingOlder,
      olderError: state.olderError,
      fetchedOlder: state.fetchedOlder,
      historyCoverageKind: state.historyCoverageKind,
      firstBlockId: topEdgeFirstBlockId,
      topAlreadyEpoch: topEdgeAlreadyEpoch,
    }),
    [
      state.hasMoreHistory,
      topEdgeLoadingOlder,
      state.olderError,
      state.fetchedOlder,
      state.historyCoverageKind,
      topEdgeFirstBlockId,
      topEdgeAlreadyEpoch,
    ],
  );
  const retryRestore = reading.retryRestore;
  const handleTopEdgeLoadOlder = useCallback(async () => {
    if (readingRestoreFailed !== null) {
      retryRestore();
      return false;
    }
    return requestOlderAtReadingAnchor();
  }, [readingRestoreFailed, retryRestore, requestOlderAtReadingAnchor]);
  const topEdgeProps = useMemo<TranscriptTopEdgeProps>(() => ({
    state: topEdgeState,
    readingRestoreFailed,
    onLoadOlder: handleTopEdgeLoadOlder,
  }), [topEdgeState, readingRestoreFailed, handleTopEdgeLoadOlder]);

  const rowRenderers = useMemo<TranscriptRowRenderers<TranscriptRowActions>>(() => ({
    ProcessRow: TranscriptRow,
    MessageRow: MessageViewRow,
    QuestionSpeakerHead,
    renderTopEdge: (topEdge) => (
      <TopEdge
        state={topEdge.state}
        reserveFeedback
        onLoadOlder={topEdge.onLoadOlder}
      />
    ),
    renderTurnPreviewLease: (currentAgentId, turnId) => (
      <TurnPreviewLease agentId={currentAgentId} turnId={turnId} />
    ),
    renderTurnStepsContinuation: (turnId, currentVisible, foldOpen) => (
      <TurnStepsContinuation turnId={turnId} visible={currentVisible} foldOpen={foldOpen} />
    ),
    renderOffshootRail: (items, align, onOpenFork, onOpenBranch) => (
      <TimelineOffshootRail
        items={items}
        align={align}
        onOpenFork={onOpenFork}
        onOpenBranch={onOpenBranch}
      />
    ),
  }), []);

  const sharedRowProps = useMemo<TranscriptRowDispatcherSharedProps<TranscriptRowActions>>(() => ({
    agentId,
    view,
    visible,
    readOnly,
    crossThreadBubble,
    quietSettledErrors,
    approvalShortcutHints: hasUnresolvedApproval,
    agentNames,
    senderIdentities,
    childBlocks,
    forest: stableForest,
    rowActions,
    latestFinalAssistantId,
    latestRegeneratableTarget,
    stoppedTailTurnId,
    failedTailTurnId,
    subagentFormOverrides: cardForms,
    onToggleSubagentForm: handleToggleSubagentForm,
    openFolds: effectiveOpenFolds,
    onToggleFold: handleToggleFold,
    onResolveApproval,
    onAnswerQuestion,
    onDismissQuestion,
    onCancelQueued,
    onRetryPending,
    onOpenAgent,
    onLocateDispatch: handleLocateDispatch,
    onOpenProcess: openProcessAt,
    onOpenForkSession,
    onOpenBranchAgent,
    blockOrder,
    promotedReplyIds,
    regeneratableAssistantIds,
    forkableAssistantIds,
  }), [
    agentId,
    view,
    visible,
    readOnly,
    crossThreadBubble,
    quietSettledErrors,
    hasUnresolvedApproval,
    agentNames,
    senderIdentities,
    childBlocks,
    stableForest,
    rowActions,
    latestFinalAssistantId,
    latestRegeneratableTarget,
    stoppedTailTurnId,
    failedTailTurnId,
    cardForms,
    handleToggleSubagentForm,
    effectiveOpenFolds,
    handleToggleFold,
    onResolveApproval,
    onAnswerQuestion,
    onDismissQuestion,
    onCancelQueued,
    onRetryPending,
    onOpenAgent,
    handleLocateDispatch,
    openProcessAt,
    onOpenForkSession,
    onOpenBranchAgent,
    blockOrder,
    promotedReplyIds,
    regeneratableAssistantIds,
    forkableAssistantIds,
  ]);

  const loadErrorIsSessionLocked =
    state.resyncError?.code === API_CODES.SESSION_LOCKED || isSessionLockedMessage(loadError);

  if (loadError !== undefined && (!loaded || timelineBlocks.length === 0)) {
    return (
      <div ref={surfaceRef} role="alert" data-mobile-load-error="" data-session-locked={loadErrorIsSessionLocked ? '' : undefined} className="flex flex-1 flex-col items-center justify-center gap-4 px-6">
        <div className="max-w-[360px] rounded-xl border border-danger/30 bg-danger/5 p-4 text-center">
          <p className="text-[13px] font-normal text-danger">
            {loadErrorIsSessionLocked ? t('err.sessionLocked') : t('transcript.couldNotOpen')}
          </p>
          <p className="mt-1 font-mono text-[11px] text-danger/80">{loadError}</p>
          {onRetryLoad !== undefined ? (
            <button
              type="button"
              data-mobile-retry-load=""
              onClick={onRetryLoad}
              className="mt-3 min-h-9 rounded-lg bg-accent px-3.5 py-1.5 text-[12px] font-normal text-on-accent transition-colors hover:bg-accent-deep pointer-coarse:min-h-11"
            >
              {t('common.retry')}
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  if (!loaded || (!hasPriorReadyTranscript && state.refreshing === true && timelineBlocks.length === 0 && !state.busy)) {
    return <TranscriptLoading rootRef={surfaceRef} />;
  }

  // An unknown cold read whose initial older probe returned empty and a failed
  // anchor restore keep their Retry action in the blank shell. Known tail
  // coverage, an in-flight older read (including initial empty-timeline
  // auto-load), and an older-page failure otherwise let TopEdge own the state.
  const showTopEdgeForEmptyHistory =
    readingRestoreFailed === null &&
    (topEdgeState.hasMoreHistory || topEdgeState.loadingOlder || topEdgeState.olderError !== undefined) &&
    (topEdgeState.historyCoverageKind !== 'unknown' || topEdgeState.loadingOlder || topEdgeState.olderError !== undefined);
  const showEmptyWordmark =
    timelineBlocks.length === 0 && !state.busy && replyGap === undefined && !showTopEdgeForEmptyHistory;

  return (
    <TranscriptEditingProvider
      register={registerEditingBlock}
      scopeKey={editingScopeKey}
      tailSignature={tailSignature}
      sessionCursor={state.cursor}
    >
    <TranscriptAnnotationsContext.Provider value={annotationStore}>
    <AgentRefResolutionProvider value={agentRefResolution}>
    <TranscriptDeliveryProvider
      sessionId={state.sessionId}
      deliveredAgentMessages={state.deliveredAgentMessages}
      pendingThreadMessageIds={pendingThreadMessageIds}
    >
    <InvocationContext.Provider value={invocationContext}>
    <NestedFoldContext.Provider value={nestedFolds}>
    <PromptOutcomeActionsContext.Provider value={promptOutcomeActions}>
    <MessageLinkContext.Provider value={messageLink}>
    <FindRevealContext.Provider value={findReveal}>
    <div ref={surfaceRef} className="flex min-h-0 flex-1 flex-col" onKeyDown={handleFindKeyDown}>
      {loadError !== undefined ? <div role="alert" data-mobile-load-error="" data-session-locked={loadErrorIsSessionLocked ? '' : undefined} className="mx-4 mt-2 flex shrink-0 items-center gap-3 rounded-lg border border-danger/30 bg-paper p-3 text-[12px] text-danger shadow-sm">
        <div className="min-w-0 flex-1"><p className="font-normal">{loadErrorIsSessionLocked ? t('err.sessionLocked') : t('transcript.couldNotOpen')}</p><p className="break-words font-mono text-[11px]">{loadError}</p></div>
        {onRetryLoad !== undefined ? <button type="button" data-mobile-retry-load="" className="min-h-9 shrink-0 rounded-lg border border-danger/30 px-3 py-1.5 font-normal pointer-coarse:min-h-11" onClick={onRetryLoad}>{t('common.retry')}</button> : null}
      </div> : null}
      <div className="relative min-h-0 flex-1">
      {!showEmptyWordmark && (topEdgeState.loadingOlder || topEdgeState.olderError !== undefined) ? (
        <div data-history-feedback className="absolute left-1/2 top-2 z-20 max-w-[calc(100%-2rem)] -translate-x-1/2 rounded-xl border border-hairline bg-paper px-4 py-2 shadow-sm">
          <TopEdge state={topEdgeState} onLoadOlder={() => requestOlderAtReadingAnchor()} onCancel={olderBatchActive ? cancelOlderRun : undefined} />
        </div>
      ) : null}
      {!showEmptyWordmark && readingRestoreFailed ? (
        <button type="button" data-reading-restore-retry onClick={reading.retryRestore}
          className="absolute left-1/2 top-2 z-10 -translate-x-1/2 rounded-full border border-hairline bg-paper px-3 py-1 text-[12px] text-ink-soft">
          {readingRestoreFailed} · {t('common.retry')}
        </button>
      ) : null}
      <div
        ref={handleScrollRef}
        data-transcript-scroll
        data-mobile-transcript=""
        role="log"
        tabIndex={-1}
        className="absolute inset-0 overflow-y-auto overflow-x-hidden [contain:layout_style] [overflow-anchor:none] outline-none"
        onClickCapture={handleDisclosureClick}
        onClick={handleAnnotationClick}
        onKeyDown={handleAnnotationKeyDown}
        onScroll={handleAnnotationScroll}
      >
        {showEmptyWordmark ? (
          <div className="flex h-full min-h-full flex-1 flex-col items-center justify-center gap-3 pb-4 opacity-70">
            <Wordmark size="lg" />
            {sessionRemainderPending ? null : state.historyCoverageKind === 'unknown' && embedMode === null ? (
              <span role="img" data-history-unverified title={t('transcript.historyPartial')} aria-label={t('transcript.historyPartial')} className="inline-flex text-ink-faint">
                <Icon name="partial" size={12} />
              </span>
            ) : (
              <p className="text-[13px] text-ink-faint">{t('transcript.blank')}</p>
            )}
            {(state.historyCoverageKind === 'unknown' && embedMode === null) || readingRestoreFailed !== null ? (
              <button
                type="button"
                disabled={blankRetrying}
                aria-busy={blankRetrying || undefined}
                data-reading-restore-retry={readingRestoreFailed !== null || undefined}
                onClick={() => {
                  if (blankRetrying) return;
                  if (readingRestoreFailed !== null) {
                    reading.retryRestore();
                    return;
                  }
                  setBlankRetrying(true);
                  const pending = state.hasMoreHistory || onRetryLoad === undefined
                    ? Promise.resolve(onLoadOlder())
                    : Promise.resolve(onRetryLoad());
                  void pending.finally(() => { setBlankRetrying(false); });
                }}
                className="inline-flex items-center gap-1.5 rounded-full border border-hairline px-3 py-1 text-[12px] text-ink-faint transition-colors hover:text-ink-soft disabled:cursor-wait disabled:opacity-60"
              >
                {blankRetrying ? <Spinner label={t('common.retry')} size={12} /> : null}
                {t('common.retry')}
              </button>
            ) : null}
          </div>
        ) : (
        <ModelDisplayProvider
          catalog={modelCatalog}
          scope={modelCatalogScope}
          externalExecutor={externalExecutor}
        >
        <NoticePlacementCtx.Provider value={noticePlacementValue}>
        <CompactionRecoveryContext.Provider value={compactionRecoveryValue}>
        <PhoneMergedPendingLeadContext.Provider value={mergedPendingLeadId}>
        <div
          ref={handleContentRef}
          data-transcript-virtual-content
          className="relative w-full"
        >
          <div
            data-transcript-virtual-window
            className="absolute top-0 left-0 flex w-full flex-col"
            style={{
              top: `${virtualWindowStart}px`,
              rowGap: `${TRANSCRIPT_ROW_GAP}px`,
            }}
          >
          <TranscriptRowDispatcher
            virtualItems={virtualItems}
            virtualNodes={virtualNodes}
            virtualizer={virtualizer}
            previousLastIndex={previousLastIndex}
            topEdge={topEdgeProps}
            blockById={blockById}
            detailLoads={state.detailLoads}
            supersededIncidents={supersededIncidents}
            lastWorkOrReplyVirtualIndex={lastWorkOrReplyVirtualIndex}
            executionBadges={executionBadges}
            incompleteTurns={incompleteTurns}
            closedFoldTurns={closedFoldTurns}
            nonUserTurns={nonUserTurns}
            noticePlacementContext={noticePlacementContext}
            offshootsByBlockId={offshootsByBlockId}
            shared={sharedRowProps}
            renderers={rowRenderers}
          />
          {hasTailContent && endIsMounted ? (
            <div
              ref={handleTailSlotRef}
              data-transcript-tail-slot
              className="pointer-events-none w-full"
              style={{ marginTop: `${TRANSCRIPT_TAIL_GAP - TRANSCRIPT_ROW_GAP}px` }}
            >
              <div className="pointer-events-auto mx-auto flex max-w-[var(--kiki-chat-content-width,760px)] flex-col gap-4 px-6">
                {view === 'message' && presence !== undefined ? (
                  <div className={AGENT_LANE}>
                    <PresenceLine
                      text={t(presence.kind === 'typing' ? 'message.typing' : 'message.working', {
                        name: messageContext.persona?.name ?? t('agentMessage.agent'),
                      })}
                      detail={presence.kind === 'working'
                        ? presence.reads > 0
                          ? t('message.readSoFar', { count: presence.reads })
                          : presence.commands > 0
                            ? t('message.ranSoFar', { count: presence.commands })
                            : presence.steps > 0 ? t('message.steps', { count: presence.steps }) : undefined
                        : undefined}
                    />
                  </div>
                ) : reserveStatusLane ? (
                  <div className={`${AGENT_LANE} min-h-6`} data-runtime-status-lane>
                    {showTurnStatus ? (
                      <TurnStatusLine startedAt={state.turnStartedAt} retry={state.turnRetry} />
                    ) : null}
                  </div>
                ) : null}
                {hasTailSurface ? (
                  <div className={AGENT_LANE}>
                    <TurnTailSurface
                      agentId={agentId}
                      tail={state.turnTail}
                      gap={replyGap}
                      interruptedWork={interruptedWork}
                      promptQueueHold={effectivePromptQueueHold}
                      readOnly={readOnly}
                      busy={turnBusy}
                      footnoteAttachedInline={false}
                      failedTurnUserBlock={failedTurnUserBlock}
                      failedHasWork={failedTurnHasWork}
                      hasOriginalRetry={failedTurnUserBlock !== undefined && rowActions?.canRewrite?.(failedTurnUserBlock) !== false}
                      allowRegenerate={agentId === MAIN_AGENT_ID || rowActions?.canRewrite !== undefined}
                      hasDraftRestore={tailRetry !== undefined}
                      retryDisabled={promptOutcomeActions.disabled === true}
                      resumeDisabled={rowActions?.disabled === true}
                      recoveringInterruption={recoveringInterruption}
                      onContinueFailed={!readOnly && onContinueFailedTurn !== undefined ? onContinueFailedTurn : undefined}
                      onRetryFailed={!readOnly && onRetryFailedTurn !== undefined ? onRetryFailedTurn : undefined}
                      onRestoreDraft={!readOnly ? tailRetry : undefined}
                      onOpenModelPicker={!readOnly ? onOpenModelPicker : undefined}
                      onOpenProviderSettings={!readOnly ? onOpenProviderSettings : undefined}
                      onCompactContext={!readOnly ? onCompactContext : undefined}
                      onResumeStopped={!readOnly ? resumeStopped : undefined}
                      onRecoverInterruption={!readOnly ? onRecoverInterruption : undefined}
                      onOpenProcess={view === 'message' && failedTailTurnId !== undefined && openProcessAt !== undefined
                        ? () => { openProcessAt(failedTailTurnId); }
                        : undefined}
                      errorOpen={tailErrorOpen}
                      onToggleErrorOpen={handleToggleTailErrorOpen}
                    />
                  </div>
                ) : null}
                {state.refreshing === true ? (
                  <div className={AGENT_LANE}>
                    <RefreshingStatusLine />
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}
          </div>
        </div>
        </PhoneMergedPendingLeadContext.Provider>
        </CompactionRecoveryContext.Provider>
        </NoticePlacementCtx.Provider>
        </ModelDisplayProvider>
        )}
      </div>
      {annotationPopover !== null ? (
        <TranscriptAnnotationPopover
          state={annotationPopover}
          store={annotationStore}
          onSaveDraft={onSaveDraftAnnotation}
          onRemoveDraft={onRemoveDraftAnnotation}
          onClose={closeAnnotationPopover}
        />
      ) : null}
      {!phoneMode ? (
        <FloorNavRail
          blocks={timelineBlocks}
          nodeIndexes={nodeIndexes}
          resolveBlockLocation={resolveFloorBlockLocation}
          scrollRef={scrollRef}
          virtualizer={floorRailVirtualizer}
          onLocateBlock={locateFloorBlock}
        />
      ) : null}
      {activeTranscriptMedia.activeMedia !== null ? (
        <ActiveTranscriptMediaPill
          media={activeTranscriptMedia.activeMedia}
          offscreen={activeTranscriptMedia.offscreen}
          onToggle={activeTranscriptMedia.togglePlayback}
          onLocate={(rowKey) => {
            const index = nodeIndexes.get(rowKey);
            if (index === undefined) return;
            releaseFollow();
            scrollToIndex(index, { align: 'center' });
          }}
          onDismiss={activeTranscriptMedia.dismissPaused}
        />
      ) : null}
      <JumpToBottom
        virtualizer={virtualizer}
        following={timelineFollow.follow.mode === 'following'}
        tailKey={lastKey}
        streaming={streamingNow}
        failedTail={failedTailTurnId !== undefined}
        tailSlotElement={tailSlotElement}
        scopeKey={transcriptIdentityKey}
        onJump={() => { void locate({ kind: 'latest' }); }}
      />
      {findRequest !== null ? (
        <FindBar
          items={findItems}
          onIncludeToolOutputChange={setFindIncludeToolOutput}
          sessionId={sessionIdForLocate}
          agentId={agentId}
          surface={view}
          onOpenProcessView={view === 'message' && sessionIdForLocate !== undefined
            ? (match) => { openProcessAt(match.item.turnId, match.item.blockId); }
            : undefined}
          hasMoreHistory={state.hasMoreHistory}
          loadedTurns={loadedTurns}
          request={findRequest}
          onLand={landFind}
          onClear={handleFindClear}
          startIndex={findStartIndex}
          onLoadOlder={findLoadOlder}
          onLocateTurn={findLocateTurn}
          onClose={closeFind}
          stepRef={findStepRef}
        />
      ) : null}
      </div>
    </div>
    </FindRevealContext.Provider>
    </MessageLinkContext.Provider>
    </PromptOutcomeActionsContext.Provider>
    </NestedFoldContext.Provider>
    </InvocationContext.Provider>
    </TranscriptDeliveryProvider>
    </AgentRefResolutionProvider>
    </TranscriptAnnotationsContext.Provider>
    </TranscriptEditingProvider>
  );
});
