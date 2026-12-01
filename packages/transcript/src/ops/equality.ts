import type { TranscriptFrame } from '../model/frame';
import type { TranscriptStep, TranscriptTurn } from '../model/turn';

export interface ResidentTurnEquivalenceOptions {
  readonly matchesOffloadedMediaUrl?: (residentUrl: string, durableUrl: string) => boolean;
}

export function transcriptValueEquals(a: unknown, b: unknown): boolean {
  return equals(a, b, false);
}

export function transcriptResidentValueEquals(a: unknown, b: unknown): boolean {
  return equals(a, b, true);
}

export function transcriptResidentTurnEquals(
  resident: TranscriptTurn,
  durable: TranscriptTurn,
  options?: ResidentTurnEquivalenceOptions,
): boolean {
  if (Object.is(resident, durable)) return true;
  const left = resident as unknown as Readonly<Record<string, unknown>>;
  const right = durable as unknown as Readonly<Record<string, unknown>>;
  const keys = definedKeysUnion(left, right);
  for (const key of keys) {
    if (key === 'startedAt' || key === 'endedAt') {
      if (!timestampEquivalent(left[key], right[key])) return false;
      continue;
    }
    if (key === 'message') {
      if (!residentMessageEquals(left[key], right[key])) return false;
      continue;
    }
    if (key === 'steps') {
      if (!Array.isArray(resident.steps) || !Array.isArray(durable.steps) || resident.steps.length !== durable.steps.length) {
        return false;
      }
      for (let index = 0; index < resident.steps.length; index += 1) {
        if (!residentStepEquals(resident.steps[index]!, durable.steps[index]!, options)) return false;
      }
      continue;
    }
    if (!equals(left[key], right[key], true)) return false;
  }
  return true;
}

function residentStepEquals(
  resident: TranscriptStep,
  durable: TranscriptStep,
  options?: ResidentTurnEquivalenceOptions,
): boolean {
  if (Object.is(resident, durable)) return true;
  const left = resident as unknown as Readonly<Record<string, unknown>>;
  const right = durable as unknown as Readonly<Record<string, unknown>>;
  const keys = definedKeysUnion(left, right);
  for (const key of keys) {
    if (key === 'startedAt' || key === 'endedAt') {
      if (!timestampEquivalent(left[key], right[key])) return false;
      continue;
    }
    if (key === 'frames') {
      if (!Array.isArray(resident.frames) || !Array.isArray(durable.frames) || resident.frames.length !== durable.frames.length) {
        return false;
      }
      for (let index = 0; index < resident.frames.length; index += 1) {
        if (!residentFrameEquals(resident.frames[index]!, durable.frames[index]!, options)) return false;
      }
      continue;
    }
    if (!equals(left[key], right[key], true)) return false;
  }
  return true;
}

function residentFrameEquals(
  resident: TranscriptFrame,
  durable: TranscriptFrame,
  options?: ResidentTurnEquivalenceOptions,
): boolean {
  if (Object.is(resident, durable)) return true;
  if (resident.kind !== durable.kind) return false;
  const left = resident as unknown as Readonly<Record<string, unknown>>;
  const right = durable as unknown as Readonly<Record<string, unknown>>;
  if (resident.kind === 'thinking') {
    const keys = definedKeysUnion(left, right);
    for (const key of keys) {
      if (key === 'recordedStepId' && left[key] === undefined && right[key] !== undefined) continue;
      if (!equals(left[key], right[key], true)) return false;
    }
    return true;
  }
  if (resident.kind !== 'tool') {
    return equals(resident, durable, true);
  }
  const keys = definedKeysUnion(left, right);
  for (const key of keys) {
    if (key === 'display') {
      continue;
    }
    if ((key === 'inputText' || key === 'progress') && right[key] === undefined) {
      continue;
    }
    if ((key === 'note' || key === 'errorCode') && left[key] === undefined && right[key] !== undefined) {
      continue;
    }
    if (key === 'startedAt' || key === 'endedAt') {
      if (!timestampEquivalent(left[key], right[key])) return false;
      continue;
    }
    if (key === 'output') {
      if (!toolOutputEquals(left[key], right[key], options)) return false;
      continue;
    }
    if (!equals(left[key], right[key], true)) return false;
  }
  return true;
}

function toolOutputEquals(
  a: unknown,
  b: unknown,
  options?: ResidentTurnEquivalenceOptions,
  propertyKey?: string,
): boolean {
  if (Object.is(a, b)) return true;
  if (
    propertyKey === 'url' &&
    typeof a === 'string' &&
    typeof b === 'string' &&
    options?.matchesOffloadedMediaUrl !== undefined &&
    options.matchesOffloadedMediaUrl(a, b)
  ) {
    return true;
  }
  if (typeof a !== typeof b) return false;
  if (a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let index = 0; index < a.length; index += 1) {
      if (!toolOutputEquals(a[index], b[index], options)) return false;
    }
    return true;
  }
  const left = a as Readonly<Record<string, unknown>>;
  const right = b as Readonly<Record<string, unknown>>;
  const leftKeys = Object.keys(left).filter(key => left[key] !== undefined);
  const rightKeys = Object.keys(right).filter(key => right[key] !== undefined);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.hasOwn(right, key) || !toolOutputEquals(left[key], right[key], options, key)) return false;
  }
  return true;
}

const SYNTHESIZED_LEGACY_MESSAGE_ID_RE = /^legacy:v1:(?:r\d+|b\d+):message$/;

function residentMessageEquals(leftValue: unknown, rightValue: unknown): boolean {
  if (equals(leftValue, rightValue, true)) return true;
  if (
    leftValue === null ||
    rightValue === null ||
    typeof leftValue !== 'object' ||
    typeof rightValue !== 'object' ||
    Array.isArray(leftValue) ||
    Array.isArray(rightValue)
  ) {
    return false;
  }
  const left = leftValue as Readonly<Record<string, unknown>>;
  const right = rightValue as Readonly<Record<string, unknown>>;
  const keys = definedKeysUnion(left, right);
  for (const key of keys) {
    if (key === 'messageId') {
      if (
        typeof left[key] === 'string' &&
        typeof right[key] === 'string' &&
        SYNTHESIZED_LEGACY_MESSAGE_ID_RE.test(left[key]) &&
        SYNTHESIZED_LEGACY_MESSAGE_ID_RE.test(right[key])
      ) {
        continue;
      }
      if (!equals(left[key], right[key], true)) return false;
      continue;
    }
    if (key === 'provenance') {
      if (positionalLegacyProvenanceEquals(left[key], right[key])) continue;
      if (!equals(left[key], right[key], true)) return false;
      continue;
    }
    if (!equals(left[key], right[key], true)) return false;
  }
  return true;
}

function positionalLegacyProvenanceEquals(leftValue: unknown, rightValue: unknown): boolean {
  if (
    leftValue === null ||
    rightValue === null ||
    typeof leftValue !== 'object' ||
    typeof rightValue !== 'object' ||
    Array.isArray(leftValue) ||
    Array.isArray(rightValue)
  ) {
    return false;
  }
  const left = leftValue as Readonly<Record<string, unknown>>;
  const right = rightValue as Readonly<Record<string, unknown>>;
  if (left['source'] !== 'legacy-wire' || right['source'] !== 'legacy-wire') return false;
  for (const key of definedKeysUnion(left, right)) {
    if (key === 'source' || key === 'recordOrdinal' || key === 'recordSpan') continue;
    if (!equals(left[key], right[key], true)) return false;
  }
  return hasLegacyPosition(left) && hasLegacyPosition(right);
}

function hasLegacyPosition(provenance: Readonly<Record<string, unknown>>): boolean {
  if (typeof provenance['recordOrdinal'] === 'number' && Number.isSafeInteger(provenance['recordOrdinal'])) {
    return true;
  }
  const span = provenance['recordSpan'];
  if (span === null || typeof span !== 'object' || Array.isArray(span)) return false;
  const recordSpan = span as Readonly<Record<string, unknown>>;
  return (
    typeof recordSpan['startByteOffset'] === 'number' &&
    typeof recordSpan['endByteOffset'] === 'number'
  );
}

function timestampEquivalent(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left === undefined) return isIsoTimestamp(right);
  if (right === undefined) return isIsoTimestamp(left);
  return isIsoTimestamp(left) && isIsoTimestamp(right);
}

function isIsoTimestamp(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0 && !Number.isNaN(Date.parse(value));
}

function definedKeysUnion(
  left: Readonly<Record<string, unknown>>,
  right: Readonly<Record<string, unknown>>,
): Set<string> {
  const keys = new Set<string>();
  for (const key of Object.keys(left)) {
    if (left[key] !== undefined) keys.add(key);
  }
  for (const key of Object.keys(right)) {
    if (right[key] !== undefined) keys.add(key);
  }
  return keys;
}

function equals(a: unknown, b: unknown, persisted: boolean): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let index = 0; index < a.length; index += 1) {
      if (!equals(a[index], b[index], persisted)) return false;
    }
    return true;
  }
  const left = a as Readonly<Record<string, unknown>>;
  const right = b as Readonly<Record<string, unknown>>;
  const leftKeys = persisted ? Object.keys(left).filter(key => left[key] !== undefined) : Object.keys(left);
  const rightKeys = persisted ? Object.keys(right).filter(key => right[key] !== undefined) : Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.hasOwn(right, key) || !equals(left[key], right[key], persisted)) return false;
  }
  return true;
}
