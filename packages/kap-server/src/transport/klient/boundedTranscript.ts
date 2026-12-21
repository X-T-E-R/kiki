import { createHash } from 'node:crypto';
import {
  itemId,
  jsonBytes,
  rebindTurnContentRefs,
  type AgentTranscript,
  type AgentTranscriptSnapshot,
  type TranscriptAttachment,
  type TranscriptFrame,
  type TranscriptOperation,
  type TranscriptResponse,
} from '@kiki/transcript';
import { boundedEntity, ENTITY_BYTES } from './boundedContent';
import { contentRevision } from './contentRevision';
import { inlineMediaId } from '../../services/inlineMedia';

export function boundedAttachment(attachment: TranscriptAttachment, agentId: string, maxBytes?: number): TranscriptAttachment {
  const fileId = inlineMediaId(attachment, agentId);
  const entity = fileId === undefined ? attachment : { ...attachment, source: { kind: 'session_media' as const, fileId } };
  return boundedEntity(entity, { kind: 'attachment', id: attachment.attachmentId }, maxBytes);
}

export const TRANSCRIPT_WINDOW_BYTES = 1024 * 1024;
const GLOBAL_COLLECTION_BYTES = 4 * 1024;
const TASK_COLLECTION_BYTES = 96 * 1024;
const TASK_ENTITY_MAX_BYTES = 6 * 1024;
const TASK_PAGE_SOURCE_BYTES = 4 * 1024;

export function boundedTranscriptSnapshot(snapshot: AgentTranscriptSnapshot, agentId: string, direction: 'head' | 'tail' = 'tail', windowBytes = TRANSCRIPT_WINDOW_BYTES): AgentTranscriptSnapshot {
  const interactions = boundedCollection(snapshot.interactions, 'interaction', (interaction) => interaction.interactionId);
  const todos = boundedCollection(snapshot.todos, 'todo', (todo) => todo.todoId);
  const meta = snapshot.meta.contentRefs === undefined ? boundedEntity(snapshot.meta, { kind: 'meta', id: '' }, 4096) : snapshot.meta;
  const taskBudget = snapshot.tasks.length === 0 ? 2 : Math.min(TASK_COLLECTION_BYTES, Math.max(GLOBAL_COLLECTION_BYTES, Math.floor(windowBytes / 8)));
  const attachmentBudget = snapshot.attachments.length === 0 ? 2 : Math.min(32 * 1024, Math.max(GLOBAL_COLLECTION_BYTES, Math.floor(windowBytes / 8)));
  const budget = windowBytes - 4096 - GLOBAL_COLLECTION_BYTES - attachmentBudget - taskBudget - jsonBytes({ interactions, todos, meta });
  const items = boundedItems(snapshot.items, budget, direction, agentId);
  const referencedTaskOrder = new Map<string, number>();
  const recordReferencedTask = (taskId: string | undefined) => {
    if (taskId === undefined || taskId === '' || referencedTaskOrder.has(taskId)) return;
    referencedTaskOrder.set(taskId, referencedTaskOrder.size);
  };
  const taskByParentToolCall = new Map<string, string>();
  const latestTaskByAgent = new Map<string, string>();
  for (const task of snapshot.tasks) {
    if (task.parentToolCallId !== undefined) taskByParentToolCall.set(task.parentToolCallId, task.taskId);
    if (task.agentId !== undefined && task.agentId !== '') latestTaskByAgent.set(task.agentId, task.taskId);
  }
  for (const item of items.toReversed()) {
    if (item.kind === 'taskref') {
      recordReferencedTask(item.taskId);
      continue;
    }
    if (item.kind !== 'turn') continue;
    for (const step of item.steps.toReversed()) {
      for (const frame of step.frames.toReversed()) {
        if ('taskId' in frame && typeof frame.taskId === 'string') recordReferencedTask(frame.taskId);
        if (frame.kind === 'tool') {
          recordReferencedTask(taskByParentToolCall.get(frame.toolCallId));
          for (const ref of frame.agentRefs ?? []) recordReferencedTask(latestTaskByAgent.get(ref.agentId));
        }
      }
    }
  }
  const referencedTaskIds = new Set(referencedTaskOrder.keys());
  const priorityTaskCount = Math.max(
    1,
    Math.min(
      32,
      referencedTaskIds.size + snapshot.tasks.filter((task) => task.state === 'running' && !referencedTaskIds.has(task.taskId)).length,
    ),
  );
  const referencedTaskBytes = Math.max(1024, Math.min(TASK_ENTITY_MAX_BYTES, Math.floor((taskBudget - 2) / priorityTaskCount)));
  const unreferencedTaskBytes = Math.min(2048, referencedTaskBytes);
  const tasks = boundedCollection(snapshot.tasks, 'task', (task) => task.taskId,
    (task) => boundedEntity(task, { kind: 'task', id: task.taskId }, referencedTaskIds.has(task.taskId) || task.state === 'running' ? referencedTaskBytes : unreferencedTaskBytes),
    referencedTaskIds,
    (task) => task.state === 'running',
    32,
    referencedTaskOrder,
    taskBudget);
  const referencedPromptOrder = new Map<string, number>();
  for (const item of items.toReversed()) {
    if (item.kind !== 'turn' || item.promptId === undefined || referencedPromptOrder.has(item.promptId)) continue;
    referencedPromptOrder.set(item.promptId, referencedPromptOrder.size);
  }
  const referencedPromptIds = new Set(referencedPromptOrder.keys());
  const prompts = boundedCollection(snapshot.prompts, 'prompt', (prompt) => prompt.promptId,
    (prompt) => boundedEntity(prompt, { kind: 'prompt', id: prompt.promptId }, 2048, agentId),
    referencedPromptIds,
    (prompt) => prompt.status === 'running' || prompt.status === 'queued' || prompt.status === 'blocked',
    8,
    referencedPromptOrder);
  const referencedAttachmentOrder = new Map<string, number>();
  const recordReferencedAttachment = (id: string) => {
    if (!referencedAttachmentOrder.has(id)) referencedAttachmentOrder.set(id, referencedAttachmentOrder.size);
  };
  for (const item of items.toReversed()) {
    if (item.kind !== 'turn') continue;
    for (const step of item.steps.toReversed()) for (const frame of step.frames.toReversed()) {
      if ('attachmentIds' in frame) for (const id of frame.attachmentIds ?? []) recordReferencedAttachment(id);
    }
    for (const id of item.attachmentIds ?? []) recordReferencedAttachment(id);
  }
  const attachments = boundedCollection(snapshot.attachments, 'attachment', (attachment) => attachment.attachmentId,
    (attachment) => boundedAttachment(attachment, agentId, 2048), new Set(referencedAttachmentOrder.keys()),
    undefined, 64, referencedAttachmentOrder, attachmentBudget);
  const globals = { tasks, attachments, prompts, interactions, todos, meta };
  return {
    ...globals,
    items,
    toolCallCount: snapshot.toolCallCount,
    toolCallCountKnown: snapshot.toolCallCountKnown,
    hasMoreOlder: snapshot.hasMoreOlder === true || items.length < snapshot.items.length,
    olderCursor: (snapshot.hasMoreOlder === true || items.length < snapshot.items.length) && items.length > 0 ? wireHistoryAnchor(itemKey(items[0]!)) : undefined,
    globalCoverage: {
      version: 1,
      tasks: collectionCoverage(tasks.length, snapshot.tasks.length),
      attachments: collectionCoverage(attachments.length, snapshot.attachments.length),
      prompts: collectionCoverage(prompts.length, snapshot.prompts.length),
      interactions: collectionCoverage(interactions.length, snapshot.interactions.length),
      todos: collectionCoverage(todos.length, snapshot.todos.length),
    },
  };
}

export function boundedTranscriptResponse(response: TranscriptResponse, direction: 'head' | 'tail' = 'tail', windowBytes = TRANSCRIPT_WINDOW_BYTES): TranscriptResponse {
  const snapshot = boundedTranscriptSnapshot({
    items: response.items,
    tasks: response.tasks,
    interactions: response.interactions,
    attachments: response.attachments,
    todos: response.todos,
    prompts: response.prompts,
    meta: response.meta,
    hasMoreOlder: direction === 'tail' ? response.has_more : true,
    toolCallCount: response.tool_call_count,
  }, response.agent_id, direction, windowBytes);
  const agents = response.agents.slice(0, 20).map((agent) => boundedEntity(agent, { kind: 'roster', id: agent.agentId }, 1024));
  const result = {
    ...response,
    ...snapshot,
    has_more: response.has_more || snapshot.items.length < response.items.length,
    next_cursor: (response.has_more || snapshot.items.length < response.items.length) && snapshot.items.length > 0
      ? wireHistoryAnchor(itemKey(direction === 'head' ? snapshot.items.at(-1)! : snapshot.items[0]!))
      : response.has_more && snapshot.items.length === 0 ? response.next_cursor : undefined,
    agents,
    pending_interactions: snapshot.interactions.filter((entry) => entry.state === 'pending').map((entry) => entry.interactionId),
    coverage: (direction === 'head' || snapshot.items.length < response.items.length) && response.coverage.kind !== 'unknown'
      ? { kind: 'tail' as const, fromTurnId: snapshot.items.find((item) => item.kind === 'turn')?.turnId, throughTurnId: snapshot.items.findLast((item) => item.kind === 'turn')?.turnId, hasMoreOlder: true }
      : response.coverage,
  };

  return result as TranscriptResponse;
}

export function itemKey(item: AgentTranscriptSnapshot['items'][number]): string { return `${item.kind}:${itemId(item)}`; }

const HISTORY_CURSOR_LIMIT = 512;

export function historyDigestAnchor(value: string): string {
  return `~${createHash('sha256').update(value).digest('hex')}.${value.length}`;
}

export function wireHistoryAnchor(value: string): string {
  return value.length <= HISTORY_CURSOR_LIMIT ? value : historyDigestAnchor(value);
}

export function historyAnchorMatches(itemKeyValue: string, anchor: string): boolean {
  if (itemKeyValue === anchor) return true;
  if (!anchor.startsWith('~')) return false;
  const split = anchor.lastIndexOf('.');
  if (split <= 1) return false;
  const hash = anchor.slice(1, split);
  const length = Number(anchor.slice(split + 1));
  if (hash.length !== 64 || !Number.isSafeInteger(length) || length !== itemKeyValue.length) return false;
  return createHash('sha256').update(itemKeyValue).digest('hex') === hash;
}

function nestedContentWindow(item: AgentTranscriptSnapshot['items'][number]): boolean {
  if (item.kind !== 'turn') return false;
  return item.steps.some((step) => step.frames.some((frame) => (frame.contentRefs?.length ?? 0) > 0));
}

const memoizedBoundedItems = new WeakMap<object, string>();
const memoizedBoundedTasks = new WeakMap<object, AgentTranscriptSnapshot['tasks'][number]>();
const memoizedJsonBytes = new WeakMap<object, number>();

function boundedPageTask(task: AgentTranscriptSnapshot['tasks'][number]): AgentTranscriptSnapshot['tasks'][number] {
  const hit = memoizedBoundedTasks.get(task);
  if (hit !== undefined) return hit;
  const projected = boundedEntity(task, { kind: 'task', id: task.taskId }, TASK_PAGE_SOURCE_BYTES);
  memoizedBoundedTasks.set(task, projected);
  memoizedBoundedTasks.set(projected, projected);
  return projected;
}

function cachedEntityBytes(value: object): number {
  const hit = memoizedJsonBytes.get(value);
  if (hit !== undefined) return hit;
  const computed = jsonBytes(value);
  memoizedJsonBytes.set(value, computed);
  return computed;
}

function boundedItem(item: AgentTranscriptSnapshot['items'][number], agentId: string, direction: 'head' | 'tail' = 'head'): AgentTranscriptSnapshot['items'][number] {
  const tag = `${agentId}\0${direction}`;
  if (memoizedBoundedItems.get(item) === tag) return item;
  if (item.kind === 'taskref' || (item.contentRefs?.length ?? 0) > 0 || nestedContentWindow(item)) {
    memoizedBoundedItems.set(item, tag);
    return item;
  }
  const preview = boundedEntity(item, { kind: item.kind, id: itemId(item) }, undefined, agentId, direction);
  const result = preview.kind === 'turn' ? rebindTurnContentRefs(preview) : preview;
  memoizedBoundedItems.set(result, tag);
  return result;
}

export function boundedTranscriptPageSource(snapshot: AgentTranscriptSnapshot, agentId: string, direction: 'head' | 'tail' = 'head'): AgentTranscriptSnapshot {
  return {
    ...snapshot,
    items: snapshot.items.map((item) => boundedItem(item, agentId, direction)),
    tasks: snapshot.tasks.map(boundedPageTask),
    attachments: snapshot.attachments.map((value) => boundedAttachment(value, agentId)),
    prompts: snapshot.prompts.map((value) => boundedEntity(value, { kind: 'prompt', id: value.promptId }, undefined, agentId)),
    interactions: snapshot.interactions.map((value) => boundedEntity(value, { kind: 'interaction', id: value.interactionId })),
    todos: snapshot.todos.map((value) => boundedEntity(value, { kind: 'todo', id: value.todoId })),
    meta: boundedEntity(snapshot.meta, { kind: 'meta', id: '' }),
  };
}

function boundedItems(items: AgentTranscriptSnapshot['items'], budget: number, direction: 'head' | 'tail', agentId: string): AgentTranscriptSnapshot['items'] {
  const selected: AgentTranscriptSnapshot['items'][number][] = [];
  let bytes = 2;
  for (let offset = 0; offset < items.length; offset += 1) {
    const item = items[direction === 'head' ? offset : items.length - 1 - offset]!;
    const projected = boundedItem(item, agentId, direction);
    const size = cachedEntityBytes(projected) + 1;
    if (selected.length > 0 && bytes + size > budget) break;
    selected.push(projected);
    bytes += size;
  }
  return direction === 'head' ? selected : selected.toReversed();
}

function boundedCollection<T extends object>(
  values: readonly T[],
  kind: 'task' | 'attachment' | 'prompt' | 'interaction' | 'todo',
  id: (value: T) => string,
  project?: (value: T) => T,
  required: ReadonlySet<string> = new Set(),
  priority?: (value: T) => boolean,
  maxItems?: number,
  requiredOrder?: ReadonlyMap<string, number>,
  maxCollectionBytes?: number,
): T[] {
  if (values.length === 0) return [];
  const selected = new Map<string, T>();
  const entityBytes = kind === 'todo' ? ENTITY_BYTES : 2048;
  const collectionBytes = maxCollectionBytes ?? (kind === 'todo' ? ENTITY_BYTES + 3 : GLOBAL_COLLECTION_BYTES);
  const requiredValues: T[] = [];
  if (required.size > 0) {
    for (const value of values) {
      if (required.has(id(value))) requiredValues.push(value);
    }
  }
  const orderedRequired = requiredOrder === undefined || requiredValues.length <= 1
    ? requiredValues
    : requiredValues.toSorted((left, right) =>
      (requiredOrder.get(id(left)) ?? Number.MAX_SAFE_INTEGER) - (requiredOrder.get(id(right)) ?? Number.MAX_SAFE_INTEGER));
  let bytes = 2;
  const admit = (value: T, isRequired: boolean): boolean => {
    if (maxItems !== undefined && selected.size >= maxItems) return false;
    if (!isRequired && priority === undefined && selected.size >= 8) return false;
    const projected = (value as import('@kiki/transcript').ContentWindow).contentRefs !== undefined ? value
      : project?.(value) ?? boundedEntity(value, { kind, id: id(value) }, entityBytes);
    const size = cachedEntityBytes(projected) + 1;
    if (bytes + size > collectionBytes) return true;
    selected.set(id(value), projected);
    bytes += size;
    return true;
  };
  if (priority === undefined) {
    for (const value of orderedRequired) {
      if (!admit(value, true)) break;
    }
    if ((maxItems === undefined || selected.size < maxItems) && selected.size < 8) {
      for (let index = values.length - 1; index >= 0; index -= 1) {
        const value = values[index]!;
        if (required.has(id(value))) continue;
        if (!admit(value, false)) break;
      }
    }
  } else {
    let full = false;
    for (const value of orderedRequired) {
      if (priority(value) !== true) continue;
      if (!admit(value, true)) { full = true; break; }
    }
    if (!full) {
      for (const value of values) {
        if (required.has(id(value)) || priority(value) !== true) continue;
        if (!admit(value, false)) { full = true; break; }
      }
    }
    if (!full) {
      for (const value of orderedRequired) {
        if (priority(value) === true) continue;
        if (!admit(value, true)) { full = true; break; }
      }
    }
    if (!full) {
      for (let index = values.length - 1; index >= 0; index -= 1) {
        const value = values[index]!;
        if (required.has(id(value)) || priority(value) === true) continue;
        if (!admit(value, false)) break;
      }
    }
  }
  if (selected.size === 0) return [];
  const result: T[] = [];
  for (const value of values) {
    const projected = selected.get(id(value));
    if (projected !== undefined) result.push(projected);
  }
  return result;
}

function collectionCoverage(returned: number, total: number) { return { returned, total, hasMore: returned < total }; }

interface CanonicalFrameContext {
  readonly frame: TranscriptFrame;
  readonly stepIndex: number;
  readonly frameIndex: number;
  readonly omitted: boolean;
}

type FrameLookupCache = Map<string, CanonicalFrameContext | undefined>;

interface AppendAnalysis {
  readonly previewKey?: string;
  readonly frameContext?: CanonicalFrameContext;
  readonly task?: NonNullable<ReturnType<AgentTranscript['getTask']>>;
  readonly oversized: boolean;
}

function frameContextKey(turnId: string, stepId: string, frameId: string): string {
  return `${turnId}\0${stepId}\0${frameId}`;
}

function canonicalFrame(transcript: AgentTranscript, turnId: string, stepId: string, frameId: string): CanonicalFrameContext | undefined {
  const turn = transcript.getTurn(turnId);
  const stepIndex = turn?.steps.findLastIndex((candidate) => candidate.stepId === stepId) ?? -1;
  const step = stepIndex < 0 ? undefined : turn?.steps[stepIndex];
  const frameIndex = step?.frames.findLastIndex((candidate) => candidate.frameId === frameId) ?? -1;
  if (step === undefined || frameIndex < 0) return undefined;
  return {
    frame: step.frames[frameIndex]!,
    stepIndex,
    frameIndex,
    omitted: stepIndex < Math.max(0, (turn?.steps.length ?? 0) - 8) || frameIndex < Math.max(0, step.frames.length - 8),
  };
}

function lookupCanonicalFrame(
  transcript: AgentTranscript,
  turnId: string,
  stepId: string,
  frameId: string,
  cache?: FrameLookupCache,
): CanonicalFrameContext | undefined {
  if (cache === undefined) return canonicalFrame(transcript, turnId, stepId, frameId);
  const key = frameContextKey(turnId, stepId, frameId);
  if (cache.has(key)) return cache.get(key);
  const context = canonicalFrame(transcript, turnId, stepId, frameId);
  cache.set(key, context);
  return context;
}

function isOversizedTaskAppend(op: Extract<TranscriptOperation, { op: 'append' }>): boolean {
  return op.offset >= 1024 || op.text.length > 8192 || (op.text.length > 1365 && jsonBytes(op.text) > 8192);
}

function isOversizedFrameAppend(
  op: Extract<TranscriptOperation, { op: 'append' }>,
  context: NonNullable<ReturnType<typeof canonicalFrame>>,
): boolean {
  const frame = context.frame;
  const proseFrame = frame.kind === 'text' || frame.kind === 'thinking';
  const byteLimit = proseFrame ? 16 * 1024 : 1024;
  if (context.omitted || op.offset >= byteLimit || op.text.length > 8192 || (op.text.length > 1365 && jsonBytes(op.text) > 8192)) return true;
  const currentText = frame.kind === 'text' || frame.kind === 'thinking'
    ? frame.text
    : frame.kind === 'tool'
      ? frame.inputText
      : undefined;
  return currentText !== undefined && currentText.length * 6 > byteLimit && jsonBytes(currentText) > byteLimit;
}

function analyzeAppend(
  op: Extract<TranscriptOperation, { op: 'append' }>,
  transcript: AgentTranscript,
  frameCache?: FrameLookupCache,
): AppendAnalysis {
  if (op.target.type === 'task') {
    const task = transcript.getTask(op.target.taskId);
    const oversized = task !== undefined && isOversizedTaskAppend(op);
    return {
      oversized,
      ...(task === undefined ? {} : { task }),
      ...(oversized ? { previewKey: `task\0${op.target.taskId}` } : {}),
    };
  }
  const target = op.target;
  const context = lookupCanonicalFrame(transcript, target.turnId, target.stepId, target.frameId, frameCache);
  if (context === undefined) return { oversized: false };
  const oversized = isOversizedFrameAppend(op, context);
  return {
    frameContext: context,
    oversized,
    ...(oversized ? { previewKey: `frame\0${target.turnId}\0${target.stepId}\0${target.frameId}` } : {}),
  };
}

/** Returns a stable target key when an append op would be converted into a bounded preview upsert. */
export function oversizedAppendPreviewKey(op: TranscriptOperation, transcript: AgentTranscript): string | undefined {
  if (op.op !== 'append') return undefined;
  return analyzeAppend(op, transcript).previewKey;
}

/** Identifies a batch consisting solely of oversized preview-converting appends for one target. */
export function singleOversizedAppendBatch(
  ops: readonly TranscriptOperation[],
  transcript: AgentTranscript,
): { readonly previewKey: string; readonly latestOp: Extract<TranscriptOperation, { op: 'append' }>; readonly minGrade: 'delta'; readonly startOffset: number } | undefined {
  if (ops.length === 0) return undefined;
  let previewKey: string | undefined;
  let latestOp: Extract<TranscriptOperation, { op: 'append' }> | undefined;
  let startOffset: number | undefined;
  const frameCache: FrameLookupCache | undefined = ops.length > 1 ? new Map() : undefined;
  for (const op of ops) {
    if (op.op !== 'append') return undefined;
    const key = analyzeAppend(op, transcript, frameCache).previewKey;
    if (key === undefined) return undefined;
    if (previewKey === undefined) {
      previewKey = key;
      startOffset = op.offset;
    } else if (previewKey !== key) return undefined;
    latestOp = op;
  }
  return previewKey === undefined || latestOp === undefined || startOffset === undefined
    ? undefined
    : { previewKey, latestOp, minGrade: 'delta', startOffset };
}

/** Identifies a batch consisting solely of replaceable running tool-frame upserts for one target. */
export function singleReplaceableToolUpsertBatch(
  ops: readonly TranscriptOperation[],
  transcript: AgentTranscript,
): { readonly previewKey: string; readonly latestOp: Extract<TranscriptOperation, { op: 'frame.upsert' }>; readonly minGrade: 'block' } | undefined {
  if (ops.length === 0) return undefined;
  let previewKey: string | undefined;
  let latestOp: Extract<TranscriptOperation, { op: 'frame.upsert' }> | undefined;
  const frameCache: FrameLookupCache | undefined = ops.length > 1 ? new Map() : undefined;
  for (const op of ops) {
    if (op.op !== 'frame.upsert' || op.frame.kind !== 'tool' || op.frame.state !== 'running') return undefined;
    const oversizedInput = op.frame.inputText !== undefined && (
      op.frame.inputText.length > 1024 ||
      (op.frame.inputText.length > 170 && jsonBytes(op.frame.inputText) > 1024)
    );
    if (!oversizedInput && op.frame.progress === undefined) return undefined;
    const context = lookupCanonicalFrame(transcript, op.turnId, op.stepId, op.frame.frameId, frameCache);
    if (context === undefined || context.frame.kind !== 'tool' || context.frame.state !== 'running') return undefined;
    const key = `tool-upsert\0${op.turnId}\0${op.stepId}\0${op.frame.frameId}`;
    if (previewKey === undefined) previewKey = key;
    else if (previewKey !== key) return undefined;
    latestOp = op;
  }
  return previewKey === undefined || latestOp === undefined ? undefined : { previewKey, latestOp, minGrade: 'block' };
}

function withFrameIndices(op: Extract<TranscriptOperation, { op: 'append' }>, context: ReturnType<typeof canonicalFrame>): TranscriptOperation {
  return context === undefined ? op : { ...op, stepIndex: context.stepIndex, frameIndex: context.frameIndex };
}

function attachAppendBaseProof(
  frame: import('@kiki/transcript').TranscriptFrame,
  canonical: import('@kiki/transcript').TranscriptFrame,
  baseOffset: number,
): import('@kiki/transcript').TranscriptFrame {
  if (baseOffset <= 0 || frame.contentRefs === undefined || frame.contentRefs.length === 0) return frame;
  const field = canonical.kind === 'text' || canonical.kind === 'thinking'
    ? 'text'
    : canonical.kind === 'tool'
      ? 'inputText'
      : undefined;
  if (field === undefined) return frame;
  const fullText = canonical.kind === 'text' || canonical.kind === 'thinking'
    ? canonical.text
    : canonical.kind === 'tool'
      ? canonical.inputText
      : undefined;
  if (typeof fullText !== 'string' || baseOffset >= fullText.length) return frame;
  let changed = false;
  const baseRevision = contentRevision(fullText.slice(0, baseOffset));
  const contentRefs = frame.contentRefs.map((ref) => {
    if (ref.kind !== 'text' || ref.direction === 'backward' || ref.path.length !== 1 || ref.path[0] !== field) return ref;
    changed = true;
    return { ...ref, baseRevision, baseTotal: baseOffset };
  });
  return changed ? { ...frame, contentRefs } : frame;
}

export function boundedTranscriptOps(ops: readonly TranscriptOperation[], transcript: AgentTranscript, entityBytes?: number): TranscriptOperation[] {
  if (ops.length === 0) return [];
  let skipIndices: Set<number> | undefined;
  let firstOversizedOffset: Map<number, number> | undefined;
  const frameCache: FrameLookupCache | undefined = ops.length > 1 ? new Map() : undefined;
  const appendAnalyses = ops.length > 1 ? new Map<number, AppendAnalysis>() : undefined;
  if (appendAnalyses !== undefined) {
    const lastOversizedIndex = new Map<string, number>();
    const firstOversizedOffsetByKey = new Map<string, number>();
    for (let index = 0; index < ops.length; index += 1) {
      const op = ops[index]!;
      if (op.op === 'reset') {
        lastOversizedIndex.clear();
        firstOversizedOffsetByKey.clear();
      } else if (op.op === 'append') {
        const analysis = analyzeAppend(op, transcript, frameCache);
        appendAnalyses.set(index, analysis);
        const key = analysis.previewKey;
        if (key !== undefined) {
          const prev = lastOversizedIndex.get(key);
          if (prev !== undefined) {
            skipIndices ??= new Set();
            skipIndices.add(prev);
          } else {
            firstOversizedOffsetByKey.set(key, op.offset);
          }
          lastOversizedIndex.set(key, index);
        } else {
          const targetKey = op.target.type === 'task'
            ? `task\0${op.target.taskId}`
            : `frame\0${op.target.turnId}\0${op.target.stepId}\0${op.target.frameId}`;
          lastOversizedIndex.delete(targetKey);
          firstOversizedOffsetByKey.delete(targetKey);
        }
      } else if (op.op === 'frame.remove') {
        const key = `frame\0${op.turnId}\0${op.stepId}\0${op.frameId}`;
        lastOversizedIndex.delete(key);
        firstOversizedOffsetByKey.delete(key);
      } else if (op.op === 'frame.upsert') {
        const key = `frame\0${op.turnId}\0${op.stepId}\0${op.frame.frameId}`;
        lastOversizedIndex.delete(key);
        firstOversizedOffsetByKey.delete(key);
      } else if (op.op === 'task.upsert') {
        const key = `task\0${op.task.taskId}`;
        lastOversizedIndex.delete(key);
        firstOversizedOffsetByKey.delete(key);
      }
    }
    for (const [key, index] of lastOversizedIndex) {
      const offset = firstOversizedOffsetByKey.get(key);
      if (offset !== undefined) {
        firstOversizedOffset ??= new Map();
        firstOversizedOffset.set(index, offset);
      }
    }
  }
  const result: TranscriptOperation[] = [];
  for (let index = 0; index < ops.length; index += 1) {
    if (skipIndices?.has(index) === true) continue;
    const op = ops[index]!;
    switch (op.op) {
      case 'reset':
        result.push({ ...op, snapshot: boundedTranscriptSnapshot(op.snapshot, transcript.agentId) });
        break;
      case 'turn.upsert':
        result.push({ ...op, turn: boundedEntity(op.turn, { kind: 'turn', id: op.turn.turnId }, undefined, transcript.agentId, 'tail') });
        break;
      case 'frame.upsert': {
        const context = lookupCanonicalFrame(transcript, op.turnId, op.stepId, op.frame.frameId, frameCache);
        result.push({
          ...op,
          stepIndex: context?.stepIndex ?? op.stepIndex,
          frameIndex: context?.frameIndex ?? op.frameIndex,
          frame: boundedEntity(op.frame, { kind: 'frame', id: op.frame.frameId, turnId: op.turnId, stepId: op.stepId }, undefined, transcript.agentId),
        });
        break;
      }
      case 'task.upsert':
        result.push({ ...op, task: boundedEntity(op.task, { kind: 'task', id: op.task.taskId }, entityBytes) });
        break;
      case 'attachment.upsert':
        result.push({ ...op, attachment: boundedAttachment(op.attachment, transcript.agentId) });
        break;
      case 'prompt.upsert':
        result.push({ ...op, prompt: boundedEntity(op.prompt, { kind: 'prompt', id: op.prompt.promptId }, undefined, transcript.agentId) });
        break;
      case 'interaction.upsert':
        result.push({ ...op, interaction: boundedEntity(op.interaction, { kind: 'interaction', id: op.interaction.interactionId }) });
        break;
      case 'todo.upsert':
        result.push({ ...op, todo: boundedEntity(op.todo, { kind: 'todo', id: op.todo.todoId }) });
        break;
      case 'marker.upsert':
        result.push({ ...op, item: boundedEntity(op.item, { kind: 'marker', id: op.item.markerId }) });
        break;
      case 'meta.merge':
        result.push({ ...op, meta: boundedEntity(op.meta, { kind: 'meta', id: '' }) });
        break;
      case 'append': {
        const analysis = appendAnalyses?.get(index) ?? analyzeAppend(op, transcript, frameCache);
        if (op.target.type === 'task') {
          if (analysis.task !== undefined && analysis.oversized) {
            result.push({ op: 'task.upsert', task: boundedEntity(analysis.task, { kind: 'task', id: analysis.task.taskId }) });
            break;
          }
        } else {
          const context = analysis.frameContext;
          if (context !== undefined && analysis.oversized) {
            const projected = boundedEntity(context.frame, { kind: 'frame', id: context.frame.frameId, turnId: op.target.turnId, stepId: op.target.stepId }, undefined, transcript.agentId);
            const baseOffset = firstOversizedOffset?.get(index) ?? op.offset;
            result.push({
              op: 'frame.upsert',
              turnId: op.target.turnId,
              stepId: op.target.stepId,
              stepIndex: context.stepIndex,
              frameIndex: context.frameIndex,
              frame: attachAppendBaseProof(projected, context.frame, baseOffset),
            });
            break;
          }
          result.push(withFrameIndices(op, context));
          break;
        }
        result.push(op);
        break;
      }
      default:
        result.push(op);
        break;
    }
  }
  return result;
}
