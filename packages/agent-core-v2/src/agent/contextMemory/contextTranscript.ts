import { type ContentPart, type ToolCall } from '#/kosong/contract/message';
import { StorageError, StorageErrors } from '#/persistence/interface/storage';
import {
  isValidContextMessage,
  isValidLoopRecordedEvent,
  isValidReplacementPrompt,
} from '#/wire/recordValidation';
import type { WireRecord } from '#/wire/record';

import { COMPACTION_ELISION_VARIANT } from './compactionHandoff';
import {
  applyContextCompactionRecord,
  computeUndoCut,
  isFullyUndoable,
  readContextCompactedCount,
} from './contextOps';
import { appendContentPart, createLoopEventFold, findProviderMessageRevision } from './loopEventFold';
import type { ContextMessage, ContextMessageSource } from './types';

export interface ContextTranscript {
  readonly entries: readonly ContextMessage[];
  readonly times: readonly (number | undefined)[];
  readonly logicalEntries: readonly ContextMessage[];
  readonly logicalTimes: readonly (number | undefined)[];
  readonly foldedLength: number;
}

export interface ContextTranscriptReducer {
  add(record: WireRecord): void;
  result(): ContextTranscript;
}

interface MutableMessage {
  id?: string;
  providerMessageId?: string;
  role: ContextMessage['role'];
  content: ContentPart[];
  toolCalls: ToolCall[];
  responsesHostedSearch?: ContextMessage['responsesHostedSearch'];
  responsesNativeOutput?: ContextMessage['responsesNativeOutput'];
  native?: ContextMessage['native'];
  toolCallId?: string;
  isError?: boolean;
  note?: string;
  origin?: ContextMessage['origin'];
  partial?: boolean;
  inheritedSeed?: boolean;
  source?: ContextMessageSource;
  toolCallSources?: Readonly<Record<string, ContextMessageSource>>;
}

interface MutableEntry {
  message: MutableMessage;
  time?: number;
}

/** Stable REST address for a context entry, including older logs without message IDs. */
export function contextTranscriptMessageId(sessionId: string, index: number, message: ContextMessage): string {
  return message.id ?? `msg_${sessionId}_${String(index).padStart(6, '0')}`;
}

export function reduceContextTranscript(records: Iterable<WireRecord>): ContextTranscript {
  const reducer = createContextTranscriptReducer();
  for (const record of records) reducer.add(record);
  return reducer.result();
}

export function createContextTranscriptReducer(): ContextTranscriptReducer {
  const transcript: MutableEntry[] = [];
  let logical: MutableEntry[] = [];
  let openEntry: MutableEntry | undefined;

  const push = (...entries: MutableEntry[]): void => {
    transcript.push(...entries);
    logical.push(...entries);
  };

  const sink = {
    openAssistant: (time: number | undefined, source?: ContextMessageSource) => {
      openEntry = {
        message: { role: 'assistant', content: [], toolCalls: [], partial: true, source },
        time,
      };
      push(openEntry);
    },
    appendOpenContent: (part: ContentPart) => {
      if (openEntry === undefined) return;
      appendContentPart(openEntry.message.content, part);
    },
    appendOpenToolCall: (call: ToolCall, source?: ContextMessageSource) => {
      if (openEntry === undefined) return;
      openEntry.message.toolCalls.push(call);
      if (source !== undefined) {
        openEntry.message.toolCallSources = { ...openEntry.message.toolCallSources, [call.id]: source };
      }
    },
    dropOpenAssistant: () => {
      const entry = openEntry;
      openEntry = undefined;
      if (entry === undefined) return;
      removeEntry(transcript, entry);
      removeEntry(logical, entry);
    },
    sealOpenAssistant: (
      search?: ContextMessage['responsesHostedSearch'],
      nativeOutput?: ContextMessage['responsesNativeOutput'],
      native?: ContextMessage['native'],
    ) => {
      if (openEntry !== undefined) {
        openEntry.message.partial = undefined;
        if (search !== undefined) openEntry.message.responsesHostedSearch = search;
        if (nativeOutput !== undefined) openEntry.message.responsesNativeOutput = nativeOutput;
        if (native !== undefined) openEntry.message.native = native;
      }
      openEntry = undefined;
    },
    pushToolMessage: (message: ContextMessage, time: number | undefined, source?: ContextMessageSource) => {
      push(toMutableEntry(source === undefined ? message : { ...message, source }, time));
    },
    pushMessage: (message: ContextMessage, time: number | undefined) => {
      const revision = findProviderMessageRevision(logical, message, (entry) => entry.message);
      if (revision !== undefined) {
        const entry = logical[revision.index]!;
        entry.message = toMutableEntry(revision.message, entry.time).message;
      } else {
        push(toMutableEntry(message, time));
      }
    },
  };
  let fold = createLoopEventFold(sink);

  const resetOpenState = (): void => {
    openEntry = undefined;
    fold = createLoopEventFold(sink);
  };

  const applyUndo = (count: unknown): void => {
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count <= 0) return;
    const messages = logical.map((entry) => entry.message);
    const cut = computeUndoCut(messages, count);
    if (!isFullyUndoable(cut, count)) return;
    const removed = new Set(logical.slice(cut.cutIndex));
    logical = logical.slice(0, cut.cutIndex);
    for (let i = transcript.length - 1; i >= 0; i--) {
      if (removed.has(transcript[i]!)) transcript.splice(i, 1);
    }
    resetOpenState();
  };

  const applyCompaction = (record: WireRecord): void => {
    const previous = logical;
    const entriesByMessage = new Map(previous.map((entry) => [entry.message, entry]));
    const nextMessages = applyContextCompactionRecord(
      previous.map((entry) => entry.message),
      record,
    );
    const compactedCount = readContextCompactedCount(record);
    const nextMessageSet = new Set(nextMessages);
    for (const entry of previous.slice(compactedCount)) {
      if (entry.message.origin?.kind === 'injection' && !nextMessageSet.has(entry.message)) {
        removeEntry(transcript, entry);
      }
    }
    const summaryEntry: MutableEntry = {
      message: {
        role: 'user',
        content: [{ type: 'text', text: readCompactionSummaryText(record) }],
        toolCalls: [],
        origin: { kind: 'compaction_summary' },
      },
      time: record.time,
    };
    logical = nextMessages.map((message) => {
      const existing = entriesByMessage.get(message as MutableMessage);
      if (existing !== undefined) return existing;
      if (message.origin?.kind === 'compaction_summary') {
        transcript.push(summaryEntry);
        return summaryEntry;
      }
      const entry = toMutableEntry(message, record.time);
      if (
        message.origin?.kind === 'injection' &&
        message.origin.variant === COMPACTION_ELISION_VARIANT
      ) {
        transcript.push(entry);
      }
      return entry;
    });
    resetOpenState();
  };

  const add = (record: WireRecord): void => {
    if (record === null || typeof record !== 'object' || Array.isArray(record) || typeof record.type !== 'string') {
      throw new StorageError(
        StorageErrors.codes.STORAGE_CORRUPTED,
        'Invalid wire record: expected JSON object with string type',
      );
    }
    switch (record.type) {
      case 'context.append_message': {
        const message = record['message'];
        if (!isValidContextMessage(message)) {
          throw new StorageError(
            StorageErrors.codes.STORAGE_CORRUPTED,
            'Invalid context.append_message record: malformed message',
          );
        }
        fold.appendMessage(message, record.time);
        break;
      }
      case 'context.append_loop_event': {
        const event = record['event'];
        if (!isValidLoopRecordedEvent(event)) {
          throw new StorageError(
            StorageErrors.codes.STORAGE_CORRUPTED,
            'Invalid context.append_loop_event record: malformed event',
          );
        }
        fold.loopEvent(event, record.time);
        break;
      }
      case 'context.apply_compaction':
        applyCompaction(record);
        break;
      case 'context.undo': {
        const replacement = record['replacementPrompt'];
        if (replacement !== undefined && !isValidReplacementPrompt(replacement)) {
          throw new StorageError(
            StorageErrors.codes.STORAGE_CORRUPTED,
            'Invalid context.undo record: malformed replacementPrompt',
          );
        }
        const count = record['count'];
        if (typeof count !== 'number' || !Number.isSafeInteger(count) || count <= 0) break;
        applyUndo(count);
        if (replacement !== undefined) {
          fold.appendMessage((replacement as import('#/agent/prompt/promptService').PromptEnqueuedPayload).message, record.time);
        }
        break;
      }
      case 'context.clear':
        logical = [];
        resetOpenState();
        break;
      case 'external.text': {
        const recordId = record['recordId'];
        const text = record['text'];
        const recordKind = externalTextKind(record['kind']);
        const source = record['source'];
        if (typeof recordId !== 'string' || typeof text !== 'string' || recordKind === undefined || !isExternalSource(source)) break;
        const title = record['title'];
        push(toMutableEntry({
          role: 'user',
          content: [{ type: 'text', text }],
          toolCalls: [],
          origin: {
            kind: 'external_record',
            recordId,
            recordKind,
            ...(typeof title === 'string' ? { title } : {}),
            ...source,
          },
          source: { ref: `external.text:${recordId}` },
        }, record.time));
        break;
      }
      case 'agent.model_switch': {
        const context = record['context'];
        if (!Array.isArray(context) || !context.every(isContextMessageLike)) break;
        logical = context.map((message) => toMutableEntry(message, record.time));
        resetOpenState();
        break;
      }
      default:
        break;
    }
  };

  return {
    add,
    result: () => ({
      entries: transcript.map((e) => e.message),
      times: transcript.map((e) => e.time),
      logicalEntries: logical.map((e) => e.message),
      logicalTimes: logical.map((e) => e.time),
      foldedLength: logical.length,
    }),
  };
}

function toMutableEntry(message: ContextMessage, time: number | undefined): MutableEntry {
  return {
    message: {
      id: message.id,
      inheritedSeed: message.inheritedSeed,
      providerMessageId: message.providerMessageId,
      role: message.role,
      content: [...message.content],
      toolCalls: Array.isArray(message.toolCalls) ? [...message.toolCalls] : [],
      responsesHostedSearch: message.responsesHostedSearch,
      ...(message.responsesNativeOutput !== undefined ? { responsesNativeOutput: message.responsesNativeOutput } : {}),
      ...(message.native !== undefined ? { native: message.native } : {}),
      ...(message.toolCallId !== undefined ? { toolCallId: message.toolCallId } : {}),
      ...(message.isError !== undefined ? { isError: message.isError } : {}),
      ...(message.note !== undefined ? { note: message.note } : {}),
      ...(message.origin !== undefined ? { origin: message.origin } : {}),
      ...(message.partial !== undefined ? { partial: message.partial } : {}),
      ...(message.source !== undefined ? { source: message.source } : {}),
      ...(message.toolCallSources !== undefined ? { toolCallSources: message.toolCallSources } : {}),
    },
    time,
  };
}

function removeEntry(entries: MutableEntry[], entry: MutableEntry): void {
  const index = entries.indexOf(entry);
  if (index !== -1) entries.splice(index, 1);
}

function readCompactionSummaryText(record: WireRecord): string {
  const contextSummary = record['contextSummary'];
  if (typeof contextSummary === 'string') return contextSummary;
  const summary = record['summary'];
  if (typeof summary === 'string') return summary;
  if (isContextMessageLike(summary)) return textOfParts(summary.content);
  return '';
}

function isContextMessageLike(value: unknown): value is ContextMessage {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const message = value as { role?: unknown; content?: unknown };
  return typeof message.role === 'string' && Array.isArray(message.content);
}

const EXTERNAL_TEXT_KINDS = ['note', 'user_excerpt', 'assistant_excerpt', 'handoff'] as const;

function externalTextKind(value: unknown): (typeof EXTERNAL_TEXT_KINDS)[number] | undefined {
  return EXTERNAL_TEXT_KINDS.find((kind) => kind === value);
}

function isExternalSource(value: unknown): value is { connectionId: string; clientName: string; sessionRef: string; driver: 'external' } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const source = value as { connectionId?: unknown; clientName?: unknown; sessionRef?: unknown; driver?: unknown };
  return typeof source.connectionId === 'string' && source.connectionId.length > 0 &&
    typeof source.clientName === 'string' && source.clientName.length > 0 &&
    typeof source.sessionRef === 'string' && source.sessionRef.length > 0 &&
    source.driver === 'external';
}

function textOfParts(content: readonly ContentPart[]): string {
  let text = '';
  for (const part of content) {
    if (part.type === 'text') text += part.text;
  }
  return text;
}
