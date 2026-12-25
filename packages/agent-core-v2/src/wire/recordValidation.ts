import { StorageError, StorageErrors } from '#/persistence/interface/storage';
import type { ContextMessage } from '#/agent/contextMemory/types';
import type { LoopRecordedEvent } from '#/agent/contextMemory/loopEventFold';
import type { WireRecord } from './record';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidContentPart(value: unknown): boolean {
  return isPlainObject(value) && typeof value['type'] === 'string' && value['type'].length > 0;
}

const SERVER_TOOL_USAGE_KEYS = [
  'webSearchCalls',
  'webFetchCalls',
  'imageGenerationCalls',
  'codeExecutionCalls',
  'fileSearchCalls',
  'mcpCalls',
  'otherCalls',
] as const;

/** Validates that a decoded value has the structural shape required of a `ContextMessage`. */
export function isValidContextMessage(value: unknown): value is ContextMessage {
  if (!isPlainObject(value)) return false;
  if (typeof value['role'] !== 'string' || value['role'].length === 0) return false;
  const content = value['content'];
  if (!Array.isArray(content) || !content.every(isValidContentPart)) return false;
  const toolCalls = value['toolCalls'];
  if (toolCalls !== undefined && !Array.isArray(toolCalls)) return false;
  const origin = value['origin'];
  if (origin !== undefined && (!isPlainObject(origin) || typeof origin['kind'] !== 'string')) return false;
  return true;
}

/** Validates that a decoded value has the structural shape required of a `LoopRecordedEvent`. */
export function isValidLoopRecordedEvent(value: unknown): value is LoopRecordedEvent {
  if (!isPlainObject(value)) return false;
  const type = value['type'];
  if (typeof type !== 'string' || type.length === 0) return false;
  switch (type) {
    case 'step.begin':
      return typeof value['uuid'] === 'string';
    case 'step.end': {
      if (typeof value['uuid'] !== 'string') return false;
      const nativeOutput = value['responsesNativeOutput'];
      if (nativeOutput !== undefined) {
        if (!isPlainObject(nativeOutput) || typeof nativeOutput['origin'] !== 'string') return false;
        const items = nativeOutput['items'];
        if (!Array.isArray(items) || !items.every(isPlainObject)) return false;
      }
      const native = value['native'];
      if (native !== undefined) {
        if (!isPlainObject(native) || !Array.isArray(native['facts']) || !native['facts'].every(isPlainObject)) return false;
        const replay = native['replay'];
        if (replay !== undefined) {
          if (
            !isPlainObject(replay) ||
            typeof replay['protocol'] !== 'string' ||
            typeof replay['origin'] !== 'string' ||
            typeof replay['contentDigest'] !== 'string' ||
            !Array.isArray(replay['items'])
          ) return false;
        }
      }
      const serverToolUsage = value['serverToolUsage'];
      if (serverToolUsage !== undefined) {
        if (!isPlainObject(serverToolUsage)) return false;
        for (const key of SERVER_TOOL_USAGE_KEYS) {
          const count = serverToolUsage[key];
          if (count !== undefined && (typeof count !== 'number' || !Number.isFinite(count) || count < 0)) return false;
        }
      }
      return true;
    }
    case 'content.part':
      return typeof value['stepUuid'] === 'string' && isValidContentPart(value['part']);
    case 'tool.call':
      return (
        typeof value['stepUuid'] === 'string' &&
        typeof value['toolCallId'] === 'string' &&
        typeof value['name'] === 'string' &&
        (value['wireName'] === undefined || typeof value['wireName'] === 'string') &&
        (value['wireArguments'] === undefined ||
          value['wireArguments'] === null ||
          typeof value['wireArguments'] === 'string') &&
        (value['wireRedacted'] === undefined || typeof value['wireRedacted'] === 'boolean')
      );
    case 'tool.result': {
      const result = value['result'];
      if (typeof value['toolCallId'] !== 'string' || !isPlainObject(result)) return false;
      const output = result['output'];
      return typeof output === 'string' || (Array.isArray(output) && output.every(isValidContentPart));
    }
    default:
      return true;
  }
}

/** Validates that a decoded value has the shape of a `context.undo` `replacementPrompt`. */
export function isValidReplacementPrompt(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  return isValidContextMessage(value['message']);
}

function corruptedRecordError(
  scope: string,
  key: string,
  recordIndex: number,
  recordType: string | undefined,
  reason: string,
): StorageError {
  return new StorageError(
    StorageErrors.codes.STORAGE_CORRUPTED,
    `Malformed wire record${recordType === undefined ? '' : ` '${recordType}'`} at index ${recordIndex}: ${reason}`,
    { details: { scope, key, recordIndex, recordType, reason } },
  );
}

/** Validates known canonical wire records at the replay boundary. Returns `'skip'` for invalid `context.undo` counts. */
export function validateWireRecordBoundary(
  record: WireRecord,
  scope: string,
  key: string,
  recordIndex: number,
): 'ok' | 'skip' {
  switch (record.type) {
    case 'context.append_message': {
      if (!isValidContextMessage(record['message'])) {
        throw corruptedRecordError(scope, key, recordIndex, record.type, 'invalid message payload');
      }
      return 'ok';
    }
    case 'context.append_loop_event': {
      if (!isValidLoopRecordedEvent(record['event'])) {
        throw corruptedRecordError(scope, key, recordIndex, record.type, 'invalid loop event payload');
      }
      return 'ok';
    }
    case 'context.apply_compaction': {
      const hasCount = typeof record['compactedCount'] === 'number' || typeof record['count'] === 'number';
      const hasSummary =
        typeof record['summary'] === 'string' ||
        typeof record['contextSummary'] === 'string' ||
        isValidContextMessage(record['summary']);
      if (!hasCount || !hasSummary) {
        throw corruptedRecordError(
          scope,
          key,
          recordIndex,
          record.type,
          !hasCount ? 'missing compactedCount' : 'missing summary',
        );
      }
      return 'ok';
    }
    case 'context.undo': {
      if (record['replacementPrompt'] !== undefined && !isValidReplacementPrompt(record['replacementPrompt'])) {
        throw corruptedRecordError(scope, key, recordIndex, record.type, 'invalid replacementPrompt payload');
      }
      const count = record['count'];
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count <= 0) {
        return 'skip';
      }
      return 'ok';
    }
    case 'turn.prompt':
    case 'turn.steer': {
      const input = record['input'];
      if (input !== undefined && (!Array.isArray(input) || !input.every(isValidContentPart))) {
        throw corruptedRecordError(scope, key, recordIndex, record.type, 'invalid input payload');
      }
      const origin = record['origin'];
      if (origin !== undefined && (!isPlainObject(origin) || typeof origin['kind'] !== 'string')) {
        throw corruptedRecordError(scope, key, recordIndex, record.type, 'invalid origin payload');
      }
      return 'ok';
    }
    case 'prompt.outcome_committed': {
      const terminal = record['terminal'];
      if (!isPlainObject(terminal) || typeof terminal['promptId'] !== 'string') {
        throw corruptedRecordError(scope, key, recordIndex, record.type, 'invalid terminal payload');
      }
      return 'ok';
    }
    default:
      return 'ok';
  }
}
