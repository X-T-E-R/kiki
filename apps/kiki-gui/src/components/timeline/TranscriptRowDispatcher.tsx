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
  type LatestRegeneratableAssistantTarget,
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
  latestRegeneratableTarget?: LatestRegeneratableAssistantTarget;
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
  regeneratableAssistantIds?: ReadonlySet<string>;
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
  latestRegeneratableTarget?: LatestRegeneratableAssistantTarget;
  regeneratableAssistantIds?: ReadonlySet<string>;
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
  readonly latestRegeneratableTarget?: LatestRegeneratableAssistantTarget;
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
  readonly regeneratableAssistantIds?: ReadonlySet<string>;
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

function sameTurnId(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  return normalizeTurnId(a) === normalizeTurnId(b);
}

function galleryBlockIdForMessage(
  node: MessageBlock,
  blockOrder: ReadonlyMap<string, number>,
): string {
  if (blockOrder.has(node.id)) return node.id;
  return node.sourceTool?.id ?? node.sourceBlock?.id ?? node.id;
}

export function rowBlockOrderEqual(
  node: TranscriptVirtualNode | undefined,
  prevOrder: ReadonlyMap<string, number>,
  nextOrder: ReadonlyMap<string, number>,
): boolean {
  if (prevOrder === nextOrder || node === undefined) return true;
  if (node.kind === 'history-fold-member') {
    return rowBlockOrderEqual(node.member, prevOrder, nextOrder);
  }
  if (node.kind === 'history-fold' || node.kind === 'turn-gap') return true;
  if (node.kind === 'tool-group') {
    return node.tools.every((tool) => prevOrder.get(tool.id) === nextOrder.get(tool.id));
  }
  if (node.kind === 'media-run') {
    return node.members.every((tool) => prevOrder.get(tool.id) === nextOrder.get(tool.id));
  }
  if (node.kind === 'subagent-group') {
    return node.members.every((member) => prevOrder.get(member.id) === nextOrder.get(member.id));
  }
  if (node.kind === 'activity-summary') {
    return node.members.every((member) => {
      const id = member.kind === 'subagent-ended' ? member.note.id : member.id;
      return prevOrder.get(id) === nextOrder.get(id);
    });
  }
  if (node.kind === 'subagent-ended') {
    return prevOrder.get(node.note.id) === nextOrder.get(node.note.id);
  }
  if (node.kind === 'message') {
    const prevId = galleryBlockIdForMessage(node, prevOrder);
    const nextId = galleryBlockIdForMessage(node, nextOrder);
    return prevId === nextId && prevOrder.get(prevId) === nextOrder.get(nextId);
  }
  return prevOrder.get(node.id) === nextOrder.get(node.id);
}

export function rowLatestFinalAssistantEqual(
  node: TranscriptVirtualNode | undefined,
  prevId: string | undefined,
  nextId: string | undefined,
): boolean {
  if (prevId === nextId || node === undefined) return true;
  if (node.kind === 'history-fold-member') {
    return rowLatestFinalAssistantEqual(node.member, prevId, nextId);
  }
  if (node.kind === 'assistant') {
    return (node.id === prevId) === (node.id === nextId);
  }
  if (node.kind === 'message' && node.sourceBlock !== undefined) {
    return (node.sourceBlock.id === prevId) === (node.sourceBlock.id === nextId);
  }
  return true;
}

export function rowLatestRegeneratableTargetEqual(
  node: TranscriptVirtualNode | undefined,
  prevTarget: LatestRegeneratableAssistantTarget | undefined,
  nextTarget: LatestRegeneratableAssistantTarget | undefined,
): boolean {
  if (
    prevTarget === nextTarget ||
    (prevTarget !== undefined &&
      nextTarget !== undefined &&
      prevTarget.blockId === nextTarget.blockId &&
      prevTarget.messageId === nextTarget.messageId &&
      prevTarget.isLiveTurn === nextTarget.isLiveTurn) ||
    node === undefined
  ) {
    return true;
  }
  if (node.kind === 'history-fold-member') {
    return rowLatestRegeneratableTargetEqual(node.member, prevTarget, nextTarget);
  }
  const blockId =
    node.kind === 'assistant'
      ? node.id
      : node.kind === 'message' && node.sourceBlock !== undefined
        ? node.sourceBlock.id
        : undefined;
  if (blockId === undefined) return true;
  const prevMatch = prevTarget?.blockId === blockId;
  const nextMatch = nextTarget?.blockId === blockId;
  if (!prevMatch && !nextMatch) return true;
  return (
    prevMatch === nextMatch &&
    prevTarget?.messageId === nextTarget?.messageId &&
    prevTarget?.isLiveTurn === nextTarget?.isLiveTurn
  );
}

export function rowStoppedTailTurnEqual(
  node: TranscriptVirtualNode | undefined,
  prevTurnId: string | undefined,
  nextTurnId: string | undefined,
): boolean {
  if (prevTurnId === nextTurnId || node === undefined) return true;
  const inner = node.kind === 'history-fold-member' ? node.member : node;
  if (inner.kind !== 'assistant') return true;
  return sameTurnId(inner.turnId, prevTurnId) === sameTurnId(inner.turnId, nextTurnId);
}

export function rowFailedTailTurnEqual(
  node: TranscriptVirtualNode | undefined,
  prevTurnId: string | undefined,
  nextTurnId: string | undefined,
): boolean {
  if (prevTurnId === nextTurnId || node === undefined) return true;
  const inner = node.kind === 'history-fold-member' ? node.member : node;
  if (inner.kind !== 'tool') return true;
  return sameTurnId(inner.turnId, prevTurnId) === sameTurnId(inner.turnId, nextTurnId);
}

export function rowPromotedReplyEqual(
  node: TranscriptVirtualNode | undefined,
  prevSet: ReadonlySet<string> | undefined,
  nextSet: ReadonlySet<string> | undefined,
): boolean {
  if (prevSet === nextSet || node === undefined) return true;
  const inner = node.kind === 'history-fold-member' ? node.member : node;
  if (inner.kind !== 'assistant') return true;
  return prevSet?.has(inner.id) === nextSet?.has(inner.id);
}

export function rowForkableAssistantEqual(
  node: TranscriptVirtualNode | undefined,
  prevSet: ReadonlySet<string> | undefined,
  nextSet: ReadonlySet<string> | undefined,
): boolean {
  if (prevSet === nextSet || node === undefined) return true;
  const inner = node.kind === 'history-fold-member' ? node.member : node;
  if (inner.kind === 'assistant') {
    return prevSet?.has(inner.id) === nextSet?.has(inner.id);
  }
  if (inner.kind === 'message' && inner.sourceBlock !== undefined) {
    return prevSet?.has(inner.sourceBlock.id) === nextSet?.has(inner.sourceBlock.id);
  }
  return true;
}

export function rowAgentNamesEqual(
  node: TranscriptVirtualNode | undefined,
  prevMap: ReadonlyMap<string, string>,
  nextMap: ReadonlyMap<string, string>,
): boolean {
  if (prevMap === nextMap || node === undefined) return true;
  const inner = node.kind === 'history-fold-member' ? node.member : node;
  if (
    inner.kind === 'history-fold' ||
    inner.kind === 'approval' ||
    inner.kind === 'question' ||
    inner.kind === 'tool' ||
    inner.kind === 'tool-group'
  ) {
    return false;
  }
  if (inner.kind === 'activity-summary') {
    return !inner.members.some((member) => member.kind === 'tool');
  }
  return true;
}

function userSenderIdentitiesEqual(
  block: UserBlock,
  prevMap: ReadonlyMap<string, SenderIdentity> | undefined,
  nextMap: ReadonlyMap<string, SenderIdentity> | undefined,
): boolean {
  const senderId = block.agentMessage?.senderAgentId;
  if (senderId !== undefined && senderId !== '' && prevMap?.get(senderId) !== nextMap?.get(senderId)) {
    return false;
  }
  const branchId = block.branchFold?.branchId;
  if (branchId !== undefined && branchId !== '' && prevMap?.get(branchId) !== nextMap?.get(branchId)) {
    return false;
  }
  return true;
}

export function rowSenderIdentitiesEqual(
  node: TranscriptVirtualNode | undefined,
  prevMap: ReadonlyMap<string, SenderIdentity> | undefined,
  nextMap: ReadonlyMap<string, SenderIdentity> | undefined,
): boolean {
  if (prevMap === nextMap || node === undefined) return true;
  const inner = node.kind === 'history-fold-member' ? node.member : node;
  if (inner.kind === 'user') {
    return userSenderIdentitiesEqual(inner, prevMap, nextMap);
  }
  if (inner.kind === 'activity-summary') {
    return inner.members.every((member) =>
      member.kind !== 'user' || userSenderIdentitiesEqual(member, prevMap, nextMap),
    );
  }
  return true;
}

function endedChildBlockEqual(
  ending: Extract<TranscriptVirtualNode, { kind: 'subagent-ended' }>,
  prevMap: ReadonlyMap<string, SubagentBlock>,
  nextMap: ReadonlyMap<string, SubagentBlock>,
): boolean {
  const key = ending.dispatchCardId ?? ending.agentId;
  return prevMap.get(key) === nextMap.get(key);
}

function subagentSubtreeIds(
  rootId: string,
  prevForest: AgentForest | undefined,
  nextForest: AgentForest | undefined,
): string[] {
  const visited = new Set<string>([rootId]);
  const stack: string[] = [rootId];
  while (stack.length > 0) {
    const currentId = stack.pop()!;
    for (const forest of [prevForest, nextForest]) {
      const children = forest?.byId[currentId]?.childIds;
      if (children === undefined) continue;
      for (const childId of children) {
        if (!visited.has(childId)) {
          visited.add(childId);
          stack.push(childId);
        }
      }
    }
  }
  return [...visited];
}

function subagentChildBlocksEqual(
  subagentId: string,
  prevMap: ReadonlyMap<string, SubagentBlock>,
  nextMap: ReadonlyMap<string, SubagentBlock>,
  prevForest: AgentForest | undefined,
  nextForest: AgentForest | undefined,
): boolean {
  const ids = subagentSubtreeIds(subagentId, prevForest, nextForest);
  return ids.every((id) => prevMap.get(id) === nextMap.get(id));
}

export function rowChildBlocksEqual(
  node: TranscriptVirtualNode | undefined,
  prevMap: ReadonlyMap<string, SubagentBlock>,
  nextMap: ReadonlyMap<string, SubagentBlock>,
  prevForest?: AgentForest,
  nextForest?: AgentForest,
): boolean {
  if (prevMap === nextMap || node === undefined) return true;
  const inner = node.kind === 'history-fold-member' ? node.member : node;
  if (inner.kind === 'subagent-ended') {
    return endedChildBlockEqual(inner, prevMap, nextMap);
  }
  if (inner.kind === 'subagent') {
    return subagentChildBlocksEqual(inner.subagentId, prevMap, nextMap, prevForest, nextForest);
  }
  if (inner.kind === 'subagent-group') {
    return inner.members.every((member) =>
      subagentChildBlocksEqual(member.subagentId, prevMap, nextMap, prevForest, nextForest),
    );
  }
  if (inner.kind === 'activity-summary') {
    return inner.members.every((member) =>
      member.kind !== 'subagent-ended' || endedChildBlockEqual(member, prevMap, nextMap),
    );
  }
  return true;
}

export function rowForestEqual(
  node: TranscriptVirtualNode | undefined,
  prevForest: AgentForest | undefined,
  nextForest: AgentForest | undefined,
): boolean {
  if (prevForest === nextForest || node === undefined) return true;
  const inner = node.kind === 'history-fold-member' ? node.member : node;
  if (inner.kind === 'subagent') {
    return subagentSubtreeIds(inner.subagentId, prevForest, nextForest).every(
      (id) => prevForest?.byId[id] === nextForest?.byId[id],
    );
  }
  if (inner.kind === 'subagent-group') {
    return inner.members.every((member) =>
      subagentSubtreeIds(member.subagentId, prevForest, nextForest).every(
        (id) => prevForest?.byId[id] === nextForest?.byId[id],
      ),
    );
  }
  if (inner.kind === 'subagent-ended') {
    return prevForest?.byId[inner.agentId] === nextForest?.byId[inner.agentId];
  }
  if (inner.kind === 'activity-summary') {
    return inner.members.every((member) =>
      member.kind !== 'subagent-ended' || prevForest?.byId[member.agentId] === nextForest?.byId[member.agentId],
    );
  }
  return true;
}

export function rowSubagentFormOverridesEqual(
  node: TranscriptVirtualNode | undefined,
  prevMap: ReadonlyMap<string, SubagentCardForm>,
  nextMap: ReadonlyMap<string, SubagentCardForm>,
): boolean {
  if (prevMap === nextMap || node === undefined) return true;
  const inner = node.kind === 'history-fold-member' ? node.member : node;
  if (inner.kind === 'subagent') {
    return prevMap.get(inner.subagentId) === nextMap.get(inner.subagentId);
  }
  if (inner.kind === 'subagent-group') {
    return inner.members.every((member) => prevMap.get(member.subagentId) === nextMap.get(member.subagentId));
  }
  return true;
}

function sameDispatchedSharedForNode<TRowActions>(
  node: TranscriptVirtualNode | undefined,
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
    rowAgentNamesEqual(node, prev.agentNames, next.agentNames) &&
    rowSenderIdentitiesEqual(node, prev.senderIdentities, next.senderIdentities) &&
    rowChildBlocksEqual(node, prev.childBlocks, next.childBlocks, prev.forest, next.forest) &&
    rowForestEqual(node, prev.forest, next.forest) &&
    prev.rowActions === next.rowActions &&
    rowLatestFinalAssistantEqual(node, prev.latestFinalAssistantId, next.latestFinalAssistantId) &&
    rowLatestRegeneratableTargetEqual(node, prev.latestRegeneratableTarget, next.latestRegeneratableTarget) &&
    rowStoppedTailTurnEqual(node, prev.stoppedTailTurnId, next.stoppedTailTurnId) &&
    rowFailedTailTurnEqual(node, prev.failedTailTurnId, next.failedTailTurnId) &&
    rowSubagentFormOverridesEqual(node, prev.subagentFormOverrides, next.subagentFormOverrides) &&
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
    rowBlockOrderEqual(node, prev.blockOrder, next.blockOrder) &&
    rowPromotedReplyEqual(node, prev.promotedReplyIds, next.promotedReplyIds) &&
    rowForkableAssistantEqual(node, prev.regeneratableAssistantIds, next.regeneratableAssistantIds) &&
    rowForkableAssistantEqual(node, prev.forkableAssistantIds, next.forkableAssistantIds)
  );
}

type DispatchedRowBodyProps<TRowActions> = Omit<
  DispatchedRowProps<TRowActions>,
  'index' | 'rowKey' | 'virtualizer' | 'onDetach' | 'arriving'
>;

function DispatchedTranscriptRowBodyInner<TRowActions>({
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
}: DispatchedRowBodyProps<TRowActions>) {
  const { ProcessRow, MessageRow, QuestionSpeakerHead } = renderers;
  const isMessageRow =
    node !== undefined &&
    ((shared.view === 'message' && isMessageViewOwnRow(node, shared.crossThreadBubble)) || node.kind === 'message');
  const isDialogUser = node !== undefined && !isMessageRow && isDialogUserNode(node, shared.crossThreadBubble);

  return (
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
            latestRegeneratableTarget={shared.latestRegeneratableTarget}
            regeneratableAssistantIds={shared.regeneratableAssistantIds}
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
            latestRegeneratableTarget={shared.latestRegeneratableTarget}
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
            regeneratableAssistantIds={shared.regeneratableAssistantIds}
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
  );
}

function sameDispatchedRowBodyProps<TRowActions>(
  prev: DispatchedRowBodyProps<TRowActions>,
  next: DispatchedRowBodyProps<TRowActions>,
): boolean {
  return (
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
    sameDispatchedSharedForNode(prev.node, prev.shared, next.shared)
  );
}

const DispatchedTranscriptRowBody = memo(
  DispatchedTranscriptRowBodyInner,
  sameDispatchedRowBodyProps,
) as typeof DispatchedTranscriptRowBodyInner;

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
  foldOpen,
  foldIncomplete,
  nonUserTurn,
  noticePlacement,
  offshoots,
  shared,
  renderers,
}: DispatchedRowProps<TRowActions>) {
  return (
    <MeasuredTranscriptRow
      rowKey={rowKey}
      virtualizer={virtualizer}
      index={index}
      arriving={arriving}
      onDetach={onDetach}
    >
      <DispatchedTranscriptRowBody
        first={first}
        topEdge={topEdge}
        spacing={spacing}
        node={node}
        previousSpeakerKey={previousSpeakerKey}
        quotedBlock={quotedBlock}
        turnTailId={turnTailId}
        isTurnTail={isTurnTail}
        turnIncomplete={turnIncomplete}
        turnFoldClosed={turnFoldClosed}
        gapReadStatus={gapReadStatus}
        nodeSuperseded={nodeSuperseded}
        executionBadge={executionBadge}
        foldOpen={foldOpen}
        foldIncomplete={foldIncomplete}
        nonUserTurn={nonUserTurn}
        noticePlacement={noticePlacement}
        offshoots={offshoots}
        shared={shared}
        renderers={renderers}
      />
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
    sameDispatchedRowBodyProps(prev, next),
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
