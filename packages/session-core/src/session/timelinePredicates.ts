import type { AgentForest, AgentStatus } from './agentTree';
import type { SubagentBlock, ToolBlock, UserBlock } from './transcript/types';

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
 * Commitment / state-mutating tools stay visible inline as business milestones
 * rather than disappearing into `HistoryFold`:
 * - `MemoryWrite` (carries inline Undo; `MemoryRead`/`MemorySearch` remain foldable)
 * - `Cron` mutations (`action: 'create' | 'delete'`; `action: 'list'` remains foldable)
 * - `Goal` mutations (`action: 'create' | 'update' | 'set_budget'`; `action: 'get'` remains foldable)
 * - `BoardWrite`, `EnterPlanMode`, `ExitPlanMode`, `ThreadCreate`
 */
const ALWAYS_COMMITMENT_TOOLS: ReadonlySet<string> = new Set([
  'MemoryWrite',
  'BoardWrite',
  'EnterPlanMode',
  'ExitPlanMode',
  'ThreadCreate',
  'CronCreate',
  'CronDelete',
  'CreateGoal',
  'UpdateGoal',
  'SetGoalBudget',
]);

export function isCommitmentTool(block: ToolBlock): boolean {
  if (block.toolCallId.startsWith('external:')) return false;
  let toolName = block.name;
  let args = commArgsRecord(block.args) ?? commArgsRecord(block.argsText);
  if (toolName === 'CallTool') {
    const wrapped = args?.['name'];
    if (typeof wrapped !== 'string') return false;
    toolName = wrapped;
    args = commArgsRecord(args?.['arguments']) ?? commArgsRecord(args?.['args']);
  }
  if (ALWAYS_COMMITMENT_TOOLS.has(toolName)) return true;
  if (toolName === 'Cron') {
    const action = args?.['action'];
    return action === 'create' || action === 'delete';
  }
  if (toolName === 'Goal') {
    const action = args?.['action'];
    return action === 'create' || action === 'update' || action === 'set_budget';
  }
  return false;
}

/**
 * Outbound cross-thread, room, or parent-notify sends (`ThreadSend`,
 * `AgentNotify`) stay visible as calm standalone communication rows unless the
 * user chooses to fold them.
 */
export function isStandaloneCommTool(block: ToolBlock): boolean {
  if (block.toolCallId.startsWith('external:')) return false;
  if (block.name === 'ThreadSend' || block.name === 'AgentNotify') return true;
  if (block.name === 'CallTool') {
    const outer = commArgsRecord(block.args) ?? commArgsRecord(block.argsText);
    const wrapped = outer?.['name'];
    return wrapped === 'ThreadSend' || wrapped === 'AgentNotify';
  }
  return false;
}

/** True for an outbound `ThreadSend` targeting a room/group chat (`room` arg set). */
export function isRoomThreadSendTool(block: ToolBlock): boolean {
  if (!isStandaloneCommTool(block)) return false;
  if (block.name === 'AgentNotify') return false;
  const outer = commArgsRecord(block.args) ?? commArgsRecord(block.argsText);
  if (block.name === 'CallTool' && outer?.['name'] === 'AgentNotify') return false;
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
