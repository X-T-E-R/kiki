import { Error2, ErrorCodes } from '#/errors';
import type { ContentPart } from '#/kosong/contract/message';
import {
  promptMetadataTextFromContentParts,
  promptMetadataTextFromText,
} from '#/agent/prompt/promptMetadataText';
import type { WireRecord } from '#/wire/record';
import { computeUndoCut, isFullyUndoable } from '#/agent/contextMemory/contextOps';
import { contextTranscriptMessageId, createContextTranscriptReducer } from '#/agent/contextMemory/contextTranscript';
import { isUndoAnchorOrigin } from '#/agent/contextMemory/conversationTime';
import type { ContextMessage } from '#/agent/contextMemory/types';

export interface MainTurnSlice {
  readonly records: readonly WireRecord[];
  readonly cutoffTime?: number;
  readonly lastPrompt?: string;
  readonly excludedSubagentIds?: ReadonlySet<string>;
}

export function assertForkTurnIndex(turnIndex: number | undefined): void {
  if (turnIndex === undefined) return;
  if (Number.isSafeInteger(turnIndex) && turnIndex >= 0) return;
  throw new Error2(
    ErrorCodes.REQUEST_INVALID,
    'forkSession turnIndex must be a non-negative safe integer',
    { details: { turnIndex } },
  );
}

export function sliceMainRecordsAtTurn(
  records: readonly WireRecord[],
  sourceSessionId: string,
  turnIndex: number,
  throughUserMessage = false,
  throughMessageId?: string,
): MainTurnSlice {
  const reducer = createContextTranscriptReducer();
  for (let index = 0; index < records.length; index += 1) {
    reducer.add({ ...records[index]!, time: index });
  }
  const transcript = reducer.result();
  const turnStarts = transcript.entries.flatMap((message, index) =>
    isUserVisibleTurnRecord({ type: 'context.append_message', message }) ? [transcript.times[index]!] : []);

  const start = turnStarts[turnIndex];
  if (start === undefined) {
    throw new Error2(
      ErrorCodes.REQUEST_INVALID,
      `Turn ${String(turnIndex)} was not found in session "${sourceSessionId}"`,
      { details: { turnIndex, availableTurns: turnStarts.length } },
    );
  }

  const next = records.findIndex((record, index) => index > start && isUserVisibleTurnRecord(turnRecord(record)));
  let end = throughUserMessage ? start + 1 : next === -1 ? records.length : next;
  if (!throughUserMessage) {
    let lastOutput = start;
    for (let index = 0; index < transcript.entries.length; index += 1) {
      const source = transcript.times[index]!;
      const role = transcript.entries[index]!.role;
      if (source >= start && source < end && (role === 'assistant' || role === 'tool')) lastOutput = Math.max(lastOutput, source);
    }
    const reset = records.findIndex((record, index) => index > lastOutput && index < end && (
      record.type === 'context.clear' || record.type === 'context.apply_compaction' ||
      record.type === 'context.undo' || (record.type === 'agent.model_switch' && Array.isArray(record['context']))
    ));
    if (reset !== -1) end = reset;
  }
  if (throughMessageId !== undefined) {
    const index = transcript.entries.findLastIndex((message, index) =>
      contextTranscriptMessageId(sourceSessionId, index, message) === throughMessageId ||
      message.role === 'assistant' && message.source?.stepId === throughMessageId,
    );
    const ordinal = transcript.times[index];
    const message = transcript.entries[index];
    if (ordinal === undefined || message === undefined || (throughUserMessage
      ? ordinal !== start || message.role !== 'user'
      : ordinal < start || ordinal >= end || message.role !== 'assistant' || message.partial === true)) {
      throw new Error2(ErrorCodes.MESSAGE_ACTION_UNAVAILABLE, 'The selected fork boundary is unavailable', {
        details: { reason: 'unsupported_message_boundary', target_message_id: throughMessageId },
      });
    }
    if (!throughUserMessage) {
      const turnId = message.source?.turnId;
      if (turnId !== undefined) {
        const terminal = records.findIndex((record, index) => index >= ordinal && index < end &&
          record.type === 'turn.ended' && record['turnId'] === turnId);
        if (terminal !== -1) end = terminal + 1;
      } else if (records[ordinal]?.type === 'context.append_message') {
        end = ordinal + 1;
      }
    }
  }
  const pruned = pruneUndoneSliceRecords(records.slice(0, end));
  const retained = filterRetainedTurnInputs(pruned.records);
  const cutoffTimes = retained
    .map(recordTime)
    .filter((time): time is number => time !== undefined);
  const lastPrompt = promptMetadataFromTurnRecord(turnRecord(records[start]!));
  return {
    records: retained,
    cutoffTime: cutoffTimes.length === 0 ? undefined : Math.max(...cutoffTimes),
    lastPrompt,
    excludedSubagentIds: pruned.excludedSubagentIds.size === 0 ? undefined : pruned.excludedSubagentIds,
  };
}

/** Counts visible user turns in canonical main wire records. */
export function countVisibleUserTurns(records: readonly WireRecord[]): number {
  const reducer = createContextTranscriptReducer();
  for (let index = 0; index < records.length; index += 1) {
    reducer.add({ ...records[index]!, time: index });
  }
  const transcript = reducer.result();
  let count = 0;
  for (const message of transcript.entries) {
    if (isUserVisibleTurnRecord({ type: 'context.append_message', message })) count += 1;
  }
  return count;
}

export function sliceSubagentRecordsAtTime(
  records: readonly WireRecord[],
  cutoffTime: number | undefined,
): readonly WireRecord[] {
  if (cutoffTime === undefined) return [];
  let end = records.length;
  for (let index = 0; index < records.length; index += 1) {
    const time = recordTime(records[index]!);
    if (time !== undefined && time > cutoffTime) {
      end = index;
      break;
    }
  }
  return records.slice(0, end);
}

function turnRecord(record: WireRecord): WireRecord {
  if (record.type !== 'context.undo') return record;
  const prompt = asRecord(record['replacementPrompt']);
  return { type: 'context.append_message', message: prompt?.['message'] };
}

function isUserVisibleTurnOrigin(origin: unknown): boolean {
  const record = asRecord(origin);
  if (record?.['kind'] === 'shell_command') return record['phase'] === 'input';
  return isUndoAnchorOrigin(record as ContextMessage['origin']);
}

function isUserVisibleTurnRecord(record: WireRecord): boolean {
  if (record.type !== 'context.append_message') return false;
  const message = asRecord(record['message']);
  if (message === undefined || message['role'] !== 'user' || message['inheritedSeed'] === true) return false;
  return isUserVisibleTurnOrigin(message['origin']);
}

function isUserVisibleTurnInputRecord(record: WireRecord): boolean {
  if (record.type !== 'turn.prompt' && record.type !== 'turn.steer') return false;
  const origin = asRecord(record['origin']);
  if (origin === undefined) return false;
  return isUserVisibleTurnOrigin(origin);
}

function filterRetainedTurnInputs(records: readonly WireRecord[]): readonly WireRecord[] {
  const retainedTurnInputs = retainedTurnInputIndices(records, records.length);
  return records.filter(
    (record, index) => !isUserVisibleTurnInputRecord(record) || retainedTurnInputs.has(index),
  );
}

const WORLD_STATE_RECORD_TYPES_PRESERVED_ACROSS_UNDO: ReadonlySet<string> = new Set([
  'metadata',
  'forked',
  'runtime.set_binding',
  'profile.bind',
  'profile.dynamic_snapshot',
  'config.update',
  'tools.set_active_tools',
  'tools.reset_active_tools',
  'tools.policy_refreshed',
  'tools.register_user_tool',
  'tools.unregister_user_tool',
  'mcp.tools_discovered',
  'permission.set_mode',
  'permission.set_ceiling',
  'auto_compact.override_changed',
  'context_strategy.override_changed',
  'context_rebuild.preference',
  'context_rebuild.reported',
  'hook.rules.configured',
  'plugin.session_start',
  'goal.create',
  'goal.update',
  'goal.clear',
  'executor.auth.observed',
  'executor.session.updated',
]);

function isWorldStatePreservedAcrossUndo(record: WireRecord): boolean {
  if (WORLD_STATE_RECORD_TYPES_PRESERVED_ACROSS_UNDO.has(record.type)) return true;
  if (record.type === 'plugin.fact_recorded') return record['clock'] === 'world';
  if (record.type === 'agent.model_switch') return record['context'] === undefined;
  if (record.type === 'permission.record_approval_result') {
    const result = asRecord(record['result']);
    return (
      typeof record['sessionApprovalRule'] === 'string' &&
      result?.['decision'] === 'approved' &&
      result['scope'] === 'session'
    );
  }
  return false;
}

function isUndoBoundaryRecord(record: WireRecord): boolean {
  return (
    record.type === 'context.clear' ||
    record.type === 'context.apply_compaction' ||
    record.type === 'branch.base' ||
    (record.type === 'agent.model_switch' && Array.isArray(record['context']))
  );
}

interface UndoInterval {
  readonly start: number;
  readonly end: number;
  readonly replacementPrompt?: Record<string, unknown>;
}

function pruneUndoneSliceRecords(slice: readonly WireRecord[]): {
  readonly records: readonly WireRecord[];
  readonly excludedSubagentIds: ReadonlySet<string>;
} {
  if (!slice.some((record) => record.type === 'context.undo')) {
    return { records: slice, excludedSubagentIds: new Set() };
  }

  const turnInputByMessageIndex = new Map<number, number>();
  const turnPromptByReplacementPromptId = new Map<string, number>();
  const seenReplacementPromptIds = new Set<string>();
  const pendingTurnInputs: number[] = [];
  for (let index = 0; index < slice.length; index += 1) {
    const record = slice[index]!;
    if (record.type === 'context.undo') {
      const promptId = asRecord(record['replacementPrompt'])?.['promptId'];
      if (typeof promptId === 'string') seenReplacementPromptIds.add(promptId);
      continue;
    }
    if (isUserVisibleTurnInputRecord(record)) {
      const promptId = record['promptId'];
      if (typeof promptId === 'string' && seenReplacementPromptIds.has(promptId)) {
        if (!turnPromptByReplacementPromptId.has(promptId)) {
          turnPromptByReplacementPromptId.set(promptId, index);
        }
      } else {
        pendingTurnInputs.push(index);
      }
      continue;
    }
    if (!isUserVisibleTurnRecord(record)) continue;
    const matchAt = findMatchingTurnInput(slice, pendingTurnInputs, record);
    if (matchAt !== -1) {
      turnInputByMessageIndex.set(index, pendingTurnInputs.splice(matchAt, 1)[0]!);
    }
  }

  const reducer = createContextTranscriptReducer();
  const undoIntervals: UndoInterval[] = [];
  let lastBoundaryIndex = -1;
  for (let index = 0; index < slice.length; index += 1) {
    const record = slice[index]!;
    if (record.type === 'context.undo') {
      const count = record['count'];
      if (typeof count === 'number' && Number.isSafeInteger(count) && count > 0) {
        const before = reducer.result();
        const cut = computeUndoCut(before.logicalEntries, count);
        if (isFullyUndoable(cut, count)) {
          const cutStart = before.logicalTimes[cut.cutIndex];
          if (cutStart !== undefined && cutStart > lastBoundaryIndex) {
            undoIntervals.push({
              start: cutStart,
              end: index,
              replacementPrompt: asRecord(record['replacementPrompt']),
            });
          }
        }
      }
    }
    reducer.add({ ...record, time: index });
    if (isUndoBoundaryRecord(record)) lastBoundaryIndex = index;
  }

  if (undoIntervals.length === 0) {
    return { records: slice, excludedSubagentIds: new Set() };
  }

  const isStrictlyUndone = (index: number): boolean =>
    undoIntervals.some((interval) => index >= interval.start && index < interval.end);

  const survivingUndoByIndex = new Map<number, UndoInterval>();
  for (const interval of undoIntervals) {
    if (!isStrictlyUndone(interval.end)) {
      survivingUndoByIndex.set(interval.end, interval);
    }
  }

  const prunedIndices = new Set<number>();
  const prunedPromptIds = new Set<string>();
  const prunedUserMessageIds = new Set<string>();
  const survivingUserMessageIds = new Set<string>();
  const prunedSubagentIds = new Set<string>();
  const foldedReplacementByUndoIndex = new Map<number, Record<string, unknown>>();
  const enqueuedReplacementByUndoIndex = new Map<number, Record<string, unknown>>();
  const foldedReplacementByTurnPromptIndex = new Map<
    number,
    { readonly undoIndex: number; readonly replacementPrompt: Record<string, unknown> }
  >();

  for (let index = 0; index < slice.length; index += 1) {
    const record = slice[index]!;
    if (isStrictlyUndone(index)) {
      if (isWorldStatePreservedAcrossUndo(record)) continue;
      prunedIndices.add(index);
      collectPromptIdsFromRecord(record, prunedPromptIds);
      const userMsgId = userMessageIdFromRecord(record);
      if (userMsgId !== undefined) prunedUserMessageIds.add(userMsgId);
      if (record.type === 'subagent.spawned' && typeof record['subagentId'] === 'string') {
        prunedSubagentIds.add(record['subagentId']);
      }
      const pairedInput = turnInputByMessageIndex.get(index);
      if (pairedInput !== undefined) {
        prunedIndices.add(pairedInput);
        collectPromptIdsFromRecord(slice[pairedInput]!, prunedPromptIds);
      }
      continue;
    }

    const survivingUndo = survivingUndoByIndex.get(index);
    if (survivingUndo !== undefined) {
      prunedIndices.add(index);
      const rp = survivingUndo.replacementPrompt;
      if (rp !== undefined) {
        const rpPromptId = typeof rp['promptId'] === 'string' ? rp['promptId'] : undefined;
        const rpUserMsgId = userMessageIdFromReplacement(rp);
        if (rpUserMsgId !== undefined) survivingUserMessageIds.add(rpUserMsgId);
        if (rpPromptId !== undefined) {
          const tpIndex = turnPromptByReplacementPromptId.get(rpPromptId);
          if (tpIndex !== undefined && !isStrictlyUndone(tpIndex)) {
            enqueuedReplacementByUndoIndex.set(index, rp);
            foldedReplacementByTurnPromptIndex.set(tpIndex, {
              undoIndex: index,
              replacementPrompt: rp,
            });
            continue;
          }
          prunedPromptIds.add(rpPromptId);
        }
        foldedReplacementByUndoIndex.set(index, rp);
      }
      continue;
    }

    const userMsgId = userMessageIdFromRecord(record);
    if (userMsgId !== undefined) survivingUserMessageIds.add(userMsgId);
  }

  const prunedOnlyUserMessageIds = new Set<string>();
  for (const id of prunedUserMessageIds) {
    if (!survivingUserMessageIds.has(id)) prunedOnlyUserMessageIds.add(id);
  }

  const output: WireRecord[] = [];
  const survivingSubagentIds = new Set<string>();
  const openFoldedPromptIds = new Set<string>();
  const foldedPromptIdByTurnId = new Map<number, string>();
  let nextTurnId = 0;

  const trackTurnId = (record: WireRecord): void => {
    if (record.type === 'turn.prompt') {
      const turnId = typeof record['turnId'] === 'number' ? record['turnId'] : nextTurnId;
      nextTurnId = Math.max(nextTurnId, turnId + 1);
    } else if (record.type === 'turn.ended' && typeof record['turnId'] === 'number') {
      nextTurnId = Math.max(nextTurnId, record['turnId'] + 1);
    }
  };

  for (let index = 0; index < slice.length; index += 1) {
    const record = slice[index]!;

    const enqueuedAtUndo = enqueuedReplacementByUndoIndex.get(index);
    if (enqueuedAtUndo !== undefined) {
      const rpPromptId = typeof enqueuedAtUndo['promptId'] === 'string' ? enqueuedAtUndo['promptId'] : undefined;
      if (rpPromptId !== undefined) openFoldedPromptIds.add(rpPromptId);
      output.push({
        ...enqueuedAtUndo,
        type: 'prompt.enqueued',
        ...(record.time !== undefined ? { time: record.time } : {}),
      });
      continue;
    }

    const foldedAtUndo = foldedReplacementByUndoIndex.get(index);
    if (foldedAtUndo !== undefined) {
      const message = asRecord(foldedAtUndo['message']);
      if (message !== undefined) {
        const userMessageId = userMessageIdFromReplacement(foldedAtUndo);
        const content = Array.isArray(message['content']) ? message['content'] : [];
        const origin = asRecord(message['origin']) ?? { kind: 'user' };
        const synthesizedPrompt: WireRecord = {
          type: 'turn.prompt',
          turnId: nextTurnId,
          ...(userMessageId !== undefined ? { promptId: userMessageId } : {}),
          input: content,
          origin,
          ...(record.time !== undefined ? { time: record.time } : {}),
        };
        trackTurnId(synthesizedPrompt);
        output.push(synthesizedPrompt);
        output.push({
          type: 'context.append_message',
          message,
          ...(record.time !== undefined ? { time: record.time } : {}),
        });
      }
      continue;
    }

    const foldedAtPrompt = foldedReplacementByTurnPromptIndex.get(index);
    if (foldedAtPrompt !== undefined) {
      const { undoIndex, replacementPrompt } = foldedAtPrompt;
      const message = asRecord(replacementPrompt['message']);
      const { managed: _managed, ...restPrompt } = record;
      const content = Array.isArray(message?.['content'])
        ? message['content']
        : Array.isArray(record['input'])
          ? record['input']
          : [];
      const origin = asRecord(record['origin']) ?? asRecord(message?.['origin']) ?? { kind: 'user' };
      const rewrittenPrompt: WireRecord = {
        ...restPrompt,
        input: content,
        origin,
      };
      if (typeof rewrittenPrompt['turnId'] === 'number' && typeof rewrittenPrompt['promptId'] === 'string') {
        foldedPromptIdByTurnId.set(rewrittenPrompt['turnId'], rewrittenPrompt['promptId']);
      }
      trackTurnId(rewrittenPrompt);
      output.push(rewrittenPrompt);
      if (message !== undefined) {
        const msgTime = record.time ?? slice[undoIndex]!.time;
        output.push({
          type: 'context.append_message',
          message,
          ...(msgTime !== undefined ? { time: msgTime } : {}),
        });
      }
      continue;
    }

    if (prunedIndices.has(index)) continue;

    if (record.type.startsWith('prompt.')) {
      const filtered = filterPromptRecordForPrunedIds(record, prunedPromptIds, prunedOnlyUserMessageIds);
      if (filtered !== undefined) {
        const terminalId = terminalPromptIdOfRecord(filtered);
        if (terminalId !== undefined) openFoldedPromptIds.delete(terminalId);
        output.push(filtered);
      }
      continue;
    }

    if (
      (record.type === 'turn.prompt' || record.type === 'turn.steer') &&
      typeof record['promptId'] === 'string' &&
      prunedPromptIds.has(record['promptId'])
    ) {
      continue;
    }

    if (record.type === 'subagent.spawned' && typeof record['subagentId'] === 'string') {
      survivingSubagentIds.add(record['subagentId']);
    }
    trackTurnId(record);
    output.push(record);

    if (record.type === 'turn.ended' && typeof record['turnId'] === 'number') {
      const foldedPromptId = foldedPromptIdByTurnId.get(record['turnId']);
      if (
        foldedPromptId !== undefined &&
        openFoldedPromptIds.has(foldedPromptId) &&
        !hasTerminalPromptInSlice(slice, index + 1, foldedPromptId)
      ) {
        openFoldedPromptIds.delete(foldedPromptId);
        output.push({
          type: 'prompt.completed',
          promptId: foldedPromptId,
          finishedAt: new Date(record.time ?? 0).toISOString(),
          reason: 'completed',
          ...(record.time !== undefined ? { time: record.time } : {}),
        });
      }
    }
  }

  const excludedSubagentIds = new Set<string>();
  for (const id of prunedSubagentIds) {
    if (!survivingSubagentIds.has(id)) excludedSubagentIds.add(id);
  }
  return { records: output, excludedSubagentIds };
}

function terminalPromptIdOfRecord(record: WireRecord): string | undefined {
  if (record.type === 'prompt.completed' || record.type === 'prompt.aborted') {
    return typeof record['promptId'] === 'string' ? record['promptId'] : undefined;
  }
  if (record.type === 'prompt.outcome_committed') {
    const terminal = asRecord(record['terminal']);
    return typeof terminal?.['promptId'] === 'string' ? terminal['promptId'] : undefined;
  }
  return undefined;
}

function hasTerminalPromptInSlice(
  slice: readonly WireRecord[],
  fromIndex: number,
  promptId: string,
): boolean {
  for (let index = fromIndex; index < slice.length; index += 1) {
    if (terminalPromptIdOfRecord(slice[index]!) === promptId) return true;
  }
  return false;
}

function collectPromptIdsFromRecord(record: WireRecord, out: Set<string>): void {
  if (typeof record['promptId'] === 'string') out.add(record['promptId']);
  if (typeof record['activePromptId'] === 'string') out.add(record['activePromptId']);
  const terminal = asRecord(record['terminal']);
  if (typeof terminal?.['promptId'] === 'string') out.add(terminal['promptId']);
  if (Array.isArray(record['promptIds'])) {
    for (const id of record['promptIds']) {
      if (typeof id === 'string') out.add(id);
    }
  }
  if (record.type === 'context.undo') {
    const rpPromptId = asRecord(record['replacementPrompt'])?.['promptId'];
    if (typeof rpPromptId === 'string') out.add(rpPromptId);
  }
}

function userMessageIdFromRecord(record: WireRecord): string | undefined {
  if (record.type !== 'context.append_message') return undefined;
  const message = asRecord(record['message']);
  if (message?.['role'] !== 'user') return undefined;
  return typeof message['id'] === 'string' ? message['id'] : undefined;
}

function userMessageIdFromReplacement(replacement: Record<string, unknown>): string | undefined {
  const message = asRecord(replacement['message']);
  if (typeof message?.['id'] === 'string') return message['id'];
  return typeof replacement['userMessageId'] === 'string' ? replacement['userMessageId'] : undefined;
}

function filterPromptRecordForPrunedIds(
  record: WireRecord,
  prunedPromptIds: ReadonlySet<string>,
  prunedOnlyUserMessageIds: ReadonlySet<string>,
): WireRecord | undefined {
  if (record.type === 'prompt.moved') {
    if (!Array.isArray(record['queuedPromptIds'])) return record;
    const kept = (record['queuedPromptIds'] as unknown[]).filter(
      (id) => typeof id !== 'string' || !prunedPromptIds.has(id),
    );
    if (kept.length === 0) return undefined;
    return kept.length === record['queuedPromptIds'].length
      ? record
      : { ...record, queuedPromptIds: kept };
  }
  if (record.type === 'prompt.steer_accepted' || record.type === 'prompt.external_steer_started') {
    if (!Array.isArray(record['promptIds'])) return record;
    const kept = (record['promptIds'] as unknown[]).filter(
      (id) => typeof id !== 'string' || !prunedPromptIds.has(id),
    );
    if (kept.length === 0) return undefined;
    return kept.length === record['promptIds'].length
      ? record
      : { ...record, promptIds: kept };
  }
  if (record.type === 'prompt.steered') {
    const activePromptId = typeof record['activePromptId'] === 'string' ? record['activePromptId'] : undefined;
    if (activePromptId !== undefined && prunedPromptIds.has(activePromptId)) return undefined;
    if (Array.isArray(record['promptIds'])) {
      const kept = (record['promptIds'] as unknown[]).filter(
        (id) => typeof id !== 'string' || !prunedPromptIds.has(id),
      );
      if (kept.length === 0) return undefined;
      return kept.length === record['promptIds'].length
        ? record
        : { ...record, promptIds: kept };
    }
    return record;
  }
  const terminal = asRecord(record['terminal']);
  const promptId = typeof record['promptId'] === 'string'
    ? record['promptId']
    : typeof terminal?.['promptId'] === 'string'
      ? terminal['promptId']
      : undefined;
  if (promptId !== undefined && prunedPromptIds.has(promptId)) return undefined;
  if (record.type === 'prompt.enqueued') {
    const userMsgId = typeof record['userMessageId'] === 'string'
      ? record['userMessageId']
      : typeof asRecord(record['message'])?.['id'] === 'string'
        ? (asRecord(record['message'])!['id'] as string)
        : undefined;
    if (userMsgId !== undefined && prunedOnlyUserMessageIds.has(userMsgId)) return undefined;
  }
  return record;
}

function retainedTurnInputIndices(
  records: readonly WireRecord[],
  end: number,
): ReadonlySet<number> {
  const pending: number[] = [];
  const retained = new Set<number>();
  const replacements = new Set<string>();
  for (let index = 0; index < end; index += 1) {
    const record = records[index]!;
    if (record.type === 'context.undo') {
      const promptId = asRecord(record['replacementPrompt'])?.['promptId'];
      if (typeof promptId === 'string') replacements.add(promptId);
    }
    if (isUserVisibleTurnInputRecord(record)) {
      const promptId = record['promptId'];
      if (typeof promptId === 'string' && replacements.has(promptId)) retained.add(index);
      else pending.push(index);
      continue;
    }
    if (!isUserVisibleTurnRecord(record)) continue;

    const matchAt = findMatchingTurnInput(records, pending, record);
    if (matchAt !== -1) retained.add(pending.splice(matchAt, 1)[0]!);
  }
  return retained;
}

function findMatchingTurnInput(
  records: readonly WireRecord[],
  pending: readonly number[],
  turnRecord: WireRecord,
): number {
  const exact = pending.findIndex((index) =>
    turnInputMatchesRecord(records[index]!, turnRecord, true),
  );
  if (exact !== -1) return exact;
  return pending.findIndex((index) => turnInputMatchesRecord(records[index]!, turnRecord, false));
}

function turnInputMatchesRecord(
  inputRecord: WireRecord,
  turnRecord: WireRecord,
  compareContent: boolean,
): boolean {
  if (inputRecord.type !== 'turn.prompt' && inputRecord.type !== 'turn.steer') return false;
  if (turnRecord.type !== 'context.append_message') return false;
  const message = asRecord(turnRecord['message']);
  if (message === undefined || message['role'] !== 'user') return false;
  const inputKind = asRecord(inputRecord['origin'])?.['kind'];
  if (typeof inputKind !== 'string') return false;
  const messageKind = asRecord(message['origin'])?.['kind'];
  if (messageKind !== undefined && typeof messageKind !== 'string') return false;
  if (!sameTurnOrigin(inputKind, messageKind)) return false;
  return (
    !compareContent ||
    JSON.stringify(inputRecord['input']) === JSON.stringify(message['content'])
  );
}

function sameTurnOrigin(inputKind: string, messageKind: string | undefined): boolean {
  if (inputKind === 'user') return messageKind === undefined || messageKind === 'user';
  return inputKind === messageKind;
}

function recordTime(record: WireRecord): number | undefined {
  if (typeof record.time === 'number' && Number.isFinite(record.time)) return record.time;
  if (record.type === 'metadata') {
    const createdAt = record['created_at'];
    if (typeof createdAt === 'number' && Number.isFinite(createdAt)) return createdAt;
  }
  return undefined;
}

function promptMetadataFromTurnRecord(record: WireRecord): string | undefined {
  if (record.type !== 'context.append_message') return undefined;
  const message = asRecord(record['message']);
  if (message === undefined || message['role'] !== 'user') return undefined;
  const origin = asRecord(message['origin']);
  if (origin?.['kind'] === 'skill_activation') {
    const name = origin['skillName'];
    if (typeof name !== 'string') return undefined;
    return promptMetadataTextFromText(slashCommandText(`/${name}`, origin['skillArgs']));
  }
  if (origin?.['kind'] === 'plugin_command') {
    const pluginId = origin['pluginId'];
    const commandName = origin['commandName'];
    if (typeof pluginId !== 'string' || typeof commandName !== 'string') return undefined;
    return promptMetadataTextFromText(
      slashCommandText(`/${pluginId}:${commandName}`, origin['commandArgs']),
    );
  }
  const content = message['content'];
  if (!Array.isArray(content)) return undefined;
  const activations = origin?.['skillActivations'];
  const bundled = origin?.['kind'] === 'user' && Array.isArray(activations) ? activations.length : 0;
  return promptMetadataTextFromContentParts(
    (bundled === 0 ? content : content.slice(bundled)) as readonly ContentPart[],
  );
}

function slashCommandText(command: string, args: unknown): string {
  const trimmed = typeof args === 'string' ? args.trim() : undefined;
  return trimmed === undefined || trimmed.length === 0 ? command : `${command} ${trimmed}`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
