import { basename, sep } from 'node:path';

import { FORKED_FROM_KEY, parseSessionExecutionPhase, parseSessionInterruptedWork, type AgentMeta, type SessionInterruptedWork } from '#/session/sessionMetadata/sessionMetadata';
import {
  AGENT_META_OVERLAY_INDEX_KEY,
  AGENT_META_OVERLAY_MIN_BASE_BYTES,
} from '#/session/sessionMetadata/agentMetaOverlay';
import { readCachedColdSessionMeta } from '#/session/sessionMetadata/coldSessionMetaRead';
import { workspaceRootKey } from '#/_base/utils/workdir-slug';
import { ILogService } from '#/_base/log/log';
import type { TokenUsage } from '#/kosong/contract/usage';
import { usageFactTotalsSchema } from '#/agent/usage/usageFact';
import type { SessionWorktree } from '#/app/git/worktreeModel';
import { SESSION_INDEX_KEY, SESSION_INDEX_SCOPE } from '#/app/workspace/workspaceAlias';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import {
  IFileSystemStorageService,
  isStorageError,
  StorageError,
  StorageErrors,
} from '#/persistence/interface/storage';

import {
  CHILD_SESSION_KIND,
  CHILD_SESSION_KIND_KEY,
  type SessionSummary,
  type SessionUsageSummary,
} from './sessionIndex';
import { isSessionGroupDetached } from './sessionGroup';
import type { SessionSourceFingerprint } from './sessionIndexModel';

const META_SCOPE = 'session-meta';
const META_KEY = 'state.json';
const MTIME_SCAN_CONCURRENCY = 16;
const DEFAULT_MAP_YIELD_EVERY = 64;

function resolveMapYieldEvery(): number {
  const raw = Number(process.env['KIKI_SESSION_INDEX_YIELD_EVERY']);
  if (Number.isInteger(raw) && raw >= 1) return raw;
  return DEFAULT_MAP_YIELD_EVERY;
}

function yieldImmediate(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

export function parseTime(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 0;
}

export function parseTurnOutcome(value: unknown): 'completed' | 'cancelled' | 'failed' | undefined {
  return value === 'completed' || value === 'cancelled' || value === 'failed' ? value : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function parseTokenUsage(value: unknown): TokenUsage | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const inputOther = record['inputOther'];
  const output = record['output'];
  const inputCacheRead = record['inputCacheRead'];
  const inputCacheCreation = record['inputCacheCreation'];
  if (
    typeof inputOther !== 'number' ||
    !Number.isFinite(inputOther) ||
    inputOther < 0 ||
    typeof output !== 'number' ||
    !Number.isFinite(output) ||
    output < 0 ||
    typeof inputCacheRead !== 'number' ||
    !Number.isFinite(inputCacheRead) ||
    inputCacheRead < 0 ||
    typeof inputCacheCreation !== 'number' ||
    !Number.isFinite(inputCacheCreation) ||
    inputCacheCreation < 0
  ) {
    return undefined;
  }
  return { inputOther, output, inputCacheRead, inputCacheCreation };
}

function parseSessionUsageSummary(value: unknown): SessionUsageSummary | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const total = parseTokenUsage(record['total']);
  if (total === undefined) return undefined;
  const wireComplete = record['wireComplete'] === true ? true : undefined;
  const rawByModel = record['byModel'];
  if (rawByModel === null || typeof rawByModel !== 'object' || Array.isArray(rawByModel)) {
    return { total, wireComplete };
  }
  const byModel: Record<string, TokenUsage> = {};
  for (const [model, rawUsage] of Object.entries(rawByModel)) {
    const usage = parseTokenUsage(rawUsage);
    if (usage !== undefined) byModel[model] = usage;
  }
  return {
    total,
    byModel: Object.keys(byModel).length === 0 ? undefined : byModel,
    wireComplete,
    accounting: usageFactTotalsSchema.safeParse(record['accounting']).data,
  };
}

export function recoverCwd(meta: Record<string, unknown>): string | undefined {
  if (typeof meta['cwd'] === 'string' && meta['cwd'].length > 0) return meta['cwd'];
  if (typeof meta['workDir'] === 'string' && meta['workDir'].length > 0) {
    return meta['workDir'];
  }
  const custom = meta['custom'];
  if (custom !== null && typeof custom === 'object' && !Array.isArray(custom)) {
    const fromCustom = (custom as Record<string, unknown>)['cwd'];
    if (typeof fromCustom === 'string' && fromCustom.length > 0) return fromCustom;
  }
  return undefined;
}

/** The single construction path for summaries — field order is fixed so a
 *  stored summary deep-compares equal to a fresh projection of the same
 *  metadata document. */
export function buildSessionSummary(fields: {
  id: string;
  personaId?: string;
  workspaceId: string;
  cwd?: string;
  worktree?: SessionWorktree;
  title?: string;
  lastPrompt?: string;
  delivery?: 'reply' | 'message';
  createdAt: number;
  updatedAt: number;
  activityUpdatedAt?: number;
  executionPhase?: SessionSummary['executionPhase'];
  archived: boolean;
  private?: boolean;
  archivedAt?: number;
  forkedFrom?: string;
  custom?: Record<string, unknown>;
  lastTurnReason?: 'completed' | 'cancelled' | 'failed';
  interruptedWork?: SessionInterruptedWork;
  activeRunBootId?: string;
  usage?: SessionUsageSummary;
  agents?: Readonly<Record<string, AgentMeta>>;
}): SessionSummary {
  const custom =
    fields.forkedFrom !== undefined &&
    fields.forkedFrom.length > 0 &&
    fields.custom?.[FORKED_FROM_KEY] === undefined
      ? { ...fields.custom, [FORKED_FROM_KEY]: { sessionId: fields.forkedFrom } }
      : fields.custom;
  return {
    id: fields.id,
    personaId: nonEmptyString(fields.agents?.['main']?.personaId) ?? nonEmptyString(fields.personaId),
    workspaceId: fields.workspaceId,
    cwd: fields.cwd,
    worktree: fields.worktree,
    title: fields.title,
    lastPrompt: fields.lastPrompt,
    delivery: fields.delivery,
    createdAt: fields.createdAt,
    updatedAt: Math.max(fields.updatedAt, parseTime(fields.activityUpdatedAt)),
    ownUpdatedAt: fields.updatedAt,
    archived: fields.archived,
    private: fields.private,
    archivedAt: fields.archivedAt,
    executionPhase: fields.executionPhase,
    custom,
    lastTurnReason: fields.lastTurnReason,
    interruptedWork: fields.interruptedWork,
    activeRunBootId: fields.activeRunBootId,
    usage: fields.private === true ? undefined : parseSessionUsageSummary(fields.usage),
    executorId: fields.agents?.['main']?.executor,
    negotiated: fields.agents?.['main']?.negotiated,
    allowKikiSubagents: fields.agents?.['main']?.allowKikiSubagents,
    groupId: undefined,
    groupDetached: isSessionGroupDetached(custom) ? true : undefined,
  };
}

export function summaryMatchesChildOf(
  summary: SessionSummary,
  parentId: string | undefined,
): boolean {
  if (parentId === undefined) return true;
  const custom = summary.custom;
  return (
    custom?.['parent_session_id'] === parentId &&
    custom?.[CHILD_SESSION_KIND_KEY] === CHILD_SESSION_KIND
  );
}

/** Deep-enough equality for reconciliation: the projection-relevant fields,
 *  with `custom` compared structurally (both sides are JSON-round-tripped
 *  values built by `buildSessionSummary`, so key order is stable). */
export function summaryEquals(a: SessionSummary, b: SessionSummary): boolean {
  return (
    a.id === b.id &&
    a.personaId === b.personaId &&
    a.workspaceId === b.workspaceId &&
    (a.cwd === undefined || b.cwd === undefined
      ? a.cwd === b.cwd
      : workspaceRootKey(a.cwd) === workspaceRootKey(b.cwd)) &&
    JSON.stringify(a.worktree) === JSON.stringify(b.worktree) &&
    a.title === b.title &&
    a.lastPrompt === b.lastPrompt &&
    a.delivery === b.delivery &&
    a.createdAt === b.createdAt &&
    a.updatedAt === b.updatedAt &&
    a.ownUpdatedAt === b.ownUpdatedAt &&
    a.archived === b.archived &&
    a.private === b.private &&
    a.archivedAt === b.archivedAt &&
    a.executionPhase === b.executionPhase &&
    a.lastTurnReason === b.lastTurnReason &&
    JSON.stringify(a.interruptedWork) === JSON.stringify(b.interruptedWork) &&
    a.activeRunBootId === b.activeRunBootId &&
    JSON.stringify(a.custom) === JSON.stringify(b.custom) &&
    JSON.stringify(a.usage) === JSON.stringify(b.usage) &&
    a.executorId === b.executorId &&
    JSON.stringify(a.negotiated) === JSON.stringify(b.negotiated) &&
    a.allowKikiSubagents === b.allowKikiSubagents &&
    a.groupId === b.groupId &&
    a.groupDetached === b.groupDetached
  );
}

export function listWorkspaceIds(
  storage: IFileSystemStorageService,
  sessionsScope: string,
  log?: ILogService,
): Promise<readonly string[]> {
  return listChildEntries(storage, sessionsScope, log);
}

export function listSessionIds(
  storage: IFileSystemStorageService,
  sessionsScope: string,
  workspaceId: string,
  log?: ILogService,
): Promise<readonly string[]> {
  return listChildEntries(storage, `${sessionsScope}/${workspaceId}`, log);
}

function isNonDirectoryEntry(error: unknown): boolean {
  return (
    error instanceof StorageError &&
    error.code === StorageErrors.codes.STORAGE_IO_FAILED &&
    error.details?.['errno'] === 'ENOTDIR'
  );
}

function warnSkippedEntry(error: unknown, log: ILogService | undefined): void {
  if (log === undefined) return;
  const details = error instanceof StorageError ? error.details : undefined;
  log.warn('session index skips a non-directory entry', { path: details?.['path'] });
}

async function listChildEntries(
  storage: IFileSystemStorageService,
  scope: string,
  log: ILogService | undefined,
): Promise<readonly string[]> {
  try {
    return await storage.list(scope);
  } catch (error) {
    if (!isNonDirectoryEntry(error)) throw error;
    warnSkippedEntry(error, log);
    return [];
  }
}

async function tolerantStat<T>(
  read: () => Promise<T | undefined>,
  path: string,
  log: ILogService | undefined,
): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    if (isNonDirectoryEntry(error)) {
      warnSkippedEntry(error, log);
    } else if (error instanceof StorageError) {
      log?.warn('session index skips unreadable metadata stat', { path, error: String(error) });
    } else {
      throw error;
    }
    return undefined;
  }
}

function warnUnreadableMetadata(log: ILogService | undefined, path: string, error: unknown): void {
  log?.warn('session index skips unreadable metadata', { path, error: String(error) });
}

export type SessionSummaryReadResult =
  | { readonly kind: 'found'; readonly summary: SessionSummary }
  | { readonly kind: 'missing' }
  | { readonly kind: 'error'; readonly error: unknown };

function isSessionDirectoryEntry(sessionId: string): boolean {
  return sessionId !== '' && sessionId !== '.' && sessionId !== '..' && !sessionId.includes('\0') &&
    basename(sessionId) === sessionId && (sep !== '\\' || !/:|[. ]$/.test(sessionId));
}

export async function probeSessionSummaryResult(
  storage: IFileSystemStorageService,
  docs: IAtomicDocumentStore,
  sessionsScope: string,
  workspaceId: string,
  sessionId: string,
  log?: ILogService,
): Promise<SessionSummaryReadResult> {
  if (!isSessionDirectoryEntry(sessionId)) return { kind: 'missing' };
  try {
    if (await storage.mtime(`${sessionsScope}/${workspaceId}`, sessionId) === undefined) return { kind: 'missing' };
  } catch (error) {
    if (isNonDirectoryEntry(error)) {
      warnSkippedEntry(error, log);
      return { kind: 'missing' };
    }
    return { kind: 'error', error };
  }
  return readSessionSummaryResult(docs, sessionsScope, workspaceId, sessionId, log, storage);
}

export async function readSessionSummaryResult(
  docs: IAtomicDocumentStore,
  sessionsScope: string,
  workspaceId: string,
  sessionId: string,
  log?: ILogService,
  storage?: IFileSystemStorageService,
): Promise<SessionSummaryReadResult> {
  if (!isSessionDirectoryEntry(sessionId)) return { kind: 'missing' };
  const metadata = await readSessionMetadataResult(docs, sessionsScope, workspaceId, sessionId, log, storage);
  if (metadata.kind !== 'found') return metadata;
  try {
    return {
      kind: 'found',
      summary: summaryFromMetadata(metadata.meta, workspaceId, sessionId),
    };
  } catch (error) {
    warnUnreadableMetadata(log, metadata.path, error);
    return { kind: 'error', error };
  }
}

function parseSessionWorktree(value: unknown): SessionWorktree | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  return typeof record['worktreeId'] === 'string' && typeof record['branch'] === 'string' &&
    typeof record['sourceRoot'] === 'string' && typeof record['baseRef'] === 'string'
    ? { worktreeId: record['worktreeId'], branch: record['branch'], sourceRoot: record['sourceRoot'], baseRef: record['baseRef'] }
    : undefined;
}

function summaryFromMetadata(
  meta: Record<string, unknown>,
  workspaceId: string,
  sessionId: string,
): SessionSummary {
  const rawCustom = meta['custom'];
  const custom =
    rawCustom !== null && typeof rawCustom === 'object' && !Array.isArray(rawCustom)
      ? (rawCustom as Record<string, unknown>)
      : undefined;
  return buildSessionSummary({
    id: sessionId,
    personaId: nonEmptyString(meta['personaId']) ?? nonEmptyString(meta['persona_id']),
    workspaceId,
    cwd: recoverCwd(meta),
    worktree: parseSessionWorktree(meta['worktree']),
    title: typeof meta['title'] === 'string' ? meta['title'] : undefined,
    lastPrompt: typeof meta['lastPrompt'] === 'string' ? meta['lastPrompt'] : undefined,
    delivery: meta['delivery'] === 'reply' || meta['delivery'] === 'message' ? meta['delivery'] : undefined,
    createdAt: parseTime(meta['createdAt']),
    updatedAt: parseTime(meta['updatedAt']),
    activityUpdatedAt: parseTime(meta['activityUpdatedAt']),
    archived: meta['archived'] === true,
    private: typeof meta['private'] === 'boolean' ? meta['private'] : undefined,
    archivedAt: meta['archivedAt'] === undefined ? undefined : parseTime(meta['archivedAt']),
    executionPhase: parseSessionExecutionPhase(meta['executionPhase']),
    forkedFrom: nonEmptyString(meta['forkedFrom']),
    custom,
    lastTurnReason: parseTurnOutcome(meta['lastTurnReason']),
    interruptedWork: parseSessionInterruptedWork(meta['interruptedWork']),
    activeRunBootId: nonEmptyString(meta['activeRunBootId']),
    usage: parseSessionUsageSummary(meta['usage']),
    agents: meta['agents'] !== null && typeof meta['agents'] === 'object' && !Array.isArray(meta['agents'])
      ? meta['agents'] as Readonly<Record<string, AgentMeta>> : undefined,
  });
}

type SessionMetadataReadResult =
  | { readonly kind: 'found'; readonly meta: Record<string, unknown>; readonly path: string }
  | { readonly kind: 'missing' }
  | { readonly kind: 'error'; readonly error: unknown };

function isPlainMetaObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function resolveRecoveredSessionCwd(
  storage: IFileSystemStorageService,
  workspaceId: string,
  sessionId: string,
): Promise<string | undefined> {
  const catalogBytes = await storage.read('', 'workspaces.json').catch(() => undefined);
  if (catalogBytes !== undefined && catalogBytes.byteLength > 0) {
    try {
      const parsed = JSON.parse(new TextDecoder().decode(catalogBytes)) as {
        workspaces?: Record<string, { root?: unknown }>;
      };
      const root = parsed?.workspaces?.[workspaceId]?.root;
      if (typeof root === 'string' && root.length > 0) return root;
    } catch {}
  }
  const indexBytes = await storage.read(SESSION_INDEX_SCOPE, SESSION_INDEX_KEY).catch(() => undefined);
  if (indexBytes !== undefined && indexBytes.byteLength > 0) {
    const lines = new TextDecoder().decode(indexBytes).split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]?.trim();
      if (!line) continue;
      try {
        const entry = JSON.parse(line) as { session_id?: unknown; id?: unknown; work_dir?: unknown; cwd?: unknown };
        if (entry.session_id === sessionId || entry.id === sessionId) {
          if (typeof entry.work_dir === 'string' && entry.work_dir.length > 0) return entry.work_dir;
          if (typeof entry.cwd === 'string' && entry.cwd.length > 0) return entry.cwd;
        }
      } catch {}
    }
  }
  return undefined;
}

async function tryRecoverSessionMetaFromWire(
  storage: IFileSystemStorageService,
  base: string,
  workspaceId: string,
  sessionId: string,
  log?: ILogService,
): Promise<Record<string, unknown> | undefined> {
  const mainWireScope = `${base}/agents/main`;
  const wireMtime = await storage.mtime(mainWireScope, 'wire.jsonl').catch(() => undefined);
  if (wireMtime === undefined) return undefined;
  let createdAt = wireMtime > 0 ? wireMtime : Date.now();
  let headText = '';
  try {
    for await (const chunk of storage.readStream(mainWireScope, 'wire.jsonl', { start: 0, end: 4096 })) {
      headText += new TextDecoder().decode(chunk);
      if (headText.includes('\n') || headText.length >= 4096) break;
    }
  } catch {}
  if (headText.length > 0) {
    const firstLine = headText.split('\n', 1)[0]?.trim();
    if (firstLine) {
      try {
        const parsed = JSON.parse(firstLine) as { type?: unknown; created_at?: unknown; time?: unknown };
        if (parsed.type === 'metadata') {
          const ts = parseTime(parsed.created_at ?? parsed.time);
          if (ts > 0) createdAt = ts;
        }
      } catch {}
    }
  }
  const updatedAt = Math.max(createdAt, wireMtime > 0 ? wireMtime : createdAt);
  const cwd = await resolveRecoveredSessionCwd(storage, workspaceId, sessionId);
  log?.warn('session index is using a private wire-only summary for missing or damaged state.json', { path: `${base}/${META_KEY}` });
  return {
    version: 2,
    id: sessionId,
    ...(cwd !== undefined ? { cwd } : {}),
    createdAt,
    updatedAt,
    private: true,
    archived: true,
    agents: {
      main: {
        type: 'main',
        createdAt,
      },
    },
  };
}

/** Marker file placed inside a target session directory while fork/promotion staging is in progress. */
export const SESSION_STAGING_MARKER_KEY = '.staging';

export async function readSessionMetadataResult(
  docs: IAtomicDocumentStore,
  sessionsScope: string,
  workspaceId: string,
  sessionId: string,
  log?: ILogService,
  storage?: IFileSystemStorageService,
): Promise<SessionMetadataReadResult> {
  const base = `${sessionsScope}/${workspaceId}/${sessionId}`;
  if (storage !== undefined && typeof storage.size === 'function' && (await storage.size(base, SESSION_STAGING_MARKER_KEY)) !== undefined) {
    return { kind: 'missing' };
  }
  const directPath = `${base}/${META_KEY}`;
  let current: unknown;
  try {
    current = storage !== undefined
      ? (await readCachedColdSessionMeta(storage, docs, base)) as unknown
      : await docs.get<unknown>(base, META_KEY);
  } catch (error) {
    if (storage !== undefined && isStorageError(error, StorageErrors.codes.STORAGE_DECODE_FAILED)) {
      const recovered = await tryRecoverSessionMetaFromWire(storage, base, workspaceId, sessionId, log);
      if (recovered !== undefined) return { kind: 'found', meta: recovered, path: directPath };
    }
    warnUnreadableMetadata(log, directPath, error);
    return { kind: 'error', error };
  }
  if (current !== undefined) {
    if (isPlainMetaObject(current)) return { kind: 'found', meta: current, path: directPath };
    if (storage !== undefined) {
      const recovered = await tryRecoverSessionMetaFromWire(storage, base, workspaceId, sessionId, log);
      if (recovered !== undefined) return { kind: 'found', meta: recovered, path: directPath };
    }
    const shapeError = new StorageError(StorageErrors.codes.STORAGE_DECODE_FAILED, 'Invalid session metadata payload', {
      details: { path: directPath },
    });
    warnUnreadableMetadata(log, directPath, shapeError);
    return { kind: 'error', error: shapeError };
  }
  const legacyScope = `${base}/${META_SCOPE}`;
  const legacyPath = `${legacyScope}/${META_KEY}`;
  try {
    const legacy = await docs.get<unknown>(legacyScope, META_KEY);
    if (legacy !== undefined) {
      if (isPlainMetaObject(legacy)) return { kind: 'found', meta: legacy, path: legacyPath };
      const shapeError = new StorageError(StorageErrors.codes.STORAGE_DECODE_FAILED, 'Invalid session metadata payload', {
        details: { path: legacyPath },
      });
      warnUnreadableMetadata(log, legacyPath, shapeError);
      return { kind: 'error', error: shapeError };
    }
  } catch (error) {
    warnUnreadableMetadata(log, legacyPath, error);
    return { kind: 'error', error };
  }
  if (storage !== undefined) {
    const recovered = await tryRecoverSessionMetaFromWire(storage, base, workspaceId, sessionId, log);
    if (recovered !== undefined) return { kind: 'found', meta: recovered, path: directPath };
  }
  return { kind: 'missing' };
}

/** Bounded-concurrency map: resolves every item through `fn`, dropping
 *  `undefined` results, with at most `concurrency` calls in flight. */
export async function mapBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R | undefined>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const workerCount = Math.min(Math.max(1, Math.trunc(concurrency)), items.length);
  const yieldEvery = resolveMapYieldEvery();
  const settled = Array.from<R | undefined>({ length: items.length });
  let cursor = 0;
  let completed = 0;
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      for (;;) {
        const index = cursor;
        cursor += 1;
        if (index >= items.length) return;
        settled[index] = await fn(items[index]!);
        completed += 1;
        if (completed % yieldEvery === 0) {
          await yieldImmediate();
        }
      }
    }),
  );
  const out: R[] = [];
  for (const value of settled) {
    if (value !== undefined) out.push(value);
  }
  return out;
}

export async function sessionStateFingerprint(
  storage: IFileSystemStorageService,
  sessionsScope: string,
  workspaceId: string,
  sessionId: string,
  log?: ILogService,
): Promise<SessionSourceFingerprint> {
  const base = `${sessionsScope}/${workspaceId}/${sessionId}`;
  const nestedScope = `${base}/${META_SCOPE}`;
  if (storage.statMeta !== undefined) {
    const readMeta = storage.statMeta.bind(storage);
    const [directMeta, nestedMeta] = await Promise.all([
      tolerantStat(() => readMeta(base, META_KEY), `${base}/${META_KEY}`, log),
      tolerantStat(() => readMeta(nestedScope, META_KEY), `${nestedScope}/${META_KEY}`, log),
    ]);
    const overlayMeta =
      directMeta !== undefined && directMeta.size >= AGENT_META_OVERLAY_MIN_BASE_BYTES
        ? await tolerantStat(
            () => readMeta(base, AGENT_META_OVERLAY_INDEX_KEY),
            `${base}/${AGENT_META_OVERLAY_INDEX_KEY}`,
            log,
          )
        : undefined;
    return {
      directMtimeMs: directMeta?.mtimeMs ?? 0,
      directSize: directMeta?.size ?? 0,
      nestedMtimeMs: nestedMeta?.mtimeMs ?? 0,
      nestedSize: nestedMeta?.size ?? 0,
      overlayMtimeMs: overlayMeta?.mtimeMs ?? 0,
      overlaySize: overlayMeta?.size ?? 0,
    };
  }
  const [directMtimeMs, directSize, nestedMtimeMs, nestedSize] = await Promise.all([
    tolerantStat(() => storage.mtime(base, META_KEY), `${base}/${META_KEY}`, log),
    tolerantStat(() => storage.size(base, META_KEY), `${base}/${META_KEY}`, log),
    tolerantStat(() => storage.mtime(nestedScope, META_KEY), `${nestedScope}/${META_KEY}`, log),
    tolerantStat(() => storage.size(nestedScope, META_KEY), `${nestedScope}/${META_KEY}`, log),
  ]);
  let overlayMtimeMs = 0;
  let overlaySize = 0;
  if ((directSize ?? 0) >= AGENT_META_OVERLAY_MIN_BASE_BYTES) {
    const [mtime, size] = await Promise.all([
      tolerantStat(() => storage.mtime(base, AGENT_META_OVERLAY_INDEX_KEY), `${base}/${AGENT_META_OVERLAY_INDEX_KEY}`, log),
      tolerantStat(() => storage.size(base, AGENT_META_OVERLAY_INDEX_KEY), `${base}/${AGENT_META_OVERLAY_INDEX_KEY}`, log),
    ]);
    overlayMtimeMs = mtime ?? 0;
    overlaySize = size ?? 0;
  }
  return {
    directMtimeMs: directMtimeMs ?? 0,
    directSize: directSize ?? 0,
    nestedMtimeMs: nestedMtimeMs ?? 0,
    nestedSize: nestedSize ?? 0,
    overlayMtimeMs,
    overlaySize,
  };
}

export async function sessionStateMaxMtime(
  storage: IFileSystemStorageService,
  sessionsScope: string,
  workspaceId: string,
  sessionId: string,
  log?: ILogService,
): Promise<number> {
  const fingerprint = await sessionStateFingerprint(
    storage,
    sessionsScope,
    workspaceId,
    sessionId,
    log,
  );
  return Math.max(fingerprint.directMtimeMs, fingerprint.nestedMtimeMs, fingerprint.overlayMtimeMs ?? 0);
}

export async function scanSessionsMaxMtime(
  storage: IFileSystemStorageService,
  sessionsScope: string,
  log?: ILogService,
): Promise<number> {
  let max = (await storage.mtime(SESSION_INDEX_SCOPE, SESSION_INDEX_KEY)) ?? 0;

  for (const workspaceId of await listWorkspaceIds(storage, sessionsScope, log)) {
    const sessionIds = await listSessionIds(storage, sessionsScope, workspaceId, log);
    const mtimes = await mapBounded(sessionIds, MTIME_SCAN_CONCURRENCY, (sessionId) =>
      sessionStateMaxMtime(storage, sessionsScope, workspaceId, sessionId, log),
    );
    for (const mtime of mtimes) {
      if (mtime > max) max = mtime;
    }
  }

  return max;
}
