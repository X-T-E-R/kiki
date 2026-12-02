/**
 * Pure projection glue between session-core's `projectMessageView` and the
 * GUI's message rows: which turns are complete, who is speaking, whether a
 * row continues the previous speaker, and what the presence line says.
 */

import type { TimelineCrossThreadDisplay, TimelineRoomMessageDisplay } from '@kiki/session-core/settings';
import {
  projectMessageView,
  type ActivitySummary,
  type AgentForest,
  type Block,
  type EndingTask,
  type MessageBlock,
  type MessageViewNode,
  type TurnTailInfo,
  type UserBlock,
} from '@kiki/session-core/session';

import type { PersonaAvatarData } from '../persona/PersonaAvatar';
import { isInboundCommUserBlock } from './messageSource';

function turnOf(block: Block): string | undefined {
  if (block.kind === 'subagent') return block.parentTurnId;
  if (block.kind === 'question' || block.kind === 'approval') {
    return block.request.turn_id === undefined ? undefined : `t${block.request.turn_id}`;
  }
  return block.turnId;
}

/**
 * Every turn on the page is complete except the one still running. The running
 * turn is the session's own running turn when it says which one that is; a
 * turn is never ended merely because its last text arrived, and a finished
 * turn is never held open because another one started.
 */
export function completedTurnIds(
  blocks: readonly Block[],
  options: { readonly busy: boolean; readonly liveTurnId?: string },
): string[] {
  const turns: string[] = [];
  for (const block of blocks) {
    const turn = turnOf(block);
    if (turn !== undefined && !turns.includes(turn)) turns.push(turn);
  }
  if (!options.busy) return turns;
  return options.liveTurnId === undefined
    ? turns.slice(0, -1)
    : turns.filter((turn) => turn !== options.liveTurnId);
}

/** A Bot message addressed to another Bot reads as a handoff line, not as speech to the user. */
export function isHandoffMessage(block: MessageBlock): boolean {
  return block.handoff !== undefined;
}

/** An inbound message another thread, room, bridged space, or agent sent into this session. */
export function isInboundHandoff(block: UserBlock): boolean {
  return isInboundCommUserBlock(block);
}

export function buildMessageNodes(
  blocks: readonly Block[],
  options: {
    readonly busy: boolean;
    readonly liveTurnId?: string;
    readonly failedTurnIds?: readonly string[];
    readonly turnTerminals?: Readonly<Record<string, TurnTailInfo>>;
    readonly personaName?: string;
    readonly forest?: AgentForest;
    readonly tasks?: readonly EndingTask[];
    readonly timelineCrossThread?: TimelineCrossThreadDisplay;
    readonly timelineRoomMessage?: TimelineRoomMessageDisplay;
  },
): MessageViewNode[] {
  return projectMessageView(blocks, {
    completedTurnIds: completedTurnIds(blocks, { busy: options.busy, liveTurnId: options.liveTurnId }),
    failedTurnIds: options.failedTurnIds,
    turnTerminals: options.turnTerminals,
    personaName: options.personaName,
    forest: options.forest,
    tasks: options.tasks,
    timelineCrossThread: options.timelineCrossThread,
    timelineRoomMessage: options.timelineRoomMessage,
  });
}

/** Speaker identity for continuity: the persona id, 'user', or undefined for anything that breaks a run. */
export function speakerKey(node: MessageViewNode | undefined): string | undefined {
  if (node === undefined) return undefined;
  if (node.kind === 'message') {
    // A failure, a cancellation and an unconfirmed delivery are delivery lines
    // rather than a run of speech, so whatever follows starts on its own face.
    if (node.status === 'failed' || node.status === 'cancelled' || node.status === 'pending' || isHandoffMessage(node)) return undefined;
    return `bot:${node.personaId ?? 'self'}`;
  }
  if (node.kind === 'question') return 'bot:self';
  if (node.kind === 'user') return isInboundHandoff(node) ? undefined : 'user';
  return undefined;
}

/** What the presence line should say while the turn runs, if anything. */
export type Presence =
  | { readonly kind: 'typing' }
  | { readonly kind: 'working'; readonly reads: number; readonly commands: number; readonly steps: number };

export function presenceOf(nodes: readonly MessageViewNode[], busy: boolean): Presence | undefined {
  if (!busy) return undefined;
  const last = nodes.at(-1);
  if (last?.kind === 'message' && last.status === 'sending') {
    // The growing draft is the signal once text arrives; before that the
    // call has started but nothing is readable yet.
    const args = last.sourceTool?.argsText ?? '';
    return /"text"\s*:\s*"[^"]/.test(args) || last.text !== '' ? undefined : { kind: 'typing' };
  }
  if (last?.kind === 'question' || last?.kind === 'approval') return undefined;
  const summary = last?.kind === 'activity-summary' ? last as ActivitySummary : undefined;
  if (summary !== undefined && !isSilentActivity(summary)) {
    return { kind: 'working', reads: 0, commands: 0, steps: 0 };
  }
  const steps = summary === undefined ? 0 : summary.members.filter((member) => member.kind === 'tool' || member.kind === 'shell').length;
  return { kind: 'working', reads: summary?.counts.reads ?? 0, commands: summary?.counts.commands ?? 0, steps };
}

export function speakerOf(block: MessageBlock, fallback: PersonaAvatarData | undefined, agentLabel: string): PersonaAvatarData {
  if (block.personaId !== undefined) {
    const sameAsFallback = fallback !== undefined && fallback.id === block.personaId;
    return {
      id: block.personaId,
      name: block.senderName ?? fallback?.name ?? block.personaId,
      avatarUrl: sameAsFallback ? fallback.avatarUrl : `/api/personas/${encodeURIComponent(block.personaId)}/avatar`,
    };
  }
  return fallback ?? { id: 'kiki-agent', name: agentLabel };
}

export function activitySteps(summary: ActivitySummary): number {
  return summary.members.filter((member) => member.kind === 'tool' || member.kind === 'shell' || member.kind === 'user').length;
}

export function isSilentActivity(summary: ActivitySummary): boolean {
  if (summary.running || summary.failed > 0 || (summary.agentsDone ?? 0) > 0) return false;
  const { reads, commands, subagents, memories, thinking } = summary.counts;
  return activitySteps(summary) === 0 && reads + commands + subagents + memories + thinking === 0;
}
