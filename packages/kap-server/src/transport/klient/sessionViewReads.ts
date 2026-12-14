import { MAIN_AGENT_ID } from '@kiki/agent-core-v2';
import { abortable } from '@kiki/agent-core-v2/_base/utils/abort';
import {
  AgentTranscript,
  compareTurnIds,
  filterOpsForGrade,
  paginateTurns as paginateCanonicalTurns,
  redactSnapshotForGrade,
  type TranscriptGrade,
  type TranscriptResetEvent,
  type TranscriptAttachment,
  type TranscriptCursor,
  type TranscriptDetailListResponse,
  type TranscriptOpsCatchupResponse,
  type TranscriptPrompt,
  type TranscriptResponse,
  type TranscriptTask,
  transcriptReadForCoverage,
  type TranscriptRead,
  jsonBytes,
  rebindTurnContentRefs,
  type ContentRef,
  type ContentSegment,
  type AgentTranscriptSnapshot,
  type ToolCallFrame,
  type TranscriptInteraction,
  type TranscriptItem,
  type TranscriptOperation,
  type TranscriptTodo,
  type TranscriptTurn,
} from '@kiki/transcript';

import { CanonicalEntityPreparingError } from '../../services/history/historyCanonicalReader';
import type { TranscriptService } from '../../services/transcript/transcriptService';
import { projectPlanFrame } from '../../services/transcript/planProjection';
import { boundedEntity, ContentChangedError, readContentSegment } from './boundedContent';
import { contentRevision } from './contentRevision';
import { boundedAttachment, boundedTranscriptOps, boundedTranscriptResponse, boundedTranscriptSnapshot, boundedTranscriptPageSource, historyAnchorMatches, historyDigestAnchor, itemKey, singleOversizedAppendBatch, TRANSCRIPT_WINDOW_BYTES, wireHistoryAnchor } from './boundedTranscript';

const DETAIL_PAGE_BYTES = 48 * 1024;
const HISTORY_PAGE_BYTES = 512 * 1024;
const DETAIL_ENTITY_BYTES = 2048;

export async function readSessionViewTranscriptContent(
  service: TranscriptService, sessionId: string,
  input: { readonly agentId: string; readonly ref: ContentRef; readonly range?: boolean; readonly signal?: AbortSignal },
): Promise<ContentSegment | undefined> {
  const pageBytes = input.ref.kind === 'array' && input.ref.source.kind === 'turn' && input.ref.path[0] === 'steps'
    ? HISTORY_PAGE_BYTES : DETAIL_PAGE_BYTES;
  const source = input.ref.source;
  let authoritativeMismatch: ContentChangedError | undefined;
  const resident = residentTimelineEntity(service, sessionId, input.agentId, source);
  if (resident !== undefined) {
    input.signal?.throwIfAborted();
    try {
      return readContentSegment(await planReadableEntity(service, sessionId, input.agentId, resident, input.ref, input.signal), input.ref, input.range, input.agentId, pageBytes);
    } catch (error) {
      if (!(error instanceof ContentChangedError)) throw error;
      if (source.kind === 'task') {
        authoritativeMismatch = error;
      } else if (source.kind !== 'todo' && source.kind !== 'interaction' && source.kind !== 'turn' && source.kind !== 'frame') {
        throw error;
      }
    }
  }
  if ((source.kind === 'turn' || source.kind === 'frame') && typeof service.readColdWindowTurn === 'function') {
    const turn = await service.readColdWindowTurn(sessionId, input.agentId, source.kind === 'turn' ? source.id : source.turnId ?? '', input.signal);
    const current = source.kind === 'turn' ? turn : turn?.steps.find(step => step.stepId === source.stepId)?.frames.find(frame => frame.frameId === source.id);
    if (current !== undefined && !(source.kind === 'turn' && turn?.stepsPartial === true && input.ref.path[0] === 'steps')) {
      try { return readContentSegment(await planReadableEntity(service, sessionId, input.agentId, current, input.ref, input.signal), input.ref, input.range, input.agentId, pageBytes); }
      catch (error) { if (!(error instanceof ContentChangedError)) throw error; }
    }
  } else if (source.kind !== 'turn' && source.kind !== 'frame' && source.kind !== 'roster' && source.kind !== 'snapshot' && typeof service.readColdWindowEntity === 'function') {
    const cached = await service.readColdWindowEntity(sessionId, input.agentId, source, input.signal);
    if (cached !== undefined) {
      input.signal?.throwIfAborted();
      try { return readContentSegment(cached, input.ref, input.range, input.agentId, pageBytes); }
      catch (error) {
        if (!(error instanceof ContentChangedError)) throw error;
        if (source.kind === 'task') {
          authoritativeMismatch ??= error;
        } else if (source.kind !== 'todo' && source.kind !== 'interaction') {
          throw error;
        }
      }
    }
  }
  if (source.kind === 'task' && typeof service.readPersistedTask === 'function') {
    const persisted = await service.readPersistedTask(sessionId, input.agentId, source.id, input.signal);
    if (persisted !== undefined) {
      input.signal?.throwIfAborted();
      return readContentSegment(persisted, input.ref, input.range, input.agentId, pageBytes);
    }
  }
  if (authoritativeMismatch !== undefined) throw authoritativeMismatch;
  const entity = await readSessionViewCanonicalEntity(service, sessionId, input);
  return entity === undefined ? undefined : readContentSegment(await planReadableEntity(service, sessionId, input.agentId, entity, input.ref, input.signal), input.ref, input.range, input.agentId, pageBytes);
}

const PLAN_ENTRY_FIELDS = new Set(['plan', 'path', 'options', 'review', 'source', 'tool_call_id', 'turn_id']);

async function planReadableEntity(service: TranscriptService, sessionId: string, agentId: string, entity: object, ref: ContentRef, signal?: AbortSignal): Promise<object> {
  const head = ref.path[0];
  if (ref.source.kind !== 'frame' || typeof head !== 'string' || !PLAN_ENTRY_FIELDS.has(head)) return entity;
  const frame = entity as Partial<ToolCallFrame>;
  if (frame.kind !== 'tool' || frame.name !== 'ExitPlanMode' || typeof frame.toolCallId !== 'string') return entity;
  const interactions = await readPlanInteractions(service, sessionId, agentId, signal);
  const turnId = ref.source.turnId ?? '';
  const preferred = projectPlanFrame(turnId, frame as ToolCallFrame, interactions);
  const fallback = interactions.length === 0 ? undefined : projectPlanFrame(turnId, frame as ToolCallFrame, []);
  const matched = [preferred, fallback].find((info) => info !== undefined && contentRevision(planField(info, ref.path)) === ref.revision);
  return matched ?? entity;
}

function planField(info: object, path: ContentRef['path']): unknown {
  let current: unknown = info;
  for (const key of path) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string | number, unknown>)[key];
  }
  return current;
}

function liveInteractions(service: TranscriptService, sessionId: string, agentId: string): TranscriptInteraction[] {
  const values = service.forSessionLive(sessionId, { tailFirst: true })?.getAgent(agentId)?.getInteractions();
  return values === undefined ? [] : [...values.values()];
}

export async function readPlanInteractions(service: TranscriptService, sessionId: string, agentId: string, signal?: AbortSignal): Promise<readonly TranscriptInteraction[]> {
  signal?.throwIfAborted();
  const live = liveInteractions(service, sessionId, agentId);
  if (live.length > 0) return live;
  try {
    const snapshot = await service.readColdPageSnapshot(sessionId, agentId, (source) => ({
      ...source, items: [], tasks: [], prompts: [], todos: [], attachments: [],
    }), signal);
    return snapshot?.interactions ?? [];
  } catch (error) {
    if (signal?.aborted) throw error;
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return [];
    throw error;
  }
}

function residentTimelineEntity(service: TranscriptService, sessionId: string, agentId: string, source: ContentRef['source']): object | undefined {
  if (typeof service.forSessionLive !== 'function') return undefined;
  const store = service.forSessionLive(sessionId, { tailFirst: true });
  if (store === undefined) return undefined;
  if (source.kind === 'roster') {
    return typeof store.agents === 'function' ? store.agents().find((entry) => entry.agentId === source.id) : undefined;
  }
  const agent = typeof store.getAgent === 'function' ? store.getAgent(agentId) : undefined;
  if (agent === undefined) return undefined;
  switch (source.kind) {
    case 'turn': {
      const turn = agent.getTurn(source.id);
      return turn === undefined || turn.stepsPartial === true || isOrphanTurn(turn) ? undefined : turn;
    }
    case 'frame': {
      const turn = agent.getTurn(source.turnId ?? '');
      return turn?.steps.find((step) => step.stepId === source.stepId)?.frames.find((frame) => frame.frameId === source.id);
    }
    case 'task': return typeof agent.getTask === 'function' ? agent.getTask(source.id) : undefined;
    case 'attachment': return typeof agent.getAttachment === 'function' ? agent.getAttachment(source.id) : undefined;
    case 'prompt': return typeof agent.getPrompt === 'function' ? agent.getPrompt(source.id) : undefined;
    case 'interaction': return typeof agent.getInteractions === 'function' ? agent.getInteractions().get(source.id) : undefined;
    case 'todo': return typeof agent.getTodo === 'function' ? agent.getTodo(source.id) : undefined;
    case 'meta': return typeof agent.getMeta === 'function' ? agent.getMeta() : undefined;
    case 'marker': return typeof agent.getItems === 'function' ? agent.getItems().find((item) => item.kind === 'marker' && item.markerId === source.id) : undefined;
    default: return undefined;
  }
}

function mergeTaskMetadata(persisted: TranscriptTask, resident: TranscriptTask): TranscriptTask {
  return {
    ...persisted,
    ...Object.fromEntries(Object.entries(resident).filter(([, value]) => value !== undefined)),
    startedAt: persisted.startedAt ?? resident.startedAt,
    outputTail: resident.outputTail.length > 0 ? resident.outputTail : persisted.outputTail,
    resultSummary: resident.resultSummary !== undefined && resident.resultSummary.length > 0
      ? resident.resultSummary
      : (persisted.resultSummary ?? resident.resultSummary),
  } as TranscriptTask;
}

function mergeColdAndLiveTodos(
  coldTodos: readonly TranscriptTodo[],
  liveTodos: readonly TranscriptTodo[],
): TranscriptTodo[] {
  const merged = new Map<string, TranscriptTodo>();
  for (const todo of coldTodos) merged.set(todo.todoId, todo);
  for (const live of liveTodos) {
    const cold = merged.get(live.todoId);
    if (cold === undefined || live.todoId !== 'todo') {
      merged.set(live.todoId, live);
      continue;
    }
    const liveNewer = live.updatedAt !== undefined && cold.updatedAt !== undefined
      ? live.updatedAt >= cold.updatedAt
      : live.updatedAt !== undefined || live.items.length > 0;
    const liveNotesNewer = live.notesMeta !== undefined && (cold.notesMeta === undefined || live.notesMeta.rev >= cold.notesMeta.rev);
    merged.set(live.todoId, {
      ...(liveNewer ? cold : live),
      ...(liveNewer ? live : cold),
      items: liveNewer ? live.items : cold.items,
      notes: liveNotesNewer ? live.notes : (cold.notes ?? live.notes),
      notesMeta: liveNotesNewer ? live.notesMeta : (cold.notesMeta ?? live.notesMeta),
      notesStatus: liveNotesNewer ? live.notesStatus : (cold.notesStatus ?? live.notesStatus),
      updatedAt: liveNewer ? live.updatedAt : cold.updatedAt,
    });
  }
  return [...merged.values()];
}

export async function readSessionViewCanonicalEntity(
  service: TranscriptService, sessionId: string,
  input: { readonly agentId: string; readonly ref: Pick<ContentRef, 'source'>; readonly signal?: AbortSignal },
): Promise<object | undefined> {
  input.signal?.throwIfAborted();
  const source = input.ref.source;
  if (source.kind === 'turn' || source.kind === 'frame') {
    return service.readCanonicalEntity(sessionId, input.agentId, source, input.signal);
  }
  if (source.kind === 'roster') {
    const liveStore = service.forSessionLive(sessionId, { tailFirst: true });
    const roster = liveStore !== undefined && typeof liveStore.agents === 'function'
      ? liveStore.agents()
      : await service.readColdRoster(sessionId, input.signal);
    input.signal?.throwIfAborted();
    return roster?.find((agent) => agent.agentId === source.id);
  }
  if (source.kind === 'todo' && typeof service.readColdTodos === 'function') {
    const store = service.forSessionLive(sessionId, { tailFirst: true });
    if (store === undefined) {
      const cold = await service.readColdTodos(sessionId, input.agentId, input.signal);
      input.signal?.throwIfAborted();
      return cold?.todos.find((todo) => todo.todoId === source.id);
    }
    const transcript = await service.ensureAgentHistory(sessionId, input.agentId, { tailFirst: true, signal: input.signal });
    if (transcript === undefined) return undefined;
    if (!transcript.hasMoreOlder) {
      const found = transcript.getTodo(source.id);
      if (found !== undefined) return found;
    }
    const cold = await service.readColdTodos(sessionId, input.agentId, input.signal);
    input.signal?.throwIfAborted();
    const todos = cold === undefined ? [...transcript.getTodos().values()] : mergeColdAndLiveTodos(cold.todos, [...transcript.getTodos().values()]);
    return todos.find((todo) => todo.todoId === source.id);
  }
  const store = service.forSessionLive(sessionId, { tailFirst: true });
  const transcript = store === undefined ? undefined : await service.ensureAgentHistory(sessionId, input.agentId, { tailFirst: true, signal: input.signal });
  if (source.kind === 'task') {
    const liveTask = transcript?.getTask(source.id);
    if (liveTask !== undefined && transcript?.hasMoreOlder !== true) return liveTask;
    const windowTask = (liveTask === undefined || transcript?.hasMoreOlder === true) && typeof service.readColdWindowEntity === 'function'
      ? await service.readColdWindowEntity(sessionId, input.agentId, source, input.signal) as TranscriptTask | undefined
      : undefined;
    const persisted = typeof service.readPersistedTask === 'function'
      ? await service.readPersistedTask(sessionId, input.agentId, source.id, input.signal)
      : undefined;
    const baseResident = liveTask ?? windowTask;
    if (persisted !== undefined) {
      return baseResident === undefined ? persisted : mergeTaskMetadata(persisted, baseResident);
    }
    if (baseResident !== undefined) return baseResident;
  } else if (transcript !== undefined) {
    const resident = selectTranscriptEntity(service, sessionId, transcript, source);
    if (resident !== undefined) return resident;
  } else if (typeof service.readColdWindowEntity === 'function') {
    const cached = await service.readColdWindowEntity(sessionId, input.agentId, source, input.signal);
    if (cached !== undefined) return cached;
  }
  const snapshot = transcript?.hasMoreOlder && source.kind === 'task'
    ? await service.readFullAgentSnapshot(sessionId, input.agentId, transcript, input.signal)
    : transcript !== undefined
      ? transcript.snapshot()
      : await service.readColdSnapshot(sessionId, input.agentId, undefined, input.signal);
  if (snapshot === undefined) return undefined;
  const select = (value: typeof snapshot): object | undefined => {
    switch (source.kind) {
      case 'turn': return value.items.find((item) => item.kind === 'turn' && item.turnId === source.id);
      case 'marker': return value.items.find((item) => item.kind === 'marker' && item.markerId === source.id);
      case 'frame': {
        const turn = value.items.find((item) => item.kind === 'turn' && item.turnId === source.turnId);
        return turn?.kind === 'turn' ? turn.steps.find((step) => step.stepId === source.stepId)?.frames.find((frame) => frame.frameId === source.id) : undefined;
      }
      case 'task': return value.tasks.find((task) => task.taskId === source.id);
      case 'attachment': return value.attachments.find((attachment) => attachment.attachmentId === source.id);
      case 'prompt': return value.prompts.find((prompt) => prompt.promptId === source.id);
      case 'interaction': return service.reconcileQuestionSnapshot(sessionId, value).interactions.find((interaction) => interaction.interactionId === source.id);
      case 'todo': return value.todos.find((todo) => todo.todoId === source.id);
      case 'meta': return value.meta;
      default: return undefined;
    }
  };
  let entity = select(snapshot);
  if (entity === undefined && transcript !== undefined) {
    const cold = await service.readColdSnapshot(sessionId, input.agentId, undefined, input.signal);
    if (cold !== undefined) entity = select(cold);
  }
  input.signal?.throwIfAborted();
  return entity;
}

function selectTranscriptEntity(
  service: TranscriptService,
  sessionId: string,
  transcript: AgentTranscript,
  source: ContentRef['source'],
): object | undefined {
  switch (source.kind) {
    case 'task': return transcript.getTask(source.id);
    case 'attachment': return transcript.getAttachment(source.id);
    case 'prompt': return transcript.getPrompt(source.id);
    case 'interaction': return service.reconcileQuestionSnapshot(sessionId, transcript.snapshot()).interactions.find((interaction) => interaction.interactionId === source.id);
    case 'todo': return transcript.getTodo(source.id);
    case 'meta': return transcript.getMeta();
    case 'marker': return transcript.getItems().find((item) => item.kind === 'marker' && item.markerId === source.id);
    default: return undefined;
  }
}

export const TRANSCRIPT_PAGE_TIMEOUT_MS = 5_000;

class TranscriptPageSliceExpiredError extends Error {
  constructor() {
    super('History page timed out. Retry to continue.');
    this.name = 'TranscriptPageSliceExpiredError';
  }
}

export async function readSessionViewTranscriptPage(
  service: TranscriptService,
  sessionId: string,
  input: Parameters<typeof readSessionViewTranscriptPageRaw>[2],
): Promise<TranscriptResponse | undefined> {
  input.signal?.throwIfAborted();
  const deadline = new AbortController();
  const signal = input.signal === undefined ? deadline.signal : AbortSignal.any([input.signal, deadline.signal]);
  const timer = setTimeout(() => { deadline.abort(new TranscriptPageSliceExpiredError()); }, TRANSCRIPT_PAGE_TIMEOUT_MS);
  try {
    return await abortable(readSessionViewTranscriptPageWithinBudget(service, sessionId, { ...input, signal }), signal);
  } catch (error) {
    if (input.signal?.aborted === true || !(error instanceof TranscriptPageSliceExpiredError)) throw error;
    const anchor = requestedAnchor(input);
    if (input.pageSize === 1 || anchor === undefined) throw new CanonicalEntityPreparingError();
    const parsed = decodePageCursor(input.beforeItem, input.agentId);
    const source: TranscriptRead['source'] = parsed?.source ?? (service.forSessionLive(sessionId, { tailFirst: true }) === undefined ? 'cold' : 'derived');
    const cursor = source === 'cold' ? { seq: 0, epoch: `cold:${sessionId}:${input.agentId}` }
      : typeof service.getTranscriptCursor === 'function' ? service.getTranscriptCursor(sessionId, input.agentId) : undefined;
    return {
      session_id: sessionId, agent_id: input.agentId, items: [], has_more: true,
      tasks: [], interactions: [], attachments: [], todos: [], prompts: [], meta: {}, agents: [], pending_interactions: [],
      coverage: { kind: 'unknown', hasMoreOlder: true },
      read: { source, readiness: 'preparing' },
      next_cursor: encodePageCursor(anchor, input.agentId, source, cursor?.epoch, parsed?.seekTurn, parsed?.beforeTurn ?? input.beforeTurn, parsed?.refreshedTurn, parsed?.orphanTurn),
    };
  } finally { clearTimeout(timer); }
}

async function readSessionViewTranscriptPageWithinBudget(
  ...args: Parameters<typeof readSessionViewTranscriptPageRaw>
): Promise<TranscriptResponse | undefined> {
  try {
    const response = await readSessionViewTranscriptPageRaw(...args);
    if (response === undefined) return undefined;
    const forward = args[2].afterTurn !== undefined || args[2].afterItem !== undefined;
    const bounded = boundedTranscriptResponse(response, forward ? 'head' : 'tail', forward || args[2].pageSize === 1 ? 64 * 1024 : HISTORY_PAGE_BYTES);
    const aligned = forward ? bounded : await alignSingleTailTurn(args[0], args[1], args[2], bounded);
    const responseCursor = decodePageCursor(response.next_cursor, response.agent_id);
    const refreshedTurn = responseCursor?.refreshedTurn;
    const alignedAnchor = looseAnchor(aligned.next_cursor, response.agent_id);
    const anchor = !forward && refreshedTurn !== undefined && responseCursor?.anchor !== undefined
      ? responseCursor.anchor : alignedAnchor;
    const seekTurn = anchor === undefined ? undefined : seekTurnForAnchor(response.items, anchor)
      ?? cursorSeekTurn(args[2].beforeItem ?? args[2].afterItem, response.agent_id);
    let beforeTurn = forward ? undefined : responseCursor?.beforeTurn ?? cursorBeforeTurn(args[2].beforeItem, response.agent_id);
    if (!forward) for (const item of aligned.items) {
      if (item.kind === 'turn' && /^t\d+$/.test(item.turnId) && (beforeTurn === undefined || compareTurnIds(item.turnId, beforeTurn) < 0)) beforeTurn = item.turnId;
    }
    const orphan = aligned.items.find(isOrphanTurn);
    const pendingOrphan = decodePageCursor(args[2].beforeItem, response.agent_id)?.orphanTurn;
    const orphanTurn = refreshedTurn === undefined
      ? orphan?.turnId ?? (pendingOrphan !== undefined && (aligned.items.length === 0 || aligned.items.every(item => item.kind !== 'turn') || anchor === `turn:${pendingOrphan}`) ? pendingOrphan : undefined)
      : undefined;
    return { ...aligned, next_cursor: anchor === undefined || response.read === undefined ? aligned.next_cursor
      : encodePageCursor(anchor, response.agent_id, response.read.source, response.cursor?.epoch, seekTurn, beforeTurn, refreshedTurn, orphanTurn) };
  } catch (error) {
    if (!(error instanceof TranscriptSourceChangedError)) throw error;
    return {
      session_id: args[1], agent_id: args[2].agentId, items: [], has_more: true,
      tasks: [], interactions: [], attachments: [], todos: [], prompts: [], meta: {}, agents: [], pending_interactions: [],
      coverage: { kind: 'unknown', hasMoreOlder: true }, read: staleRead(error.source, error.reason),
    };
  }
}

async function alignSingleTailTurn(
  service: TranscriptService,
  sessionId: string,
  input: { readonly agentId: string; readonly beforeTurn?: string; readonly beforeItem?: string; readonly pageSize?: number; readonly signal?: AbortSignal },
  response: TranscriptResponse,
): Promise<TranscriptResponse> {
  if (input.pageSize !== 1 || typeof service.readCanonicalEntity !== 'function') return response;
  const items: TranscriptResponse['items'] = [];
  let replaced = false;
  for (const item of response.items) {
    if (item.kind !== 'turn' || (item.stepsPartial !== true && !item.contentRefs?.some(ref => ref.path[0] === 'steps') && !isOrphanTurn(item))) {
      items.push(item);
      continue;
    }
    let entity: object | undefined;
    try {
      entity = await service.readCanonicalEntity(sessionId, input.agentId, { kind: 'turn', id: item.turnId }, input.signal);
    } catch (error) {
      if (item.stepsPartial === true || input.signal?.aborted === true || (error instanceof Error && error.name === 'AbortError')) throw error;
      items.push(item);
      continue;
    }
    const canonical = entity as TranscriptTurn | undefined;
    if (canonical?.kind !== 'turn' || !Array.isArray(canonical.steps) || (canonical.steps.length === 0 && item.steps.length > 0)) {
      items.push(item);
      continue;
    }
    items.push(rebindTurnContentRefs(boundedEntity(canonical, { kind: 'turn', id: item.turnId }, undefined, input.agentId, 'tail')));
    replaced = true;
  }
  return replaced ? { ...response, items } : response;
}

export async function readSessionViewTranscriptDetail(
  ...args: Parameters<typeof readSessionViewTranscriptDetailRaw>
): ReturnType<typeof readSessionViewTranscriptDetailRaw> {
  const detail = await readSessionViewTranscriptDetailRaw(...args);
  if (detail === undefined) return undefined;
  if (detail.kind === 'tool') {
    const lookup = detail.lookup;
    return lookup.status !== 'found' ? detail : { ...detail, lookup: { ...lookup, frame: boundedEntity(lookup.frame, { kind: 'frame', id: lookup.frame.frameId, turnId: lookup.turnId, stepId: lookup.stepId }, undefined, detail.agent_id) } };
  }
  if (detail.kind === 'task') return { ...detail, task: boundedEntity(detail.task, { kind: 'task', id: detail.task.taskId }) };
  if (detail.kind === 'attachment') return { ...detail, attachment: boundedAttachment(detail.attachment, detail.agent_id) };
  return { ...detail, prompt: boundedEntity(detail.prompt, { kind: 'prompt', id: detail.prompt.promptId }) };
}

export function sessionViewSnapshotHistoryCursor(snapshot: AgentTranscriptSnapshot, agentId: string,
  source: TranscriptRead['source'], epoch?: string): string | undefined {
  const first = snapshot.items[0];
  if (first === undefined && snapshot.hasMoreOlder === true) return encodePageCursor('tail', agentId, source, epoch);
  const cursor = snapshot.olderCursor ?? (snapshot.hasMoreOlder === true && first !== undefined ? wireHistoryAnchor(itemKey(first)) : undefined);
  if (cursor === undefined || first?.kind !== 'turn' || first.origin.kind !== 'other' ||
      first.message !== undefined || first.promptId !== undefined) return cursor;
  return encodePageCursor(itemKey(first), agentId, source, epoch, undefined, first.turnId, undefined, first.turnId);
}

/** Reconstruct a tail-fresh transcript and its atomically paired live cursor when durable residency trimming evicted newer tail turns. */
export async function resolveFreshTailResetBaseline(
  service: TranscriptService,
  sessionId: string,
  agentId: string,
  transcript: AgentTranscript,
  signal?: AbortSignal,
): Promise<{ readonly transcript: AgentTranscript; readonly cursor: TranscriptCursor }> {
  if (!transcript.hasEvictedTail || typeof service.readColdPageSnapshot !== 'function') {
    return { transcript, cursor: service.getTranscriptCursor(sessionId, agentId) };
  }
  let source: AgentTranscriptSnapshot | undefined;
  let cursor = service.getTranscriptCursor(sessionId, agentId);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const cursorBefore = service.getTranscriptCursor(sessionId, agentId);
    source = await service.readColdPageSnapshot(
      sessionId,
      agentId,
      (snapshot) => boundedTranscriptPageSource(snapshot, agentId, 'tail'),
      signal,
      false,
      undefined,
      false,
      true,
    );
    signal?.throwIfAborted();
    cursor = service.getTranscriptCursor(sessionId, agentId);
    if (!transcript.hasEvictedTail) {
      return { transcript, cursor };
    }
    if (cursor.epoch === cursorBefore.epoch) break;
  }
  if (source === undefined) return { transcript, cursor };
  const live = transcript.snapshot();
  let minColdOrdinal = Number.POSITIVE_INFINITY;
  let maxColdOrdinal = -1;
  for (const item of source.items) {
    if (item.kind === 'turn') {
      if (item.ordinal < minColdOrdinal) minColdOrdinal = item.ordinal;
      if (item.ordinal > maxColdOrdinal) maxColdOrdinal = item.ordinal;
    }
  }
  const liveTurnsById = new Map<string, TranscriptTurn>();
  const liveNonTurnsByKey = new Map<string, TranscriptItem>();
  let hasOlderResidentTurn = false;
  for (const item of live.items) {
    if (item.kind === 'turn') {
      liveTurnsById.set(item.turnId, item);
      if (item.ordinal < minColdOrdinal) hasOlderResidentTurn = true;
    }
  }
  const liveTaskOwnerOrdinalById = new Map<string, number>();
  for (const task of live.tasks) {
    if (task.ownerTurnId !== undefined) liveTaskOwnerOrdinalById.set(task.taskId, task.ownerTurnId);
  }
  const coldItemKeys = new Set<string>(source.items.map((item) => itemKey(item)));
  const coldTurnIds = new Set<string>(
    source.items.filter((item): item is TranscriptTurn => item.kind === 'turn').map((turn) => turn.turnId),
  );
  const coldTurnIdByOrdinal = new Map<number, string>();
  for (const item of source.items) {
    if (item.kind === 'turn') coldTurnIdByOrdinal.set(item.ordinal, item.turnId);
  }
  const liveNonTurnsAfterTurn = new Map<string, TranscriptItem[]>();
  const trailingLiveItems: TranscriptItem[] = [];
  let lastAnchorTurnId: string | undefined;
  let inTailRegion = !hasOlderResidentTurn;
  for (const item of live.items) {
    if (item.kind === 'turn') {
      if (coldTurnIds.has(item.turnId)) {
        lastAnchorTurnId = item.turnId;
        inTailRegion = true;
      } else if (item.ordinal > maxColdOrdinal || item.state === 'running') {
        lastAnchorTurnId = undefined;
        inTailRegion = true;
        trailingLiveItems.push(item);
      } else if (item.ordinal >= minColdOrdinal) {
        inTailRegion = true;
      }
    } else {
      const key = itemKey(item);
      if (coldItemKeys.has(key)) {
        liveNonTurnsByKey.set(key, item);
        continue;
      }
      const ownerOrdinal = item.kind === 'taskref' ? liveTaskOwnerOrdinalById.get(item.taskId) : undefined;
      const ownerTurnId = ownerOrdinal !== undefined ? coldTurnIdByOrdinal.get(ownerOrdinal) : undefined;
      if (ownerTurnId !== undefined) {
        const bucket = liveNonTurnsAfterTurn.get(ownerTurnId) ?? [];
        bucket.push(item);
        liveNonTurnsAfterTurn.set(ownerTurnId, bucket);
      } else if (lastAnchorTurnId !== undefined) {
        const bucket = liveNonTurnsAfterTurn.get(lastAnchorTurnId) ?? [];
        bucket.push(item);
        liveNonTurnsAfterTurn.set(lastAnchorTurnId, bucket);
      } else if (inTailRegion) {
        trailingLiveItems.push(item);
      }
    }
  }
  const mergedItems: TranscriptItem[] = [];
  const seenItemKeys = new Set<string>();
  for (const item of source.items) {
    if (item.kind === 'turn') {
      const chosen = liveTurnsById.get(item.turnId) ?? item;
      mergedItems.push(chosen);
      seenItemKeys.add(itemKey(chosen));
      const attached = liveNonTurnsAfterTurn.get(chosen.turnId);
      if (attached !== undefined) {
        for (const extra of attached) {
          const extraKey = itemKey(extra);
          if (!seenItemKeys.has(extraKey)) {
            mergedItems.push(extra);
            seenItemKeys.add(extraKey);
          }
        }
      }
    } else {
      const key = itemKey(item);
      if (!seenItemKeys.has(key)) {
        mergedItems.push(liveNonTurnsByKey.get(key) ?? item);
        seenItemKeys.add(key);
      }
    }
  }
  for (const item of trailingLiveItems) {
    const key = itemKey(item);
    if (!seenItemKeys.has(key)) {
      mergedItems.push(item);
      seenItemKeys.add(key);
    }
  }
  const mergeById = <T>(coldList: readonly T[], liveList: readonly T[], keyOf: (entry: T) => string): T[] => {
    const map = new Map<string, T>();
    for (const entry of coldList) map.set(keyOf(entry), entry);
    for (const entry of liveList) map.set(keyOf(entry), entry);
    return [...map.values()];
  };
  const verified = source.toolCallCountKnown === true;
  const baseSnapshot: AgentTranscriptSnapshot = {
    ...source,
    items: mergedItems,
    tasks: mergeById(source.tasks, live.tasks, (entry) => entry.taskId),
    interactions: mergeById(source.interactions, live.interactions, (entry) => entry.interactionId),
    attachments: mergeById(source.attachments, live.attachments, (entry) => entry.attachmentId),
    todos: mergeById(source.todos, live.todos, (entry) => entry.todoId),
    prompts: mergeById(source.prompts, live.prompts, (entry) => entry.promptId),
    meta: {
      ...source.meta,
      ...live.meta,
      agent: source.meta.agent !== undefined || live.meta.agent !== undefined
        ? { ...source.meta.agent, ...live.meta.agent }
        : undefined,
    },
    hasMoreOlder: verified ? (source.hasMoreOlder ?? transcript.hasMoreOlder) : true,
  };
  const reconciled = typeof service.reconcileQuestionSnapshot === 'function'
    ? service.reconcileQuestionSnapshot(sessionId, baseSnapshot)
    : baseSnapshot;
  const fresh = new AgentTranscript(agentId);
  fresh.apply([{ op: 'reset', agentId, snapshot: reconciled }]);
  return { transcript: fresh, cursor };
}

/** Reconstruct a tail-fresh transcript when durable residency trimming evicted the newest tail turns. */
export async function resolveFreshTailTranscript(
  service: TranscriptService,
  sessionId: string,
  agentId: string,
  transcript: AgentTranscript,
  signal?: AbortSignal,
): Promise<AgentTranscript> {
  return (await resolveFreshTailResetBaseline(service, sessionId, agentId, transcript, signal)).transcript;
}

export async function readColdSessionViewBaseline(
  service: TranscriptService,
  sessionId: string,
  agentId: string,
  grade: Exclude<TranscriptGrade, 'off'>,
  signal: AbortSignal,
): Promise<TranscriptResetEvent | undefined> {
  const source = await service.readColdPageSnapshot(sessionId, agentId,
    (snapshot) => boundedTranscriptPageSource(snapshot, agentId, 'tail'), signal, false, undefined, false, true);
  if (source === undefined) return undefined;
  signal.throwIfAborted();
  const transcript = new AgentTranscript(agentId);
  const verified = source.toolCallCountKnown === true;
  transcript.apply([{ op: 'reset', agentId, snapshot: service.reconcileQuestionSnapshot(sessionId,
    verified ? source : { ...source, hasMoreOlder: true }) }]);
  const snapshot = boundedTranscriptSnapshot(redactSnapshotForGrade(grade, transcript.snapshot({ tailTurns: 20 })), agentId);
  const coverage = coverageForItems(snapshot.items, snapshot.hasMoreOlder ?? false, verified);
  const cursor = { seq: 0, epoch: `cold:${sessionId}:${agentId}` };
  return {
    type: 'transcript.reset', session_id: sessionId, agent_id: agentId,
    snapshot: { ...snapshot, olderCursor: sessionViewSnapshotHistoryCursor(snapshot, agentId, 'cold', cursor.epoch) }, grade, cursor, coverage,
    read: readFor('cold', coverage, cursor),
  };
}

export class TranscriptDetailCursorError extends Error {
  constructor() {
    super('invalid transcript detail cursor');
    this.name = 'TranscriptDetailCursorError';
  }
}

class TranscriptSourceChangedError extends Error {
  constructor(readonly source: TranscriptRead['source'], readonly reason: 'source_changed' | 'stale_cursor' = 'source_changed') { super(reason); }
}

function staleRead(source: TranscriptRead['source'], reason: 'source_changed' | 'stale_cursor' = 'source_changed'): TranscriptRead {
  return { source, readiness: 'partial', reason, stale: { reason, retry: 'authoritative' } };
}

interface TranscriptDetailCursor {
  readonly v: 1 | 2;
  readonly agentId: string;
  readonly kind: TranscriptDetailListResponse['kind'];
  readonly after: string;
  readonly source?: TranscriptRead['source'];
}

function encodeTranscriptDetailCursor(cursor: TranscriptDetailCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeTranscriptDetailCursor(
  encoded: string,
  agentId: string,
  kind: TranscriptDetailCursor['kind'],
): TranscriptDetailCursor {
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Partial<TranscriptDetailCursor>;
    if (
      (parsed.v !== 1 && parsed.v !== 2) ||
      parsed.agentId !== agentId ||
      parsed.kind !== kind ||
      typeof parsed.after !== 'string' ||
      parsed.after.length === 0 ||
      (parsed.v === 2 && !isTranscriptSource(parsed.source))
    ) throw new Error('invalid cursor');
    return parsed as TranscriptDetailCursor;
  } catch {
    throw new TranscriptDetailCursorError();
  }
}

async function readSessionViewTranscriptPageRaw(
  transcriptService: TranscriptService,
  sessionId: string,
  input: {
    readonly agentId: string;
    readonly beforeTurn?: string;
    readonly beforeItem?: string;
    readonly afterTurn?: string;
    readonly afterItem?: string;
    readonly pageSize?: number;
    readonly signal?: AbortSignal;
  },
): Promise<TranscriptResponse | undefined> {
  const pageQueryInput = { agentId: input.agentId, beforeTurn: input.beforeTurn, beforeItem: input.beforeItem, afterTurn: input.afterTurn, afterItem: input.afterItem, pageSize: input.pageSize ?? 20 };
  const anchored = input.beforeTurn !== undefined || input.beforeItem !== undefined || input.afterTurn !== undefined || input.afterItem !== undefined;
  const singleBeforeTurn = input.beforeTurn !== undefined && input.pageSize === 1;
  const sourceDirection: 'head' | 'tail' = input.afterTurn !== undefined || input.afterItem !== undefined || (anchored && !singleBeforeTurn) ? 'head' : 'tail';
  const tailFirst = true;
  const store = transcriptService.forSessionLive(sessionId, { tailFirst });
  if (store !== undefined) {
    const rawTranscript = await transcriptService.ensureAgentHistory(sessionId, input.agentId, { tailFirst, signal: input.signal });
    if (rawTranscript === undefined) return undefined;
    const transcript = !anchored && rawTranscript.hasEvictedTail
      ? await resolveFreshTailTranscript(transcriptService, sessionId, input.agentId, rawTranscript, input.signal)
      : rawTranscript;
    const liveVerified = transcriptService.isTranscriptLiveCoverageVerified(sessionId, input.agentId);
    if (!liveVerified) void transcriptService.verifyTranscriptLiveCoverage(sessionId, input.agentId).catch(() => {});
    const liveItems = transcript.getItems();
    const firstResidentTurn = liveItems.find(item => item.kind === 'turn');
    const singleBeforeInResident = !rawTranscript.hasEvictedTail && singleBeforeTurn && input.beforeItem === undefined &&
      firstResidentTurn?.kind === 'turn' && compareTurnIds(input.beforeTurn!, firstResidentTurn.turnId) > 0 &&
      liveItems.some(item => item.kind === 'turn' && item.turnId === input.beforeTurn);
    if ((transcript.hasMoreOlder || rawTranscript.hasEvictedTail) && ((anchored && !singleBeforeInResident) || firstResidentTurn === undefined)) {
      const loaded = await readColdTranscriptPage(transcriptService, sessionId, input, sourceDirection, 'derived');
      if (loaded === undefined) return undefined;
      const query = loaded.query;
      const loadedStrictlyOlderThanResident =
        anchored &&
        query.afterItem === undefined &&
        query.afterTurn === undefined &&
        query.refreshTurn === undefined &&
        firstResidentTurn?.kind === 'turn' &&
        loaded.page.items.length > 0 &&
        loaded.page.items.every((item) =>
          item.kind === 'turn'
            ? compareTurnIds(item.turnId, firstResidentTurn.turnId) < 0
            : !liveItems.some((liveItem) => itemKey(liveItem) === itemKey(item)),
        );
      const skipFullMerge = !anchored || loaded.preparing || loadedStrictlyOlderThanResident || (loaded.page.items.length === 0 && loaded.snapshot.hasMoreOlder === true && typeof transcriptService.coldWindowBoundary === 'function');
      const cold = skipFullMerge ? loaded.snapshot : await transcriptService.readFullAgentSnapshot(sessionId, input.agentId, transcript, input.signal,
        (source) => boundedTranscriptPageSource(source, input.agentId, sourceDirection), query.beforeTurn, loaded.snapshot);
      if (cold === undefined) return undefined;
      const anchor = query.beforeItem;
      const exact = anchor !== undefined && cold.items.some((item) => historyAnchorMatches(itemKey(item), anchor));
      const turnId = !exact && anchor?.startsWith('turn:') === true ? anchor.slice(5) : undefined;
      const covered = turnId !== undefined && coldWindowCovers(cold.items, turnId);
      const anchorState = loaded.preparing ? 'pending' : typeof transcriptService.anchorReadState === 'function' ? transcriptService.anchorReadState(cold) : undefined;
      let page: ReturnType<typeof paginateTurns>;
      try {
        page = loaded.preparing || loadedStrictlyOlderThanResident || query.refreshTurn !== undefined ? loaded.page : paginateTurns(cold.items, covered ? { ...query, beforeTurn: turnId, beforeItem: undefined } : query);
      } catch (error) {
        if (!(error instanceof TranscriptDetailCursorError)) throw error;
        if (anchorState !== 'pending' && decodePageCursor(input.beforeItem, input.agentId) !== undefined) throw new TranscriptSourceChangedError('derived', 'stale_cursor');
        if (loaded.snapshot.hasMoreOlder !== true && cold.hasMoreOlder !== true) throw error;
        page = { items: [], hasMore: true };
      }
      if (!loaded.preparing) {
        page = trimLeadingSplitOrphanTurn(page, query, anchored, cold.hasMoreOlder === true || loaded.snapshot.hasMoreOlder === true);
      }
      if (query.refreshTurn !== undefined) {
        const refreshed = cold.items.find(item => item.kind === 'turn' && item.turnId === query.refreshTurn);
        if (refreshed !== undefined) page = { items: [refreshed], hasMore: page.hasMore };
      }
      const hasMore = page.hasMore || cold.hasMoreOlder === true || anchorState === 'continues' || anchorState === 'pending';
      const verified = liveVerified && transcriptService.isTranscriptLiveCoverageVerified(sessionId, input.agentId) &&
        cold.toolCallCountKnown === true;
      const cursor = transcriptService.getTranscriptCursor(sessionId, input.agentId);
      const coverage = coverageForItems(page.items, hasMore, verified);
      const emptyContinuation = page.items.length === 0 && hasMore;
      const anchorCursor = emptyContinuation ? requestedAnchor({ ...input, ...query }) ?? 'tail' : undefined;
      const requested = query.beforeItem ?? looseAnchor(input.beforeItem, input.agentId);
      const refreshedAnchor = page.items.length === 0 ? undefined
        : query.refreshTurn !== undefined && requested !== undefined && requested !== `turn:${query.refreshTurn}`
          ? requested : itemKey(page.items[0]!);
      return {
        session_id: sessionId, agent_id: input.agentId,
        items: page.items, has_more: hasMore, tool_call_count: verified ? cold.toolCallCount : undefined,
        tasks: cold.tasks, interactions: [...transcript.getInteractions().values()], attachments: cold.attachments,
        todos: cold.todos, prompts: cold.prompts, meta: cold.meta, agents: store.agents(),
        pending_interactions: transcript.listPendingInteractions(), cursor, coverage,
        read: anchorState === 'pending' ? { source: 'derived', readiness: 'preparing' }
          : emptyContinuation ? { ...readFor('derived', coverage, cursor), readiness: 'partial', reason: 'budget' }
          : readFor('derived', coverage, cursor),
        next_cursor: hasMore && refreshedAnchor !== undefined ? encodePageCursor(refreshedAnchor, input.agentId, 'derived', cursor?.epoch, undefined, query.consumedBeforeTurn, query.refreshTurn)
          : anchorCursor,
      } as unknown as TranscriptResponse;
    }
    const pageSource: TranscriptRead['source'] = transcript.hasMoreOlder && singleBeforeInResident ? 'derived' : 'live';
    const snapshot = transcript.snapshot();
    const page = paginateTurns(liveItems, pageQueryFor(pageQueryInput, pageSource));
    const verified = liveVerified && transcriptService.isTranscriptLiveCoverageVerified(sessionId, input.agentId) &&
      snapshot.toolCallCountKnown === true;
    const cursor = transcriptService.getTranscriptCursor(sessionId, input.agentId);
    const hasMore = page.hasMore || transcript.hasMoreOlder;
    const coverage = coverageForItems(page.items, hasMore, verified);
    return {
      session_id: sessionId, agent_id: input.agentId,
      items: page.items, has_more: hasMore, tool_call_count: verified ? snapshot.toolCallCount : undefined,
      tasks: [...transcript.getTasks().values()],
      interactions: [...transcript.getInteractions().values()],
      attachments: [...transcript.getAttachments().values()],
      todos: [...transcript.getTodos().values()],
      prompts: [...transcript.getPrompts().values()],
      meta: transcript.getMeta(), agents: store.agents(),
      pending_interactions: transcript.listPendingInteractions(), cursor, coverage,
      read: readFor(pageSource, coverage, cursor),
      next_cursor: hasMore && page.items.length > 0 ? encodePageCursor(itemKey(page.items[0]!), input.agentId, pageSource, cursor?.epoch) : undefined,
    } as unknown as TranscriptResponse;
  }
  const loaded = await readColdTranscriptPage(transcriptService, sessionId, input, sourceDirection);
  if (loaded === undefined) return undefined;
  const snapshot = loaded.snapshot;
  const page = loaded.page;
  const anchorState = loaded.preparing ? 'pending' : typeof transcriptService.anchorReadState === 'function' ? transcriptService.anchorReadState(snapshot) : undefined;
  const truncated = anchorState !== undefined ? anchorState === 'continues' || anchorState === 'pending'
    : !page.hasMore && typeof transcriptService.coldHistoryTruncated === 'function'
      ? await transcriptService.coldHistoryTruncated(sessionId, input.agentId) : false;
  const hasMore = page.hasMore || truncated || snapshot.hasMoreOlder === true;
  const continuationAnchor = page.items.length === 0 && hasMore ? requestedAnchor({ ...input, ...loaded.query }) ?? 'tail' : undefined;
  const roster = (await transcriptService.readColdRoster(sessionId, input.signal)) ?? [];
  if (!roster.some((descriptor) => descriptor.agentId === input.agentId) &&
      (snapshot.items.length > 0 || snapshot.tasks.length > 0 || input.agentId === MAIN_AGENT_ID)) {
    roster.push({ agentId: input.agentId, type: input.agentId === MAIN_AGENT_ID ? 'main' : 'sub' });
  }
  const coverage = coverageForItems(page.items, hasMore, snapshot.toolCallCountKnown === true);
  const cursor = { seq: 0, epoch: `cold:${sessionId}:${input.agentId}` };
  const coldRead = anchorState === 'pending' ? { source: 'cold' as const, readiness: 'preparing' as const } : readFor('cold', coverage, cursor);
  const emptyContinuation = page.items.length === 0 && hasMore && anchorState !== 'pending';
  const requested = loaded.query.beforeItem ?? looseAnchor(input.beforeItem, input.agentId);
  const refreshedAnchor = page.items.length === 0 ? undefined
    : loaded.query.refreshTurn !== undefined && requested !== undefined && requested !== `turn:${loaded.query.refreshTurn}`
      ? requested : itemKey(page.items[0]!);
  return {
    session_id: sessionId, agent_id: input.agentId,
    items: page.items, has_more: hasMore, tool_call_count: snapshot.toolCallCount,
    tasks: snapshot.tasks, interactions: transcriptService.reconcileQuestionSnapshot(sessionId, snapshot).interactions, attachments: snapshot.attachments,
    todos: snapshot.todos, prompts: snapshot.prompts, meta: snapshot.meta, agents: roster,
    pending_interactions: [], cursor, coverage,
    read: emptyContinuation ? { ...coldRead, readiness: 'partial' as const, reason: 'budget' as const } : coldRead,
    next_cursor: hasMore && refreshedAnchor !== undefined ? encodePageCursor(refreshedAnchor, input.agentId, 'cold', cursor.epoch, undefined, loaded.query.consumedBeforeTurn, loaded.query.refreshTurn)
      : hasMore ? continuationAnchor : undefined,
  } as unknown as TranscriptResponse;
}

async function readSessionViewTranscriptDetailRaw(
  transcriptService: TranscriptService,
  sessionId: string,
  input: {
    readonly agentId: string;
    readonly kind: 'task' | 'attachment' | 'prompt' | 'tool';
    readonly id: string;
    readonly turnId?: string;
    readonly signal?: AbortSignal;
  },
): Promise<
  | {
      readonly session_id: string;
      readonly agent_id: string;
      readonly kind: 'task';
      readonly task: TranscriptTask;
      readonly read?: TranscriptRead;
    }
  | {
      readonly session_id: string;
      readonly agent_id: string;
      readonly kind: 'attachment';
      readonly attachment: TranscriptAttachment;
      readonly read?: TranscriptRead;
    }
  | {
      readonly session_id: string;
      readonly agent_id: string;
      readonly kind: 'prompt';
      readonly prompt: TranscriptPrompt;
      readonly read?: TranscriptRead;
    }
  | { readonly session_id: string; readonly agent_id: string; readonly kind: 'tool'; readonly lookup: Awaited<ReturnType<TranscriptService['lookupToolCall']>>; readonly read?: TranscriptRead }
  | undefined
> {
  if (input.kind === 'tool') {
    const lookup = await transcriptService.lookupToolCall(sessionId, input.agentId, input.id, input.signal, input.turnId);
    return {
      session_id: sessionId, agent_id: input.agentId, kind: 'tool', lookup,
      read: lookup.status === 'preparing'
        ? { source: 'derived', readiness: 'preparing' }
        : { source: transcriptService.forSessionLive(sessionId, { tailFirst: true }) === undefined ? 'cold' : 'live', readiness: 'ready' },
    };
  }
  const store = transcriptService.forSessionLive(sessionId, { tailFirst: true });
  let task: TranscriptTask | undefined;
  let attachment: TranscriptAttachment | undefined;
  let prompt: TranscriptPrompt | undefined;
  if (store !== undefined) {
    const transcript = await transcriptService.ensureAgentHistory(sessionId, input.agentId, { tailFirst: true, signal: input.signal });
    if (transcript === undefined) return undefined;
    if (input.kind === 'task') {
      task = transcript.getTask(input.id);
      if ((task === undefined || transcript.hasMoreOlder) && typeof transcriptService.readPersistedTask === 'function') {
        const persisted = await transcriptService.readPersistedTask(sessionId, input.agentId, input.id, input.signal);
        if (persisted !== undefined) task = task === undefined ? persisted : mergeTaskMetadata(persisted, task);
      }
      if (task === undefined && transcript.hasMoreOlder && typeof transcriptService.readColdWindowEntity === 'function') {
        task = await transcriptService.readColdWindowEntity(sessionId, input.agentId, { kind: 'task', id: input.id }, input.signal) as TranscriptTask | undefined;
      }
      if (task === undefined && transcript.hasMoreOlder) {
        const snapshot = await transcriptService.readFullAgentSnapshot(sessionId, input.agentId, transcript, input.signal);
        task = snapshot?.tasks.find((entry) => entry.taskId === input.id);
      }
    } else if (input.kind === 'attachment') {
      attachment = transcript.getAttachment(input.id);
      if (attachment === undefined && transcript.hasMoreOlder) {
        const cached = typeof transcriptService.readColdWindowEntity === 'function'
          ? await transcriptService.readColdWindowEntity(sessionId, input.agentId, { kind: 'attachment', id: input.id }, input.signal) as TranscriptAttachment | undefined
          : undefined;
        attachment = cached ?? (await transcriptService.readFullAgentSnapshot(sessionId, input.agentId, transcript, input.signal))?.attachments.find((entry) => entry.attachmentId === input.id);
      }
    } else {
      prompt = transcript.getPrompt(input.id);
      if (prompt === undefined && transcript.hasMoreOlder) {
        const cached = typeof transcriptService.readColdWindowEntity === 'function'
          ? await transcriptService.readColdWindowEntity(sessionId, input.agentId, { kind: 'prompt', id: input.id }, input.signal) as TranscriptPrompt | undefined
          : undefined;
        prompt = cached ?? (await transcriptService.readFullAgentSnapshot(sessionId, input.agentId, transcript, input.signal))?.prompts.find((entry) => entry.promptId === input.id);
      }
    }
  } else if (input.kind === 'task') {
    const windowTask = typeof transcriptService.readColdWindowEntity === 'function'
      ? await transcriptService.readColdWindowEntity(sessionId, input.agentId, { kind: 'task', id: input.id }, input.signal) as TranscriptTask | undefined
      : undefined;
    const persisted = typeof transcriptService.readPersistedTask === 'function'
      ? await transcriptService.readPersistedTask(sessionId, input.agentId, input.id, input.signal)
      : undefined;
    if (persisted !== undefined) {
      task = windowTask === undefined ? persisted : mergeTaskMetadata(persisted, windowTask);
    } else if (windowTask !== undefined) {
      task = windowTask;
    } else {
      const snapshot = await transcriptService.readColdSnapshot(sessionId, input.agentId, undefined, input.signal);
      if (snapshot === undefined) return undefined;
      task = snapshot.tasks.find((entry) => entry.taskId === input.id);
    }
  } else {
    const cached = typeof transcriptService.readColdWindowEntity === 'function'
      ? await transcriptService.readColdWindowEntity(sessionId, input.agentId, { kind: input.kind, id: input.id }, input.signal)
      : undefined;
    if (cached !== undefined) {
      if (input.kind === 'attachment') attachment = cached as TranscriptAttachment;
      else prompt = cached as TranscriptPrompt;
    } else {
      const snapshot = await transcriptService.readColdSnapshot(sessionId, input.agentId, undefined, input.signal);
      if (snapshot === undefined) return undefined;
      if (input.kind === 'attachment') attachment = snapshot.attachments.find((entry) => entry.attachmentId === input.id);
      else prompt = snapshot.prompts.find((entry) => entry.promptId === input.id);
    }
  }
  if (input.kind === 'task') {
    return task === undefined
      ? undefined
      : { session_id: sessionId, agent_id: input.agentId, kind: 'task', task, read: { source: store === undefined ? 'cold' : 'live', readiness: 'ready' as const } };
  }
  if (input.kind === 'attachment') {
    return attachment === undefined
      ? undefined
      : { session_id: sessionId, agent_id: input.agentId, kind: 'attachment', attachment, read: { source: store === undefined ? 'cold' : 'live', readiness: 'ready' as const } };
  }
  return prompt === undefined
    ? undefined
    : { session_id: sessionId, agent_id: input.agentId, kind: 'prompt', prompt, read: { source: store === undefined ? 'cold' : 'live', readiness: 'ready' as const } };
}

type TranscriptCollectionKind = TranscriptDetailListResponse['kind'];
type TranscriptCollectionEntity = TranscriptTask | TranscriptAttachment | TranscriptPrompt | import('@kiki/transcript').TranscriptInteraction | import('@kiki/transcript').TranscriptTodo;

export async function readSessionViewTranscriptDetails(
  transcriptService: TranscriptService,
  sessionId: string,
  input: {
    readonly agentId: string;
    readonly kind: TranscriptCollectionKind;
    readonly cursor?: string;
    readonly limit?: number;
    readonly signal?: AbortSignal;
  },
): Promise<TranscriptDetailListResponse | undefined> {
  input.signal?.throwIfAborted();
  if (input.kind === 'todo' && typeof transcriptService.readColdTodos === 'function') {
    const store = transcriptService.forSessionLive(sessionId, { tailFirst: true });
    let todos: readonly TranscriptTodo[];
    let source: TranscriptRead['source'];
    let verified: boolean;
    if (store === undefined) {
      const cold = await transcriptService.readColdTodos(sessionId, input.agentId, input.signal);
      if (cold === undefined) return undefined;
      todos = cold.todos;
      source = 'cold';
      verified = cold.verified;
    } else {
      const transcript = await transcriptService.ensureAgentHistory(sessionId, input.agentId, { tailFirst: true, signal: input.signal });
      if (transcript === undefined) return undefined;
      if (!transcript.hasMoreOlder) {
        const snap = transcript.snapshot();
        todos = snap.todos;
        source = 'live';
        verified = snap.toolCallCountKnown === true;
      } else {
        const cold = await transcriptService.readColdTodos(sessionId, input.agentId, input.signal);
        if (cold === undefined) return undefined;
        todos = mergeColdAndLiveTodos(cold.todos, [...transcript.getTodos().values()]);
        const liveVerified = transcriptService.isTranscriptLiveCoverageVerified(sessionId, input.agentId) && cold.verified;
        source = liveVerified ? 'live' : 'derived';
        verified = liveVerified;
      }
    }
    const ordered: readonly TranscriptCollectionEntity[] = todos.toSorted((left, right) =>
      left.todoId < right.todoId ? -1 : left.todoId > right.todoId ? 1 : 0);
    const cursor = input.cursor === undefined ? undefined : decodeTranscriptDetailCursor(input.cursor, input.agentId, input.kind);
    if (cursor?.v === 2 && cursor.source !== source) return {
      session_id: sessionId, agent_id: input.agentId, kind: input.kind, items: [], has_more: true, read: staleRead(source),
    };
    const after = cursor?.after;
    const limit = Math.max(1, Math.min(100, Math.floor(input.limit ?? 20)));
    const start = after === undefined ? 0 : ordered.findIndex((entry) => detailEntityId(input.kind, entry) > after);
    const offset = start < 0 ? ordered.length : start;
    const items: TranscriptCollectionEntity[] = [];
    let bytes = 2048;
    for (const entity of ordered.slice(offset, offset + limit)) {
      input.signal?.throwIfAborted();
      const projected = boundedEntity(entity, { kind: 'todo', id: detailEntityId('todo', entity) });
      const size = jsonBytes(projected) + 1;
      if (items.length > 0 && bytes + size > TRANSCRIPT_WINDOW_BYTES) break;
      items.push(projected);
      bytes += size;
    }
    const hasMore = offset + items.length < ordered.length;
    const next_cursor = hasMore && items.length > 0
      ? encodeTranscriptDetailCursor({ v: 2, agentId: input.agentId, kind: input.kind, source, after: detailEntityId(input.kind, items.at(-1)!) })
      : undefined;
    const read = readFor(source, verified ? { kind: 'full', hasMoreOlder: false } : { kind: 'unknown', hasMoreOlder: true });
    if (next_cursor !== undefined) {
      return { session_id: sessionId, agent_id: input.agentId, kind: input.kind, items, total: ordered.length, has_more: hasMore, read, next_cursor } as TranscriptDetailListResponse;
    }
    return { session_id: sessionId, agent_id: input.agentId, kind: input.kind, items, total: ordered.length, has_more: hasMore, read } as TranscriptDetailListResponse;
  }
  const store = transcriptService.forSessionLive(sessionId);
  const transcript = store === undefined ? undefined : await transcriptService.ensureAgentHistory(sessionId, input.agentId);
  const snapshot = transcript === undefined ? await transcriptService.readColdSnapshot(sessionId, input.agentId, undefined, input.signal)
    : transcript.hasMoreOlder ? await transcriptService.readFullAgentSnapshot(sessionId, input.agentId, transcript, input.signal) : transcript.snapshot();
  if (snapshot === undefined) return undefined;
  const collections = { task: snapshot.tasks, attachment: snapshot.attachments, prompt: snapshot.prompts, interaction: transcriptService.reconcileQuestionSnapshot(sessionId, snapshot).interactions, todo: snapshot.todos };
  const ordered: readonly TranscriptCollectionEntity[] = collections[input.kind].toSorted((left, right) => {
    const a = detailEntityId(input.kind, left);
    const b = detailEntityId(input.kind, right);
    return a < b ? -1 : a > b ? 1 : 0;
  });
  const source: TranscriptRead['source'] = transcript === undefined ? 'cold' : transcript.hasMoreOlder ? 'derived' : 'live';
  const cursor = input.cursor === undefined ? undefined : decodeTranscriptDetailCursor(input.cursor, input.agentId, input.kind);
  if (cursor?.v === 2 && cursor.source !== source) return {
    session_id: sessionId, agent_id: input.agentId, kind: input.kind, items: [], has_more: true, read: staleRead(source),
  };
  const after = cursor?.after;
  const limit = Math.max(1, Math.min(100, Math.floor(input.limit ?? 20)));
  const start = after === undefined ? 0 : ordered.findIndex((entry) => detailEntityId(input.kind, entry) > after);
  const offset = start < 0 ? ordered.length : start;
  const items: TranscriptCollectionEntity[] = [];
  const pageBytes = input.kind === 'todo' ? TRANSCRIPT_WINDOW_BYTES : DETAIL_PAGE_BYTES;
  let bytes = 2048;
  for (const entity of ordered.slice(offset, offset + limit)) {
    input.signal?.throwIfAborted();
    const projected = input.kind === 'attachment' ? boundedAttachment(entity as TranscriptAttachment, input.agentId, DETAIL_ENTITY_BYTES)
      : boundedEntity(entity, { kind: input.kind, id: detailEntityId(input.kind, entity) }, input.kind === 'todo' ? undefined : DETAIL_ENTITY_BYTES);
    const size = jsonBytes(projected) + 1;
    if (items.length > 0 && bytes + size > pageBytes) break;
    items.push(projected);
    bytes += size;
  }
  const hasMore = offset + items.length < ordered.length;
  const nextCursor = hasMore && items.length > 0 ? encodeTranscriptDetailCursor({ v: 2, agentId: input.agentId, kind: input.kind, source, after: detailEntityId(input.kind, items.at(-1)!) }) : undefined;
  const read = readFor(source, snapshot.toolCallCountKnown === true ? { kind: 'full', hasMoreOlder: false } : { kind: 'unknown', hasMoreOlder: true });
  const result = { session_id: sessionId, agent_id: input.agentId, kind: input.kind, items, total: ordered.length, has_more: hasMore, read, ...(nextCursor === undefined ? {} : { next_cursor: nextCursor }) };

  return result as TranscriptDetailListResponse;
}

function detailEntityId(kind: TranscriptCollectionKind, entity: TranscriptCollectionEntity): string {
  switch (kind) {
    case 'task': return (entity as TranscriptTask).taskId;
    case 'attachment': return (entity as TranscriptAttachment).attachmentId;
    case 'prompt': return (entity as TranscriptPrompt).promptId;
    case 'interaction': return (entity as import('@kiki/transcript').TranscriptInteraction).interactionId;
    case 'todo': return (entity as import('@kiki/transcript').TranscriptTodo).todoId;
  }
}

export async function readSessionViewTranscriptCatchUp(
  transcriptService: TranscriptService,
  sessionId: string,
  input: { readonly agentId: string; readonly since: { readonly seq: number; readonly epoch?: string }; readonly grade?: 'turn' | 'block' | 'delta' },
): Promise<TranscriptOpsCatchupResponse | undefined> {
  const catchup = transcriptService.getOpsSince(sessionId, input.agentId, input.since);
  if (catchup === undefined) {
    const roster = await transcriptService.readColdRoster(sessionId);
    if (roster === undefined) return undefined;
    return {
      session_id: sessionId, agent_id: input.agentId,
      epoch: input.since.epoch ?? `cold:${sessionId}:${input.agentId}`,
      batches: [], through_seq: 0, complete: false,
    };
  }
  const grade = input.grade ?? 'delta';
  const transcript = transcriptService.forSessionLive(sessionId, { tailFirst: true })?.getAgent(input.agentId);
  const batches: TranscriptOpsCatchupResponse['batches'] = [];
  let bytes = 2048;
  let through = input.since.seq;
  let hasMore = false;
  let complete = catchup.complete;
  if (transcript === undefined) complete = false;
  else {
    const compacted: Array<{ seq: number; ops: TranscriptOperation[]; previewKey?: string }> = [];
    for (const batch of catchup.batches) {
      const filtered = filterOpsForGrade(grade, batch.ops);
      if (filtered.length === 0) {
        compacted.push({ seq: batch.seq, ops: [] });
        continue;
      }
      const coalescable = singleOversizedAppendBatch(filtered, transcript);
      const prev = compacted.at(-1);
      if (
        coalescable !== undefined &&
        prev !== undefined &&
        prev.previewKey === coalescable.previewKey &&
        batch.seq === prev.seq + 1
      ) {
        prev.seq = batch.seq;
        prev.ops = [coalescable.latestOp];
        continue;
      }
      compacted.push({
        seq: batch.seq,
        ops: coalescable !== undefined ? [coalescable.latestOp] : filtered,
        ...(coalescable !== undefined ? { previewKey: coalescable.previewKey } : {}),
      });
    }
    for (const batch of compacted) {
      const ops = batch.ops.length === 0 ? [] : boundedTranscriptOps(batch.ops, transcript, DETAIL_ENTITY_BYTES);
      const bounded = { seq: batch.seq, ops };
      const size = jsonBytes(bounded) + 1;
      if (bytes + size > DETAIL_PAGE_BYTES) {
        if (batches.length === 0) complete = false;
        else hasMore = true;
        break;
      }
      if (ops.length > 0) { batches.push(bounded as TranscriptOpsCatchupResponse['batches'][number]); bytes += size; }
      through = batch.seq;
    }
  }
  const result = { session_id: sessionId, agent_id: input.agentId, epoch: catchup.epoch, batches, through_seq: hasMore ? through : catchup.throughSeq, complete, has_more: hasMore };

  return result;
}

function coverageForItems(items: readonly { readonly kind: string; readonly turnId?: string }[], hasMoreOlder: boolean, verified: boolean) {
  if (!verified) return { kind: 'unknown' as const, hasMoreOlder: true as const };
  if (!hasMoreOlder) return { kind: 'full' as const, hasMoreOlder: false as const };
  const turns = items.filter((item) => item.kind === 'turn');
  return { kind: 'tail' as const, fromTurnId: turns[0]?.turnId, throughTurnId: turns.at(-1)?.turnId, hasMoreOlder };
}

function readFor(source: TranscriptRead['source'], coverage: ReturnType<typeof coverageForItems>, cursor?: { readonly epoch?: string; readonly seq: number }): TranscriptRead {
  return transcriptReadForCoverage(source, coverage, cursor === undefined ? undefined : { transcript: cursor });
}

interface PageCursor {
  readonly v: 2;
  readonly agentId: string;
  readonly source: TranscriptRead['source'];
  readonly anchor: string;
  readonly epoch?: string;
  readonly seekTurn?: string;
  readonly beforeTurn?: string;
  readonly refreshedTurn?: string;
  readonly orphanTurn?: string;
}

function encodePageCursor(anchor: string, agentId: string, source: TranscriptRead['source'], epoch?: string, seekTurn?: string, beforeTurn?: string, refreshedTurn?: string, orphanTurn?: string): string {
  const encode = (value: string) => Buffer.from(JSON.stringify({ v: 2, agentId, source, anchor: value, epoch, seekTurn, beforeTurn, refreshedTurn, orphanTurn } satisfies PageCursor), 'utf8').toString('base64url');
  const direct = encode(anchor);
  if (direct.length <= 512) return direct;
  return encode(anchor.startsWith('~') ? anchor : historyDigestAnchor(anchor));
}

function seekTurnForAnchor(items: readonly TranscriptItem[], anchor: string): string | undefined {
  const index = items.findIndex((item) => historyAnchorMatches(itemKey(item), anchor));
  if (index < 0 || items[index]?.kind === 'turn') return undefined;
  const next = items.slice(index + 1).find((item) => item.kind === 'turn');
  if (next?.kind === 'turn') return next.turnId;
  const previous = items.slice(0, index).findLast((item) => item.kind === 'turn');
  return previous?.kind === 'turn' && Number.isSafeInteger(previous.ordinal) ? `t${previous.ordinal + 1}` : undefined;
}

function decodePageCursor(value: string | undefined, agentId: string): PageCursor | undefined {
  if (value === undefined) return undefined;
  let parsed: Partial<PageCursor>;
  try { parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Partial<PageCursor>; }
  catch { return undefined; }
  if (parsed.v !== 2) return undefined;
  if (parsed.agentId !== agentId || typeof parsed.anchor !== 'string' || parsed.anchor.length === 0 || !isTranscriptSource(parsed.source)) throw new TranscriptDetailCursorError();
  for (const turn of [parsed.seekTurn, parsed.beforeTurn, parsed.refreshedTurn, parsed.orphanTurn]) {
    if (turn !== undefined && (typeof turn !== 'string' || !/^t\d+$/.test(turn))) throw new TranscriptDetailCursorError();
  }
  return parsed as PageCursor;
}

function cursorSeekTurn(value: string | undefined, agentId: string): string | undefined {
  return decodePageCursor(value, agentId)?.seekTurn;
}

function cursorBeforeTurn(value: string | undefined, agentId: string): string | undefined {
  return decodePageCursor(value, agentId)?.beforeTurn;
}

function isTranscriptSource(source: unknown): source is TranscriptRead['source'] {
  return source === 'live' || source === 'cold' || source === 'derived';
}

async function readColdTranscriptPage(
  transcriptService: TranscriptService,
  sessionId: string,
  input: {
    readonly agentId: string;
    readonly beforeTurn?: string;
    readonly beforeItem?: string;
    readonly afterTurn?: string;
    readonly afterItem?: string;
    readonly pageSize?: number;
    readonly signal?: AbortSignal;
  },
  sourceDirection: 'head' | 'tail',
  source: TranscriptRead['source'] = 'cold',
): Promise<{ snapshot: AgentTranscriptSnapshot; page: ReturnType<typeof paginateTurns>; query: PageQuery; preparing?: boolean } | undefined> {
  const startedAt = performance.now();
  const query = pageQueryFor({ ...input, pageSize: input.pageSize ?? 20 }, source);
  const project = (source: AgentTranscriptSnapshot) => boundedTranscriptPageSource(source, input.agentId, sourceDirection);
  const boundary = () => typeof transcriptService.coldWindowBoundary === 'function' ? transcriptService.coldWindowBoundary(sessionId, input.agentId) : undefined;
  const initialBoundary = await boundary();
  const anchored = input.beforeTurn !== undefined || input.beforeItem !== undefined || input.afterTurn !== undefined || input.afterItem !== undefined;
  const initialSnapshot = await transcriptService.readColdPageSnapshot(sessionId, input.agentId, project, input.signal, false, undefined, anchored, anchored, true);
  if (initialSnapshot === undefined) return undefined;
  let snapshot: AgentTranscriptSnapshot = initialSnapshot;
  const anchor = requestedAnchor(input);
  query.seekTurn ??= anchor === undefined ? undefined : seekTurnForAnchor(snapshot.items, anchor);
  const locate = (prefixMaterialized = false) => {
    const result = locateColdPage(snapshot.items, query);
    const retiredItemAfterRefresh = result.missing && query.beforeItem !== undefined && !query.beforeItem.startsWith('turn:') &&
      query.refreshedTurn !== undefined && query.consumedBeforeTurn !== undefined &&
      snapshot.items.some(item => item.kind === 'turn' && item.turnId === query.refreshedTurn && hasTurnOpening(item));
    const evictedTailAnchor = result.missing && query.beforeItem !== undefined && !query.beforeItem.startsWith('turn:') &&
      query.consumedBeforeTurn !== undefined && materializedBoundary !== undefined &&
      snapshot.items.some(item => item.kind === 'turn') &&
      snapshot.items.every(item => item.kind !== 'turn' || compareTurnIds(item.turnId, query.consumedBeforeTurn!) < 0);
    if (!result.missing || (!prefixMaterialized && !retiredItemAfterRefresh && !evictedTailAnchor) || query.beforeItem === undefined) return result;
    if (query.consumedBeforeTurn === undefined) {
      if (source !== 'derived') throw new TranscriptSourceChangedError(source, 'stale_cursor');
      return result;
    }
    query.beforeItem = undefined;
    query.beforeTurn = query.consumedBeforeTurn;
    return locateColdPage(snapshot.items, query);
  };
  let materializedBoundary: ColdPageBoundary;
  materializedBoundary = await boundary();
  let located = locate(prefixWasMaterialized(initialBoundary, materializedBoundary));
  const findOrphan = () => snapshot.items.find((item): item is TranscriptTurn =>
    (isOrphanTurn(item) && itemKey(item) === anchor) ||
    (item.kind === 'turn' && item.turnId === query.orphanTurn && query.refreshedTurn !== item.turnId && !hasTurnOpening(item)));
  if (typeof transcriptService.resolveOrphanOpenings === 'function') {
    const candidateTurnIds = new Set<string>();
    for (const item of located.page.items) {
      if (isOrphanTurn(item)) candidateTurnIds.add(item.turnId);
    }
    const anchorOrphan = findOrphan();
    if (anchorOrphan !== undefined) candidateTurnIds.add(anchorOrphan.turnId);
    if (candidateTurnIds.size > 0) {
      const resolvedSnapshot = await transcriptService.resolveOrphanOpenings(
        sessionId,
        input.agentId,
        snapshot,
        [...candidateTurnIds],
        input.signal,
      );
      if (resolvedSnapshot !== snapshot) {
        snapshot = resolvedSnapshot;
        located = locate();
      }
    }
  }
  let orphan = findOrphan();
  const orphanTurnId = orphan?.turnId;
  const boundaryOrphan = materializedBoundary !== undefined && orphanTurnId !== undefined && snapshot.items.every(item => item.kind !== 'turn' || compareTurnIds(item.turnId, orphanTurnId) >= 0);
  let extendingBoundary = false;
  let extendedBoundary = false;
  if ((orphan === undefined || boundaryOrphan) && anchor !== undefined &&
      (snapshot.items.some(item => historyAnchorMatches(itemKey(item), anchor)) || boundaryOrphan) &&
      anchored && (!located.missing || boundaryOrphan) && (located.page.items.length === 0 || (orphan !== undefined && query.orphanTurn !== undefined))) {
    const attempts = orphan === undefined ? 4 : 3;
    const spanBytes = orphan === undefined ? undefined : 2 << 20;
    for (let attempt = 0; attempt < attempts && (!located.missing || boundaryOrphan) && (located.page.items.length === 0 || (orphan !== undefined && query.orphanTurn !== undefined)) && snapshot.hasMoreOlder === true; attempt += 1) {
      const next = await extendColdPage(transcriptService, sessionId, input.agentId, project, input.signal, snapshot, spanBytes);
      extendedBoundary = true;
      if (next === undefined) break;
      const previous = { snapshot, located };
      snapshot = next.snapshot;
      located = locate(next.prefixMaterialized);
      if (located.missing && !previous.located.missing && previous.located.page.items.length > 0 && query.orphanTurn === undefined) {
        snapshot = previous.snapshot;
        located = previous.located;
        break;
      }
      orphan = findOrphan();
      extendingBoundary = next.progressed;
      if (!next.progressed || (orphan === undefined && located.page.items.some(item => item.kind !== 'turn')) || performance.now() - startedAt >= 250 ||
          (query.orphanTurn !== undefined && orphan === undefined &&
            snapshot.items.some(item => item.kind === 'turn' && item.turnId === query.orphanTurn && hasTurnOpening(item)) &&
            (query.orphanTurn !== 't0' || snapshot.hasMoreOlder !== true))) break;
    }
  }
  const hasUnreturnedItemsBeforeOrphan = located.page.items.some(item => item.kind !== 'turn');
  if (query.orphanTurn !== undefined && query.refreshedTurn !== query.orphanTurn) {
    const updated = snapshot.items.find((item): item is TranscriptTurn => item.kind === 'turn' && item.turnId === query.orphanTurn && hasTurnOpening(item));
    if (updated !== undefined) {
      if (snapshot.hasMoreOlder === true && typeof transcriptService.coldWindowReachedStart === 'function' &&
          await transcriptService.coldWindowReachedStart(sessionId, input.agentId)) {
        snapshot = { ...snapshot, hasMoreOlder: false };
      }
      query.refreshTurn = updated.turnId;
      const index = snapshot.items.indexOf(updated);
      const nextTurn = snapshot.items.findIndex((item, position) => position > index && item.kind === 'turn');
      const items = snapshot.items.slice(index, nextTurn < 0 ? undefined : nextTurn);
      return { snapshot, page: { items, hasMore: located.page.items.length > 0 || located.page.hasMore || snapshot.hasMoreOlder === true }, query };
    }
  }
  if (boundaryOrphan && orphan !== undefined && extendingBoundary && snapshot.hasMoreOlder === true) return { snapshot, page: { items: [], hasMore: true }, query, preparing: true };
  const turnAnchor = query.beforeTurn ?? (query.beforeItem?.startsWith('turn:') === true ? query.beforeItem.slice(5) : undefined)
    ?? query.seekTurn ?? (anchor === undefined ? undefined : seekTurnForAnchor(snapshot.items, anchor));
  const anchorInWindow = turnAnchor !== undefined && snapshot.items.some((item) => item.kind === 'turn' && item.turnId === turnAnchor);
  const coveredTailInColdWindow = turnAnchor !== undefined && materializedBoundary !== undefined && input.beforeItem !== undefined &&
    snapshot.items.some((item) => item.kind === 'turn') &&
    snapshot.items.every((item) => item.kind !== 'turn' || compareTurnIds(item.turnId, turnAnchor) < 0);
  const singleTurnSeek = input.pageSize === 1 && turnAnchor !== undefined && !anchorInWindow;
  let anchorPending: AgentTranscriptSnapshot | undefined;
  if ((!extendingBoundary || (orphan !== undefined && !hasUnreturnedItemsBeforeOrphan) || singleTurnSeek) && turnAnchor !== undefined && (located.missing || located.page.items.length === 0 || (orphan !== undefined && !hasUnreturnedItemsBeforeOrphan) || (!anchorInWindow && !coveredTailInColdWindow && !snapshot.items.some(item => anchor !== undefined && historyAnchorMatches(itemKey(item), anchor)))) && (snapshot.hasMoreOlder === true || singleTurnSeek) &&
      typeof transcriptService.readAnchoredColdSnapshot === 'function') {
    const previousBoundary = await boundary();
    const anchoredSnapshot = await transcriptService.readAnchoredColdSnapshot(sessionId, input.agentId, turnAnchor, input.signal);
    const anchorState = anchoredSnapshot === undefined || typeof transcriptService.anchorReadState !== 'function'
      ? undefined : transcriptService.anchorReadState(anchoredSnapshot);
    if (anchoredSnapshot !== undefined && anchorState !== 'pending' && (anchoredSnapshot.items.length > 0 || anchorState === 'window')) {
      const previous = { snapshot, located };
      snapshot = anchoredSnapshot;
      located = locate(prefixWasMaterialized(previousBoundary, await boundary()));
      if (located.missing && !previous.located.missing && anchor !== undefined && !anchor.startsWith('turn:') &&
          previous.snapshot.items.some(item => historyAnchorMatches(itemKey(item), anchor))) {
        snapshot = { ...previous.snapshot, items: withRecoveredOpenings(previous.snapshot.items, anchoredSnapshot.items),
          attachments: [...previous.snapshot.attachments, ...anchoredSnapshot.attachments.filter(attachment =>
            !previous.snapshot.attachments.some(existing => existing.attachmentId === attachment.attachmentId))] };
        located = { ...previous.located, page: { ...previous.located.page, items: withRecoveredOpenings(previous.located.page.items, anchoredSnapshot.items) } };
      }
    } else if (anchorState === 'pending' && anchoredSnapshot !== undefined) anchorPending = anchoredSnapshot;
  }
  if (!extendedBoundary && anchorPending === undefined && anchored && snapshot.hasMoreOlder === true && !coldWindowCovers(snapshot.items, turnAnchor ?? '')) {
    for (let attempt = 0; attempt < 4 && (located.missing || located.page.items.length === 0) && snapshot.hasMoreOlder === true; attempt += 1) {
      const next = await extendColdPage(transcriptService, sessionId, input.agentId, project, input.signal, snapshot, anchorInWindow ? undefined : 8 << 20);
      if (next === undefined) break;
      snapshot = next.snapshot;
      located = locate(next.prefixMaterialized);
      extendingBoundary = next.progressed;
      if (!next.progressed || !located.missing || performance.now() - startedAt >= 250) break;
    }
  }
  if (anchorPending !== undefined) {
    snapshot = anchorPending;
    located = { page: { items: [], hasMore: true }, missing: false };
  } else if (query.orphanTurn !== undefined && query.refreshedTurn !== query.orphanTurn) {
    const updated = snapshot.items.find((item): item is TranscriptTurn => item.kind === 'turn' && item.turnId === query.orphanTurn && hasTurnOpening(item));
    if (updated !== undefined) {
      if (snapshot.hasMoreOlder === true && typeof transcriptService.coldWindowReachedStart === 'function' &&
          await transcriptService.coldWindowReachedStart(sessionId, input.agentId)) {
        snapshot = { ...snapshot, hasMoreOlder: false };
      }
      const index = snapshot.items.indexOf(updated);
      const nextTurn = snapshot.items.findIndex((item, position) => position > index && item.kind === 'turn');
      const items = snapshot.items.slice(index, nextTurn < 0 ? undefined : nextTurn);
      located = { page: { items, hasMore: located.page.items.length > 0 || located.page.hasMore || snapshot.hasMoreOlder === true }, missing: false };
      query.refreshTurn = updated.turnId;
    }
  }
  if (anchored && !located.missing && !located.page.hasMore && snapshot.hasMoreOlder === true &&
      typeof transcriptService.coldWindowReachedStart === 'function') {
    if (await transcriptService.coldWindowReachedStart(sessionId, input.agentId)) snapshot = { ...snapshot, hasMoreOlder: false };
    else if (located.page.items.length > 0 && source === 'cold' && query.refreshTurn === undefined && anchorPending === undefined) {
      const multiPage = input.beforeItem !== undefined && query.pageSize > 20;
      const extendBudgetBytes = multiPage ? HISTORY_PAGE_BYTES : 64 * 1024;
      const maxExtendAttempts = multiPage ? 3 : 1;
      for (let attempt = 0; attempt < maxExtendAttempts && !located.page.hasMore && snapshot.hasMoreOlder === true &&
          located.page.items.length < query.pageSize &&
          boundedTranscriptSnapshot({ ...snapshot, items: located.page.items }, input.agentId, 'tail', extendBudgetBytes).items.length === located.page.items.length &&
          (attempt === 0 || performance.now() - startedAt < 200); attempt += 1) {
        const next = await extendColdPage(transcriptService, sessionId, input.agentId, project, input.signal, snapshot, multiPage ? 2 << 20 : undefined);
        if (!next?.progressed) break;
        const extended = next.snapshot;
        const page = locateColdPage(extended.items, query);
        if (!page.missing && page.page.items.length > 0 &&
            located.page.items.every(item => page.page.items.some(candidate => itemKey(candidate) === itemKey(item)))) {
          snapshot = extended;
          located = page;
          if (await transcriptService.coldWindowReachedStart(sessionId, input.agentId)) {
            snapshot = { ...snapshot, hasMoreOlder: false };
            break;
          }
        } else {
          if (multiPage && isOrphanTurn(located.page.items[0]!)) {
            const recovered = withRecoveredOpenings(located.page.items, extended.items);
            if (recovered[0] !== located.page.items[0]) {
              located = { ...located, page: { ...located.page, items: recovered } };
              const knownAttachmentIds = new Set(snapshot.attachments.map(existing => existing.attachmentId));
              snapshot = {
                ...snapshot,
                attachments: [...snapshot.attachments, ...extended.attachments.filter(attachment => !knownAttachmentIds.has(attachment.attachmentId))],
                hasMoreOlder: !(await transcriptService.coldWindowReachedStart(sessionId, input.agentId)),
              };
              break;
            }
          }
          if (await transcriptService.coldWindowReachedStart(sessionId, input.agentId)) {
            located = { ...located, page: { ...located.page, items: withRecoveredOpenings(located.page.items, extended.items) } };
            const knownAttachmentIds = new Set(snapshot.attachments.map(existing => existing.attachmentId));
            snapshot = { ...snapshot, attachments: [...snapshot.attachments, ...extended.attachments.filter(attachment =>
              !knownAttachmentIds.has(attachment.attachmentId))], hasMoreOlder: false };
          }
          break;
        }
      }
      if (multiPage && !located.page.hasMore && snapshot.hasMoreOlder === true &&
          located.page.items.length > 0 && isOrphanTurn(located.page.items[0]!) && performance.now() - startedAt < 250) {
        const next = await extendColdPage(transcriptService, sessionId, input.agentId, project, input.signal, snapshot, 2 << 20);
        if (next?.progressed) {
          const extended = next.snapshot;
          const recovered = withRecoveredOpenings(located.page.items, extended.items);
          if (recovered[0] !== located.page.items[0]) {
            const page = locateColdPage(extended.items, query);
            if (!page.missing && page.page.items.length > 0 &&
                located.page.items.every(item => page.page.items.some(candidate => itemKey(candidate) === itemKey(item)))) {
              snapshot = extended;
              located = page;
            } else {
              located = { ...located, page: { ...located.page, items: recovered } };
              const knownAttachmentIds = new Set(snapshot.attachments.map(existing => existing.attachmentId));
              snapshot = { ...snapshot, attachments: [...snapshot.attachments, ...extended.attachments.filter(attachment =>
                !knownAttachmentIds.has(attachment.attachmentId))] };
            }
            if (await transcriptService.coldWindowReachedStart(sessionId, input.agentId)) snapshot = { ...snapshot, hasMoreOlder: false };
          }
        }
      }
    }
  }
  if (located.missing && source !== 'derived' && decodePageCursor(input.beforeItem, input.agentId) !== undefined) throw new TranscriptSourceChangedError(source, 'stale_cursor');
  if (located.missing && source !== 'derived' && snapshot.hasMoreOlder !== true) throw new TranscriptDetailCursorError();
  if (typeof transcriptService.resolveOrphanOpenings === 'function') {
    const pageOrphans = located.page.items.flatMap((item) => isOrphanTurn(item) ? [item.turnId] : []);
    if (pageOrphans.length > 0) {
      const resolvedSnapshot = await transcriptService.resolveOrphanOpenings(
        sessionId,
        input.agentId,
        snapshot,
        pageOrphans,
        input.signal,
      );
      if (resolvedSnapshot !== snapshot) {
        snapshot = resolvedSnapshot;
        located = { ...located, page: { ...located.page, items: withRecoveredOpenings(located.page.items, resolvedSnapshot.items) } };
      }
    }
  }
  if (!located.missing) {
    const trimmedPage = trimLeadingSplitOrphanTurn(located.page, query, anchored, snapshot.hasMoreOlder === true);
    if (trimmedPage !== located.page) {
      const trimmedTurnIds = new Set(
        located.page.items
          .slice(0, located.page.items.length - trimmedPage.items.length)
          .flatMap((item) => (isOrphanTurn(item) ? [item.turnId] : [])),
      );
      if (trimmedTurnIds.size > 0) {
        snapshot = {
          ...snapshot,
          items: snapshot.items.filter((item) => !(isOrphanTurn(item) && trimmedTurnIds.has(item.turnId))),
          hasMoreOlder: true,
        };
      }
      located = {
        ...located,
        page: trimmedPage,
      };
    }
  }
  return { snapshot, page: located.page, query };
}

function trimLeadingSplitOrphanTurn(
  page: ReturnType<typeof paginateTurns>,
  query: { readonly afterItem?: string; readonly afterTurn?: string; readonly refreshTurn?: string },
  anchored: boolean,
  hasMoreOlder: boolean,
): ReturnType<typeof paginateTurns> {
  if (
    !anchored ||
    query.afterItem !== undefined ||
    query.afterTurn !== undefined ||
    query.refreshTurn !== undefined ||
    !hasMoreOlder ||
    page.items.length <= 1 ||
    !isOrphanTurn(page.items[0]!)
  ) {
    return page;
  }
  const firstCompleteIndex = page.items.findIndex((item) => !isOrphanTurn(item));
  if (firstCompleteIndex <= 0 || !page.items.slice(firstCompleteIndex).some((item) => item.kind === 'turn')) {
    return page;
  }
  return {
    items: page.items.slice(firstCompleteIndex),
    hasMore: true,
  };
}

function hasTurnOpening(turn: TranscriptTurn): boolean {
  return turn.message !== undefined || turn.prompt !== undefined || (turn.attachmentIds?.length ?? 0) > 0 ||
    turn.contentRefs?.some(ref => ref.path[0] === 'prompt' || ref.path[0] === 'attachmentIds') === true;
}

function isOrphanTurn(item: TranscriptItem): item is TranscriptTurn {
  return item.kind === 'turn' && item.origin.kind === 'other' && item.message === undefined && item.promptId === undefined;
}

function withRecoveredOpenings(items: readonly TranscriptItem[], source: readonly TranscriptItem[]): TranscriptItem[] {
  return items.map(item => {
    if (!isOrphanTurn(item)) return item;
    const header = source.find((candidate): candidate is TranscriptTurn => candidate.kind === 'turn' && candidate.turnId === item.turnId && !isOrphanTurn(candidate));
    if (header === undefined) return item;
    return { ...item, origin: header.origin, promptId: header.promptId, message: header.message, prompt: header.prompt,
      presentation: header.presentation, attachmentIds: header.attachmentIds, startedAt: header.startedAt, delivery: header.delivery };
  });
}

type ColdPageBoundary = Awaited<ReturnType<TranscriptService['coldWindowBoundary']>>;

function prefixWasMaterialized(before: ColdPageBoundary, after: ColdPageBoundary): boolean {
  return before !== undefined && after !== undefined && before.fingerprint === after.fingerprint &&
    after.start < before.start && after.end <= before.end;
}

async function extendColdPage(
  transcriptService: TranscriptService,
  sessionId: string,
  agentId: string,
  project: (source: AgentTranscriptSnapshot) => AgentTranscriptSnapshot,
  signal: AbortSignal | undefined,
  snapshot: AgentTranscriptSnapshot,
  spanBytes?: number,
): Promise<{ snapshot: AgentTranscriptSnapshot; progressed: boolean; prefixMaterialized: boolean } | undefined> {
  const boundary = typeof transcriptService.coldWindowBoundary === 'function'
    ? await transcriptService.coldWindowBoundary(sessionId, agentId) : undefined;
  const next = await transcriptService.readColdPageSnapshot(sessionId, agentId, project, signal, true, spanBytes, true, true, true);
  if (next === undefined) return undefined;
  const nextBoundary = typeof transcriptService.coldWindowBoundary === 'function'
    ? await transcriptService.coldWindowBoundary(sessionId, agentId) : undefined;
  return {
    snapshot: next,
    progressed: boundary?.fingerprint !== nextBoundary?.fingerprint || boundary?.start !== nextBoundary?.start || boundary?.end !== nextBoundary?.end ||
      next.hasMoreOlder !== snapshot.hasMoreOlder || next.items.map(itemKey).join('\0') !== snapshot.items.map(itemKey).join('\0'),
    prefixMaterialized: prefixWasMaterialized(boundary, nextBoundary) ||
      (boundary !== undefined && boundary.start > 0 && nextBoundary === undefined && next.hasMoreOlder === false),
  };
}

function coldWindowCovers(items: readonly TranscriptItem[], beforeTurn: string): boolean {
  const ordered = items.flatMap((item) => item.kind === 'turn' ? [item.turnId] : []).toSorted(compareTurnIds);
  if (ordered.length === 0) return false;
  let start = ordered[0]!;
  for (let index = 1; index < ordered.length; index += 1) {
    const current = ordered[index]!;
    if (compareTurnIds(current, ordered[index - 1]!) > 1) start = current;
  }
  const end = ordered.at(-1)!;
  if (compareTurnIds(beforeTurn, end) > 0) return true;
  return compareTurnIds(beforeTurn, start) > 0;
}

function requestedAnchor(input: {
  readonly agentId: string;
  readonly beforeTurn?: string;
  readonly beforeItem?: string;
  readonly afterTurn?: string;
  readonly afterItem?: string;
}): string | undefined {
  const beforeItem = looseAnchor(input.beforeItem, input.agentId);
  if (beforeItem !== undefined) return beforeItem;
  if (input.beforeTurn !== undefined) return `turn:${input.beforeTurn}`;
  const afterItem = looseAnchor(input.afterItem, input.agentId);
  if (afterItem !== undefined) return afterItem;
  return input.afterTurn === undefined ? undefined : `turn:${input.afterTurn}`;
}

function looseAnchor(value: string | undefined, agentId: string): string | undefined {
  if (value === undefined || value.startsWith('~')) return value;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Partial<PageCursor>;
    if (parsed.v === 2) {
      if (parsed.agentId !== agentId || typeof parsed.anchor !== 'string' || parsed.anchor.length === 0) throw new TranscriptDetailCursorError();
      return parsed.anchor;
    }
  } catch (error) {
    if (error instanceof TranscriptDetailCursorError) throw error;
    return value;
  }
  return value;
}

interface PageQuery {
  beforeTurn?: string;
  beforeItem?: string;
  afterTurn?: string;
  afterItem?: string;
  pageSize: number;
  seekTurn?: string;
  consumedBeforeTurn?: string;
  refreshedTurn?: string;
  orphanTurn?: string;
  refreshTurn?: string;
}

function locateColdPage(items: readonly TranscriptItem[], query: PageQuery): { page: ReturnType<typeof paginateTurns>; missing: boolean } {
  try {
    return { page: paginateTurns(items, query), missing: false };
  } catch (error) {
    if (!(error instanceof TranscriptDetailCursorError)) throw error;
    return { page: { items: [], hasMore: true }, missing: true };
  }
}

function pageQueryFor(input: { readonly agentId: string; readonly beforeTurn?: string; readonly beforeItem?: string; readonly afterTurn?: string; readonly afterItem?: string; readonly pageSize: number }, source: TranscriptRead['source']): PageQuery {
  const decode = (value: string | undefined): string | undefined => {
    const parsed = decodePageCursor(value, input.agentId);
    if (parsed === undefined) return value;
    if (parsed.source !== source && !(parsed.source === 'live' && source === 'derived') && !(parsed.source === 'derived' && source === 'live')) throw new TranscriptSourceChangedError(source);
    return parsed.anchor;
  };
  return { beforeTurn: input.beforeTurn, beforeItem: decode(input.beforeItem), afterTurn: input.afterTurn, afterItem: decode(input.afterItem), pageSize: input.pageSize,
    seekTurn: cursorSeekTurn(input.beforeItem, input.agentId),
    consumedBeforeTurn: cursorBeforeTurn(input.beforeItem, input.agentId),
    refreshedTurn: decodePageCursor(input.beforeItem, input.agentId)?.refreshedTurn,
    orphanTurn: decodePageCursor(input.beforeItem, input.agentId)?.orphanTurn };
}

function paginateTurns(items: readonly TranscriptItem[], query: PageQuery) {
  const cursor = query.beforeItem ?? query.afterItem;
  const consumed = query.afterItem !== undefined || query.afterTurn !== undefined ? undefined : query.consumedBeforeTurn;
  const eligible = consumed === undefined ? undefined : new Set(paginateCanonicalTurns(items, { beforeTurn: consumed, pageSize: Number.MAX_SAFE_INTEGER }).items);
  if (cursor === undefined || query.beforeItem === 'tail') {
    return paginateCanonicalTurns(eligible === undefined ? items : items.filter(item => eligible.has(item)), query);
  }
  const index = items.findIndex((item) => historyAnchorMatches(itemKey(item), cursor));
  const pageSize = Math.max(1, Math.min(100, Math.floor(query.pageSize)));
  if (index < 0) {
    const beforeTurn = query.beforeItem?.startsWith('turn:') === true ? query.beforeItem.slice(5) : undefined;
    if (beforeTurn !== undefined && items.every((item) => item.kind !== 'turn' || compareTurnIds(item.turnId, beforeTurn) < 0)) {
      const older = eligible === undefined ? items : items.filter(item => eligible.has(item));
      const start = Math.max(0, older.length - pageSize);
      return { items: older.slice(start), hasMore: start > 0 };
    }
    throw new TranscriptDetailCursorError();
  }
  if (query.afterItem !== undefined) {
    const end = Math.min(items.length, index + pageSize + 1);
    return { items: items.slice(index + 1, end), hasMore: end < items.length };
  }
  const older = items.slice(0, index).filter(item => eligible === undefined || eligible.has(item));
  const start = Math.max(0, older.length - pageSize);
  return { items: older.slice(start), hasMore: start > 0 };
}
