import { z } from 'zod';

import { ErrorCodes, Error2 } from '#/errors';
import { StorageError, StorageErrors } from '#/persistence/interface/storage';
import { isValidContextMessage, isValidLoopRecordedEvent } from '#/wire/recordValidation';
import type { ContentPart } from '#/kosong/contract/message';
import { estimateTokensForMessages } from '#/kosong/contract/tokens';
import { defineState } from '#/state/state';
import { AgentModelSwitch } from '#/agent/modelSwitch/modelSwitchEvent';
import { ExternalText } from '#/agent/execution/externalClientEvents';
import type { PartsTransformer, WireRecord } from '#/wire/record';

import {
  buildContextCompactionShape,
  createCompactionSummaryMessage,
  type ContextCompactionShapeInput,
} from './compactionHandoff';
import {
  BranchBase,
  ContextAppendLoopEvent,
  ContextAppendMessage,
  ContextApplyCompaction,
  ContextClear,
  ContextUndo,
  type ContextApplyCompactionPayload,
} from './contextEvents';
import { isPromptOwnedInjection, isUndoAnchor } from './conversationTime';
import {
  foldAppendMessage,
  foldAppendMessageSilent,
  foldExternalMessageSilent,
  foldLoopEvent,
  foldLoopEventSilent,
  resetFold,
} from './loopEventFold';
import type { ContextMessage } from './types';

async function dehydrateMessages(
  messages: readonly ContextMessage[],
  transform: PartsTransformer,
): Promise<{ changed: boolean; result: ContextMessage[] }> {
  let changed = false;
  const result: ContextMessage[] = [];
  for (const msg of messages) {
    const parts = await transform(msg.content);
    const origin = msg.origin;
    const originalInput = origin?.kind === 'user' && origin.originalInput !== undefined
      ? await transform(origin.originalInput)
      : undefined;
    const nextOrigin = origin?.kind === 'user' && originalInput !== undefined && originalInput !== origin.originalInput
      ? { ...origin, originalInput: [...originalInput] as ContentPart[] }
      : origin;
    if (parts !== msg.content || nextOrigin !== origin) {
      changed = true;
      result.push({
        ...msg,
        content: parts === msg.content ? msg.content : [...parts] as ContentPart[],
        origin: nextOrigin,
      });
    } else {
      result.push(msg);
    }
  }
  return { changed, result };
}

async function dehydrateRecord(
  record: WireRecord,
  transform: PartsTransformer,
): Promise<WireRecord> {
  if (record.type === 'context.append_message') {
    const message = record['message'];
    if (!isValidContextMessage(message)) return record;
    const parts = await transform(message.content);
    if (parts === message.content) return record;
    return { ...record, message: { ...message, content: [...parts] } };
  }
  if (record.type === 'context.undo') {
    const prompt = record['replacementPrompt'] as import('#/agent/prompt/promptService').PromptEnqueuedPayload | undefined;
    if (prompt === undefined || prompt === null || typeof prompt !== 'object' || !isValidContextMessage(prompt.message)) return record;
    const parts = await transform(prompt.message.content);
    if (parts === prompt.message.content) return record;
    return { ...record, replacementPrompt: { ...prompt, message: { ...prompt.message, content: [...parts] } } };
  }
  if (record.type === 'context.append_loop_event') {
    const event = record['event'];
    if (!isValidLoopRecordedEvent(event)) return record;
    if (event.type === 'content.part') {
      const parts = await transform([event.part]);
      if (parts[0] === event.part) return record;
      return { ...record, event: { ...event, part: parts[0] } };
    }
    if (event.type === 'tool.result') {
      const output = event.result.output;
      if (!Array.isArray(output)) return record;
      const parts = await transform(output);
      if (parts === output) return record;
      return { ...record, event: { ...event, result: { ...event.result, output: [...parts] } } };
    }
    return record;
  }
  if (record.type === 'agent.model_switch') {
    const messages = record['context'] as readonly ContextMessage[] | undefined;
    if (messages === undefined) return record;
    const { changed, result } = await dehydrateMessages(messages, transform);
    return changed ? { ...record, context: result } : record;
  }
  return record;
}

export const contextMemoryKey = defineState('contextMemory', (): ContextMessage[] => [])
  .replayable({
    schema: z.custom<ContextMessage[]>(),
    directSilentFold: true,
    blobs: {
      dehydrate: dehydrateRecord,
      dehydrateState: async (state, transform) => {
        const { changed, result } = await dehydrateMessages(state, transform);
        return changed ? result : state;
      },
      rehydrate: async (state, transform) => {
        const { changed, result } = await dehydrateMessages(state, transform);
        return changed ? result : state;
      },
    },
  })
  .undoable({
    onUndo: (s, count) => {
      if (s.length === 0) return;
      const cut = computeUndoCut(s, count);
      if (!isFullyUndoable(cut, count)) return;
      return resetFold(s.slice(0, cut.cutIndex)) as ContextMessage[];
    },
  })
  .on(ContextAppendMessage, (s, e, ctx) => {
    if (!isValidContextMessage(e.message)) {
      throw new StorageError(StorageErrors.codes.STORAGE_CORRUPTED, 'Invalid context.append_message record: malformed message');
    }
    return (ctx.silent ? foldAppendMessageSilent(s, e.message) : foldAppendMessage(s, e.message)) as ContextMessage[];
  })
  .on(ExternalText, (s, e, ctx) => {
    const message: ContextMessage = {
      role: 'user',
      content: [{ type: 'text', text: e.text }],
      toolCalls: [],
      origin: {
        kind: 'external_record',
        recordId: e.recordId,
        recordKind: e.kind,
        title: e.title,
        ...e.source,
      },
      source: { ref: `external.text:${e.recordId}` },
    };
    return (ctx.silent ? foldExternalMessageSilent(s, message) : [...s, message]) as ContextMessage[];
  })
  .on(ContextAppendLoopEvent, (s, e, ctx) => {
    if (!isValidLoopRecordedEvent(e.event)) {
      throw new StorageError(StorageErrors.codes.STORAGE_CORRUPTED, 'Invalid context.append_loop_event record: malformed event');
    }
    return (ctx.silent ? foldLoopEventSilent(s, e.event) : foldLoopEvent(s, e.event)) as ContextMessage[];
  })
  .on(ContextClear, (s) => (s.length === 0 ? undefined : (resetFold([]) as ContextMessage[])))
  .on(ContextApplyCompaction, (s, e) => {
    const result = buildContextCompactionShape(
      s,
      readContextCompactionShapeInput(e as unknown as ContextApplyCompactionPayload),
    );
    return resetFold([...result.messages]) as ContextMessage[];
  })
  .on(AgentModelSwitch, (_s, e) => e.context === undefined ? undefined : resetFold([...e.context]) as ContextMessage[])
  .on(BranchBase, (s) => s.length === 0 ? undefined : resetFold(s.map((message) => message.inheritedSeed === true ? message : { ...message, inheritedSeed: true })) as ContextMessage[]);

export const contextRevisionKey = defineState('contextMemory.revision', () => 0)
  .replayable({ schema: z.number().int().nonnegative(), directSilentFold: true })
  .on(ContextAppendMessage, (revision) => revision + 1)
  .on(ExternalText, (revision) => revision + 1)
  .on(ContextAppendLoopEvent, (revision) => revision + 1)
  .on(ContextClear, (revision) => revision + 1)
  .on(ContextApplyCompaction, (revision) => revision + 1)
  .on(ContextUndo, (revision) => revision + 1)
  .on(AgentModelSwitch, (revision, e) => e.context === undefined ? revision : revision + 1)
  .on(BranchBase, (revision) => revision + 1);

interface UnknownRecord {
  readonly [key: string]: unknown;
}

type ContextCompactionRecord = ContextApplyCompactionPayload | UnknownRecord;

export function applyContextCompactionRecord(
  state: readonly ContextMessage[],
  record: ContextCompactionRecord,
): ContextMessage[] {
  const result = buildContextCompactionShape(state, readContextCompactionShapeInput(record));
  return resetFold([...result.messages]) as ContextMessage[];
}

export function readContextCompactionShapeInput(
  record: ContextCompactionRecord,
): ContextCompactionShapeInput {
  const fields = record as UnknownRecord;
  const keptUserMessageCount = readOptionalNumber(fields, 'keptUserMessageCount');
  const shapeVersion = readOptionalNumber(fields, 'shapeVersion');
  if (shapeVersion !== undefined && shapeVersion !== 1) throw new StorageError(StorageErrors.codes.STORAGE_CORRUPTED, `Unknown compaction shape version ${shapeVersion}`);
  return {
    summary: readContextCompactionRawSummary(fields),
    legacySummaryMessage: readLegacySummaryMessage(fields),
    contextSummary: readOptionalString(fields, 'contextSummary'),
    fileReads: fields['fileReads'] as import('./fileReadLedger').FileReadLedger | undefined,
    compactedCount: readContextCompactedCount(fields),
    tokensBefore: readOptionalNumber(fields, 'tokensBefore') ?? 0,
    tokensAfter: readOptionalNumber(fields, 'tokensAfter'),
    summaryOutputTokens: readOptionalNumber(fields, 'summaryOutputTokens'),
    keptUserMessageCount,
    userMessageLimit: readOptionalNumber(fields, 'userMessageLimit') ?? Infinity,
    keptHeadUserMessageCount: readOptionalNumber(fields, 'keptHeadUserMessageCount'),
    appendedInjectionCount: readOptionalNumber(fields, 'appendedInjectionCount'),
    droppedCount: readOptionalNumber(fields, 'droppedCount'),
    userBudget: fields['userBudget'] as { max: number; head: number } | undefined,
    legacyTail: readOptionalBoolean(fields, 'legacyTail') ?? keptUserMessageCount === undefined,
  };
}

export function readContextCompactedCount(record: ContextCompactionRecord): number {
  const fields = record as UnknownRecord;
  const compactedCount = fields['compactedCount'];
  if (typeof compactedCount === 'number') return compactedCount;
  const legacyCount = fields['count'];
  if (typeof legacyCount === 'number') return legacyCount;
  throw new StorageError(
    StorageErrors.codes.STORAGE_CORRUPTED,
    'Invalid context.apply_compaction record: missing compactedCount',
    {
      details: {
        recordKeys: Object.keys(record),
        compactedCountType: typeof compactedCount,
        countType: typeof legacyCount,
      },
    },
  );
}

export function readContextCompactionSummary(record: ContextCompactionRecord): ContextMessage {
  const fields = record as UnknownRecord;
  const contextSummary = fields['contextSummary'];
  if (typeof contextSummary === 'string') return createCompactionSummaryMessage(contextSummary);
  const summary = fields['summary'];
  if (typeof summary === 'string') return createCompactionSummaryMessage(summary);
  if (isContextMessage(summary)) return summary;
  throw new StorageError(
    StorageErrors.codes.STORAGE_CORRUPTED,
    'Invalid context.apply_compaction record: missing summary',
    {
      details: {
        recordKeys: Object.keys(record),
        summaryType: typeof summary,
        contextSummaryType: typeof contextSummary,
      },
    },
  );
}

function readContextCompactionRawSummary(record: UnknownRecord): string {
  const summary = record['summary'];
  if (typeof summary === 'string') return summary;
  const contextSummary = record['contextSummary'];
  if (typeof contextSummary === 'string') return contextSummary;
  if (isContextMessage(summary)) {
    return textOf(summary);
  }
  throw new StorageError(
    StorageErrors.codes.STORAGE_CORRUPTED,
    'Invalid context.apply_compaction record: missing summary',
    {
      details: {
        recordKeys: Object.keys(record),
        summaryType: typeof summary,
        contextSummaryType: typeof contextSummary,
      },
    },
  );
}

function readLegacySummaryMessage(record: UnknownRecord): ContextMessage | undefined {
  const summary = record['summary'];
  return isContextMessage(summary) ? summary : undefined;
}

function readOptionalNumber(record: UnknownRecord, key: string): number | undefined {
  const value = record[key];
  return typeof value === 'number' ? value : undefined;
}

function readOptionalString(record: UnknownRecord, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

function readOptionalBoolean(record: UnknownRecord, key: string): boolean | undefined {
  const value = record[key];
  return typeof value === 'boolean' ? value : undefined;
}

function textOf(message: ContextMessage): string {
  let text = '';
  for (const part of message.content) {
    if (part.type === 'text') text += part.text;
  }
  return text;
}

function isContextMessage(value: unknown): value is ContextMessage {
  if (value === null || typeof value !== 'object') return false;
  const message = value as { role?: unknown; content?: unknown };
  return typeof message.role === 'string' && Array.isArray(message.content);
}

export interface UndoCut {
  readonly cutIndex: number;
  readonly removedCount: number;
  readonly stoppedAtCompaction: boolean;
}

export function computeUndoCut(state: readonly ContextMessage[], count: number): UndoCut {
  if (!Number.isSafeInteger(count) || count <= 0) {
    return { cutIndex: -1, removedCount: 0, stoppedAtCompaction: false };
  }
  let remaining = count;
  let cutIndex = -1;
  let removedCount = 0;
  let stoppedAtCompaction = false;
  for (let i = state.length - 1; i >= 0 && remaining > 0; i--) {
    const message = state[i];
    if (message === undefined || message.origin?.kind === 'injection') continue;
    if (message.origin?.kind === 'compaction_summary' || message.inheritedSeed === true) {
      stoppedAtCompaction = true;
      break;
    }
    if (isUndoAnchor(message)) {
      remaining--;
      removedCount++;
      cutIndex = i;
      while (
        cutIndex > 0 &&
        isPromptOwnedInjection(state[cutIndex - 1]!, message)
      ) {
        cutIndex--;
      }
    }
  }
  return { cutIndex, removedCount, stoppedAtCompaction };
}

export function isFullyUndoable(cut: UndoCut, count: number): boolean {
  return Number.isSafeInteger(count) && count > 0 && cut.cutIndex >= 0 && cut.removedCount >= count;
}

export type UndoUnavailableReason =
  | 'empty'
  | 'compaction_boundary'
  | 'insufficient'
  | 'checkpoint_lost';

export type UndoPrecheck =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: UndoUnavailableReason;
      readonly requested: number;
      readonly undoable: number;
    };

export function precheckUndo(history: readonly ContextMessage[], count: number): UndoPrecheck {
  const cut = computeUndoCut(history, count);
  if (isFullyUndoable(cut, count)) return { ok: true };
  const reason: UndoUnavailableReason = cut.stoppedAtCompaction
    ? 'compaction_boundary'
    : cut.removedCount === 0
      ? 'empty'
      : 'insufficient';
  return { ok: false, reason, requested: count, undoable: cut.removedCount };
}

export function formatUndoUnavailableMessage(
  precheck: Extract<UndoPrecheck, { ok: false }>,
): string {
  switch (precheck.reason) {
    case 'empty':
      return 'Nothing to undo: no user message to undo';
    case 'compaction_boundary':
      return 'Nothing to undo: would cross a compaction boundary';
    case 'insufficient':
      return `Nothing to undo: only ${precheck.undoable} of ${precheck.requested} requested turn(s) available`;
    case 'checkpoint_lost':
      return 'Nothing to undo: conversation state checkpoints are incomplete';
  }
}

export function assertContextImportFits(
  message: ContextMessage,
  currentTokenCount: number,
  maxContextTokens: number,
): void {
  const importTokenCount = estimateTokensForMessages([message]);
  const totalTokenCount = currentTokenCount + importTokenCount;
  if (maxContextTokens > 0 && totalTokenCount > maxContextTokens) {
    throw new Error2(
      ErrorCodes.CONTEXT_OVERFLOW,
      'Imported content is too large for the current model context ' +
        `(~${String(importTokenCount)} import tokens + ~${String(currentTokenCount)} existing ` +
        `= ~${String(totalTokenCount)} total > ${String(maxContextTokens)} token limit). ` +
        'Please import a smaller file or session.',
      {
        details: {
          reason: 'import_context_overflow',
          importTokenCount,
          currentTokenCount,
          totalTokenCount,
          maxContextTokens,
        },
      },
    );
  }
}
