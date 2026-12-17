/**
 * Timeline row projection, lookup indexing, structural identity stabilization,
 * and inline-editor pin registration extracted from `Transcript.tsx`.
 *
 * Keeps render-time row derivation free of `JSON.stringify`/`JSON.parse` keys
 * and preserves referential identity across streaming token deltas so memoized
 * row dispatchers skip every untouched committed row.
 */

import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react';
import type { ContentRef } from '@kiki/transcript';
import type { SessionCursor } from '@kiki/session-core/transport';
import {
  buildNoticePlacementContext,
  classifyNoticePlacement,
  foldHistory,
  groupBlocks,
  isCrossThreadUserBlock,
  isRoomUserBlock,
  isStandaloneCommTool,
  latestFinalAssistantBlockId,
  latestRegeneratableAssistantTarget,
  latestTurnId,
  latestUnresolvedCompactionId,
  MAIN_AGENT_ID,
  projectMessageView,
  readSubagentEndings,
  regeneratableFinalAssistantBlockIds,
  settledFinalAssistantBlockIds,
  snapshotSubagentAgentId,
  stabilizeAgentForest,
  turnReplyGap,
  type ActivitySummary,
  type AgentForest,
  type LatestRegeneratableAssistantTarget,
  type Block,
  type DisplayNode,
  type HistoryFold,
  type MediaRun,
  type MessageBlock,
  type MessageViewNode,
  type NoticeBlock,
  type SessionViewState,
  type SubagentBlock,
  type SubagentEventBlock,
  type TimelinePlacement,
  type ToolBlock,
  type TurnExecutionInfo,
  type TurnGap,
  type TurnReplyGap,
  type UserBlock,
} from '@kiki/session-core/session';
import type {
  TimelineCrossThreadDisplay,
  TimelineMidTurnProseDisplay,
  TimelineRoomMessageDisplay,
} from '@kiki/session-core/settings';

import { normalizeTurnId } from '../../lib/timelineLocate';
import { isAbortedPromptNotice, isInterruptionNotice } from '../ActivityHistory';
import { MESSAGE_TEXT_ROOTS } from '../ContentContinuation';
import { isInboundCommUserBlock } from '../message/messageSource';
import {
  buildMessageNodes,
  completedTurnIds,
  isInboundHandoff,
  isSilentActivity,
  presenceOf,
  speakerKey,
} from '../message/messageTimeline';
import type { TimelineView } from '../message/messageViewMode';

export interface SenderIdentity {
  readonly title?: string;
  readonly profile?: string;
  readonly model?: string;
}

export interface TurnGapNode {
  readonly kind: 'turn-gap';
  readonly id: string;
  readonly turnId: string;
  readonly gap: TurnGap;
}

export interface HistoryFoldMemberNode {
  readonly kind: 'history-fold-member';
  /** Stable key from the underlying member so canonical fold rekeying keeps visible members mounted. */
  readonly id: string;
  readonly foldId: string;
  readonly turnId: string | undefined;
  readonly member: FoldMemberNode;
  readonly memberIndex: number;
  readonly totalMembers: number;
}

export type FoldMemberNode = HistoryFold['members'][number] | TurnGapNode;
export type RenderHistoryFold = Omit<HistoryFold, 'members'> & { readonly members: readonly FoldMemberNode[] };
export type RenderNode = Exclude<DisplayNode, HistoryFold> | RenderHistoryFold | TurnGapNode;
export type TimelineNode = RenderNode | ActivitySummary;
export type MessageTimelineNode = MessageViewNode | TurnGapNode;
export type TranscriptVirtualNode = TimelineNode | HistoryFoldMemberNode | undefined;

export interface RoundFoldEpochState {
  readonly scopeKey: string;
  readonly armed: boolean;
  readonly openRoundTurnId: string | undefined;
  readonly wasBusy: boolean;
}

export interface RoundFoldEpochInput {
  readonly scopeKey: string;
  readonly turnBusy: boolean;
  readonly runningTurnId: string | undefined;
  readonly latestTurnId: string | undefined;
  readonly hasPendingNewUserTail: boolean;
}

function normalizeOptionalTurn(turnId: string | undefined): string | undefined {
  return turnId === undefined || turnId === '' ? undefined : normalizeTurnId(turnId);
}

function isTurnAdvancing(prevTurnId: string | undefined, nextTurnId: string | undefined): boolean {
  if (nextTurnId === undefined) return false;
  if (prevTurnId === undefined) return true;
  if (prevTurnId === nextTurnId) return false;
  const prevMatch = /^t(\d+)$/.exec(prevTurnId);
  const nextMatch = /^t(\d+)$/.exec(nextTurnId);
  if (prevMatch !== null && nextMatch !== null) {
    return Number(nextMatch[1]) > Number(prevMatch[1]);
  }
  return true;
}

/**
 * Pure armed round-epoch transition (adapted from Codeg `ReplyFoldState`):
 * - Cold-opened idle sessions stay unarmed (`keepOpenTurnId = undefined`), so
 *   prior settled turns start calmly folded.
 * - Observing a live turn arms the view on that turn; settling keeps the round
 *   open (`0px` jump, 0 steps collapsed) until a newer turn starts or the view
 *   switches scope.
 * - Undoing back to an earlier turn disarms so historical turns stay folded.
 */
export function advanceRoundFoldEpoch(
  prev: RoundFoldEpochState,
  input: RoundFoldEpochInput,
): RoundFoldEpochState {
  const explicitRunning = normalizeOptionalTurn(input.runningTurnId);
  const latest = normalizeOptionalTurn(input.latestTurnId);
  const activeNow = input.turnBusy || explicitRunning !== undefined;

  if (prev.scopeKey !== input.scopeKey) {
    return activeNow
      ? {
          scopeKey: input.scopeKey,
          armed: true,
          openRoundTurnId: explicitRunning ?? (input.hasPendingNewUserTail ? undefined : latest),
          wasBusy: input.turnBusy,
        }
      : {
          scopeKey: input.scopeKey,
          armed: false,
          openRoundTurnId: undefined,
          wasBusy: false,
        };
  }

  if (activeNow) {
    let nextOpen = prev.openRoundTurnId;
    if (explicitRunning !== undefined) {
      nextOpen = explicitRunning;
    } else if (input.hasPendingNewUserTail) {
      nextOpen = undefined;
    } else if (!prev.armed || prev.openRoundTurnId === undefined || isTurnAdvancing(prev.openRoundTurnId, latest)) {
      nextOpen = latest;
    }
    if (prev.armed && prev.openRoundTurnId === nextOpen && prev.wasBusy === input.turnBusy) {
      return prev;
    }
    return {
      scopeKey: prev.scopeKey,
      armed: true,
      openRoundTurnId: nextOpen,
      wasBusy: input.turnBusy,
    };
  }

  if (!prev.armed) {
    return prev.wasBusy ? { ...prev, wasBusy: false } : prev;
  }

  if (input.hasPendingNewUserTail) {
    if (prev.openRoundTurnId === undefined && !prev.wasBusy) return prev;
    return {
      scopeKey: prev.scopeKey,
      armed: true,
      openRoundTurnId: undefined,
      wasBusy: false,
    };
  }

  if (latest !== undefined && prev.openRoundTurnId === undefined) {
    return {
      scopeKey: prev.scopeKey,
      armed: true,
      openRoundTurnId: latest,
      wasBusy: false,
    };
  }

  if (latest !== undefined && prev.openRoundTurnId !== undefined && latest !== prev.openRoundTurnId) {
    if (isTurnAdvancing(prev.openRoundTurnId, latest)) {
      return {
        scopeKey: prev.scopeKey,
        armed: true,
        openRoundTurnId: latest,
        wasBusy: false,
      };
    }
    // Latest turn moved backward (e.g. Undo last turn): disarm so older history stays folded.
    return {
      scopeKey: prev.scopeKey,
      armed: false,
      openRoundTurnId: undefined,
      wasBusy: false,
    };
  }

  return prev.wasBusy ? { ...prev, wasBusy: false } : prev;
}

function hasPendingNewUserTailInNodes(nodes: readonly DisplayNode[]): boolean {
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const node = nodes[index]!;
    if (node.kind === 'user') {
      if (
        node.promptStatus === 'queued' ||
        node.branchFold !== undefined ||
        isCrossThreadUserBlock(node) ||
        isRoomUserBlock(node)
      ) {
        continue;
      }
      return (
        node.turnId === undefined &&
        (node.optimisticStatus !== undefined || node.promptStatus === 'running')
      );
    }
    if (displayNodeTurnId(node) !== undefined) return false;
  }
  return false;
}

/**
 * Project expanded `HistoryFold` members directly into the outer primary
 * virtualizer item list so large folds stay virtualized with zero nested
 * scrollbars or `Show more` batch walls.
 */
export function flattenExpandedFolds(
  nodes: readonly TimelineNode[],
  openFolds: ReadonlySet<string>,
): readonly TranscriptVirtualNode[] {
  if (nodes.length === 0) return [undefined];
  if (openFolds.size === 0) return nodes;
  let hasExpanded = false;
  for (const node of nodes) {
    if (node.kind === 'history-fold' && openFolds.has(node.id) && node.members.length > 0) {
      hasExpanded = true;
      break;
    }
  }
  if (!hasExpanded) return nodes;
  const flat: TranscriptVirtualNode[] = [];
  for (const node of nodes) {
    flat.push(node);
    if (node.kind === 'history-fold' && openFolds.has(node.id)) {
      const totalMembers = node.members.length;
      for (let memberIndex = 0; memberIndex < totalMembers; memberIndex += 1) {
        const member = node.members[memberIndex]!;
        flat.push({
          kind: 'history-fold-member',
          id: member.id,
          foldId: node.id,
          turnId: displayNodeTurnId(member) ?? node.turnId,
          member,
          memberIndex,
          totalMembers,
        });
      }
    }
  }
  return flat;
}

export interface TranscriptLocateIndex {
  readonly blocks: Map<string, { index: number; foldId?: string }>;
  readonly turns: Map<string, number>;
  readonly subagents: Map<string, { index: number; foldId?: string }>;
}

export interface CutStepsTurnEntry {
  readonly turnId: string;
  includeFrames: boolean;
}

/**
 * The agent's lane: every row the agent produces (prose, thinking, tools,
 * folds, cards, notices, dividers) ends on one right edge, set by the
 * agent's reading measure rather than by the user's bubbles, which keep the
 * full row and sit on the right on their own.
 */
export const AGENT_LANE = 'w-full max-w-[var(--kiki-agent-column,640px)]';
export const EMPTY_TRANSCRIPT_ITEM_KEY = 'transcript-live-status';
export const EMPTY_PROMOTED: ReadonlySet<string> = new Set();
export const EMPTY_TURN_IDS: readonly string[] = [];
export const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
export const EMPTY_STRING_ARRAY: readonly string[] = [];
export const EMPTY_CUT_STEPS: readonly CutStepsTurnEntry[] = [];

const EMPTY_BLOCK_BY_ID: ReadonlyMap<string, Block> = new Map();
const EMPTY_SENDER_IDENTITIES: ReadonlyMap<string, SenderIdentity> = new Map();
const EMPTY_TURN_GAPS: ReadonlyMap<string, TurnGap> = new Map();
const EMPTY_DISPLAY_NODES: readonly DisplayNode[] = [];
const EMPTY_RENDER_NODES: readonly RenderNode[] = [];

function isSamePrefixTailProseMutation(prev: readonly Block[], next: readonly Block[]): boolean {
  if (prev === next) return true;
  const length = next.length;
  if (length === 0 || prev.length !== length) return false;
  const prevLast = prev[length - 1]!;
  const nextLast = next[length - 1]!;
  if (
    prevLast !== nextLast &&
    ((prevLast.kind !== 'assistant' && prevLast.kind !== 'thinking') ||
      nextLast.kind !== prevLast.kind ||
      nextLast.id !== prevLast.id ||
      nextLast.turnId !== prevLast.turnId)
  ) {
    return false;
  }
  for (let index = length - 2; index >= 0; index -= 1) {
    if (prev[index] !== next[index]) return false;
  }
  return true;
}

function useNonProseBlocks(blocks: readonly Block[]): readonly Block[] {
  const ref = useRef(blocks);
  if (!isSamePrefixTailProseMutation(ref.current, blocks)) {
    ref.current = blocks;
  }
  return ref.current;
}

export const USER_MESSAGE_DETAILS_ROOTS: readonly string[] = ['content', 'presentation', 'origin', 'attachmentIds', 'payload'];
export const USER_MESSAGE_ROOTS: readonly string[] = [...MESSAGE_TEXT_ROOTS, ...USER_MESSAGE_DETAILS_ROOTS];

export function isUserBlockContentIncomplete(user: UserBlock, contentRefs: readonly ContentRef[] | undefined): boolean {
  if (user.contentPending === true) return true;
  const source = user.contentSource;
  if (source === undefined || contentRefs === undefined) return false;
  return contentRefs.some(
    (ref) =>
      ref.source.kind === source.kind &&
      ref.source.id === source.id &&
      ref.source.turnId === source.turnId &&
      ref.source.stepId === source.stepId &&
      ref.path.length > 0 &&
      USER_MESSAGE_ROOTS.includes(String(ref.path[0])),
  );
}

/** Queued prompts wait behind everything already running, in queue order. */
export function queuedPromptsLast(blocks: readonly Block[]): readonly Block[] {
  const isQueued = (block: Block) => block.kind === 'user' && block.promptStatus === 'queued';
  if (!blocks.some(isQueued)) return blocks;
  return [...blocks.filter((block) => !isQueued(block)), ...blocks.filter(isQueued)];
}

export function dedupeBoundaryUserBlocks(blocks: readonly Block[]): readonly Block[] {
  let result: Block[] | null = null;
  const isCandidate = (block: Block): block is UserBlock =>
    block.kind === 'user' &&
    block.turnId !== undefined &&
    block.turnId !== '' &&
    block.promptStatus !== 'queued' &&
    block.agentMessage === undefined &&
    block.branchFold === undefined;
  const isCanonicalUser = (block: UserBlock): boolean =>
    block.id.startsWith('user-msg-') || block.userMessageId !== undefined;
  const isAdjacentBoundaryEcho = (prev: UserBlock, next: UserBlock): boolean => {
    const turn = normalizeTurnId(prev.turnId!);
    if (turn !== normalizeTurnId(next.turnId!)) return false;
    const prevText = prev.text.trim();
    const nextText = next.text.trim();
    if (prevText === '' || prevText !== nextText) return false;
    if (prev.userMessageId !== undefined && next.userMessageId !== undefined && prev.userMessageId !== next.userMessageId) {
      return false;
    }
    if (prev.clientRequestId !== undefined && next.clientRequestId !== undefined && prev.clientRequestId !== next.clientRequestId) {
      return false;
    }
    if (prev.promptId !== undefined && next.promptId !== undefined && prev.promptId !== next.promptId) {
      return false;
    }
    if ((prev.media?.length ?? 0) > 0 && (next.media?.length ?? 0) > 0) return false;
    const sameIdentity =
      prev.id === next.id ||
      (prev.userMessageId !== undefined && (prev.userMessageId === next.userMessageId || next.id === `user-${prev.userMessageId}`)) ||
      (next.userMessageId !== undefined && prev.id === `user-${next.userMessageId}`) ||
      (prev.clientRequestId !== undefined && prev.clientRequestId === next.clientRequestId) ||
      (prev.promptId !== undefined && prev.promptId === next.promptId);
    if (sameIdentity) return true;
    const turnOrdinal = turn.startsWith('t') ? turn.slice(1) : turn;
    const syntheticTurnId = `user-prompt-${turnOrdinal}`;
    const syntheticPromptId = `prompt-${turnOrdinal}`;
    const isSyntheticTurnPrompt = (block: UserBlock): boolean =>
      block.id === syntheticTurnId &&
      (block.promptId === undefined || block.promptId === syntheticPromptId);
    return (
      (prev.id.startsWith('user-msg-') && isSyntheticTurnPrompt(next)) ||
      (next.id.startsWith('user-msg-') && isSyntheticTurnPrompt(prev)) ||
      (isCanonicalUser(prev) && isSyntheticTurnPrompt(next)) ||
      (isCanonicalUser(next) && isSyntheticTurnPrompt(prev))
    );
  };
  const mergeUser = (primary: UserBlock, secondary: UserBlock): UserBlock => ({
    ...secondary,
    ...primary,
    createdAt: primary.createdAt ?? secondary.createdAt,
    media: primary.media !== undefined && primary.media.length > 0 ? primary.media : secondary.media,
    promptId: primary.promptId ?? secondary.promptId,
    promptOutcome: primary.promptOutcome ?? secondary.promptOutcome,
    presentation: primary.presentation ?? secondary.presentation,
    userMessageId: primary.userMessageId ?? secondary.userMessageId,
    clientRequestId: primary.clientRequestId ?? secondary.clientRequestId,
  });
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    const prevIndex = result === null ? i - 1 : result.length - 1;
    const prev = prevIndex >= 0 ? (result === null ? blocks[prevIndex] : result[prevIndex]) : undefined;
    if (prev !== undefined && isCandidate(prev) && isCandidate(block) && isAdjacentBoundaryEcho(prev, block)) {
      result ??= blocks.slice(0, i);
      const primary =
        (block.id.startsWith('user-msg-') && !prev.id.startsWith('user-msg-')) ||
        (isCanonicalUser(block) && !isCanonicalUser(prev))
          ? block
          : prev;
      const secondary = primary === block ? prev : block;
      result[prevIndex] = mergeUser(primary, secondary);
      continue;
    }
    if (result !== null) result.push(block);
  }
  return result ?? blocks;
}

function matchesTailErrorText(
  noticeText: string,
  noticeDetails?: string,
  tailError?: string,
  tailErrorDetails?: string,
): boolean {
  const notice = noticeText.trim();
  if (notice === '') return false;
  const combinedTail = [tailError?.trim(), tailErrorDetails?.trim()]
    .filter((part): part is string => part !== undefined && part !== '')
    .join('\n');
  if (combinedTail === '') return false;
  if (!(combinedTail === notice || combinedTail.includes(notice))) return false;
  const details = noticeDetails?.trim();
  if (details !== undefined && details !== '' && !combinedTail.includes(details)) return false;
  return true;
}

export function isTurnFailureNotice(
  block: NoticeBlock,
  tail?: { readonly error?: string; readonly errorDetails?: string },
): boolean {
  if (
    block.compactionPhase !== undefined ||
    block.compactionFailure !== undefined ||
    block.i18n?.key === 'transcript.marker.compactionFailed' ||
    block.taskRef !== undefined ||
    block.modelSwitch !== undefined ||
    block.executor !== undefined ||
    block.externalText !== undefined
  ) {
    return false;
  }
  if (
    block.i18n?.key === 'notice.turnFailedDetail' ||
    block.i18n?.key === 'notice.turnFailed' ||
    block.i18n?.key === 'notice.promptFailed'
  ) {
    const details = block.errorDetails?.trim();
    if (details !== undefined && details !== '') {
      const combinedTail = [tail?.error?.trim(), tail?.errorDetails?.trim()].filter(Boolean).join('\n');
      if (!combinedTail.includes(details)) return false;
    }
    return true;
  }
  return block.tone === 'danger' && matchesTailErrorText(block.text, block.errorDetails, tail?.error, tail?.errorDetails);
}

export function isPersonaHandoffUser(node: UserBlock): boolean {
  return node.peerThread?.personaId !== undefined && node.peerThread.senderName !== undefined;
}

export function isMessageViewOwnRow(
  node: TimelineNode | HistoryFoldMemberNode,
  crossThreadBubble = true,
): node is MessageBlock | ActivitySummary | NoticeBlock | UserBlock | ToolBlock {
  if (node.kind === 'history-fold-member') return false;
  if (node.kind === 'message' || node.kind === 'activity-summary') return true;
  if (node.kind === 'tool') return isStandaloneCommTool(node);
  if (node.kind === 'notice') return node.executor === undefined && node.externalText === undefined;
  if (node.kind === 'user') {
    if (crossThreadBubble && isCrossThreadUserBlock(node) && !isPersonaHandoffUser(node)) return false;
    return isInboundHandoff(node);
  }
  return false;
}

export function messageSpeakerKey(node: TranscriptVirtualNode): string | undefined {
  return node === undefined || node.kind === 'turn-gap' || node.kind === 'history-fold-member'
    ? undefined
    : speakerKey(node as MessageViewNode);
}

export function nodeKey(node: TimelineNode | HistoryFoldMemberNode): string {
  return node.id;
}

export function virtualNodeKey(node: TranscriptVirtualNode): string {
  return node === undefined ? EMPTY_TRANSCRIPT_ITEM_KEY : nodeKey(node);
}

export function isDialogUserNode(node: TimelineNode | HistoryFoldMemberNode, crossThreadBubble: boolean): boolean {
  if (node.kind !== 'user') return false;
  return !isInboundCommUserBlock(node) || (crossThreadBubble && isCrossThreadUserBlock(node));
}

function isMessageViewStatusRow(node: TimelineNode | HistoryFoldMemberNode, crossThreadBubble = true): boolean {
  if (node.kind === 'history-fold-member') return false;
  if (node.kind === 'activity-summary' || node.kind === 'turn-gap') return true;
  if (node.kind === 'tool') return isStandaloneCommTool(node);
  if (node.kind === 'user') {
    return !(crossThreadBubble && isCrossThreadUserBlock(node) && !isPersonaHandoffUser(node)) && isInboundHandoff(node);
  }
  if (node.kind === 'notice') return node.executor === undefined && node.externalText === undefined;
  return node.kind === 'message' && (node.status === 'failed' || node.status === 'cancelled' || node.handoff !== undefined);
}

export function rowSpacing(
  previous: TranscriptVirtualNode,
  node: TranscriptVirtualNode,
  view: 'process' | 'message' = 'process',
  crossThreadBubble = true,
): string {
  if (previous === undefined || node === undefined) return '';
  if (node.kind === 'history-fold-member') {
    if (previous.kind === 'history-fold' && previous.id === node.foldId) return '-mt-[13px]';
    if (previous.kind === 'history-fold-member' && previous.foldId === node.foldId) return '-mt-[17px]';
  }
  if (view === 'message') {
    if (isMessageViewStatusRow(node, crossThreadBubble)) return '-mt-2';
    const speaker = messageSpeakerKey(node);
    if (speaker !== undefined && messageSpeakerKey(previous) === speaker) return '-mt-2';
  } else if (node.kind === 'message') {
    const speaker = messageSpeakerKey(node);
    if (speaker !== undefined && messageSpeakerKey(previous) === speaker) return '-mt-2';
  }
  if (isDialogUserNode(node, crossThreadBubble)) return 'mt-1';
  const lane = timelineLane(node, undefined, crossThreadBubble);
  const previousLane = timelineLane(previous, undefined, crossThreadBubble);
  if (lane === 'activity' && previousLane === 'activity') return '-mt-3';
  if ((lane === 'activity' && previous.kind === 'assistant') || (node.kind === 'assistant' && previousLane === 'activity')) {
    return '-mt-0.5';
  }
  return '';
}

const CARD_ABSORBED_EVENTS: ReadonlySet<SubagentEventBlock['event']> = new Set([
  'spawned',
  'completed',
  'failed',
  'cancelled',
]);

export function mergeSubagentRows(nodes: readonly DisplayNode[]): readonly DisplayNode[] {
  const cards = new Set<string>();
  const cardTaskIds = new Set<string>();
  const cardCountByAgent = new Map<string, number>();
  const dispatchCalls = new Set<string>();
  const sentCalls = new Set<string>();
  const questionCalls = new Set<string>();
  for (const node of nodes) {
    if (node.kind === 'question' && node.request.tool_call_id !== undefined && node.request.tool_call_id !== '') {
      questionCalls.add(node.request.tool_call_id);
    }
    if (node.kind === 'subagent-event' && node.event === 'sent' && node.anchorToolCallId !== undefined) {
      sentCalls.add(node.anchorToolCallId);
    }
    if (node.kind !== 'subagent') continue;
    cards.add(node.subagentId);
    cardCountByAgent.set(node.subagentId, (cardCountByAgent.get(node.subagentId) ?? 0) + 1);
    if (node.taskId !== undefined && node.taskId !== '') cardTaskIds.add(node.taskId);
    if (node.parentToolCallId !== undefined && node.parentToolCallId !== '') dispatchCalls.add(node.parentToolCallId);
  }
  if (cards.size === 0 && sentCalls.size === 0 && questionCalls.size === 0) return nodes;
  const absorbed = (node: DisplayNode): boolean => {
    if (node.kind === 'subagent-event') {
      if (node.event === 'resumed' && node.anchorToolCallId !== undefined && dispatchCalls.has(node.anchorToolCallId)) {
        return true;
      }
      if (!cards.has(node.subagentId) || !CARD_ABSORBED_EVENTS.has(node.event)) return false;
      const prefix = `subagent-event-${node.subagentId}-${node.event}-`;
      if (node.id.startsWith(prefix)) {
        const eventTaskId = node.id.slice(prefix.length);
        if (eventTaskId !== '' && cardTaskIds.size > 0 && (cardCountByAgent.get(node.subagentId) ?? 0) > 1) {
          return cardTaskIds.has(eventTaskId);
        }
      }
      return true;
    }
    if (node.kind !== 'tool' || node.status === 'error' || node.isError === true) return false;
    if (dispatchCalls.has(node.toolCallId)) return true;
    if (node.status === 'done' && sentCalls.has(node.toolCallId)) return true;
    if (questionCalls.has(node.toolCallId)) return true;
    const refs = node.agentRefs ?? [];
    return refs.length > 0 && refs.every((ref) => cards.has(ref.agentId) && (cardCountByAgent.get(ref.agentId) ?? 0) <= 1);
  };
  const merged = nodes.filter((node) => !absorbed(node));
  return merged.length === nodes.length ? nodes : merged;
}

/** Turn a display node belongs to (tool groups take their first tool's). */
export function displayNodeTurnId(node: TimelineNode | HistoryFoldMemberNode): string | undefined {
  if (node.kind === 'history-fold-member') return node.turnId;
  if (node.kind === 'tool-group') return node.tools[0]?.turnId;
  if (node.kind === 'subagent') return node.parentTurnId;
  return 'turnId' in node ? node.turnId : undefined;
}

/** Every turn ID represented by a display node, including members inside folds and grouped rows. */
export function collectDisplayNodeTurnIds(node: TimelineNode | HistoryFoldMemberNode, out: string[]): void {
  const direct = displayNodeTurnId(node);
  if (direct !== undefined) out.push(direct);
  switch (node.kind) {
    case 'history-fold-member':
      collectDisplayNodeTurnIds(node.member, out);
      return;
    case 'tool-group':
      for (const tool of node.tools) {
        if (tool.turnId !== undefined) out.push(tool.turnId);
      }
      return;
    case 'media-run':
    case 'subagent-group':
    case 'history-fold':
    case 'activity-summary':
      for (const member of node.members) {
        collectDisplayNodeTurnIds(member, out);
      }
      return;
    default:
      return;
  }
}

export function timelineLane(
  node: TimelineNode | HistoryFoldMemberNode,
  noticePlacement?: TimelinePlacement,
  crossThreadBubble = true,
): 'conversation' | 'activity' | 'divider' {
  if (node.kind === 'history-fold-member') return 'activity';
  switch (node.kind) {
    case 'user':
      return isDialogUserNode(node, crossThreadBubble) ? 'conversation' : 'activity';
    case 'assistant':
      return 'conversation';
    case 'message':
      return node.handoff !== undefined || node.status === 'failed' || node.status === 'cancelled'
        ? 'activity'
        : 'conversation';
    case 'approval':
      return node.resolution === undefined ? 'conversation' : 'activity';
    case 'question':
      return node.outcome === undefined ? 'conversation' : 'activity';
    case 'notice': {
      if (node.externalText !== undefined) return 'activity';
      const placement = noticePlacement ?? classifyNoticePlacement(node);
      if (placement === 'epoch') return 'divider';
      if (placement === 'error') return 'conversation';
      return 'activity';
    }
    case 'system':
      return node.variant === 'compaction_summary' ? 'divider' : 'activity';
    default:
      return 'activity';
  }
}

/** Turn ids arrive as `3` or `t3` depending on the source; compare normalized. */
export function sameTurn(left: string | undefined, right: string | undefined): boolean {
  if (left === undefined || right === undefined) return false;
  const norm = (value: string) => (value.startsWith('t') ? value : `t${value}`);
  return norm(left) === norm(right);
}

export function useStableMap<K, V>(build: () => Map<K, V>, deps: readonly unknown[]): ReadonlyMap<K, V> {
  const ref = useRef<ReadonlyMap<K, V> | null>(null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => {
    const next = build();
    const prev = ref.current;
    if (prev !== null && prev.size === next.size) {
      let identical = true;
      for (const [key, value] of next) {
        if (prev.get(key) !== value) {
          identical = false;
          break;
        }
      }
      if (identical) return prev;
    }
    ref.current = next;
    return next;
  }, deps);
}

export function useStableForest<T extends AgentForest | undefined>(forest: T): T {
  const ref = useRef<AgentForest | undefined>(undefined);
  if (forest === undefined) {
    ref.current = undefined;
    return forest;
  }
  const stable = stabilizeAgentForest(ref.current, forest);
  ref.current = stable;
  return stable as T;
}

export function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

export function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function sameCutStepsEntries(
  a: readonly CutStepsTurnEntry[],
  b: readonly CutStepsTurnEntry[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]!.turnId !== b[i]!.turnId || a[i]!.includeFrames !== b[i]!.includeFrames) {
      return false;
    }
  }
  return true;
}

function sameEndingTasks(
  previous: SessionViewState['tasks'],
  next: SessionViewState['tasks'],
): boolean {
  if (previous === next) return true;
  if (previous.length !== next.length) return false;
  for (let i = 0; i < previous.length; i += 1) {
    const a = previous[i]!;
    const b = next[i]!;
    if (a === b) continue;
    if (
      a.id !== b.id ||
      a.agent_id !== b.agent_id ||
      a.status !== b.status ||
      a.stop_reason !== b.stop_reason ||
      a.started_at !== b.started_at ||
      a.completed_at !== b.completed_at ||
      a.output_preview !== b.output_preview ||
      a.model !== b.model ||
      a.thinking_effort !== b.thinking_effort
    ) {
      return false;
    }
  }
  return true;
}

export function useStableEndingTasks(tasks: SessionViewState['tasks']): SessionViewState['tasks'] {
  const ref = useRef(tasks);
  return useMemo(() => {
    if (sameEndingTasks(ref.current, tasks)) return ref.current;
    ref.current = tasks;
    return tasks;
  }, [tasks]);
}

export function useStableStringArray(values: readonly string[]): readonly string[] {
  const ref = useRef(EMPTY_STRING_ARRAY);
  if (values.length === 0) {
    ref.current = EMPTY_STRING_ARRAY;
    return EMPTY_STRING_ARRAY;
  }
  if (sameStringArray(ref.current, values)) return ref.current;
  ref.current = values;
  return values;
}

export function useStableStringSet(build: () => ReadonlySet<string>, deps: readonly unknown[]): ReadonlySet<string> {
  const ref = useRef(EMPTY_STRING_SET);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => {
    const next = build();
    if (next.size === 0) {
      ref.current = EMPTY_STRING_SET;
      return EMPTY_STRING_SET;
    }
    if (sameStringSet(ref.current, next)) return ref.current;
    ref.current = next;
    return next;
  }, deps);
}

export function useStableCutStepsEntries(values: readonly CutStepsTurnEntry[]): readonly CutStepsTurnEntry[] {
  const ref = useRef(EMPTY_CUT_STEPS);
  if (values.length === 0) {
    ref.current = EMPTY_CUT_STEPS;
    return EMPTY_CUT_STEPS;
  }
  if (sameCutStepsEntries(ref.current, values)) return ref.current;
  ref.current = values;
  return values;
}

export function inheritOpenHistoryFolds(
  previous: readonly RenderNode[],
  current: readonly RenderNode[],
  open: ReadonlySet<string>,
): ReadonlySet<string> {
  if (open.size === 0) return open;
  const memberIds = (fold: RenderHistoryFold) => fold.members.flatMap((member) =>
    member.kind === 'turn-gap'
      ? []
      : member.kind === 'tool-group'
        ? [member.id, ...member.members.map((item) => item.id)]
        : [member.id]);
  const previousByMember = new Map<string, string>();
  for (const node of previous) {
    if (node.kind === 'history-fold' && open.has(node.id)) {
      for (const id of memberIds(node)) previousByMember.set(id, node.id);
    }
  }
  const currentIds = new Set(current.filter((node) => node.kind === 'history-fold').map((node) => node.id));
  let next: Set<string> | undefined;
  for (const node of current) {
    if (node.kind !== 'history-fold') continue;
    for (const id of memberIds(node)) {
      const predecessor = previousByMember.get(id);
      if (predecessor === undefined || predecessor === node.id) continue;
      next ??= new Set(open);
      next.add(node.id);
      if (!currentIds.has(predecessor)) next.delete(predecessor);
    }
  }
  return next ?? open;
}

function sameOptionalStringArray(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function messageBlocksEqual(a: MessageBlock, b: MessageBlock): boolean {
  if (a === b) return true;
  if (
    a.id !== b.id ||
    a.toolCallId !== b.toolCallId ||
    a.messageId !== b.messageId ||
    a.origin !== b.origin ||
    a.status !== b.status ||
    a.text !== b.text ||
    a.to !== b.to ||
    a.replyTo !== b.replyTo ||
    a.reached !== b.reached ||
    a.personaId !== b.personaId ||
    a.senderName !== b.senderName ||
    a.sourceSessionId !== b.sourceSessionId ||
    a.startedAt !== b.startedAt ||
    a.turnId !== b.turnId ||
    a.failureDetail !== b.failureDetail ||
    a.sourceTool !== b.sourceTool ||
    a.itemIndex !== b.itemIndex ||
    a.sourceBlock !== b.sourceBlock
  ) {
    return false;
  }
  if (a.handoff !== b.handoff) {
    if (
      a.handoff === undefined ||
      b.handoff === undefined ||
      a.handoff.targetPersonaId !== b.handoff.targetPersonaId ||
      a.handoff.targetSessionId !== b.handoff.targetSessionId ||
      a.handoff.targetName !== b.handoff.targetName ||
      a.handoff.messageId !== b.handoff.messageId
    ) {
      return false;
    }
  }
  if (!sameOptionalStringArray(a.deliveredTo, b.deliveredTo)) return false;
  if (a.attachments !== b.attachments) {
    if (a.attachments.length !== b.attachments.length) return false;
    for (let i = 0; i < a.attachments.length; i += 1) {
      const left = a.attachments[i]!;
      const right = b.attachments[i]!;
      if (
        left !== right &&
        (left.blobId !== right.blobId ||
          left.sourceId !== right.sourceId ||
          left.path !== right.path ||
          left.title !== right.title ||
          left.mimeType !== right.mimeType ||
          left.size !== right.size ||
          left.kind !== right.kind)
      ) {
        return false;
      }
    }
  }
  if (a.channels !== b.channels) {
    if (a.channels === undefined || b.channels === undefined || a.channels.length !== b.channels.length) return false;
    for (let i = 0; i < a.channels.length; i += 1) {
      const left = a.channels[i]!;
      const right = b.channels[i]!;
      if (
        left !== right &&
        (left.channelId !== right.channelId ||
          left.status !== right.status ||
          left.detail !== right.detail ||
          !sameOptionalStringArray(left.messageIds, right.messageIds) ||
          !sameOptionalStringArray(left.unsupported, right.unsupported))
      ) {
        return false;
      }
    }
  }
  return true;
}

function activitySummariesEqual(a: ActivitySummary, b: ActivitySummary): boolean {
  if (a === b) return true;
  if (
    a.id !== b.id ||
    a.turnId !== b.turnId ||
    a.running !== b.running ||
    a.failed !== b.failed ||
    a.durationMs !== b.durationMs ||
    a.agentsDone !== b.agentsDone ||
    a.counts.tools !== b.counts.tools ||
    a.counts.reads !== b.counts.reads ||
    a.counts.commands !== b.counts.commands ||
    a.counts.thinking !== b.counts.thinking ||
    a.counts.subagents !== b.counts.subagents ||
    a.counts.memories !== b.counts.memories ||
    !sameOptionalStringArray(a.turnIds, b.turnIds) ||
    a.members.length !== b.members.length
  ) {
    return false;
  }
  if (a.sentMessages !== b.sentMessages) {
    if (
      a.sentMessages === undefined ||
      b.sentMessages === undefined ||
      a.sentMessages.length !== b.sentMessages.length
    ) {
      return false;
    }
    for (let i = 0; i < a.sentMessages.length; i += 1) {
      const left = a.sentMessages[i]!;
      const right = b.sentMessages[i]!;
      if (left.subagentId !== right.subagentId || left.name !== right.name || left.count !== right.count) {
        return false;
      }
    }
  }
  for (let i = 0; i < a.members.length; i += 1) {
    const left = a.members[i]!;
    const right = b.members[i]!;
    if (left === right) continue;
    if (left.kind === 'subagent-ended' && right.kind === 'subagent-ended') {
      if (!displayNodesEqual(left, right)) return false;
      continue;
    }
    return false;
  }
  return true;
}

export function displayNodesEqual(a: RenderNode, b: RenderNode): boolean {
  if (a === b) return true;
  if (a.kind === 'message' && b.kind === 'message') {
    return messageBlocksEqual(a, b);
  }
  if (a.kind === 'turn-gap' && b.kind === 'turn-gap') {
    return a.id === b.id && a.turnId === b.turnId &&
      a.gap.at === b.gap.at && a.gap.afterStepId === b.gap.afterStepId && a.gap.reason === b.gap.reason;
  }
  if (a.kind === 'tool-group' && b.kind === 'tool-group') {
    return (
      a.id === b.id &&
      a.members.length === b.members.length &&
      a.members.every((member, index) => member === b.members[index])
    );
  }
  if ((a.kind === 'media-run' && b.kind === 'media-run') || (a.kind === 'subagent-group' && b.kind === 'subagent-group')) {
    return (
      a.id === b.id &&
      (a.kind !== 'media-run' || a.latest === (b as MediaRun).latest) &&
      a.members.length === b.members.length &&
      a.members.every((member, index) => member === b.members[index])
    );
  }
  if (a.kind === 'subagent-ended' && b.kind === 'subagent-ended') {
    return a.id === b.id && a.note === b.note && a.task === b.task && a.outcome === b.outcome &&
      a.dispatchOnPage === b.dispatchOnPage && a.dispatchCardId === b.dispatchCardId;
  }
  if (a.kind === 'history-fold' && b.kind === 'history-fold') {
    return (
      a.id === b.id &&
      a.reason === b.reason &&
      a.members.length === b.members.length &&
      a.members.every((member, index) => displayNodesEqual(member, b.members[index]!))
    );
  }
  return false;
}

export function timelineNodesEqual(a: TranscriptVirtualNode, b: TranscriptVirtualNode): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  if (a.kind === 'history-fold-member' && b.kind === 'history-fold-member') {
    return (
      a.id === b.id &&
      a.foldId === b.foldId &&
      a.turnId === b.turnId &&
      a.memberIndex === b.memberIndex &&
      a.totalMembers === b.totalMembers &&
      displayNodesEqual(a.member, b.member)
    );
  }
  if (a.kind === 'history-fold-member' || b.kind === 'history-fold-member') return false;
  if (a.kind === 'activity-summary' && b.kind === 'activity-summary') {
    return activitySummariesEqual(a, b);
  }
  if (a.kind === 'activity-summary' || b.kind === 'activity-summary') return false;
  return displayNodesEqual(a, b);
}

export function nodeMatchesStepId(node: TimelineNode, stepId: string): boolean {
  switch (node.kind) {
    case 'assistant':
    case 'thinking':
    case 'tool':
    case 'shell':
      return node.stepId === stepId;
    case 'message':
      return node.sourceTool?.stepId === stepId || node.sourceBlock?.stepId === stepId;
    case 'tool-group':
    case 'media-run':
    case 'subagent-group':
      return node.members.some((member) => nodeMatchesStepId(member, stepId));
    case 'history-fold':
      return node.members.some((member) => member.kind !== 'turn-gap' && nodeMatchesStepId(member, stepId));
    case 'activity-summary':
      return node.members.some((member) => nodeMatchesStepId(member, stepId));
    default:
      return 'contentSource' in node && node.contentSource?.kind === 'frame' && node.contentSource.stepId === stepId;
  }
}

function isTurnOpeningRow(node: TimelineNode): boolean {
  if (node.kind === 'user') return node.contentSource?.kind !== 'frame';
  if (node.kind === 'system' || node.kind === 'system-reminder' || node.kind === 'skill') {
    return node.contentSource?.kind !== 'frame';
  }
  return false;
}

export function nodeContainsTurnGap(node: TimelineNode | HistoryFoldMemberNode): boolean {
  if (node.kind === 'turn-gap') return true;
  if (node.kind === 'history-fold-member') return node.member.kind === 'turn-gap';
  return node.kind === 'history-fold' && node.members.some((member) => member.kind === 'turn-gap');
}

export function resolveVisibleTurnGaps(
  state: SessionViewState,
  liveTurnId: string | undefined,
): ReadonlyMap<string, TurnGap> {
  const rawGaps = state.turnGaps;
  const hasRawGaps = rawGaps !== undefined && Object.keys(rawGaps).length > 0;
  if (!hasRawGaps && state.incompleteTurnIds.length === 0) return EMPTY_TURN_GAPS;
  const map = new Map<string, TurnGap>();
  const explicitKeys = new Set<string>();
  if (rawGaps !== undefined) {
    for (const [turnId, gap] of Object.entries(rawGaps)) {
      const key = normalizeTurnId(turnId);
      explicitKeys.add(key);
      if (gap.reason === 'stale' && state.busy && sameTurn(turnId, liveTurnId)) continue;
      map.set(key, gap);
    }
  }
  for (const turnId of state.incompleteTurnIds) {
    const key = normalizeTurnId(turnId);
    if (!explicitKeys.has(key) && !map.has(key)) map.set(key, { at: 'turn', reason: 'partial' });
  }
  return map;
}

export function placeTurnGapNodes<T extends TimelineNode>(
  nodes: readonly T[],
  turnGaps: ReadonlyMap<string, TurnGap>,
): readonly (T | RenderHistoryFold | TurnGapNode)[] {
  if (turnGaps.size === 0 || nodes.length === 0) return nodes;
  const turnFirstIndex = new Map<string, number>();
  const turnLastIndex = new Map<string, number>();
  const turnOpeningEndIndex = new Map<string, number>();
  const turnPastOpening = new Set<string>();
  nodes.forEach((node, index) => {
    const rawTurnId = displayNodeTurnId(node);
    if (rawTurnId === undefined) return;
    const key = normalizeTurnId(rawTurnId);
    if (!turnGaps.has(key)) return;
    if (!turnFirstIndex.has(key)) turnFirstIndex.set(key, index);
    turnLastIndex.set(key, index);
    if (!turnPastOpening.has(key)) {
      if (isTurnOpeningRow(node)) turnOpeningEndIndex.set(key, index);
      else turnPastOpening.add(key);
    }
  });
  if (turnFirstIndex.size === 0) return nodes;

  const beforeAt = new Map<number, TurnGapNode[]>();
  const afterAt = new Map<number, TurnGapNode[]>();
  const foldReplacements = new Map<number, RenderHistoryFold>();
  const push = (bucket: Map<number, TurnGapNode[]>, index: number, gapNode: TurnGapNode) => {
    const list = bucket.get(index);
    if (list === undefined) bucket.set(index, [gapNode]);
    else list.push(gapNode);
  };

  for (const [turnKey, firstIndex] of turnFirstIndex) {
    const gap = turnGaps.get(turnKey);
    if (gap === undefined) continue;
    const lastIndex = turnLastIndex.get(turnKey)!;
    const canonicalTurnId = displayNodeTurnId(nodes[firstIndex]!) ?? turnKey;
    const gapNode: TurnGapNode = { kind: 'turn-gap', id: `turn-gap-${canonicalTurnId}`, turnId: canonicalTurnId, gap };
    if (gap.at === 'start') {
      const openingEnd = turnOpeningEndIndex.get(turnKey);
      if (openingEnd !== undefined) push(afterAt, openingEnd, gapNode);
      else push(beforeAt, firstIndex, gapNode);
      continue;
    }
    if (gap.at === 'between' && gap.afterStepId !== undefined) {
      let anchorIndex: number | undefined;
      for (let index = firstIndex; index <= lastIndex; index += 1) {
        const candidate = nodes[index]!;
        const candidateTurn = displayNodeTurnId(candidate);
        if (candidateTurn !== undefined && normalizeTurnId(candidateTurn) === turnKey && nodeMatchesStepId(candidate, gap.afterStepId)) {
          anchorIndex = index;
        }
      }
      if (anchorIndex !== undefined) {
        const anchorNode = nodes[anchorIndex]!;
        if (anchorNode.kind === 'history-fold') {
          let memberAnchor: number | undefined;
          anchorNode.members.forEach((member, memberIndex) => {
            if (member.kind !== 'turn-gap' && nodeMatchesStepId(member, gap.afterStepId!)) memberAnchor = memberIndex;
          });
          if (memberAnchor !== undefined && memberAnchor < anchorNode.members.length - 1) {
            const existing = foldReplacements.get(anchorIndex) ?? anchorNode;
            const nextMembers = [...existing.members];
            nextMembers.splice(memberAnchor + 1, 0, gapNode);
            foldReplacements.set(anchorIndex, { ...existing, members: nextMembers });
            continue;
          }
        }
        push(afterAt, anchorIndex, gapNode);
        continue;
      }
    }
    push(afterAt, lastIndex, gapNode);
  }

  const out: (T | RenderHistoryFold | TurnGapNode)[] = [];
  for (let index = 0; index < nodes.length; index += 1) {
    const before = beforeAt.get(index);
    if (before !== undefined) out.push(...before);
    out.push(foldReplacements.get(index) ?? nodes[index]!);
    const after = afterAt.get(index);
    if (after !== undefined) out.push(...after);
  }
  return out;
}

const locateIndexes = new WeakMap<readonly TranscriptVirtualNode[], TranscriptLocateIndex>();

export function locateIndexFor(virtualNodes: readonly TranscriptVirtualNode[]): TranscriptLocateIndex {
  const cached = locateIndexes.get(virtualNodes);
  if (cached !== undefined) return cached;
  const blocks = new Map<string, { index: number; foldId?: string }>();
  const turns = new Map<string, number>();
  const subagents = new Map<string, { index: number; foldId?: string }>();
  const visit = (node: TimelineNode | HistoryFoldMemberNode, index: number, foldId: string | undefined) => {
    if (node.kind === 'history-fold-member') {
      visit(node.member, index, undefined);
      return;
    }
    blocks.set(node.id, { index, foldId });
    if (node.kind === 'thinking') {
      for (const fragment of node.fragments ?? []) blocks.set(fragment.id, { index, foldId });
    }
    if (node.kind === 'subagent' && !subagents.has(node.subagentId)) subagents.set(node.subagentId, { index, foldId });
    if (node.kind === 'history-fold') {
      const next = virtualNodes[index + 1];
      const isFlattened = next?.kind === 'history-fold-member' && next.foldId === node.id;
      if (!isFlattened) {
        for (const member of node.members) visit(member, index, node.id);
      }
    } else if (node.kind === 'subagent-group' || node.kind === 'media-run') {
      for (const member of node.members) visit(member, index, foldId);
    } else if (node.kind === 'activity-summary') {
      for (const member of node.members) visit(member, index, foldId);
    } else if (node.kind === 'tool-group') {
      for (const member of node.members) blocks.set(member.id, { index, foldId });
    }
    const turnId = displayNodeTurnId(node);
    if (turnId !== undefined) {
      const key = normalizeTurnId(turnId);
      if (!turns.has(key)) turns.set(key, index);
    }
  };
  virtualNodes.forEach((node, index) => { if (node !== undefined) visit(node, index, undefined); });
  const located = { blocks, turns, subagents };
  locateIndexes.set(virtualNodes, located);
  return located;
}

export function anchorIdentityForNode(node: TranscriptVirtualNode): { memberId?: string; turnId?: string } {
  if (node === undefined) return {};
  if (node.kind === 'history-fold-member') return anchorIdentityForNode(node.member);
  const rawTurnId = displayNodeTurnId(node);
  const turnId = rawTurnId === undefined ? undefined : normalizeTurnId(rawTurnId);
  if (
    node.kind === 'history-fold' ||
    node.kind === 'tool-group' ||
    node.kind === 'subagent-group' ||
    node.kind === 'media-run' ||
    node.kind === 'activity-summary'
  ) {
    const firstMember = node.members.find((m) => m.kind !== 'turn-gap');
    return { memberId: firstMember?.id, turnId };
  }
  return { memberId: node.id, turnId };
}

// ---- Inline-editor lifecycle registration (replaces DOM MutationObserver) ----

type RegisterEditingBlockFn = (blockId: string) => () => void;

export interface TranscriptEditingController {
  readonly register: RegisterEditingBlockFn;
  readonly managed: boolean;
  readonly getActiveBlockId: () => string | null;
  readonly setActiveBlockId: (blockId: string | null) => void;
  readonly subscribeActive: (listener: () => void) => () => void;
  /** Conversation tail snapshot for detecting history changes while an editor stays open (E12). */
  readonly getTailSignature: () => string;
  readonly subscribeTail: (listener: () => void) => () => void;
  /** Live session event cursor for pinning optimistic-concurrency edit baselines (H1). */
  readonly getSessionCursor: () => SessionCursor | undefined;
  readonly subscribeCursor: (listener: () => void) => () => void;
}

const NOOP_UNREGISTER = () => undefined;
const NOOP_REGISTER: RegisterEditingBlockFn = () => NOOP_UNREGISTER;
const NOOP_SUBSCRIBE = () => NOOP_UNREGISTER;

const DEFAULT_TRANSCRIPT_EDITING: TranscriptEditingController = {
  register: NOOP_REGISTER,
  managed: false,
  getActiveBlockId: () => null,
  setActiveBlockId: () => undefined,
  subscribeActive: NOOP_SUBSCRIBE,
  getTailSignature: () => '',
  subscribeTail: NOOP_SUBSCRIBE,
  getSessionCursor: () => undefined,
  subscribeCursor: NOOP_SUBSCRIBE,
};

function sameSessionCursor(left: SessionCursor | undefined, right: SessionCursor | undefined): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  return left.seq === right.seq && left.epoch === right.epoch;
}

const TranscriptEditingContext = createContext<TranscriptEditingController>(DEFAULT_TRANSCRIPT_EDITING);

export function TranscriptEditingProvider({
  register,
  scopeKey = '',
  tailSignature = '',
  sessionCursor,
  managed = true,
  children,
}: {
  readonly register: RegisterEditingBlockFn;
  readonly scopeKey?: string;
  readonly tailSignature?: string;
  readonly sessionCursor?: SessionCursor;
  readonly managed?: boolean;
  readonly children: ReactNode;
}) {
  const storeRef = useRef<{
    activeBlockId: string | null;
    tailSignature: string;
    sessionCursor: SessionCursor | undefined;
    scopeKey: string;
    readonly activeListeners: Set<() => void>;
    readonly tailListeners: Set<() => void>;
    readonly cursorListeners: Set<() => void>;
  } | null>(null);
  if (storeRef.current === null) {
    storeRef.current = {
      activeBlockId: null,
      tailSignature,
      sessionCursor,
      scopeKey,
      activeListeners: new Set(),
      tailListeners: new Set(),
      cursorListeners: new Set(),
    };
  }
  useLayoutEffect(() => {
    const store = storeRef.current!;
    if (store.scopeKey !== scopeKey) {
      store.scopeKey = scopeKey;
      if (store.activeBlockId !== null) {
        store.activeBlockId = null;
        for (const listener of store.activeListeners) listener();
      }
    }
    if (store.tailSignature !== tailSignature) {
      store.tailSignature = tailSignature;
      for (const listener of store.tailListeners) listener();
    }
    if (!sameSessionCursor(store.sessionCursor, sessionCursor)) {
      store.sessionCursor = sessionCursor;
      for (const listener of store.cursorListeners) listener();
    }
  }, [scopeKey, tailSignature, sessionCursor]);

  // Context value stays referentially stable across streaming and scroll updates
  // so memoized transcript rows never re-render when `tailSignature` or `sessionCursor` changes.
  const value = useMemo<TranscriptEditingController>(() => ({
    register,
    managed,
    getActiveBlockId: () => storeRef.current?.activeBlockId ?? null,
    setActiveBlockId: (blockId) => {
      const store = storeRef.current;
      if (store === null || store.activeBlockId === blockId) return;
      store.activeBlockId = blockId;
      for (const listener of store.activeListeners) listener();
    },
    subscribeActive: (listener) => {
      const listeners = storeRef.current?.activeListeners;
      if (listeners === undefined) return NOOP_UNREGISTER;
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getTailSignature: () => storeRef.current?.tailSignature ?? '',
    subscribeTail: (listener) => {
      const listeners = storeRef.current?.tailListeners;
      if (listeners === undefined) return NOOP_UNREGISTER;
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSessionCursor: () => storeRef.current?.sessionCursor,
    subscribeCursor: (listener) => {
      const listeners = storeRef.current?.cursorListeners;
      if (listeners === undefined) return NOOP_UNREGISTER;
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  }), [register, managed]);

  return createElement(TranscriptEditingContext.Provider, { value }, children);
}

/**
 * Pin the enclosing transcript row while an inline `EditUserRow` is mounted so
 * scrolling away preserves the unsaved draft without a transcript-wide
 * MutationObserver DOM scan.
 */
export function useRegisterEditingBlock(blockId: string): void {
  const { register } = useContext(TranscriptEditingContext);
  useLayoutEffect(() => register(blockId), [register, blockId]);
}

/**
 * Coordinate single-active history editing across all rows in a `<Transcript>`
 * (user rows, message-view handoff rows, and inbound comm rows). Uses an
 * external store selector so only the row gaining/losing edit focus re-renders.
 */
export function useRowEditingState(blockId: string): {
  readonly editing: boolean;
  readonly startEditing: () => void;
  readonly stopEditing: () => void;
} {
  const ctx = useContext(TranscriptEditingContext);
  const [localEditing, setLocalEditing] = useState(false);
  const managedEditing = useSyncExternalStore(
    ctx.subscribeActive,
    () => ctx.managed && ctx.getActiveBlockId() === blockId,
    () => false,
  );
  const editing = ctx.managed ? managedEditing : localEditing;
  const startEditing = useCallback(() => {
    if (ctx.managed) ctx.setActiveBlockId(blockId);
    else setLocalEditing(true);
  }, [ctx, blockId]);
  const stopEditing = useCallback(() => {
    if (ctx.managed) {
      if (ctx.getActiveBlockId() === blockId) ctx.setActiveBlockId(null);
    } else {
      setLocalEditing(false);
    }
  }, [ctx, blockId]);
  return { editing, startEditing, stopEditing };
}

/** Current timeline tail signature owned by the enclosing `<Transcript>`. */
export function useTranscriptTailSignature(): string {
  const ctx = useContext(TranscriptEditingContext);
  return useSyncExternalStore(ctx.subscribeTail, ctx.getTailSignature, () => '');
}

/** Current session cursor owned by the enclosing `<Transcript>`. */
export function useTranscriptCursor(): SessionCursor | undefined {
  const ctx = useContext(TranscriptEditingContext);
  return useSyncExternalStore(ctx.subscribeCursor, ctx.getSessionCursor, () => undefined);
}

export function useEditingBlockPins(): {
  readonly editingBlockIds: readonly string[];
  readonly registerEditingBlock: RegisterEditingBlockFn;
} {
  const countsRef = useRef(new Map<string, number>());
  const [editingBlockIds, setEditingBlockIds] = useState(EMPTY_STRING_ARRAY);
  const registerEditingBlock = useCallback<RegisterEditingBlockFn>((blockId) => {
    const counts = countsRef.current;
    const prevCount = counts.get(blockId) ?? 0;
    counts.set(blockId, prevCount + 1);
    if (prevCount === 0) {
      setEditingBlockIds((previous) =>
        previous.includes(blockId) ? previous : [...previous, blockId].toSorted(),
      );
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const nextCount = (counts.get(blockId) ?? 1) - 1;
      if (nextCount <= 0) {
        counts.delete(blockId);
        setEditingBlockIds((previous) => {
          if (!previous.includes(blockId)) return previous;
          const next = previous.filter((id) => id !== blockId);
          return next.length === 0 ? EMPTY_STRING_ARRAY : next;
        });
      } else {
        counts.set(blockId, nextCount);
      }
    };
  }, []);
  return { editingBlockIds, registerEditingBlock };
}

// ---- Main row derivation hook ----

export interface UseTimelineRowsInput {
  readonly state: SessionViewState;
  readonly blocks: readonly Block[];
  readonly timelineBlocks: readonly Block[];
  readonly agentId: string;
  readonly view: TimelineView;
  readonly readOnly: boolean;
  readonly connected: boolean | undefined;
  readonly foldSteps: boolean;
  readonly timelineCrossThread: TimelineCrossThreadDisplay;
  readonly timelineRoomMessage: TimelineRoomMessageDisplay;
  readonly timelineMidTurnProse: TimelineMidTurnProseDisplay;
  readonly timelineExpandActiveSteps?: boolean;
  readonly forest: AgentForest | undefined;
  readonly phoneMode: boolean;
  readonly placementInTray: boolean;
  readonly personaName: string | undefined;
  readonly internalProse: boolean;
  readonly openFolds: ReadonlySet<string>;
  readonly setOpenFolds: Dispatch<SetStateAction<ReadonlySet<string>>>;
  readonly onRetryCompaction: ((strategy: 'summarize' | 'relay') => void) | undefined;
}

export interface TimelineRowsResult {
  readonly stableForest: AgentForest | undefined;
  readonly runningTurnId: string | undefined;
  readonly turnBusy: boolean;
  readonly visibleTailTurnId: string | undefined;
  readonly stoppedTailTurnId: string | undefined;
  readonly failedTailTurnId: string | undefined;
  readonly liveTurnId: string | undefined;
  readonly failedTurnIds: readonly string[];
  readonly nonUserTurns: ReadonlySet<string>;
  readonly visibleTurnGaps: ReadonlyMap<string, TurnGap>;
  readonly baseProcessNodes: readonly DisplayNode[];
  readonly processNodes: readonly RenderNode[];
  readonly baseMessageNodes: readonly MessageViewNode[];
  readonly groupedNodes: readonly TimelineNode[];
  readonly mergedPendingLeadId: string | undefined;
  readonly expandedTurnIds: ReadonlySet<string>;
  readonly closedFoldTurns: ReadonlySet<string>;
  readonly effectiveOpenFolds: ReadonlySet<string>;
  readonly promotedReplyIds: ReadonlySet<string>;
  readonly blockById: ReadonlyMap<string, Block>;
  readonly presence: ReturnType<typeof presenceOf>;
  readonly childBlocks: ReadonlyMap<string, SubagentBlock>;
  readonly agentNames: ReadonlyMap<string, string>;
  readonly senderIdentities: ReadonlyMap<string, SenderIdentity>;
  readonly blockOrder: ReadonlyMap<string, number>;
  readonly hasUnresolvedApproval: boolean;
  readonly streamingNow: boolean;
  readonly showTurnStatus: boolean;
  readonly latestFinalAssistantId: string | undefined;
  readonly latestRegeneratableTarget: LatestRegeneratableAssistantTarget | undefined;
  readonly regeneratableAssistantIds: ReadonlySet<string>;
  readonly forkableAssistantIds: ReadonlySet<string>;
  readonly executionBadges: ReadonlyMap<string, TurnExecutionInfo>;
  readonly virtualNodes: readonly TranscriptVirtualNode[];
  readonly virtualNodeKeys: readonly string[];
  readonly lastWorkOrReplyVirtualIndex: number;
  readonly nodeIndexes: ReadonlyMap<string, number>;
  readonly lastKey: string;
  readonly incompleteTurnCandidates: readonly string[];
  readonly turnsWithUserBlock: ReadonlySet<string>;
  readonly failedTurnUserBlock: UserBlock | undefined;
  readonly failedTurnHasWork: boolean;
  readonly failedTailText: string | undefined;
  readonly replyGap: TurnReplyGap | undefined;
  readonly gapTailText: string | undefined;
  readonly latestUnresolvedCompactionFailureId: string | undefined;
  readonly noticePlacementContext: ReturnType<typeof buildNoticePlacementContext>;
  readonly knownAgentIds: ReadonlySet<string>;
  readonly invocationTools: ReadonlyMap<string, ToolBlock>;
}

export function useTimelineRows({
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
  timelineExpandActiveSteps = false,
  forest,
  phoneMode,
  placementInTray,
  personaName,
  internalProse,
  openFolds,
  setOpenFolds,
  onRetryCompaction,
}: UseTimelineRowsInput): TimelineRowsResult {
  const isProcessView = view === 'process';
  const structuralBlocks = useNonProseBlocks(blocks);
  const structuralStateBlocks = useNonProseBlocks(state.blocks);
  const groupedCacheRef = useRef<{
    blocks: readonly Block[];
    foldSteps: boolean;
    nodes: readonly DisplayNode[];
  } | null>(null);
  const nodes = useMemo(() => {
    if (!isProcessView) return EMPTY_DISPLAY_NODES;
    if (!foldSteps) return timelineBlocks;
    const prev = groupedCacheRef.current;
    if (
      prev !== null &&
      prev.foldSteps &&
      prev.nodes.length > 0 &&
      isSamePrefixTailProseMutation(prev.blocks, timelineBlocks) &&
      prev.nodes.at(-1) === prev.blocks.at(-1)
    ) {
      const nextLast = timelineBlocks.at(-1)!;
      const next = prev.nodes.at(-1) === nextLast
        ? prev.nodes
        : [...prev.nodes.slice(0, -1), nextLast];
      groupedCacheRef.current = { blocks: timelineBlocks, foldSteps: true, nodes: next };
      return next;
    }
    const next = groupBlocks(timelineBlocks);
    groupedCacheRef.current = { blocks: timelineBlocks, foldSteps: true, nodes: next };
    return next;
  }, [isProcessView, foldSteps, timelineBlocks]);
  const stableForest = useStableForest(forest);

  const runningTurnId = state.abortableTurnId === undefined ? undefined : `t${state.abortableTurnId}`;
  const mainIdleWithBackgroundWork =
    agentId === MAIN_AGENT_ID &&
    runningTurnId === undefined &&
    state.activePromptId === undefined &&
    (state.session?.main_turn_active === false ||
      state.turnTail !== undefined ||
      state.tasks.some((task) => task.status === 'running'));
  const turnBusy = state.busy && !mainIdleWithBackgroundWork;
  const visibleTailTurnId = turnBusy ? undefined : state.turnTail?.turnId;
  const stoppedTailTurnId =
    visibleTailTurnId !== undefined && state.turnTail?.state === 'cancelled' ? visibleTailTurnId : undefined;
  const failedTailTurnId =
    visibleTailTurnId !== undefined && state.turnTail?.state === 'failed' ? visibleTailTurnId : undefined;

  const tailNodes = useMemo(() => {
    if (!isProcessView) return EMPTY_DISPLAY_NODES;
    if (stoppedTailTurnId === undefined && failedTailTurnId === undefined) return nodes;
    const lastUserIndex = nodes.findLastIndex((node) => node.kind === 'user');
    return nodes
      .filter((node, index) => {
        if (node.kind !== 'notice') return true;
        if (
          stoppedTailTurnId !== undefined &&
          (isAbortedPromptNotice(node) || isInterruptionNotice(node)) &&
          (sameTurn(node.turnId, stoppedTailTurnId) || (node.turnId === undefined && index > lastUserIndex))
        ) {
          return false;
        }
        if (
          failedTailTurnId !== undefined &&
          isTurnFailureNotice(node, state.turnTail) &&
          (sameTurn(node.turnId, failedTailTurnId) || node.turnId === undefined)
        ) {
          return false;
        }
        return true;
      })
      .map((node) =>
        node.kind === 'user' &&
        ((node.promptOutcome?.status === 'aborted' && sameTurn(node.turnId, stoppedTailTurnId)) ||
          (node.promptOutcome?.status === 'failed' && sameTurn(node.turnId, failedTailTurnId)))
          ? { ...node, promptOutcome: undefined }
          : node,
      );
  }, [isProcessView, nodes, stoppedTailTurnId, failedTailTurnId, state.turnTail]);

  const failedTurnUserBlock = useMemo(() => {
    if (failedTailTurnId === undefined) return undefined;
    return structuralBlocks.findLast(
      (block): block is UserBlock => block.kind === 'user' && sameTurn(block.turnId, failedTailTurnId),
    );
  }, [structuralBlocks, failedTailTurnId]);
  const failedTurnHasWork = useMemo(() => (
    failedTailTurnId !== undefined &&
    structuralBlocks.some((block) =>
      sameTurn(displayNodeTurnId(block), failedTailTurnId) &&
      (block.kind === 'tool' || block.kind === 'shell' || block.kind === 'subagent'),
    )
  ), [structuralBlocks, failedTailTurnId]);
  const failedTailText = useMemo(() => {
    const user = failedTurnUserBlock;
    return user === undefined || user.text.trim() === '' || isUserBlockContentIncomplete(user, state.contentRefs)
      ? undefined
      : user.text;
  }, [failedTurnUserBlock, state.contentRefs]);
  const latestUnresolvedCompactionFailureId = useMemo(() => {
    if (readOnly || state.busy || onRetryCompaction === undefined) return undefined;
    return latestUnresolvedCompactionId(structuralBlocks);
  }, [structuralBlocks, readOnly, state.busy, onRetryCompaction]);
  const noticePlacementContext = useMemo(
    () => buildNoticePlacementContext(structuralBlocks, { planModeActive: state.planMode }),
    [structuralBlocks, state.planMode],
  );
  const knownAgentIds = useMemo(() => {
    const ids = new Set<string>();
    if (stableForest !== undefined) {
      for (const id of Object.keys(stableForest.byId)) ids.add(id);
    }
    return ids;
  }, [stableForest]);
  const replyGap = useMemo(
    () => (agentId === MAIN_AGENT_ID ? turnReplyGap(state, { connected }) : undefined),
    [agentId, state, connected],
  );
  const gapTailText = useMemo(() => {
    if (replyGap === undefined) return undefined;
    const user = structuralBlocks.findLast(
      (block): block is UserBlock => block.kind === 'user' && sameTurn(block.turnId, replyGap.turnId),
    );
    return user === undefined || user.text.trim() === '' || isUserBlockContentIncomplete(user, state.contentRefs)
      ? undefined
      : user.text;
  }, [structuralBlocks, replyGap, state.contentRefs]);

  const endingTasks = useStableEndingTasks(state.tasks);
  const mergedCacheRef = useRef<{
    tailNodes: readonly DisplayNode[];
    endingTasks: SessionViewState['tasks'];
    merged: readonly DisplayNode[];
  } | null>(null);
  const mergedNodes = useMemo(() => {
    if (!isProcessView) return EMPTY_DISPLAY_NODES;
    const prev = mergedCacheRef.current;
    if (
      prev !== null &&
      prev.endingTasks === endingTasks &&
      prev.tailNodes.length === tailNodes.length &&
      tailNodes.length > 0 &&
      prev.merged.length > 0
    ) {
      const last = tailNodes.length - 1;
      const prevTailLast = prev.tailNodes[last]!;
      const nextTailLast = tailNodes[last]!;
      if (
        prev.merged.at(-1) === prevTailLast &&
        (prevTailLast.kind === 'assistant' || prevTailLast.kind === 'thinking') &&
        nextTailLast.kind === prevTailLast.kind &&
        nextTailLast.id === prevTailLast.id &&
        nextTailLast.turnId === prevTailLast.turnId
      ) {
        let samePrefix = true;
        for (let i = last - 1; i >= 0; i -= 1) {
          if (prev.tailNodes[i] !== tailNodes[i]) {
            samePrefix = false;
            break;
          }
        }
        if (samePrefix) {
          const next = prevTailLast === nextTailLast
            ? prev.merged
            : [...prev.merged.slice(0, -1), nextTailLast];
          mergedCacheRef.current = { tailNodes, endingTasks, merged: next };
          return next;
        }
      }
    }
    const next = readSubagentEndings(mergeSubagentRows(tailNodes), endingTasks);
    mergedCacheRef.current = { tailNodes, endingTasks, merged: next };
    return next;
  }, [isProcessView, tailNodes, endingTasks]);
  const turnSourceNodes: readonly DisplayNode[] = isProcessView ? mergedNodes : timelineBlocks;
  const liveTurnId = runningTurnId ?? (turnBusy ? latestTurnId(turnSourceNodes) : undefined);
  const latestObservedTurnId = latestTurnId(turnSourceNodes);
  const scopeKey = `${state.sessionId}\0${agentId}`;
  const hasPendingNewUserTail = useMemo(() => hasPendingNewUserTailInNodes(turnSourceNodes), [turnSourceNodes]);
  const [roundFoldEpoch, setRoundFoldEpoch] = useState<RoundFoldEpochState>(() =>
    timelineExpandActiveSteps
      ? advanceRoundFoldEpoch(
          { scopeKey: '', armed: false, openRoundTurnId: undefined, wasBusy: false },
          {
            scopeKey,
            turnBusy,
            runningTurnId,
            latestTurnId: latestObservedTurnId,
            hasPendingNewUserTail,
          },
        )
      : { scopeKey, armed: false, openRoundTurnId: undefined, wasBusy: false },
  );
  const nextRoundFoldEpoch = timelineExpandActiveSteps
    ? advanceRoundFoldEpoch(roundFoldEpoch, {
        scopeKey,
        turnBusy,
        runningTurnId,
        latestTurnId: latestObservedTurnId,
        hasPendingNewUserTail,
      })
    : roundFoldEpoch.armed ||
        roundFoldEpoch.openRoundTurnId !== undefined ||
        roundFoldEpoch.wasBusy ||
        roundFoldEpoch.scopeKey !== scopeKey
      ? { scopeKey, armed: false, openRoundTurnId: undefined, wasBusy: false }
      : roundFoldEpoch;
  if (nextRoundFoldEpoch !== roundFoldEpoch) {
    setRoundFoldEpoch(nextRoundFoldEpoch);
  }
  const keepOpenTurnId =
    timelineExpandActiveSteps && nextRoundFoldEpoch.armed
      ? nextRoundFoldEpoch.openRoundTurnId
      : undefined;
  const failedTurnIds = state.failedTurnIds ?? EMPTY_TURN_IDS;
  const nonUserTurns = useMemo(
    () => new Set((state.nonUserTurnIds ?? EMPTY_TURN_IDS).map(normalizeTurnId)),
    [state.nonUserTurnIds],
  );
  const visibleTurnGaps = useMemo(
    () => resolveVisibleTurnGaps(state, runningTurnId ?? liveTurnId),
    [state, runningTurnId, liveTurnId],
  );
  const baseProcessNodes = useMemo(
    () => (isProcessView
      ? foldHistory(mergedNodes, liveTurnId, {
        keepOpenTurnId,
        forest: stableForest,
        timelineCrossThread,
        timelineRoomMessage,
        timelineMidTurnProse,
      })
      : EMPTY_DISPLAY_NODES),
    [isProcessView, mergedNodes, liveTurnId, keepOpenTurnId, stableForest, timelineCrossThread, timelineRoomMessage, timelineMidTurnProse],
  );
  const processNodes = useMemo(
    () => (isProcessView
      ? placeTurnGapNodes(baseProcessNodes, visibleTurnGaps) as readonly RenderNode[]
      : EMPTY_RENDER_NODES),
    [isProcessView, baseProcessNodes, visibleTurnGaps],
  );
  const lastProcessFoldNodesRef = useRef<{
    readonly scopeKey: string;
    readonly nodes: readonly RenderNode[];
  } | undefined>(
    isProcessView ? { scopeKey, nodes: processNodes } : undefined,
  );
  const inheritedOpenFolds = useMemo(() => {
    if (!isProcessView || openFolds.size === 0) return openFolds;
    const previous = lastProcessFoldNodesRef.current;
    if (previous === undefined || previous.scopeKey !== scopeKey || previous.nodes === processNodes) {
      return openFolds;
    }
    return inheritOpenHistoryFolds(previous.nodes, processNodes, openFolds);
  }, [isProcessView, scopeKey, processNodes, openFolds]);
  const effectiveOpenFolds = inheritedOpenFolds;
  useLayoutEffect(() => {
    if (!isProcessView) return;
    lastProcessFoldNodesRef.current = { scopeKey, nodes: processNodes };
    if (inheritedOpenFolds !== openFolds) {
      setOpenFolds(inheritedOpenFolds);
    }
  }, [isProcessView, scopeKey, processNodes, inheritedOpenFolds, openFolds, setOpenFolds]);
  const baseMessageNodes = useMemo<readonly MessageViewNode[]>(
    () => (view === 'message'
      ? buildMessageNodes(timelineBlocks, {
        busy: turnBusy,
        liveTurnId: runningTurnId,
        failedTurnIds,
        turnTerminals: state.turnTerminals,
        personaName,
        forest: stableForest,
        tasks: state.tasks,
        timelineCrossThread,
        timelineRoomMessage,
      })
        .filter((node) => {
          if (node.kind === 'activity-summary' && isSilentActivity(node)) return false;
          if (
            failedTailTurnId !== undefined &&
            node.kind === 'notice' &&
            sameTurn(node.turnId, failedTailTurnId) &&
            (node.reasonCodes?.includes('message.turn_failed') === true || isTurnFailureNotice(node, state.turnTail))
          ) {
            return false;
          }
          return true;
        })
      : []),
    [view, timelineBlocks, turnBusy, runningTurnId, failedTurnIds, state.turnTerminals, failedTailTurnId, state.turnTail, personaName, stableForest, state.tasks, timelineCrossThread, timelineRoomMessage],
  );
  const messageNodes = useMemo<readonly MessageTimelineNode[]>(
    () => (view === 'message'
      ? placeTurnGapNodes(baseMessageNodes, visibleTurnGaps) as readonly MessageTimelineNode[]
      : []),
    [view, baseMessageNodes, visibleTurnGaps],
  );
  const rawGroupedNodes: readonly TimelineNode[] = view === 'message' ? messageNodes : processNodes;
  const { groupedNodes, mergedPendingLeadId } = useMemo(() => {
    const isPendingInteractionNode = (node: TimelineNode): string | undefined => {
      if (node.kind === 'approval' && node.resolution === undefined) return node.request.approval_id;
      if (node.kind === 'question' && node.outcome === undefined) return node.request.question_id;
      return undefined;
    };
    if (!phoneMode || !placementInTray || readOnly) {
      return { groupedNodes: rawGroupedNodes, mergedPendingLeadId: undefined };
    }
    let leadId: string | undefined;
    for (const block of timelineBlocks) {
      if (block.kind === 'approval' && block.resolution === undefined) {
        leadId = block.request.approval_id;
        break;
      }
      if (block.kind === 'question' && block.outcome === undefined) {
        leadId = block.request.question_id;
        break;
      }
    }
    if (leadId === undefined) {
      return { groupedNodes: rawGroupedNodes, mergedPendingLeadId: undefined };
    }
    const filtered = rawGroupedNodes.filter((node) => {
      const pendingId = isPendingInteractionNode(node);
      return pendingId === undefined || pendingId === leadId;
    });
    return { groupedNodes: filtered, mergedPendingLeadId: leadId };
  }, [rawGroupedNodes, phoneMode, placementInTray, readOnly, timelineBlocks]);

  // Collect open & closed history-fold turns in one pass and stabilize Set
  // identities structurally (zero JSON.stringify / JSON.parse in render).
  const expandedTurnsRef = useRef(EMPTY_STRING_SET);
  const closedFoldTurnsRef = useRef(EMPTY_STRING_SET);
  const { expandedTurnIds, closedFoldTurns } = useMemo(() => {
    const expanded = new Set<string>();
    const closed = new Set<string>();
    for (const node of groupedNodes) {
      if (node.kind !== 'history-fold') continue;
      const target = effectiveOpenFolds.has(node.id) ? expanded : closed;
      if (node.turnIds !== undefined) {
        for (const id of node.turnIds) target.add(id);
      } else if (node.turnId !== undefined) {
        target.add(node.turnId);
      }
      for (const member of node.members) {
        const turn = displayNodeTurnId(member);
        if (turn !== undefined) target.add(turn);
      }
    }
    const nextExpanded: ReadonlySet<string> = expanded.size === 0
      ? EMPTY_STRING_SET
      : sameStringSet(expandedTurnsRef.current, expanded)
        ? expandedTurnsRef.current
        : expanded;
    expandedTurnsRef.current = nextExpanded;
    const nextClosed: ReadonlySet<string> = closed.size === 0
      ? EMPTY_STRING_SET
      : sameStringSet(closedFoldTurnsRef.current, closed)
        ? closedFoldTurnsRef.current
        : closed;
    closedFoldTurnsRef.current = nextClosed;
    return { expandedTurnIds: nextExpanded, closedFoldTurns: nextClosed };
  }, [groupedNodes, effectiveOpenFolds]);

  const promotedReplyIds = useStableStringSet(() => {
    if (view !== 'process' || !internalProse) return EMPTY_PROMOTED;
    return new Set(projectMessageView(timelineBlocks, {
      completedTurnIds: completedTurnIds(timelineBlocks, { busy: turnBusy, liveTurnId: runningTurnId }),
      failedTurnIds,
    }).flatMap((node) => (node.kind === 'message' && node.sourceBlock !== undefined ? [node.sourceBlock.id] : [])));
  }, [view, internalProse, timelineBlocks, turnBusy, runningTurnId, failedTurnIds]);

  const needsBlockIndex = useMemo(
    () => view === 'message' || timelineBlocks.some((block) => block.kind === 'message' && block.replyTo !== undefined),
    [view, timelineBlocks],
  );
  const blockById = useMemo<ReadonlyMap<string, Block>>(
    () => (needsBlockIndex ? new Map(timelineBlocks.map((block) => [block.id, block] as const)) : EMPTY_BLOCK_BY_ID),
    [needsBlockIndex, timelineBlocks],
  );
  const presence = useMemo(() => (view === 'message' ? presenceOf(baseMessageNodes, turnBusy) : undefined), [view, baseMessageNodes, turnBusy]);
  const childBlocks = useStableMap(() => {
    const map = new Map<string, SubagentBlock>();
    for (const block of structuralBlocks) {
      if (block.kind === 'subagent') {
        map.set(block.id, block);
        map.set(block.subagentId, block);
      }
    }
    return map;
  }, [structuralBlocks]);
  const agentNames = useStableMap(() => {
    const map = new Map<string, string>();
    for (const block of structuralBlocks) {
      if (block.kind === 'subagent') map.set(block.subagentId, block.name);
    }
    if (stableForest !== undefined) {
      for (const key in stableForest.byId) {
        const node = stableForest.byId[key];
        if (node !== undefined && !map.has(node.agentId)) map.set(node.agentId, node.label);
      }
    }
    return map;
  }, [structuralBlocks, stableForest]);
  const invocationTools = useStableMap(() => {
    const map = new Map<string, ToolBlock>();
    for (const block of structuralBlocks) {
      if (block.kind === 'tool') map.set(block.toolCallId, block);
    }
    return map;
  }, [structuralBlocks]);
  const referencedSenderIds = useMemo(() => {
    let ids: Set<string> | undefined;
    for (const block of structuralBlocks) {
      if (block.kind !== 'user') continue;
      const senderId = block.agentMessage?.senderAgentId;
      if (senderId !== undefined && senderId !== '') {
        ids ??= new Set();
        ids.add(senderId);
      }
      const branchId = block.branchFold?.branchId;
      if (branchId !== undefined && branchId !== '') {
        ids ??= new Set();
        ids.add(branchId);
      }
    }
    return ids;
  }, [structuralBlocks]);
  const senderIdentitiesRef = useRef(EMPTY_SENDER_IDENTITIES);
  const senderIdentities = useMemo(() => {
    if (referencedSenderIds === undefined || referencedSenderIds.size === 0) {
      senderIdentitiesRef.current = EMPTY_SENDER_IDENTITIES;
      return EMPTY_SENDER_IDENTITIES;
    }
    const map = new Map<string, SenderIdentity>();
    for (const senderId of referencedSenderIds) {
      const name = agentNames.get(senderId);
      if (name !== undefined && name !== senderId) map.set(senderId, { title: name });
    }
    for (const row of state.snapshotSubagents) {
      const senderId = snapshotSubagentAgentId(row);
      if (!referencedSenderIds.has(senderId)) continue;
      const profileTrimmed = row.profile?.trim();
      const modelTrimmed = row.model?.trim();
      const labelTrimmed = row.label?.trim();
      const descTrimmed = row.description?.trim();
      const profile = profileTrimmed !== undefined && profileTrimmed !== '' ? profileTrimmed : undefined;
      const model = modelTrimmed !== undefined && modelTrimmed !== '' ? modelTrimmed : undefined;
      const title =
        labelTrimmed !== undefined && labelTrimmed !== ''
          ? labelTrimmed
          : descTrimmed !== undefined && descTrimmed !== ''
            ? descTrimmed
            : map.get(senderId)?.title;
      map.set(senderId, { title, profile, model });
    }
    const prev = senderIdentitiesRef.current;
    if (prev.size === map.size) {
      let same = true;
      for (const [key, nextValue] of map) {
        const prevValue = prev.get(key);
        if (
          prevValue === undefined ||
          prevValue.title !== nextValue.title ||
          prevValue.profile !== nextValue.profile ||
          prevValue.model !== nextValue.model
        ) {
          same = false;
          break;
        }
      }
      if (same) return prev;
    }
    senderIdentitiesRef.current = map;
    return map;
  }, [referencedSenderIds, state.snapshotSubagents, agentNames]);
  const blockOrderRef = useRef<Map<string, number>>(new Map());
  const blockOrder = useMemo<ReadonlyMap<string, number>>(() => {
    const nextBlocks = structuralStateBlocks;
    const prev = blockOrderRef.current;
    if (nextBlocks.length === 0) {
      if (prev.size === 0) return prev;
      const empty = new Map<string, number>();
      blockOrderRef.current = empty;
      return empty;
    }
    // Preserve surviving block order values across pure tail appends, older-page
    // prepends, and front trims so existing mounted rows never bust React.memo
    // due to whole-timeline gallery order renumbering.
    let firstKnownIdx = -1;
    let lastKnownIdx = -1;
    let prevSeenOrder = Number.NEGATIVE_INFINITY;
    let canPreserve = prev.size > 0;
    let hasInteriorUnknown = false;
    const seenIds = new Set<string>();
    for (let i = 0; i < nextBlocks.length; i += 1) {
      const id = nextBlocks[i]!.id;
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      const existing = prev.get(id);
      if (existing !== undefined) {
        if (existing <= prevSeenOrder) {
          canPreserve = false;
          break;
        }
        if (firstKnownIdx === -1) firstKnownIdx = i;
        else if (hasInteriorUnknown) {
          canPreserve = false;
          break;
        }
        lastKnownIdx = i;
        prevSeenOrder = existing;
      } else if (firstKnownIdx !== -1) {
        hasInteriorUnknown = true;
      }
    }
    const map = new Map<string, number>();
    if (canPreserve && firstKnownIdx !== -1) {
      const firstKnownOrder = prev.get(nextBlocks[firstKnownIdx]!.id)!;
      const lastKnownOrder = prev.get(nextBlocks[lastKnownIdx]!.id)!;
      let prefixCount = 0;
      const prefixIds = new Set<string>();
      for (let i = 0; i < firstKnownIdx; i += 1) {
        const id = nextBlocks[i]!.id;
        if (!prefixIds.has(id)) {
          prefixIds.add(id);
          prefixCount += 1;
        }
      }
      let nextPrefixOrder = firstKnownOrder - prefixCount;
      let nextSuffixOrder = lastKnownOrder + 1;
      for (let i = 0; i < nextBlocks.length; i += 1) {
        const id = nextBlocks[i]!.id;
        if (map.has(id)) continue;
        if (i < firstKnownIdx) {
          map.set(id, nextPrefixOrder);
          nextPrefixOrder += 1;
        } else if (i <= lastKnownIdx) {
          map.set(id, prev.get(id)!);
        } else {
          map.set(id, nextSuffixOrder);
          nextSuffixOrder += 1;
        }
      }
    } else {
      for (let i = 0; i < nextBlocks.length; i += 1) {
        const id = nextBlocks[i]!.id;
        if (!map.has(id)) map.set(id, i);
      }
    }
    if (map.size === prev.size) {
      let identical = true;
      for (const [key, value] of map) {
        if (prev.get(key) !== value) {
          identical = false;
          break;
        }
      }
      if (identical) return prev;
    }
    blockOrderRef.current = map;
    return map;
  }, [structuralStateBlocks]);
  const hasUnresolvedApproval = useMemo(
    () => structuralBlocks.some((b) => b.kind === 'approval' && b.resolution === undefined),
    [structuralBlocks],
  );
  const streamingNow = blocks.some(
    (b) => (b.kind === 'assistant' || b.kind === 'thinking') && b.streaming,
  );
  const showTurnStatus = turnBusy && !streamingNow;
  const latestFinalAssistantId = useMemo(() => latestFinalAssistantBlockId(blocks, {
    busy: turnBusy,
    liveTurnId: runningTurnId,
    incompleteTurnIds: state.incompleteTurnIds,
  }), [blocks, turnBusy, runningTurnId, state.incompleteTurnIds]);
  const latestRegeneratableTargetRef = useRef<LatestRegeneratableAssistantTarget | undefined>(undefined);
  const latestRegeneratableTarget = useMemo(() => {
    const next = latestRegeneratableAssistantTarget(blocks, {
      busy: turnBusy,
      liveTurnId: runningTurnId,
      incompleteTurnIds: state.incompleteTurnIds,
    });
    const prev = latestRegeneratableTargetRef.current;
    if (
      prev !== undefined &&
      next !== undefined &&
      prev.blockId === next.blockId &&
      prev.messageId === next.messageId &&
      prev.isLiveTurn === next.isLiveTurn
    ) {
      return prev;
    }
    latestRegeneratableTargetRef.current = next;
    return next;
  }, [blocks, turnBusy, runningTurnId, state.incompleteTurnIds]);
  const regeneratableAssistantIds = useStableStringSet(() => regeneratableFinalAssistantBlockIds(blocks, {
    busy: turnBusy,
    liveTurnId: runningTurnId,
    incompleteTurnIds: state.incompleteTurnIds,
  }), [blocks, turnBusy, runningTurnId, state.incompleteTurnIds]);
  const forkableAssistantIds = useStableStringSet(() => settledFinalAssistantBlockIds(blocks, {
    busy: turnBusy,
    liveTurnId: runningTurnId,
    incompleteTurnIds: state.incompleteTurnIds,
  }), [blocks, turnBusy, runningTurnId, state.incompleteTurnIds]);
  const executionBadges = useStableMap(() => {
    const map = new Map<string, TurnExecutionInfo>();
    const seenTurns = new Set<string>();
    for (const node of groupedNodes) {
      const turnId = displayNodeTurnId(node);
      if (turnId === undefined || seenTurns.has(turnId)) continue;
      seenTurns.add(turnId);
      const execution = state.turnExecutions[turnId];
      if (execution !== undefined) map.set(nodeKey(node), execution);
    }
    return map;
  }, [groupedNodes, state.turnExecutions]);

  const virtualNodes = useMemo<readonly TranscriptVirtualNode[]>(
    () => flattenExpandedFolds(groupedNodes, effectiveOpenFolds),
    [groupedNodes, effectiveOpenFolds],
  );
  const virtualNodeKeysRef = useRef<readonly string[]>([]);
  const virtualNodeKeys = useMemo<readonly string[]>(() => {
    const seen = new Map<string, number>();
    const next = virtualNodes.map((node) => {
      const base = virtualNodeKey(node);
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      return count === 0 ? base : `${base}#${count}`;
    });
    const prev = virtualNodeKeysRef.current;
    if (prev.length === next.length && next.every((key, index) => prev[index] === key)) {
      return prev;
    }
    virtualNodeKeysRef.current = next;
    return next;
  }, [virtualNodes]);
  const lastWorkOrReplyVirtualIndex = useMemo(() => {
    let lastWorkOrReply = -1;
    for (let i = 0; i < virtualNodes.length; i += 1) {
      const raw = virtualNodes[i];
      if (raw === undefined) continue;
      const candidate = raw.kind === 'history-fold-member' ? raw.member : raw;
      if (
        candidate.kind === 'user' ||
        candidate.kind === 'assistant' ||
        candidate.kind === 'tool' ||
        candidate.kind === 'media-run' ||
        candidate.kind === 'message'
      ) {
        lastWorkOrReply = i;
      }
    }
    return lastWorkOrReply;
  }, [virtualNodes]);
  const nodeIndexes = useMemo(() => {
    const map = new Map<string, number>();
    virtualNodes.forEach((node, index) => { map.set(virtualNodeKey(node), index); });
    return map;
  }, [virtualNodes]);
  const lastKey = virtualNodeKey(virtualNodes.at(-1));

  const incompleteTurnCandidates = useMemo(() => {
    const seen = new Set<string>();
    const ordered: string[] = [];
    for (const turnId of state.incompleteTurnIds) {
      const key = normalizeTurnId(turnId);
      if (visibleTurnGaps.has(key) && !seen.has(key)) {
        seen.add(key);
        ordered.push(turnId);
      }
    }
    if (state.turnGaps !== undefined) {
      for (const turnId of Object.keys(state.turnGaps)) {
        const key = normalizeTurnId(turnId);
        if (visibleTurnGaps.has(key) && !seen.has(key)) {
          seen.add(key);
          ordered.push(turnId);
        }
      }
    }
    return ordered;
  }, [state.incompleteTurnIds, state.turnGaps, visibleTurnGaps]);

  const turnsWithUserBlock = useMemo(() => {
    const ids = new Set<string>();
    for (const block of structuralBlocks) {
      if (block.kind === 'user' && block.turnId !== undefined) {
        ids.add(normalizeTurnId(block.turnId));
      }
    }
    return ids;
  }, [structuralBlocks]);

  return {
    stableForest,
    runningTurnId,
    turnBusy,
    visibleTailTurnId,
    stoppedTailTurnId,
    failedTailTurnId,
    liveTurnId,
    failedTurnIds,
    nonUserTurns,
    visibleTurnGaps,
    baseProcessNodes,
    processNodes,
    baseMessageNodes,
    groupedNodes,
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
  };
}
