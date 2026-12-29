import { createHash } from 'node:crypto';
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { matchSingleMediaPathTag } from '@kiki/agent-core-v2/agent/media/mediaRef';
import type { PinnedLogicalRead } from '@kiki/agent-core-v2/persistence/coldSegmentLog';
import { readPinnedRange } from '@kiki/agent-core-v2/persistence/logicalWireFile';

import { MAX_DOC_TEXT_CHARS, type StepTrackerState } from './docs';
import { analyzeWireLine, type ExtractedWireMessage } from './wireExtract';

export const DEFAULT_WIRE_CHUNK_BYTES = 1 << 20;
export const MAX_WIRE_LINE_BYTES = 8 << 20;
export const QUARANTINE_STRIKES = 2;
export const EMPTY_STEP: StepTrackerState = { byUuid: {}, byToolCall: {}, begins: 0 };
export const EMPTY_BRANCH_AGENTS: ReadonlySet<string> = new Set();

const BINARY = /data:[^;\s]+;base64,|[A-Za-z0-9+/]{256,}={0,2}/gi;
const WIRE_EVENT_HINT_APPEND = '"type":"context.append_';
const WIRE_EVENT_HINT_UNDO = '"type":"context.undo"';
const WIRE_EVENT_HINT_BRANCH = '"type":"branch.base"';

export interface WireTurnOpener {
  readonly idx: number;
  readonly turn: number;
  readonly anchor: boolean;
}

export interface MutableStepState {
  begins: number;
  byUuid: Record<string, number>;
  byToolCall: Record<string, number>;
}

export interface ProjectedWireMessage {
  readonly ord: number;
  readonly role: 'user' | 'assistant' | 'tool';
  readonly text: string;
  readonly time?: number;
  readonly turn?: number;
  readonly stepId?: string;
}

export interface WireLineFoldResult {
  readonly relevant: boolean;
  readonly reset: boolean;
  readonly turnKind: 'none' | 'open' | 'ensure' | 'undo' | 'reset';
  readonly undoCount: number;
  readonly openedTurn?: WireTurnOpener;
  readonly messages: ProjectedWireMessage[];
}

export function toSafeInt(value: number): number {
  return Number.isFinite(value) ? Math.trunc(value) : 0;
}

export function uniquePendingCount(
  pending: ReadonlyMap<string, unknown>,
  targeted: ReadonlyMap<string, unknown>,
): number {
  let count = pending.size;
  for (const id of targeted.keys()) {
    if (!pending.has(id)) count += 1;
  }
  return count;
}

export function subagentPrompt(line: string): ExtractedWireMessage | undefined {
  let record: unknown;
  try { record = JSON.parse(line); } catch { return undefined; }
  if (record === null || typeof record !== 'object' || !('message' in record)) return undefined;
  const message = record.message;
  if (message === null || typeof message !== 'object' || !('origin' in message) ||
    !('content' in message) || !('role' in message) || message.role !== 'user') return undefined;
  const origin = message.origin;
  if (origin === null || typeof origin !== 'object' || !('kind' in origin) ||
    !('name' in origin) || origin.kind !== 'system_trigger' || origin.name !== 'subagent') return undefined;
  if (!Array.isArray(message.content)) return undefined;
  const text = message.content.filter((part: unknown): part is { type: 'text'; text: string } =>
    part !== null && typeof part === 'object' && 'type' in part && part.type === 'text' &&
    'text' in part && typeof part.text === 'string' && matchSingleMediaPathTag(part.text) === undefined)
    .map((part: { text: string }) => part.text).join('').trim();
  if (!text) return undefined;
  const timestamp = 'time' in record ? record.time : undefined;
  const time = typeof timestamp === 'number' && Number.isFinite(timestamp) && timestamp > 0
    ? timestamp > 1e12 ? Math.floor(timestamp) : Math.floor(timestamp * 1000) : undefined;
  return { role: 'user', text, time };
}

export async function identityOfDir(dir: string): Promise<string | undefined> {
  try {
    const st = await stat(dir, { bigint: true });
    return st.isDirectory() && st.ino > 0n && st.birthtimeNs > 0n
      ? `${st.dev}:${st.ino}:${st.birthtimeNs}` : undefined;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined;
    throw error;
  }
}

export async function sessionMetaInfo(
  dir: string,
  includeBranchAgents: boolean,
): Promise<{ title: string; branchAgents: ReadonlySet<string> }> {
  for (const path of [join(dir, 'state.json'), join(dir, 'session-meta', 'state.json')]) {
    try {
      const value: unknown = JSON.parse(await readFile(path, 'utf8'));
      if (typeof value !== 'object' || value === null) return { title: '', branchAgents: EMPTY_BRANCH_AGENTS };
      const title = 'title' in value && typeof value.title === 'string' ? value.title : '';
      if (!includeBranchAgents) return { title, branchAgents: EMPTY_BRANCH_AGENTS };
      const branchAgents = new Set<string>();
      if ('agents' in value && typeof value.agents === 'object' && value.agents !== null) {
        for (const [agentId, raw] of Object.entries(value.agents as Record<string, unknown>)) {
          if (typeof raw === 'object' && raw !== null && 'labels' in raw &&
            typeof raw.labels === 'object' && raw.labels !== null &&
            (raw.labels as Record<string, unknown>)['branch'] === 'true') {
            branchAgents.add(agentId);
          }
        }
      }
      return { title, branchAgents };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { title: '', branchAgents: EMPTY_BRANCH_AGENTS };
    }
  }
  return { title: '', branchAgents: EMPTY_BRANCH_AGENTS };
}

export async function wireFiles(dir: string, indexSubagents: boolean): Promise<{ path: string; agentId: string }[]> {
  const files: { path: string; agentId: string }[] = [];
  try { if ((await stat(join(dir, 'wire.jsonl'))).isFile()) files.push({ path: join(dir, 'wire.jsonl'), agentId: 'main' }); } catch {}
  if (!indexSubagents) {
    const candidate = join(dir, 'agents', 'main', 'wire.jsonl');
    try { if ((await stat(candidate)).isFile()) files.push({ path: candidate, agentId: 'main' }); } catch {}
    return files;
  }
  let entries;
  try { entries = await readdir(join(dir, 'agents'), { withFileTypes: true }); } catch { return files; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = join(dir, 'agents', entry.name, 'wire.jsonl');
    try { if ((await stat(candidate)).isFile()) files.push({ path: candidate, agentId: entry.name }); } catch {}
  }
  return files;
}

export async function readTailHash(
  path: string,
  offset: number,
  pinned?: PinnedLogicalRead,
): Promise<{ hash: string; bytesRead: number }> {
  const length = Math.min(4096, offset);
  if (length <= 0) return { hash: createHash('sha1').digest('hex'), bytesRead: 0 };
  if (pinned?.sealed) {
    const buf = await readPinnedRange(pinned, offset - length, length);
    return { hash: createHash('sha1').update(buf).digest('hex'), bytesRead: buf.byteLength };
  }
  const fd = await open(path, 'r');
  try {
    const buf = Buffer.allocUnsafe(length);
    const { bytesRead } = await fd.read(buf, 0, length, offset - length);
    return { hash: createHash('sha1').update(buf.subarray(0, bytesRead)).digest('hex'), bytesRead };
  } finally {
    await fd.close();
  }
}

export function sanitizeMessageText(
  rawText: string,
  agentId: string,
  isBranch: boolean,
  role: 'user' | 'assistant' | 'tool',
): string {
  const limit = (!isBranch && agentId !== 'main') || role === 'tool' ? 4096 : MAX_DOC_TEXT_CHARS;
  return rawText.replace(BINARY, '[binary]').slice(0, limit);
}

export function isRelevantWireLine(line: string): boolean {
  return line.includes(WIRE_EVENT_HINT_APPEND) ||
    line.includes(WIRE_EVENT_HINT_UNDO) ||
    line.includes(WIRE_EVENT_HINT_BRANCH);
}

export function foldWireLine(
  line: string,
  agentId: string,
  isBranch: boolean,
  turnState: { next: number; hasTurn: boolean },
  stepState: MutableStepState,
  onUndo?: (count: number) => void,
  onOpen?: (opener: WireTurnOpener) => void,
): WireLineFoldResult {
  if (!isRelevantWireLine(line)) {
    return { relevant: false, reset: false, turnKind: 'none', undoCount: 0, messages: [] };
  }
  const analysis = analyzeWireLine(line);
  if (
    analysis.turn.kind === 'open' ||
    (analysis.turn.kind === 'ensure' && !turnState.hasTurn) ||
    analysis.turn.kind === 'undo' ||
    analysis.turn.kind === 'reset'
  ) {
    stepState.begins = 0;
    stepState.byUuid = {};
    stepState.byToolCall = {};
  }

  let openedTurn: WireTurnOpener | undefined;
  let undoCount = 0;
  let reset = false;
  if (analysis.turn.kind === 'open') {
    openedTurn = { idx: turnState.next, turn: turnState.next, anchor: analysis.turn.anchor };
    onOpen?.(openedTurn);
    turnState.next += 1;
    turnState.hasTurn = true;
  } else if (analysis.turn.kind === 'ensure' && !turnState.hasTurn) {
    turnState.next += 1;
    turnState.hasTurn = true;
  } else if (analysis.turn.kind === 'undo') {
    undoCount = analysis.turn.count;
    onUndo?.(undoCount);
  } else if (analysis.turn.kind === 'reset') {
    reset = true;
    turnState.next = 0;
    turnState.hasTurn = false;
  }

  if (analysis.step.kind === 'begin') {
    stepState.begins += 1;
    stepState.byUuid[analysis.step.uuid] = analysis.step.ordinal ?? stepState.begins;
  } else if (analysis.step.kind === 'call') {
    const ordinal = stepState.byUuid[analysis.step.uuid];
    if (ordinal !== undefined) stepState.byToolCall[analysis.step.toolCallId] = ordinal;
  }

  const prompt = agentId === 'main' || analysis.messages.length > 0 ? undefined : subagentPrompt(line);
  const rawMessages = prompt === undefined ? analysis.messages : [prompt];
  const messages: ProjectedWireMessage[] = [];
  for (let i = 0; i < rawMessages.length; i += 1) {
    const message = rawMessages[i]!;
    const text = sanitizeMessageText(message.text, agentId, isBranch, message.role);
    if (!text) continue;
    const ordinal = message.stepUuid !== undefined
      ? stepState.byUuid[message.stepUuid]
      : message.toolCallId !== undefined
        ? stepState.byToolCall[message.toolCallId]
        : undefined;
    const turn = turnState.hasTurn ? turnState.next - 1 : undefined;
    messages.push({
      ord: i,
      role: message.role,
      text,
      time: message.time,
      turn,
      stepId: turn !== undefined && ordinal !== undefined ? `t${turn}.${ordinal}` : undefined,
    });
  }

  return {
    relevant: true,
    reset,
    turnKind: analysis.turn.kind,
    undoCount,
    openedTurn,
    messages,
  };
}
