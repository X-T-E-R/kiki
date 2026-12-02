import type { TimelineCrossThreadDisplay, TimelineRoomMessageDisplay } from '../settings/settings';
import type { AgentForest } from './agentTree';
import { readSubagentEndings } from './grouping';
import {
  effectiveSubagentStatus,
  isCrossThreadUserBlock,
  isLiveSubagentStatus,
  isRoomThreadSendTool,
  isRoomUserBlock,
  isStandaloneCommTool,
} from './timelinePredicates';
import { partialArrayItems, streamingMessageText } from './partialJson';
import {
  buildNoticePlacementContext,
  classifyNoticePlacement,
  latestUnresolvedCompactionId,
  type NoticePlacementContext,
} from './transcript/timelinePlacement';
import type {
  ActivitySummary, ActivitySummaryMember, AssistantBlock, Block, EndingTask, MessageAttachment, MessageBlock,
  MessageChannelDelivery, MessageReach, NoticeBlock, SubagentBlock, ToolBlock, TurnTailInfo, UserBlock,
} from './transcript/types';

function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string') {
    try { return record(JSON.parse(value)); } catch { return undefined; }
  }
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function attachments(value: unknown): MessageAttachment[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const entry = record(item);
    const blobId = string(entry?.['blob_id']);
    const path = string(entry?.['path']);
    if (blobId === undefined || path === undefined) return [];
    return [{ blobId, sourceId: string(entry?.['source_id']), path, title: string(entry?.['title']), mimeType: string(entry?.['mime_type']),
      size: typeof entry?.['size'] === 'number' ? entry['size'] : undefined, kind: string(entry?.['kind']) }];
  });
}

const CHANNEL_STATUS: Readonly<Record<string, MessageChannelDelivery['status']>> = {
  delivered: 'delivered', partial: 'partial', unsupported: 'unsupported', failed: 'failed', unknown: 'unknown',
};

/**
 * Receipts carry a status string; a value this build does not know is
 * `unknown`, never a quiet promotion to delivered.
 */
function channelDeliveries(value: unknown): MessageChannelDelivery[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const entry = record(item);
    const channelId = string(entry?.['channel_id']);
    if (channelId === undefined) return [];
    const raw = string(entry?.['status']);
    const messageIds = strings(entry?.['message_ids']);
    const unsupported = strings(entry?.['unsupported']);
    return [{
      channelId,
      status: raw === undefined ? 'unknown' : CHANNEL_STATUS[raw] ?? 'unknown',
      messageIds: messageIds.length === 0 ? undefined : messageIds,
      unsupported: unsupported.length === 0 ? undefined : unsupported,
      detail: string(entry?.['detail']),
    }];
  });
}

/**
 * Which destinations actually took the message. Only `delivered` counts: a
 * channel that reported `unsupported` took none of the attachments and
 * received the notice alone, and an unknown or failed channel proves nothing —
 * neither is read as reaching this conversation.
 */
function reachOf(channels: readonly MessageChannelDelivery[]): MessageReach | 'nowhere' {
  if (channels.some((channel) => channel.channelId === 'internal' && channel.status === 'delivered')) return 'here';
  if (channels.some((channel) => channel.status === 'delivered' || channel.status === 'partial')) return 'elsewhere';
  if (channels.some((channel) => channel.status === 'unknown')) return 'unconfirmed';
  return 'nowhere';
}

/**
 * Project a `SendMessage` call into speech — and only into speech when the
 * receipt says this conversation received it. Channel receipts decide that
 * per destination; a receipt that predates them keeps its old reading.
 */
export function projectSendMessage(tool: ToolBlock): MessageBlock | undefined {
  return projectSendMessages(tool)[0];
}

/** Project ordered array slots before JSON completes, retaining each slot identity and its own receipt. */
export function projectSendMessages(tool: ToolBlock): MessageBlock[] {
  if (tool.toolCallId.startsWith('external:') || tool.name !== 'SendMessage') return [];
  const args = record(tool.args) ?? record(tool.argsText);
  const declaredItems = args?.['messages'];
  const items = Array.isArray(declaredItems) ? declaredItems : partialArrayItems(tool.argsText, 'messages')?.map((item, index) =>
    record(item) ?? (item.startsWith('{') ? { text: streamingMessageText(tool.argsText, index) } : undefined));
  if (items === undefined || items === null) {
    const message = projectSingleSendMessage(tool);
    return message === undefined ? [] : [message];
  }
  const output = tool.outputPending === true ? undefined : record(tool.output);
  const receipts = Array.isArray(output?.['messages']) ? output['messages'] : [];
  return items.flatMap((item, index) => {
    const content = record(item);
    if (content === undefined) return [];
    const matches = receipts.filter((value) => record(value)?.['index'] === index);
    const receipt = matches.length === 1 ? record(matches[0]) : undefined;
    const child: ToolBlock = { ...tool, id: `${tool.id}:message:${index}`, args: { to: args?.['to'], channel: args?.['channel'], channels: args?.['channels'], voice_mode: args?.['voice_mode'], tts: args?.['tts'], ...content }, argsText: '', output: receipt === undefined ? undefined : JSON.stringify(receipt) };
    const message = projectSingleSendMessage(child);
    return message === undefined ? [] : [{ ...message, itemIndex: index, sourceTool: tool }];
  });
}

function projectSingleSendMessage(tool: ToolBlock): MessageBlock | undefined {
  if (tool.toolCallId.startsWith('external:') || tool.name !== 'SendMessage') return undefined;
  const args = record(tool.args) ?? record(tool.argsText);
  const result = tool.outputPending === true ? undefined : record(tool.output);
  const messageId = string(result?.['message_id']);
  const succeeded = tool.status === 'done' && tool.isError !== true && messageId !== undefined;
  const channels = channelDeliveries(result?.['channels']);
  const reach = channels.length === 0 ? undefined : reachOf(channels);
  const delivery = string(result?.['delivery']);
  const status: MessageBlock['status'] = tool.status === 'running' ? 'sending'
    : tool.status === 'stopped' || delivery === 'cancelled' ? 'cancelled'
      : tool.status === 'done' && tool.isError !== true && tool.outputPending === true ? 'pending'
        : !succeeded || reach === 'nowhere' || delivery === 'undeliverable' || delivery === 'not_sent' ? 'failed'
          : reach === 'unconfirmed' || delivery === 'pending' ? 'pending'
            : 'sent';
  const spoken = status === 'sent' || status === 'sending' || status === 'pending';
  const ttsArg = record(args?.['tts']);
  const explicitMode = string(ttsArg?.['mode']) ?? string(args?.['voice_mode']);
  const voiceOnly = result?.['voice_only'] === true || (result === undefined && explicitMode === 'only');
  const rawText = string(args?.['text']);
  const speechFallback = explicitMode === 'append' ? string(ttsArg?.['text']) : undefined;
  const displayText = voiceOnly ? '' : (rawText !== undefined && rawText.trim().length > 0 ? rawText : speechFallback ?? rawText ?? '');
  // A refused send never produced a receipt: the call's own error text is the
  // only reason there is, and it must stay readable instead of the row alone
  // saying "not sent".
  const plainOutput = typeof tool.output === 'string' && record(tool.output) === undefined ? tool.output.trim() : undefined;
  const failureDetail = status === 'failed'
    ? string(result?.['error']) ?? string(result?.['detail']) ?? (plainOutput === undefined || plainOutput === '' ? undefined : plainOutput)
    : undefined;
  const sender = record(result?.['sender']);
  const handoff = record(result?.['handoff']);
  const targetPersonaId = string(handoff?.['target_persona_id']);
  const targetSessionId = string(handoff?.['target_session_id']);
  const targetName = string(handoff?.['target_name']);
  return {
    kind: 'message', id: tool.id, toolCallId: tool.toolCallId, messageId,
    origin: 'send_message', status,
    text: spoken ? displayText : '',
    to: string(args?.['to']), replyTo: string(args?.['reply_to']),
    attachments: status === 'sent' ? attachments(result?.['attachments']) : [],
    deliveredTo: status === 'sent' ? strings(result?.['delivered_to']) : [],
    channels: channels.length === 0 ? undefined : channels,
    reached: reach === undefined || reach === 'nowhere' ? undefined : reach,
    personaId: string(sender?.['persona_id']), senderName: string(sender?.['name']),
    sourceSessionId: string(sender?.['session_id']),
    handoff: status === 'sent' && targetPersonaId !== undefined && targetSessionId !== undefined && targetName !== undefined
      ? { targetPersonaId, targetSessionId, targetName, messageId: string(handoff?.['message_id']) } : undefined,
    startedAt: tool.startedAt, turnId: tool.turnId, failureDetail, sourceTool: tool,
  };
}

export type MessageViewNode = Block | ActivitySummary;

export interface MessageViewOptions {
  /** Complete turn ids from the transcript, not inferred from a settled text frame. */
  readonly completedTurnIds?: readonly string[];
  /**
   * Turns the transcript reports as failed, for the cases its own blocks do
   * not carry: a failed turn never speaks its partial text as the reply.
   */
  readonly failedTurnIds?: readonly string[];
  /** Per-turn terminal metadata used to surface real diagnostic details on failed turns. */
  readonly turnTerminals?: Readonly<Record<string, TurnTailInfo>>;
  readonly personaName?: string;
  /**
   * Live agent roster/tree state used to settle subagent cards whose frozen
   * transcript snapshot still says `running` after the child already finished.
   */
  readonly forest?: AgentForest;
  /** Session tasks used to turn cross-turn task notifications into `SubagentEnding` rows. */
  readonly tasks?: readonly EndingTask[];
  /** User preference for cross-thread/agent messages (`fold` folds settled rows into `ActivitySummary`). */
  readonly timelineCrossThread?: TimelineCrossThreadDisplay;
  /** User preference for room/group-chat messages (`fold` folds settled rows into `ActivitySummary`). */
  readonly timelineRoomMessage?: TimelineRoomMessageDisplay;
}

function isTurnFailureNoticeBlock(block: Block): block is NoticeBlock {
  if (block.kind !== 'notice') return false;
  if (
    block.compactionPhase !== undefined ||
    block.compactionFailure !== undefined ||
    block.modelSwitch !== undefined ||
    block.taskRef !== undefined ||
    block.executor !== undefined ||
    block.externalText !== undefined
  ) {
    return false;
  }
  return (
    block.tone === 'danger' ||
    block.i18n?.key === 'notice.turnFailedDetail' ||
    block.i18n?.key === 'notice.turnFailed' ||
    block.i18n?.key === 'notice.promptFailed'
  );
}

/** A turn that did not complete: its partial text stays in the process. */
function failedTurn(block: Block): string | undefined {
  if (block.kind === 'user') return block.promptOutcome?.status === 'failed' ? block.turnId : undefined;
  if (isTurnFailureNoticeBlock(block)) return block.turnId;
  return undefined;
}

/** The promoted reply as speech: the turn's own text, its frame, and no call identity. */
function replySpeech(block: AssistantBlock, turn: string): MessageBlock {
  const at = block.createdAt === undefined ? Number.NaN : Date.parse(block.createdAt);
  return {
    kind: 'message', id: `ordinary-final-${block.id}`, messageId: block.messageId,
    origin: 'ordinary_final', status: 'sent',
    text: block.text, attachments: [], deliveredTo: [],
    startedAt: Number.isNaN(at) ? undefined : at,
    turnId: turn, sourceBlock: block,
  };
}

function normTurn(value: string | undefined): string | undefined {
  if (value === undefined || value === '') return undefined;
  return value.startsWith('t') ? value : `t${value}`;
}

function turnId(block: ActivitySummaryMember): string | undefined {
  if (block.kind === 'subagent') return block.parentTurnId;
  if (block.kind === 'question' || block.kind === 'approval') {
    return block.request.turn_id === undefined ? undefined : `t${block.request.turn_id}`;
  }
  return block.turnId;
}

function isNativeSendMessageCall(block: Block): boolean {
  if (block.kind === 'tool') return block.name === 'SendMessage' && !block.toolCallId.startsWith('external:');
  return block.kind === 'message' && block.origin === 'send_message' &&
    block.toolCallId !== undefined && !block.toolCallId.startsWith('external:');
}

const SUBAGENT_TERMINAL_EVENTS: ReadonlySet<string> = new Set([
  'completed',
  'failed',
  'cancelled',
]);

function toolDescriptionArg(tool: ToolBlock): string | undefined {
  const args = record(tool.args) ?? record(tool.argsText);
  const description = string(args?.['description'])?.trim();
  return description !== undefined && description !== '' ? description : undefined;
}

/**
 * Deduplicate subagent dispatch echoes inside message-view activity so each
 * spawned child renders once (instead of AgentRun tool + SubagentBlock +
 * spawned event = 3 redundant rows) and successful AgentSend/resume calls do
 * not echo alongside their lifecycle rows. Failed dispatch calls stay visible.
 * Cross-turn terminal subagent events are kept unless already represented by a
 * `SubagentEnding` row.
 */
function dedupeActivityBlocks(blocks: readonly ActivitySummaryMember[]): {
  readonly blocks: readonly ActivitySummaryMember[];
  readonly absorbedDurationByBlockId: ReadonlyMap<string, number>;
} {
  const cards = new Set<string>();
  const cardTaskIds = new Set<string>();
  const cardCountByAgent = new Map<string, number>();
  const cardTurnsByAgent = new Map<string, Set<string | undefined>>();
  const endingTaskIds = new Set<string>();
  const endingTurnsByAgent = new Map<string, Set<string | undefined>>();
  const dispatchCalls = new Map<string, string>();
  const sentCalls = new Set<string>();
  const resumedCalls = new Set<string>();
  for (const block of blocks) {
    if (block.kind === 'subagent-ended') {
      if (block.taskId !== '') endingTaskIds.add(block.taskId);
      const turns = endingTurnsByAgent.get(block.agentId);
      const normalized = normTurn(block.turnId);
      if (turns === undefined) endingTurnsByAgent.set(block.agentId, new Set([normalized]));
      else turns.add(normalized);
      continue;
    }
    if (block.kind === 'subagent-event') {
      if (block.event === 'sent' && block.anchorToolCallId !== undefined) {
        sentCalls.add(block.anchorToolCallId);
      }
      if (block.event === 'resumed' && block.anchorToolCallId !== undefined) {
        resumedCalls.add(block.anchorToolCallId);
      }
      continue;
    }
    if (block.kind !== 'subagent') continue;
    cards.add(block.subagentId);
    cardCountByAgent.set(block.subagentId, (cardCountByAgent.get(block.subagentId) ?? 0) + 1);
    const cardTurn = normTurn(block.parentTurnId);
    const turns = cardTurnsByAgent.get(block.subagentId);
    if (turns === undefined) cardTurnsByAgent.set(block.subagentId, new Set([cardTurn]));
    else turns.add(cardTurn);
    if (block.taskId !== undefined && block.taskId !== '') cardTaskIds.add(block.taskId);
    if (block.parentToolCallId !== undefined && block.parentToolCallId !== '') dispatchCalls.set(block.parentToolCallId, block.id);
  }
  if (cards.size === 0 && endingTaskIds.size === 0 && endingTurnsByAgent.size === 0 && sentCalls.size === 0 && resumedCalls.size === 0) {
    return { blocks, absorbedDurationByBlockId: new Map() };
  }

  const descriptionByCardId = new Map<string, string>();
  const descriptionByAgentId = new Map<string, string>();
  const absorbedDurationByBlockId = new Map<string, number>();
  const recordAbsorbedTool = (tool: ToolBlock, targetCardId: string | undefined) => {
    const description = toolDescriptionArg(tool);
    if (description !== undefined) {
      if (targetCardId !== undefined && !descriptionByCardId.has(targetCardId)) {
        descriptionByCardId.set(targetCardId, description);
      }
      for (const ref of tool.agentRefs ?? []) {
        if (!descriptionByAgentId.has(ref.agentId)) descriptionByAgentId.set(ref.agentId, description);
      }
    }
    if (targetCardId !== undefined && tool.durationSource === 'frame' && tool.durationMs !== undefined) {
      absorbedDurationByBlockId.set(
        targetCardId,
        (absorbedDurationByBlockId.get(targetCardId) ?? 0) + tool.durationMs,
      );
    }
  };

  const kept: ActivitySummaryMember[] = [];
  for (const block of blocks) {
    if (block.kind === 'subagent-ended') {
      kept.push(block);
      continue;
    }
    if (block.kind === 'subagent-event') {
      if (block.event === 'resumed' && block.anchorToolCallId !== undefined && dispatchCalls.has(block.anchorToolCallId)) {
        continue;
      }
      const prefix = `subagent-event-${block.subagentId}-${block.event}-`;
      const eventTaskId = block.id.startsWith(prefix) ? block.id.slice(prefix.length) : '';
      if (block.event === 'spawned' && cards.has(block.subagentId)) {
        if (eventTaskId !== '' && cardTaskIds.size > 0 && (cardCountByAgent.get(block.subagentId) ?? 0) > 1) {
          if (cardTaskIds.has(eventTaskId)) continue;
        } else {
          continue;
        }
      }
      if (SUBAGENT_TERMINAL_EVENTS.has(block.event)) {
        const eventTurn = normTurn(block.turnId);
        const coveredByEnding =
          (eventTaskId !== '' && endingTaskIds.has(eventTaskId)) ||
          endingTurnsByAgent.get(block.subagentId)?.has(eventTurn) === true;
        if (coveredByEnding) continue;
        if (cards.has(block.subagentId)) {
          const cardTurns = cardTurnsByAgent.get(block.subagentId);
          const sameTurnAsCard =
            eventTurn === undefined
              ? (cardTurns?.has(undefined) === true)
              : (cardTurns?.has(eventTurn) === true);
          if (sameTurnAsCard) {
            if (eventTaskId !== '' && cardTaskIds.size > 0 && (cardCountByAgent.get(block.subagentId) ?? 0) > 1) {
              if (cardTaskIds.has(eventTaskId)) continue;
            } else {
              continue;
            }
          }
        }
      }
      kept.push(block);
      continue;
    }
    if (block.kind === 'tool' && block.status !== 'error' && block.isError !== true) {
      const cardId = dispatchCalls.get(block.toolCallId);
      if (cardId !== undefined) {
        recordAbsorbedTool(block, cardId);
        continue;
      }
      if (block.status === 'done' && (sentCalls.has(block.toolCallId) || resumedCalls.has(block.toolCallId))) {
        continue;
      }
      const refs = block.agentRefs ?? [];
      if (refs.length > 0 && refs.every((ref) => cards.has(ref.agentId) && (cardCountByAgent.get(ref.agentId) ?? 0) <= 1)) {
        const matchedCard = blocks.find((candidate) => candidate.kind === 'subagent' && candidate.subagentId === refs[0]!.agentId);
        recordAbsorbedTool(block, matchedCard?.id);
        continue;
      }
    }
    kept.push(block);
  }

  const enriched = kept.map((block) => {
    if (block.kind !== 'subagent') return block;
    if (block.description !== undefined && block.description.trim() !== '') return block;
    const inherited = descriptionByCardId.get(block.id) ?? descriptionByAgentId.get(block.subagentId);
    return inherited === undefined ? block : { ...block, description: inherited };
  });
  return { blocks: enriched, absorbedDurationByBlockId };
}

function latestSubagentCards(blocks: readonly Block[]): ReadonlyMap<string, string> {
  const latest = new Map<string, string>();
  for (const block of blocks) {
    if (block.kind === 'subagent') latest.set(block.subagentId, block.id);
  }
  return latest;
}

function isVisibleUserInMessageView(block: UserBlock): boolean {
  return (
    block.text.trim() !== '' ||
    block.contentPending === true ||
    (block.media !== undefined && block.media.length > 0) ||
    block.promptOutcome !== undefined ||
    block.optimisticStatus !== undefined ||
    block.steerStatus !== undefined ||
    block.peerThread !== undefined ||
    block.bridgedPeer !== undefined ||
    block.agentMessage !== undefined ||
    block.roomMessage !== undefined ||
    block.branchFold !== undefined
  );
}

function isSubagentRunningInActivity(
  block: SubagentBlock,
  turnCompleted: boolean,
  preCompaction: boolean,
  forest: AgentForest | undefined,
  latestCardIdByAgent: ReadonlyMap<string, string>,
): boolean {
  if (preCompaction) {
    const node = forest?.byId[block.subagentId];
    const isLatestRun = latestCardIdByAgent.get(block.subagentId) === block.id;
    return isLatestRun && node !== undefined && isLiveSubagentStatus(node.status);
  }
  const status = effectiveSubagentStatus(block, forest, latestCardIdByAgent);
  if (turnCompleted) {
    if (forest === undefined) return false;
    const isLatestRun = latestCardIdByAgent.get(block.subagentId) === block.id;
    return isLatestRun && forest.byId[block.subagentId] !== undefined && isLiveSubagentStatus(status);
  }
  return isLiveSubagentStatus(status);
}

function activity(
  members: readonly ActivitySummaryMember[],
  turn: string | undefined,
  turnIds: readonly string[],
  absorbedDurationByBlockId: ReadonlyMap<string, number> | undefined,
  completed: ReadonlySet<string>,
  forest: AgentForest | undefined,
  latestCardIdByAgent: ReadonlyMap<string, string>,
  preCompaction: boolean,
): ActivitySummary {
  const counts = { tools: 0, reads: 0, commands: 0, thinking: 0, subagents: 0, memories: 0 };
  const subagents = new Set<string>();
  const sentMap = new Map<string, { subagentId: string; name: string; count: number }>();
  let agentsDone = 0;
  let failed = 0;
  let running = false;
  let durationMs: number | undefined;
  for (const block of members) {
    const blockTurn = turnId(block);
    const turnCompleted = blockTurn !== undefined && completed.has(blockTurn);
    if (block.kind === 'tool') {
      counts.tools += 1;
      const external = block.toolCallId.startsWith('external:');
      if (external ? block.display?.kind === 'file_io' && block.display.operation === 'read' : block.name === 'Read') counts.reads += 1;
      if (external ? block.display?.kind === 'command' : block.name === 'Bash') counts.commands += 1;
      if (!external && block.name === 'MemoryWrite' && block.status === 'done' && block.isError !== true) counts.memories += 1;
      if (block.status === 'error' || block.isError === true) failed += 1;
      if (block.status === 'running' && !turnCompleted && !preCompaction) running = true;
      if (block.durationSource === 'frame' && block.durationMs !== undefined) durationMs = (durationMs ?? 0) + block.durationMs;
      for (const ref of block.agentRefs ?? []) subagents.add(ref.agentId);
    } else if (block.kind === 'shell') {
      counts.commands += 1;
      if (!block.done && !turnCompleted && !preCompaction) running = true;
      if (block.isError === true) failed += 1;
    } else if (block.kind === 'thinking') {
      counts.thinking += 1;
      if (block.streaming && !turnCompleted && !preCompaction) running = true;
    } else if (block.kind === 'assistant') {
      if (block.streaming && !turnCompleted && !preCompaction) running = true;
    } else if (block.kind === 'subagent') {
      subagents.add(block.subagentId);
      if (isSubagentRunningInActivity(block, turnCompleted, preCompaction, forest, latestCardIdByAgent)) {
        running = true;
      } else {
        const resolved = effectiveSubagentStatus(block, forest, latestCardIdByAgent);
        if (resolved === 'failed' || resolved === 'lost') failed += 1;
      }
      const absorbedMs = absorbedDurationByBlockId?.get(block.id);
      if (absorbedMs !== undefined) durationMs = (durationMs ?? 0) + absorbedMs;
    } else if (block.kind === 'subagent-ended') {
      agentsDone += 1;
      if (block.outcome === 'failed' || block.outcome === 'timedOut') failed += 1;
    } else if (block.kind === 'subagent-event') {
      if (SUBAGENT_TERMINAL_EVENTS.has(block.event)) {
        agentsDone += 1;
        if (block.event === 'failed') failed += 1;
      } else {
        subagents.add(block.subagentId);
        if (block.event === 'sent') {
          const existing = sentMap.get(block.subagentId);
          if (existing === undefined) {
            sentMap.set(block.subagentId, { subagentId: block.subagentId, name: block.name, count: 1 });
          } else {
            sentMap.set(block.subagentId, { ...existing, count: existing.count + 1 });
          }
        }
      }
    } else if (block.kind === 'notice' && block.tone === 'danger') {
      failed += 1;
    }
  }
  counts.subagents = subagents.size;
  const sentMessages = sentMap.size > 0 ? [...sentMap.values()] : undefined;
  return {
    kind: 'activity-summary',
    id: `activity-${members[0]!.id}`,
    turnId: turn,
    turnIds: turnIds.length > 1 ? turnIds : undefined,
    members,
    counts,
    agentsDone: agentsDone > 0 ? agentsDone : undefined,
    running,
    failed,
    durationMs,
    sentMessages,
  };
}

function isBackgroundTaskNotice(block: NoticeBlock): boolean {
  return block.taskRef !== undefined || block.id.startsWith('agent-taskref-');
}

function isVisibleNoticeInMessageView(
  block: NoticeBlock,
  unresolvedCompactionFailureId: string | undefined,
  placementContext: NoticePlacementContext,
): boolean {
  if (isBackgroundTaskNotice(block)) return false;
  if (block.compactionPhase === 'failed' || block.compactionPhase === 'interrupted') {
    return block.id === unresolvedCompactionFailureId;
  }
  return classifyNoticePlacement(block, placementContext) !== 'foldable';
}

/**
 * Message mode as speech: what the Bot said to you. A finished turn's final
 * ordinary reply is fallback speech only if that turn never called `SendMessage`;
 * everything else stays inspectable activity behind its summary.
 */
export function projectMessageView(blocks: readonly Block[], options: MessageViewOptions = {}): MessageViewNode[] {
  const nodes: MessageViewNode[] = [];
  let pending: ActivitySummaryMember[] = [];
  let pendingTurn: string | undefined;
  let pendingTurns: string[] = [];
  const completed = new Set(options.completedTurnIds ?? []);
  const latestCardIdByAgent = latestSubagentCards(blocks);
  const turns: string[] = [];
  const seen = new Set<string>();
  const calledSendMessage = new Set<string>();
  const failed = new Set<string>(options.failedTurnIds ?? []);
  const failureShown = new Set<string>();
  const replies = new Map<string, AssistantBlock>();
  const unresolvedCompactionFailureId = latestUnresolvedCompactionId(blocks);
  const placementContext = buildNoticePlacementContext(blocks);
  for (const block of blocks) {
    const turn = turnId(block);
    const failedHere = failedTurn(block);
    if (failedHere !== undefined) failed.add(failedHere);
    if (block.kind === 'user' && block.promptOutcome?.status === 'failed' && block.turnId !== undefined) {
      failureShown.add(block.turnId);
    }
    // A turn that already wrote its own failure notice keeps that one line.
    if (isTurnFailureNoticeBlock(block) && block.turnId !== undefined) {
      failureShown.add(block.turnId);
    }
    if (turn !== undefined && !seen.has(turn)) {
      seen.add(turn);
      turns.push(turn);
    }
    // A native call, including a failed or cancelled one, displaces the
    // ordinary final reply in this turn. Projected message rows retain that
    // call identity even when the process no longer contains the tool block.
    if (turn !== undefined && isNativeSendMessageCall(block)) calledSendMessage.add(turn);
    if (block.kind === 'assistant' && block.text.trim() !== '' && block.turnId !== undefined) replies.set(block.turnId, block);
  }
  // A reply that keeps streaming, one the reader stopped, and one from a turn
  // that failed are not speech yet. A native SendMessage call suppresses only
  // its own turn's fallback; other turns may legitimately say the same words.
  const promoted = new Map<string, MessageBlock>();
  const speechIds = new Set<string>();
  for (const turn of turns) {
    const reply = replies.get(turn);
    if (reply === undefined || !completed.has(turn) || calledSendMessage.has(turn) || failed.has(turn)) continue;
    if (reply.streaming || reply.stopped === true) continue;
    promoted.set(turn, replySpeech(reply, turn));
    speechIds.add(reply.id);
  }
  const terminalForTurn = (turn: string | undefined): TurnTailInfo | undefined => {
    if (turn === undefined || options.turnTerminals === undefined) return undefined;
    return options.turnTerminals[turn]
      ?? (turn.startsWith('t') ? options.turnTerminals[turn.slice(1)] : options.turnTerminals[`t${turn}`]);
  };
  /** What a finished turn leaves on the page: its speech, or the reason there is none. */
  const endTurnNode = (turn: string | undefined): Block | undefined => {
    if (turn === undefined || !completed.has(turn)) return undefined;
    const reply = promoted.get(turn);
    if (reply !== undefined) return reply;
    // A failed turn says so once. Its own bubble carries the reason and the
    // retry when the prompt is on the page; otherwise this line is the only
    // place the reader learns the turn failed — never as speech, a cancel or
    // "did not reply".
    if (failed.has(turn)) {
      if (!failureShown.has(turn)) {
        const terminal = terminalForTurn(turn);
        const errorText = terminal?.error?.trim();
        const hasErrorText = errorText !== undefined && errorText !== '';
        const createdAt = terminal?.endedAt !== undefined && terminal.endedAt !== '' ? terminal.endedAt : undefined;
        return {
          kind: 'notice',
          id: `message-turn-failed-${turn}`,
          turnId: turn,
          createdAt,
          text: hasErrorText ? errorText : '轮次失败',
          tone: 'danger',
          errorDetails: terminal?.errorDetails,
          i18n: { key: 'notice.turnFailedDetail', params: { detail: hasErrorText ? `: ${errorText}` : '' } },
          reasonCodes: ['message.turn_failed'],
        } satisfies NoticeBlock;
      }
      return undefined;
    }
    if (calledSendMessage.has(turn) || replies.get(turn) === undefined) return undefined;
    return {
      kind: 'notice', id: `message-no-reply-${turn}`, turnId: turn,
      text: `${options.personaName ?? ''} 没有回复 · 查看过程`.trim(), tone: 'neutral',
      i18n: { key: 'message.noReply', params: { name: options.personaName ?? '' } },
      reasonCodes: ['message.no_reply'],
    } satisfies NoticeBlock;
  };
  const pendingSummaries: { readonly index: number; readonly members: readonly ActivitySummaryMember[]; readonly turn: string | undefined; readonly turnIds: readonly string[] }[] = [];
  const flush = () => {
    if (pending.length > 0) {
      pendingSummaries.push({ index: nodes.length, members: pending, turn: pendingTurn, turnIds: pendingTurns });
      nodes.push(activity(pending, pendingTurn, pendingTurns, absorbedDurationByBlockId, completed, options.forest, latestCardIdByAgent, false));
    }
    pending = [];
    pendingTurn = undefined;
    pendingTurns = [];
  };
  let lastTurn: string | undefined;
  const questionCalls = new Set<string>();
  for (const block of blocks) {
    if (block.kind === 'question' && block.request.tool_call_id !== undefined && block.request.tool_call_id !== '') {
      questionCalls.add(block.request.tool_call_id);
    }
  }
  const rawProjected = blocks.flatMap<Block>((block) => {
    if (block.kind !== 'tool') return [block];
    if (block.status !== 'error' && block.isError !== true && questionCalls.has(block.toolCallId)) return [];
    const messages = projectSendMessages(block);
    return messages.length === 0 ? [block] : messages;
  });
  const withEndings = readSubagentEndings(rawProjected, options.tasks ?? []) as ActivitySummaryMember[];
  const { blocks: projected, absorbedDurationByBlockId } = dedupeActivityBlocks(withEndings);
  for (const block of projected) {
    const turn = turnId(block);
    const isEpochDivider =
      block.kind === 'notice' &&
      classifyNoticePlacement(block, placementContext) === 'epoch';
    if (
      lastTurn !== undefined &&
      ((turn !== undefined && turn !== lastTurn) || isEpochDivider)
    ) {
      const closing = endTurnNode(lastTurn);
      if (closing !== undefined) {
        flush();
        nodes.push(closing);
      }
      if (isEpochDivider) lastTurn = undefined;
    }
    if (turn !== undefined) lastTurn = turn;
    // The reply is speech now, not a step of the work that produced it.
    if (speechIds.has(block.id)) continue;
    if (block.kind === 'user' && !isVisibleUserInMessageView(block)) continue;
    const isSettledCommUser = (user: UserBlock): boolean =>
      user.optimisticStatus === undefined &&
      user.steerStatus === undefined &&
      user.promptStatus === undefined &&
      user.promptOutcome === undefined;
    const userVisible = block.kind === 'user' && (
      !isSettledCommUser(block)
        ? true
        : isRoomUserBlock(block)
          ? options.timelineRoomMessage !== 'fold'
          : isCrossThreadUserBlock(block)
            ? options.timelineCrossThread !== 'fold'
            : true
    );
    const commToolVisible = block.kind === 'tool' && isStandaloneCommTool(block) && (
      block.status === 'running'
        ? true
        : isRoomThreadSendTool(block)
          ? options.timelineRoomMessage !== 'fold'
          : options.timelineCrossThread !== 'fold'
    );
    const visible = block.kind !== 'subagent-ended' && (userVisible || block.kind === 'message' || block.kind === 'question'
      || block.kind === 'approval'
      || commToolVisible
      || (block.kind === 'notice' && isVisibleNoticeInMessageView(block, unresolvedCompactionFailureId, placementContext)));
    if (visible) {
      flush();
      if (isTurnFailureNoticeBlock(block) && (block.errorDetails === undefined || block.createdAt === undefined)) {
        const terminal = terminalForTurn(block.turnId);
        const enrichedDetails = block.errorDetails ?? terminal?.errorDetails;
        const enrichedAt = block.createdAt ?? (terminal?.endedAt !== undefined && terminal.endedAt !== '' ? terminal.endedAt : undefined);
        if (enrichedDetails !== block.errorDetails || enrichedAt !== block.createdAt) {
          nodes.push({ ...block, errorDetails: enrichedDetails, createdAt: enrichedAt });
          continue;
        }
      }
      nodes.push(block);
    } else {
      if (pendingTurn === undefined && turn !== undefined) pendingTurn = turn;
      if (turn !== undefined && !pendingTurns.includes(turn)) pendingTurns.push(turn);
      pending.push(block);
    }
  }
  flush();
  const closing = endTurnNode(lastTurn);
  if (closing !== undefined) nodes.push(closing);
  let lastCompactionIdx = -1;
  for (let idx = nodes.length - 1; idx >= 0; idx -= 1) {
    const node = nodes[idx]!;
    if (node.kind === 'notice' && node.compactionPhase !== undefined) {
      lastCompactionIdx = idx;
      break;
    }
  }
  if (lastCompactionIdx > 0) {
    for (const item of pendingSummaries) {
      if (item.index < lastCompactionIdx) {
        nodes[item.index] = activity(
          item.members,
          item.turn,
          item.turnIds,
          absorbedDurationByBlockId,
          completed,
          options.forest,
          latestCardIdByAgent,
          true,
        );
      }
    }
  }
  return nodes;
}

/** A local greeting never enters model history until the composer explicitly replies to it. */
export function personaGreeting(persona: { readonly id: string; readonly name: string; readonly greeting?: string }): MessageBlock | undefined {
  if (persona.greeting === undefined || persona.greeting.trim() === '') return undefined;
  return { kind: 'message', id: `persona-greeting-${persona.id}`, messageId: `persona-greeting-${persona.id}`,
    origin: 'persona_greeting', status: 'sent', text: persona.greeting, attachments: [], deliveredTo: ['user'],
    personaId: persona.id, senderName: persona.name };
}
