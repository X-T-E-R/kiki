import type { TranscriptFact } from './reducer';
import { normalizeStoredExternalToolDisplay } from './externalToolDisplay';
import { projectTurnError } from './errorProjection';
import { projectGoalChange } from './goalProjection';
import { CompactionProjection, type CompactionProjectionCheckpoint } from './compactionProjection';
import { bundledSkillActivations, isUndoAnchorOrigin, isVisibleLegacyTurnOrigin, stringOf } from './wireIdentity';
import { projectTranscriptUserOrigin } from '../contract/origin';
import { contentTextPresentation, readTextPresentation } from '../contract/presentation';
import { mediaUrlFromPart, parseDaemonFileRefFileId, sessionMediaIdFromBlobUrl } from '../contract/mediaRef';
import { nativeFactSchema, nativeServerToolUsageSchema, todoNotesUpdateSchema, transcriptPromptRuntimeControlsSchema, transcriptTaskSchema } from '../contract/schema';
import {
  extractLegacyHostedSearchFacts,
  serverToolUsageFromFacts,
  type NativeFact,
  type NativeServerToolUsage,
} from '../model/native';
import type { AttachmentSource } from '../model/attachment';
import { releaseFramePayload, releaseToolFramePayload, type MessageDelivery, type ToolCallFrame } from '../model/frame';
import { projectInteractionEndState, type TranscriptInteraction } from '../model/interaction';
import type { GoalMeta, GoalStatus } from '../model/meta';
import type { TranscriptPrompt, TranscriptPromptAppendTiming } from '../model/prompt';
import type { TranscriptTask } from '../model/task';
import type { ExternalActivityRecord, ExternalTextRecord } from '../model/external';
import type { TranscriptMarker } from '../model/item';
import type { TodoItem, TranscriptTodo } from '../model/todo';
import type { StepHeader, TurnHeader, TranscriptOperation } from '../ops/operation';
import { safetyBoundaryIndex } from '../ops/framePlace';
import { transcriptResidentValueEquals } from '../ops/equality';
import type { StepUsage, TranscriptTurnExecution, TurnCancellation, TurnOrigin } from '../model/turn';
import type { TranscriptProvenance } from '../model/identity';

/** Absolute logical-wire byte bounds; ordinal is supplied only when its full-prefix position is known. Positioned legacy identities use byte addresses. */
export interface TranscriptWireRecordPosition {
  readonly ordinal?: number;
  readonly startByteOffset: number;
  readonly endByteOffset: number;
}

export interface TranscriptWireRecord {
  readonly type: string;
  readonly time?: number;
  readonly [key: string]: unknown;
}

/** Live compaction states that remain active during replay finalization and must not become interrupted. */
export interface TranscriptFinishPreservation {
  readonly runningCompaction?: boolean;
  readonly queuedCompaction?: boolean;
  readonly runningBeginTimes?: readonly number[];
  readonly queuedBeginTimes?: readonly number[];
}

export interface TranscriptWireAdapterLookups {
  readonly turn?: (turnId: string) => TurnHeader | undefined;
  readonly tool?: (toolCallId: string) =>
    | { readonly turnId: string; readonly stepId: string; readonly frame: ToolCallFrame }
    | undefined;
  readonly task?: (taskId: string) => TranscriptTask | undefined;
  readonly todo?: (todoId: string) => TranscriptTodo | undefined;
  readonly prompt?: (promptId: string) => TranscriptPrompt | undefined;
}

export function taskNotificationFrameId(sourceId: string): string {
  return `task-notified:${sourceId}`;
}

interface PendingSteerMedia {
  readonly kind: 'image' | 'video' | 'audio' | 'file';
  readonly mediaType?: string;
  readonly source?: AttachmentSource;
  readonly originalFileId?: string;
  readonly name?: string;
  readonly size?: number;
}

export interface PendingSteer {
  readonly promptId: string;
  readonly explicitPromptId?: string;
  readonly ordinal: number;
  readonly text: string;
  readonly presentation?: import('../contract/presentation').TextPresentation;
  readonly media: readonly PendingSteerMedia[];
  readonly revision: number;
  readonly provenance: TranscriptProvenance;
  readonly origin: unknown;
}

interface DeliveryUndoRecord {
  readonly ordinal: number;
  readonly anchor: boolean;
}

interface FrameRecord {
  readonly ordinal: number;
  readonly operation: Extract<TranscriptOperation, { op: 'frame.upsert' }>;
}

interface MessageProjectionCheckpoint {
  readonly deliveries: readonly [string, DeliveryUndoRecord][];
  readonly frames: readonly [string, FrameRecord][];
  readonly turns: readonly [string, number][];
  readonly steps: readonly [string, number][];
}

export interface TranscriptWireAdapterCheckpoint {
  readonly version: 1 | 2;
  readonly agentId: string;
  readonly turns: readonly string[];
  readonly turnIds: readonly string[];
  readonly turnHeaders: readonly [string, TurnHeader][];
  readonly steps: readonly [string, { readonly stepId: string; readonly ordinal: number }][];
  readonly turnIdByStepId: readonly [string, string][];
  readonly stepHeaders: readonly [string, StepHeader][];
  readonly stepIdsByTurn: readonly [string, readonly string[]][];
  readonly runningStepIdsByTurn: readonly [string, readonly string[]][];
  readonly tools: readonly [string, { readonly turnId: string; readonly stepId: string; readonly frame: ToolCallFrame }][];
  readonly toolIdsByTurn: readonly [string, readonly string[]][];
  readonly runningToolIdsByTurn: readonly [string, readonly string[]][];
  readonly stepUsages: readonly [string, readonly StepUsage[]][];
  readonly tasks: readonly [string, TranscriptTask][];
  readonly subagentTaskIds: readonly [string, string][];
  readonly replayedSubagentSpawns: readonly [string, string][];
  readonly interactions: readonly [string, TranscriptInteraction][];
  readonly canonicalTurns: readonly string[];
  readonly undoAnchors: readonly string[];
  readonly turnOwnedItemIds: readonly [string, readonly string[]][];
  readonly steeredMessages: readonly [string, number][];
  readonly pendingSteers: readonly [string, readonly PendingSteer[]][];
  readonly pendingTaskNotifications: readonly [string, readonly TranscriptWireRecord[]][];
  readonly projectedTaskNotificationIds: readonly string[];
  readonly deliveredTaskNotifications?: readonly [string, string][];
  readonly unpairedSteerCredits: readonly [string, readonly [string, number][]][];
  readonly executions: readonly [string, TranscriptTurnExecution][];
  readonly cancelRequests?: readonly [string, TurnCancellation][];
  readonly goal?: GoalMeta;
  readonly todo?: TranscriptTodo;
  readonly plan?: { readonly reviewPath?: string; readonly version?: number };
  readonly recordOrdinal: number;
  readonly legacyTurnOrdinal: number;
  readonly lastRecordTime?: number;
  readonly currentTurnId?: string;
  readonly currentPromptId?: string;
  readonly modelAlias?: string;
  readonly thinkingEffort?: string;
  readonly modelSwitchChanges?: readonly [string, string][];
  readonly compaction?: CompactionProjectionCheckpoint;
  readonly queuedModelSwitchIds?: readonly string[];
  readonly bindingSettingIds?: readonly string[];
  readonly prompts?: readonly [string, TranscriptPrompt][];
  readonly queueOrder?: readonly string[];
  readonly hiddenPromptIds?: readonly string[];
  readonly promptUserMessageIds?: readonly [string, string][];
  readonly openTurnOrdinals?: readonly number[];
  readonly recoveryTurnOrdinals?: readonly number[];
  readonly latestTurnOrdinal?: number;
  readonly promptQueuedAtTurnOrdinal?: readonly [string, number][];
  readonly deliveries?: readonly [string, MessageDelivery][];
  readonly messageProjection?: MessageProjectionCheckpoint;
}

function withoutUndefinedFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutUndefinedFields);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) out[key] = withoutUndefinedFields(entry);
    }
    return out;
  }
  return value;
}

/** Validates and normalizes unknown native tool facts, dropping malformed entries and undefined-only keys. */
export function normalizeTranscriptNativeFacts(value: unknown): NativeFact[] {
  if (!Array.isArray(value)) return [];
  const facts: NativeFact[] = [];
  for (const item of value) {
    const parsed = nativeFactSchema.safeParse(item);
    if (parsed.success) facts.push(withoutUndefinedFields(parsed.data) as NativeFact);
  }
  return facts;
}

/** Validates and normalizes an unknown NativeServerToolUsage payload. */
export function normalizeTranscriptServerToolUsage(value: unknown): NativeServerToolUsage | undefined {
  if (value === undefined) return undefined;
  const parsed = nativeServerToolUsageSchema.safeParse(value);
  return parsed.success ? (withoutUndefinedFields(parsed.data) as NativeServerToolUsage) : undefined;
}

/** Derives deduplicated server-side native tool call counts from structured NativeFact entries. */
export function serverToolUsageFromNativeFacts(facts: readonly NativeFact[]): NativeServerToolUsage | undefined {
  return serverToolUsageFromFacts(facts);
}

/** Resolves effective step NativeFact list from persisted message.native with legacy responsesHostedSearch fallback. */
export function resolveStepNativeFacts(native: unknown, legacyHostedSearch?: unknown): readonly NativeFact[] | undefined {
  const facts = normalizeTranscriptNativeFacts(objectOf(native)?.['facts']);
  const effective = facts.length > 0 ? facts : normalizeTranscriptNativeFacts(extractLegacyHostedSearchFacts(legacyHostedSearch));
  return effective.length > 0 ? effective : undefined;
}

/** Resolves explicit serverToolUsage or derives it from effective NativeFact entries. */
export function resolveStepServerToolUsage(
  serverToolUsage: unknown,
  nativeFacts: readonly NativeFact[] | undefined,
): NativeServerToolUsage | undefined {
  return (
    normalizeTranscriptServerToolUsage(serverToolUsage) ??
    (nativeFacts !== undefined && nativeFacts.length > 0 ? serverToolUsageFromNativeFacts(nativeFacts) : undefined)
  );
}

export class TranscriptWireAdapter {
  readonly #turns: string[] = [];
  readonly #turnIds = new Set<string>();
  readonly #turnHeaders = new Map<string, TurnHeader>();
  readonly #steps = new Map<string, { stepId: string; ordinal: number }>();
  readonly #turnIdByStepId = new Map<string, string>();
  readonly #stepHeaders = new Map<string, StepHeader>();
  readonly #stepIdsByTurn = new Map<string, Set<string>>();
  readonly #runningStepIdsByTurn = new Map<string, Set<string>>();
  readonly #tools = new Map<string, { turnId: string; stepId: string; frame: ToolCallFrame }>();
  readonly #toolIdsByTurn = new Map<string, Set<string>>();
  readonly #runningToolIdsByTurn = new Map<string, Set<string>>();
  readonly #stepUsages = new Map<string, StepUsage[]>();
  readonly #tasks = new Map<string, TranscriptTask>();
  readonly #subagentTaskIds = new Map<string, string>();
  readonly #replayedSubagentSpawns = new Map<string, string>();
  readonly #interactions = new Map<string, TranscriptInteraction>();
  readonly #canonicalTurns = new Set<string>();
  readonly #undoAnchors = new Set<string>();
  readonly #turnOwnedItemIds = new Map<string, string[]>();
  readonly #steeredMessages = new Map<string, number>();
  readonly #pendingSteers = new Map<string, PendingSteer[]>();
  readonly #pendingTaskNotifications = new Map<string, TranscriptWireRecord[]>();
  readonly #projectedTaskNotificationIds = new Set<string>();
  readonly #deliveredTaskNotifications = new Map<string, string>();
  readonly #unpairedSteerCredits = new Map<string, Map<string, number>>();
  readonly #executions = new Map<string, TranscriptTurnExecution>();
  readonly #cancelRequests = new Map<string, TurnCancellation>();
  readonly #prompts = new Map<string, TranscriptPrompt>();
  readonly #queueOrder: string[] = [];
  readonly #emittedSwitchPositions = new Map<string, number>();
  readonly #queuedModelSwitchIds = new Set<string>();
  readonly #bindingSettingIds = new Set<string>();
  readonly #hiddenPromptIds = new Set<string>();
  readonly #promptUserMessageIds = new Map<string, string>();
  readonly #openTurnOrdinals = new Set<number>();
  readonly #recoveryTurnOrdinals = new Set<number>();
  readonly #promptQueuedAtTurnOrdinal = new Map<string, number>();
  #latestTurnOrdinal: number | undefined;
  readonly #openBlockedBatchIds = new Set<string>();
  readonly #deliveries = new Map<string, MessageDelivery>();
  readonly #deliveryUndoRecords = new Map<string, DeliveryUndoRecord>();
  readonly #frameRecords = new Map<string, FrameRecord>();
  readonly #frameOrder = new Map<string, string[]>();
  readonly #releasedTurnIds = new Set<string>();
  readonly #turnRecordOrdinals = new Map<string, number>();
  readonly #stepRecordOrdinals = new Map<string, number>();
  #goal: GoalMeta | undefined;
  #todo: TranscriptTodo | undefined;
  #plan: { readonly reviewPath?: string; readonly version?: number } | undefined;
  #recordOrdinal = 0;
  #recordPosition: TranscriptWireRecordPosition | undefined;
  #legacyTurnOrdinal = 0;
  #lastRecordTime: number | undefined;
  #previousRecordTime: number | undefined;
  #currentTurnId: string | undefined;
  #currentPromptId: string | undefined;
  #modelAlias: string | undefined;
  #thinkingEffort: string | undefined;
  readonly #modelSwitchChanges = new Map<string, string>();
  readonly #compaction = new CompactionProjection();

  activeCompactionOperations(): TranscriptOperation[] {
    return this.#compaction.activeOperations();
  }

  constructor(
    readonly agentId: string,
    readonly lookups?: TranscriptWireAdapterLookups,
  ) {}

  residentIndexBytes(): number {
    let bytes = 0;
    for (const [key, ids] of this.#frameOrder) bytes += 128 + key.length * 2 + ids.length * 8;
    for (const id of this.#releasedTurnIds) bytes += 64 + id.length * 2;
    return bytes;
  }

  checkpoint(): TranscriptWireAdapterCheckpoint {
    return {
      version: 2,
      agentId: this.agentId,
      turns: [...this.#turns],
      turnIds: [...this.#turnIds],
      turnHeaders: [...this.#turnHeaders],
      steps: [...this.#steps],
      turnIdByStepId: [...this.#turnIdByStepId],
      stepHeaders: [...this.#stepHeaders],
      stepIdsByTurn: [...this.#stepIdsByTurn].map(([key, value]) => [key, [...value]]),
      runningStepIdsByTurn: [...this.#runningStepIdsByTurn].map(([key, value]) => [key, [...value]]),
      tools: [...this.#tools],
      toolIdsByTurn: [...this.#toolIdsByTurn].map(([key, value]) => [key, [...value]]),
      runningToolIdsByTurn: [...this.#runningToolIdsByTurn].map(([key, value]) => [key, [...value]]),
      stepUsages: [...this.#stepUsages],
      tasks: [...this.#tasks],
      subagentTaskIds: [...this.#subagentTaskIds],
      replayedSubagentSpawns: [...this.#replayedSubagentSpawns],
      interactions: [...this.#interactions],
      canonicalTurns: [...this.#canonicalTurns],
      undoAnchors: [...this.#undoAnchors],
      turnOwnedItemIds: [...this.#turnOwnedItemIds],
      steeredMessages: [...this.#steeredMessages],
      pendingSteers: [...this.#pendingSteers],
      pendingTaskNotifications: [...this.#pendingTaskNotifications],
      projectedTaskNotificationIds: [...this.#projectedTaskNotificationIds],
      deliveredTaskNotifications: [...this.#deliveredTaskNotifications],
      unpairedSteerCredits: [...this.#unpairedSteerCredits].map(([key, value]) => [key, [...value]]),
      executions: [...this.#executions],
      cancelRequests: [...this.#cancelRequests],
      goal: this.#goal,
      todo: this.#todo,
      plan: this.#plan,
      recordOrdinal: this.#recordOrdinal,
      legacyTurnOrdinal: this.#legacyTurnOrdinal,
      lastRecordTime: this.#lastRecordTime,
      currentTurnId: this.#currentTurnId,
      currentPromptId: this.#currentPromptId,
      modelAlias: this.#modelAlias,
      thinkingEffort: this.#thinkingEffort,
      modelSwitchChanges: [...this.#modelSwitchChanges],
      compaction: this.#compaction.checkpoint(),
      queuedModelSwitchIds: [...this.#queuedModelSwitchIds],
      bindingSettingIds: [...this.#bindingSettingIds],
      prompts: [...this.#prompts],
      queueOrder: [...this.#queueOrder],
      hiddenPromptIds: [...this.#hiddenPromptIds],
      promptUserMessageIds: [...this.#promptUserMessageIds],
      openTurnOrdinals: [...this.#openTurnOrdinals],
      recoveryTurnOrdinals: [...this.#recoveryTurnOrdinals],
      latestTurnOrdinal: this.#latestTurnOrdinal,
      promptQueuedAtTurnOrdinal: [...this.#promptQueuedAtTurnOrdinal],
      deliveries: [...this.#deliveries],
      messageProjection: {
        deliveries: [...this.#deliveryUndoRecords], frames: [...this.#frameRecords],
        turns: [...this.#turnRecordOrdinals], steps: [...this.#stepRecordOrdinals],
      },
    };
  }

  /** The caller has reproduced these completed turns from durable history; keep undo and event-routing identity. */
  releaseDurableTurns(turnIds: readonly string[]): void {
    const released = new Set(turnIds);
    const prompts = new Set<string>();
    for (const turnId of released) {
      const turn = this.#turnHeaders.get(turnId);
      if (turn?.promptId !== undefined) prompts.add(turn.promptId);
      if (turn !== undefined) this.#turnHeaders.set(turnId, { ...turn, prompt: undefined });
      this.#releasedTurnIds.add(turnId);
    }
    for (const [toolId, hit] of this.#tools) {
      if (released.has(hit.turnId)) this.#tools.set(toolId, { ...hit, frame: releaseToolFramePayload(hit.frame) });
    }
    for (const [key, record] of this.#frameRecords) {
      if (released.has(record.operation.turnId)) this.#frameRecords.set(key, { ...record, operation: { ...record.operation, frame: releaseFramePayload(record.operation.frame) } });
    }
    for (const [promptId, prompt] of this.#prompts) {
      if (prompts.has(promptId) && prompt.status !== 'running' && prompt.status !== 'queued') this.#prompts.set(promptId, { ...prompt, content: undefined });
    }
  }

  restore(checkpoint: TranscriptWireAdapterCheckpoint): void {
    if ((checkpoint.version !== 1 && checkpoint.version !== 2) || checkpoint.agentId !== this.agentId) {
      throw new Error('transcript adapter checkpoint is incompatible');
    }
    this.#turns.splice(0, this.#turns.length, ...checkpoint.turns);
    replaceSet(this.#turnIds, checkpoint.turnIds);
    replaceMap(this.#turnHeaders, checkpoint.turnHeaders);
    replaceMap(this.#steps, checkpoint.steps);
    replaceMap(this.#turnIdByStepId, checkpoint.turnIdByStepId);
    replaceMap(this.#stepHeaders, checkpoint.stepHeaders);
    replaceSetMap(this.#stepIdsByTurn, checkpoint.stepIdsByTurn);
    replaceSetMap(this.#runningStepIdsByTurn, checkpoint.runningStepIdsByTurn);
    replaceMap(this.#tools, checkpoint.tools);
    replaceSetMap(this.#toolIdsByTurn, checkpoint.toolIdsByTurn);
    replaceSetMap(this.#runningToolIdsByTurn, checkpoint.runningToolIdsByTurn);
    replaceMap(this.#stepUsages, checkpoint.stepUsages.map(([key, value]) => [key, [...value]]));
    replaceMap(this.#tasks, checkpoint.tasks);
    replaceMap(this.#subagentTaskIds, checkpoint.subagentTaskIds);
    replaceMap(this.#replayedSubagentSpawns, checkpoint.replayedSubagentSpawns);
    replaceMap(this.#interactions, checkpoint.interactions);
    replaceSet(this.#canonicalTurns, checkpoint.canonicalTurns);
    replaceSet(this.#undoAnchors, checkpoint.undoAnchors);
    replaceMap(this.#turnOwnedItemIds, checkpoint.turnOwnedItemIds.map(([key, value]) => [key, [...value]]));
    replaceMap(this.#steeredMessages, checkpoint.steeredMessages);
    replaceMap(this.#pendingSteers, checkpoint.pendingSteers.map(([key, value]) => [key, [...value]]));
    replaceMap(
      this.#pendingTaskNotifications,
      checkpoint.pendingTaskNotifications.map(([key, value]) => [key, [...value]]),
    );
    replaceSet(this.#projectedTaskNotificationIds, checkpoint.projectedTaskNotificationIds);
    replaceMap(this.#deliveredTaskNotifications, checkpoint.deliveredTaskNotifications ?? []);
    replaceMap(
      this.#unpairedSteerCredits,
      checkpoint.unpairedSteerCredits.map(([key, value]) => [key, new Map(value)]),
    );
    replaceMap(this.#executions, checkpoint.executions);
    replaceMap(this.#cancelRequests, checkpoint.cancelRequests ?? []);
    this.#goal = checkpoint.goal;
    this.#todo = checkpoint.todo;
    this.#plan = checkpoint.plan;
    this.#recordOrdinal = checkpoint.recordOrdinal;
    this.#legacyTurnOrdinal = checkpoint.legacyTurnOrdinal;
    this.#lastRecordTime = checkpoint.lastRecordTime;
    this.#previousRecordTime = checkpoint.lastRecordTime;
    this.#currentTurnId = checkpoint.currentTurnId;
    this.#currentPromptId = checkpoint.currentPromptId;
    this.#modelAlias = checkpoint.modelAlias;
    this.#thinkingEffort = checkpoint.thinkingEffort;
    replaceMap(this.#modelSwitchChanges, checkpoint.modelSwitchChanges ?? []);
    this.#compaction.restore(checkpoint.compaction);
    replaceSet(this.#queuedModelSwitchIds, checkpoint.queuedModelSwitchIds ?? []);
    replaceSet(this.#bindingSettingIds, checkpoint.bindingSettingIds ?? []);
    replaceMap(this.#prompts, checkpoint.prompts ?? []);
    if (checkpoint.queueOrder !== undefined) {
      this.#queueOrder.splice(0, this.#queueOrder.length, ...checkpoint.queueOrder);
    } else {
      const recovered = [...this.#prompts.values()]
        .filter((prompt) => prompt.status === 'queued')
        .toSorted((left, right) => (left.queuePosition ?? Number.MAX_SAFE_INTEGER) - (right.queuePosition ?? Number.MAX_SAFE_INTEGER))
        .map((prompt) => prompt.promptId);
      this.#queueOrder.splice(0, this.#queueOrder.length, ...recovered);
    }
    this.#emittedSwitchPositions.clear();
    for (const [slot, id] of this.#queueOrder.entries()) {
      if (id.startsWith('\u0000model-switch:')) {
        this.#emittedSwitchPositions.set(id.slice('\u0000model-switch:'.length), slot);
      }
    }
    replaceSet(this.#hiddenPromptIds, checkpoint.hiddenPromptIds ?? []);
    replaceMap(this.#promptUserMessageIds, checkpoint.promptUserMessageIds ?? []);
    replaceSet(this.#openTurnOrdinals, checkpoint.openTurnOrdinals ?? []);
    replaceSet(this.#recoveryTurnOrdinals, checkpoint.recoveryTurnOrdinals ?? []);
    this.#latestTurnOrdinal = checkpoint.latestTurnOrdinal;
    replaceMap(this.#promptQueuedAtTurnOrdinal, checkpoint.promptQueuedAtTurnOrdinal ?? []);
    this.#openBlockedBatchIds.clear();
    replaceMap(this.#deliveries, checkpoint.deliveries ?? []);
    replaceMap(this.#deliveryUndoRecords, checkpoint.messageProjection?.deliveries ?? []);
    replaceMap(this.#frameRecords, checkpoint.messageProjection?.frames ?? []);
    replaceMap(this.#turnRecordOrdinals, checkpoint.messageProjection?.turns ?? []);
    replaceMap(this.#stepRecordOrdinals, checkpoint.messageProjection?.steps ?? []);
    this.rebuildFrameOrder();
  }

  add(record: TranscriptWireRecord, position?: TranscriptWireRecordPosition): TranscriptFact[] {
    this.#recordPosition = position;
    const ordinal = position?.ordinal ?? this.#recordOrdinal;
    this.#recordOrdinal = ordinal + 1;
    this.#previousRecordTime = this.#lastRecordTime;
    if (record.time !== undefined) this.#lastRecordTime = record.time;
    const operations = this.operations(record, ordinal);
    if (operations.length === 0) return [];
    this.rememberProjection(operations, ordinal);
    return [
      {
        factId: position === undefined ? transcriptWireFactId(record, ordinal)
          : transcriptWireFactId(record) ?? `wire:v2:b${position.startByteOffset}:${record.type}`,
        durability: durableRecord(record.type) ? 'durable' : 'transient',
        operations,
      },
    ];
  }

  hasTaskNotification(record: TranscriptWireRecord): boolean {
    const id = taskNotificationIdOfRecord(record);
    return id !== undefined && (this.#deliveredTaskNotifications.has(id) || this.#projectedTaskNotificationIds.has(id));
  }

  private recordIdentity(ordinal: number): string {
    return this.#recordPosition === undefined ? `legacy:v1:r${ordinal}` : `legacy:v1:b${this.#recordPosition.startByteOffset}`;
  }

  private recordProvenance(ordinal: number, source: TranscriptProvenance['source'] = 'legacy-wire', partOrdinal?: number): TranscriptProvenance {
    if (source === 'engine') return { source, recordOrdinal: undefined, partOrdinal };
    const position = this.#recordPosition;
    return position !== undefined && position.ordinal === undefined
      ? { source, recordSpan: { startByteOffset: position.startByteOffset, endByteOffset: position.endByteOffset }, partOrdinal }
      : { source, recordOrdinal: ordinal, partOrdinal };
  }

  private rememberProjection(operations: readonly TranscriptOperation[], ordinal: number): void {
    for (const operation of operations) {
      if (operation.op === 'turn.upsert' && !this.#turnRecordOrdinals.has(operation.turn.turnId)) {
        this.#turnRecordOrdinals.set(operation.turn.turnId, ordinal);
      } else if (operation.op === 'step.upsert' && !this.#stepRecordOrdinals.has(operation.step.stepId)) {
        this.#stepRecordOrdinals.set(operation.step.stepId, ordinal);
      } else if (operation.op === 'frame.upsert') {
        const key = `${operation.turnId}\0${operation.stepId}\0${operation.frame.frameId}`;
        const previous = this.#frameRecords.get(key);
        const retained = this.#releasedTurnIds.has(operation.turnId) ? { ...operation, frame: releaseFramePayload(operation.frame) } : operation;
        this.#frameRecords.set(key, { ordinal: previous?.ordinal ?? ordinal, operation: retained });
        this.rememberFrameOrder(retained);
      } else if (operation.op === 'append' && operation.target.type === 'frame') {
        const key = `${operation.target.turnId}\0${operation.target.stepId}\0${operation.target.frameId}`;
        const previous = this.#frameRecords.get(key);
        if (
          previous !== undefined &&
          previous.operation.frame.kind === 'thinking' &&
          !this.#releasedTurnIds.has(operation.target.turnId) &&
          operation.offset === previous.operation.frame.text.length
        ) {
          this.#frameRecords.set(key, {
            ordinal: previous.ordinal,
            operation: {
              ...previous.operation,
              frame: { ...previous.operation.frame, text: previous.operation.frame.text + operation.text },
            },
          });
        }
      }
    }
  }

  finish(
    preserveOpenTurnIds?: ReadonlySet<string>,
    preserveCompaction?: TranscriptFinishPreservation,
  ): TranscriptFact[] {
    const operations: TranscriptOperation[] = this.#compaction.finish(
      preserveCompaction?.runningCompaction === true,
      preserveCompaction?.queuedCompaction === true,
      preserveCompaction?.runningBeginTimes,
      preserveCompaction?.queuedBeginTimes,
    );
    const endedAt = isoOf(this.#lastRecordTime);
    for (const [toolCallId, hit] of this.#tools) {
      if (hit.frame.state !== 'running' || preserveOpenTurnIds?.has(hit.turnId)) continue;
      const frame: ToolCallFrame = { ...hit.frame, state: 'interrupted', endedAt };
      this.storeTool(toolCallId, { ...hit, frame });
      operations.push({ op: 'frame.upsert', turnId: hit.turnId, stepId: hit.stepId, frame });
    }
    for (const [stepId, previous] of this.#stepHeaders) {
      if (previous.state !== 'running' || preserveOpenTurnIds?.has(previous.turnId)) continue;
      const step: StepHeader = { ...previous, state: 'interrupted', endedAt };
      this.storeStep(stepId, step);
      operations.push({ op: 'step.upsert', turnId: step.turnId, step });
    }
    const unresolvedInterruptedTurnOrdinals = new Set<number>();
    for (const [turnId, previous] of this.#turnHeaders) {
      if (previous.state !== 'running' || preserveOpenTurnIds?.has(turnId)) continue;
      if (this.#openTurnOrdinals.has(previous.ordinal)) {
        unresolvedInterruptedTurnOrdinals.add(previous.ordinal);
      }
      const turn: TurnHeader = {
        ...previous,
        state: 'cancelled',
        cancellation: this.#cancelRequests.get(turnId) ?? 'recovery',
        endedAt,
      };
      this.#turnHeaders.set(turnId, turn);
      operations.push({ op: 'turn.upsert', turn });
    }
    if (unresolvedInterruptedTurnOrdinals.size > 0) {
      for (const prompt of this.#prompts.values()) {
        if (prompt.status !== 'queued' || prompt.deliveryReason === 'external_retry' || prompt.deliveryReason === 'interrupted_turn') continue;
        const queuedAtTurn = this.#promptQueuedAtTurnOrdinal.get(prompt.promptId);
        if (queuedAtTurn === undefined || !unresolvedInterruptedTurnOrdinals.has(queuedAtTurn)) continue;
        operations.push(this.storePrompt({ ...prompt, deliveryReason: 'interrupted_turn' }));
      }
    }
    for (const [interactionId, interaction] of this.#interactions) {
      if (interaction.state !== 'pending') continue;
      const cancelled = { ...interaction, state: 'cancelled' as const };
      this.#interactions.set(interactionId, cancelled);
      operations.push({ op: 'interaction.upsert', interaction: cancelled });
    }
    return operations.length === 0
      ? []
      : [
          {
            factId: `wire:v2:finish:${this.agentId}`,
            durability: 'transient',
            operations,
          },
        ];
  }

  private operations(record: TranscriptWireRecord, ordinal: number): TranscriptOperation[] {
    if (record.type === 'agent.model_switch' || record.type === 'prompt.model_switch_queued' || record.type === 'prompt.model_switch_status') {
      const entry = objectOf(record['entry']);
      const receipt = objectOf(record['receipt']) ?? objectOf(entry?.['receipt']);
      const operationId = stringOf(record['operationId']) ?? stringOf(receipt?.['operationId']);
      if (operationId === undefined) return [];
      const switchQueueId = `\u0000model-switch:${operationId}`;
      if (record.type === 'prompt.model_switch_queued') {
        this.#queuedModelSwitchIds.add(operationId);
        const rawSwitchIndex = numberOf(record['queueIndex']);
        if (entry?.['placement'] === 'setting') {
          this.#bindingSettingIds.add(operationId);
          this.removeQueueSlot(switchQueueId);
        } else {
          this.#bindingSettingIds.delete(operationId);
          if (rawSwitchIndex !== undefined && rawSwitchIndex >= 0) {
            this.insertQueueSlot(switchQueueId, rawSwitchIndex);
          }
        }
      }
      const setting = this.#bindingSettingIds.has(operationId);
      const committed = record.type === 'agent.model_switch';
      const from = stringOf(committed ? record['fromModel'] : receipt?.['fromModel']);
      const to = stringOf(committed ? record['toModel'] : receipt?.['toModel']);
      const state = committed ? (this.#queuedModelSwitchIds.has(operationId) && !setting ? 'preparing' : 'completed') : stringOf(receipt?.['state']);
      if (record.type === 'prompt.model_switch_status' && state !== 'pending' && state !== 'preparing') {
        this.removeQueueSlot(switchQueueId);
      } else if (committed && state === 'completed') {
        this.removeQueueSlot(switchQueueId);
      }
      const mode = committed ? record['mode'] : receipt?.['mode'];
      const thinking = stringOf(committed ? record['thinking'] : objectOf(receipt?.['binding'])?.['thinking']);
      const change = committed && from === to && mode === 'direct' && thinking !== undefined && this.#thinkingEffort !== undefined && thinking !== this.#thinkingEffort
        ? 'effort' : this.#modelSwitchChanges.get(operationId) ?? (from !== to ? 'model'
        : mode !== 'direct' ? 'context'
        : thinking !== undefined && this.#thinkingEffort !== undefined && thinking !== this.#thinkingEffort ? 'effort'
        : operationId.startsWith('resume:') ? 'resume' : 'binding');
      this.#modelSwitchChanges.set(operationId, change);
      const operations: TranscriptOperation[] = [];
      if (committed || state === 'completed') {
        const agent: { model?: string; thinkingEffort?: string; contextTokens?: number } = {};
        if (to !== undefined) {
          this.#modelAlias = to;
          agent.model = to;
        }
        if (thinking !== undefined) {
          this.#thinkingEffort = thinking;
          agent.thinkingEffort = thinking;
        }
        const contextTokens = committed ? numberOf(record['contextTokens']) : undefined;
        if (contextTokens !== undefined && contextTokens >= 0) {
          agent.contextTokens = Math.floor(contextTokens);
        }
        if (Object.keys(agent).length > 0) operations.push({ op: 'meta.merge', meta: { agent } });
      }
      if (setting && (!committed || from === to)) return [...operations, ...this.compactQueuedPositions()];
      operations.push({ op: 'marker.upsert', item: { kind: 'marker', markerId: `model-switch:${operationId}`, marker: 'model.switch', at: isoOf(record.time),
        payload: { operationId, from, to, state, mode, change,
          windowEpoch: committed ? record['newEpoch'] : receipt?.['windowEpoch'],
          summaryGenerated: committed ? record['summaryGenerated'] : receipt?.['summaryGenerated'], error: receipt?.['error'] } } });
      return [...operations, ...this.compactQueuedPositions()];
    }
    if (record.type === 'permission.set_mode') {
      const mode = stringOf(record['mode']);
      return mode === 'manual' || mode === 'auto' || mode === 'review' || mode === 'yolo'
        ? [{ op: 'meta.merge', meta: { agent: { permission: mode } } }]
        : [];
    }
    if (
      record.type === 'token_counting.measured' ||
      record.type === 'token_counting.truncated' ||
      record.type === 'token_counting.rebased'
    ) {
      const tokens = numberOf(record['tokens']);
      return tokens !== undefined && tokens >= 0
        ? [{ op: 'meta.merge', meta: { agent: { contextTokens: Math.floor(tokens) } } }]
        : [];
    }
    if (record.type === 'profile.bind' || record.type === 'config.update') {
      const model = stringOf(record['modelAlias']);
      const thinkingEffort = stringOf(record['thinkingEffort']) ?? stringOf(record['thinkingLevel']);
      const agent: { model?: string; thinkingEffort?: string } = {};
      if (model !== undefined && model.length > 0) agent.model = model;
      if (thinkingEffort !== undefined) {
        agent.thinkingEffort = thinkingEffort;
        this.#thinkingEffort = thinkingEffort;
      }
      const operations: TranscriptOperation[] = Object.keys(agent).length === 0
        ? [] : [{ op: 'meta.merge', meta: { agent } }];
      if (agent.model === undefined) return operations;
      const from = this.#modelAlias;
      this.#modelAlias = agent.model;
      if (from !== undefined && from !== agent.model) {
        operations.push(this.marker(record, ordinal, 'model.switch', { from, to: agent.model }));
      }
      return operations;
    }
    if (record.type === 'external.activity') return this.externalActivity(record);
    if (record.type === 'external.text') return this.externalText(record);
    if (record.type === 'turn.prompt') {
      this.#openBlockedBatchIds.clear();
      return this.turnPrompt(record, ordinal);
    }
    if (record.type === 'turn.steer') {
      this.#openBlockedBatchIds.clear();
      return this.turnSteer(record, ordinal);
    }
    if (record.type === 'context.append_message') return this.legacyMessage(record, ordinal);
    if (record.type === 'context.append_loop_event') {
      const event = objectOf(record['event']);
      return event === undefined ? [] : this.loopEvent(event, ordinal, record.time);
    }
    if (record.type === 'turn.ended') {
      this.#openBlockedBatchIds.clear();
      return this.turnEnded(record);
    }
    if (record.type === 'context.undo') {
      const operations = this.undo(numberOf(record['count']) ?? 1);
      const prompt = objectOf(record['replacementPrompt']);
      if (prompt !== undefined) {
        operations.push(...this.legacyMessage({ ...record, type: 'context.append_message', message: prompt['message'] }, ordinal, true));
        operations.push(...this.promptRecord({ ...prompt, type: 'prompt.enqueued', time: record.time }));
      }
      return operations;
    }
    if (record.type === 'context.clear') {
      const operations = this.removeTurns(this.#turns.length);
      operations.push({
        op: 'marker.upsert',
        item: {
          kind: 'marker',
          markerId: 'context.clear',
          marker: 'context.clear',
          at: isoOf(record.time),
        },
      });
      return operations;
    }
    if (record.type === 'branch.base') {
      const operations = this.removeTurns(this.#turns.length);
      this.#undoAnchors.clear();
      this.#deliveryUndoRecords.clear();
      this.#legacyTurnOrdinal = 0;
      operations.push({
        op: 'marker.upsert',
        item: {
          kind: 'marker',
          markerId: 'branch.base',
          marker: 'branch.base',
          at: isoOf(record.time),
          payload: {
            version: numberOf(record['version']) ?? 1,
            parentAgentId: stringOf(record['parentAgentId']),
            seed: stringOf(record['seed']),
            inheritedCount: numberOf(record['inheritedCount']) ?? 0,
            baseAnchor: objectOf(record['baseAnchor']),
          },
        },
      });
      return operations;
    }
    const compaction = this.#compaction.project(record, ordinal);
    if (compaction !== undefined) return compaction;
    if (record.type.startsWith('prompt.')) return this.promptRecord(record);
    return this.supplemental(record, ordinal);
  }

  private promptRecord(record: TranscriptWireRecord): TranscriptOperation[] {
    if (record.type === 'prompt.steer_accepted') {
      return stringArrayOf(record['promptIds']).flatMap(id => {
        if (this.#hiddenPromptIds.has(id)) return [];
        const previous = this.lookups?.prompt?.(id) ?? this.#prompts.get(id);
        return previous?.status === 'queued' ? [this.storePrompt({ ...previous, steerAccepted: true })] : [];
      });
    }
    if (record.type === 'prompt.external_steer_started') {
      return stringArrayOf(record['promptIds']).flatMap(id => {
        if (this.#hiddenPromptIds.has(id)) return [];
        const previous = this.lookups?.prompt?.(id) ?? this.#prompts.get(id);
        return previous?.status === 'queued'
          ? [this.storePrompt({ ...previous, deliveryReason: 'external_retry' })]
          : [];
      });
    }
    const terminal = objectOf(record['terminal']);
    const promptId = stringOf(record['promptId']) ?? stringOf(record['activePromptId']) ?? stringOf(terminal?.['promptId']);
    if (promptId === undefined) return [];
    if (record.type === 'prompt.enqueued') {
      const rawQueuePosition = numberOf(record['queueIndex']);
      this.insertQueueSlot(promptId, rawQueuePosition);
      if (this.#latestTurnOrdinal !== undefined && this.#openTurnOrdinals.has(this.#latestTurnOrdinal)) {
        this.#promptQueuedAtTurnOrdinal.set(promptId, this.#latestTurnOrdinal);
      } else {
        this.#promptQueuedAtTurnOrdinal.delete(promptId);
      }
      const message = objectOf(record['message']);
      const userMessageId = stringOf(record['userMessageId']) ?? stringOf(message?.['id']);
      if (userMessageId !== undefined) this.#promptUserMessageIds.set(promptId, userMessageId);
      const originKind = stringOf(objectOf(message?.['origin'])?.['kind']) ?? 'user';
      if (originKind !== 'user' && originKind !== 'cron_job') {
        this.#hiddenPromptIds.add(promptId);
        return this.compactQueuedPositions();
      }
      this.#hiddenPromptIds.delete(promptId);
      const origin = objectOf(message?.['origin']);
      const controls = transcriptPromptRuntimeControlsSchema.safeParse(record['execution']);
      const queuePosition = rawQueuePosition === undefined ? undefined : this.#queueOrder.indexOf(promptId);
      const prompt: TranscriptPrompt = {
        promptId,
        runtimeControls: controls.success && Object.keys(controls.data).length > 0 ? controls.data : undefined,
        originKind: originKind === 'cron_job' ? originKind : undefined,
        originDeliveryMode: originKind === 'cron_job' ? cronDeliveryModeOf(origin?.['deliveryMode']) : undefined,
        status: 'queued',
        steerAccepted: record['steerAccepted'] === true ? true : undefined,
        userMessageId,
        content: projectPromptContent(message?.['content']),
        createdAt: promptRecordTime(record, ['createdAt']) ?? isoOf(record.time) ?? new Date(0).toISOString(),
        queuePosition,
        appendTiming: promptAppendTimingOf(record['appendTiming']),
        revision: numberOf(record['revision']),
      };
      return [this.storePrompt(prompt), ...this.compactQueuedPositions(promptId)];
    }
    if (this.#hiddenPromptIds.has(promptId) && record.type !== 'prompt.steered') {
      if (
        record.type === 'prompt.launch_committed' ||
        record.type === 'prompt.completed' ||
        record.type === 'prompt.aborted' ||
        record.type === 'prompt.outcome_committed'
      ) {
        this.removeQueueSlot(promptId);
        return this.compactQueuedPositions();
      }
      return [];
    }
    const previous = this.#prompts.get(promptId);
    if (record.type === 'prompt.replaced') {
      const content = projectPromptContent(record['content']);
      return [
        this.storePrompt({
          ...promptOrMinimal(previous, promptId, record),
          status: previous?.status ?? 'queued',
          content: content.length > 0 ? content : previous?.content,
          revision: numberOf(record['revision']) ?? previous?.revision,
        }),
      ];
    }
    if (record.type === 'prompt.timing_changed') {
      return [
        this.storePrompt({
          ...promptOrMinimal(previous, promptId, record),
          appendTiming: promptAppendTimingOf(record['appendTiming']) ?? previous?.appendTiming,
          revision: numberOf(record['revision']) ?? previous?.revision,
        }),
      ];
    }
    if (record.type === 'prompt.moved') {
      const ids = stringArrayOf(record['queuedPromptIds']);
      if (ids.length === 0) return [];
      this.#queueOrder.splice(0, this.#queueOrder.length, ...ids);
      const operations: TranscriptOperation[] = [];
      for (const [queuePosition, id] of ids.entries()) {
        if (this.#hiddenPromptIds.has(id) || id.startsWith('\u0000model-switch:')) continue;
        const prior = this.#prompts.get(id) ?? minimalPrompt(id, record);
        operations.push(
          this.storePrompt({
            ...prior,
            status: prior.status === 'running' ? prior.status : 'queued',
            queuePosition,
          }),
        );
      }
      return [...operations, ...this.syncSwitchPositionOps()];
    }
    if (record.type === 'prompt.launch_committed') {
      this.#openBlockedBatchIds.clear();
      this.#promptQueuedAtTurnOrdinal.delete(promptId);
      this.removeQueueSlot(promptId);
      return [
        this.storePrompt({
          ...promptOrMinimal(previous, promptId, record),
          status: 'running',
          queuePosition: undefined,
          deliveryReason: undefined,
          revision: numberOf(record['revision']) ?? previous?.revision,
        }),
        ...this.compactQueuedPositions(),
      ];
    }
    if (record.type === 'prompt.outcome_committed') {
      const terminalPromptId = stringOf(terminal?.['promptId']);
      if (terminalPromptId === undefined) return [];
      this.#openBlockedBatchIds.delete(terminalPromptId);
      this.#promptQueuedAtTurnOrdinal.delete(terminalPromptId);
      this.removeQueueSlot(terminalPromptId);
      const state = stringOf(terminal?.['state']);
      const status: TranscriptPrompt['status'] = state === 'cancelled' ? 'aborted'
        : state === 'failed' ? 'failed' : state === 'blocked' ? 'blocked' : 'completed';
      const prior = this.lookups?.prompt?.(terminalPromptId) ?? this.#prompts.get(terminalPromptId);
      const result = objectOf(terminal?.['result']);
      const projectedError = projectTurnError(result?.['error'] ?? result?.['reason'] ?? record['error']);
      return [
        this.storePrompt({
          ...promptOrMinimal(prior, terminalPromptId, record),
          status,
          finishedAt: isoOf(record.time) ?? prior?.finishedAt,
          queuePosition: undefined,
          deliveryReason: undefined,
          abortedBeforeStart: status === 'aborted' ? prior?.abortedBeforeStart : undefined,
          error: projectedError.error ?? prior?.error,
          errorDetails: projectedError.errorDetails ?? prior?.errorDetails,
        }),
        ...this.compactQueuedPositions(),
      ];
    }
    if (record.type === 'prompt.completed') {
      const reason = stringOf(record['reason']);
      const status: TranscriptPrompt['status'] =
        reason === 'failed' || reason === 'blocked' ? reason : 'completed';
      const projectedError = projectTurnError(record['error']);
      const nextError = projectedError.error ?? previous?.error;
      if (status === 'blocked') {
        if (nextError === undefined) this.#openBlockedBatchIds.add(promptId);
        else this.#openBlockedBatchIds.clear();
      } else {
        this.#openBlockedBatchIds.clear();
      }
      this.#promptQueuedAtTurnOrdinal.delete(promptId);
      this.removeQueueSlot(promptId);
      return [
        this.storePrompt({
          ...promptOrMinimal(previous, promptId, record),
          status,
          queuePosition: undefined,
          deliveryReason: undefined,
          finishedAt: promptRecordTime(record, ['finishedAt']) ?? previous?.finishedAt,
          error: nextError,
          errorDetails: projectedError.errorDetails ?? previous?.errorDetails,
        }),
        ...this.compactQueuedPositions(),
      ];
    }
    if (record.type === 'prompt.aborted') {
      this.#openBlockedBatchIds.clear();
      this.#promptQueuedAtTurnOrdinal.delete(promptId);
      this.removeQueueSlot(promptId);
      return [
        this.storePrompt({
          ...promptOrMinimal(previous, promptId, record),
          status: 'aborted',
          queuePosition: undefined,
          deliveryReason: undefined,
          finishedAt: promptRecordTime(record, ['abortedAt']) ?? previous?.finishedAt,
          abortedBeforeStart:
            record['beforeStart'] === true ? true : previous?.abortedBeforeStart,
        }),
        ...this.compactQueuedPositions(),
      ];
    }
    if (record.type === 'prompt.steered') {
      const activePromptId = stringOf(record['activePromptId']) ?? promptId;
      const steeredAt = promptRecordTime(record, ['steeredAt']) ?? isoOf(record.time) ?? new Date(0).toISOString();
      this.#promptQueuedAtTurnOrdinal.delete(activePromptId);
      this.removeQueueSlot(activePromptId);
      for (const id of stringArrayOf(record['promptIds'])) {
        this.#promptQueuedAtTurnOrdinal.delete(id);
        this.removeQueueSlot(id);
      }
      const operations: TranscriptOperation[] = [];
      if (!this.#hiddenPromptIds.has(activePromptId)) {
        const content = projectPromptContent(record['content']);
        const activePrior =
          this.#prompts.get(activePromptId) ?? minimalPrompt(activePromptId, record);
        const active: TranscriptPrompt = {
          ...activePrior,
          status: isTerminalPromptStatus(activePrior.status) ? activePrior.status : 'running',
          queuePosition: undefined,
          deliveryReason: undefined,
          content:
            activePrior.originKind === 'cron_job'
              ? activePrior.content
              : content.length > 0
                ? content
                : activePrior.content,
          steeredAt,
        };
        operations.push(this.storePrompt(active));
      }
      for (const id of stringArrayOf(record['promptIds'])) {
        if (id === activePromptId || this.#hiddenPromptIds.has(id)) continue;
        const prior = this.#prompts.get(id) ?? minimalPrompt(id, record);
        operations.push(
          this.storePrompt({ ...prior, status: 'completed', queuePosition: undefined, deliveryReason: undefined, finishedAt: steeredAt, steeredAt }),
        );
      }
      return [...operations, ...this.compactQueuedPositions()];
    }
    return [];
  }

  queueOrder(): readonly string[] {
    return this.#queueOrder;
  }

  syncQueueOrder(ids: readonly string[]): void {
    this.#queueOrder.splice(0, this.#queueOrder.length, ...ids);
  }

  switchPositions(): Readonly<Record<string, number>> | undefined {
    return this.#emittedSwitchPositions.size === 0 ? undefined : Object.fromEntries(this.#emittedSwitchPositions);
  }

  syncSwitchPositions(positions: Readonly<Record<string, number>> | undefined): void {
    this.#emittedSwitchPositions.clear();
    if (positions !== undefined) {
      for (const [operationId, slot] of Object.entries(positions)) {
        this.#emittedSwitchPositions.set(operationId, slot);
      }
    }
  }

  syncPrompt(prompt: TranscriptPrompt): void {
    this.#prompts.set(prompt.promptId, prompt);
    if (prompt.status === 'queued') {
      if (!this.#queueOrder.includes(prompt.promptId)) {
        this.insertQueueSlot(prompt.promptId, prompt.queuePosition);
      }
    } else {
      this.removeQueueSlot(prompt.promptId);
    }
  }

  private insertQueueSlot(id: string, queueIndex: number | undefined): void {
    if (this.#queueOrder.includes(id)) return;
    const slot = queueIndex === undefined
      ? this.#queueOrder.length
      : Math.min(Math.max(0, queueIndex), this.#queueOrder.length);
    this.#queueOrder.splice(slot, 0, id);
  }

  private removeQueueSlot(id: string): void {
    const index = this.#queueOrder.indexOf(id);
    if (index >= 0) this.#queueOrder.splice(index, 1);
  }

  private compactQueuedPositions(skipPromptId?: string): TranscriptOperation[] {
    const operations: TranscriptOperation[] = [];
    for (const [slot, id] of this.#queueOrder.entries()) {
      if (id === skipPromptId || this.#hiddenPromptIds.has(id) || id.startsWith('\u0000model-switch:')) continue;
      const prior = this.lookups?.prompt?.(id) ?? this.#prompts.get(id);
      if (prior?.status !== 'queued' || prior.queuePosition === undefined || prior.queuePosition === slot) continue;
      operations.push(this.storePrompt({ ...prior, queuePosition: slot }));
    }
    return [...operations, ...this.syncSwitchPositionOps()];
  }

  private syncSwitchPositionOps(): TranscriptOperation[] {
    const next = new Map<string, number>();
    for (const [slot, id] of this.#queueOrder.entries()) {
      if (id.startsWith('\u0000model-switch:')) {
        next.set(id.slice('\u0000model-switch:'.length), slot);
      }
    }
    if (
      next.size === this.#emittedSwitchPositions.size &&
      [...next.entries()].every(([operationId, slot]) => this.#emittedSwitchPositions.get(operationId) === slot)
    ) {
      return [];
    }
    this.#emittedSwitchPositions.clear();
    for (const [operationId, slot] of next) this.#emittedSwitchPositions.set(operationId, slot);
    return [{
      op: 'meta.merge',
      meta: { modelSwitchQueuePositions: next.size === 0 ? null : Object.fromEntries(next) },
    }];
  }

  private storePrompt(prompt: TranscriptPrompt): TranscriptOperation {
    this.#prompts.set(prompt.promptId, prompt);
    return { op: 'prompt.upsert', prompt };
  }

  private settleSupersededRunningPrompts(
    turnId: string,
    activePromptId: string | undefined,
    finishedAt: string | undefined,
    matchUserMessageId = false,
  ): TranscriptOperation[] {
    const operations: TranscriptOperation[] = [];
    for (const [id, prior] of this.#prompts) {
      if (prior.status !== 'running') continue;
      if (activePromptId !== undefined) {
        if (id === activePromptId) continue;
        if (matchUserMessageId && prior.userMessageId === activePromptId) continue;
      }
      let ownerTurn: TurnHeader | undefined;
      for (const candidate of this.#turnHeaders.values()) {
        if (candidate.promptId === id) {
          ownerTurn = candidate;
          break;
        }
        if (
          candidate.promptId === undefined &&
          (candidate.message?.messageId === id ||
            (prior.userMessageId !== undefined && candidate.message?.messageId === prior.userMessageId))
        ) {
          ownerTurn = candidate;
        }
      }
      if (ownerTurn?.turnId === turnId) continue;
      if (activePromptId === undefined && ownerTurn === undefined) continue;
      const status: TranscriptPrompt['status'] =
        ownerTurn?.state === 'completed'
          ? 'completed'
          : ownerTurn?.state === 'failed'
            ? 'failed'
            : 'aborted';
      this.#openBlockedBatchIds.delete(id);
      this.removeQueueSlot(id);
      operations.push(
        this.storePrompt({
          ...prior,
          status,
          queuePosition: undefined,
          finishedAt: ownerTurn?.endedAt ?? finishedAt ?? prior.finishedAt,
          error: ownerTurn?.error ?? prior.error,
          errorDetails: ownerTurn?.errorDetails ?? prior.errorDetails,
        }),
      );
    }
    return operations;
  }

  private supplemental(record: TranscriptWireRecord, ordinal: number): TranscriptOperation[] {
    if (record.type === 'executor.turn.metadata') {
      const n = numberOf(record['turnId']);
      const execution = executionOf(record);
      if (n === undefined || execution === undefined) return [];
      const turnId = `t${n}`;
      this.#executions.set(turnId, execution);
      const previous = this.lookups?.turn?.(turnId);
      return previous === undefined
        ? []
        : [{ op: 'turn.upsert', turn: { ...previous, execution } }];
    }
    if (record.type === 'executor.plan.update') {
      return [
        {
          op: 'todo.upsert',
          todo: {
            todoId: 'external-plan',
            items: externalPlanItems(record['plan']),
            updatedAt: isoOf(record.time),
          },
        },
      ];
    }
    if (record.type === 'executor.plan.remove') {
      return [
        {
          op: 'todo.upsert',
          todo: { todoId: 'external-plan', items: [], updatedAt: isoOf(record.time) },
        },
      ];
    }
    if (record.type === 'executor.prompt.delivery') {
      const operations: TranscriptOperation[] = [this.marker(record, ordinal, 'executor.prompt.delivery')];
      const promptId = stringOf(record['promptId']);
      if (promptId !== undefined && !this.#hiddenPromptIds.has(promptId)) {
        const previous = this.lookups?.prompt?.(promptId) ?? this.#prompts.get(promptId);
        if (previous?.status === 'queued') {
          const status = stringOf(record['status']);
          const deliveryReason: TranscriptPrompt['deliveryReason'] = status === 'undelivered'
            ? 'external_retry'
            : status === 'queued'
              ? 'executor_deferred'
              : undefined;
          if (previous.deliveryReason !== deliveryReason) {
            operations.push(this.storePrompt({ ...previous, deliveryReason }));
          }
        }
      }
      return operations;
    }
    if (record.type === 'executor.tool.display') return this.externalToolDisplay(record);
    if (record.type === 'executor.runtime.update') {
      if (record['kind'] === 'usage') {
        const value = objectOf(record['value']);
        const used = numberOf(value?.['used']);
        const size = numberOf(value?.['size']);
        if (used === undefined) return [];
        return [{ op: 'meta.merge', meta: { agent: {
          contextTokens: used,
          maxContextTokens: size,
          contextUsage: size !== undefined && size > 0 ? used / size : undefined,
        } } }];
      }
      if (record['kind'] === 'tool_input') return this.externalToolInput(record);
      if (record['kind'] === 'tool_progress') {
        const value = objectOf(record['value']);
        return value === undefined ? [] : this.toolProgress(value);
      }
      const marker = record['kind'] === 'diff' ? 'executor.diff'
        : record['kind'] === 'compaction' ? 'executor.compaction'
        : record['kind'] === 'session' ? 'executor.session'
        : record['kind'] === 'usage' ? 'executor.usage'
        : record['kind'] === 'unknown' ? 'executor.degradation' : undefined;
      return marker === undefined ? [] : [this.marker(record, ordinal, marker)];
    }
    if (record.type === 'tools.update_store' && record['key'] === 'todo') {
      const previous = this.#todo ?? this.lookups?.todo?.('todo');
      this.#todo = {
        ...previous,
        todoId: 'todo',
        items: todoItemsOf(record['value']),
        contentRefs: previous?.contentRefs?.filter((ref) => ref.path[0] !== 'items'),
        updatedAt: isoOf(record.time),
      };
      return [{ op: 'todo.upsert', todo: this.#todo }];
    }
    if (record.type === 'tools.update_store' && record['key'] === 'todo_notes') {
      const previous = this.#todo ?? this.lookups?.todo?.('todo');
      const value = todoNotesUpdateSchema.safeParse(record['value']);
      if (!value.success) {
        this.#todo = {
          ...previous,
          todoId: 'todo', items: previous?.items ?? [],
          notesStatus: { state: 'incompatible', wireOrdinal: ordinal, schemaVersion: 1,
            fields: value.error.issues.map((issue) => issue.path.map(String).join('.') || 'value') },
          updatedAt: isoOf(record.time),
        };
        return [{ op: 'todo.upsert', todo: this.#todo }];
      }
      this.#todo = {
        todoId: 'todo',
        items: previous?.items ?? [],
        notes: value.data.notes,
        notesMeta: value.data.notesMeta,
        contentRefs: previous?.contentRefs?.filter((ref) => ref.path[0] === 'items'),
        updatedAt: isoOf(record.time),
      };
      return [{ op: 'todo.upsert', todo: this.#todo }];
    }
    if (record.type === 'goal.create' || record.type === 'goal.update' || record.type === 'goal.clear') {
      const before = this.#goal;
      const status = stringOf(record['status']);
      const limits = objectOf(record['budgetLimits']);
      if (record.type === 'goal.create') {
        this.#goal = {
          goalId: stringOf(record['goalId']),
          objective: stringOf(record['objective']) ?? '',
          status: isGoalStatus(status) ? status : 'active',
          completionCriterion: stringOf(record['completionCriterion']),
          followUpTiming: goalFollowUpTimingOf(record['followUpTiming']) ?? 'subagents_done',
          controlRevision: numberOf(record['controlRevision']) ?? 1,
          budgetUsed: 0,
          turnsUsed: 0,
          wallClockMs: 0,
          budgetLimit: numberOf(limits?.['tokenBudget']),
          turnBudget: numberOf(limits?.['turnBudget']),
          wallClockBudgetMs: numberOf(limits?.['wallClockBudgetMs']),
        };
      } else if (record.type === 'goal.clear') {
        this.#goal = undefined;
      } else if (before !== undefined) {
        const completionCriterion = record['completionCriterion'];
        const nextStatus = isGoalStatus(status) ? status : before.status;
        this.#goal = {
          ...before,
          objective: stringOf(record['objective']) ?? before.objective,
          completionCriterion: completionCriterion === null
            ? undefined : stringOf(completionCriterion) ?? before.completionCriterion,
          followUpTiming: goalFollowUpTimingOf(record['followUpTiming']) ?? before.followUpTiming,
          controlRevision: numberOf(record['controlRevision']) ?? before.controlRevision,
          status: nextStatus,
          terminalReason: nextStatus !== before.status
            ? nextStatus === 'active' ? undefined : stringOf(record['reason']) : before.terminalReason,
          budgetUsed: numberOf(record['tokensUsed']) ?? before.budgetUsed,
          turnsUsed: numberOf(record['turnsUsed']) ?? before.turnsUsed,
          wallClockMs: numberOf(record['wallClockMs']) ?? before.wallClockMs,
          budgetLimit: limits === undefined ? before.budgetLimit : numberOf(limits['tokenBudget']),
          turnBudget: limits === undefined ? before.turnBudget : numberOf(limits['turnBudget']),
          wallClockBudgetMs: limits === undefined ? before.wallClockBudgetMs : numberOf(limits['wallClockBudgetMs']),
        };
      }
      const change = record.type === 'goal.create' ? { kind: 'created' as const }
        : projectGoalChange(before, this.#goal, {
          reason: stringOf(record['reason']), actor: stringOf(record['actor']),
        });
      const operations: TranscriptOperation[] = [{ op: 'meta.merge', meta: { goal: this.#goal ?? null } }];
      if (change !== undefined) operations.push(this.marker(record, ordinal, 'goal', { change, snapshot: this.#goal ?? null }));
      return operations;
    }
    if (record.type === 'plan_mode.enter') {
      this.#plan = undefined;
      return [
        { op: 'meta.merge', meta: { modes: { plan: {} } } },
        this.marker(record, ordinal, 'plan.enter'),
      ];
    }
    if (record.type === 'plan_mode.exit' || record.type === 'plan_mode.cancel') {
      this.#plan = undefined;
      return [
        { op: 'meta.merge', meta: { modes: { plan: null } } },
        this.marker(record, ordinal, 'plan.exit'),
      ];
    }
    if (record.type === 'agent_message.delivered') {
      return [this.marker(record, ordinal, 'agent_message.delivered')];
    }
    if (record.type === 'plan.revision') {
      this.#plan = {
        reviewPath: stringOf(record['path']),
        version: numberOf(record['version']),
      };
      return [
        { op: 'meta.merge', meta: { modes: { plan: this.#plan } } },
        this.marker(record, ordinal, 'plan.revision'),
      ];
    }
    if (record.type === 'task.started' || record.type === 'task.terminated') {
      const info = objectOf(record['info']);
      const taskId = stringOf(info?.['taskId']);
      if (taskId === undefined) return [];
      const cached = this.#tasks.get(taskId);
      const projected = this.lookups?.task?.(taskId);
      const previous =
        cached === undefined
          ? projected
          : projected === undefined
            ? cached
            : { ...cached, ...projected };
      const agentId = stringOf(info?.['agentId']) ?? previous?.agentId;
      const state = taskStateOf(info?.['status']) ?? previous?.state ?? 'running';
      const stopReason = stringOf(info?.['stopReason']);
      const rawExitCode = info?.['exitCode'];
      const exitCode =
        typeof rawExitCode === 'number' || rawExitCode === null
          ? rawExitCode
          : previous?.exitCode;
      const task: TranscriptTask = {
        taskId,
        kind: taskKindOf(info?.['kind']),
        state,
        detached: booleanOf(info?.['detached']) ?? previous?.detached ?? true,
        lifetime: taskLifetimeOf(info?.['lifetime']) ?? previous?.lifetime,
        ownerAgentId: stringOf(info?.['ownerAgentId']) ?? previous?.ownerAgentId,
        ownerTurnId: numberOf(info?.['ownerTurnId']) ?? previous?.ownerTurnId,
        goalId: stringOf(info?.['goalId']) ?? previous?.goalId,
        receipt: info?.['receiptVerification'] === 'invalid' ? undefined :
          transcriptTaskSchema.shape.receipt.safeParse(info?.['receipt']).data ?? previous?.receipt,
        receiptVerification: transcriptTaskSchema.shape.receiptVerification.safeParse(info?.['receiptVerification']).data ?? previous?.receiptVerification,
        name: stringOf(info?.['collaborationTaskName']) ?? previous?.name,
        subagentName: stringOf(info?.['profile']) ?? previous?.subagentName,
        model: stringOf(info?.['model']) ?? previous?.model,
        thinkingEffort: stringOf(info?.['thinkingEffort']) ?? previous?.thinkingEffort,
        thinkingEffortExplicit: booleanOf(info?.['thinkingEffortExplicit']) ?? previous?.thinkingEffortExplicit,
        executorId: stringOf(info?.['executorId']) ?? previous?.executorId,
        executorProtocol: stringOf(info?.['executorProtocol']) ?? previous?.executorProtocol,
        sourceRef: transcriptTaskSchema.shape.sourceRef.safeParse(info?.['sourceRef']).data ?? previous?.sourceRef,
        parentToolCallId: stringOf(info?.['parentToolCallId']) ?? previous?.parentToolCallId,
        toolCallId: stringOf(info?.['toolCallId']) ?? previous?.toolCallId,
        questionCount: numberOf(info?.['questionCount']) ?? previous?.questionCount,
        exitCode,
        taskKind: stringOf(info?.['kind']) ?? previous?.taskKind,
        description: stringOf(info?.['description']) ?? previous?.description,
        command: stringOf(info?.['command']) ?? previous?.command,
        agentId,
        outputTail: stringOf(record['outputTail']) ?? previous?.outputTail ?? '',
        startedAt: previous?.startedAt ?? isoOf(numberOf(info?.['startedAt'])),
        endedAt: isoOf(numberOf(info?.['endedAt'])) ?? previous?.endedAt,
        resultSummary: previous?.resultSummary,
        usage: previous?.usage,
        error:
          state === 'failed' || state === 'timed_out' || state === 'lost'
            ? (stopReason ?? previous?.error)
            : undefined,
        stateReason: stopReason ?? previous?.stateReason,
      };
      this.#tasks.set(taskId, task);
      const operations: TranscriptOperation[] = [];
      if (record.type === 'task.started') {
        if (task.kind === 'subagent' && agentId !== undefined) {
          this.#subagentTaskIds.set(agentId, taskId);
        }
        operations.push({
          op: 'taskref.upsert',
          item: {
            kind: 'taskref',
            refId: `ref-${taskId}`,
            taskId,
            at: task.startedAt ?? isoOf(record.time),
          },
          beforeTurn: this.taskRefBeforeTurn(task.ownerTurnId),
        });
      }
      if (task.kind !== 'subagent' || task.state !== 'running') {
        operations.push({ op: 'task.upsert', task });
      }
      return operations;
    }
    if (record.type === 'task.notified') {
      const turnId = this.#currentTurnId;
      const turn =
        turnId === undefined ? undefined : this.#turnHeaders.get(turnId) ?? this.lookups?.turn?.(turnId);
      const sourceId = stringOf(record['sourceId']);
      const title = stringOf(record['title']);
      const body = stringOf(record['body']);
      if (
        turnId === undefined ||
        turn === undefined ||
        turn.state !== 'running' ||
        sourceId === undefined ||
        title === undefined ||
        body === undefined ||
        (turn.origin.kind === 'task' && turn.origin.taskId === sourceId)
      ) {
        return [];
      }
      const notificationId = taskNotificationIdOfRecord(record);
      if (notificationId !== undefined && (this.#deliveredTaskNotifications.has(notificationId) || this.#projectedTaskNotificationIds.has(notificationId))) return [];
      if (notificationId !== undefined) this.#projectedTaskNotificationIds.add(notificationId);
      const stepRef = this.#steps.get(turnId);
      const step = stepRef === undefined ? undefined : this.#stepHeaders.get(stepRef.stepId);
      if (step?.state === 'running') {
        return [this.taskNotificationOp(record, turnId, step.stepId)];
      }
      const pending = this.#pendingTaskNotifications.get(turnId);
      if (pending === undefined) this.#pendingTaskNotifications.set(turnId, [record]);
      else pending.push(record);
      return [];
    }
    if (record.type === 'subagent.spawned') {
      const subagentId = stringOf(record['subagentId']);
      const rawParentToolCallId = stringOf(record['parentToolCallId']);
      const detached = booleanOf(record['runInBackground']);
      if (subagentId === undefined || rawParentToolCallId === undefined || detached === undefined) return [];
      const parentToolCallId = rawParentToolCallId === '' ? undefined : rawParentToolCallId;
      const explicitTaskId = stringOf(record['taskId']);
      const taskId = explicitTaskId ?? subagentId;
      if (explicitTaskId === undefined) this.#subagentTaskIds.delete(subagentId);
      else this.#subagentTaskIds.set(subagentId, explicitTaskId);
      const startedAt = isoOf(record.time);
      const hit = parentToolCallId === undefined ? undefined : this.#tools.get(parentToolCallId) ?? this.lookups?.tool?.(parentToolCallId);
      const current = this.#currentTurnId === undefined
        ? undefined
        : this.#turnHeaders.get(this.#currentTurnId) ?? this.lookups?.turn?.(this.#currentTurnId);
      const inferredOwnerTurnId = turnOrdinalOf(hit?.turnId) ?? (current?.state === 'running' ? current.ordinal : undefined);
      const previous = this.#tasks.get(taskId);
      const sameRun =
        previous?.taskId === taskId &&
        previous.kind === 'subagent' &&
        previous.agentId === subagentId &&
        (explicitTaskId !== undefined || previous.startedAt === startedAt);
      const operations: TranscriptOperation[] = [];
      if (sameRun) {
        const task: TranscriptTask = {
          ...previous,
          ownerTurnId: previous.ownerTurnId ?? inferredOwnerTurnId,
          name: stringOf(record['name']) ?? previous.name,
          subagentName: stringOf(record['subagentName']) ?? previous.subagentName,
          model: stringOf(record['model']) ?? previous.model,
          thinkingEffort: stringOf(record['thinkingEffort']) ?? previous.thinkingEffort,
          thinkingEffortExplicit: booleanOf(record['thinkingEffortExplicit']) ?? previous.thinkingEffortExplicit,
          executorId: stringOf(record['executorId']) ?? previous.executorId,
          executorProtocol: stringOf(record['executorProtocol']) ?? previous.executorProtocol,
          parentToolCallId: parentToolCallId ?? previous.parentToolCallId,
          description: stringOf(record['description']) ?? previous.description,
        };
        const enriched = transcriptResidentValueEquals(previous, task) ? previous : task;
        this.#tasks.set(taskId, enriched);
        this.#replayedSubagentSpawns.set(subagentId, taskId);
        operations.push({ op: 'task.upsert', task: enriched });
      } else {
        this.#replayedSubagentSpawns.delete(subagentId);
        const task: TranscriptTask = {
          taskId,
          kind: 'subagent',
          state: 'running',
          detached,
          ownerTurnId: explicitTaskId === undefined ? inferredOwnerTurnId : previous?.ownerTurnId ?? inferredOwnerTurnId,
          name: stringOf(record['name']),
          subagentName: stringOf(record['subagentName']),
          model: stringOf(record['model']),
          thinkingEffort: stringOf(record['thinkingEffort']),
          thinkingEffortExplicit: booleanOf(record['thinkingEffortExplicit']),
          executorId: stringOf(record['executorId']),
          executorProtocol: stringOf(record['executorProtocol']),
          parentToolCallId,
          description: stringOf(record['description']),
          agentId: subagentId,
          outputTail: '',
          startedAt,
        };
        this.#tasks.set(taskId, task);
        operations.push({ op: 'task.upsert', task });
      }
      if (parentToolCallId !== undefined && hit !== undefined && !hit.frame.agentRefs?.some((ref) => ref.agentId === subagentId)) {
        const frame: ToolCallFrame = {
          ...hit.frame,
          agentRefs: [
            ...(hit.frame.agentRefs ?? []),
            {
              agentId: subagentId,
              role: 'child',
            },
          ],
        };
        this.storeTool(parentToolCallId, { ...hit, frame });
        operations.push({ op: 'frame.upsert', turnId: hit.turnId, stepId: hit.stepId, frame });
      }
      return operations;
    }
    if (
      record.type === 'subagent.started' ||
      record.type === 'subagent.completed' ||
      record.type === 'subagent.failed' ||
      record.type === 'subagent.suspended'
    ) {
      const subagentId = stringOf(record['subagentId']);
      if (subagentId === undefined) return [];
      const taskId =
        stringOf(record['taskId']) ?? this.#subagentTaskIds.get(subagentId) ?? subagentId;
      if (
        record.type === 'subagent.started' &&
        this.#replayedSubagentSpawns.get(subagentId) === taskId
      ) {
        return [];
      }
      this.#replayedSubagentSpawns.delete(subagentId);
      const cached = this.#tasks.get(taskId);
      const projected = this.lookups?.task?.(taskId);
      const previous =
        cached === undefined
          ? projected
          : projected === undefined
            ? cached
            : { ...cached, ...projected };
      if (record.type === 'subagent.started') {
        const at = isoOf(record.time);
        const task: TranscriptTask = {
          ...previous,
          taskId,
          kind: 'subagent',
          state: 'running',
          detached: previous?.detached ?? true,
          name: previous?.name,
          subagentName: previous?.subagentName,
          description: previous?.description,
          agentId: subagentId,
          outputTail: previous?.outputTail ?? '',
          startedAt:
            previous?.kind === 'subagent' &&
            previous.agentId === subagentId &&
            previous.state === 'running'
              ? (previous.startedAt ?? at)
              : at,
        };
        this.#tasks.set(taskId, task);
        return [{ op: 'task.upsert', task }];
      }
      const terminal = record.type === 'subagent.completed' || record.type === 'subagent.failed';
      const error = stringOf(record['error']);
      const state =
        record.type === 'subagent.completed'
          ? 'completed'
          : record.type === 'subagent.failed'
            ? error === 'terminated'
              ? 'killed'
              : 'failed'
            : 'running';
      const task: TranscriptTask = {
        ...previous,
        taskId,
        kind: 'subagent',
        state,
        detached: previous?.detached ?? true,
        name: previous?.name,
        subagentName: previous?.subagentName,
        description: previous?.description,
        agentId: subagentId,
        outputTail: previous?.outputTail ?? '',
        startedAt: previous?.startedAt ?? isoOf(record.time),
        endedAt: terminal ? isoOf(record.time) : previous?.endedAt,
        resultSummary: stringOf(record['resultSummary']) ?? previous?.resultSummary,
        usage: usageOf(record['usage']) ?? previous?.usage,
        error: state === 'failed' ? (error ?? previous?.error) : undefined,
        stateReason: stringOf(record['reason']) ?? error ?? previous?.stateReason,
      };
      this.#tasks.set(taskId, task);
      return [{ op: 'task.upsert', task }];
    }
    if (record.type === 'interaction.request') {
      const interactionId = stringOf(record['id']);
      const interactionKind = stringOf(record['kind']);
      if (
        interactionId === undefined ||
        (interactionKind !== 'approval' && interactionKind !== 'question')
      ) {
        return [];
      }
      const request = projectWireQuestionRequest(interactionId, interactionKind, record['request'], record.time);
      const requestToolCallId = stringOf(objectOf(request)?.['toolCallId']);
      const toolCallId = stringOf(record['toolCallId']) ?? requestToolCallId;
      const recordOrigin = objectOf(record['origin']);
      const originAgentId = stringOf(record['agentId']);
      const originTurnId = numberOf(record['turnId']);
      const origin =
        recordOrigin ??
        (originAgentId === undefined && originTurnId === undefined
          ? undefined
          : { agentId: originAgentId, turnId: originTurnId });
      const interaction: TranscriptInteraction = {
        interactionId,
        interactionKind,
        toolCallId,
        origin,
        anchor: toolCallId === undefined ? undefined : { kind: 'tool_call', toolCallId },
        state: 'pending',
        request,
      };
      this.#interactions.set(interactionId, interaction);
      return [{ op: 'interaction.upsert', interaction }];
    }
    if (record.type === 'interaction.resolved') {
      const interactionId = stringOf(record['id']);
      const previous = interactionId === undefined ? undefined : this.#interactions.get(interactionId);
      if (interactionId === undefined || previous === undefined) return [];
      const response = record['response'];
      const reviewer = typeof response === 'object' && response !== null && 'reviewer' in response
        ? response.reviewer
        : undefined;
      const validReviewer = typeof reviewer === 'object' && reviewer !== null &&
        'backend' in reviewer && (reviewer.backend === 'model' || reviewer.backend === 'jev') &&
        'reason' in reviewer && typeof reviewer.reason === 'string' &&
        'confidence' in reviewer && typeof reviewer.confidence === 'number' &&
        reviewer.confidence >= 0 && reviewer.confidence <= 1;
      const interaction: TranscriptInteraction = {
        ...previous,
        state: projectInteractionEndState(previous.interactionKind, response),
        response,
        ...(validReviewer ? { reviewer: {
          backend: reviewer.backend as 'model' | 'jev',
          reason: reviewer.reason as string,
          confidence: reviewer.confidence as number,
        } } : {}),
      };
      this.#interactions.set(interactionId, interaction);
      return [{ op: 'interaction.upsert', interaction }];
    }
    if (record.type === 'turn.step.interrupted') {
      const turnId = turnIdOf(record['turnId'], this.#currentTurnId);
      const stepOrdinal = numberOf(record['step']);
      const reason = stringOf(record['reason']);
      if (turnId === undefined || stepOrdinal === undefined || reason === undefined) return [];
      const recordStepId = stringOf(record['stepId']);
      const existing =
        (recordStepId === undefined ? undefined : this.#stepHeaders.get(recordStepId)) ??
        this.stepForOrdinal(turnId, stepOrdinal);
      const stepId = recordStepId ?? existing?.stepId ?? `${turnId}.${stepOrdinal}`;
      const step: StepHeader = {
        kind: 'step',
        stepId,
        turnId,
        ordinal: stepOrdinal,
        state: 'interrupted',
        startedAt: existing?.startedAt,
        endedAt: isoOf(record.time),
        usage: existing?.usage,
        finishReason: existing?.finishReason,
        timing: existing?.timing,
        endReason: reason,
        endMessage: stringOf(record['message']),
      };
      this.storeStep(stepId, step);
      return [this.ensureTurn(turnId), { op: 'step.upsert', turnId, step }];
    }
    if (record.type === 'turn.step.retrying') {
      const turnId = turnIdOf(record['turnId'], this.#currentTurnId);
      const stepOrdinal = numberOf(record['step']);
      const failedAttempt = numberOf(record['failedAttempt']);
      const nextAttempt = numberOf(record['nextAttempt']);
      const maxAttempts = numberOf(record['maxAttempts']);
      const delayMs = numberOf(record['delayMs']);
      const errorName = stringOf(record['errorName']);
      const errorMessage = stringOf(record['errorMessage']);
      if (turnId === undefined || stepOrdinal === undefined || failedAttempt === undefined ||
        nextAttempt === undefined || maxAttempts === undefined || delayMs === undefined ||
        errorName === undefined || errorMessage === undefined) return [];
      const recordStepId = stringOf(record['stepId']);
      const existing = (recordStepId === undefined ? undefined : this.#stepHeaders.get(recordStepId)) ??
        this.stepForOrdinal(turnId, stepOrdinal);
      const stepId = recordStepId ?? existing?.stepId ?? `${turnId}.${stepOrdinal}`;
      const step: StepHeader = {
        ...existing,
        kind: 'step',
        stepId,
        turnId,
        ordinal: stepOrdinal,
        state: 'running',
        startedAt: existing?.startedAt ?? isoOf(record.time),
        retry: { failedAttempt, nextAttempt, maxAttempts, delayMs, errorName, errorMessage,
          statusCode: numberOf(record['statusCode']) },
      };
      this.storeStep(stepId, step);
      return [this.ensureTurn(turnId), { op: 'step.upsert', turnId, step }];
    }
    if (record.type === 'turn.cancel' && record['target'] !== 'queued') {
      const cancelTurnId = turnIdOf(record['turnId'], this.#currentTurnId);
      const userCancelled = record['reason'] === 'user_cancelled';
      if (cancelTurnId !== undefined) {
        this.#cancelRequests.set(cancelTurnId, userCancelled ? 'user' : 'aborted');
      }
      return record['target'] === 'active' && userCancelled
        ? [this.marker(record, ordinal, 'interruption')]
        : [];
    }
    return [];
  }

  private taskNotificationOp(
    record: TranscriptWireRecord,
    turnId: string,
    stepId: string,
  ): TranscriptOperation {
    const sourceId = stringOf(record['sourceId'])!;
    return {
      op: 'frame.upsert',
      turnId,
      stepId,
      frame: {
        kind: 'text',
        frameId: taskNotificationFrameId(sourceId),
        role: 'user',
        text: `${stringOf(record['title'])!}\n${stringOf(record['body'])!}`.trim(),
        taskId: sourceId,
        origin: { kind: 'task', taskId: sourceId },
      },
    };
  }

  private takePendingTaskNotifications(turnId: string, stepId: string): TranscriptOperation[] {
    const pending = this.#pendingTaskNotifications.get(turnId);
    if (pending === undefined) return [];
    this.#pendingTaskNotifications.delete(turnId);
    return pending.map((record) => this.taskNotificationOp(record, turnId, stepId));
  }

  private marker(
    record: TranscriptWireRecord,
    ordinal: number,
    marker: string,
    payload: unknown = record,
  ): TranscriptOperation {
    return {
      op: 'marker.upsert',
      item: {
        kind: 'marker',
        markerId: `wire:v2:${record.type}:${transcriptWireFactId(record, ordinal)}`,
        marker,
        payload,
        at: isoOf(record.time),
      },
    };
  }

  private externalActivity(record: TranscriptWireRecord): TranscriptOperation[] {
    const activity = externalActivityOf(record);
    if (activity === undefined) return [];
    const turnId = `t${activity.turnId}`;
    const previous = this.#turnHeaders.get(turnId) ?? this.lookups?.turn?.(turnId);
    const terminal = activity.phase !== 'started';
    const state = activity.phase === 'failed'
      ? 'failed'
      : activity.phase === 'cancelled'
        ? 'cancelled'
        : terminal
          ? 'completed'
          : 'running';
    const turn: TurnHeader = {
      kind: 'turn',
      turnId,
      ordinal: activity.turnId,
      state,
      origin: { kind: 'external', payload: { ...activity, turnId } },
      startedAt: previous?.startedAt ?? isoOf(record.time),
      endedAt: terminal ? isoOf(record.time) : previous?.endedAt,
      error: activity.error ?? previous?.error,
    };
    this.#canonicalTurns.add(turnId);
    this.trackTurn(turnId);
    if (terminal) {
      this.#openTurnOrdinals.delete(activity.turnId);
    } else {
      this.#openTurnOrdinals.add(activity.turnId);
      this.#latestTurnOrdinal = activity.turnId;
    }
    this.#turnHeaders.set(turnId, turn);
    this.#currentTurnId = turnId;
    return [{ op: 'turn.upsert', turn }];
  }

  private externalText(record: TranscriptWireRecord): TranscriptOperation[] {
    const text = externalTextOf(record);
    if (text === undefined) return [];
    const marker: TranscriptMarker = {
      kind: 'marker',
      markerId: `external-text:${text.recordId}`,
      marker: 'external.text',
      payload: text,
      at: isoOf(record.time),
    };
    return [{ op: 'marker.upsert', item: marker }];
  }

  private turnPrompt(record: TranscriptWireRecord, ordinal: number): TranscriptOperation[] {
    const rawTurnId = numberOf(record['turnId']);
    const turnOrdinal = rawTurnId ?? this.#legacyTurnOrdinal++;
    this.#legacyTurnOrdinal = Math.max(this.#legacyTurnOrdinal, turnOrdinal + 1);
    const turnId = `t${turnOrdinal}`;
    this.#canonicalTurns.add(turnId);
    this.trackTurn(turnId);
    this.#openTurnOrdinals.add(turnOrdinal);
    this.#latestTurnOrdinal = turnOrdinal;
    const rawOrigin = objectOf(record['origin']);
    if (rawOrigin?.['kind'] === 'system_trigger' && rawOrigin['name'] === 'interruption_recovery') {
      this.#recoveryTurnOrdinals.add(turnOrdinal);
    }
    const explicitPromptId = stringOf(record['promptId']);
    const promptId = explicitPromptId ?? stringOf(record['messageId']);
    const messageId = promptId === undefined
      ? undefined
      : this.#prompts.get(promptId)?.userMessageId ?? this.#promptUserMessageIds.get(promptId) ?? promptId;
    const previous = this.#turnHeaders.get(turnId);
    const alreadyDelivered = messageId !== undefined && this.#deliveries.has(messageId);
    if (alreadyDelivered && previous?.message?.messageId === messageId) return [];
    const materialized = record['managed'] === true && messageId !== undefined && previous?.message?.messageId === messageId
      ? previous
      : undefined;
    const headerOnly = record['managed'] === true || alreadyDelivered;
    if (isUndoAnchorOrigin(record['origin']) && !headerOnly) this.#undoAnchors.add(turnId);
    const input = headerOnly ? [] : arrayOf(record['input']);
    const activations = headerOnly ? [] : bundledSkillActivations(record['origin']);
    const openingInput = input.slice(activations.length);
    const prompt = openingInput.map(textOfPart).join('');
    const priorEndedAt = isoOf(this.#previousRecordTime ?? record.time);
    this.#currentTurnId = turnId;
    this.#currentPromptId = promptId;
    const attachmentIds: string[] = [];
    const operations: TranscriptOperation[] = [
      ...this.settleSupersededRunningPrompts(turnId, promptId, priorEndedAt, explicitPromptId === undefined),
      ...activations.map((activation, index): TranscriptOperation => ({
        op: 'marker.upsert',
        item: {
          kind: 'marker',
          markerId: `wire:v2:skill:${activation.activationId}`,
          marker: 'skill',
          payload: {
            text: textOfPart(input[index]),
            origin: { kind: 'skill_activation', trigger: 'user-slash', ...activation },
          },
          at: isoOf(record.time),
        },
        beforeTurn: turnOrdinal,
      })),
    ];
    if (activations.length > 0) {
      this.#turnOwnedItemIds.set(
        turnId,
        activations.map((activation) => `wire:v2:skill:${activation.activationId}`),
      );
    }
    for (const value of openingInput) {
      const media = mediaOf(objectOf(value));
      if (media === undefined) continue;
      const attachmentId = `${turnId}.att${attachmentIds.length + 1}`;
      attachmentIds.push(attachmentId);
      operations.push({
        op: 'attachment.upsert',
        attachment: {
          attachmentId,
          mediaType: media.mediaType ?? `${media.kind}/*`,
          name: media.name,
          size: media.size,
          source: media.source,
          originalFileId: media.originalFileId,
          owner: { kind: 'turn', turnId },
        },
      });
    }
    const turn: TurnHeader = {
      kind: 'turn',
      turnId,
      ordinal: turnOrdinal,
      state: 'running',
      origin: mapOrigin(record['origin']),
      promptId: stringOf(record['promptId']),
      message: {
        messageId: messageId ?? `${this.recordIdentity(ordinal)}:message`,
        role: 'user',
        revision: numberOf(record['revision']) ?? 0,
        provenance: this.recordProvenance(ordinal, promptId === undefined ? 'legacy-wire' : 'engine'),
        lineage: lineageOf(record['lineage']),
      },
      prompt: materialized?.prompt ?? (headerOnly ? undefined : prompt.length > 0 ? prompt : undefined),
      presentation: materialized?.presentation ?? contentTextPresentation(openingInput),
      attachmentIds: materialized?.attachmentIds ?? (attachmentIds.length > 0 ? attachmentIds : undefined),
      startedAt: materialized?.startedAt ?? isoOf(record.time),
    };
    this.#turnHeaders.set(turnId, turn);
    operations.push(
      { op: 'turn.upsert', turn },
      {
        op: 'meta.merge',
        meta: {
          activity: 'turn',
          agent: { phase: { kind: 'running', turnId: turnOrdinal, step: 0, stepId: '', since: numberOf(record.time) ?? 0 } },
        },
      },
    );
    return operations;
  }

  private turnSteer(record: TranscriptWireRecord, ordinal: number): TranscriptOperation[] {
    if (record['managed'] === true) return [];
    const turnId = turnIdOf(record['turnId'], this.#currentTurnId);
    if (turnId === undefined) return [];
    const input = arrayOf(record['input']);
    const text = input.map(textOfPart).join('');
    const media = mediaPartsOf(input);
    if (text.length === 0 && media.length === 0) return [];
    const rawPromptId = stringOf(record['promptId']);
    const explicitPromptId = rawPromptId === undefined
      ? undefined
      : this.#prompts.get(rawPromptId)?.userMessageId ?? this.#promptUserMessageIds.get(rawPromptId) ?? rawPromptId;
    const promptId = explicitPromptId ?? `${this.recordIdentity(ordinal)}:steer`;
    const pending = this.#pendingSteers.get(turnId);
    const steer: PendingSteer = {
      promptId,
      explicitPromptId,
      ordinal,
      text,
      presentation: contentTextPresentation(input),
      media,
      revision: numberOf(record['revision']) ?? 0,
      provenance: this.recordProvenance(ordinal, explicitPromptId === undefined ? 'legacy-wire' : 'engine'),
      origin: record['origin'],
    };
    if (pending === undefined) this.#pendingSteers.set(turnId, [steer]);
    else pending.push(steer);
    if (explicitPromptId === undefined) {
      let credits = this.#unpairedSteerCredits.get(turnId);
      if (credits === undefined) {
        credits = new Map();
        this.#unpairedSteerCredits.set(turnId, credits);
      }
      const originKind = legacyOriginKind(record['origin']);
      credits.set(originKind, (credits.get(originKind) ?? 0) + 1);
    }
    return [];
  }

  private takePendingSteers(turnId: string, stepId: string): TranscriptOperation[] {
    const pending = this.#pendingSteers.get(turnId);
    if (pending === undefined || pending.length === 0) return [];
    this.#pendingSteers.delete(turnId);
    const operations: TranscriptOperation[] = [];
    for (const steer of pending) {
      if (steer.explicitPromptId !== undefined) this.#steeredMessages.set(steer.explicitPromptId, steer.ordinal);
      if (isUndoAnchorOrigin(steer.origin) && !this.#deliveryUndoRecords.has(steer.promptId)) {
        this.#deliveryUndoRecords.set(steer.promptId, { ordinal: steer.ordinal, anchor: true });
        if (!this.#deliveries.has(steer.promptId)) {
          this.#deliveries.set(steer.promptId, {
            deliveryId: `legacy:steer:${steer.promptId}`,
            messageId: steer.promptId,
            turnId,
            stepId,
            deliveredAt: isoOf(this.#lastRecordTime),
            origin: deliveryOrigin(undefined, stringOf(objectOf(steer.origin)?.['kind'])),
          });
        }
      }
      const attachmentIds: string[] = [];
      for (const media of steer.media) {
        const attachmentId = `${steer.promptId}.att${attachmentIds.length + 1}`;
        attachmentIds.push(attachmentId);
        operations.push({
          op: 'attachment.upsert',
          attachment: {
            attachmentId,
            mediaType: media.mediaType ?? `${media.kind}/*`,
            name: media.name,
            size: media.size,
            source: media.source,
            originalFileId: media.originalFileId,
            owner: { kind: 'frame', turnId, stepId, frameId: steer.promptId },
          },
        });
      }
      operations.push({
        op: 'frame.upsert',
        turnId,
        stepId,
        frame: {
          kind: 'text',
          frameId: steer.promptId,
          part: {
            partId: steer.promptId,
            messageId: steer.promptId,
            revision: steer.revision,
            provenance: steer.provenance,
          },
          role: 'user',
          text: steer.text,
          presentation: steer.presentation,
          origin: projectTranscriptUserOrigin(steer.origin) ?? steer.origin,
          attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
        },
      });
    }
    return operations;
  }

  private consumeSteeredUserMessage(
    messageId: string,
    origin: Readonly<Record<string, unknown>> | undefined,
    ordinal: number,
  ): boolean {
    if (this.#steeredMessages.has(messageId)) return true;
    const turnId = this.#currentTurnId;
    const pending = turnId === undefined ? undefined : this.#pendingSteers.get(turnId);
    const steer = pending?.find((item) => item.explicitPromptId === messageId);
    if (steer !== undefined) {
      this.#steeredMessages.set(messageId, steer.ordinal);
      return true;
    }
    if (turnId === undefined || !isVisibleLegacyTurnOrigin(this.agentId, origin)) return false;
    const credits = this.#unpairedSteerCredits.get(turnId);
    const originKind = legacyOriginKind(origin);
    const count = credits?.get(originKind) ?? 0;
    if (count === 0) return false;
    credits!.set(originKind, count - 1);
    this.#steeredMessages.set(messageId, ordinal);
    return true;
  }

  private legacyMessage(record: TranscriptWireRecord, ordinal: number, opensTurn = false): TranscriptOperation[] {
    const message = objectOf(record['message']);
    const role = stringOf(message?.['role']);
    const origin = objectOf(message?.['origin']);
    if (origin?.['kind'] === 'external_record') return [];
    if (message === undefined || role === undefined || role === 'system') return [];
    const messageId = stringOf(message['id']) ?? `${this.recordIdentity(ordinal)}:message`;
    const content = arrayOf(message['content']);
    if (role === 'user') {
      const notificationId = taskNotificationIdOfMessage(message);
      if (notificationId !== undefined) {
        this.#deliveredTaskNotifications.set(notificationId, messageId);
        for (const [turnId, pending] of this.#pendingTaskNotifications) {
          this.#pendingTaskNotifications.set(turnId, pending.filter((notification) => taskNotificationIdOfRecord(notification) !== notificationId));
        }
      }
      const canonicalDelivery = objectOf(record['delivery']);
      if (canonicalDelivery !== undefined) return this.deliveredMessage(record, message, ordinal, canonicalDelivery);
      if (!opensTurn && (messageId === this.#currentPromptId || this.#deliveries.has(messageId) || this.consumeSteeredUserMessage(messageId, origin, ordinal))) return [];
      if (!opensTurn && (
        notificationId !== undefined ||
        origin?.['kind'] === 'agent_message' ||
        origin?.['kind'] === 'branch_fold' ||
        origin?.['kind'] === 'injection' ||
        (this.#canonicalTurns.size > 0 && isVisibleLegacyTurnOrigin(this.agentId, origin))
      )) return this.deliveredMessage(record, message, ordinal);
      const turnOrdinal = this.#legacyTurnOrdinal++;
      if (!isVisibleLegacyTurnOrigin(this.agentId, origin)) return [];
      const turnId = `t${turnOrdinal}`;
      this.#currentTurnId = turnId;
      this.#currentPromptId = messageId;
      this.trackTurn(turnId);
      if (isUndoAnchorOrigin(message['origin'])) this.#undoAnchors.add(turnId);
      const activations = bundledSkillActivations(message['origin']);
      const openingContent = content.slice(activations.length);
      const attachmentIds: string[] = [];
      const operations: TranscriptOperation[] = activations.map((activation, index) => ({
        op: 'marker.upsert',
        item: {
          kind: 'marker',
          markerId: `wire:v2:skill:${activation.activationId}`,
          marker: 'skill',
          payload: {
            text: textOfPart(content[index]),
            origin: { kind: 'skill_activation', trigger: 'user-slash', ...activation },
          },
          at: isoOf(record.time),
        },
        beforeTurn: turnOrdinal,
      }));
      if (activations.length > 0) {
        this.#turnOwnedItemIds.set(
          turnId,
          activations.map((activation) => `wire:v2:skill:${activation.activationId}`),
        );
      }
      for (const value of openingContent) {
        const media = mediaOf(objectOf(value));
        if (media === undefined) continue;
        const attachmentId = `${turnId}.att${attachmentIds.length + 1}`;
        attachmentIds.push(attachmentId);
        operations.push({
          op: 'attachment.upsert',
          attachment: {
            attachmentId,
            mediaType: media.mediaType ?? `${media.kind}/*`,
            name: media.name,
            size: media.size,
            source: media.source,
            originalFileId: media.originalFileId,
            owner: { kind: 'turn', turnId },
          },
        });
      }
      const prompt = openingContent.map(textOfPart).join('');
      const turn: TurnHeader = {
        kind: 'turn',
        turnId,
        ordinal: turnOrdinal,
        state: 'running',
        origin: mapOrigin(message['origin']),
        message: {
          messageId,
          role: 'user',
          revision: 0,
          provenance: this.recordProvenance(ordinal),
        },
        prompt: prompt.length > 0 ? prompt : undefined,
        presentation: contentTextPresentation(openingContent),
        attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
        startedAt: isoOf(record.time),
      };
      this.#turnHeaders.set(turnId, turn);
      operations.push({ op: 'turn.upsert', turn });
      return operations;
    }
    if (role === 'assistant') {
      if (origin?.['kind'] === 'hook_result') {
        const raw = content.map(textOfPart).join('').trim();
        const match = /^<hook_result\b[^>]*>\s*([\s\S]*?)\s*<\/hook_result>$/i.exec(raw);
        const hookReason = (match?.[1] ?? raw).trim();
        const operations: TranscriptOperation[] = [];
        if (origin['blocked'] === true && hookReason.length > 0 && this.#openBlockedBatchIds.size > 0) {
          for (const promptId of this.#openBlockedBatchIds) {
            const candidate = this.lookups?.prompt?.(promptId) ?? this.#prompts.get(promptId);
            if (candidate?.status === 'blocked' && candidate.error === undefined) {
              operations.push(this.storePrompt({ ...candidate, error: hookReason }));
            }
          }
          this.#openBlockedBatchIds.clear();
        }
        const activeTurn = this.#currentTurnId === undefined
          ? undefined
          : this.#turnHeaders.get(this.#currentTurnId) ?? this.lookups?.turn?.(this.#currentTurnId);
        if (activeTurn?.state === 'running' && origin['blocked'] !== true) {
          operations.push(...this.legacyAssistant(message, ordinal, record.time));
        }
        return operations;
      }
      return this.legacyAssistant(message, ordinal, record.time);
    }
    if (role === 'tool') {
      const toolCallId = stringOf(message['toolCallId']);
      if (toolCallId === undefined) return [];
      return this.toolResult(
        {
          toolCallId,
          result: {
            output: content.map(textOfPart).join(''),
            isError: message['isError'] === true,
            note: stringOf(message['note']),
          },
        },
        record.time,
      );
    }
    return [];
  }

  private deliveredMessage(
    record: TranscriptWireRecord,
    message: Readonly<Record<string, unknown>>,
    ordinal: number,
    canonical?: Readonly<Record<string, unknown>>,
  ): TranscriptOperation[] {
    const messageId = stringOf(canonical?.['messageId']) ?? stringOf(message['id']) ?? `${this.recordIdentity(ordinal)}:message`;
    if (this.#deliveries.has(messageId)) return this.reviseDeliveredUserFrame(messageId, message);
    const origin = objectOf(message['origin']);
    const current = this.#currentTurnId === undefined ? undefined : this.#turnHeaders.get(this.#currentTurnId);
    const inferredTurn = current?.state === 'running' ? current.turnId : undefined;
    const turnId = canonical === undefined
      ? inferredTurn
      : turnIdOf(canonical['turnId'], undefined) ?? inferredTurn;
    const priorStep = turnId === undefined ? undefined : this.#steps.get(turnId);
    const inferredStep = canonical === undefined || canonical['turnId'] === undefined;
    const openedStep = inferredStep && turnId !== undefined ? this.runningStepAhead(turnId, priorStep) : undefined;
    const acceptedStepId = inferredStep ? openedStep?.stepId ?? priorStep?.stepId : stringOf(canonical?.['stepId']);
    const acceptedStep = inferredStep ? openedStep?.ordinal ?? priorStep?.ordinal : numberOf(canonical?.['step']);
    const stepId = turnId === undefined ? undefined : acceptedStepId ?? priorStep?.stepId ?? `${turnId}.delivery`;
    const stepOrdinal = acceptedStep ?? priorStep?.ordinal ?? 0;
    const delivery: MessageDelivery = {
      deliveryId: stringOf(canonical?.['deliveryId']) ?? `legacy:delivery:${messageId}`,
      messageId,
      turnId,
      stepId: acceptedStepId,
      step: acceptedStep,
      deliveredAt: stringOf(canonical?.['deliveredAt']) ?? isoOf(record.time),
      origin: deliveryOrigin(canonical?.['origin'], origin?.['kind']),
    };
    this.#deliveries.set(messageId, delivery);
    const turn = turnId === undefined ? undefined : this.#turnHeaders.get(turnId);
    const openedTurn = turn !== undefined && (turn.message?.messageId === messageId || turn.promptId === messageId) ? turn : undefined;
    this.#deliveryUndoRecords.set(messageId, {
      ordinal,
      anchor: isUndoAnchorOrigin(message['origin']) && openedTurn === undefined,
    });
    if (openedTurn !== undefined) {
      if (isUndoAnchorOrigin(message['origin'])) this.#undoAnchors.add(openedTurn.turnId);
      if (openedTurn.prompt !== undefined) return [];
    }
    const input = arrayOf(message['content']);
    const activations = bundledSkillActivations(message['origin']);
    const content = input.slice(activations.length);
    const text = content.map(textOfPart).join('');
    const operations: TranscriptOperation[] = [];
    if (openedTurn !== undefined && activations.length > 0) {
      this.#turnOwnedItemIds.set(openedTurn.turnId, activations.map((activation) => `wire:v2:skill:${activation.activationId}`));
      operations.push(...activations.map((activation, index): TranscriptOperation => ({
        op: 'marker.upsert',
        item: {
          kind: 'marker', markerId: `wire:v2:skill:${activation.activationId}`, marker: 'skill',
          payload: { text: textOfPart(input[index]), origin: { kind: 'skill_activation', trigger: 'user-slash', ...activation } },
          at: delivery.deliveredAt,
        },
        beforeTurn: openedTurn.ordinal,
      })));
    }
    const attachmentIds: string[] = [];
    for (const media of mediaPartsOf(content)) {
      const attachmentId = `${messageId}.att${attachmentIds.length + 1}`;
      attachmentIds.push(attachmentId);
      operations.push({
        op: 'attachment.upsert',
        attachment: {
          attachmentId, mediaType: media.mediaType ?? `${media.kind}/*`, name: media.name, size: media.size, source: media.source,
          originalFileId: media.originalFileId,
          owner: openedTurn !== undefined ? { kind: 'turn', turnId: openedTurn.turnId }
            : turnId === undefined || stepId === undefined ? undefined : { kind: 'frame', turnId, stepId, frameId: messageId },
        },
      });
    }
    if (openedTurn !== undefined) {
      const deliveredTurn: TurnHeader = {
        ...openedTurn, prompt: text.length === 0 ? undefined : text,
        presentation: contentTextPresentation(content),
        attachmentIds: attachmentIds.length === 0 ? undefined : attachmentIds, delivery,
      };
      this.#turnHeaders.set(openedTurn.turnId, deliveredTurn);
      operations.push({ op: 'turn.upsert', turn: deliveredTurn });
      return operations;
    }
    if (turnId === undefined || stepId === undefined) {
      operations.push({
        op: 'marker.upsert',
        item: {
          kind: 'marker', markerId: `message-delivery:${messageId}`, marker: 'message.delivery',
          at: delivery.deliveredAt,
          payload: { messageId, text, presentation: contentTextPresentation(content), origin: message['origin'], delivery, attachmentIds },
        },
      });
      return operations;
    }
    if (turn === undefined) operations.push(this.ensureTurn(turnId));
    if (!this.#stepHeaders.has(stepId)) {
      const step: StepHeader = {
        kind: 'step', turnId, stepId, ordinal: stepOrdinal,
        state: canonical?.['stepId'] === undefined ? 'completed' : 'running',
        startedAt: delivery.deliveredAt,
      };
      this.storeStep(stepId, step);
      operations.push({ op: 'step.upsert', turnId, step });
    }
    const place = canonical?.['placement'] === 'safety_boundary' ? 'safety_boundary' as const : undefined;
    const frameIndex = place === undefined ? undefined : this.boundaryFrameIndex(turnId, stepId);
    operations.push({
      op: 'frame.upsert', turnId, stepId,
      place, frameIndex,
      frame: {
        kind: 'text', frameId: messageId,
        part: {
          partId: messageId, messageId, revision: numberOf(message['revision']) ?? 0,
          provenance: this.recordProvenance(ordinal, canonical === undefined ? 'legacy-wire' : 'engine'),
        },
        role: 'user', text,
        presentation: contentTextPresentation(content),
        origin: projectTranscriptUserOrigin(message['origin']) ?? message['origin'],
        delivery, attachmentIds: attachmentIds.length === 0 ? undefined : attachmentIds,
      },
    });
    return operations;
  }

  private reviseDeliveredUserFrame(
    messageId: string,
    message: Readonly<Record<string, unknown>>,
  ): TranscriptOperation[] {
    const delivery = this.#deliveries.get(messageId);
    const turnId = delivery?.turnId;
    const stepId = delivery?.stepId;
    if (turnId === undefined || stepId === undefined) return [];
    const key = `${turnId}\0${stepId}\0${messageId}`;
    const stored = this.#frameRecords.get(key)?.operation;
    const previous = stored?.frame;
    if (stored === undefined || previous === undefined || previous.kind !== 'text' || previous.role !== 'user') return [];
    const incoming = arrayOf(message['content']).map(textOfPart).join('');
    const text = previous.text.length > 0 && !incoming.startsWith(previous.text) ? `${previous.text}${incoming}` : incoming;
    const revision = (previous.part?.revision ?? 0) + 1;
    return [{
      op: 'frame.upsert', turnId, stepId,
      place: stored.place,
      frameIndex: stored.frameIndex,
      frame: {
        ...previous,
        text,
        part: previous.part === undefined ? undefined : { ...previous.part, revision },
        origin: projectTranscriptUserOrigin(message['origin']) ?? message['origin'] ?? previous.origin,
      },
    }];
  }

  private legacyAssistant(
    message: Readonly<Record<string, unknown>>,
    ordinal: number,
    time: number | undefined,
  ): TranscriptOperation[] {
    const turnId = this.#currentTurnId;
    if (turnId === undefined) return [];
    let step = this.#steps.get(turnId);
    if (step === undefined) {
      step = { stepId: `${this.recordIdentity(ordinal)}:step`, ordinal: 1 };
      this.#steps.set(turnId, step);
    }
    const previousStep = this.#stepHeaders.get(step.stepId);
    const stepHeader: StepHeader = {
      kind: 'step',
      stepId: step.stepId,
      turnId,
      ordinal: step.ordinal,
      state: 'completed',
      startedAt: previousStep?.startedAt,
      endedAt: isoOf(time),
    };
    this.storeStep(step.stepId, stepHeader);
    const operations: TranscriptOperation[] = [{ op: 'step.upsert', turnId, step: stepHeader }];
    const messageId = stringOf(message['id']) ?? step.stepId;
    const content = arrayOf(message['content']);
    for (let partOrdinal = 0; partOrdinal < content.length; partOrdinal += 1) {
      const part = objectOf(content[partOrdinal]);
      const type = stringOf(part?.['type']);
      const partId = `${this.recordIdentity(ordinal)}:part${partOrdinal}`;
      if (type === 'text') {
        operations.push({
          op: 'frame.upsert',
          turnId,
          stepId: step.stepId,
          frame: {
            kind: 'text',
            frameId: partId,
            part: {
              partId,
              messageId,
              revision: 0,
              provenance: this.recordProvenance(ordinal, 'legacy-wire', partOrdinal),
            },
            role: 'assistant',
            text: stringOf(part?.['text']) ?? '',
            presentation: readTextPresentation(part?.['presentation']),
          },
        });
      } else if (type === 'think' && part?.['hidden'] !== true) {
        operations.push({
          op: 'frame.upsert',
          turnId,
          stepId: step.stepId,
          frame: {
            kind: 'thinking',
            frameId: partId,
            part: {
              partId,
              messageId,
              revision: 0,
              provenance: this.recordProvenance(ordinal, 'legacy-wire', partOrdinal),
            },
            text: stringOf(part?.['think']) ?? '',
          },
        });
      }
    }
    for (const callValue of arrayOf(message['toolCalls'])) {
      const call = objectOf(callValue);
      const toolCallId = stringOf(call?.['id']);
      if (toolCallId === undefined) continue;
      const frame: ToolCallFrame = {
        kind: 'tool',
        frameId: `${step.stepId}.${toolCallId}`,
        part: {
          partId: toolCallId,
          messageId,
          revision: 0,
          provenance: this.recordProvenance(ordinal),
        },
        toolCallId,
        name: stringOf(call?.['name']) ?? '',
        state: 'running',
        input: parseJson(stringOf(call?.['arguments'])),
        startedAt: isoOf(time),
      };
      this.storeTool(toolCallId, { turnId, stepId: step.stepId, frame });
      operations.push({ op: 'frame.upsert', turnId, stepId: step.stepId, frame });
    }
    const previous = this.#turnHeaders.get(turnId) ?? this.lookups?.turn?.(turnId);
    if (previous !== undefined) {
      const turn: TurnHeader = { ...previous, state: 'completed', endedAt: isoOf(time) };
      this.#turnHeaders.set(turnId, turn);
      operations.push({ op: 'turn.upsert', turn });
    }
    return operations;
  }

  private loopEvent(
    event: Readonly<Record<string, unknown>>,
    ordinal: number,
    time: number | undefined,
  ): TranscriptOperation[] {
    const type = stringOf(event['type']);
    if (type === 'step.begin') {
      const turnId = turnIdOf(event['turnId'], this.#turns.at(-1));
      if (turnId === undefined) return [];
      const stepId = stringOf(event['uuid']) ?? `${this.recordIdentity(ordinal)}:step`;
      const stepOrdinal = numberOf(event['step']) ?? 1;
      const step: StepHeader = {
        kind: 'step',
        stepId,
        turnId,
        ordinal: stepOrdinal,
        state: 'running',
        startedAt: isoOf(time),
      };
      this.#steps.set(turnId, { stepId, ordinal: stepOrdinal });
      this.storeStep(stepId, step);
      return [
        this.ensureTurn(turnId),
        { op: 'step.upsert', turnId, step },
        ...this.takePendingSteers(turnId, stepId),
        ...this.takePendingTaskNotifications(turnId, stepId),
      ];
    }
    if (type === 'step.end') return this.stepEnd(event, time);
    if (type === 'content.part') return this.contentPart(event, ordinal);
    if (type === 'tool.call') return this.toolCall(event, ordinal, time);
    if (type === 'tool.result') return this.toolResult(event, time);
    if (type === 'tool.progress') return this.toolProgress(event);
    return [];
  }

  private stepEnd(
    event: Readonly<Record<string, unknown>>,
    time: number | undefined,
  ): TranscriptOperation[] {
    const stepId = stringOf(event['uuid']);
    const turnId = turnIdOf(event['turnId'], undefined) ?? this.turnForStep(stepId);
    if (turnId === undefined || stepId === undefined) return [];
    const ordinal = numberOf(event['step']) ?? this.#steps.get(turnId)?.ordinal ?? 1;
    const usage = usageOf(event['usage']);
    if (usage !== undefined) {
      const usages = this.#stepUsages.get(turnId) ?? [];
      usages.push(usage);
      this.#stepUsages.set(turnId, usages);
    }
    const previousStep = this.#stepHeaders.get(stepId);
    const finishReason =
      stringOf(event['finishReason']) ??
      stringOf(event['rawFinishReason']) ??
      stringOf(event['providerFinishReason']);
    const interrupted = finishReason === 'interrupted' || finishReason === 'error';
    const providerResponseId = stringOf(event['messageId']);
    const nativeFacts = resolveStepNativeFacts(event['native'], event['responsesHostedSearch']);
    const serverToolUsage = resolveStepServerToolUsage(event['serverToolUsage'], nativeFacts);
    const step: StepHeader = {
      kind: 'step',
      stepId,
      turnId,
      ordinal,
      state: interrupted ? 'interrupted' : 'completed',
      startedAt: previousStep?.startedAt,
      endedAt: isoOf(time),
      usage,
      finishReason,
      providerResponseId: interrupted || finishReason === undefined || !providerResponseId?.trim() ? undefined : providerResponseId,
      endReason: interrupted ? finishReason : undefined,
      timing: {
        llmFirstTokenLatencyMs: numberOf(event['llmFirstTokenLatencyMs']),
        llmStreamDurationMs: numberOf(event['llmStreamDurationMs']),
        llmRequestBuildMs: numberOf(event['llmRequestBuildMs']),
        llmServerFirstTokenMs: numberOf(event['llmServerFirstTokenMs']),
        llmServerDecodeMs: numberOf(event['llmServerDecodeMs']),
        llmClientConsumeMs: numberOf(event['llmClientConsumeMs']),
      },
      ...(nativeFacts !== undefined ? { nativeFacts } : {}),
      ...(serverToolUsage !== undefined ? { serverToolUsage } : {}),
    };
    this.storeStep(stepId, step);
    const operations: TranscriptOperation[] = [{ op: 'step.upsert', turnId, step }];
    if (!this.#canonicalTurns.has(turnId) && !interrupted) {
      const previous = this.#turnHeaders.get(turnId) ?? this.lookups?.turn?.(turnId);
      if (previous !== undefined) {
        const turn: TurnHeader = {
          ...previous,
          state: 'completed',
          cancellation: undefined,
          endedAt: isoOf(time),
        };
        this.#turnHeaders.set(turnId, turn);
        operations.push({ op: 'turn.upsert', turn });
      }
    }
    return operations;
  }

  private contentPart(
    event: Readonly<Record<string, unknown>>,
    ordinal: number,
  ): TranscriptOperation[] {
    const stepId = stringOf(event['stepUuid']);
    const turnId = turnIdOf(event['turnId'], undefined) ?? this.turnForStep(stepId);
    const part = objectOf(event['part']);
    if (stepId === undefined || turnId === undefined || part === undefined) return [];
    const type = stringOf(part['type']);
    const partId = stringOf(event['uuid']) ?? `${this.recordIdentity(ordinal)}:part0`;
    const identity = {
      partId,
      messageId: stepId,
      revision: numberOf(event['revision']) ?? 0,
      provenance: this.recordProvenance(ordinal, stringOf(event['uuid']) === undefined ? 'legacy-wire' : 'engine',
        stringOf(event['uuid']) === undefined ? 0 : undefined),
    };
    if (type === 'text' && mediaOf(part) === undefined) {
      return [
        {
          op: 'frame.upsert',
          turnId,
          stepId,
          frame: {
            kind: 'text',
            frameId: partId,
            part: identity,
            role: 'assistant',
            text: stringOf(part['text']) ?? '',
            presentation: readTextPresentation(part['presentation']),
            resourceLink: resourceLinkOf(part),
          },
        },
      ];
    }
    if (type === 'think') {
      if (part['hidden'] === true) return [];
      const text = stringOf(part['think']) ?? '';
      const responseInstanceId = stringOf(event['responseInstanceId']);
      const stepKey = `${turnId}\0${stepId}`;
      const lastFrameId = this.#frameOrder.get(stepKey)?.at(-1);
      if (lastFrameId !== undefined && lastFrameId !== partId && !this.#releasedTurnIds.has(turnId)) {
        const previous = this.#frameRecords.get(`${stepKey}\0${lastFrameId}`)?.operation.frame;
        if (
          previous?.kind === 'thinking' &&
          previous.responseInstanceId === responseInstanceId &&
          previous.recordedStepId === stepId
        ) {
          return [
            {
              op: 'append',
              target: { type: 'frame', turnId, stepId, frameId: previous.frameId },
              offset: previous.text.length,
              text,
            },
          ];
        }
      }
      return [
        {
          op: 'frame.upsert',
          turnId,
          stepId,
          frame: {
            kind: 'thinking',
            frameId: partId,
            part: identity,
            responseInstanceId,
            recordedStepId: stepId,
            text,
          },
        },
      ];
    }
    const media = mediaOf(part);
    if (media !== undefined) {
      const attachmentId = `${partId}.att1`;
      return [
        {
          op: 'attachment.upsert',
          attachment: {
            attachmentId,
            mediaType: media.mediaType ?? `${media.kind}/*`,
            name: media.name,
            size: media.size,
            source: media.source,
            originalFileId: media.originalFileId,
            owner: { kind: 'frame', turnId, stepId, frameId: partId },
          },
        },
        {
          op: 'frame.upsert',
          turnId,
          stepId,
          frame: {
            kind: 'text',
            frameId: partId,
            part: identity,
            role: 'assistant',
            text: type === 'text' ? stringOf(part['text']) ?? '' : mediaPlaceholder(media.kind, media.name),
            attachmentIds: [attachmentId],
          },
        },
      ];
    }
    if (type === 'resource_link') {
      const uri = stringOf(part['uri']);
      if (uri === undefined) return [];
      return [{
        op: 'frame.upsert',
        turnId,
        stepId,
        frame: {
          kind: 'text', frameId: partId, part: identity, role: 'assistant',
          text: `[External resource: ${stringOf(part['name']) ?? uri} (${uri})]`,
          resourceLink: resourceLinkOf(part),
        },
      }];
    }
    if (type === 'resource') {
      const resource = objectOf(part['resource']);
      const text = stringOf(resource?.['text']);
      if (text !== undefined) {
        return [{
          op: 'frame.upsert', turnId, stepId,
          frame: { kind: 'text', frameId: partId, part: identity, role: 'assistant', text },
        }];
      }
    }
    return [];
  }

  private externalToolDisplay(record: TranscriptWireRecord): TranscriptOperation[] {
    const toolCallId = stringOf(record['toolCallId']);
    const stepId = stringOf(record['stepId']);
    const turnId = turnIdOf(record['turnId'], undefined);
    const state = record['state'];
    if (toolCallId === undefined || stepId === undefined || turnId === undefined ||
      (state !== 'running' && state !== 'done' && state !== 'error' && state !== 'interrupted')) return [];
    const previous = this.#tools.get(toolCallId)?.frame ?? this.lookups?.tool?.(toolCallId)?.frame;
    const output = objectOf(record['output']);
    const text = stringOf(output?.['text']);
    const name = stringOf(record['name']) ?? stringOf(output?.['title']) ?? stringOf(output?.['name']) ?? previous?.name;
    const incomingInput = record['input'] ?? output?.['rawInput'];
    const incomingObject = objectOf(incomingInput);
    const emptyAcpUpdate = output?.['protocol'] === 'acp-v1' && state === 'running' &&
      (incomingInput === '' || incomingObject !== undefined && Object.keys(incomingObject).length === 0);
    const rawInput = emptyAcpUpdate ? previous?.input ?? incomingInput : incomingInput ?? previous?.input;
    const frame: ToolCallFrame = {
      ...previous,
      kind: 'tool', frameId: previous?.frameId ?? `${stepId}.${toolCallId}`,
      toolCallId, name: name ?? 'External tool',
      state, input: rawInput, display: normalizeStoredExternalToolDisplay(record['display'], {
        name: stringOf(output?.['name']) ?? name, title: stringOf(output?.['title']) ?? name, kind: stringOf(output?.['toolKind']),
        rawInput,
        content: Array.isArray(output?.['content']) ? output['content'] : undefined,
        locations: Array.isArray(output?.['locations']) ? output['locations'] : undefined,
      }), output: record['output'] ?? previous?.output,
      error: state === 'error' ? text : undefined,
      startedAt: previous?.startedAt ?? isoOf(record.time),
      endedAt: state === 'running' ? undefined : previous?.endedAt ?? isoOf(record.time),
      progress: state === 'running' ? { kind: 'status', text: stringOf(output?.['status']) } : previous?.progress,
      todoId: undefined,
    };
    const hit = { turnId, stepId, frame };
    this.storeTool(toolCallId, hit);
    return [{ op: 'frame.upsert', ...hit }];
  }

  private externalToolInput(record: TranscriptWireRecord): TranscriptOperation[] {
    const value = objectOf(record['value']);
    const toolCallId = stringOf(value?.['toolCallId']);
    const stepId = stringOf(value?.['stepId']);
    const turnId = turnIdOf(record['turnId'], undefined);
    const inputText = stringOf(value?.['inputText']);
    if (toolCallId === undefined || stepId === undefined || turnId === undefined || inputText === undefined) return [];
    const previous = this.#tools.get(toolCallId) ?? this.lookups?.tool?.(toolCallId);
    if (previous !== undefined && previous.frame.state !== 'running') return [];
    const frame: ToolCallFrame = previous === undefined ? {
      kind: 'tool', frameId: `${stepId}.${toolCallId}`, toolCallId,
      part: { partId: toolCallId, messageId: stepId, revision: 0, provenance: { source: 'engine' } },
      name: stringOf(value?.['name']) ?? '', state: 'running', inputText,
    } : { ...previous.frame, name: stringOf(value?.['name']) ?? previous.frame.name, inputText };
    const hit = { turnId, stepId, frame };
    this.storeTool(toolCallId, hit);
    return [{ op: 'frame.upsert', ...hit }];
  }

  private toolCall(
    event: Readonly<Record<string, unknown>>,
    ordinal: number,
    time: number | undefined,
  ): TranscriptOperation[] {
    const toolCallId = stringOf(event['toolCallId']);
    const stepId = stringOf(event['stepUuid']);
    const turnId = turnIdOf(event['turnId'], undefined) ?? this.turnForStep(stepId);
    if (toolCallId === undefined || stepId === undefined || turnId === undefined) return [];
    const extras = objectOf(event['extras']);
    const name = stringOf(event['name']);
    const existing = this.#tools.get(toolCallId) ?? this.lookups?.tool?.(toolCallId);
    const previous = existing?.frame;
    const terminal = previous !== undefined && previous.state !== 'running';
    const input = event['args'] ?? previous?.input;
    const frame: ToolCallFrame = {
      ...(terminal ? previous : {}),
      kind: 'tool',
      frameId: `${stepId}.${toolCallId}`,
      part: {
        partId: stringOf(event['uuid']) ?? toolCallId,
        messageId: stepId,
        revision: numberOf(event['revision']) ?? 0,
        provenance: this.recordProvenance(ordinal, stringOf(event['uuid']) === undefined ? 'legacy-wire' : 'engine'),
      },
      toolCallId,
      name: name ?? previous?.name ?? '',
      state: terminal ? previous.state : 'running',
      input,
      inputText: previous?.inputText,
      display: normalizeStoredExternalToolDisplay(event['display'] ?? extras?.['display'], {
        name, title: name, kind: stringOf(extras?.['kind']), rawInput: event['args'],
        content: Array.isArray(extras?.['content']) ? extras['content'] : undefined,
        locations: Array.isArray(event['locations']) ? event['locations'] : Array.isArray(extras?.['locations']) ? extras['locations'] : undefined,
      }) ?? previous?.display,
      startedAt: isoOf(time) ?? previous?.startedAt,
      todoId: previous?.todoId ?? (!toolCallId.startsWith('external:') && name === 'TodoList' && hasTodoWriteItems(input) ? 'todo' : undefined),
    };
    const hit = { turnId, stepId, frame };
    this.storeTool(toolCallId, hit);
    return [{ op: 'frame.upsert', ...hit }];
  }

  private toolProgress(event: Readonly<Record<string, unknown>>): TranscriptOperation[] {
    const toolCallId = stringOf(event['toolCallId']);
    if (toolCallId === undefined) return [];
    const hit = this.#tools.get(toolCallId) ?? this.lookups?.tool?.(toolCallId);
    const update = objectOf(event['update']);
    const kind = stringOf(update?.['kind']);
    if (hit === undefined || update === undefined ||
        kind !== 'stdout' && kind !== 'stderr' && kind !== 'progress' && kind !== 'status' && kind !== 'custom') return [];
    const frame: ToolCallFrame = { ...hit.frame, progress: {
      kind, text: stringOf(update['text']), percent: typeof update['percent'] === 'number' ? update['percent'] : undefined,
      customKind: stringOf(update['customKind']), customData: update['customData'],
    } };
    this.storeTool(toolCallId, { ...hit, frame });
    return [{ op: 'frame.upsert', turnId: hit.turnId, stepId: hit.stepId, frame }];
  }

  private toolResult(
    event: Readonly<Record<string, unknown>>,
    time: number | undefined,
  ): TranscriptOperation[] {
    const toolCallId = stringOf(event['toolCallId']);
    if (toolCallId === undefined) return [];
    const cached = this.#tools.get(toolCallId);
    const projected = this.lookups?.tool?.(toolCallId);
    const hit = cached ?? projected;
    if (hit === undefined) return [];
    const result = objectOf(event['result']);
    const output = result?.['output'];
    const isError = result?.['isError'] === true;
    const rawNote = stringOf(result?.['note']);
    const note = rawNote !== undefined && rawNote.trim().length > 0 ? rawNote : undefined;
    const media = mediaPartsOf(Array.isArray(output) ? output : []);
    const attachmentIds = media.length === 0
      ? hit.frame.attachmentIds
      : media.map((_, index) => `${hit.frame.frameId}.att${index + 1}`);
    const frame: ToolCallFrame = {
      ...hit.frame,
      ...projected?.frame,
      state: isError ? 'error' : 'done',
      output,
      attachmentIds,
      error: isError && typeof output === 'string' ? output : undefined,
      note,
      errorCode: isError ? stringOf(result?.['errorCode']) : undefined,
      endedAt: isoOf(time),
    };
    this.storeTool(toolCallId, { ...hit, frame });
    return [
      ...media.map((item, index): TranscriptOperation => ({
        op: 'attachment.upsert',
        attachment: {
          attachmentId: attachmentIds![index]!,
          mediaType: item.mediaType ?? `${item.kind}/*`,
          name: item.name,
          size: item.size,
          source: item.source,
          originalFileId: item.originalFileId,
          owner: { kind: 'frame', turnId: hit.turnId, stepId: hit.stepId, frameId: hit.frame.frameId },
        },
      })),
      { op: 'frame.upsert', turnId: hit.turnId, stepId: hit.stepId, frame },
    ];
  }

  private turnEnded(record: TranscriptWireRecord): TranscriptOperation[] {
    const n = numberOf(record['turnId']);
    if (n === undefined) return [];
    const turnId = `t${n}`;
    this.#pendingTaskNotifications.delete(turnId);
    const previous = this.#turnHeaders.get(turnId) ?? this.lookups?.turn?.(turnId);
    if (previous === undefined && !this.#turnIds.has(turnId)) return [];
    const endedAt = isoOf(record.time);
    const operations: TranscriptOperation[] = [];
    const runningToolIds = this.#runningToolIdsByTurn.get(turnId);
    for (const toolCallId of this.#toolIdsByTurn.get(turnId) ?? []) {
      if (!runningToolIds?.has(toolCallId)) continue;
      const hit = this.#tools.get(toolCallId);
      if (hit === undefined) continue;
      const frame: ToolCallFrame = { ...hit.frame, state: 'interrupted', endedAt };
      this.storeTool(toolCallId, { ...hit, frame });
      operations.push({ op: 'frame.upsert', turnId, stepId: hit.stepId, frame });
    }
    const runningStepIds = this.#runningStepIdsByTurn.get(turnId);
    for (const stepId of this.#stepIdsByTurn.get(turnId) ?? []) {
      if (!runningStepIds?.has(stepId)) continue;
      const previousStep = this.#stepHeaders.get(stepId);
      if (previousStep === undefined) continue;
      const step: StepHeader = { ...previousStep, state: 'interrupted', endedAt };
      this.storeStep(stepId, step);
      operations.push({ op: 'step.upsert', turnId, step });
    }
    const stepUsages = this.#stepUsages.get(turnId);
    this.#stepUsages.delete(turnId);
    const usage =
      stepUsages === undefined || stepUsages.length === 0
        ? previous?.usage
        : {
            inputTokens: stepUsages.reduce(
              (sum, current) => sum + current.inputOther + current.inputCacheCreation,
              0,
            ),
            outputTokens: stepUsages.reduce((sum, current) => sum + current.output, 0),
            cachedTokens: stepUsages.reduce((sum, current) => sum + current.inputCacheRead, 0),
          };
    const rawReason = record['reason'];
    const reason: 'completed' | 'cancelled' | 'failed' | 'blocked' =
      rawReason === 'cancelled' || rawReason === 'failed' || rawReason === 'blocked'
        ? rawReason
        : 'completed';
    const wasRecoveryTurn = this.#recoveryTurnOrdinals.delete(n);
    this.#openTurnOrdinals.delete(n);
    if (wasRecoveryTurn && reason === 'completed') {
      for (const openOrdinal of this.#openTurnOrdinals) {
        if (openOrdinal > n) continue;
        this.#openTurnOrdinals.delete(openOrdinal);
        const priorTurnId = `t${openOrdinal}`;
        const priorTurn = this.#turnHeaders.get(priorTurnId);
        if (priorTurn?.state === 'running') {
          const closed: TurnHeader = {
            ...priorTurn,
            state: 'cancelled',
            cancellation: this.#cancelRequests.get(priorTurnId) ?? 'recovery',
            endedAt,
          };
          this.#turnHeaders.set(priorTurnId, closed);
          operations.push({ op: 'turn.upsert', turn: closed });
        }
      }
      for (const [queuedId, queuedAt] of this.#promptQueuedAtTurnOrdinal) {
        if (queuedAt <= n) this.#promptQueuedAtTurnOrdinal.delete(queuedId);
      }
    }
    const durationMs = numberOf(record['durationMs']);
    const cancellation = reason === 'cancelled' ? turnEndCancellation(record, this.#cancelRequests.get(turnId)) : undefined;
    this.#cancelRequests.delete(turnId);
    const projectedError = projectTurnError(record['error']);
    const turn: TurnHeader = {
      kind: 'turn',
      turnId,
      ordinal: n,
      state: turnState(reason),
      origin: previous?.origin ?? { kind: 'other' },
      promptId: previous?.promptId,
      message: previous?.message,
      delivery: previous?.delivery,
      prompt: previous?.prompt,
      presentation: previous?.presentation,
      attachmentIds: previous?.attachmentIds,
      startedAt: previous?.startedAt,
      endedAt,
      usage,
      execution: this.#executions.get(turnId) ?? previous?.execution,
      durationMs,
      cancellation,
      error: projectedError.error,
      errorDetails: projectedError.errorDetails,
    };
    this.#turnHeaders.set(turnId, turn);
    operations.push(
      { op: 'turn.upsert', turn },
      {
        op: 'meta.merge',
        meta: {
          activity: 'idle',
          agent: {
            phase: {
              kind: 'ended',
              turnId: n,
              reason,
              durationMs,
              at: numberOf(record.time) ?? 0,
            },
          },
        },
      },
    );
    if (record['reason'] === 'cancelled' && record['interruptReason'] === 'user_cancelled') {
      operations.push({
        op: 'marker.upsert',
        item: {
          kind: 'marker',
          markerId: `turn:${n}:interruption`,
          marker: 'interruption',
          payload: { turnId: n, reason: record['interruptReason'] },
          at: endedAt,
        },
      });
    }
    return operations;
  }

  private ensureTurn(turnId: string): TranscriptOperation {
    const n = Number(turnId.slice(1));
    this.trackTurn(turnId);
    const previous = this.#turnHeaders.get(turnId) ?? this.lookups?.turn?.(turnId);
    const turn: TurnHeader =
      previous === undefined
        ? {
            kind: 'turn',
            turnId,
            ordinal: Number.isFinite(n) ? n : this.#turns.length - 1,
            state: 'running',
            origin: { kind: 'other' },
          }
        : {
            ...previous,
            state: 'running',
            endedAt: undefined,
            error: undefined,
            errorDetails: undefined,
            cancellation: undefined,
          };
    this.#turnHeaders.set(turnId, turn);
    return { op: 'turn.upsert', turn };
  }

  private taskRefBeforeTurn(ownerTurnId?: number): number | undefined {
    if (ownerTurnId !== undefined && Number.isSafeInteger(ownerTurnId)) return ownerTurnId + 1;
    const turnId = this.#currentTurnId;
    if (turnId === undefined) return undefined;
    const turn = this.#turnHeaders.get(turnId) ?? this.lookups?.turn?.(turnId);
    return turn === undefined ? undefined : turn.ordinal + 1;
  }

  private turnForStep(stepId: string | undefined): string | undefined {
    return stepId === undefined ? undefined : this.#turnIdByStepId.get(stepId);
  }

  private boundaryFrameIndex(turnId: string, stepId: string): number {
    const ids = this.#frameOrder.get(`${turnId}\0${stepId}`) ?? [];
    return safetyBoundaryIndex(ids.flatMap((frameId) => {
      const frame = this.#frameRecords.get(`${turnId}\0${stepId}\0${frameId}`)?.operation.frame;
      return frame === undefined ? [] : [frame];
    }));
  }

  private rememberFrameOrder(operation: Extract<TranscriptOperation, { op: 'frame.upsert' }>): void {
    const key = `${operation.turnId}\0${operation.stepId}`;
    const order = [...(this.#frameOrder.get(key) ?? [])];
    if (order.includes(operation.frame.frameId)) return;
    const index = operation.place === 'safety_boundary' ? this.boundaryFrameIndex(operation.turnId, operation.stepId) : order.length;
    order.splice(index, 0, operation.frame.frameId);
    this.#frameOrder.set(key, order);
  }

  private rebuildFrameOrder(): void {
    this.#frameOrder.clear();
    for (const record of [...this.#frameRecords.values()].toSorted((left, right) => left.ordinal - right.ordinal)) {
      this.rememberFrameOrder(record.operation);
    }
  }

  private runningStepAhead(
    turnId: string,
    cursor: { readonly stepId: string; readonly ordinal: number } | undefined,
  ): StepHeader | undefined {
    const cursorOpen = cursor !== undefined && this.#stepHeaders.get(cursor.stepId)?.state === 'running';
    let selected: StepHeader | undefined;
    for (const stepId of this.#stepIdsByTurn.get(turnId) ?? []) {
      const step = this.#stepHeaders.get(stepId);
      if (step === undefined || step.state !== 'running' || step.stepId === cursor?.stepId) continue;
      if (cursorOpen && step.ordinal <= cursor.ordinal) continue;
      if (selected === undefined || step.ordinal > selected.ordinal) selected = step;
    }
    return selected;
  }

  private stepForOrdinal(turnId: string, ordinal: number): StepHeader | undefined {
    for (const stepId of this.#stepIdsByTurn.get(turnId) ?? []) {
      const step = this.#stepHeaders.get(stepId);
      if (step?.ordinal === ordinal) return step;
    }
    return undefined;
  }

  private trackTurn(turnId: string): void {
    if (this.#turnIds.has(turnId)) return;
    this.#turnIds.add(turnId);
    this.#turns.push(turnId);
  }

  private storeStep(stepId: string, step: StepHeader): void {
    const previousTurnId = this.#turnIdByStepId.get(stepId);
    if (previousTurnId !== undefined && previousTurnId !== step.turnId) {
      this.#stepIdsByTurn.get(previousTurnId)?.delete(stepId);
      this.#runningStepIdsByTurn.get(previousTurnId)?.delete(stepId);
    }
    this.#turnIdByStepId.set(stepId, step.turnId);
    this.#stepHeaders.set(stepId, step);
    let stepIds = this.#stepIdsByTurn.get(step.turnId);
    if (stepIds === undefined) {
      stepIds = new Set();
      this.#stepIdsByTurn.set(step.turnId, stepIds);
    }
    stepIds.add(stepId);
    let running = this.#runningStepIdsByTurn.get(step.turnId);
    if (step.state === 'running') {
      if (running === undefined) {
        running = new Set();
        this.#runningStepIdsByTurn.set(step.turnId, running);
      }
      running.add(stepId);
    } else {
      running?.delete(stepId);
      if (running?.size === 0) this.#runningStepIdsByTurn.delete(step.turnId);
    }
  }

  private storeTool(
    toolCallId: string,
    hit: { turnId: string; stepId: string; frame: ToolCallFrame },
  ): void {
    const previousTurnId = this.#tools.get(toolCallId)?.turnId;
    if (previousTurnId !== undefined && previousTurnId !== hit.turnId) {
      this.#toolIdsByTurn.get(previousTurnId)?.delete(toolCallId);
      this.#runningToolIdsByTurn.get(previousTurnId)?.delete(toolCallId);
    }
    this.#tools.set(toolCallId, this.#releasedTurnIds.has(hit.turnId) ? { ...hit, frame: releaseToolFramePayload(hit.frame) } : hit);
    let toolIds = this.#toolIdsByTurn.get(hit.turnId);
    if (toolIds === undefined) {
      toolIds = new Set();
      this.#toolIdsByTurn.set(hit.turnId, toolIds);
    }
    toolIds.add(toolCallId);
    let running = this.#runningToolIdsByTurn.get(hit.turnId);
    if (hit.frame.state === 'running') {
      if (running === undefined) {
        running = new Set();
        this.#runningToolIdsByTurn.set(hit.turnId, running);
      }
      running.add(toolCallId);
    } else {
      running?.delete(toolCallId);
      if (running?.size === 0) this.#runningToolIdsByTurn.delete(hit.turnId);
    }
  }

  private undo(count: number): TranscriptOperation[] {
    if (count <= 0) return [];
    const anchors: { ordinal: number; turnId?: string; messageId?: string }[] = [];
    for (const turnId of this.#undoAnchors) {
      anchors.push({ turnId, ordinal: this.#turnRecordOrdinals.get(turnId) ?? this.#turns.indexOf(turnId) });
    }
    for (const [messageId, record] of this.#deliveryUndoRecords) {
      if (record.anchor) anchors.push({ messageId, ordinal: record.ordinal, turnId: this.#deliveries.get(messageId)?.turnId });
    }
    const anchor = anchors.toSorted((a, b) => b.ordinal - a.ordinal)[count - 1];
    if (anchor === undefined) return [];
    if (anchor.messageId === undefined) {
      const operations = this.removeTurnSuffix(this.#turns.indexOf(anchor.turnId!));
      return [...operations, ...this.removeDeliverySuffix(anchor.ordinal)];
    }
    const retainedTurn = anchor.turnId === undefined ? undefined : this.#turnHeaders.get(anchor.turnId);
    const retainedFrames = [...this.#frameRecords].filter(([, frame]) => frame.operation.turnId === anchor.turnId && frame.ordinal < anchor.ordinal);
    const retainedToolIds = new Set(retainedFrames.flatMap(([, record]) => record.operation.frame.kind === 'tool' ? [record.operation.frame.toolCallId] : []));
    const retainedInteractions = [...this.#interactions.values()].filter((interaction) => interaction.toolCallId !== undefined && retainedToolIds.has(interaction.toolCallId));
    const retainedSteps = [...this.#stepHeaders].filter(([stepId, step]) => step.turnId === anchor.turnId && (this.#stepRecordOrdinals.get(stepId) ?? Infinity) < anchor.ordinal);
    const retainedStepOrdinals = retainedSteps.map(([stepId]) => [stepId, this.#stepRecordOrdinals.get(stepId)!] as const);
    const turnOrdinal = anchor.turnId === undefined ? undefined : this.#turnRecordOrdinals.get(anchor.turnId);
    const isTurnAnchor = anchor.turnId !== undefined && this.#undoAnchors.has(anchor.turnId);
    const isCanonical = anchor.turnId !== undefined && this.#canonicalTurns.has(anchor.turnId);
    const owned = anchor.turnId === undefined ? [] : this.#turnOwnedItemIds.get(anchor.turnId) ?? [];
    const start = anchor.turnId === undefined
      ? this.#turns.findIndex((turnId) => (this.#turnRecordOrdinals.get(turnId) ?? -1) >= anchor.ordinal)
      : this.#turns.indexOf(anchor.turnId);
    const operations: TranscriptOperation[] = start < 0 ? [] : this.removeTurnSuffix(start).map((op) =>
      op.op === 'items.remove' ? { ...op, ids: op.ids.filter((id) => !owned.includes(id)) } : op,
    );
    operations.push(...this.removeDeliverySuffix(anchor.ordinal));
    if (retainedTurn !== undefined) {
      this.trackTurn(retainedTurn.turnId);
      this.#turnHeaders.set(retainedTurn.turnId, retainedTurn);
      if (turnOrdinal !== undefined) this.#turnRecordOrdinals.set(retainedTurn.turnId, turnOrdinal);
      if (isTurnAnchor) this.#undoAnchors.add(retainedTurn.turnId);
      if (isCanonical) this.#canonicalTurns.add(retainedTurn.turnId);
      this.#turnOwnedItemIds.set(retainedTurn.turnId, owned);
      operations.push({ op: 'turn.upsert', turn: retainedTurn });
      for (const [stepId, step] of retainedSteps) {
        this.storeStep(stepId, step);
        this.#steps.set(step.turnId, { stepId, ordinal: step.ordinal });
        operations.push({ op: 'step.upsert', turnId: step.turnId, step });
      }
      for (const [stepId, ordinal] of retainedStepOrdinals) this.#stepRecordOrdinals.set(stepId, ordinal);
      for (const [key, record] of retainedFrames) {
        this.#frameRecords.set(key, record);
        const { operation } = record;
        if (operation.frame.kind === 'tool') this.storeTool(operation.frame.toolCallId, { turnId: operation.turnId, stepId: operation.stepId, frame: operation.frame });
        operations.push(operation);
      }
      for (const interaction of retainedInteractions) {
        this.#interactions.set(interaction.interactionId, interaction);
        operations.push({ op: 'interaction.upsert', interaction });
      }
      this.#currentTurnId = retainedTurn.turnId;
      this.#currentPromptId = retainedTurn.message?.messageId;
    }
    return operations;
  }

  private removeDeliverySuffix(ordinal: number): TranscriptOperation[] {
    for (const [id, source] of this.#steeredMessages) if (source >= ordinal) this.#steeredMessages.delete(id);
    const ids: string[] = [];
    for (const [messageId, record] of this.#deliveryUndoRecords) {
      if (record.ordinal < ordinal) continue;
      if (this.#deliveries.get(messageId)?.turnId === undefined) ids.push(`message-delivery:${messageId}`);
      this.#deliveries.delete(messageId);
      this.#deliveryUndoRecords.delete(messageId);
      for (const [notificationId, deliveredMessageId] of this.#deliveredTaskNotifications) {
        if (deliveredMessageId === messageId) this.#deliveredTaskNotifications.delete(notificationId);
      }
    }
    return ids.length === 0 ? [] : [{ op: 'items.remove', ids }];
  }

  private removeTurns(count: number): TranscriptOperation[] {
    const operations = count === 0 ? [] : this.removeTurnSuffix(Math.max(0, this.#turns.length - count));
    return [...operations, ...this.removeDeliverySuffix(0)];
  }

  private removeTurnSuffix(start: number): TranscriptOperation[] {
    const turns = this.#turns.splice(start);
    if (turns.length === 0) return [];
    const ids = turns.flatMap((turnId) => [turnId, ...(this.#turnOwnedItemIds.get(turnId) ?? [])]);
    const removedToolIds = new Set(turns.flatMap((turnId) => [...(this.#toolIdsByTurn.get(turnId) ?? [])]));
    const removedOrdinals = new Set<number>();
    for (const turnId of turns) {
      const removedHeader = this.#turnHeaders.get(turnId);
      if (removedHeader !== undefined) {
        removedOrdinals.add(removedHeader.ordinal);
        this.#openTurnOrdinals.delete(removedHeader.ordinal);
        this.#recoveryTurnOrdinals.delete(removedHeader.ordinal);
      }
      this.#turnIds.delete(turnId);
      this.#releasedTurnIds.delete(turnId);
      this.#undoAnchors.delete(turnId);
      this.#canonicalTurns.delete(turnId);
      this.#turnOwnedItemIds.delete(turnId);
      this.#turnHeaders.delete(turnId);
      this.#steps.delete(turnId);
      this.#stepUsages.delete(turnId);
      this.#pendingSteers.delete(turnId);
      this.#pendingTaskNotifications.delete(turnId);
      this.#cancelRequests.delete(turnId);
      this.#unpairedSteerCredits.delete(turnId);
      for (const stepId of this.#stepIdsByTurn.get(turnId) ?? []) {
        this.#turnIdByStepId.delete(stepId);
        this.#stepHeaders.delete(stepId);
      }
      this.#stepIdsByTurn.delete(turnId);
      this.#runningStepIdsByTurn.delete(turnId);
      for (const toolCallId of this.#toolIdsByTurn.get(turnId) ?? []) {
        this.#tools.delete(toolCallId);
      }
      this.#toolIdsByTurn.delete(turnId);
      this.#runningToolIdsByTurn.delete(turnId);
      for (const key of this.#frameOrder.keys()) {
        if (key.startsWith(`${turnId}\0`)) this.#frameOrder.delete(key);
      }
    }
    for (const [interactionId, interaction] of this.#interactions) {
      if (interaction.toolCallId !== undefined && removedToolIds.has(interaction.toolCallId)) this.#interactions.delete(interactionId);
    }
    const removed = new Set(turns);
    for (const turnId of turns) this.#turnRecordOrdinals.delete(turnId);
    for (const stepId of this.#stepRecordOrdinals.keys()) {
      if (!this.#stepHeaders.has(stepId)) this.#stepRecordOrdinals.delete(stepId);
    }
    for (const [key, record] of this.#frameRecords) {
      if (removed.has(record.operation.turnId)) this.#frameRecords.delete(key);
    }
    if (removedOrdinals.size > 0) {
      for (const [queuedId, queuedAt] of this.#promptQueuedAtTurnOrdinal) {
        if (removedOrdinals.has(queuedAt)) this.#promptQueuedAtTurnOrdinal.delete(queuedId);
      }
    }
    this.#currentTurnId = this.#turns.at(-1);
    this.#latestTurnOrdinal = this.#currentTurnId === undefined
      ? undefined
      : this.#turnHeaders.get(this.#currentTurnId)?.ordinal;
    this.#currentPromptId = undefined;
    return [{ op: 'items.remove', ids }];
  }
}

export function transcriptFactsFromWire(
  agentId: string,
  records: Iterable<TranscriptWireRecord>,
): TranscriptFact[] {
  const adapter = new TranscriptWireAdapter(agentId);
  const facts: TranscriptFact[] = [];
  for (const record of records) facts.push(...adapter.add(record));
  return facts;
}

function externalSourceOf(value: unknown): ExternalActivityRecord['source'] | undefined {
  const source = objectOf(value);
  if (
    source === undefined ||
    stringOf(source['connectionId']) === undefined ||
    stringOf(source['clientName']) === undefined ||
    stringOf(source['sessionRef']) === undefined ||
    source['driver'] !== 'external'
  ) return undefined;
  return {
    connectionId: source['connectionId'] as string,
    clientName: source['clientName'] as string,
    sessionRef: source['sessionRef'] as string,
    driver: 'external',
  };
}

function externalActivityOf(record: TranscriptWireRecord): ExternalActivityRecord | undefined {
  const activityId = stringOf(record['activityId']);
  const phase = record['phase'];
  const operationId = stringOf(record['operationId']);
  const toolCallId = stringOf(record['toolCallId']);
  const toolName = stringOf(record['toolName']);
  const turnId = numberOf(record['turnId']);
  const source = externalSourceOf(record['source']);
  if (
    activityId === undefined ||
    (phase !== 'started' && phase !== 'completed' && phase !== 'failed' && phase !== 'cancelled') ||
    operationId === undefined ||
    toolCallId === undefined ||
    toolName === undefined ||
    turnId === undefined ||
    source === undefined
  ) return undefined;
  return {
    activityId,
    phase,
    operationId,
    toolCallId,
    toolName,
    source,
    input: record['input'],
    error: stringOf(record['error']),
    turnId,
  };
}

function externalTextOf(record: TranscriptWireRecord): ExternalTextRecord | undefined {
  const recordId = stringOf(record['recordId']);
  const text = stringOf(record['text']);
  const kind = record['kind'];
  const turnId = numberOf(record['turnId']);
  const source = externalSourceOf(record['source']);
  if (
    recordId === undefined ||
    turnId === undefined ||
    text === undefined ||
    (kind !== 'note' && kind !== 'user_excerpt' && kind !== 'assistant_excerpt' && kind !== 'handoff') ||
    source === undefined
  ) return undefined;
  const related = record['relatedOperationIds'];
  return {
    recordId,
    turnId,
    text,
    kind,
    title: stringOf(record['title']),
    relatedOperationIds: Array.isArray(related)
      ? related.filter((value): value is string => typeof value === 'string')
      : undefined,
    sourceUrl: stringOf(record['sourceUrl']) ?? stringOf(record['source_url']),
    clientTime: stringOf(record['clientTime']) ?? stringOf(record['client_time']),
    source,
  };
}

function durableRecord(type: string): boolean {
  return (
    type === 'branch.base' ||
    type === 'external.activity' ||
    type === 'external.text' ||
    type === 'agent.model_switch' ||
    type === 'prompt.model_switch_queued' ||
    type === 'prompt.model_switch_status' ||
    type === 'config.update' ||
    type === 'permission.set_mode' ||
    type === 'token_counting.measured' ||
    type === 'token_counting.truncated' ||
    type === 'token_counting.rebased' ||
    type === 'profile.bind' ||
    type === 'turn.prompt' ||
    type === 'turn.ended' ||
    type === 'task.notified' ||
    type === 'prompt.enqueued' ||
    type === 'prompt.steer_accepted' ||
    type === 'prompt.replaced' ||
    type === 'prompt.timing_changed' ||
    type === 'prompt.moved' ||
    type === 'prompt.launch_committed' ||
    type === 'prompt.outcome_committed' ||
    type === 'prompt.completed' ||
    type === 'prompt.aborted' ||
    type === 'prompt.steered' ||
    type.startsWith('context.') ||
    type.startsWith('full_compaction.') ||
    type.startsWith('executor.') ||
    type.startsWith('subagent.')
  );
}

/** Returns the existing durable fact identity; records without a stable identity require their wire ordinal. */
export function transcriptWireFactId(record: TranscriptWireRecord, ordinal: number): string;
export function transcriptWireFactId(record: TranscriptWireRecord): string | undefined;
export function transcriptWireFactId(record: TranscriptWireRecord, ordinal?: number): string | undefined {
  if (record.type === 'external.activity') {
    const activityId = stringOf(record['activityId']);
    const phase = stringOf(record['phase']);
    if (activityId !== undefined && phase !== undefined) return `external.activity:${activityId}:${phase}`;
  }
  if (record.type === 'external.text') {
    const recordId = stringOf(record['recordId']);
    if (recordId !== undefined) return `external.text:${recordId}`;
  }
  if (record.type === 'agent_message.delivered') {
    const messageId = stringOf(record['messageId']);
    if (messageId !== undefined) return `agent_message.delivered:${messageId}`;
  }
  const explicit =
    stringOf(record['id']) ?? stringOf(record['uuid']) ?? stringOf(record['goalId']);
  if (explicit !== undefined) return explicit;
  const event = objectOf(record['event']);
  const eventIdentity = stringOf(event?.['uuid']) ?? stringOf(event?.['parentUuid']);
  if (eventIdentity !== undefined) {
    return `wire:v2:${record.type}:${stringOf(event?.['type']) ?? 'event'}:${eventIdentity}`;
  }
  return record.time === undefined
    ? ordinal === undefined ? undefined : `wire:v2:r${ordinal}:${record.type}`
    : `wire:v2:${record.type}:t${record.time}:h${hashText(JSON.stringify(record))}`;
}

function hashText(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    /* oxlint-disable-next-line unicorn/prefer-code-point -- FNV-1a hashes UTF-16 code units to keep factId hashes stable. */
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function projectWireQuestionRequest(
  interactionId: string,
  interactionKind: 'approval' | 'question',
  request: unknown,
  recordedAt: number | undefined,
): unknown {
  if (interactionKind !== 'question') return request;
  const payload = objectOf(request);
  const questions = arrayOf(payload?.['questions']);
  if (questions.length === 0) return request;
  return {
    ...payload,
    question_id: interactionId,
    created_at: stringOf(payload?.['createdAt']) ?? stringOf(payload?.['created_at']) ?? isoOf(recordedAt),
    questions: questions.map((value, questionIndex) => {
      const question = objectOf(value);
      return {
        ...question,
        id: `q_${questionIndex}`,
        options: arrayOf(question?.['options']).map((optionValue, optionIndex) => ({
          ...objectOf(optionValue),
          id: `opt_${questionIndex}_${optionIndex}`,
        })),
      };
    }),
  };
}

function taskNotificationId(sourceId: string, type: string): string | undefined {
  const status = type.startsWith('task.') ? type.slice('task.'.length) : type;
  return status === '' ? undefined : `task:${sourceId}:${status}`;
}

function taskNotificationIdOfRecord(record: TranscriptWireRecord): string | undefined {
  const sourceId = stringOf(record['sourceId']);
  const type = stringOf(record['notificationType']);
  return sourceId === undefined || type === undefined ? undefined : taskNotificationId(sourceId, type);
}

function taskNotificationIdOfMessage(
  message: Readonly<Record<string, unknown>>,
): string | undefined {
  const origin = objectOf(message['origin']);
  const kind = stringOf(origin?.['kind']);
  if (kind === 'task' || kind === 'background_task') {
    const explicit = stringOf(origin?.['notificationId']);
    if (explicit !== undefined) return explicit;
    const taskId = stringOf(origin?.['taskId']);
    const status = stringOf(origin?.['status']);
    if (taskId !== undefined && status !== undefined) return taskNotificationId(taskId, status);
  }
  const text = arrayOf(message['content']).map(textOfPart).join('');
  return /<notification\b[^>]*\bid=["'](task:[^"']+)["']/i.exec(text)?.[1];
}

function legacyOriginKind(origin: unknown): string {
  return stringOf(objectOf(origin)?.['kind']) ?? 'user';
}

function mapOrigin(value: unknown): TurnOrigin {
  const origin = objectOf(value);
  const kind = stringOf(origin?.['kind']);
  if (kind === 'user') {
    const via = projectTranscriptUserOrigin(value)?.via;
    return via === undefined ? { kind: 'user', payload: value } : { kind: 'user', via, payload: value };
  }
  if (kind === 'cron_job') return { kind: 'cron', taskId: stringOf(origin?.['jobId']), payload: value };
  if (kind === 'task' || kind === 'background_task') {
    const taskId = stringOf(origin?.['taskId']);
    return taskId === undefined ? { kind: 'other', payload: value } : { kind: 'task', taskId, payload: value };
  }
  if (kind === 'compaction_summary') return { kind: 'compaction', payload: value };
  return { kind: 'other', payload: value };
}

function turnState(value: unknown): 'completed' | 'failed' | 'cancelled' {
  if (value === 'failed' || value === 'blocked') return 'failed';
  if (value === 'cancelled') return 'cancelled';
  return 'completed';
}

function usageOf(value: unknown):
  | { readonly inputOther: number; readonly output: number; readonly inputCacheRead: number; readonly inputCacheCreation: number }
  | undefined {
  const usage = objectOf(value);
  if (usage === undefined) return undefined;
  const inputOther = numberOf(usage['inputOther']);
  const output = numberOf(usage['output']);
  const inputCacheRead = numberOf(usage['inputCacheRead']);
  const inputCacheCreation = numberOf(usage['inputCacheCreation']);
  if (
    inputOther === undefined ||
    output === undefined ||
    inputCacheRead === undefined ||
    inputCacheCreation === undefined
  ) {
    return undefined;
  }
  return { inputOther, output, inputCacheRead, inputCacheCreation };
}

function resourceLinkOf(value: Readonly<Record<string, unknown>> | undefined): {
  readonly uri: string;
  readonly name?: string;
  readonly mimeType?: string;
  readonly size?: number;
  readonly title?: string;
  readonly description?: string;
} | undefined {
  const link = objectOf(value?.['resourceLink']);
  const uri = stringOf(link?.['uri']);
  if (uri === undefined) return undefined;
  return {
    uri,
    name: stringOf(link?.['name']),
    mimeType: stringOf(link?.['mimeType']),
    size: numberOf(link?.['size']),
    title: stringOf(link?.['title']),
    description: stringOf(link?.['description']),
  };
}

function mediaOf(value: Readonly<Record<string, unknown>> | undefined): PendingSteerMedia | undefined {
  const type = stringOf(value?.['type']);
  const resourceLink = objectOf(value?.['resourceLink']);
  const kind = type === 'image' || type === 'image_url' ? 'image'
    : type === 'video' || type === 'video_url' ? 'video'
      : type === 'audio' || type === 'audio_url' ? 'audio'
        : type === 'resource' || type === 'file' || type === 'text' && objectOf(value?.['attachment']) !== undefined ? 'file' : undefined;
  const key = type === 'image_url' ? 'imageUrl' : type === 'video_url' ? 'videoUrl' : type === 'audio_url' ? 'audioUrl' : undefined;
  const nested = key === undefined ? undefined : objectOf(value?.[key]);
  const attachment = objectOf(nested?.['attachment']) ?? objectOf(value?.['attachment']);
  const ref = key === undefined ? objectOf(value?.['source']) : nested;
  const name = stringOf(attachment?.['name']) ?? stringOf(ref?.['name']) ?? stringOf(value?.['name']) ?? stringOf(resourceLink?.['name']);
  const size = numberOf(attachment?.['size']) ?? numberOf(ref?.['size']) ?? numberOf(value?.['size']) ?? numberOf(resourceLink?.['size']);
  const mimeType = stringOf(attachment?.['mimeType']) ?? stringOf(ref?.['mimeType']) ?? stringOf(ref?.['media_type']) ?? stringOf(value?.['mimeType'])
    ?? stringOf(resourceLink?.['mimeType']) ?? (kind === undefined ? undefined : `${kind}/*`);
  const fileId = stringOf(attachment?.['fileId']) ?? stringOf(attachment?.['file_id'])
    ?? stringOf(ref?.['fileId']) ?? stringOf(ref?.['file_id']) ?? stringOf(value?.['file_id']);
  const rawOriginalFileId = kind === 'image'
    ? stringOf(ref?.['originalFileId']) ?? stringOf(value?.['original_file_id']) ?? stringOf(value?.['originalFileId'])
    : undefined;
  if (kind === undefined || mimeType === undefined) return undefined;
  if (fileId !== undefined) {
    const originalFileId = rawOriginalFileId !== undefined && rawOriginalFileId !== fileId ? rawOriginalFileId : undefined;
    return { kind, mediaType: mimeType, source: { kind: 'session_media', fileId }, originalFileId, name, size };
  }
  const url = mediaUrlFromPart(value)?.url ?? stringOf(ref?.['url']) ?? stringOf(value?.['uri']) ?? stringOf(resourceLink?.['uri']);
  if (url === undefined) return { kind, mediaType: mimeType, source: undefined, originalFileId: rawOriginalFileId, name, size };
  const daemonRef = sessionMediaIdFromBlobUrl(url) ?? parseDaemonFileRefFileId(url);
  const originalFileId = rawOriginalFileId !== undefined && rawOriginalFileId !== daemonRef ? rawOriginalFileId : undefined;
  return {
    kind,
    mediaType: mimeType,
    source: daemonRef === undefined ? { kind: 'url', url } : { kind: 'session_media', fileId: daemonRef },
    originalFileId,
    name,
    size: size ?? dataUrlSize(url),
  };
}

function dataUrlSize(url: string): number | undefined {
  if (!url.startsWith('data:')) return undefined;
  const comma = url.indexOf(',');
  if (comma < 0) return undefined;
  const metadata = url.slice(5, comma).toLowerCase();
  const payload = url.slice(comma + 1);
  if (metadata.includes(';base64')) {
    const normalized = payload.replaceAll(/\s/g, '');
    if (!/^[a-z0-9+/]*={0,2}$/iu.test(normalized)) return undefined;
    const padding = normalized.endsWith('==') ? 2 : normalized.endsWith('=') ? 1 : 0;
    return Math.max(0, Math.floor(normalized.length * 3 / 4) - padding);
  }
  try {
    return new TextEncoder().encode(decodeURIComponent(payload)).byteLength;
  } catch {
    return undefined;
  }
}

function mediaPartsOf(values: readonly unknown[]): PendingSteerMedia[] {
  const media: PendingSteerMedia[] = [];
  for (const value of values) {
    const part = mediaOf(objectOf(value));
    if (part !== undefined) media.push(part);
  }
  return media;
}

function mediaPlaceholder(kind: PendingSteerMedia['kind'], name: string | undefined): string {
  return `[External ${kind}${name === undefined ? '' : `: ${name}`}]`;
}

function textOfPart(value: unknown): string {
  const part = objectOf(value);
  return stringOf(part?.['type']) === 'text' ? (stringOf(part?.['text']) ?? '') : '';
}

function turnEndCancellation(
  record: TranscriptWireRecord,
  requested: TurnCancellation | undefined,
): TurnCancellation {
  const interruptReason = record['interruptReason'];
  if (interruptReason === 'user_cancelled') return 'user';
  if (interruptReason === 'aborted') return 'aborted';
  return requested ?? 'unknown';
}

function turnIdOf(value: unknown, fallback: string | undefined): string | undefined {
  const raw = stringOf(value);
  if (raw !== undefined && /^\d+$/.test(raw)) return `t${raw}`;
  const n = numberOf(value);
  return n === undefined ? fallback : `t${n}`;
}

function turnOrdinalOf(turnId: string | undefined): number | undefined {
  if (turnId === undefined || !/^t\d+$/.test(turnId)) return undefined;
  const ordinal = Number(turnId.slice(1));
  return Number.isSafeInteger(ordinal) ? ordinal : undefined;
}

function isoOf(value: number | undefined): string | undefined {
  return value === undefined ? undefined : new Date(value).toISOString();
}

function lineageOf(value: unknown):
  | { readonly replacesMessageId?: string; readonly parentMessageId?: string; readonly rewriteId?: string }
  | undefined {
  const lineage = objectOf(value);
  if (lineage === undefined) return undefined;
  return {
    replacesMessageId: stringOf(lineage['replacesMessageId']),
    parentMessageId: stringOf(lineage['parentMessageId']),
    rewriteId: stringOf(lineage['rewriteId']),
  };
}

function parseJson(value: string | undefined): unknown {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function isGoalStatus(value: string | undefined): value is GoalStatus {
  return value === 'active' || value === 'paused' || value === 'blocked' || value === 'complete';
}

function goalFollowUpTimingOf(value: unknown): 'subagents_done' | 'tasks_done' | undefined {
  return value === 'subagents_done' || value === 'tasks_done' ? value : undefined;
}

function taskKindOf(value: unknown): TranscriptTask['kind'] {
  if (value === 'process' || value === 'shell') return 'shell';
  if (value === 'agent' || value === 'subagent') return 'subagent';
  return 'other';
}

function taskLifetimeOf(value: unknown): TranscriptTask['lifetime'] {
  return value === 'finite' || value === 'service' ? value : undefined;
}

function taskStateOf(value: unknown): TranscriptTask['state'] | undefined {
  return value === 'running' ||
    value === 'completed' ||
    value === 'failed' ||
    value === 'timed_out' ||
    value === 'killed' ||
    value === 'lost'
    ? value
    : undefined;
}

function executionOf(record: TranscriptWireRecord): TranscriptTurnExecution | undefined {
  const executorId = stringOf(record['executorId']);
  const protocol = stringOf(record['protocol']);
  const resumeMode = stringOf(record['resumeMode']);
  const profileDelivery = stringOf(record['profileDelivery']);
  const fidelity = stringOf(record['fidelity']);
  const losses = arrayOf(record['losses']).filter((value): value is string => typeof value === 'string');
  if (
    executorId === undefined ||
    protocol === undefined ||
    !['live', 'resume', 'load', 'new', 'handoff'].includes(resumeMode ?? '') ||
    !['native', 'first_prompt_preamble', 'system_prompt_override', 'developer_instructions', 'base_instructions'].includes(profileDelivery ?? '') ||
    (fidelity !== 'full' && fidelity !== 'degraded')
  ) {
    return undefined;
  }
  return {
    executorId,
    protocol,
    resumeMode: resumeMode as TranscriptTurnExecution['resumeMode'],
    profileDelivery: profileDelivery as TranscriptTurnExecution['profileDelivery'],
    fidelity,
    losses,
  };
}

function externalPlanItems(value: unknown): TodoItem[] {
  const entries = arrayOf(objectOf(value)?.['entries']);
  const items: TodoItem[] = [];
  for (const candidate of entries) {
    const entry = objectOf(candidate);
    const title = stringOf(entry?.['content']) ?? stringOf(entry?.['title']);
    const status = stringOf(entry?.['status']);
    if (title === undefined) continue;
    items.push({
      title,
      status: status === 'completed' || status === 'done'
        ? 'done'
        : status === 'in_progress'
          ? 'in_progress'
          : 'pending',
    });
  }
  return items;
}

function hasTodoWriteItems(input: unknown): boolean {
  let resolved = input;
  if (typeof resolved === 'string' && resolved.length > 0) {
    try {
      resolved = JSON.parse(resolved) as unknown;
    } catch {
      return false;
    }
  }
  const todos = objectOf(resolved)?.['todos'];
  if (!Array.isArray(todos)) return false;
  for (const entry of todos) {
    const item = objectOf(entry);
    const title = item?.['title'];
    const status = item?.['status'];
    if (typeof title !== 'string') return false;
    if (status !== 'pending' && status !== 'in_progress' && status !== 'done') return false;
  }
  return true;
}

function todoItemsOf(value: unknown): TodoItem[] {
  if (!Array.isArray(value)) return [];
  const items: TodoItem[] = [];
  for (const candidate of value) {
    const item = objectOf(candidate);
    const title = stringOf(item?.['title']);
    const status = stringOf(item?.['status']);
    if (
      title !== undefined &&
      (status === 'pending' || status === 'in_progress' || status === 'done')
    ) {
      items.push({ title, status });
    }
  }
  return items;
}

function booleanOf(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function objectOf(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function arrayOf(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function deliveryOrigin(value: unknown, messageOrigin: unknown): MessageDelivery['origin'] {
  if (value === 'user' || value === 'queue' || value === 'mailbox' || value === 'recovery' || value === 'injection') return value;
  if (messageOrigin === 'agent_message') return 'mailbox';
  return messageOrigin === undefined || messageOrigin === 'user' ? 'user' : 'injection';
}

function numberOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function stringArrayOf(value: unknown): string[] {
  return arrayOf(value).flatMap((entry) => {
    const text = stringOf(entry);
    return text === undefined ? [] : [text];
  });
}

function promptAppendTimingOf(value: unknown): TranscriptPromptAppendTiming | undefined {
  return value === 'agent_idle' || value === 'subagents_done' || value === 'tasks_done'
    ? value
    : undefined;
}

function cronDeliveryModeOf(value: unknown): TranscriptPrompt['originDeliveryMode'] {
  return value === 'queue' || value === 'steer' || value === 'idle' ? value : undefined;
}

function promptRecordTime(record: TranscriptWireRecord, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.length > 0) return value;
    const numeric = numberOf(value);
    if (numeric !== undefined) return new Date(numeric).toISOString();
  }
  return undefined;
}

function minimalPrompt(promptId: string, record: TranscriptWireRecord): TranscriptPrompt {
  return {
    promptId,
    status: 'queued',
    createdAt:
      promptRecordTime(record, ['createdAt', 'replacedAt', 'changedAt', 'committedAt', 'steeredAt']) ??
      isoOf(record.time) ??
      new Date(0).toISOString(),
  };
}

function promptOrMinimal(
  previous: TranscriptPrompt | undefined,
  promptId: string,
  record: TranscriptWireRecord,
): TranscriptPrompt {
  return previous ?? minimalPrompt(promptId, record);
}

function isTerminalPromptStatus(status: TranscriptPrompt['status']): boolean {
  return (
    status === 'completed' || status === 'failed' || status === 'aborted' || status === 'blocked'
  );
}

function projectPromptContent(value: unknown): unknown[] {
  const parts: unknown[] = [];
  for (const raw of arrayOf(value)) {
    const part = objectOf(raw);
    if (part === undefined) continue;
    if (stringOf(part['type']) === 'text') {
      parts.push({ type: 'text', text: stringOf(part['text']) ?? '', presentation: readTextPresentation(part['presentation']) });
      continue;
    }
    const media = mediaOf(part);
    if (media === undefined) continue;
    parts.push({
      type: media.kind,
      source:
        media.source === undefined
          ? undefined
          : media.source.kind === 'url'
            ? { kind: 'url', url: media.source.url }
            : media.source.kind === 'file'
              ? { kind: 'file', file_id: media.source.fileId }
              : { kind: 'session_media', file_id: media.source.fileId },
      name: media.name,
    });
  }
  return parts;
}

function replaceSet<T>(target: Set<T>, values: readonly T[]): void {
  target.clear();
  for (const value of values) target.add(value);
}

function replaceMap<K, V>(target: Map<K, V>, entries: readonly (readonly [K, V])[]): void {
  target.clear();
  for (const [key, value] of entries) target.set(key, value);
}

function replaceSetMap<K, V>(
  target: Map<K, Set<V>>,
  entries: readonly (readonly [K, readonly V[]])[],
): void {
  target.clear();
  for (const [key, values] of entries) target.set(key, new Set(values));
}
