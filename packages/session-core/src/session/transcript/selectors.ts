import type { Session, SessionPendingInteraction } from '@kiki/protocol';
import type { AgentTranscriptSnapshot, TranscriptItem } from '@kiki/transcript';

import type { AgentTranscriptResponse } from '../../transport';
import { MAIN_AGENT_ID, countToolBlocks, type AgentForest, type AgentTreeNode } from '../agentTree';
import { isModelSwitchQueueId } from '../modelSwitchQueue';
import { classifyTranscriptText, projectMessageContent } from './classify';
import { normalizeTurnId } from './project';
import { bump, type ApprovalBlock, type ApprovalResolution, type Block, type FloorEntry, type QueuedPromptPreview, type QuestionBlock, type QuestionOutcome, type SessionViewState, type SubagentBlock, type UserBlock } from './types';

export function queuedPromptPreviews(state: SessionViewState): readonly QueuedPromptPreview[] {
  return state.queuedPromptIds
    // A stale move receipt can briefly reintroduce control ids before the next
    // snapshot fold filters them; they never have a message row to show.
    .filter((promptId) => !isModelSwitchQueueId(promptId))
    .map((promptId) => {
    const meta = state.queuedPromptMeta[promptId];
    const block =
      state.blocks.find(
        (candidate): candidate is UserBlock => candidate.kind === 'user' && candidate.promptId === promptId,
      ) ??
      (meta?.userMessageId === undefined
        ? undefined
        : state.blocks.find(
            (candidate): candidate is UserBlock =>
              candidate.kind === 'user' &&
              candidate.promptStatus === 'queued' &&
              candidate.userMessageId === meta.userMessageId,
          ));
    const content = meta?.content ?? block?.queuedContent;
    if (meta?.originKind === 'cron_job') {
      const scheduled = projectMessageContent(content ?? []);
      return {
        promptId,
        userMessageId: block?.userMessageId ?? meta.userMessageId,
        originKind: meta.originKind,
        steerAccepted: meta.steerAccepted,
        deliveryReason: meta.deliveryReason,
        cronDeliveryMode: meta.cronDeliveryMode,
        text: classifyTranscriptText({ text: scheduled.text, origin: { kind: 'cron_job' } }).text,
        presentation: scheduled.presentation ?? block?.presentation,
        media: scheduled.media,
        content,
        runtimeControls: meta.runtimeControls ?? block?.runtimeControls,
        appendTiming: meta.appendTiming ?? 'agent_idle',
        revision: meta.revision,
        queuePosition: meta.queuePosition,
      };
    }
    const needFallback = (block === undefined || block.text === '') && content !== undefined && content.length > 0;
    const fallback = needFallback ? projectMessageContent(content) : undefined;
    const fallbackClassified =
      fallback !== undefined && fallback.text !== ''
        ? classifyTranscriptText({
            text: fallback.text,
            presentation: fallback.presentation,
            role: 'user',
            origin: { kind: 'user' },
          })
        : undefined;
    const fallbackText =
      fallbackClassified === undefined
        ? ''
        : fallbackClassified.text !== ''
          ? fallbackClassified.text
          : fallbackClassified.skill !== undefined
            ? fallbackClassified.skill.args === undefined
              ? `/${fallbackClassified.skill.name}`
              : `/${fallbackClassified.skill.name} ${fallbackClassified.skill.args}`
            : fallback!.text;
    const useFallbackText = (block === undefined || block.text === '') && fallbackText !== '';
    return {
      promptId,
      userMessageId: block?.userMessageId ?? meta?.userMessageId,
      originKind: meta?.originKind,
      deliveryReason: meta?.deliveryReason,
      cronDeliveryMode: meta?.cronDeliveryMode,
      text: useFallbackText ? fallbackText : block?.text ?? '',
      presentation: useFallbackText ? fallbackClassified?.presentation ?? fallback?.presentation : block?.presentation,
      media: block?.media ?? (fallback !== undefined && fallback.media.length > 0 ? fallback.media : undefined),
      content,
      runtimeControls: meta?.runtimeControls ?? block?.runtimeControls,
      appendTiming: meta?.appendTiming ?? 'agent_idle',
      revision: meta?.revision,
      queuePosition: meta?.queuePosition,
    };
  });
}

/**
 * Whether a queued prompt is one of the ordinary messages the queue strip
 * speaks for: something the person typed, or a scheduled prompt set to queue
 * (`queue`), which joins their send order. A cron record with no mode is a
 * legacy admission that already sits in that order, so it counts too.
 *
 * `idle` and `steer` records are not: the engine holds them ahead of ordinary
 * pending messages and the user never queued them here, so showing them among
 * the user's own messages — in the pending count, in a drag handle, or behind
 * Send now — would describe a send order they are not part of.
 */
export function isOrdinaryQueueItem(item: QueuedPromptPreview): boolean {
  return item.originKind !== 'cron_job'
    || (
      !item.steerAccepted
      && (item.cronDeliveryMode === undefined || item.cronDeliveryMode === 'queue')
    );
}

export function pendingApprovalCount(state: SessionViewState): number {
  return state.blocks.filter((block) => block.kind === 'approval' && block.resolution === undefined).length;
}

export function pendingQuestionCount(state: SessionViewState): number {
  return state.blocks.filter((block) => block.kind === 'question' && block.outcome === undefined).length;
}

export function derivePendingInteraction(state: SessionViewState): SessionPendingInteraction {
  if (pendingApprovalCount(state) > 0) return 'approval';
  if (pendingQuestionCount(state) > 0) return 'question';
  return 'none';
}

/**
 * Work a session still reports after its last turn ended. `executing` is the
 * session's own activity fact: real execution, not queued prompts and not a
 * terminal task receipt. A host that does not report it is unknown, never idle.
 */
export type TurnReplyGapWork = 'running' | 'idle' | 'unknown';

/**
 * A turn that finished with nothing on the page to read — no prose, no media,
 * no message. It completed, so it must not be presented as failed or stopped;
 * it also must not leave the reader with silence.
 */
export interface TurnReplyGap {
  readonly turnId: string;
  readonly endedAt?: string;
  readonly work: TurnReplyGapWork;
}

function turnLeftVisibleReply(blocks: readonly Block[], turn: string): boolean {
  return blocks.some((block) => {
    if (block.kind !== 'assistant' && block.kind !== 'message' && block.kind !== 'tool') return false;
    if (normalizeTurnId(block.turnId) !== turn) return false;
    if (block.kind === 'message') return true;
    return (block.media?.length ?? 0) > 0 || (block.kind === 'assistant' && block.text.trim() !== '');
  });
}

function turnReplyIsUnloaded(
  state: Pick<SessionViewState, 'blocks' | 'contentRefs'> & Partial<Pick<SessionViewState, 'incompleteTurnIds' | 'turnGaps'>>,
  turn: string,
): boolean {
  if (state.turnGaps !== undefined && Object.keys(state.turnGaps).some((id) => normalizeTurnId(id) === turn)) return true;
  if (state.incompleteTurnIds?.some((id) => normalizeTurnId(id) === turn) === true) return true;
  return state.contentRefs?.some((ref) => {
    if (ref.source.kind === 'turn') return normalizeTurnId(ref.source.id) === turn && ref.path[0] === 'steps';
    if (ref.source.kind !== 'frame' || ref.path[0] !== 'text') return false;
    const source = ref.source;
    return normalizeTurnId(source.turnId) === turn || state.blocks.some((block) =>
      block.kind === 'assistant' && normalizeTurnId(block.turnId) === turn && block.frameId === source.id);
  }) === true;
}

/**
 * A completed turn without a reply, only after its transcript is loaded.
 * `connected: false` keeps stale execution facts unknown rather than idle.
 */
export function turnReplyGap(
  state: Pick<SessionViewState, 'blocks' | 'busy' | 'turnTail' | 'session' | 'loaded' | 'transcriptReady' | 'resyncing' | 'resyncFailed' | 'loadError' | 'contentRefs'> &
    Partial<Pick<SessionViewState, 'incompleteTurnIds' | 'turnGaps'>>,
  options: { readonly connected?: boolean } = {},
): TurnReplyGap | undefined {
  const tail = state.turnTail;
  if (!state.loaded || !state.transcriptReady || state.resyncing || state.resyncFailed || state.loadError !== undefined) return undefined;
  if (state.busy || tail === undefined || tail.state !== 'completed') return undefined;
  const turn = normalizeTurnId(tail.turnId);
  if (turn === undefined || turnLeftVisibleReply(state.blocks, turn) || turnReplyIsUnloaded(state, turn)) return undefined;
  const executing = state.session?.executing;
  return {
    turnId: tail.turnId,
    endedAt: tail.endedAt,
    work: options.connected === false || executing === undefined ? 'unknown' : executing ? 'running' : 'idle',
  };
}

export function subagentBlocksFromState(state: SessionViewState): readonly SubagentBlock[] {
  return state.blocks.filter((block): block is SubagentBlock => block.kind === 'subagent');
}

export function setLoadingOlder(state: SessionViewState, loading: boolean): SessionViewState {
  const olderError = loading ? undefined : state.olderError;
  if (state.loadingOlder === loading && state.olderError === olderError) return state;
  return bump(state, { loadingOlder: loading, olderError });
}

export function setOlderError(state: SessionViewState, error: string | undefined): SessionViewState {
  if (state.olderError === error && !state.loadingOlder) return state;
  return bump(state, { olderError: error, loadingOlder: false });
}

// The resync and load-error setters take any versioned record that carries
// their fields: a whole session view, or the controller's session shell.
export function setResyncing<T extends Pick<SessionViewState, 'version' | 'resyncing'>>(state: T, resyncing: boolean): T {
  if (state.resyncing === resyncing) return state;
  return { ...state, resyncing, version: state.version + 1 };
}

export function setResyncFailed<T extends Pick<SessionViewState, 'version' | 'resyncFailed' | 'resyncAttempt'>>(state: T, failed: boolean, attempt: number): T {
  if (state.resyncFailed === failed && state.resyncAttempt === attempt) return state;
  return { ...state, resyncFailed: failed, resyncAttempt: attempt, version: state.version + 1 };
}

export function setLoadError<T extends Pick<SessionViewState, 'version' | 'loaded' | 'loadError'>>(state: T, error: string | undefined): T {
  return { ...state, loadError: error, loaded: error === undefined ? state.loaded : false, version: state.version + 1 };
}

export interface SetSessionRecordOptions {
  /**
   * True for full point reads (`GET /sessions/{id}`) and mutation receipts
   * (`POST /sessions/{id}/profile`), where an omitted `agent_config.persona`
   * means the binding was cleared rather than omitted by a sparse list row.
   */
  readonly authoritative?: boolean;
  /** Keep the existing `agent_config.persona` when an older list poll arrives with stale persona data. */
  readonly preservePersona?: boolean;
}

export function setSessionRecord(
  state: SessionViewState,
  session: Session,
  options?: SetSessionRecordOptions,
): SessionViewState {
  const authoritative = options?.authoritative === true;
  const previous = state.session?.id === session.id ? state.session : undefined;
  const lastSeq = Math.max(session.last_seq, previous?.last_seq ?? 0, state.cursor.seq);
  const prevConfig = previous?.agent_config;
  const incomingConfig = session.agent_config;
  const personaValue = authoritative
    ? incomingConfig.persona
    : options?.preservePersona === true
      ? prevConfig?.persona
      : (incomingConfig.persona ?? prevConfig?.persona);
  const identityChanged = authoritative && prevConfig !== undefined && (
    prevConfig.persona?.id !== incomingConfig.persona?.id ||
    prevConfig.profile !== incomingConfig.profile ||
    prevConfig.execution?.selection.executor !== incomingConfig.execution?.selection.executor
  );
  const agentConfig: Session['agent_config'] = prevConfig === undefined
    ? (options?.preservePersona === true ? { ...incomingConfig, persona: undefined } : incomingConfig)
    : {
        ...prevConfig,
        ...incomingConfig,
        model: identityChanged ? incomingConfig.model : (incomingConfig.model || prevConfig.model),
        execution: authoritative ? incomingConfig.execution : (incomingConfig.execution ?? prevConfig.execution),
        profile: authoritative ? incomingConfig.profile : (incomingConfig.profile ?? prevConfig.profile),
        persona: personaValue,
        permission_mode: incomingConfig.permission_mode ?? prevConfig.permission_mode,
        plan_mode: incomingConfig.plan_mode ?? prevConfig.plan_mode,
        plan_gate: incomingConfig.plan_gate ?? prevConfig.plan_gate,
      };
  const prevUsage = previous?.usage;
  const incomingUsage = session.usage;
  const usage: Session['usage'] = prevUsage === undefined
    ? incomingUsage
    : {
        ...incomingUsage,
        context_tokens: incomingUsage.context_tokens > 0 ? incomingUsage.context_tokens : prevUsage.context_tokens,
        context_limit: incomingUsage.context_limit > 0 ? incomingUsage.context_limit : prevUsage.context_limit,
        turn_count: incomingUsage.turn_count > 0 ? incomingUsage.turn_count : prevUsage.turn_count,
      };
  const nextTranscriptModel = identityChanged
    ? (agentConfig.model !== '' ? agentConfig.model : undefined)
    : state.transcriptModel;
  const model = identityChanged
    ? (agentConfig.model !== '' ? agentConfig.model : undefined)
    : (nextTranscriptModel ?? (agentConfig.model || state.model));
  const syncedAgentConfig = nextTranscriptModel !== undefined && agentConfig.model !== nextTranscriptModel
    ? { ...agentConfig, model: nextTranscriptModel }
    : agentConfig;
  const nextSession: Session = {
    ...session,
    last_seq: lastSeq,
    executor_id: session.executor_id ?? previous?.executor_id,
    allow_kiki_subagents: session.allow_kiki_subagents ?? previous?.allow_kiki_subagents,
    agent_config: syncedAgentConfig,
    usage,
  };
  const thinkingEffort = identityChanged
    ? syncedAgentConfig.execution?.effective.thinking
    : nextTranscriptModel !== undefined
      ? state.thinkingEffort
      : (syncedAgentConfig.execution?.effective.thinking ?? state.thinkingEffort);
  return bump(state, {
    session: nextSession,
    model,
    transcriptModel: nextTranscriptModel,
    thinkingEffort,
    maxContextTokens: model === state.model ? state.maxContextTokens : undefined,
    profile: authoritative ? syncedAgentConfig.profile : (syncedAgentConfig.profile ?? state.profile),
    permissionMode: syncedAgentConfig.permission_mode ?? state.permissionMode,
    planMode: syncedAgentConfig.plan_mode ?? state.planMode,
  });
}

export function setTasks(state: SessionViewState, tasks: SessionViewState['tasks']): SessionViewState {
  return bump(state, { tasks });
}

export function setGoal(
  state: SessionViewState,
  goal: SessionViewState['goal'],
  updatedAt?: string,
): SessionViewState {
  return bump(state, { goal, goalUpdatedAt: updatedAt ?? state.goalUpdatedAt });
}

function replaceBlock(blocks: readonly Block[], updated: Block): Block[] {
  const index = blocks.findIndex((block) => block.id === updated.id);
  if (index < 0) return [...blocks, updated];
  const next = blocks.slice();
  next[index] = updated;
  return next;
}

export function markApprovalResolved(
  state: SessionViewState,
  approvalId: string,
  resolution: ApprovalResolution,
): SessionViewState {
  const key = `approval-${approvalId}`;
  const existing = state.blocks.find((block) => block.id === key) as ApprovalBlock | undefined;
  if (existing === undefined) return state;
  const blocks = replaceBlock(state.blocks, { ...existing, resolution });
  return bump(state, { blocks, pendingInteraction: derivePendingInteraction({ ...state, blocks }) });
}

export function markQuestionOutcome(
  state: SessionViewState,
  questionId: string,
  outcome: QuestionOutcome,
): SessionViewState {
  const key = `question-${questionId}`;
  const existing = state.blocks.find((block) => block.id === key) as QuestionBlock | undefined;
  if (existing === undefined) return state;
  const blocks = replaceBlock(state.blocks, { ...existing, outcome });
  return bump(state, { blocks, pendingInteraction: derivePendingInteraction({ ...state, blocks }) });
}

const FLOOR_PREVIEW_CODEPOINTS = 24;

export function floorPreview(text: string): string {
  const firstLine = text.split('\n', 1)[0] ?? '';
  const points = Array.from(firstLine.trim());
  return points.length > FLOOR_PREVIEW_CODEPOINTS
    ? `${points.slice(0, FLOOR_PREVIEW_CODEPOINTS).join('')}…`
    : points.join('');
}

export function buildFloorEntries(blocks: readonly Block[]): FloorEntry[] {
  const entries: FloorEntry[] = [];
  for (const block of blocks) {
    if (block.kind !== 'user') continue;
    entries.push({ blockId: block.id, preview: floorPreview(block.text) });
  }
  return entries;
}

export function resolveActiveFloorId(
  positions: readonly { blockId: string; top: number }[],
  viewportTop: number,
  slack = 80,
): string | undefined {
  const threshold = viewportTop + slack;
  let low = 0;
  let high = positions.length - 1;
  let active = -1;
  while (low <= high) {
    const middle = low + Math.floor((high - low) / 2);
    const position = positions[middle];
    if (position !== undefined && position.top <= threshold) {
      active = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return active < 0 ? undefined : positions[active]?.blockId;
}

export function visibleSubagentIdsForParent(forest: AgentForest, parentAgentId: string): ReadonlySet<string> {
  return new Set(forest.byId[parentAgentId]?.childIds ?? []);
}

export function filterBlocksToDirectChildren(
  blocks: readonly Block[],
  forest: AgentForest,
  parentAgentId: string,
): Block[] {
  const parent = forest.byId[parentAgentId];
  const visible = parent === undefined ? undefined : new Set(parent.childIds);
  return blocks.filter((block) => {
    if (block.kind !== 'subagent' && block.kind !== 'subagent-event') return true;
    if (visible !== undefined) return visible.has(block.subagentId);
    const hinted = forest.byId[block.subagentId]?.parentAgentId ?? block.parentAgentId;
    return hinted === undefined || hinted === parentAgentId;
  });
}

export function nodeForAgent(forest: AgentForest, agentId: string): AgentTreeNode | undefined {
  return forest.byId[agentId];
}

function transcriptItemId(item: TranscriptItem): string {
  if (item.kind === 'turn') return item.turnId;
  if (item.kind === 'marker') return item.markerId;
  return item.refId;
}

export function emptyOlderSnapshot(): AgentTranscriptSnapshot {
  return {
    items: [],
    tasks: [],
    interactions: [],
    attachments: [],
    todos: [],
    prompts: [],
    meta: {},
    hasMoreOlder: false,
  };
}

export function agentTranscriptPageFromResponse(
  response: AgentTranscriptResponse,
  blocks: readonly Block[],
): {
  readonly blocks: readonly Block[];
  readonly hasMore: boolean;
  readonly oldestTurnId: string | undefined;
  readonly seq: number | undefined;
  readonly model: string | undefined;
  readonly thinkingEffort: string | undefined;
  readonly contextTokens: number | undefined;
  readonly maxContextTokens: number | undefined;
  readonly usage: unknown;
  readonly busy: undefined;
  readonly toolCallCount: number;
  readonly toolCallCountKnown?: boolean;
} {
  const firstTurn = response.items.find((item) => item.kind === 'turn');
  const visibleToolCallCount = countToolBlocks(blocks);
  const suppliedToolCallCount = response.tool_call_count;
  return {
    blocks,
    hasMore: response.has_more,
    oldestTurnId: firstTurn?.kind === 'turn' ? firstTurn.turnId : undefined,
    seq: response.seq,
    model: response.meta?.agent?.model,
    thinkingEffort: response.meta?.agent?.thinkingEffort,
    contextTokens: response.meta?.agent?.contextTokens,
    maxContextTokens: response.meta?.agent?.maxContextTokens,
    usage: response.meta?.agent?.usage,
    busy: undefined,
    toolCallCount: Math.max(suppliedToolCallCount ?? 0, visibleToolCallCount),
    toolCallCountKnown: suppliedToolCallCount !== undefined,
  };
}

export function oldestTurnIdFromResponse(response: AgentTranscriptResponse | undefined): string | undefined {
  if (response === undefined) return undefined;
  const firstTurn = response.items.find((item) => item.kind === 'turn');
  return firstTurn?.kind === 'turn' ? firstTurn.turnId : undefined;
}

export { MAIN_AGENT_ID, transcriptItemId };
