/**
 * Virtualized transcript row container (`MeasuredTranscriptRow`) and memoized
 * per-row dispatcher (`TranscriptRowDispatcher`).
 *
 * Isolates each virtualized row behind a typed `memo` boundary so live tail
 * token appends only re-render the affected tail row while committed rows skip
 * both wrapper and inner row reconciliation.
 */

import { memo, useCallback, useRef, useState, type ComponentType, type ReactNode } from 'react';
import type { VirtualItem, Virtualizer } from '@tanstack/react-virtual';
import type { ApprovalDecision, QuestionAnswer } from '@kiki/protocol';
import {
  classifyNoticePlacement,
  type ActivitySummary,
  type AgentForest,
  type Block,
  type MessageBlock,
  type NoticeBlock,
  type SessionViewState,
  type SubagentBlock,
  type TimelinePlacement,
  type ToolBlock,
  type TurnExecutionInfo,
  type UserBlock,
} from '@kiki/session-core/session';
import type { TimelineAnnotation } from '@kiki/session-core/composer';

import { normalizeTurnId } from '../../lib/timelineLocate';
import type { TimelineOffshootItem } from '../fork/forkLineageModel';
import type { TimelineView } from '../message/messageViewMode';
import { RenderErrorBoundary } from '../RenderErrorBoundary';
import { TRANSCRIPT_ROW_GAP } from '../transcriptVirtualizer';
import type { SubagentCardForm } from './subagentShared';
import {
  AGENT_LANE,
  displayNodeTurnId,
  isDialogUserNode,
  isMessageViewOwnRow,
  messageSpeakerKey,
  nodeContainsTurnGap,
  rowSpacing,
  timelineNodesEqual,
  virtualNodeKey,
  type HistoryFoldMemberNode,
  type RenderNode,
  type SenderIdentity,
  type TranscriptVirtualNode,
} from './useTimelineRows';

export interface TranscriptProcessRowProps {
  node: RenderNode | HistoryFoldMemberNode;
  agentId: string;
  readOnly: boolean;
  approvalShortcutHints: boolean;
  agentNames: ReadonlyMap<string, string>;
  senderIdentities: ReadonlyMap<string, SenderIdentity>;
  childBlocks: ReadonlyMap<string, SubagentBlock>;
  forest?: AgentForest;
  rowActions?: unknown;
  latestFinalAssistantId?: string;
  annotations?: readonly TimelineAnnotation[];
  executionBadge?: TurnExecutionInfo;
  stoppedTailTurnId?: string;
  superseded?: boolean;
  failedTailTurnId?: string;
  subagentFormOverrides: ReadonlyMap<string, SubagentCardForm>;
  onToggleSubagentForm?: (agentId: string, form: SubagentCardForm) => void;
  openFolds: ReadonlySet<string>;
  foldIncomplete: boolean;
  gapReadStatus?: 'idle' | 'loading' | 'error';
  onToggleFold: (foldId: string) => void;
  onResolveApproval: (
    approvalId: string,
    decision: ApprovalDecision,
    scope?: 'session',
    selectedOptionId?: string,
  ) => Promise<void>;
  onAnswerQuestion: (questionId: string, answers: Record<string, QuestionAnswer>) => Promise<void>;
  onDismissQuestion: (questionId: string) => Promise<void>;
  onCancelQueued?: (promptId: string) => void;
  onRetryPending?: (promptId: string) => void;
  onOpenAgent?: (agentId: string) => void;
  onLocateDispatch?: (agentId: string) => void;
  blockOrder: ReadonlyMap<string, number>;
  promotedReplyIds?: ReadonlySet<string>;
  forkableAssistantIds?: ReadonlySet<string>;
  nonUserTurn?: boolean;
  noticePlacement?: TimelinePlacement;
  quietSettledErrors?: boolean;
  crossThreadBubble?: boolean;
}

export interface TranscriptMessageRowProps {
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
  blockOrder: ReadonlyMap<string, number>;
  rowActions?: unknown;
  latestFinalAssistantId?: string;
  forkableAssistantIds: ReadonlySet<string>;
  superseded?: boolean;
  quietSettledErrors?: boolean;
}

export interface TopEdgeViewState {
  readonly hasMoreHistory: boolean;
  readonly loadingOlder: boolean;
  readonly olderError: string | undefined;
  readonly fetchedOlder: boolean;
  readonly historyCoverageKind: SessionViewState['historyCoverageKind'];
  readonly firstBlockId: string | undefined;
  readonly topAlreadyEpoch: boolean;
}

export interface TranscriptTopEdgeProps {
  readonly state: TopEdgeViewState;
  readonly readingRestoreFailed: string | null;
  readonly onLoadOlder: () => Promise<boolean>;
}

export interface SupersededIncidentLookup {
  isCompactionSuperseded(id: string): boolean;
  isModelSwitchSuperseded(id: string): boolean;
  isTurnSuperseded(normalizedTurnId: string | undefined): boolean;
  isBlockSuperseded?(id: string): boolean;
}

export interface TranscriptRowDispatcherSharedProps<TRowActions> {
  readonly agentId: string;
  readonly view: TimelineView;
  readonly visible: boolean;
  readonly readOnly: boolean;
  readonly crossThreadBubble: boolean;
  readonly quietSettledErrors: boolean;
  readonly approvalShortcutHints: boolean;
  readonly agentNames: ReadonlyMap<string, string>;
  readonly senderIdentities: ReadonlyMap<string, SenderIdentity>;
  readonly childBlocks: ReadonlyMap<string, SubagentBlock>;
  readonly forest: AgentForest | undefined;
  readonly rowActions: TRowActions | undefined;
  readonly latestFinalAssistantId: string | undefined;
  readonly stoppedTailTurnId: string | undefined;
  readonly failedTailTurnId: string | undefined;
  readonly subagentFormOverrides: ReadonlyMap<string, SubagentCardForm>;
  readonly onToggleSubagentForm: (agentId: string, form: SubagentCardForm) => void;
  readonly openFolds: ReadonlySet<string>;
  readonly onToggleFold: (foldId: string) => void;
  readonly onResolveApproval: (
    approvalId: string,
    decision: ApprovalDecision,
    scope?: 'session',
    selectedOptionId?: string,
  ) => Promise<void>;
  readonly onAnswerQuestion: (questionId: string, answers: Record<string, QuestionAnswer>) => Promise<void>;
  readonly onDismissQuestion: (questionId: string) => Promise<void>;
  readonly onCancelQueued: ((promptId: string) => void) | undefined;
  readonly onRetryPending: ((promptId: string) => void) | undefined;
  readonly onOpenAgent: ((agentId: string) => void) | undefined;
  readonly onLocateDispatch: (agentId: string, cardId?: string) => void;
  readonly onOpenProcess: ((turnId: string | undefined, blockId?: string) => void) | undefined;
  readonly onOpenForkSession: ((sessionId: string) => void) | undefined;
  readonly onOpenBranchAgent: ((agentId: string) => void) | undefined;
  readonly blockOrder: ReadonlyMap<string, number>;
  readonly promotedReplyIds: ReadonlySet<string>;
  readonly forkableAssistantIds: ReadonlySet<string>;
}

export interface TranscriptRowRenderers<TRowActions> {
  readonly ProcessRow: ComponentType<Omit<TranscriptProcessRowProps, 'rowActions'> & { rowActions?: TRowActions }>;
  readonly MessageRow: ComponentType<Omit<TranscriptMessageRowProps, 'rowActions'> & { rowActions?: TRowActions }>;
  readonly QuestionSpeakerHead: ComponentType;
  readonly renderTopEdge: (topEdge: TranscriptTopEdgeProps) => ReactNode;
  readonly renderTurnPreviewLease: (agentId: string, turnId: string) => ReactNode;
  readonly renderTurnStepsContinuation: (turnId: string, visible: boolean, foldOpen: boolean) => ReactNode;
  readonly renderOffshootRail: (
    items: readonly TimelineOffshootItem[],
    align: 'left' | 'right',
    onOpenFork: (sessionId: string) => void,
    onOpenBranch: (agentId: string) => void,
  ) => ReactNode;
}

export function MeasuredTranscriptRow({
  index,
  rowKey,
  virtualizer,
  onDetach,
  arriving,
  children,
}: {
  index: number;
  rowKey: string;
  virtualizer: Virtualizer<HTMLDivElement, HTMLDivElement>;
  onDetach?: (element: HTMLDivElement) => void;
  /** The row was appended after the previous commit's last row. Read once, at mount. */
  arriving: boolean;
  children: ReactNode;
}) {
  const rowRef = useRef<HTMLDivElement | null>(null);
  const [entering] = useState(arriving);
  const measure = useCallback((element: HTMLDivElement | null) => {
    if (element === null && rowRef.current !== null) onDetach?.(rowRef.current);
    if (element !== null && !entering) {
      element.querySelectorAll<HTMLElement>('.anim-enter').forEach((entrance) => { entrance.style.animation = 'none'; });
    }
    rowRef.current = element;
    virtualizer.measureElement(element);
  }, [onDetach, virtualizer, entering]);
  return (
    <div
      ref={measure}
      data-index={index}
      data-row-key={rowKey}
      data-transcript-virtual-item
      onAnimationEnd={(event) => {
        if (
          event.target instanceof HTMLElement
          && event.target.classList.contains('anim-enter')
          && event.target.closest('[data-row-actions]') === null
        ) {
          event.target.style.animation = 'none';
        }
      }}
      className="relative flow-root w-full pb-px hover:z-20 focus-within:z-20 has-[[data-actions-open]]:z-20 has-[[data-row-menu-open]]:z-20"
    >
      <RenderErrorBoundary
        resetKey={rowKey}
        scope="transcript-row"
        fallback={(error) => (
          <div
            role="alert"
            data-transcript-row-fallback="error"
            className="mx-auto max-w-[var(--kiki-chat-content-width,760px)] px-6 py-2"
          >
            <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded-lg border border-hairline bg-panel px-3 py-2 font-mono text-[12px] leading-relaxed text-ink-soft">
              {error.message.trim() || error.name}
            </pre>
          </div>
        )}
      >
        {children}
      </RenderErrorBoundary>
    </div>
  );
}

interface DispatchedRowProps<TRowActions> {
  readonly index: number;
  readonly rowKey: string;
  readonly virtualizer: Virtualizer<HTMLDivElement, HTMLDivElement>;
  readonly onDetach?: (element: HTMLDivElement) => void;
  readonly arriving: boolean;
  readonly first: boolean;
  readonly topEdge: TranscriptTopEdgeProps | undefined;
  readonly spacing: string;
  readonly node: TranscriptVirtualNode;
  readonly previousSpeakerKey: string | undefined;
  readonly quotedBlock: Block | undefined;
  readonly turnTailId: string | undefined;
  readonly isTurnTail: boolean;
  readonly turnIncomplete: boolean;
  readonly turnFoldClosed: boolean;
  readonly gapReadStatus: 'idle' | 'loading' | 'error' | undefined;
  readonly nodeSuperseded: boolean;
  readonly executionBadge: TurnExecutionInfo | undefined;
  readonly foldOpen: boolean;
  readonly foldIncomplete: boolean;
  readonly nonUserTurn: boolean;
  readonly noticePlacement: TimelinePlacement | undefined;
  readonly offshoots: readonly TimelineOffshootItem[] | undefined;
  readonly shared: TranscriptRowDispatcherSharedProps<TRowActions>;
  readonly renderers: TranscriptRowRenderers<TRowActions>;
}

function resolveQuotedBlock(
  replyTo: string | undefined,
  blockById: ReadonlyMap<string, Block>,
): Block | undefined {
  if (replyTo === undefined) return undefined;
  const direct = blockById.get(replyTo);
  if (direct !== undefined) return direct;
  for (const block of blockById.values()) {
    if (
      (block.kind === 'user' && block.userMessageId === replyTo) ||
      (block.kind === 'message' && block.messageId === replyTo)
    ) {
      return block;
    }
  }
  return undefined;
}

function sameTopEdgeState(prev: TopEdgeViewState, next: TopEdgeViewState): boolean {
  return (
    prev === next ||
    (
      prev.hasMoreHistory === next.hasMoreHistory &&
      prev.loadingOlder === next.loadingOlder &&
      prev.olderError === next.olderError &&
      prev.fetchedOlder === next.fetchedOlder &&
      prev.historyCoverageKind === next.historyCoverageKind &&
      prev.firstBlockId === next.firstBlockId &&
      prev.topAlreadyEpoch === next.topAlreadyEpoch
    )
  );
}

function sameTopEdge(
  prev: TranscriptTopEdgeProps | undefined,
  next: TranscriptTopEdgeProps | undefined,
): boolean {
  if (prev === next) return true;
  if (prev === undefined || next === undefined) return false;
  return (
    sameTopEdgeState(prev.state, next.state) &&
    prev.readingRestoreFailed === next.readingRestoreFailed &&
    prev.onLoadOlder === next.onLoadOlder
  );
}

function sameDispatchedShared<TRowActions>(
  prev: TranscriptRowDispatcherSharedProps<TRowActions>,
  next: TranscriptRowDispatcherSharedProps<TRowActions>,
): boolean {
  if (prev === next) return true;
  return (
    prev.agentId === next.agentId &&
    prev.view === next.view &&
    prev.visible === next.visible &&
    prev.readOnly === next.readOnly &&
    prev.crossThreadBubble === next.crossThreadBubble &&
    prev.quietSettledErrors === next.quietSettledErrors &&
    prev.approvalShortcutHints === next.approvalShortcutHints &&
    prev.agentNames === next.agentNames &&
    prev.senderIdentities === next.senderIdentities &&
    prev.childBlocks === next.childBlocks &&
    prev.forest === next.forest &&
    prev.rowActions === next.rowActions &&
    prev.latestFinalAssistantId === next.latestFinalAssistantId &&
    prev.stoppedTailTurnId === next.stoppedTailTurnId &&
    prev.failedTailTurnId === next.failedTailTurnId &&
    prev.subagentFormOverrides === next.subagentFormOverrides &&
    prev.onToggleSubagentForm === next.onToggleSubagentForm &&
    prev.onToggleFold === next.onToggleFold &&
    prev.onResolveApproval === next.onResolveApproval &&
    prev.onAnswerQuestion === next.onAnswerQuestion &&
    prev.onDismissQuestion === next.onDismissQuestion &&
    prev.onCancelQueued === next.onCancelQueued &&
    prev.onRetryPending === next.onRetryPending &&
    prev.onOpenAgent === next.onOpenAgent &&
    prev.onLocateDispatch === next.onLocateDispatch &&
    prev.onOpenProcess === next.onOpenProcess &&
    prev.onOpenForkSession === next.onOpenForkSession &&
    prev.onOpenBranchAgent === next.onOpenBranchAgent &&
    prev.blockOrder === next.blockOrder &&
    prev.promotedReplyIds === next.promotedReplyIds &&
    prev.forkableAssistantIds === next.forkableAssistantIds
  );
}

function DispatchedTranscriptRowInner<TRowActions>({
  index,
  rowKey,
  virtualizer,
  onDetach,
  arriving,
  first,
  topEdge,
  spacing,
  node,
  previousSpeakerKey,
  quotedBlock,
  turnTailId,
  isTurnTail,
  turnIncomplete,
  turnFoldClosed,
  gapReadStatus,
  nodeSuperseded,
  executionBadge,
  foldIncomplete,
  nonUserTurn,
  noticePlacement,
  offshoots,
  shared,
  renderers,
}: DispatchedRowProps<TRowActions>) {
  const { ProcessRow, MessageRow, QuestionSpeakerHead } = renderers;
  const isMessageRow =
    node !== undefined &&
    ((shared.view === 'message' && isMessageViewOwnRow(node, shared.crossThreadBubble)) || node.kind === 'message');
  const isDialogUser = node !== undefined && !isMessageRow && isDialogUserNode(node, shared.crossThreadBubble);

  return (
    <MeasuredTranscriptRow
      rowKey={rowKey}
      virtualizer={virtualizer}
      index={index}
      arriving={arriving}
      onDetach={onDetach}
    >
      <div className={`mx-auto flex max-w-[var(--kiki-chat-content-width,760px)] flex-col gap-4 px-6 ${spacing}`}>
        {first && topEdge !== undefined ? renderers.renderTopEdge(topEdge) : null}
        {shared.visible && turnTailId !== undefined ? renderers.renderTurnPreviewLease(shared.agentId, turnTailId) : null}
        {node === undefined ? null : isMessageRow ? (
          <div
            data-transcript-lane="agent"
            data-mobile-msg={node.kind === 'message' && node.handoff === undefined ? 'assistant' : undefined}
            className={AGENT_LANE}
          >
            <MessageRow
              node={node}
              previousSpeakerKey={previousSpeakerKey}
              quotedBlock={quotedBlock}
              agentId={shared.agentId}
              agentNames={shared.agentNames}
              senderIdentities={shared.senderIdentities}
              childBlocks={shared.childBlocks}
              forest={shared.forest}
              onOpenAgent={shared.onOpenAgent}
              onLocateDispatch={shared.onLocateDispatch}
              onOpenProcess={shared.view === 'message' ? shared.onOpenProcess : undefined}
              blockOrder={shared.blockOrder}
              rowActions={shared.readOnly ? undefined : shared.rowActions}
              latestFinalAssistantId={shared.latestFinalAssistantId}
              forkableAssistantIds={shared.forkableAssistantIds}
              superseded={nodeSuperseded}
              quietSettledErrors={shared.quietSettledErrors}
            />
          </div>
        ) : (
          <div
            data-transcript-lane={isDialogUser ? 'user' : 'agent'}
            data-mobile-msg={
              isDialogUser
                ? 'user'
                : node.kind === 'assistant'
                  ? 'assistant'
                  : undefined
            }
            className={isDialogUser ? undefined : AGENT_LANE}
          >
            {shared.view === 'message' && node.kind === 'question' && previousSpeakerKey !== 'bot:self'
              ? <QuestionSpeakerHead />
              : null}
            <ProcessRow
              node={node as RenderNode | HistoryFoldMemberNode}
              agentId={shared.agentId}
              readOnly={shared.readOnly}
              approvalShortcutHints={shared.approvalShortcutHints}
              agentNames={shared.agentNames}
              senderIdentities={shared.senderIdentities}
              childBlocks={shared.childBlocks}
              forest={shared.forest}
              rowActions={shared.rowActions}
              latestFinalAssistantId={shared.latestFinalAssistantId}
              executionBadge={executionBadge}
              stoppedTailTurnId={
                (node.kind === 'assistant' || (node.kind === 'history-fold-member' && node.member.kind === 'assistant'))
                  ? shared.stoppedTailTurnId
                  : undefined
              }
              superseded={nodeSuperseded}
              failedTailTurnId={shared.failedTailTurnId}
              subagentFormOverrides={shared.subagentFormOverrides}
              onToggleSubagentForm={shared.onToggleSubagentForm}
              openFolds={shared.openFolds}
              foldIncomplete={foldIncomplete}
              gapReadStatus={gapReadStatus}
              onToggleFold={shared.onToggleFold}
              onResolveApproval={shared.onResolveApproval}
              onAnswerQuestion={shared.onAnswerQuestion}
              onDismissQuestion={shared.onDismissQuestion}
              onCancelQueued={shared.onCancelQueued}
              onRetryPending={shared.onRetryPending}
              onOpenAgent={shared.onOpenAgent}
              onLocateDispatch={shared.onLocateDispatch}
              blockOrder={shared.blockOrder}
              promotedReplyIds={shared.promotedReplyIds}
              forkableAssistantIds={shared.forkableAssistantIds}
              nonUserTurn={nonUserTurn}
              noticePlacement={noticePlacement}
              quietSettledErrors={shared.quietSettledErrors}
              crossThreadBubble={shared.crossThreadBubble}
            />
            {(node.kind === 'user' || node.kind === 'assistant') && offshoots !== undefined && offshoots.length > 0
              ? renderers.renderOffshootRail(
                  offshoots,
                  isDialogUser ? 'right' : 'left',
                  (forkSessionId) => { shared.onOpenForkSession?.(forkSessionId); },
                  (branchAgentId) => { (shared.onOpenBranchAgent ?? shared.onOpenAgent)?.(branchAgentId); },
                )
              : null}
          </div>
        )}
        {isTurnTail && turnTailId !== undefined && !turnIncomplete
          ? renderers.renderTurnStepsContinuation(turnTailId, shared.visible, !turnFoldClosed)
          : null}
      </div>
    </MeasuredTranscriptRow>
  );
}

const DispatchedTranscriptRow = memo(
  DispatchedTranscriptRowInner,
  (prev, next) =>
    prev.index === next.index &&
    prev.rowKey === next.rowKey &&
    prev.virtualizer === next.virtualizer &&
    prev.onDetach === next.onDetach &&
    prev.arriving === next.arriving &&
    prev.first === next.first &&
    (!prev.first || sameTopEdge(prev.topEdge, next.topEdge)) &&
    prev.spacing === next.spacing &&
    timelineNodesEqual(prev.node, next.node) &&
    prev.previousSpeakerKey === next.previousSpeakerKey &&
    prev.quotedBlock === next.quotedBlock &&
    prev.turnTailId === next.turnTailId &&
    prev.isTurnTail === next.isTurnTail &&
    prev.turnIncomplete === next.turnIncomplete &&
    prev.turnFoldClosed === next.turnFoldClosed &&
    prev.gapReadStatus === next.gapReadStatus &&
    prev.nodeSuperseded === next.nodeSuperseded &&
    prev.executionBadge === next.executionBadge &&
    prev.foldOpen === next.foldOpen &&
    prev.foldIncomplete === next.foldIncomplete &&
    prev.nonUserTurn === next.nonUserTurn &&
    prev.noticePlacement === next.noticePlacement &&
    prev.offshoots === next.offshoots &&
    prev.renderers === next.renderers &&
    sameDispatchedShared(prev.shared, next.shared),
) as typeof DispatchedTranscriptRowInner;

export function TranscriptRowDispatcher<TRowActions>({
  virtualItems,
  virtualNodes,
  virtualizer,
  previousLastIndex,
  onDetach,
  topEdge,
  blockById,
  detailLoads,
  supersededIncidents,
  lastWorkOrReplyVirtualIndex,
  executionBadges,
  incompleteTurns,
  closedFoldTurns,
  nonUserTurns,
  noticePlacementContext,
  offshootsByBlockId,
  shared,
  renderers,
}: {
  readonly virtualItems: readonly VirtualItem[];
  readonly virtualNodes: readonly TranscriptVirtualNode[];
  readonly virtualizer: Virtualizer<HTMLDivElement, HTMLDivElement>;
  readonly previousLastIndex: number | undefined;
  readonly onDetach?: (element: HTMLDivElement) => void;
  readonly topEdge: TranscriptTopEdgeProps;
  readonly blockById: ReadonlyMap<string, Block>;
  readonly detailLoads: SessionViewState['detailLoads'];
  readonly supersededIncidents: SupersededIncidentLookup;
  readonly lastWorkOrReplyVirtualIndex: number;
  readonly executionBadges: ReadonlyMap<string, TurnExecutionInfo>;
  readonly incompleteTurns: ReadonlySet<string>;
  readonly closedFoldTurns: ReadonlySet<string>;
  readonly nonUserTurns: ReadonlySet<string>;
  readonly noticePlacementContext: Parameters<typeof classifyNoticePlacement>[1];
  readonly offshootsByBlockId: ReadonlyMap<string, readonly TimelineOffshootItem[]> | undefined;
  readonly shared: TranscriptRowDispatcherSharedProps<TRowActions>;
  readonly renderers: TranscriptRowRenderers<TRowActions>;
}) {
  const rendered: ReactNode[] = [];
  for (let itemPos = 0; itemPos < virtualItems.length; itemPos += 1) {
    const virtualItem = virtualItems[itemPos]!;
    if (itemPos > 0) {
      const prevVirtualItem = virtualItems[itemPos - 1]!;
      if (virtualItem.index > prevVirtualItem.index + 1) {
        const gapHeight = Math.max(0, virtualItem.start - prevVirtualItem.end - TRANSCRIPT_ROW_GAP * 2);
        rendered.push(
          <div
            key={`__virtual-gap-${prevVirtualItem.index}-${virtualItem.index}`}
            data-transcript-virtual-gap
            aria-hidden="true"
            className="w-full shrink-0"
            style={{ height: `${gapHeight}px` }}
          />,
        );
      }
    }
    const node = virtualNodes[virtualItem.index];
    const previousNode = virtualNodes[virtualItem.index - 1];
    const nextNode = virtualNodes[virtualItem.index + 1];
    const first = virtualItem.index === 0;
    const spacing = first ? '' : rowSpacing(previousNode, node, shared.view, shared.crossThreadBubble);
    const previousSpeakerKey =
      shared.view === 'message' || node?.kind === 'message'
        ? messageSpeakerKey(previousNode)
        : undefined;
    const quotedBlock =
      node?.kind === 'message' && node.replyTo !== undefined
        ? resolveQuotedBlock(node.replyTo, blockById)
        : undefined;
    const turnTailId = node === undefined ? undefined : displayNodeTurnId(node);
    const normalizedTurnId = turnTailId === undefined ? undefined : normalizeTurnId(turnTailId);
    const isTurnTail =
      turnTailId !== undefined &&
      (nextNode === undefined || displayNodeTurnId(nextNode) !== turnTailId);
    const gapLoadStatus = turnTailId === undefined
      ? undefined
      : detailLoads[`structure:${turnTailId}`]?.status ??
        (normalizedTurnId === undefined ? undefined : detailLoads[`structure:${normalizedTurnId}`]?.status);
    const gapReadStatus: 'idle' | 'loading' | 'error' | undefined =
      node !== undefined && nodeContainsTurnGap(node)
        ? gapLoadStatus === 'error' ? 'error' : gapLoadStatus === 'loading' ? 'loading' : 'idle'
        : undefined;
    const innerNode = node?.kind === 'history-fold-member' ? node.member : node;
    const nodeSuperseded =
      innerNode === undefined
        ? false
        : innerNode.kind === 'notice' && (innerNode.compactionPhase === 'failed' || innerNode.compactionPhase === 'interrupted' || innerNode.compactionFailure !== undefined)
          ? supersededIncidents.isCompactionSuperseded(innerNode.id)
          : innerNode.kind === 'notice' && innerNode.modelSwitch?.state === 'failed'
            ? supersededIncidents.isModelSwitchSuperseded(innerNode.id)
            : innerNode.kind === 'tool' || innerNode.kind === 'media-run'
              ? (virtualItem.index < lastWorkOrReplyVirtualIndex || supersededIncidents.isTurnSuperseded(normalizedTurnId))
              : normalizedTurnId !== undefined
                ? supersededIncidents.isTurnSuperseded(normalizedTurnId)
                : (supersededIncidents.isBlockSuperseded?.(innerNode.id) ?? false);
    const foldOpen = node?.kind === 'history-fold' && shared.openFolds.has(node.id);
    const foldIncomplete =
      node?.kind === 'history-fold' &&
      (
        (normalizedTurnId !== undefined && incompleteTurns.has(normalizedTurnId)) ||
        node.turnIds?.some((id) => incompleteTurns.has(id)) === true
      );
    const noticePlacement = innerNode?.kind === 'notice' ? classifyNoticePlacement(innerNode, noticePlacementContext) : undefined;
    const offshoots =
      node !== undefined && (node.kind === 'user' || node.kind === 'assistant')
        ? offshootsByBlockId?.get(node.id)
        : undefined;

    rendered.push(
      <DispatchedTranscriptRow
        key={virtualItem.key}
        index={virtualItem.index}
        rowKey={String(virtualItem.key)}
        virtualizer={virtualizer}
        onDetach={onDetach}
        arriving={previousLastIndex !== undefined && virtualItem.index > previousLastIndex}
        first={first}
        topEdge={first ? topEdge : undefined}
        spacing={spacing}
        node={node}
        previousSpeakerKey={previousSpeakerKey}
        quotedBlock={quotedBlock}
        turnTailId={turnTailId}
        isTurnTail={isTurnTail}
        turnIncomplete={normalizedTurnId !== undefined && incompleteTurns.has(normalizedTurnId)}
        turnFoldClosed={turnTailId !== undefined && closedFoldTurns.has(turnTailId)}
        gapReadStatus={gapReadStatus}
        nodeSuperseded={nodeSuperseded}
        executionBadge={node === undefined ? undefined : executionBadges.get(virtualNodeKey(node))}
        foldOpen={foldOpen}
        foldIncomplete={foldIncomplete}
        nonUserTurn={normalizedTurnId !== undefined && nonUserTurns.has(normalizedTurnId)}
        noticePlacement={noticePlacement}
        offshoots={offshoots}
        shared={shared}
        renderers={renderers}
      />,
    );
  }
  return rendered;
}
