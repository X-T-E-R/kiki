/**
 * Read-run folding for the transcript (aionui's MessageToolGroupSummary
 * pattern — https://github.com/AionUi/AionUi, Apache-2.0 — as a pure
 * reducer-side grouping). Opt-in (the `foldSteps` preference is off by
 * default): settled actions stay in place in the timeline, and only a run of
 * ≥3 consecutive PURE READS (read / list / search / fetch) folds into one
 * summary line that still names every object it looked at.
 *
 * Anything that changes the world or carries the agent's voice breaks a run:
 * edits, writes, shell commands, thinking, assistant/user text, subagent
 * cards and lifecycle events, approvals, questions, notices, system/skill
 * blocks. Ordinary memory reads follow the same read-run rules. Grouping is a
 * render-time projection — the underlying block list is untouched.
 */

import { extractToolOutputMedia, toolResultMedia } from '../composer/media';
import type {
  TimelineCrossThreadDisplay,
  TimelineMidTurnProseDisplay,
  TimelineRoomMessageDisplay,
} from '../settings/settings';
import type { AgentForest, AgentStatus } from './agentTree';
import { mergeTaskNotifications } from './transcript/project';
import { buildNoticePlacementContext, classifyNoticePlacement, type NoticePlacementContext } from './transcript/timelinePlacement';
import type { Block, ShellBlock, SubagentBlock, SystemBlock, ThinkingBlock, ToolBlock, UserBlock } from './transcript';

export interface ToolGroup {
  readonly kind: 'tool-group';
  /** Stable id derived from the first step in the run. */
  readonly id: string;
  /**
   * The run's steps in ORIGINAL occurrence order — the expanded view renders
   * this, never the per-kind lists.
   */
  readonly members: readonly Block[];
  /** Tool calls in the run, in order (summary aggregation only). */
  readonly tools: readonly ToolBlock[];
  /** Shell runs in the run (always empty for read runs; kept for the shape). */
  readonly shells: readonly ShellBlock[];
  /** Thinking blocks in the run (always empty for read runs; kept for the shape). */
  readonly thinking: readonly ThinkingBlock[];
  /** Total member count. */
  readonly count: number;
  /** Epoch ms of the earliest member start; undefined when none is known. */
  readonly startedAt: number | undefined;
  /**
   * Sum of per-member wall-clock durations that carry a real `'frame'`
   * source; turn-level fallbacks and unknown timings are excluded so the
   * summary never presents a fabricated total.
   */
  readonly durationMs: number | undefined;
}

export type DisplayNode = Block | ToolGroup | HistoryFold | SubagentGroup | MediaRun | SubagentEnding;

export type SubagentOutcome = 'completed' | 'failed' | 'cancelled' | 'timedOut';

/**
 * A subagent's run ended in a later turn than the one that dispatched it:
 * the task notification, read as the agent it is about. When the dispatch
 * sits in the same turn the card itself carries the end and no row is made.
 */
export interface SubagentEnding {
  readonly kind: 'subagent-ended';
  readonly id: string;
  readonly turnId: string | undefined;
  readonly agentId: string;
  readonly taskId: string;
  readonly task?: EndingTask;
  readonly outcome: SubagentOutcome;
  /** The notification this row stands for (its text is the fallback receipt). */
  readonly note: SystemBlock;
  /** The dispatch card is on this page, so the row can point back to it. */
  readonly dispatchOnPage: boolean;
  /** Specific run card id on this page when multiple runs exist for the same agent. */
  readonly dispatchCardId?: string;
}

/**
 * Two or more subagents dispatched together while at least one still runs:
 * one head line ("Dispatched 4 subagents · 2/4 done") with a row per agent.
 * Once all settle, the members join the surrounding fold like any process.
 */
export interface SubagentGroup {
  readonly kind: 'subagent-group';
  /** Stable id from the first card (survives agents appending). */
  readonly id: string;
  readonly turnId: string | undefined;
  readonly members: readonly SubagentBlock[];
}

/**
 * Consecutive image-returning tool calls (ReadMediaFile, screenshot tools):
 * what the agent looked at. Always its own row; a fold stops at it and
 * resumes after it. `latest` marks the run that ends the live turn, which
 * renders a preview instead of the thumbnail strip.
 */
export interface MediaRun {
  readonly kind: 'media-run';
  readonly id: string;
  readonly turnId: string | undefined;
  readonly members: readonly ToolBlock[];
  readonly latest: boolean;
}

/**
 * A settled stretch of process between two things the reader reads, folded
 * into one expandable line ("Worked · 12 steps · 3 thoughts · 4 subagents").
 * Members keep their order and identity; the fold is a render-time projection.
 */
export interface HistoryFold {
  readonly kind: 'history-fold';
  /** Stable id from the first member (survives turns appending below). */
  readonly id: string;
  readonly turnId: string | undefined;
  /** All distinct turn IDs covered when adjacent folds were coalesced across silent turns. */
  readonly turnIds?: readonly string[];
  /** Members in occurrence order; read runs stay folded inside. */
  readonly members: readonly (Block | ToolGroup | SubagentEnding)[];
  /** Tool calls + shell runs (a read run counts each read). */
  readonly steps: number;
  readonly thoughts: number;
  /** Subagent cards folded in (each dispatched agent once). */
  readonly agents: number;
  /** Subagent runs that completed in this stretch (their end rows folded in). */
  readonly agentsDone: number;
  /** Reminders, system injections, skills and quiet notices. */
  readonly notes: number;
  readonly failed: number;
  /** Sum of real per-tool frame durations; undefined when none is known. */
  readonly durationMs: number | undefined;
  /** Delivered AgentSend messages folded in this contiguous process stretch, grouped by target agent. */
  readonly sentMessages?: readonly { readonly subagentId: string; readonly name: string; readonly count: number }[];
}

/** What a fold can hold. */
type Row = Block | ToolGroup | SubagentEnding;

/** A stretch this short reads faster in place than behind a fold. */
export const HISTORY_FOLD_MIN = 2;

function foldTurnId(node: Block | ToolGroup | SubagentGroup | MediaRun | SubagentEnding): string | undefined {
  if (node.kind === 'tool-group') return node.tools[0]?.turnId;
  if (node.kind === 'subagent-group' || node.kind === 'media-run' || node.kind === 'subagent-ended') return node.turnId;
  if (node.kind === 'subagent') return node.parentTurnId;
  if (node.kind === 'approval') return node.request.turn_id === undefined ? undefined : `t${node.request.turn_id}`;
  if (node.kind === 'question') return node.request.turn_id === undefined ? undefined : `t${node.request.turn_id}`;
  return node.turnId;
}

function normTurn(turnId: string | undefined): string | undefined {
  if (turnId === undefined) return undefined;
  return turnId.startsWith('t') ? turnId : `t${turnId}`;
}

/** An agent status whose run is still active or waiting on user input. */
export function isLiveSubagentStatus(status: string): boolean {
  return status === 'running' || status === 'background' || status === 'suspended';
}

/** Resolve the effective status of a subagent card against the live forest. */
export function effectiveSubagentStatus(
  block: SubagentBlock,
  forest?: AgentForest,
  latestCardIdByAgent?: ReadonlyMap<string, string>,
): AgentStatus | SubagentBlock['status'] {
  const isLatestRun = latestCardIdByAgent === undefined || latestCardIdByAgent.get(block.subagentId) === block.id;
  if (!isLatestRun) return block.status;
  const node = forest?.byId[block.subagentId];
  if (node === undefined) return block.status;
  if (isLiveSubagentStatus(block.status)) {
    if (node.status === 'unknown') return block.status;
    if (
      node.status === 'idle' &&
      (node.toolCallCount ?? 0) === 0 &&
      node.error === undefined &&
      node.summary === undefined &&
      node.turnOutcome === undefined &&
      node.endedAt === undefined &&
      node.startedAt === undefined
    ) {
      return block.status;
    }
  }
  return node.status;
}

/** A subagent whose run is still going (it needs watching, so it stays out). */
export function subagentLive(
  block: SubagentBlock,
  forest?: AgentForest,
  latestCardIdByAgent?: ReadonlyMap<string, string>,
): boolean {
  return isLiveSubagentStatus(effectiveSubagentStatus(block, forest, latestCardIdByAgent));
}

/**
 * A tool call whose result is an image the agent looked at (ReadMediaFile,
 * a screenshot MCP, a browser capture). Recognised by the result itself, so
 * any image-returning tool qualifies without a name list — whether the image
 * arrives as an engine content part or as the result's own attachment.
 */
export function isMediaTool(block: Block): block is ToolBlock {
  if (block.kind !== 'tool' || block.status === 'running') return false;
  const media = toolResultMedia(block.media, extractToolOutputMedia(block.output)?.media, undefined, true, block.outputPending === true);
  return media.some((item) => item.kind === 'image' ||
    item.kind === 'file' && item.detail !== undefined && /ReadMediaFile|read_media_file|screenshot|screen_capture/i.test(block.name));
}

/**
 * What may disappear into a fold: the agent's settled process, never its
 * voice, the user, a boundary, or anything that still wants attention.
 * A settled subagent card is process too (its conclusion is the answer that
 * follows); a live one stays out until it settles.
 */
function isFailedTaskSystemBlock(node: SystemBlock): boolean {
  if (node.variant === 'thread_watch') {
    const meta = node.taskNotification;
    return (
      meta?.severity === 'warning' ||
      meta?.severity === 'error' ||
      meta?.type === 'thread.attention' ||
      meta?.type === 'thread.watch_stopped' ||
      meta?.status === 'failed' ||
      meta?.status === 'cancelled' ||
      meta?.status === 'deleted' ||
      meta?.status === 'attention' ||
      meta?.status === 'stopped'
    );
  }
  if (node.variant !== 'task') return false;
  if (node.taskNotification?.severity === 'warning' || node.taskNotification?.severity === 'error') return true;
  if (node.taskNotification?.type === 'task.failed' || node.taskNotification?.status === 'failed') return true;
  const firstLine = node.text.split('\n', 1)[0] ?? '';
  return (
    /^(?:Title:\s*)?Background \S+ (?:failed|timed_out|killed|lost)\b/i.test(firstLine) ||
    /^Severity:\s*warning\s*$/m.test(node.text)
  );
}

function subagentFailed(
  block: SubagentBlock,
  forest?: AgentForest,
  latestCardIdByAgent?: ReadonlyMap<string, string>,
): boolean {
  const status = effectiveSubagentStatus(block, forest, latestCardIdByAgent);
  if (isLiveSubagentStatus(status)) return false;
  if (status === 'failed' || status === 'lost') return true;
  const isLatestRun = latestCardIdByAgent === undefined || latestCardIdByAgent.get(block.subagentId) === block.id;
  const error = isLatestRun ? (forest?.byId[block.subagentId]?.error ?? block.error) : block.error;
  return error !== undefined && error !== '';
}

function commArgsRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string') {
    try {
      return commArgsRecord(JSON.parse(value));
    } catch {
      return undefined;
    }
  }
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Outbound cross-thread or room sends (`ThreadSend`) stay visible as calm
 * standalone communication rows unless the user chooses to fold them.
 */
export function isStandaloneCommTool(block: ToolBlock): boolean {
  if (block.toolCallId.startsWith('external:')) return false;
  if (block.name === 'ThreadSend') return true;
  if (block.name === 'CallTool') {
    const outer = commArgsRecord(block.args) ?? commArgsRecord(block.argsText);
    return outer?.['name'] === 'ThreadSend';
  }
  return false;
}

/** True for an outbound `ThreadSend` targeting a room/group chat (`room` arg set). */
export function isRoomThreadSendTool(block: ToolBlock): boolean {
  if (!isStandaloneCommTool(block)) return false;
  const outer = commArgsRecord(block.args) ?? commArgsRecord(block.argsText);
  const inner = block.name === 'CallTool'
    ? (commArgsRecord(outer?.['arguments']) ?? commArgsRecord(outer?.['args']))
    : outer;
  const room = inner?.['room'];
  return typeof room === 'string' ? room.trim() !== '' : room !== undefined && room !== null;
}

/** True for an outbound non-room `ThreadSend` targeting a peer thread. */
export function isPeerThreadSendTool(block: ToolBlock): boolean {
  return isStandaloneCommTool(block) && !isRoomThreadSendTool(block);
}

/** True when an inbound `UserBlock` originated from a room/group chat. */
export function isRoomUserBlock(block: Pick<UserBlock, 'roomMessage' | 'sourceOrigin'>): boolean {
  if (block.roomMessage !== undefined) return true;
  return (
    typeof block.sourceOrigin === 'object' &&
    block.sourceOrigin !== null &&
    (block.sourceOrigin as { kind?: unknown }).kind === 'room_message'
  );
}

/** True when an inbound `UserBlock` originated from a peer thread, bridged space, or agent. */
export function isCrossThreadUserBlock(
  block: Pick<UserBlock, 'agentMessage' | 'peerThread' | 'bridgedPeer' | 'roomMessage' | 'sourceOrigin'>,
): boolean {
  if (isRoomUserBlock(block)) return false;
  return (
    block.peerThread !== undefined ||
    block.bridgedPeer !== undefined ||
    block.agentMessage !== undefined
  );
}

function isFoldableCommUser(node: UserBlock, options: FoldOptions): boolean {
  if (
    node.optimisticStatus !== undefined ||
    node.steerStatus !== undefined ||
    node.promptStatus !== undefined ||
    node.promptOutcome !== undefined
  ) {
    return false;
  }
  if (isRoomUserBlock(node)) return options.timelineRoomMessage === 'fold';
  if (isCrossThreadUserBlock(node)) return options.timelineCrossThread === 'fold';
  return false;
}

function isFoldableCommTool(node: ToolBlock, options: FoldOptions): boolean {
  if (!isStandaloneCommTool(node) || node.status === 'running') return false;
  if (isRoomThreadSendTool(node)) return options.timelineRoomMessage === 'fold';
  return options.timelineCrossThread === 'fold';
}

function isFoldedCommRow(node: Row, options: FoldOptions): boolean {
  if (node.kind === 'user') return isFoldableCommUser(node, options);
  if (node.kind === 'tool') return isFoldableCommTool(node, options);
  return false;
}

function foldable(
  node: Row,
  forest?: AgentForest,
  latestCardIdByAgent?: ReadonlyMap<string, string>,
  noticePlacementContext?: NoticePlacementContext,
  options: FoldOptions = {},
  midTurnAssistantIds?: ReadonlySet<string>,
): boolean {
  switch (node.kind) {
    case 'subagent-ended':
      return false;
    case 'subagent-event':
      return (
        node.event === 'sent' &&
        node.delivery === 'delivered' &&
        node.status !== 'running' &&
        node.status !== 'failed' &&
        node.error === undefined
      );
    case 'tool-group':
      return !groupHasRunning(node);
    case 'tool':
      if (isStandaloneCommTool(node)) return isFoldableCommTool(node, options);
      return node.status !== 'running';
    case 'user':
      return isFoldableCommUser(node, options);
    case 'assistant':
      return midTurnAssistantIds !== undefined && midTurnAssistantIds.has(node.id);
    case 'message':
      return false;
    case 'shell':
      return node.done;
    case 'thinking':
      return !node.streaming;
    case 'subagent':
      return !subagentLive(node, forest, latestCardIdByAgent);
    case 'system-reminder':
    case 'skill':
      return true;
    case 'system':
      if (node.variant === 'compaction_summary') return false;
      if (node.variant === 'thread_watch' && isFailedTaskSystemBlock(node)) return false;
      return true;
    case 'notice':
      return classifyNoticePlacement(node, noticePlacementContext) === 'foldable';
    case 'approval':
      return node.resolution !== undefined;
    case 'question':
      return false;
    default:
      return false;
  }
}

function nodeFailed(
  node: Row,
  forest?: AgentForest,
  latestCardIdByAgent?: ReadonlyMap<string, string>,
): boolean {
  if (node.kind === 'tool-group') return groupHasError(node);
  if (node.kind === 'tool') return node.status === 'error' || node.isError === true;
  if (node.kind === 'shell') return node.isError === true;
  if (node.kind === 'subagent') return subagentFailed(node, forest, latestCardIdByAgent);
  if (node.kind === 'system' && node.variant === 'task') return isFailedTaskSystemBlock(node);
  return false;
}

function buildFold(
  run: readonly Row[],
  turnId: string | undefined,
  forest?: AgentForest,
  latestCardIdByAgent?: ReadonlyMap<string, string>,
  explicitTurnIds?: readonly string[],
): HistoryFold {
  let steps = 0;
  let thoughts = 0;
  let agents = 0;
  let agentsDone = 0;
  let notes = 0;
  let failed = 0;
  let duration: number | undefined;
  const sentMap = new Map<string, { subagentId: string; name: string; count: number }>();
  const turnIds: string[] = [];
  const recordTurn = (value: string | undefined) => {
    const normalized = normTurn(value);
    if (normalized !== undefined && !turnIds.includes(normalized)) turnIds.push(normalized);
  };
  for (const id of explicitTurnIds ?? []) recordTurn(id);
  recordTurn(turnId);
  const addDuration = (tool: ToolBlock) => {
    if (tool.durationSource === 'frame' && tool.durationMs !== undefined) duration = (duration ?? 0) + tool.durationMs;
  };
  for (const node of run) {
    recordTurn(foldTurnId(node));
    if (node.kind === 'tool-group') {
      failed += node.tools.filter((tool) => tool.status === 'error' || tool.isError === true).length;
    } else if (nodeFailed(node, forest, latestCardIdByAgent)) {
      failed += 1;
    }
    if (node.kind === 'tool-group') {
      steps += node.count;
      node.tools.forEach(addDuration);
    } else if (node.kind === 'tool') {
      steps += 1;
      addDuration(node);
    } else if (node.kind === 'shell') {
      steps += 1;
    } else if (node.kind === 'thinking') {
      thoughts += 1;
    } else if (node.kind === 'subagent') {
      agents += 1;
    } else if (node.kind === 'subagent-ended') {
      agentsDone += 1;
    } else if (node.kind === 'subagent-event' && node.event === 'sent') {
      const existing = sentMap.get(node.subagentId);
      if (existing === undefined) {
        sentMap.set(node.subagentId, { subagentId: node.subagentId, name: node.name, count: 1 });
      } else {
        sentMap.set(node.subagentId, { ...existing, count: existing.count + 1 });
      }
    } else {
      notes += 1;
    }
  }
  const sentMessages = sentMap.size > 0 ? [...sentMap.values()] : undefined;
  return {
    kind: 'history-fold', id: `fold-${run[0]!.id}`, turnId,
    turnIds: turnIds.length > 1 ? turnIds : undefined,
    members: run,
    steps, thoughts, agents, agentsDone, notes, failed, durationMs: duration, sentMessages,
  };
}

/** The latest turn on the page: the one whose last process row stays open. */
export function latestTurnId(nodes: readonly DisplayNode[]): string | undefined {
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const node = nodes[index]!;
    const turn = node.kind === 'history-fold' ? (node.turnIds?.at(-1) ?? node.turnId) : foldTurnId(node);
    if (turn !== undefined) return normTurn(turn);
  }
  return undefined;
}
/** Just the fields of a session task this needs. */
export interface EndingTask {
  readonly id: string;
  readonly agent_id?: string;
  readonly status: string;
  readonly stop_reason?: string;
  readonly started_at?: string;
  readonly completed_at?: string;
  readonly output_preview?: string;
  readonly model?: string;
  readonly thinking_effort?: string;
}

function outcomeOf(task: EndingTask | undefined, note: SystemBlock): SubagentOutcome {
  // The headline ("Background agent failed") is agent-core's; the task
  // record wins when it knows.
  const head = note.text.split('\n', 1)[0] ?? '';
  if (/\btimed[_ ]out\b/i.test(head) || task?.stop_reason === 'timeout') return 'timedOut';
  if (task?.status === 'cancelled' || /\b(?:killed|cancelled|stopped)\b/i.test(head)) return 'cancelled';
  if (task?.status === 'failed' || /\b(?:failed|lost)\b/i.test(head)) return 'failed';
  return 'completed';
}

/**
 * Read subagent task notifications as the agent they are about (FOLDING §3).
 * The notification's task id resolves to the agent through the session's
 * task list. Same turn as the dispatch card: the note is dropped, the card
 * states the end. Later turn: it becomes a `SubagentEnding` row. Notes that
 * resolve to no subagent stay as they are.
 */
export function readSubagentEndings(
  nodes: readonly DisplayNode[],
  tasks: readonly EndingTask[],
): DisplayNode[] {
  const agentByTask = new Map<string, EndingTask>();
  const taskIdsByAgent = new Map<string, Set<string>>();
  for (const task of tasks) {
    if (task.agent_id === undefined || task.agent_id === '') continue;
    agentByTask.set(task.id, task);
    const set = taskIdsByAgent.get(task.agent_id);
    if (set === undefined) taskIdsByAgent.set(task.agent_id, new Set([task.id]));
    else set.add(task.id);
  }
  const merged = mergeTaskNotifications(nodes);
  const cardsByTaskId = new Map<string, { card: SubagentBlock; index: number }>();
  const untaggedCardsByAgentId = new Map<string, { card: SubagentBlock; index: number }[]>();
  const allCardsByAgentId = new Map<string, { card: SubagentBlock; index: number }[]>();
  merged.forEach((node, index) => {
    if (node.kind !== 'subagent') return;
    const allList = allCardsByAgentId.get(node.subagentId);
    if (allList === undefined) allCardsByAgentId.set(node.subagentId, [{ card: node, index }]);
    else allList.push({ card: node, index });
    if (node.taskId !== undefined && node.taskId !== '') {
      cardsByTaskId.set(node.taskId, { card: node, index });
      const set = taskIdsByAgent.get(node.subagentId);
      if (set === undefined) taskIdsByAgent.set(node.subagentId, new Set([node.taskId]));
      else set.add(node.taskId);
    }
    if (node.resultTaskId !== undefined && node.resultTaskId !== '' && !cardsByTaskId.has(node.resultTaskId)) {
      cardsByTaskId.set(node.resultTaskId, { card: node, index });
    }
    if (node.absorbedTaskIds !== undefined) {
      for (const absorbedId of node.absorbedTaskIds) {
        if (absorbedId !== '' && !cardsByTaskId.has(absorbedId)) {
          cardsByTaskId.set(absorbedId, { card: node, index });
        }
      }
    }
    if (node.taskId !== undefined && node.taskId !== '') {
      return;
    }
    const untaggedList = untaggedCardsByAgentId.get(node.subagentId);
    if (untaggedList === undefined) untaggedCardsByAgentId.set(node.subagentId, [{ card: node, index }]);
    else untaggedList.push({ card: node, index });
  });
  const mergedLength = merged.length;
  const breakerPrefix = new Int32Array(mergedLength + 1);
  const definedTurnAt = Array.from<string | undefined>({ length: mergedLength });
  const prevDefinedTurnIdx = new Int32Array(mergedLength);
  const nextDefinedTurnIdx = new Int32Array(mergedLength);
  const turnChangePrefix = new Int32Array(mergedLength);
  let lastDefinedIdx = -1;
  let lastDefinedTurn: string | undefined;
  let turnChanges = 0;
  const noticeContext = buildNoticePlacementContext(
    merged.filter((node): node is Block => node.kind !== 'tool-group' && node.kind !== 'history-fold' && node.kind !== 'subagent-group' && node.kind !== 'media-run' && node.kind !== 'subagent-ended'),
  );
  for (let i = 0; i < mergedLength; i += 1) {
    const mid = merged[i]!;
    const isBreaker =
      mid.kind === 'user' || mid.kind === 'assistant' ||
      mid.kind === 'message' ||
      mid.kind === 'question' || mid.kind === 'approval' ||
      (mid.kind === 'notice' && classifyNoticePlacement(mid, noticeContext) !== 'foldable');
    breakerPrefix[i + 1] = breakerPrefix[i]! + (isBreaker ? 1 : 0);
    const midTurn = mid.kind === 'history-fold' ? normTurn(mid.turnId) : normTurn(foldTurnId(mid));
    definedTurnAt[i] = midTurn;
    if (midTurn !== undefined) {
      if (lastDefinedTurn !== undefined && midTurn !== lastDefinedTurn) turnChanges += 1;
      lastDefinedTurn = midTurn;
      lastDefinedIdx = i;
    }
    prevDefinedTurnIdx[i] = lastDefinedIdx;
    turnChangePrefix[i] = turnChanges;
  }
  let nextDefinedIdx = -1;
  for (let i = mergedLength - 1; i >= 0; i -= 1) {
    if (definedTurnAt[i] !== undefined) nextDefinedIdx = i;
    nextDefinedTurnIdx[i] = nextDefinedIdx;
  }
  const isContiguousSameTurn = (cardIndex: number, noteIndex: number, turn: string | undefined): boolean => {
    const start = Math.min(cardIndex, noteIndex) + 1;
    const end = Math.max(cardIndex, noteIndex) - 1;
    if (start > end) return true;
    if (breakerPrefix[end + 1]! - breakerPrefix[start]! > 0) return false;
    if (turn === undefined) return true;
    const firstDef = nextDefinedTurnIdx[start]!;
    if (firstDef === -1 || firstDef > end) return true;
    const lastDef = prevDefinedTurnIdx[end]!;
    return definedTurnAt[firstDef] === turn && turnChangePrefix[lastDef] === turnChangePrefix[firstDef];
  };
  const resolveTaskForNode = (node: DisplayNode): EndingTask | undefined => {
    let task = node.kind === 'system' && node.variant === 'task' && node.taskId !== undefined ? agentByTask.get(node.taskId) : undefined;
    if (node.kind === 'system' && node.variant === 'task' && task === undefined && node.taskNotification?.agentId !== undefined) {
      const meta = node.taskNotification;
      const taskId = node.taskId ?? meta.sourceId ?? node.id;
      task = {
        id: taskId,
        agent_id: meta.agentId,
        status: meta.type === 'task.failed' || meta.status === 'failed' ? 'failed' : 'completed',
        stop_reason: meta.stopReason,
        output_preview: meta.outputPreview ?? meta.body,
      };
    }
    if (task?.agent_id !== undefined && task.agent_id !== '') {
      const set = taskIdsByAgent.get(task.agent_id);
      if (set === undefined) taskIdsByAgent.set(task.agent_id, new Set([task.id]));
      else set.add(task.id);
    }
    return task;
  };
  const resolvedTasks = merged.map(resolveTaskForNode);
  const resolveMatchedCard = (
    task: EndingTask,
  ): { card: SubagentBlock; index: number } | undefined => {
    const exactCard = cardsByTaskId.get(task.id);
    if (exactCard !== undefined) return exactCard;
    const agentId = task.agent_id!;
    const allCards = allCardsByAgentId.get(agentId) ?? [];
    const untaggedCards = untaggedCardsByAgentId.get(agentId) ?? [];
    if (allCards.length !== 1 || untaggedCards.length !== 1 || (taskIdsByAgent.get(agentId)?.size ?? 0) > 1) return undefined;
    return untaggedCards[0];
  };
  const precomputedCardSummaries = new Map<string, string>();
  const precomputedCardTaskIds = new Map<string, string>();
  const precomputedCardResultTaskIds = new Map<string, string>();
  const absorbedContinuationCardIds = new Set<string>();
  const absorbedNoteIndices = new Set<number>();
  for (let index = 0; index < merged.length; index += 1) {
    const node = merged[index]!;
    const task = resolvedTasks[index];
    if (node.kind !== 'system' || task === undefined || task.agent_id === undefined) continue;
    const turn = normTurn(node.turnId);
    const matchedCard = resolveMatchedCard(task);
    const matchedTurn = matchedCard === undefined ? undefined : normTurn(matchedCard.card.parentTurnId);
    const sameOrUnanchoredTurn =
      matchedTurn === turn ||
      (matchedTurn === undefined && matchedCard !== undefined && matchedCard.card.parentToolCallId === undefined);
    const isPrimaryCardTask =
      matchedCard !== undefined &&
      (matchedCard.card.taskId === task.id || matchedCard.card.taskId === undefined || matchedCard.card.taskId === '');
    const cardSummary = matchedCard === undefined
      ? ''
      : (matchedCard.card.summary ?? precomputedCardSummaries.get(matchedCard.card.id) ?? '').trim();
    const notePreview = (task.output_preview ?? '').trim();
    const continuationDisplayedByCard =
      matchedCard !== undefined && (
        matchedCard.card.resultTaskId === task.id ||
        (!absorbedContinuationCardIds.has(matchedCard.card.id) && (
          cardSummary === '' ||
          (notePreview !== '' && cardSummary === notePreview)
        ))
      );
    const canAbsorbIntoCard =
      matchedCard !== undefined &&
      sameOrUnanchoredTurn &&
      isContiguousSameTurn(matchedCard.index, index, turn) &&
      (isPrimaryCardTask || continuationDisplayedByCard);
    if (canAbsorbIntoCard) {
      absorbedNoteIndices.add(index);
      if (!isPrimaryCardTask) absorbedContinuationCardIds.add(matchedCard.card.id);
      if (
        (matchedCard.card.taskId === undefined || matchedCard.card.taskId === '') &&
        task.id !== '' &&
        !precomputedCardTaskIds.has(matchedCard.card.id)
      ) {
        precomputedCardTaskIds.set(matchedCard.card.id, task.id);
      }
      if (
        (matchedCard.card.summary === undefined || matchedCard.card.summary === '') &&
        !precomputedCardSummaries.has(matchedCard.card.id) &&
        task.output_preview !== undefined &&
        task.output_preview !== ''
      ) {
        precomputedCardSummaries.set(matchedCard.card.id, task.output_preview);
        if (
          matchedCard.card.taskId !== undefined &&
          matchedCard.card.taskId !== '' &&
          task.id !== '' &&
          task.id !== matchedCard.card.taskId
        ) {
          precomputedCardResultTaskIds.set(matchedCard.card.id, task.id);
        }
      }
    }
  }
  const out: DisplayNode[] = [];
  for (let index = 0; index < merged.length; index += 1) {
    if (absorbedNoteIndices.has(index)) continue;
    const node = merged[index]!;
    if (node.kind === 'subagent') {
      const summary = precomputedCardSummaries.get(node.id);
      const taskId = precomputedCardTaskIds.get(node.id);
      const resultTaskId = precomputedCardResultTaskIds.get(node.id);
      const nextSummary = summary !== undefined && (node.summary === undefined || node.summary === '') ? summary : node.summary;
      const nextTaskId = taskId !== undefined && (node.taskId === undefined || node.taskId === '') ? taskId : node.taskId;
      const nextResultTaskId =
        resultTaskId !== undefined && (node.resultTaskId === undefined || node.resultTaskId === '')
          ? resultTaskId
          : node.resultTaskId;
      out.push(
        nextSummary !== node.summary || nextTaskId !== node.taskId || nextResultTaskId !== node.resultTaskId
          ? { ...node, summary: nextSummary, taskId: nextTaskId, resultTaskId: nextResultTaskId }
          : node,
      );
      continue;
    }
    const task = resolvedTasks[index];
    if (node.kind !== 'system' || task === undefined || task.agent_id === undefined) {
      out.push(node);
      continue;
    }
    const agentId = task.agent_id;
    const turn = normTurn(node.turnId);
    const matchedCard = resolveMatchedCard(task);
    const onPage = matchedCard !== undefined;
    out.push({
      kind: 'subagent-ended',
      id: `ended-task-${task.id}`,
      turnId: turn,
      agentId,
      taskId: task.id,
      task,
      outcome: outcomeOf(task, node),
      note: node,
      dispatchOnPage: onPage,
      dispatchCardId: matchedCard?.card.id,
    });
  }
  return out;
}

export interface GroupBlocksOptions {
  /**
   * Optional block IDs that must never be coalesced into a `ToolGroup`.
   * Absent or empty preserves exact legacy grouping behavior for all callers.
   */
  readonly protectedBlockIds?: ReadonlySet<string>;
}

export interface FoldOptions {
  /**
   * Blocks of the live turn that must stay where they are: the reader has
   * scrolled up into them, so a fold forming now would move what they read.
   * The fold catches up once they return to the end.
   */
  readonly keepOpen?: ReadonlySet<string>;
  /**
   * Live agent roster/tree state used to settle subagent cards whose frozen
   * transcript block snapshot has not yet received a terminal task update.
   */
  readonly forest?: AgentForest;
  /**
   * Fold even a single settled process step (`thinking`, `tool`, `tool-group`,
   * `shell`, `subagent`) into a `HistoryFold` while keeping lone 1-line notes
   * (`system`, `system-reminder`, `skill`, `notice`, resolved `approval`)
   * directly readable, and fold completed `thinking` immediately without
   * holding it open as `newest`. Defaults to `false` (`HISTORY_FOLD_MIN = 2`).
   */
  readonly foldSingleProcess?: boolean;
  /**
   * Optional block IDs that act as a hard barrier against folding or media-run
   * coalescing, irrespective of turn. Absent or empty preserves exact legacy
   * folding behavior (including GUI virtual rows and tests).
   */
  readonly protectedBlockIds?: ReadonlySet<string>;
  /** User preference for cross-thread/agent messages (`fold` folds settled comm rows into `HistoryFold`). */
  readonly timelineCrossThread?: TimelineCrossThreadDisplay;
  /** User preference for room/group-chat messages (`fold` folds settled room rows into `HistoryFold`). */
  readonly timelineRoomMessage?: TimelineRoomMessageDisplay;
  /** User preference for settled mid-turn assistant prose (`fold` folds non-final interim prose into `HistoryFold`). */
  readonly timelineMidTurnProse?: TimelineMidTurnProseDisplay;
}

function latestSubagentCardIds(nodes: readonly DisplayNode[]): ReadonlyMap<string, string> {
  const latest = new Map<string, string>();
  const visit = (node: DisplayNode) => {
    if (node.kind === 'subagent') {
      latest.set(node.subagentId, node.id);
      return;
    }
    if (node.kind === 'subagent-group' || node.kind === 'history-fold') {
      for (const member of node.members) visit(member);
    }
  };
  for (const node of nodes) visit(node);
  return latest;
}

function nodeHasProtectedId(node: DisplayNode, protectedBlockIds: ReadonlySet<string>): boolean {
  if (protectedBlockIds.has(node.id)) return true;
  if (node.kind === 'tool-group') {
    return node.members.some((member) => protectedBlockIds.has(member.id));
  }
  if (node.kind === 'subagent-ended') {
    return protectedBlockIds.has(node.note.id);
  }
  return false;
}

/** Media runs and live subagent groups: rows of their own, never folded. */
function gatherRows(
  nodes: readonly DisplayNode[],
  live: string | undefined,
  forest: AgentForest | undefined,
  latestCardIdByAgent: ReadonlyMap<string, string>,
  protectedBlockIds?: ReadonlySet<string>,
): DisplayNode[] {
  let lastBlockingTailIndex = -1;
  if (live !== undefined) {
    for (let i = nodes.length - 1; i >= 0; i -= 1) {
      const rest = nodes[i]!;
      if (rest.kind === 'history-fold' || normTurn(foldTurnId(rest)) === live) {
        lastBlockingTailIndex = i;
        break;
      }
    }
  }
  const out: DisplayNode[] = [];
  let index = 0;
  while (index < nodes.length) {
    const node = nodes[index]!;
    if (
      node.kind === 'tool' &&
      isMediaTool(node) &&
      !(protectedBlockIds?.has(node.id) === true)
    ) {
      const turn = normTurn(node.turnId);
      const members: ToolBlock[] = [];
      while (index < nodes.length) {
        const next = nodes[index]!;
        if (
          next.kind !== 'tool' ||
          !isMediaTool(next) ||
          normTurn(next.turnId) !== turn ||
          protectedBlockIds?.has(next.id) === true
        ) {
          break;
        }
        members.push(next);
        index += 1;
      }
      const tail = live !== undefined && index > lastBlockingTailIndex;
      out.push({ kind: 'media-run', id: `media-${members[0]!.id}`, turnId: turn, members, latest: turn !== undefined && turn === live && tail });
      continue;
    }
    if (node.kind === 'subagent') {
      const turn = normTurn(node.parentTurnId);
      const members: SubagentBlock[] = [];
      while (index < nodes.length) {
        const next = nodes[index]!;
        if (next.kind !== 'subagent' || normTurn(next.parentTurnId) !== turn) break;
        members.push(next);
        index += 1;
      }
      if (members.length >= 2 && members.some((member) => subagentLive(member, forest, latestCardIdByAgent))) {
        out.push({ kind: 'subagent-group', id: `agents-${members[0]!.id}`, turnId: turn, members });
      } else {
        out.push(...members);
      }
      continue;
    }
    out.push(node);
    index += 1;
  }
  return out;
}

/**
 * True for internal harness plumbing frames (`system-reminder` other than
 * image-compression notices, `system` `injection`, `hook_result`, and
 * `model_steering` rows) that must always fold into process history rather than
 * sitting exposed on the user-facing timeline or held open by scroll anchoring.
 */
export function isInternalHarnessBoilerplate(node: {
  readonly kind: string;
  readonly variant?: string;
  readonly originVariant?: string;
  readonly source?: string;
}): boolean {
  if (node.kind === 'system-reminder') {
    return node.variant !== 'image_compression';
  }
  if (node.kind === 'system') {
    return (
      node.variant === 'injection' ||
      node.variant === 'hook_result' ||
      node.originVariant === 'model_steering' ||
      node.source === 'model_steering'
    );
  }
  return false;
}

/**
 * Fold settled process: each run of ≥2 consecutive process rows of one turn
 * (tools, including ordinary memory tools, read runs, shell, thinking,
 * settled subagents, reminders, settled decisions, engine notes), or a single
 * completed shell, becomes one `HistoryFold`. In the latest turn
 * (`liveTurnId`) the newest process row stays out, as does anything still
 * running or held by `keepOpen`; the next row to arrive folds it in. A run
 * breaks at anything the user reads: messages, dividers, image rows, live
 * subagent groups, and an interaction that is still open.
 */
export function foldHistory(
  nodes: readonly DisplayNode[],
  liveTurnId: string | undefined,
  options: FoldOptions = {},
): DisplayNode[] {
  const live = normTurn(liveTurnId);
  const forest = options.forest;
  const protectedBlockIds =
    options.protectedBlockIds !== undefined && options.protectedBlockIds.size > 0
      ? options.protectedBlockIds
      : undefined;
  const latestCardIdByAgent = forest === undefined ? new Map<string, string>() : latestSubagentCardIds(nodes);
  const noticePlacementContext = buildNoticePlacementContext(
    nodes.filter((node): node is Block => node.kind !== 'tool-group' && node.kind !== 'history-fold' && node.kind !== 'subagent-group' && node.kind !== 'media-run' && node.kind !== 'subagent-ended'),
  );
  const rows = gatherRows(nodes, live, forest, latestCardIdByAgent, protectedBlockIds);
  let midTurnAssistantIds: ReadonlySet<string> | undefined;
  if (options.timelineMidTurnProse === 'fold') {
    const ids = new Set<string>();
    const turnsWithLaterStep = new Set<string>();
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const node = rows[index]!;
      const turn = node.kind === 'history-fold'
        ? normTurn(node.turnIds?.at(-1) ?? node.turnId)
        : normTurn(foldTurnId(node));
      if (turn === undefined) continue;
      if (node.kind === 'assistant') {
        if (!node.streaming && node.stopped !== true && turnsWithLaterStep.has(turn)) {
          ids.add(node.id);
        }
        turnsWithLaterStep.add(turn);
        continue;
      }
      if (
        node.kind === 'tool' ||
        node.kind === 'tool-group' ||
        node.kind === 'shell' ||
        node.kind === 'thinking' ||
        node.kind === 'subagent' ||
        node.kind === 'subagent-group' ||
        node.kind === 'media-run' ||
        node.kind === 'history-fold' ||
        node.kind === 'message'
      ) {
        turnsWithLaterStep.add(turn);
      }
    }
    if (ids.size > 0) midTurnAssistantIds = ids;
  }
  // The newest row of the live turn, when it is process (the one the reader
  // is watching arrive); a message at the end already closes the stretch.
  let newest: string | undefined;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const node = rows[index]!;
    const turn = node.kind === 'history-fold' ? node.turnId : normTurn(foldTurnId(node));
    if (turn !== live) continue;
    newest = node.id;
    break;
  }
  const keepOpen = options.keepOpen;
  const foldSingleProcess = options.foldSingleProcess === true;
  const isSingleFoldableProcess = (node: Row): boolean =>
    node.kind === 'shell' ||
    node.kind === 'thinking' ||
    node.kind === 'tool' ||
    node.kind === 'tool-group' ||
    node.kind === 'subagent' ||
    node.kind === 'assistant' ||
    isFoldedCommRow(node, options);
  const out: DisplayNode[] = [];
  let run: Row[] = [];
  let runTurn: string | undefined;
  const flush = () => {
    const shouldFold =
      run.length >= HISTORY_FOLD_MIN ||
      run.some((node) => node.kind === 'shell' || node.kind === 'assistant' || isFoldedCommRow(node, options)) ||
      (run.length === 1 && isInternalHarnessBoilerplate(run[0]!)) ||
      (foldSingleProcess && run.length === 1 && isSingleFoldableProcess(run[0]!));
    if (shouldFold) out.push(buildFold(run, runTurn, forest, latestCardIdByAgent));
    else out.push(...run);
    run = [];
    runTurn = undefined;
  };
  for (const node of rows) {
    if (node.kind === 'history-fold' || node.kind === 'subagent-group' || node.kind === 'media-run') {
      flush();
      out.push(node);
      continue;
    }
    if (protectedBlockIds !== undefined && nodeHasProtectedId(node, protectedBlockIds)) {
      flush();
      out.push(node);
      continue;
    }
    const turn = normTurn(foldTurnId(node));
    const boilerplate = isInternalHarnessBoilerplate(node);
    const heldByNewest =
      node.id === newest &&
      !boilerplate &&
      !(foldSingleProcess && node.kind === 'thinking' && !node.streaming);
    const held = turn === live && !boilerplate && (heldByNewest || keepOpen?.has(node.id) === true);
    const eligible = (turn !== undefined || boilerplate) && !held && foldable(node, forest, latestCardIdByAgent, noticePlacementContext, options, midTurnAssistantIds);
    if (!eligible || (run.length > 0 && turn !== runTurn)) flush();
    if (eligible) {
      run.push(node);
      runTurn = turn;
    } else {
      out.push(node);
    }
  }
  flush();
  const coalesced: DisplayNode[] = [];
  for (const node of out) {
    const prev = coalesced.at(-1);
    if (prev?.kind === 'history-fold' && node.kind === 'history-fold') {
      const mergedTurnIds = [
        ...(prev.turnIds ?? (prev.turnId === undefined ? [] : [prev.turnId])),
        ...(node.turnIds ?? (node.turnId === undefined ? [] : [node.turnId])),
      ];
      coalesced[coalesced.length - 1] = buildFold(
        [...prev.members, ...node.members],
        prev.turnId ?? node.turnId,
        forest,
        latestCardIdByAgent,
        mergedTurnIds,
      );
      continue;
    }
    coalesced.push(node);
  }
  return coalesced;
}

/** Minimum run length that folds. Two reads are cheaper to show than to hide. */
export const READ_RUN_MIN = 3;

/**
 * Memory tools. The row keeps its record and its view/undo actions; ordinary
 * settled calls fold with the rest of the process, and a running call stays out.
 */
const MEMORY_TOOL_NAMES: readonly string[] = ['MemoryWrite', 'MemoryRead', 'MemorySearch'];

export function isMemoryToolName(name: string): boolean {
  return MEMORY_TOOL_NAMES.includes(name);
}

/** What a step did to its object, in the summary's vocabulary. */
export type StepVerb = 'read' | 'list' | 'search' | 'fetch' | 'edit' | 'create' | 'run' | 'other';

const READ_VERBS: ReadonlySet<StepVerb> = new Set(['read', 'list', 'search', 'fetch']);

export interface StepObject {
  readonly verb: StepVerb;
  /** Short human object: a file's basename, a pattern, a query, a host/path. */
  readonly target: string | undefined;
}

function stringField(record: unknown, ...keys: readonly string[]): string | undefined {
  if (typeof record !== 'object' || record === null) return undefined;
  for (const key of keys) {
    const value = (record as Record<string, unknown>)[key];
    if (typeof value === 'string' && value !== '') return value;
  }
  return undefined;
}

/** Last path segment; keeps glob patterns and bare names intact. */
function basename(path: string): string {
  if (/[*?[\]{}]/.test(path)) return path;
  const trimmed = path.replace(/[\\/]+$/, '');
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return cut === -1 ? trimmed : trimmed.slice(cut + 1);
}

function shortUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname === '/' ? '' : parsed.pathname;
    return `${parsed.host}${path}`;
  } catch {
    return url;
  }
}

function clip(text: string, limit = 48): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

function verbFromName(name: string): StepVerb {
  const lower = name.toLowerCase();
  if (/bash|shell|cmd|exec/.test(lower)) return 'run';
  if (/multiedit|edit|str_replace|patch/.test(lower)) return 'edit';
  if (/write|create/.test(lower)) return 'create';
  if (/fetch|browse/.test(lower)) return 'fetch';
  if (/grep|search/.test(lower)) return 'search';
  if (/glob|^ls$|list/.test(lower)) return 'list';
  if (/read|view|cat/.test(lower)) return 'read';
  return 'other';
}

/** The verb + object a tool call acted on, from its display payload or args. */
export function stepObject(block: ToolBlock): StepObject {
  const display = block.display as { kind?: string } | undefined;
  switch (display?.kind) {
    case 'file_io': {
      const d = display as { operation?: string; path?: string; before?: unknown };
      const path = d.path === undefined ? undefined : basename(d.path);
      const verb: StepVerb =
        d.operation === 'read' ? 'read'
          : d.operation === 'edit' ? 'edit'
            : d.operation === 'write' ? (typeof d.before === 'string' ? 'edit' : 'create')
              : d.operation === 'grep' ? 'search'
                : 'list';
      return { verb, target: path };
    }
    case 'diff':
      return { verb: 'edit', target: stringField(display, 'path') === undefined ? undefined : basename(stringField(display, 'path')!) };
    case 'search':
      return { verb: 'search', target: stringField(display, 'query') === undefined ? undefined : clip(stringField(display, 'query')!) };
    case 'url_fetch':
      return { verb: 'fetch', target: stringField(display, 'url') === undefined ? undefined : clip(shortUrl(stringField(display, 'url')!)) };
    case 'command':
      return { verb: 'run', target: stringField(display, 'command') === undefined ? undefined : clip(stringField(display, 'command')!) };
    case undefined:
      break;
    default:
      return { verb: 'other', target: undefined };
  }
  const verb = verbFromName(block.name);
  const path = stringField(block.args, 'file_path', 'path');
  const query = stringField(block.args, 'pattern', 'query');
  const url = stringField(block.args, 'url');
  const command = stringField(block.args, 'command');
  const target =
    verb === 'run' ? (command === undefined ? undefined : clip(command))
      : verb === 'fetch' ? (url === undefined ? undefined : clip(shortUrl(url)))
        : verb === 'search' || verb === 'list' ? (query ?? (path === undefined ? undefined : basename(path)))
          : path === undefined ? undefined : basename(path);
  return { verb, target: target === undefined ? undefined : clip(target) };
}

/** A pure read: a settled tool call that only looks at the world. */
export function isReadStep(block: Block): block is ToolBlock {
  if (block.kind !== 'tool' || isStandaloneCommTool(block)) return false;
  // An image the agent looked at is its own row (see `MediaRun`), not a read.
  return READ_VERBS.has(stepObject(block).verb) && !isMediaTool(block);
}

export function groupBlocks(
  blocks: readonly Block[],
  options?: GroupBlocksOptions,
): DisplayNode[] {
  const protectedBlockIds =
    options?.protectedBlockIds !== undefined && options.protectedBlockIds.size > 0
      ? options.protectedBlockIds
      : undefined;
  const nodes: DisplayNode[] = [];
  let run: ToolBlock[] = [];

  const flush = () => {
    if (run.length >= READ_RUN_MIN) {
      const starts = run
        .map((block) => block.startedAt)
        .filter((start): start is number => start !== undefined);
      let duration: number | undefined;
      for (const block of run) {
        if (block.durationSource === 'frame' && block.durationMs !== undefined) {
          duration = (duration ?? 0) + block.durationMs;
        }
      }
      nodes.push({
        kind: 'tool-group',
        id: `group-${run[0]!.id}`,
        members: run,
        tools: run,
        shells: [],
        thinking: [],
        count: run.length,
        startedAt: starts.length > 0 ? Math.min(...starts) : undefined,
        durationMs: duration,
      });
    } else {
      nodes.push(...run);
    }
    run = [];
  };

  for (const block of blocks) {
    if (isReadStep(block) && !(protectedBlockIds?.has(block.id) === true)) {
      if (run.length > 0 && normTurn(run[0]?.turnId) !== normTurn(block.turnId)) flush();
      run.push(block);
    } else {
      flush();
      nodes.push(block);
    }
  }
  flush();
  return nodes;
}

export function groupHasRunning(group: ToolGroup): boolean {
  return (
    group.tools.some((tool) => tool.status === 'running') ||
    group.shells.some((shell) => !shell.done)
  );
}

export function groupHasError(group: ToolGroup): boolean {
  return (
    group.tools.some((tool) => tool.status === 'error' || tool.isError === true) ||
    group.shells.some((shell) => shell.isError === true)
  );
}

export interface StepSummaryPart {
  readonly verb: StepVerb;
  /** Distinct objects in first-seen order, capped. */
  readonly targets: readonly string[];
  /** Objects beyond the cap (rendered as "+N"). */
  readonly more: number;
}

/**
 * The folded line's object summary: consecutive steps with the same verb
 * share one verb ("read plan.ts, notes.md · searched *.ts"), objects are
 * de-duplicated, and each verb lists at most `maxTargets` objects.
 */
export function groupSummary(group: ToolGroup, maxTargets = 3): StepSummaryPart[] {
  const parts: { verb: StepVerb; targets: string[]; more: number }[] = [];
  for (const tool of group.tools) {
    const { verb, target } = stepObject(tool);
    let part = parts.at(-1);
    if (part?.verb !== verb) {
      part = { verb, targets: [], more: 0 };
      parts.push(part);
    }
    if (target === undefined || part.targets.includes(target)) continue;
    if (part.targets.length < maxTargets) part.targets.push(target);
    else part.more += 1;
  }
  return parts;
}
