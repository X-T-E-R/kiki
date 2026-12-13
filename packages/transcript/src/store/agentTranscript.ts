import type { AgentId, AttachmentId, InteractionId, PromptId, TaskId, TodoId, TurnId } from '../model/ids';
import type { TranscriptAttachment } from '../model/attachment';
import type { ToolCallFrame } from '../model/frame';
import type { TranscriptInteraction } from '../model/interaction';
import type { TranscriptItem } from '../model/item';
import type { TranscriptMeta } from '../model/meta';
import type { TranscriptPrompt } from '../model/prompt';
import type { TranscriptTask } from '../model/task';
import type { TranscriptTodo } from '../model/todo';
import type { TranscriptTurn } from '../model/turn';
import { transcriptResidentValueEquals } from '../ops/equality';
import {
  EMPTY_AGENT_STATE,
  applyBatchOperation,
  findItemIndex,
  type AgentState,
  type ApplyBatchScratch,
} from '../ops/apply';
import type {
  AgentTranscriptSnapshot,
  AppendOp,
  AppendTarget,
  AppliedOps,
  TranscriptChangeEvent,
  TranscriptDetailRef,
  TranscriptGlobalCoverage,
  TranscriptOperation,
} from '../ops/operation';

export type TranscriptListener = (event: TranscriptChangeEvent) => void;

export interface Disposable {
  dispose(): void;
}

export interface TranscriptToolCallLookup {
  readonly turnId: TurnId;
  readonly stepId: string;
  readonly frame: ToolCallFrame;
}

export interface TranscriptResidentLimits {
  readonly tailTurns: number;
  readonly maxBytes: number;
}

export interface TranscriptGlobalWindow {
  readonly taskLimit?: number;
  readonly attachmentLimit?: number;
  readonly promptLimit?: number;
  readonly taskOutputTailChars?: number;
  readonly attachmentSourceBytes?: number;
  readonly promptContentBytes?: number;
}

export interface TranscriptSnapshotOptions {
  readonly tailTurns?: number;
  readonly globalWindow?: TranscriptGlobalWindow;
}

export interface TranscriptResidentReport {
  readonly turns: number;
  readonly estimatedBytes: number;
  readonly trimmedTurns: number;
  readonly overBudget: boolean;
}

export interface DurableTurnReleaseGlobals {
  readonly tasks?: readonly TranscriptTask[];
  readonly attachments?: readonly TranscriptAttachment[];
  readonly prompts?: readonly TranscriptPrompt[];
}

const mapValuesCache = new WeakMap<object, readonly unknown[]>();

function stableMapValues<K, V>(map: ReadonlyMap<K, V>): readonly V[] {
  const cached = mapValuesCache.get(map as object);
  if (cached !== undefined) return cached as readonly V[];
  const values = Object.freeze([...map.values()]);
  mapValuesCache.set(map as object, values);
  return values;
}

function windowMeta({ meta, items }: AgentState): TranscriptMeta {
  if (meta.branchStartOrdinal !== undefined) return meta;
  const base = items.findLastIndex(item => item.kind === 'marker' && item.marker === 'branch.base');
  if (base < 0) return meta;
  const first = items.find((item, index): item is TranscriptTurn => index > base && item.kind === 'turn');
  return first === undefined ? meta : { ...meta, branchStartOrdinal: first.ordinal };
}

export class AgentTranscript {
  #state: AgentState = EMPTY_AGENT_STATE;
  #trimmedTurns = 0;
  #tailEvicted = false;
  readonly #listeners = new Set<TranscriptListener>();
  readonly #appendDirty = new Set<string>();
  readonly #toolCalls = new Map<string, TranscriptToolCallLookup>();
  readonly #toolCallIdByFrame = new Map<string, string>();

  constructor(
    readonly agentId: AgentId,
    readonly residentLimits?: TranscriptResidentLimits,
  ) {}

  /** Full load == applying a reset: there is no second seeding path. */
  receive(ops: readonly TranscriptOperation[]): AppliedOps {
    return this.apply(ops);
  }

  /**
   * The single convergence path. Returns the accepted ops plus a gap signal
   * when an `append` could not land (the caller's policy decides to ignore or
   * re-snapshot). Emits exactly one `onChange` batch when anything changed.
   */
  apply(ops: readonly TranscriptOperation[]): AppliedOps {
    const accepted: TranscriptOperation[] = [];
    let gap: AppliedOps['gap'];
    let toolCallCountDelta = 0;
    let toolCallCountDeltaKnown = true;
    let state = this.#state;
    const scratch: ApplyBatchScratch = { ownedSteps: new WeakSet() };
    for (let index = 0; index < ops.length;) {
      const first = ops[index];
      if (first === undefined) break;
      const run = coalesceAppendRun(state, ops, index);
      const op = run.op;
      const result = applyBatchOperation(state, op, scratch);
      if (result.gap) {
        gap = { target: (op as { target: AppendTarget }).target, ...result.gap };
        index = run.nextIndex;
        continue;
      }
      if (result.toolCallCountDelta === undefined) {
        toolCallCountDeltaKnown = false;
      } else if (result.changed && toolCallCountDeltaKnown) {
        toolCallCountDelta += result.toolCallCountDelta;
      }
      const key = appendTargetKey(op);
      if (!result.changed) {
        if (
          key !== undefined &&
          (op.op === 'frame.upsert' || op.op === 'task.upsert') &&
          this.#appendDirty.delete(key)
        ) {
          accepted.push(...run.originals);
        }
        index = run.nextIndex;
        continue;
      }
      state = result.state;
      this.syncToolCallIndex(op, state);
      accepted.push(...run.originals);
      if (op.op === 'append' && key !== undefined) this.#appendDirty.add(key);
      else if (key !== undefined) this.#appendDirty.delete(key);
      else if (op.op === 'reset' || op.op === 'items.remove') this.#appendDirty.clear();
      if (op.op === 'reset') this.#tailEvicted = false;
      index = run.nextIndex;
    }
    this.#state = state;
    if (accepted.length > 0) {
      const event: TranscriptChangeEvent = { agentId: this.agentId, ops: accepted };
      for (const listener of this.#listeners) listener(event);
    }
    return {
      accepted,
      toolCallCountDelta: toolCallCountDeltaKnown ? toolCallCountDelta : undefined,
      gap,
    };
  }

  onChange(listener: TranscriptListener): Disposable {
    this.#listeners.add(listener);
    return { dispose: () => void this.#listeners.delete(listener) };
  }

  getItems(): readonly TranscriptItem[] {
    return this.#state.items;
  }

  getTurn(turnId: TurnId): TranscriptTurn | undefined {
    const index = findItemIndex(this.#state.items, turnId);
    if (index < 0) return undefined;
    const item = this.#state.items[index];
    return item?.kind === 'turn' ? item : undefined;
  }

  getToolCall(toolCallId: string): TranscriptToolCallLookup | undefined {
    return this.#toolCalls.get(toolCallId);
  }

  getTasks(): ReadonlyMap<TaskId, TranscriptTask> {
    return this.#state.tasks;
  }

  getTask(taskId: TaskId): TranscriptTask | undefined {
    return this.#state.tasks.get(taskId);
  }

  getInteractions(): ReadonlyMap<InteractionId, TranscriptInteraction> {
    return this.#state.interactions;
  }

  getInteraction(interactionId: InteractionId): TranscriptInteraction | undefined {
    return this.#state.interactions.get(interactionId);
  }

  getAttachments(): ReadonlyMap<AttachmentId, TranscriptAttachment> {
    return this.#state.attachments;
  }

  getAttachment(attachmentId: AttachmentId): TranscriptAttachment | undefined {
    return this.#state.attachments.get(attachmentId);
  }

  getTodos(): ReadonlyMap<TodoId, TranscriptTodo> {
    return this.#state.todos;
  }

  getTodo(todoId: TodoId): TranscriptTodo | undefined {
    return this.#state.todos.get(todoId);
  }

  getPrompts(): ReadonlyMap<PromptId, TranscriptPrompt> {
    return this.#state.prompts;
  }

  getPrompt(promptId: PromptId): TranscriptPrompt | undefined {
    return this.#state.prompts.get(promptId);
  }

  getMeta(): TranscriptMeta {
    return this.#state.meta;
  }

  listPendingInteractions(): readonly InteractionId[] {
    return [...this.#state.pendingInteractions];
  }

  get hasMoreOlder(): boolean {
    return this.#state.hasMoreOlder;
  }

  noteOlderHistory(): void {
    if (this.#state.hasMoreOlder) return;
    this.#state = { ...this.#state, hasMoreOlder: true };
  }

  /** Record whether history older than the resident items exists, without emitting a change. */
  setHasMoreOlder(hasMoreOlder: boolean): void {
    if (this.#state.hasMoreOlder === hasMoreOlder) return;
    this.#state = { ...this.#state, hasMoreOlder };
  }

  /**
   * Replace the resident item sequence, keeping every other entity, as one change batch. A client that places
   * paged history or releases old turns itself uses it; it is residency, not a logical deletion, so removal
   * bookkeeping and the global tool-call count carry over. Items whose revision did not change keep their
   * hydrated bodies. Returns whether anything changed.
   */
  replaceItems(items: readonly TranscriptItem[], hasMoreOlder: boolean): boolean {
    if (items === this.#state.items) {
      const changed = hasMoreOlder !== this.#state.hasMoreOlder;
      this.setHasMoreOlder(hasMoreOlder);
      return changed;
    }
    const snapshot = this.snapshot();
    const streamed = [...this.#appendDirty];
    const changed = this.apply([{
      op: 'reset',
      agentId: this.agentId,
      snapshot: { ...snapshot, items, hasMoreOlder, meta: windowMeta(this.#state) },
      coverage: hasMoreOlder ? { kind: 'tail', hasMoreOlder: true } : { kind: 'full', hasMoreOlder: false },
    }]).accepted.length > 0;
    const resident = this.#state.items.flatMap((item) => item.kind === 'turn' ? [`frame:${item.turnId}:`] : []);
    for (const key of streamed) {
      if (key.startsWith('task:') || resident.some((prefix) => key.startsWith(prefix))) this.#appendDirty.add(key);
    }
    return changed;
  }

  /**
   * Release every resident item before the given turn; older history then counts as not loaded. Returns the
   * released items, or none when the turn is not resident or nothing precedes it.
   */
  releaseBefore(turnId: TurnId): readonly TranscriptItem[] {
    const items = this.#state.items;
    const start = items.findIndex((item) => item.kind === 'turn' && item.turnId === turnId);
    if (start <= 0) return [];
    const released = items.slice(0, start);
    this.replaceItems(items.slice(start), true);
    return released;
  }

  /** Materialize current state (optionally windowed to the newest turns). */
  snapshot(options: TranscriptSnapshotOptions = {}): AgentTranscriptSnapshot {
    let items = this.#state.items;
    let hasMoreOlder = this.#state.hasMoreOlder;
    if (options.tailTurns !== undefined) {
      const tailTurns = Math.max(0, options.tailTurns);
      let seen = 0;
      let start = items.length;
      let trimmed = false;
      for (let i = items.length - 1; i >= 0; i -= 1) {
        const entry = items[i];
        if (entry?.kind !== 'turn') continue;
        seen += 1;
        if (seen <= tailTurns) start = i;
        else {
          trimmed = true;
          break;
        }
      }
      if (trimmed || this.#trimmedTurns > 0 || hasMoreOlder && start > 0 && start < items.length) {
        items = tailTurns === 0 ? [] : items.slice(start);
        hasMoreOlder = true;
      }
    }
    const globals: WindowedGlobals = options.globalWindow === undefined
      ? {
          tasks: stableMapValues(this.#state.tasks),
          attachments: stableMapValues(this.#state.attachments),
          prompts: stableMapValues(this.#state.prompts),
          taskRefs: [],
          attachmentRefs: [],
          promptRefs: [],
          coverage: {
            version: 1,
            tasks: coverageFor(this.#state.tasks.size, this.#state.tasks.size),
            attachments: coverageFor(this.#state.attachments.size, this.#state.attachments.size),
            prompts: coverageFor(this.#state.prompts.size, this.#state.prompts.size),
          },
        }
      : windowGlobals(this.#state, items, options.globalWindow);
    return {
      items,
      tasks: globals.tasks,
      interactions: stableMapValues(this.#state.interactions),
      attachments: globals.attachments,
      todos: stableMapValues(this.#state.todos),
      prompts: globals.prompts,
      ...(options.globalWindow === undefined ? {} : {
        taskRefs: globals.taskRefs,
        attachmentRefs: globals.attachmentRefs,
        promptRefs: globals.promptRefs,
        globalCoverage: globals.coverage,
      }),
      toolCallCount: this.#state.toolCallCount,
      toolCallCountKnown: this.#state.toolCallCount !== undefined,
      meta: options.tailTurns === undefined ? this.#state.meta : windowMeta(this.#state),
      hasMoreOlder,
    };
  }

  residentReport(): TranscriptResidentReport {
    const turns = this.#state.items.filter((item) => item.kind === 'turn').length;
    const estimatedBytes = estimateResidentStateBytes(this.#state);
    const limits = this.residentLimits;
    return {
      turns,
      estimatedBytes,
      trimmedTurns: this.#trimmedTurns,
      overBudget: limits !== undefined &&
        (estimatedBytes > limits.maxBytes || turns > limits.tailTurns),
    };
  }

  /** Whether durable residency trimming evicted the newest tail or left an older unreleasable turn before an evicted newer turn. */
  get hasEvictedTail(): boolean {
    return this.#tailEvicted;
  }

  /** Release only completed entities reproduced from durable history; this is residency, not a logical deletion. */
  releaseDurableHistory(durable: AgentTranscriptSnapshot, limits: TranscriptResidentLimits): readonly string[] {
    const durableTurns = new Map(
      durable.items.filter((item): item is TranscriptTurn => item.kind === 'turn').map((turn) => [turn.turnId, turn]),
    );
    if (durableTurns.size === 0) return [];
    return this.releaseDurableMatchedTurns(
      (item) => {
        const persisted = durableTurns.get(item.turnId);
        return persisted !== undefined && sameResidentEntity(item, persisted);
      },
      limits,
      durable.tasks,
      durable.attachments,
      durable.prompts,
    );
  }

  /** Release a batch of proven completed turns whose resident object identity is unchanged; this is residency, not a logical deletion. */
  releaseDurableTurns(
    turns: ReadonlySet<TranscriptTurn> | readonly TranscriptTurn[],
    limits: TranscriptResidentLimits,
    durableGlobals?: DurableTurnReleaseGlobals,
  ): readonly string[] {
    const candidates: ReadonlySet<TranscriptTurn> = turns instanceof Set ? turns : new Set(turns);
    if (candidates.size === 0) return [];
    return this.releaseDurableMatchedTurns(
      (item) => candidates.has(item),
      limits,
      durableGlobals?.tasks ?? [],
      durableGlobals?.attachments ?? [],
      durableGlobals?.prompts ?? [],
    );
  }

  private releaseDurableMatchedTurns(
    matches: (turn: TranscriptTurn) => boolean,
    limits: TranscriptResidentLimits,
    durableTasks: readonly TranscriptTask[],
    durableAttachments: readonly TranscriptAttachment[],
    durablePrompts: readonly TranscriptPrompt[],
  ): readonly string[] {
    let turns = 0;
    let newest: TranscriptTurn | undefined;
    for (const item of this.#state.items) {
      if (item.kind !== 'turn') continue;
      turns += 1;
      newest = item;
    }
    let bytes = estimateResidentStateBytes(this.#state);
    const released: string[] = [];
    for (const item of this.#state.items) {
      if (turns <= limits.tailTurns && bytes <= limits.maxBytes) break;
      if (item.kind !== 'turn' || item.state === 'running' || (item === newest && limits.tailTurns > 0)) continue;
      if (!matches(item)) continue;
      released.push(item.turnId);
      turns -= 1;
      bytes -= estimateResidentValueBytes(item);
    }
    if (released.length === 0) return released;
    const ids = new Set(released);
    let maxReleasedOrdinal = -1;
    for (const item of this.#state.items) {
      if (item.kind === 'turn' && ids.has(item.turnId) && item.ordinal > maxReleasedOrdinal) {
        maxReleasedOrdinal = item.ordinal;
      }
    }
    const items = this.#state.items.filter((item) => item.kind !== 'turn' || !ids.has(item.turnId));
    if (
      (newest !== undefined && ids.has(newest.turnId)) ||
      (maxReleasedOrdinal >= 0 && items.some((item) => item.kind === 'turn' && item.ordinal < maxReleasedOrdinal))
    ) {
      this.#tailEvicted = true;
    }
    const selected = windowGlobals(this.#state, items, {
      taskLimit: limits.tailTurns,
      attachmentLimit: limits.tailTurns,
      promptLimit: limits.tailTurns,
    });
    const tasks = retainResidentEntities(
      this.#state.tasks,
      durableTasks,
      (task) => task.taskId,
      new Set(selected.tasks.map((task) => task.taskId)),
    );
    const attachments = retainResidentEntities(
      this.#state.attachments,
      durableAttachments,
      (attachment) => attachment.attachmentId,
      new Set(selected.attachments.map((attachment) => attachment.attachmentId)),
    );
    const prompts = retainResidentEntities(
      this.#state.prompts,
      durablePrompts,
      (prompt) => prompt.promptId,
      new Set(selected.prompts.map((prompt) => prompt.promptId)),
    );
    this.#state = { ...this.#state, items, tasks, attachments, prompts, meta: windowMeta(this.#state), hasMoreOlder: true };
    this.rebuildToolCallIndex(items);
    this.#trimmedTurns += released.length;
    if (this.#appendDirty.size > 0) {
      const hasColonTurnId = released.some((turnId) => turnId.includes(':'));
      for (const key of this.#appendDirty) {
        if (key.startsWith('task:')) {
          if (!tasks.has(key.slice(5))) this.#appendDirty.delete(key);
          continue;
        }
        if (!key.startsWith('frame:')) continue;
        if (!hasColonTurnId) {
          const end = key.indexOf(':', 6);
          if (end > 6 && ids.has(key.slice(6, end))) this.#appendDirty.delete(key);
        } else if (released.some((turnId) => key.startsWith(`frame:${turnId}:`))) {
          this.#appendDirty.delete(key);
        }
      }
    }
    return released;
  }

  private syncToolCallIndex(op: TranscriptOperation, state: AgentState): void {
    if (op.op === 'reset') {
      this.rebuildToolCallIndex(state.items);
      return;
    }
    if (op.op === 'items.remove') {
      const removed = new Set(op.ids);
      for (const [toolCallId, hit] of this.#toolCalls) {
        if (!removed.has(hit.turnId)) continue;
        this.#toolCalls.delete(toolCallId);
        this.#toolCallIdByFrame.delete(toolFrameKey(hit.turnId, hit.stepId, hit.frame.frameId));
      }
      return;
    }
    if (op.op === 'frame.remove') {
      const key = toolFrameKey(op.turnId, op.stepId, op.frameId);
      const toolCallId = this.#toolCallIdByFrame.get(key);
      if (toolCallId !== undefined) this.#toolCalls.delete(toolCallId);
      this.#toolCallIdByFrame.delete(key);
      return;
    }
    if (op.op !== 'frame.upsert') return;
    const key = toolFrameKey(op.turnId, op.stepId, op.frame.frameId);
    const previousToolCallId = this.#toolCallIdByFrame.get(key);
    if (previousToolCallId !== undefined) this.#toolCalls.delete(previousToolCallId);
    this.#toolCallIdByFrame.delete(key);
    if (op.frame.kind !== 'tool') return;
    const prior = this.#toolCalls.get(op.frame.toolCallId);
    if (prior !== undefined) {
      this.#toolCallIdByFrame.delete(toolFrameKey(prior.turnId, prior.stepId, prior.frame.frameId));
    }
    const storedIndex = findItemIndex(state.items, op.turnId);
    const storedTurn = storedIndex >= 0 ? state.items[storedIndex] : undefined;
    const storedFrame = storedTurn?.kind === 'turn'
      ? storedTurn.steps.find((step) => step.stepId === op.stepId)?.frames.find((frame) => frame.frameId === op.frame.frameId)
      : undefined;
    const effective = storedFrame?.kind === 'tool' ? storedFrame : op.frame;
    this.#toolCalls.set(effective.toolCallId, {
      turnId: op.turnId,
      stepId: op.stepId,
      frame: effective,
    });
    this.#toolCallIdByFrame.set(key, effective.toolCallId);
  }

  private rebuildToolCallIndex(items: readonly TranscriptItem[]): void {
    this.#toolCalls.clear();
    this.#toolCallIdByFrame.clear();
    for (const item of items) {
      if (item.kind !== 'turn') continue;
      for (const step of item.steps) {
        for (const frame of step.frames) {
          if (frame.kind !== 'tool') continue;
          this.#toolCalls.set(frame.toolCallId, { turnId: item.turnId, stepId: step.stepId, frame });
          this.#toolCallIdByFrame.set(toolFrameKey(item.turnId, step.stepId, frame.frameId), frame.toolCallId);
        }
      }
    }
  }
}

/** Chooses the content of an item present both in a resident window and in an incoming run of items. */
export type TranscriptItemResolver = (resident: TranscriptItem, incoming: TranscriptItem) => TranscriptItem;

interface PlacedItem {
  readonly item: TranscriptItem;
  readonly anchor: number;
  readonly turn: boolean;
  readonly source: number;
  readonly order: number;
}

/**
 * Merge a server-ordered run of items into a server-ordered window. Turns are placed by ordinal. Every other item
 * keeps the place its own source gave it: before the next turn of that source, or, for items after the incoming
 * run's last turn, before the first resident turn that follows it. Within one place, incoming items precede
 * resident ones. An item present on both sides takes the incoming place and the content `resolve` returns;
 * repeated incoming items count once.
 */
export function placeTranscriptItems(
  resident: readonly TranscriptItem[],
  incoming: readonly TranscriptItem[],
  resolve: TranscriptItemResolver,
): readonly TranscriptItem[] {
  if (incoming.length === 0) return resident;
  const residentByKey = new Map(resident.map((item) => [itemKeyOf(item), item]));
  const seen = new Set<string>();
  const run: TranscriptItem[] = [];
  for (const item of incoming) {
    const key = itemKeyOf(item);
    if (seen.has(key)) continue;
    seen.add(key);
    const held = residentByKey.get(key);
    run.push(held === undefined ? item : resolve(held, item));
  }
  let lastRunTurn = Number.NEGATIVE_INFINITY;
  for (const item of run) if (item.kind === 'turn' && item.ordinal > lastRunTurn) lastRunTurn = item.ordinal;
  const following = resident.find((item) => item.kind === 'turn' && item.ordinal > lastRunTurn);
  const placed: PlacedItem[] = [];
  const place = (items: readonly TranscriptItem[], source: number, trailing: number, skip?: ReadonlySet<string>): void => {
    let next = trailing;
    const anchors: number[] = [];
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index]!;
      if (item.kind === 'turn') next = item.ordinal;
      anchors[index] = next;
    }
    items.forEach((item, order) => {
      if (skip?.has(itemKeyOf(item)) === true) return;
      placed.push({ item, anchor: anchors[order]!, turn: item.kind === 'turn', source, order });
    });
  };
  place(run, 0, following?.kind === 'turn' ? following.ordinal : Number.POSITIVE_INFINITY);
  place(resident, 1, Number.POSITIVE_INFINITY, seen);
  placed.sort((left, right) => left.anchor - right.anchor || Number(left.turn) - Number(right.turn) ||
    left.source - right.source || left.order - right.order);
  const items = placed.map((entry) => entry.item);
  return items.length === resident.length && items.every((item, index) => item === resident[index]) ? resident : items;
}

function itemKeyOf(item: TranscriptItem): string {
  if (item.kind === 'turn') return `turn:${item.turnId}`;
  if (item.kind === 'marker') return `marker:${item.markerId}`;
  return `taskref:${item.refId}`;
}

interface WindowedGlobals {
  readonly tasks: readonly TranscriptTask[];
  readonly attachments: readonly TranscriptAttachment[];
  readonly prompts: readonly TranscriptPrompt[];
  readonly taskRefs: readonly TranscriptDetailRef[];
  readonly attachmentRefs: readonly TranscriptDetailRef[];
  readonly promptRefs: readonly TranscriptDetailRef[];
  readonly coverage: TranscriptGlobalCoverage;
}

function sameResidentEntity(left: unknown, right: unknown): boolean {
  return transcriptResidentValueEquals(left, right);
}

function retainResidentEntities<K, V>(current: ReadonlyMap<K, V>, durable: readonly V[], id: (value: V) => K, keep: ReadonlySet<K>): ReadonlyMap<K, V> {
  const persisted = new Map(durable.map((value) => [id(value), value]));
  return new Map([...current].filter(([key, value]) => keep.has(key) || !persisted.has(key) || !sameResidentEntity(value, persisted.get(key))));
}

function windowGlobals(
  state: AgentState,
  items: readonly TranscriptItem[],
  limits: TranscriptGlobalWindow,
): WindowedGlobals {
  const taskIds = new Set<TaskId>();
  const attachmentIds = new Set<AttachmentId>();
  const promptIds = new Set<PromptId>();
  for (const item of items) {
    if (item.kind === 'taskref') taskIds.add(item.taskId);
    if (item.kind === 'marker' && item.marker === 'message.delivery') {
      const payload = item.payload as { readonly messageId?: unknown } | undefined;
      if (typeof payload?.messageId === 'string') {
        promptIds.add(payload.messageId);
        for (const [promptId, prompt] of state.prompts) {
          if (prompt.userMessageId === payload.messageId) promptIds.add(promptId);
        }
      }
    }
    if (item.kind !== 'turn') continue;
    if (item.promptId !== undefined) promptIds.add(item.promptId);
    for (const attachmentId of item.attachmentIds ?? []) attachmentIds.add(attachmentId);
    for (const step of item.steps) {
      for (const frame of step.frames) {
        if (frame.kind === 'text' || frame.kind === 'tool') {
          for (const attachmentId of frame.attachmentIds ?? []) attachmentIds.add(attachmentId);
        }
        if (frame.kind === 'tool' && frame.taskId !== undefined) taskIds.add(frame.taskId);
      }
    }
  }
  const taskSelection = selectWindow(
    state.tasks,
    taskIds,
    (task) => task.state === 'running',
    limits.taskLimit,
  );
  const attachmentSelection = selectWindow(state.attachments, attachmentIds, () => false, limits.attachmentLimit);
  const promptSelection = selectWindow(
    state.prompts,
    promptIds,
    (prompt) => prompt.status === 'running' || prompt.status === 'queued',
    limits.promptLimit,
  );
  const tasks = [...state.tasks.entries()]
    .filter(([taskId]) => taskSelection.has(taskId))
    .map(([, task]) => limitTask(task, limits.taskOutputTailChars ?? 1_024));
  const attachments = [...state.attachments.entries()]
    .filter(([attachmentId]) => attachmentSelection.has(attachmentId))
    .map(([, attachment]) => limitAttachment(attachment, limits.attachmentSourceBytes ?? 2_048));
  const prompts = [...state.prompts.entries()]
    .filter(([promptId]) => promptSelection.has(promptId))
    .map(([, prompt]) => limitPrompt(prompt, limits.promptContentBytes ?? 4_096));
  const taskRefs = [...state.tasks.keys()]
    .filter((taskId) => !taskSelection.has(taskId))
    .map((taskId) => ({ kind: 'task' as const, taskId }));
  const attachmentRefs = [...state.attachments.keys()]
    .filter((attachmentId) => !attachmentSelection.has(attachmentId))
    .map((attachmentId) => ({ kind: 'attachment' as const, attachmentId }));
  const promptRefs = [...state.prompts.keys()]
    .filter((promptId) => !promptSelection.has(promptId))
    .map((promptId) => ({ kind: 'prompt' as const, promptId }));
  return {
    tasks,
    attachments,
    prompts,
    taskRefs,
    attachmentRefs,
    promptRefs,
    coverage: {
      version: 1,
      tasks: coverageFor(taskSelection.size, state.tasks.size),
      attachments: coverageFor(attachmentSelection.size, state.attachments.size),
      prompts: coverageFor(promptSelection.size, state.prompts.size),
    },
  };
}

function selectWindow<K, V>(
  values: ReadonlyMap<K, V>,
  required: ReadonlySet<K>,
  keep: (value: V) => boolean,
  requestedLimit: number | undefined,
): Set<K> {
  const limit = requestedLimit === undefined ? Number.POSITIVE_INFINITY : Math.max(0, Math.floor(requestedLimit));
  const selected = new Set<K>();
  for (const [key, value] of values) {
    if (required.has(key) || keep(value)) selected.add(key);
  }
  if (selected.size >= limit) return selected;
  const entries = [...values.keys()];
  for (let index = entries.length - 1; index >= 0 && selected.size < limit; index -= 1) {
    const key = entries[index];
    if (key !== undefined) selected.add(key);
  }
  return selected;
}

function coverageFor(returned: number, total: number): { returned: number; total: number; hasMore: boolean } {
  return { returned, total, hasMore: returned < total };
}

function limitTask(task: TranscriptTask, maxChars: number): TranscriptTask {
  if (task.outputTail.length <= maxChars) return task;
  return {
    ...task,
    outputTail: task.outputTail.slice(-maxChars),
    detailRef: { kind: 'task', taskId: task.taskId },
  };
}

function limitAttachment(attachment: TranscriptAttachment, maxBytes: number): TranscriptAttachment {
  const source = attachment.source;
  if (source === undefined || source.kind !== 'url' || source.url.length <= maxBytes) return attachment;
  return {
    ...attachment,
    source: undefined,
    detailRef: { kind: 'attachment', attachmentId: attachment.attachmentId },
  };
}

function limitPrompt(prompt: TranscriptPrompt, maxBytes: number): TranscriptPrompt {
  if (prompt.content === undefined || jsonSize(prompt.content) <= maxBytes) return prompt;
  return {
    ...prompt,
    content: undefined,
    detailRef: { kind: 'prompt', promptId: prompt.promptId },
  };
}

function jsonSize(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function toolFrameKey(turnId: string, stepId: string, frameId: string): string {
  return `${turnId}\u0000${stepId}\u0000${frameId}`;
}

interface CoalescedRun {
  readonly op: TranscriptOperation;
  readonly originals: readonly TranscriptOperation[];
  readonly nextIndex: number;
}

function coalesceAppendRun(
  state: AgentState,
  ops: readonly TranscriptOperation[],
  start: number,
): CoalescedRun {
  const first = ops[start];
  if (first === undefined) throw new RangeError('operation index out of bounds');
  if (
    first.op !== 'append' ||
    first.text.length === 0 ||
    appendTargetLength(state, first.target) !== first.offset
  ) {
    return { op: first, originals: [first], nextIndex: start + 1 };
  }
  const originals: AppendOp[] = [first];
  const chunks = [first.text];
  let expectedOffset = first.offset + first.text.length;
  let index = start + 1;
  while (index < ops.length) {
    const candidate = ops[index];
    if (
      candidate === undefined ||
      candidate.op !== 'append' ||
      candidate.text.length === 0 ||
      !appendTargetsEqual(first.target, candidate.target) ||
      candidate.offset !== expectedOffset
    ) {
      break;
    }
    originals.push(candidate);
    chunks.push(candidate.text);
    expectedOffset += candidate.text.length;
    index += 1;
  }
  if (originals.length === 1) {
    return { op: first, originals, nextIndex: index };
  }
  return {
    op: { ...first, text: chunks.join('') },
    originals,
    nextIndex: index,
  };
}

function appendTargetLength(state: AgentState, target: AppendTarget): number | undefined {
  if (target.type === 'task') return state.tasks.get(target.taskId)?.outputTail?.length ?? 0;
  let turn: TranscriptTurn | undefined;
  for (let i = state.items.length - 1; i >= 0; i -= 1) {
    const item = state.items[i];
    if (item?.kind === 'turn' && item.turnId === target.turnId) {
      turn = item;
      break;
    }
  }
  if (turn === undefined) return undefined;
  const step = turn.steps.find((item) => item.stepId === target.stepId);
  const frame = step?.frames.find((item) => item.frameId === target.frameId);
  return frame?.kind === 'text' || frame?.kind === 'thinking' ? frame.text.length : undefined;
}

function appendTargetsEqual(left: AppendTarget, right: AppendTarget): boolean {
  if (left.type !== right.type) return false;
  if (left.type === 'task') return right.type === 'task' && left.taskId === right.taskId;
  return (
    right.type === 'frame' &&
    left.turnId === right.turnId &&
    left.stepId === right.stepId &&
    left.frameId === right.frameId
  );
}

function appendTargetKey(op: TranscriptOperation): string | undefined {
  if (op.op === 'append') {
    return op.target.type === 'frame'
      ? `frame:${op.target.turnId}:${op.target.stepId}:${op.target.frameId}`
      : `task:${op.target.taskId}`;
  }
  if (op.op === 'frame.upsert') {
    return `frame:${op.turnId}:${op.stepId}:${op.frame.frameId}`;
  }
  if (op.op === 'frame.remove') return `frame:${op.turnId}:${op.stepId}:${op.frameId}`;
  if (op.op === 'task.upsert') return `task:${op.task.taskId}`;
  return undefined;
}

const RESIDENT_BYTES_CACHE = new WeakMap<object, number>();

function estimateResidentStateBytes(state: AgentState): number {
  const cached = RESIDENT_BYTES_CACHE.get(state);
  if (cached !== undefined) return cached;
  const total = estimateResidentValueBytes({
    items: state.items,
    tasks: state.tasks,
    interactions: state.interactions,
    attachments: state.attachments,
    todos: state.todos,
    prompts: state.prompts,
    toolCallCount: state.toolCallCount,
    meta: state.meta,
    pendingInteractions: state.pendingInteractions,
    hasMoreOlder: state.hasMoreOlder,
  });
  RESIDENT_BYTES_CACHE.set(state, total);
  return total;
}

function estimateResidentValueBytes(value: unknown, seen = new WeakSet<object>()): number {
  if (value === null || value === undefined) return 8;
  if (typeof value === 'string') return 24 + value.length * 2;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return 8;
  if (typeof value !== 'object') return 16;
  if (seen.has(value)) return 8;
  seen.add(value);
  if (Array.isArray(value)) {
    let bytes = 32 + value.length * 8;
    for (let i = 0; i < value.length; i += 1) bytes += estimateResidentValueBytes(value[i], seen);
    return bytes;
  }
  if (value instanceof Map) {
    let bytes = 48 + value.size * 24;
    for (const [key, entry] of value) {
      bytes += estimateResidentValueBytes(key, seen);
      bytes += estimateResidentValueBytes(entry, seen);
    }
    return bytes;
  }
  if (value instanceof Set) {
    let bytes = 48 + value.size * 16;
    for (const entry of value) bytes += estimateResidentValueBytes(entry, seen);
    return bytes;
  }
  let bytes = 48;
  const record = value as Record<string, unknown>;
  for (const key in record) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
    bytes += 16 + key.length * 2 + estimateResidentValueBytes(record[key], seen);
  }
  return bytes;
}
