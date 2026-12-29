import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { FileStorageService } from '@kiki/agent-core-v2/persistence/backends/node-fs/fileStorageService';
import { openPinnedLogicalRead, type PinnedLogicalRead } from '@kiki/agent-core-v2/persistence/coldSegmentLog';
import { wireFileAddress } from '@kiki/agent-core-v2/persistence/logicalWireFile';
import type {
  TantivyDocInput,
  TantivyIndexHandle,
  TantivySearchHit,
  TantivySearchRequest,
} from '@kiki/tantivy-native';

import type { GlobalSearchIncomplete } from '../contract';
import type { MessageDoc, StepTrackerState, TitleDoc } from '../docs';
import {
  boundaryOf,
  decodePageToken,
  encodePageToken,
  type MatchedRow,
  type NormalizedQuery,
  type SearchBudgets,
  type SortBoundary,
} from '../match';
import type { SearchIndexResult, SearchSessionInput, SearchSyncStatus } from '../searchHost';
import {
  DEFAULT_WIRE_CHUNK_BYTES,
  EMPTY_BRANCH_AGENTS,
  EMPTY_STEP,
  foldWireLine,
  identityOfDir,
  MAX_WIRE_LINE_BYTES,
  QUARANTINE_STRIKES,
  readTailHash,
  sessionMetaInfo,
  toSafeInt,
  wireFiles,
  type MutableStepState,
  type WireTurnOpener,
} from '../sourceScan';
import { beforeDeadline, DEFAULT_SEARCH_BUDGETS, queryBudget, type SqliteQueryBudget } from '../sqlite/queryBudget';
import { requireTantivyNative } from './loader';

const MANIFEST_VERSION = 2;
const CHUNK = DEFAULT_WIRE_CHUNK_BYTES;
const MAX_LINE = MAX_WIRE_LINE_BYTES;
const UPSERT_BATCH_DOCS = 500;
const UPSERT_BATCH_BYTES = 4 << 20;
const COMMIT_BATCH_DOCS = 4_000;
const COMMIT_BATCH_BYTES = 16 << 20;

interface SessionManifestEntry {
  workspaceId: string;
  title: string;
  dir: string;
  identity: string;
  updatedAt: number;
  hasTitleDoc: boolean;
}

interface FileManifestEntry {
  sessionId: string;
  agentId: string;
  path: string;
  ino: string;
  size: number;
  mtimeMs: number;
  offset: number;
  tailHash: string | null;
  turnNext: number;
  turnHas: boolean;
  turnOpeners: WireTurnOpener[];
  stepState: StepTrackerState;
  policy: 'full' | 'skip' | 'quarantined';
  docCount: number;
}

interface FileFailureEntry {
  strikes: number;
  error: string;
}

interface TantivyManifest {
  version: number;
  generation: number;
  cursorGeneration: number;
  sessions: Record<string, SessionManifestEntry>;
  files: Record<string, FileManifestEntry>;
  fileFailures: Record<string, FileFailureEntry>;
}

interface ManifestMetaRow {
  readonly version: number;
  readonly published_generation: number;
  readonly cursor_generation: number;
  readonly pending_generation: number | null;
  readonly pending_cursor_generation: number | null;
}

interface PendingDeltaEntry {
  readonly kind:
    | 'clear_all'
    | 'session_upsert'
    | 'session_delete'
    | 'file_upsert'
    | 'file_delete'
    | 'failure_upsert'
    | 'failure_delete';
  readonly key: string;
  readonly payload: string | null;
}

class FlushPersistError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'FlushPersistError';
  }
}

export type TantivySearchResult = SearchIndexResult;

export interface TantivyIndexOptions {
  readonly indexSubagents?: boolean;
  readonly writerHeapBytes?: number;
  readonly writerThreads?: number;
  readonly mergeThreads?: number;
  readonly isStopped?: () => boolean;
  readonly afterBatch?: () => Promise<void> | void;
  readonly sourceIdentity?: (dir: string) => Promise<string | undefined>;
}

function createEmptyManifest(): TantivyManifest {
  return { version: MANIFEST_VERSION, generation: 0, cursorGeneration: 0, sessions: {}, files: {}, fileFailures: {} };
}

function titleDocId(sessionId: string): string {
  return `\0title\\${sessionId}`;
}

function messageDocId(
  sessionId: string,
  agentId: string,
  sessionDir: string,
  filePath: string,
  lineOffset: number,
  ord: number,
): string {
  const source = filePath === join(sessionDir, 'wire.jsonl') ? 'root' : 'agents';
  return `${sessionId}/${agentId}/${source}:${lineOffset}:${ord}`;
}

function isLockBusyError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /^LOCK_BUSY:|LockBusy|Failed to acquire Lockfile/i.test(text);
}

function isSchemaUpgradeError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return text.includes('SCHEMA_UPGRADE_REQUIRED:');
}

function parseCommitGeneration(payload: string | null): number | undefined {
  if (payload === null || payload.length === 0) return undefined;
  const value = Number(payload);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function parseJsonSafe<T>(raw: string, fallback: T): T {
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

class ManifestStore {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(path: string, readonly readOnly: boolean) {
    this.db = readOnly ? new DatabaseSync(path, { readOnly: true }) : new DatabaseSync(path);
    this.db.exec('PRAGMA busy_timeout=500');
    if (!readOnly) {
      this.db.exec('PRAGMA journal_mode=WAL');
      this.db.exec('PRAGMA synchronous=NORMAL');
      this.db.exec(
        'CREATE TABLE IF NOT EXISTS manifest_meta (' +
        'id INTEGER PRIMARY KEY CHECK (id = 1), ' +
        'version INTEGER NOT NULL, ' +
        'published_generation INTEGER NOT NULL, ' +
        'cursor_generation INTEGER NOT NULL, ' +
        'pending_generation INTEGER, ' +
        'pending_cursor_generation INTEGER' +
        ')',
      );
      this.db.exec(
        'CREATE TABLE IF NOT EXISTS manifest_sessions (' +
        'session_id TEXT PRIMARY KEY, ' +
        'workspace_id TEXT NOT NULL, ' +
        'title TEXT NOT NULL, ' +
        'dir TEXT NOT NULL, ' +
        'identity TEXT NOT NULL, ' +
        'updated_at INTEGER NOT NULL, ' +
        'has_title_doc INTEGER NOT NULL' +
        ')',
      );
      this.db.exec(
        'CREATE TABLE IF NOT EXISTS manifest_files (' +
        'path TEXT PRIMARY KEY, ' +
        'session_id TEXT NOT NULL, ' +
        'agent_id TEXT NOT NULL, ' +
        'ino TEXT NOT NULL, ' +
        'size INTEGER NOT NULL, ' +
        'mtime_ms REAL NOT NULL, ' +
        'offset INTEGER NOT NULL, ' +
        'tail_hash TEXT, ' +
        'turn_next INTEGER NOT NULL, ' +
        'turn_has INTEGER NOT NULL, ' +
        'turn_openers TEXT NOT NULL, ' +
        'step_state TEXT NOT NULL, ' +
        'policy TEXT NOT NULL, ' +
        'doc_count INTEGER NOT NULL' +
        ')',
      );
      this.db.exec(
        'CREATE TABLE IF NOT EXISTS manifest_file_failures (' +
        'path TEXT PRIMARY KEY, ' +
        'strikes INTEGER NOT NULL, ' +
        'error TEXT NOT NULL' +
        ')',
      );
      this.db.exec(
        'CREATE TABLE IF NOT EXISTS manifest_pending_deltas (' +
        'generation INTEGER NOT NULL, ' +
        'seq INTEGER PRIMARY KEY AUTOINCREMENT, ' +
        'kind TEXT NOT NULL, ' +
        'key TEXT NOT NULL, ' +
        'payload TEXT' +
        ')',
      );
    }
  }

  readMeta(): ManifestMetaRow | undefined {
    try {
      const row = this.db.prepare(
        'SELECT version, published_generation, cursor_generation, pending_generation, pending_cursor_generation ' +
        'FROM manifest_meta WHERE id = 1',
      ).get() as ManifestMetaRow | undefined;
      if (row === undefined || row.version !== MANIFEST_VERSION) return undefined;
      return row;
    } catch {
      return undefined;
    }
  }

  loadPublished(): TantivyManifest | undefined {
    const meta = this.readMeta();
    if (meta === undefined) return undefined;
    const manifest: TantivyManifest = {
      version: MANIFEST_VERSION,
      generation: meta.published_generation,
      cursorGeneration: meta.cursor_generation,
      sessions: {},
      files: {},
      fileFailures: {},
    };
    const sessions = this.db.prepare(
      'SELECT session_id, workspace_id, title, dir, identity, updated_at, has_title_doc FROM manifest_sessions',
    ).all() as Array<{
      session_id: string; workspace_id: string; title: string; dir: string;
      identity: string; updated_at: number; has_title_doc: number;
    }>;
    for (const row of sessions) {
      manifest.sessions[row.session_id] = {
        workspaceId: row.workspace_id,
        title: row.title,
        dir: row.dir,
        identity: row.identity,
        updatedAt: row.updated_at,
        hasTitleDoc: row.has_title_doc !== 0,
      };
    }
    const files = this.db.prepare(
      'SELECT path, session_id, agent_id, ino, size, mtime_ms, offset, tail_hash, turn_next, turn_has, ' +
      'turn_openers, step_state, policy, doc_count FROM manifest_files',
    ).all() as Array<{
      path: string; session_id: string; agent_id: string; ino: string; size: number; mtime_ms: number;
      offset: number; tail_hash: string | null; turn_next: number; turn_has: number;
      turn_openers: string; step_state: string; policy: 'full' | 'skip' | 'quarantined'; doc_count: number;
    }>;
    for (const row of files) {
      manifest.files[row.path] = {
        sessionId: row.session_id,
        agentId: row.agent_id,
        path: row.path,
        ino: row.ino,
        size: row.size,
        mtimeMs: row.mtime_ms,
        offset: row.offset,
        tailHash: row.tail_hash,
        turnNext: row.turn_next,
        turnHas: row.turn_has !== 0,
        turnOpeners: parseJsonSafe<WireTurnOpener[]>(row.turn_openers, []),
        stepState: parseJsonSafe(row.step_state, EMPTY_STEP),
        policy: row.policy,
        docCount: row.doc_count,
      };
    }
    const failures = this.db.prepare(
      'SELECT path, strikes, error FROM manifest_file_failures',
    ).all() as Array<{ path: string; strikes: number; error: string }>;
    for (const row of failures) {
      manifest.fileFailures[row.path] = { strikes: row.strikes, error: row.error };
    }
    return manifest;
  }

  loadWithPending(pendingGeneration: number): TantivyManifest | undefined {
    const manifest = this.loadPublished();
    if (manifest === undefined) return undefined;
    const meta = this.readMeta();
    if (meta === undefined || meta.pending_generation !== pendingGeneration) return undefined;
    const rawDeltas = this.db.prepare(
      'SELECT kind, key, payload FROM manifest_pending_deltas WHERE generation = ? ORDER BY seq ASC',
    ).all(pendingGeneration);
    const deltas: PendingDeltaEntry[] = rawDeltas.map((row) => ({
      kind: String(row['kind']) as PendingDeltaEntry['kind'],
      key: String(row['key']),
      payload: row['payload'] === null || row['payload'] === undefined ? null : String(row['payload']),
    }));
    for (const delta of deltas) {
      if (delta.kind === 'clear_all') {
        manifest.sessions = {};
        manifest.files = {};
        manifest.fileFailures = {};
      } else if (delta.kind === 'session_upsert' && delta.payload !== null) {
        manifest.sessions[delta.key] = JSON.parse(delta.payload) as SessionManifestEntry;
      } else if (delta.kind === 'session_delete') {
        delete manifest.sessions[delta.key];
      } else if (delta.kind === 'file_upsert' && delta.payload !== null) {
        manifest.files[delta.key] = JSON.parse(delta.payload) as FileManifestEntry;
      } else if (delta.kind === 'file_delete') {
        delete manifest.files[delta.key];
      } else if (delta.kind === 'failure_upsert' && delta.payload !== null) {
        manifest.fileFailures[delta.key] = JSON.parse(delta.payload) as FileFailureEntry;
      } else if (delta.kind === 'failure_delete') {
        delete manifest.fileFailures[delta.key];
      }
    }
    manifest.generation = pendingGeneration;
    manifest.cursorGeneration = meta.pending_cursor_generation ?? manifest.cursorGeneration;
    return manifest;
  }

  resetPublished(generation: number, cursorGeneration: number): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec('DELETE FROM manifest_sessions');
      this.db.exec('DELETE FROM manifest_files');
      this.db.exec('DELETE FROM manifest_file_failures');
      this.db.exec('DELETE FROM manifest_pending_deltas');
      this.db.prepare(
        'INSERT INTO manifest_meta(id, version, published_generation, cursor_generation, pending_generation, pending_cursor_generation) ' +
        'VALUES(1, ?, ?, ?, NULL, NULL) ' +
        'ON CONFLICT(id) DO UPDATE SET ' +
        'version = excluded.version, ' +
        'published_generation = excluded.published_generation, ' +
        'cursor_generation = excluded.cursor_generation, ' +
        'pending_generation = NULL, ' +
        'pending_cursor_generation = NULL',
      ).run(MANIFEST_VERSION, generation, cursorGeneration);
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  stagePending(generation: number, cursorGeneration: number, deltas: readonly PendingDeltaEntry[]): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.readMeta();
      if (existing === undefined) {
        this.db.prepare(
          'INSERT INTO manifest_meta(id, version, published_generation, cursor_generation, pending_generation, pending_cursor_generation) ' +
          'VALUES(1, ?, 0, 0, ?, ?)',
        ).run(MANIFEST_VERSION, generation, cursorGeneration);
      } else {
        this.db.prepare(
          'UPDATE manifest_meta SET pending_generation = ?, pending_cursor_generation = ? WHERE id = 1',
        ).run(generation, cursorGeneration);
      }
      this.db.exec('DELETE FROM manifest_pending_deltas');
      const insertDelta = this.db.prepare(
        'INSERT INTO manifest_pending_deltas(generation, kind, key, payload) VALUES(?, ?, ?, ?)',
      );
      for (const delta of deltas) {
        insertDelta.run(generation, delta.kind, delta.key, delta.payload);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  promotePending(generation: number): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const meta = this.readMeta();
      if (meta === undefined || meta.pending_generation !== generation) {
        this.db.exec('ROLLBACK');
        return;
      }
      const rawDeltas = this.db.prepare(
        'SELECT kind, key, payload FROM manifest_pending_deltas WHERE generation = ? ORDER BY seq ASC',
      ).all(generation);
      const deltas: PendingDeltaEntry[] = rawDeltas.map((row) => ({
        kind: String(row['kind']) as PendingDeltaEntry['kind'],
        key: String(row['key']),
        payload: row['payload'] === null || row['payload'] === undefined ? null : String(row['payload']),
      }));
      const upsertSession = this.db.prepare(
        'INSERT INTO manifest_sessions(session_id, workspace_id, title, dir, identity, updated_at, has_title_doc) ' +
        'VALUES(?, ?, ?, ?, ?, ?, ?) ' +
        'ON CONFLICT(session_id) DO UPDATE SET ' +
        'workspace_id = excluded.workspace_id, title = excluded.title, dir = excluded.dir, ' +
        'identity = excluded.identity, updated_at = excluded.updated_at, has_title_doc = excluded.has_title_doc',
      );
      const deleteSession = this.db.prepare('DELETE FROM manifest_sessions WHERE session_id = ?');
      const upsertFile = this.db.prepare(
        'INSERT INTO manifest_files(path, session_id, agent_id, ino, size, mtime_ms, offset, tail_hash, ' +
        'turn_next, turn_has, turn_openers, step_state, policy, doc_count) ' +
        'VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
        'ON CONFLICT(path) DO UPDATE SET ' +
        'session_id = excluded.session_id, agent_id = excluded.agent_id, ino = excluded.ino, ' +
        'size = excluded.size, mtime_ms = excluded.mtime_ms, offset = excluded.offset, ' +
        'tail_hash = excluded.tail_hash, turn_next = excluded.turn_next, turn_has = excluded.turn_has, ' +
        'turn_openers = excluded.turn_openers, step_state = excluded.step_state, policy = excluded.policy, ' +
        'doc_count = excluded.doc_count',
      );
      const deleteFile = this.db.prepare('DELETE FROM manifest_files WHERE path = ?');
      const upsertFailure = this.db.prepare(
        'INSERT INTO manifest_file_failures(path, strikes, error) VALUES(?, ?, ?) ' +
        'ON CONFLICT(path) DO UPDATE SET strikes = excluded.strikes, error = excluded.error',
      );
      const deleteFailure = this.db.prepare('DELETE FROM manifest_file_failures WHERE path = ?');

      for (const delta of deltas) {
        if (delta.kind === 'clear_all') {
          this.db.exec('DELETE FROM manifest_sessions');
          this.db.exec('DELETE FROM manifest_files');
          this.db.exec('DELETE FROM manifest_file_failures');
        } else if (delta.kind === 'session_upsert' && delta.payload !== null) {
          const s = JSON.parse(delta.payload) as SessionManifestEntry;
          upsertSession.run(delta.key, s.workspaceId, s.title, s.dir, s.identity, s.updatedAt, s.hasTitleDoc ? 1 : 0);
        } else if (delta.kind === 'session_delete') {
          deleteSession.run(delta.key);
        } else if (delta.kind === 'file_upsert' && delta.payload !== null) {
          const f = JSON.parse(delta.payload) as FileManifestEntry;
          upsertFile.run(
            f.path, f.sessionId, f.agentId, f.ino, f.size, f.mtimeMs, f.offset, f.tailHash,
            f.turnNext, f.turnHas ? 1 : 0, JSON.stringify(f.turnOpeners), JSON.stringify(f.stepState),
            f.policy, f.docCount,
          );
        } else if (delta.kind === 'file_delete') {
          deleteFile.run(delta.key);
        } else if (delta.kind === 'failure_upsert' && delta.payload !== null) {
          const fail = JSON.parse(delta.payload) as FileFailureEntry;
          upsertFailure.run(delta.key, fail.strikes, fail.error);
        } else if (delta.kind === 'failure_delete') {
          deleteFailure.run(delta.key);
        }
      }
      this.db.prepare(
        'UPDATE manifest_meta SET ' +
        'published_generation = ?, ' +
        'cursor_generation = COALESCE(pending_cursor_generation, cursor_generation), ' +
        'pending_generation = NULL, ' +
        'pending_cursor_generation = NULL ' +
        'WHERE id = 1',
      ).run(generation);
      this.db.exec('DELETE FROM manifest_pending_deltas');
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  clearPending(): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(
        'UPDATE manifest_meta SET pending_generation = NULL, pending_cursor_generation = NULL WHERE id = 1',
      ).run();
      this.db.exec('DELETE FROM manifest_pending_deltas');
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.db.close(); } catch {}
  }
}

function toMatchedRow(hit: TantivySearchHit, liveSessionTitle?: string): MatchedRow {
  const sessionTitle = liveSessionTitle ?? hit.sessionTitle;
  const value: MessageDoc | TitleDoc = hit.role === 'title'
    ? {
        kind: 'title',
        sessionId: hit.sessionId,
        workspaceId: hit.workspaceId,
        sessionTitle,
        sessionIdentity: hit.sessionIdentity,
        agentId: '',
        role: 'title',
        text: liveSessionTitle !== undefined && liveSessionTitle.length > 0 ? liveSessionTitle : hit.text,
        time: hit.time,
      }
    : {
        kind: 'message',
        sessionId: hit.sessionId,
        workspaceId: hit.workspaceId,
        sessionTitle,
        sessionIdentity: hit.sessionIdentity,
        agentId: hit.agentId,
        role: hit.role,
        text: hit.text,
        time: hit.time,
        turn: hit.turn,
        stepId: hit.stepId,
      };
  return {
    key: hit.docId,
    value,
    score: hit.score,
    anchor: hit.anchor,
  };
}

async function reconcileStoreWithHandle(
  handle: TantivyIndexHandle,
  manifestStore: ManifestStore | undefined,
  readOnly: boolean,
): Promise<{ manifest: TantivyManifest; storeBytes: number; numDocs: number }> {
  const stats = await handle.stats();
  const tantivyGen = parseCommitGeneration(await handle.commitPayload());
  const meta = manifestStore?.readMeta();
  let manifest: TantivyManifest | undefined;

  if (meta !== undefined) {
    if (meta.pending_generation !== null && tantivyGen === meta.pending_generation) {
      if (!readOnly) {
        manifestStore?.promotePending(meta.pending_generation);
        manifest = manifestStore?.loadPublished();
      } else {
        manifest = manifestStore?.loadWithPending(meta.pending_generation);
      }
    } else if (
      tantivyGen === meta.published_generation ||
      (tantivyGen === undefined && stats.numDocs === 0 && meta.published_generation === 0)
    ) {
      manifest = manifestStore?.loadPublished();
      if (!readOnly && meta.pending_generation !== null) {
        manifestStore?.clearPending();
      }
    }
  }

  if (manifest === undefined) {
    manifest = createEmptyManifest();
    if (!readOnly) {
      if (stats.numDocs > 0 || tantivyGen !== undefined) {
        await handle.clearAll('0');
      }
      manifestStore?.resetPublished(0, 0);
    }
  }

  const freshStats = !readOnly && manifest.generation === 0 && stats.numDocs > 0 ? await handle.stats() : stats;
  return { manifest, storeBytes: freshStats.storeBytes, numDocs: freshStats.numDocs };
}

export class TantivySearchIndex {
  private readonly bootSalt: string;
  private readonly manifestDbPath: string;
  private manifestStore?: ManifestStore;
  private readonly indexSubagents: boolean;
  private manifest: TantivyManifest;
  private _readOnly: boolean;
  private dirty = false;
  private clearedAll = false;
  private readonly dirtySessions = new Set<string>();
  private readonly deletedSessions = new Set<string>();
  private readonly dirtyFiles = new Set<string>();
  private readonly deletedFiles = new Set<string>();
  private readonly dirtyFailures = new Set<string>();
  private readonly deletedFailures = new Set<string>();
  private pendingBatch: TantivyDocInput[] = [];
  private pendingBatchBytes = 0;
  private uncommittedDocs = 0;
  private uncommittedBytes = 0;
  private readBytes = 0;
  private readonly readFiles = new Set<string>();
  private storeBytes = 0;
  private liveDocCount = 0;
  private closed = false;
  private lastFileError?: string;

  private constructor(
    readonly dir: string,
    private readonly handle: TantivyIndexHandle,
    readOnly: boolean,
    manifest: TantivyManifest,
    manifestStore: ManifestStore | undefined,
    private readonly options: TantivyIndexOptions,
    bootSalt: string,
  ) {
    this.manifestDbPath = join(dir, 'manifest.sqlite');
    this.manifestStore = manifestStore;
    this.indexSubagents = options.indexSubagents ?? false;
    this.manifest = manifest;
    this._readOnly = readOnly;
    this.bootSalt = bootSalt;
  }

  get readOnly(): boolean {
    return this._readOnly;
  }

  static async open(dir: string, options: TantivyIndexOptions = {}): Promise<TantivySearchIndex> {
    const tantivy = requireTantivyNative();
    await mkdir(dir, { recursive: true });
    const tantivyDir = join(dir, 'tantivy');
    const manifestDbPath = join(dir, 'manifest.sqlite');
    let readOnly = false;
    let handle: TantivyIndexHandle;
    const openOpts = {
      writerHeapBytes: options.writerHeapBytes,
      writerThreads: options.writerThreads,
      mergeThreads: options.mergeThreads,
    };
    try {
      handle = await tantivy.openIndex(tantivyDir, { ...openOpts, readOnly: false });
    } catch (error) {
      if (isSchemaUpgradeError(error)) {
        await rm(tantivyDir, { recursive: true, force: true });
        for (const ext of ['', '-wal', '-shm']) {
          await rm(`${manifestDbPath}${ext}`, { force: true });
        }
        handle = await tantivy.openIndex(tantivyDir, { ...openOpts, readOnly: false });
      } else if (isLockBusyError(error)) {
        readOnly = true;
        handle = await tantivy.openIndex(tantivyDir, { ...openOpts, readOnly: true });
      } else {
        throw error;
      }
    }
    let manifestStore: ManifestStore | undefined;
    try {
      if (!readOnly || existsSync(manifestDbPath)) {
        manifestStore = new ManifestStore(manifestDbPath, readOnly);
      }
      const reconciled = await reconcileStoreWithHandle(handle, manifestStore, readOnly);
      const instance = new TantivySearchIndex(
        dir, handle, readOnly, reconciled.manifest, manifestStore, options, randomUUID(),
      );
      instance.storeBytes = reconciled.storeBytes;
      instance.liveDocCount = reconciled.numDocs;
      return instance;
    } catch (error) {
      manifestStore?.close();
      await handle.close().catch(() => {});
      throw error;
    }
  }

  async tryAcquireWriter(): Promise<boolean> {
    if (this.closed) return false;
    if (!this._readOnly) return true;
    const acquired = await this.handle.acquireWriter();
    if (!acquired) return false;
    this.manifestStore?.close();
    this.manifestStore = new ManifestStore(this.manifestDbPath, false);
    const reconciled = await reconcileStoreWithHandle(this.handle, this.manifestStore, false);
    this.manifest = reconciled.manifest;
    this.storeBytes = reconciled.storeBytes;
    this.liveDocCount = reconciled.numDocs;
    this.clearDirtyTrackers();
    this._readOnly = false;
    return true;
  }

  get generation(): string {
    return `${this.bootSalt}:c${this.manifest.cursorGeneration}`;
  }

  private generationFor(q: NormalizedQuery): string {
    const effectiveSort = q.mode === 'literal' ? 'time_desc' : q.sort;
    return effectiveSort === 'score'
      ? `${this.bootSalt}:g${this.manifest.generation}`
      : `${this.bootSalt}:c${this.manifest.cursorGeneration}`;
  }

  get lastError(): string | undefined {
    return this.lastFileError;
  }

  get dbBytes(): number {
    return this.storeBytes;
  }

  get publishedGeneration(): number {
    return this.manifest.generation;
  }

  hasUnflushedChanges(): boolean {
    return this.dirty || this.pendingBatch.length > 0;
  }

  hasPendingManifest(): boolean {
    if (this.closed || this._readOnly) return false;
    const meta = this.manifestStore?.readMeta();
    return meta !== undefined && meta.pending_generation !== null;
  }

  get syncStatus(): SearchSyncStatus {
    const hasQuarantinedFiles = Object.values(this.manifest.files).some((file) => file.policy === 'quarantined');
    const indexedSessions = Object.keys(this.manifest.sessions).length;
    const documents = this.liveDocCount > 0 || indexedSessions === 0
      ? this.liveDocCount
      : this.estimatedDocCount();
    return {
      state: 'ready',
      wireBytesRead: this.readBytes,
      wireFilesRead: this.readFiles.size,
      hasQuarantinedFiles,
      indexedSessions,
      documents,
    };
  }

  hasSession(sessionId: string): boolean {
    return Object.hasOwn(this.manifest.sessions, sessionId);
  }

  private estimatedDocCount(): number {
    let total = 0;
    for (const session of Object.values(this.manifest.sessions)) {
      if (session.hasTitleDoc) total += 1;
    }
    for (const file of Object.values(this.manifest.files)) {
      total += file.docCount;
    }
    return total;
  }

  private clearDirtyTrackers(): void {
    this.dirty = false;
    this.clearedAll = false;
    this.dirtySessions.clear();
    this.deletedSessions.clear();
    this.dirtyFiles.clear();
    this.deletedFiles.clear();
    this.dirtyFailures.clear();
    this.deletedFailures.clear();
    this.pendingBatch = [];
    this.pendingBatchBytes = 0;
    this.uncommittedDocs = 0;
    this.uncommittedBytes = 0;
  }

  private markSessionDirty(sessionId: string): void {
    this.deletedSessions.delete(sessionId);
    this.dirtySessions.add(sessionId);
    this.dirty = true;
  }

  private markSessionDeleted(sessionId: string): void {
    this.dirtySessions.delete(sessionId);
    this.deletedSessions.add(sessionId);
    this.dirty = true;
  }

  private markFileDirty(path: string): void {
    this.deletedFiles.delete(path);
    this.dirtyFiles.add(path);
    this.dirty = true;
  }

  private markFileDeleted(path: string): void {
    this.dirtyFiles.delete(path);
    this.deletedFiles.add(path);
    this.dirty = true;
  }

  private markFailureDirty(path: string): void {
    this.deletedFailures.delete(path);
    this.dirtyFailures.add(path);
    this.dirty = true;
  }

  private markFailureDeleted(path: string): void {
    this.dirtyFailures.delete(path);
    this.deletedFailures.add(path);
    this.dirty = true;
  }

  private buildPendingDeltas(): PendingDeltaEntry[] {
    const deltas: PendingDeltaEntry[] = [];
    if (this.clearedAll) {
      deltas.push({ kind: 'clear_all', key: '*', payload: null });
    }
    for (const id of this.deletedSessions) {
      deltas.push({ kind: 'session_delete', key: id, payload: null });
    }
    for (const id of this.dirtySessions) {
      const entry = this.manifest.sessions[id];
      if (entry !== undefined) {
        deltas.push({ kind: 'session_upsert', key: id, payload: JSON.stringify(entry) });
      }
    }
    for (const path of this.deletedFiles) {
      deltas.push({ kind: 'file_delete', key: path, payload: null });
    }
    for (const path of this.dirtyFiles) {
      const entry = this.manifest.files[path];
      if (entry !== undefined) {
        deltas.push({ kind: 'file_upsert', key: path, payload: JSON.stringify(entry) });
      }
    }
    for (const path of this.deletedFailures) {
      deltas.push({ kind: 'failure_delete', key: path, payload: null });
    }
    for (const path of this.dirtyFailures) {
      const entry = this.manifest.fileFailures[path];
      if (entry !== undefined) {
        deltas.push({ kind: 'failure_upsert', key: path, payload: JSON.stringify(entry) });
      }
    }
    return deltas;
  }

  private bumpGeneration(): void {
    this.manifest.cursorGeneration += 1;
  }

  private async flushUpsertBuffer(): Promise<void> {
    if (this.pendingBatch.length === 0) return;
    const docs = this.pendingBatch;
    this.pendingBatch = [];
    this.pendingBatchBytes = 0;
    await this.handle.upsertBatch(docs);
  }

  private rollbackMemoryToPublished(): void {
    const published = this.manifestStore?.loadPublished();
    if (published !== undefined) {
      this.manifest = published;
    }
    this.clearDirtyTrackers();
  }

  async reconcilePendingManifest(): Promise<void> {
    if (this.closed || this._readOnly) return;
    const meta = this.manifestStore?.readMeta();
    if (meta === undefined || meta.pending_generation === null) return;
    const actualGen = parseCommitGeneration(await this.handle.commitPayload());
    if (actualGen === meta.pending_generation) {
      this.manifestStore!.promotePending(meta.pending_generation);
      const published = this.manifestStore!.loadPublished();
      if (published !== undefined) {
        this.manifest = published;
      }
      const stats = await this.handle.stats();
      this.storeBytes = stats.storeBytes;
      this.liveDocCount = stats.numDocs;
      this.clearDirtyTrackers();
      return;
    }
    if (
      actualGen === meta.published_generation ||
      (actualGen === undefined && meta.published_generation === 0)
    ) {
      await this.handle.rollback();
      this.manifestStore!.clearPending();
      this.rollbackMemoryToPublished();
      return;
    }
    throw new Error(
      `manifest generation mismatch: native=${actualGen ?? 'none'} published=${meta.published_generation} pending=${meta.pending_generation}`,
    );
  }

  async recoverWriteError(error: unknown): Promise<unknown> {
    if (this.closed || this._readOnly || error instanceof FlushPersistError) {
      return error;
    }
    try {
      const meta = this.manifestStore?.readMeta();
      const actualGen = parseCommitGeneration(await this.handle.commitPayload());
      const hasCommittedPending =
        meta !== undefined &&
        meta.pending_generation !== null &&
        actualGen === meta.pending_generation;
      if (hasCommittedPending) {
        if (this.dirty || this.pendingBatch.length > 0 || this.uncommittedDocs > 0) {
          await this.handle.rollback();
        }
        this.rollbackMemoryToPublished();
        return error;
      }
      await this.handle.rollback();
      if (meta !== undefined && meta.pending_generation !== null) {
        this.manifestStore?.clearPending();
      }
      this.rollbackMemoryToPublished();
      return error;
    } catch (recoveryError) {
      return new Error(
        `${error instanceof Error ? error.message : String(error)}; rollback failed: ${recoveryError instanceof Error ? recoveryError.message : String(recoveryError)}`,
        { cause: recoveryError },
      );
    }
  }

  private async recoverFlushFailure(
    committedNative: boolean,
    nextGeneration: number,
    error: unknown,
  ): Promise<never> {
    try {
      const meta = this.manifestStore?.readMeta();
      const actualGen = committedNative
        ? nextGeneration
        : parseCommitGeneration(await this.handle.commitPayload());
      const nativeCommitted =
        committedNative ||
        (actualGen === nextGeneration && nextGeneration > this.manifest.generation) ||
        (meta !== undefined && meta.pending_generation !== null && actualGen === meta.pending_generation);
      if (!nativeCommitted) {
        await this.handle.rollback();
        if (meta !== undefined && meta.pending_generation !== null) {
          this.manifestStore?.clearPending();
        }
      }
      this.rollbackMemoryToPublished();
    } catch (recoveryError) {
      const combined = new Error(
        `${error instanceof Error ? error.message : String(error)}; recovery failed: ${recoveryError instanceof Error ? recoveryError.message : String(recoveryError)}`,
        { cause: recoveryError },
      );
      throw new FlushPersistError(combined);
    }
    throw new FlushPersistError(error);
  }

  async flush(): Promise<void> {
    if (this.closed || this._readOnly) return;
    await this.reconcilePendingManifest();
    let committedNative = false;
    let nextGeneration = this.manifest.generation;
    try {
      await this.flushUpsertBuffer();
      if (!this.dirty) return;
      nextGeneration = this.manifest.generation + 1;
      const deltas = this.buildPendingDeltas();
      this.manifestStore?.stagePending(nextGeneration, this.manifest.cursorGeneration, deltas);
      const commitStats = await this.handle.commit(String(nextGeneration));
      committedNative = true;
      this.manifestStore?.promotePending(nextGeneration);
      this.manifest.generation = nextGeneration;
      this.storeBytes = commitStats.storeBytes;
      this.liveDocCount = commitStats.numDocs;
      this.clearDirtyTrackers();
    } catch (error) {
      await this.recoverFlushFailure(committedNative, nextGeneration, error);
    }
  }

  private async maybeFlushUpsertBuffer(): Promise<void> {
    if (this.pendingBatch.length >= UPSERT_BATCH_DOCS || this.pendingBatchBytes >= UPSERT_BATCH_BYTES) {
      await this.flushUpsertBuffer();
    }
  }

  private shouldCommitBatch(): boolean {
    return this.uncommittedDocs >= COMMIT_BATCH_DOCS || this.uncommittedBytes >= COMMIT_BATCH_BYTES;
  }

  private queueDoc(doc: TantivyDocInput): void {
    this.pendingBatch.push(doc);
    const bytes = Buffer.byteLength(doc.text);
    this.pendingBatchBytes += bytes;
    this.uncommittedDocs += 1;
    this.uncommittedBytes += bytes;
    this.dirty = true;
  }

  async reloadIfReadOnly(): Promise<void> {
    if (this.closed || !this._readOnly) return;
    const stats = await this.handle.reload();
    this.storeBytes = stats.storeBytes;
    this.liveDocCount = stats.numDocs;
    if (this.manifestStore === undefined && existsSync(this.manifestDbPath)) {
      this.manifestStore = new ManifestStore(this.manifestDbPath, true);
    }
    const meta = this.manifestStore?.readMeta();
    const tantivyGen = parseCommitGeneration(await this.handle.commitPayload());
    const diskManifest =
      meta !== undefined && meta.pending_generation !== null && tantivyGen === meta.pending_generation
        ? this.manifestStore?.loadWithPending(meta.pending_generation)
        : this.manifestStore?.loadPublished();
    if (diskManifest !== undefined) this.manifest = diskManifest;
  }

  async clearForReindex(): Promise<void> {
    if (this.closed) throw new Error('search index is closed');
    if (this._readOnly) throw new Error('another process owns the search index');
    await this.reconcilePendingManifest();
    this.clearDirtyTrackers();
    const nextGeneration = this.manifest.generation + 1;
    const nextCursorGeneration = this.manifest.cursorGeneration + 1;
    const nextManifest: TantivyManifest = {
      ...createEmptyManifest(),
      generation: nextGeneration,
      cursorGeneration: nextCursorGeneration,
    };
    let committedNative = false;
    try {
      this.manifestStore?.stagePending(nextGeneration, nextCursorGeneration, [
        { kind: 'clear_all', key: '*', payload: null },
      ]);
      await this.handle.clearAll(String(nextGeneration));
      committedNative = true;
      this.manifestStore?.promotePending(nextGeneration);
      this.manifest = nextManifest;
      this.liveDocCount = 0;
      this.lastFileError = undefined;
    } catch (error) {
      await this.recoverFlushFailure(committedNative, nextGeneration, error);
    }
  }

  async removeSession(sessionId: string): Promise<boolean> {
    if (this.closed || this._readOnly || this.options.isStopped?.()) return false;
    await this.reconcilePendingManifest();
    await this.flushUpsertBuffer();
    const hadSession = Object.hasOwn(this.manifest.sessions, sessionId);
    const sessionFiles = Object.values(this.manifest.files).filter((file) => file.sessionId === sessionId);
    if (!hadSession && sessionFiles.length === 0) return true;
    await this.handle.deleteBySession(sessionId);
    delete this.manifest.sessions[sessionId];
    this.markSessionDeleted(sessionId);
    for (const file of sessionFiles) {
      delete this.manifest.files[file.path];
      this.markFileDeleted(file.path);
      if (Object.hasOwn(this.manifest.fileFailures, file.path)) {
        delete this.manifest.fileFailures[file.path];
        this.markFailureDeleted(file.path);
      }
    }
    this.bumpGeneration();
    return true;
  }

  async reconcileSessions(current: ReadonlySet<string>): Promise<boolean> {
    if (this.closed || this._readOnly) return false;
    await this.reconcilePendingManifest();
    for (const sessionId of Object.keys(this.manifest.sessions)) {
      if (this.closed || this.options.isStopped?.()) return false;
      if (!current.has(sessionId)) {
        await this.removeSession(sessionId);
      }
    }
    return true;
  }

  private async removeFile(filePath: string): Promise<void> {
    await this.flushUpsertBuffer();
    await this.handle.deleteByFileKey(filePath);
    delete this.manifest.files[filePath];
    this.markFileDeleted(filePath);
    this.bumpGeneration();
  }

  private async tailHash(path: string, offset: number, pinned?: PinnedLogicalRead): Promise<string> {
    const { hash, bytesRead } = await readTailHash(path, offset, pinned);
    this.readBytes += bytesRead;
    if (bytesRead > 0) this.readFiles.add(path);
    return hash;
  }

  async syncSession(session: SearchSessionInput): Promise<boolean> {
    if (this.closed) throw new Error('search index is closed');
    if (this._readOnly || this.options.isStopped?.()) return false;
    await this.reconcilePendingManifest();
    const id = await (this.options.sourceIdentity ?? identityOfDir)(session.dir);
    if (id === undefined) {
      await this.removeSession(session.id);
      return true;
    }
    const updatedAt = toSafeInt(session.updatedAt);
    let existing = this.manifest.sessions[session.id];
    const fastMetaUnchanged =
      existing !== undefined &&
      existing.identity === id &&
      existing.dir === session.dir &&
      existing.workspaceId === session.workspaceId &&
      existing.updatedAt === updatedAt &&
      !this.indexSubagents &&
      session.title !== undefined &&
      existing.title === session.title;
    const { title, branchAgents } = fastMetaUnchanged && existing !== undefined
      ? { title: existing.title, branchAgents: EMPTY_BRANCH_AGENTS }
      : await sessionMetaInfo(session.dir, this.indexSubagents);

    if (existing !== undefined && (existing.identity !== id || existing.dir !== session.dir)) {
      await this.removeSession(session.id);
      existing = undefined;
    }

    const rowUnchanged =
      existing !== undefined &&
      existing.identity === id &&
      existing.dir === session.dir &&
      existing.workspaceId === session.workspaceId &&
      existing.updatedAt === updatedAt &&
      existing.title === title;

    if (!rowUnchanged) {
      const titleTextChanged = existing === undefined || existing.title !== title || existing.identity !== id;
      const titleMetaChanged =
        titleTextChanged ||
        (existing !== undefined && (existing.updatedAt !== updatedAt || existing.workspaceId !== session.workspaceId));
      if (existing !== undefined && existing.hasTitleDoc && titleTextChanged) {
        await this.flushUpsertBuffer();
        await this.handle.deleteByDocId(titleDocId(session.id));
        this.bumpGeneration();
      }
      this.manifest.sessions[session.id] = {
        workspaceId: session.workspaceId,
        title,
        dir: session.dir,
        identity: id,
        updatedAt,
        hasTitleDoc: title.length > 0,
      };
      this.markSessionDirty(session.id);
      if (titleMetaChanged && title.length > 0) {
        this.queueDoc({
          docId: titleDocId(session.id),
          sessionId: session.id,
          fileKey: `__title__:${session.id}`,
          workspaceId: session.workspaceId,
          agentId: '',
          role: 'title',
          sessionTitle: title,
          sessionIdentity: id,
          time: updatedAt,
          text: title,
        });
      }
      await this.maybeFlushUpsertBuffer();
      if (this.shouldCommitBatch()) {
        await this.flush();
      }
    }

    const sessionMeta = this.manifest.sessions[session.id]!;
    const normalizedSession = updatedAt === session.updatedAt ? session : { ...session, updatedAt };
    const files = await wireFiles(session.dir, this.indexSubagents);
    for (const file of files) {
      if (this.options.isStopped?.()) return false;
      try {
        await this.syncFile(normalizedSession, sessionMeta, file.path, file.agentId, branchAgents.has(file.agentId));
        if (this.options.isStopped?.()) return false;
      } catch (error) {
        if (error instanceof FlushPersistError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        this.lastFileError = message;
        const previous = this.manifest.fileFailures[file.path];
        const strikes = (previous?.strikes ?? 0) + 1;
        this.manifest.fileFailures[file.path] = { strikes, error: message };
        this.markFailureDirty(file.path);
        if (strikes >= QUARANTINE_STRIKES) {
          const existingFile = this.manifest.files[file.path];
          if (existingFile !== undefined) {
            existingFile.policy = 'quarantined';
          } else {
            this.manifest.files[file.path] = {
              sessionId: session.id,
              agentId: file.agentId,
              path: file.path,
              ino: '',
              size: 0,
              mtimeMs: 0,
              offset: 0,
              tailHash: null,
              turnNext: 0,
              turnHas: false,
              turnOpeners: [],
              stepState: { begins: 0, byUuid: {}, byToolCall: {} },
              policy: 'quarantined',
              docCount: 0,
            };
          }
          this.markFileDirty(file.path);
        }
      }
    }

    const presentPaths = new Set(files.map((file) => file.path));
    for (const stored of Object.values(this.manifest.files)) {
      if (stored.sessionId !== session.id || presentPaths.has(stored.path)) continue;
      if (!this.indexSubagents && stored.agentId !== 'main') {
        if (stored.policy === 'skip') continue;
        if (stored.policy === 'quarantined') {
          if (stored.docCount > 0) {
            await this.flushUpsertBuffer();
            await this.handle.deleteByFileKey(stored.path);
            stored.docCount = 0;
            this.markFileDirty(stored.path);
            this.bumpGeneration();
          }
          continue;
        }
        if (await stat(stored.path).then((info) => info.isFile(), () => false)) {
          await this.syncFile(normalizedSession, sessionMeta, stored.path, stored.agentId, false);
          continue;
        }
      }
      await this.removeFile(stored.path);
    }
    return true;
  }

  private async syncFile(
    session: SearchSessionInput,
    sessionMeta: SessionManifestEntry,
    path: string,
    agentId: string,
    isBranch: boolean,
  ): Promise<void> {
    let st = await stat(path);
    let fileSize = toSafeInt(st.size);
    let file = this.manifest.files[path];
    const policy = agentId === 'main' || this.indexSubagents ? 'full' : 'skip';

    if (policy === 'skip') {
      if (file?.policy === 'quarantined') {
        if (file.docCount > 0) {
          await this.flushUpsertBuffer();
          await this.handle.deleteByFileKey(path);
          file.docCount = 0;
          this.markFileDirty(path);
          this.bumpGeneration();
        }
      } else if (file?.policy !== 'skip') {
        if (file !== undefined) await this.removeFile(path);
        this.manifest.files[path] = {
          sessionId: session.id,
          agentId,
          path,
          ino: String(st.ino),
          size: fileSize,
          mtimeMs: st.mtimeMs,
          offset: 0,
          tailHash: null,
          turnNext: 0,
          turnHas: false,
          turnOpeners: [],
          stepState: { begins: 0, byUuid: {}, byToolCall: {} },
          policy: 'skip',
          docCount: 0,
        };
        this.markFileDirty(path);
      } else if (file.size !== fileSize || file.mtimeMs !== st.mtimeMs || file.ino !== String(st.ino)) {
        file.ino = String(st.ino);
        file.size = fileSize;
        file.mtimeMs = st.mtimeMs;
        this.markFileDirty(path);
      }
      return;
    }

    const failure = this.manifest.fileFailures[path];
    if (failure !== undefined && failure.strikes >= QUARANTINE_STRIKES) {
      if (file === undefined) {
        this.manifest.files[path] = {
          sessionId: session.id,
          agentId,
          path,
          ino: String(st.ino),
          size: fileSize,
          mtimeMs: st.mtimeMs,
          offset: 0,
          tailHash: null,
          turnNext: 0,
          turnHas: false,
          turnOpeners: [],
          stepState: { begins: 0, byUuid: {}, byToolCall: {} },
          policy: 'quarantined',
          docCount: 0,
        };
      } else {
        file.policy = 'quarantined';
      }
      this.markFileDirty(path);
      return;
    }

    if (file?.policy === 'quarantined') return;
    if (
      file !== undefined &&
      file.policy === policy &&
      file.offset === fileSize &&
      fileSize === file.size &&
      st.mtimeMs === file.mtimeMs &&
      String(st.ino) === file.ino
    ) {
      return;
    }

    const address = wireFileAddress(path);
    const storage = new FileStorageService(address.baseDir);
    let pinned: PinnedLogicalRead | undefined;
    let fd: Awaited<ReturnType<typeof open>> | undefined;
    try {
      pinned = await openPinnedLogicalRead(storage, address.scope, address.key);
      st = await stat(path);
      fileSize = toSafeInt(st.size);
      const changed = file !== undefined && (fileSize !== file.size || st.mtimeMs !== file.mtimeMs || file.ino !== String(st.ino));
      const replace = file !== undefined && (
        fileSize < file.offset ||
        file.policy !== policy ||
        (file.offset === 0 && file.docCount > 0) ||
        (changed && file.offset > 0 && (
          file.ino !== String(st.ino) ||
          (fileSize === file.size && st.mtimeMs !== file.mtimeMs) ||
          file.tailHash !== await this.tailHash(path, file.offset, pinned)
        ))
      );
      if (!replace && file !== undefined && file.offset === fileSize) {
        if (changed) {
          file.size = fileSize;
          file.mtimeMs = st.mtimeMs;
          this.markFileDirty(path);
        }
        return;
      }

      if (replace && file !== undefined) {
        await this.removeFile(path);
        file = undefined;
      }
      if (file === undefined) {
        file = {
          sessionId: session.id,
          agentId,
          path,
          ino: String(st.ino),
          size: fileSize,
          mtimeMs: st.mtimeMs,
          offset: 0,
          tailHash: null,
          turnNext: 0,
          turnHas: false,
          turnOpeners: [],
          stepState: { begins: EMPTY_STEP.begins, byUuid: {}, byToolCall: {} },
          policy,
          docCount: 0,
        };
        this.manifest.files[path] = file;
        this.markFileDirty(path);
      }

      if (!pinned?.sealed) fd = await open(path, 'r');
      let offset = file.offset;
      let position = offset;
      let pending = Buffer.alloc(0);
      let dropping = false;
      const turnState = { next: file.turnNext, hasTurn: file.turnHas };
      const openers: WireTurnOpener[] = [...file.turnOpeners];
      const step: MutableStepState = {
        begins: file.stepState.begins,
        byUuid: { ...file.stepState.byUuid },
        byToolCall: { ...file.stepState.byToolCall },
      };

      const syncFileCheckpoint = async (): Promise<void> => {
        file!.ino = String(st.ino);
        file!.size = fileSize;
        file!.mtimeMs = st.mtimeMs;
        file!.offset = toSafeInt(offset);
        file!.tailHash = await this.tailHash(path, offset, pinned);
        file!.turnNext = toSafeInt(turnState.next);
        file!.turnHas = turnState.hasTurn;
        file!.turnOpeners = [...openers];
        file!.stepState = {
          begins: step.begins,
          byUuid: { ...step.byUuid },
          byToolCall: { ...step.byToolCall },
        };
        this.markFileDirty(path);
      };

      const consumeChunk = async (chunk: Uint8Array, bytesRead: number): Promise<void> => {
        this.readBytes += bytesRead;
        this.readFiles.add(path);
        position += bytesRead;
        let start = 0;
        while (start < bytesRead) {
          const nl = chunk.indexOf(0x0a, start);
          const end = nl < 0 || nl >= bytesRead ? bytesRead : nl;
          const piece = chunk.subarray(start, end);
          if (!dropping && pending.length + piece.length > MAX_LINE) {
            dropping = true;
            pending = Buffer.alloc(0);
          }
          if (!dropping) pending = Buffer.concat([pending, piece]);
          if (nl < 0 || nl >= bytesRead) break;
          const lineOffset = offset;
          offset = position - bytesRead + nl + 1;
          if (pending.length > 0 && !dropping) {
            const line = pending.toString('utf8');
            const folded = foldWireLine(
              line,
              agentId,
              isBranch,
              turnState,
              step,
              (count) => {
                let anchorHits = 0;
                let cutIndex = -1;
                for (let idx = openers.length - 1; idx >= 0; idx -= 1) {
                  if (openers[idx]!.anchor) {
                    anchorHits += 1;
                    if (anchorHits === count) {
                      cutIndex = idx;
                      break;
                    }
                  }
                }
                if (cutIndex >= 0) {
                  turnState.next = openers[cutIndex]!.turn;
                  openers.length = cutIndex;
                  turnState.hasTurn = openers.length > 0;
                }
              },
              (opened) => {
                openers.push(opened);
              },
            );
            if (folded.reset) {
              await this.flushUpsertBuffer();
              await this.handle.deleteByFileKey(path);
              file!.docCount = 0;
              this.bumpGeneration();
              openers.length = 0;
              this.markFileDirty(path);
            }
            for (const message of folded.messages) {
              this.queueDoc({
                docId: messageDocId(session.id, agentId, session.dir, path, lineOffset, message.ord),
                sessionId: session.id,
                fileKey: path,
                workspaceId: session.workspaceId,
                agentId,
                role: message.role,
                sessionTitle: sessionMeta.title,
                sessionIdentity: sessionMeta.identity,
                time: toSafeInt(message.time ?? session.updatedAt),
                turn: message.turn,
                stepId: message.stepId,
                text: message.text,
              });
              file!.docCount += 1;
            }
            if (folded.relevant) {
              await this.maybeFlushUpsertBuffer();
              if (this.shouldCommitBatch()) {
                await syncFileCheckpoint();
                await this.flush();
                if (this.options.afterBatch !== undefined) await this.options.afterBatch();
                if (this.options.isStopped?.()) return;
              }
            }
          }
          pending = Buffer.alloc(0);
          dropping = false;
          start = nl + 1;
        }
        if (pending.length > MAX_LINE) {
          dropping = true;
          pending = Buffer.alloc(0);
        }
      };

      if (pinned?.sealed) {
        if (position < st.size) {
          for await (const raw of pinned.read({ start: position, end: st.size - 1 }, { chunkBytes: CHUNK })) {
            if (this.options.isStopped?.()) break;
            if (!raw.byteLength) continue;
            await consumeChunk(raw, raw.byteLength);
          }
        }
      } else {
        const chunk = Buffer.allocUnsafe(CHUNK);
        while (position < st.size && !this.options.isStopped?.()) {
          const { bytesRead } = await fd!.read(chunk, 0, Math.min(CHUNK, st.size - position), position);
          if (!bytesRead) break;
          await consumeChunk(chunk, bytesRead);
        }
      }

      if (offset !== file.offset || file.size !== fileSize || file.mtimeMs !== st.mtimeMs) {
        await syncFileCheckpoint();
      }
      if (file.offset === fileSize && Object.hasOwn(this.manifest.fileFailures, path)) {
        delete this.manifest.fileFailures[path];
        this.markFailureDeleted(path);
      }
    } finally {
      await fd?.close();
      pinned?.close();
      await storage.close();
    }
  }

  async search(
    q: NormalizedQuery,
    pageToken?: string,
    budgets: SearchBudgets = DEFAULT_SEARCH_BUDGETS,
    budget: SqliteQueryBudget = queryBudget(budgets),
    signal?: AbortSignal,
  ): Promise<TantivySearchResult> {
    if (this.closed) throw new Error('search index is closed');
    signal?.throwIfAborted();
    const generation = this.generationFor(q);
    const page = decodePageToken(q, 'index', pageToken, generation);
    if (Number.isFinite(budget.deadlineAt) && Date.now() >= budget.deadlineAt) {
      return { rows: [], hasMore: false, incomplete: 'deadline' };
    }
    if (q.mode === 'terms' && (q.termsQuery?.length ?? 0) === 0 && q.historyPlan === undefined) {
      return { rows: [], hasMore: false };
    }

    const identities = new Map<string, Promise<string | undefined>>();
    const valid: MatchedRow[] = [];
    let currentBoundary: SortBoundary | undefined = page.kind === 'keyset' ? page.boundary : undefined;
    let legacySkip = page.kind === 'legacy' ? page.skip : undefined;
    let incomplete: GlobalSearchIncomplete | undefined;
    let nativeHasMore = false;
    const rawCap = q.mode === 'literal' ? budgets.literalCandidateCap : budgets.maxTextHits;
    let remainingCap = rawCap > 0 ? Math.min(rawCap, budget.candidatesLeft) : Number.POSITIVE_INFINITY;
    let fetchLimit = Math.max(q.pageSize + 9, q.pageSize + 1);
    let prevLastKey: string | undefined;

    for (;;) {
      signal?.throwIfAborted();
      const remainingMs = Number.isFinite(budget.deadlineAt)
        ? budget.deadlineAt - Date.now()
        : 0;
      if (Number.isFinite(budget.deadlineAt) && remainingMs <= 0) {
        incomplete = 'deadline';
        break;
      }
      if (Number.isFinite(remainingCap) && remainingCap <= 0) {
        incomplete = 'candidate_cap';
        break;
      }
      const need = q.pageSize + 1 - valid.length;
      if (need <= 0) break;
      const effectiveLimit = Number.isFinite(remainingCap)
        ? Math.max(1, Math.min(fetchLimit, remainingCap))
        : fetchLimit;
      const req = buildTantivyRequest(
        q,
        effectiveLimit,
        currentBoundary,
        legacySkip,
        budgets,
        remainingMs,
        Number.isFinite(remainingCap) ? Math.max(1, remainingCap) : 0,
      );
      const response = await this.handle.search(req);
      signal?.throwIfAborted();
      if (Number.isFinite(remainingCap)) {
        remainingCap -= Math.max(response.totalCandidates, response.hits.length);
      }
      if (response.incomplete === 'deadline' || response.incomplete === 'candidate_cap') {
        incomplete ??= response.incomplete;
      }
      nativeHasMore = response.hasMore;
      const rows = response.hits.map((hit) => toMatchedRow(hit, this.manifest.sessions[hit.sessionId]?.title));
      if (rows.length === 0) break;

      const verified = await this.verifySources(rows, budget, identities, signal);
      if (verified === undefined) {
        incomplete = 'deadline';
        break;
      }
      const beforeCount = valid.length;
      for (let i = 0; i < rows.length; i += 1) {
        if (verified[i]) {
          valid.push(rows[i]!);
          if (valid.length >= q.pageSize + 1) break;
        }
      }
      if (valid.length >= q.pageSize + 1 || !nativeHasMore || incomplete !== undefined) break;
      const lastRow = rows.at(-1)!;
      if (lastRow.key === prevLastKey) break;
      prevLastKey = lastRow.key;
      currentBoundary = boundaryOf(q, lastRow);
      legacySkip = undefined;
      if (valid.length === beforeCount) {
        fetchLimit = Math.min(512, fetchLimit * 2);
      }
    }

    const pageRows = valid.slice(0, q.pageSize);
    const hasMore = valid.length > q.pageSize || (pageRows.length > 0 && nativeHasMore);
    if (pageRows.length === 0 && nativeHasMore && incomplete === undefined) {
      incomplete = 'candidate_cap';
    }
    return {
      rows: pageRows,
      hasMore,
      incomplete,
      pageToken: hasMore && pageRows.length > 0
        ? encodePageToken(q, 'index', boundaryOf(q, pageRows.at(-1)!), generation)
        : undefined,
    };
  }

  private async verifySources(
    rows: readonly MatchedRow[],
    budget: SqliteQueryBudget,
    identities: Map<string, Promise<string | undefined>>,
    signal?: AbortSignal,
  ): Promise<boolean[] | undefined> {
    signal?.throwIfAborted();
    if (Number.isFinite(budget.deadlineAt) && Date.now() >= budget.deadlineAt) return undefined;
    const checks = rows.map((row) => {
      const source = this.manifest.sessions[row.value.sessionId];
      if (source === undefined || source.identity !== row.value.sessionIdentity) {
        return Promise.resolve(false);
      }
      let check = identities.get(source.dir);
      if (check === undefined) {
        check = (this.options.sourceIdentity ?? identityOfDir)(source.dir);
        identities.set(source.dir, check);
      }
      return check.then((current) => current === source.identity);
    });
    const verified = await beforeDeadline(Promise.all(checks), budget.deadlineAt);
    signal?.throwIfAborted();
    return verified;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    try {
      if (!this._readOnly && this.dirty) {
        await this.flush();
      }
    } catch {
    }
    this.closed = true;
    await this.handle.close();
    this.manifestStore?.close();
  }
}

function buildTantivyRequest(
  q: NormalizedQuery,
  limit: number,
  boundary: SortBoundary | undefined,
  legacySkip: number | undefined,
  budgets: SearchBudgets,
  remainingMs: number,
  maxCandidatesOverride?: number,
): TantivySearchRequest {
  const historyMode = q.historyPlan !== undefined &&
    (q.historyPlan.mode === 'auto' || q.historyPlan.mode === 'all' || q.historyPlan.mode === 'any')
    ? q.historyPlan.mode
    : undefined;
  const isScoreBoundary = boundary !== undefined && boundary.length === 3;
  const rawCap = maxCandidatesOverride ?? (q.mode === 'literal' ? budgets.literalCandidateCap : budgets.maxTextHits);
  return {
    query: q.query,
    mode: q.mode,
    op: q.op,
    historyMode,
    historyClauses: historyMode === undefined
      ? undefined
      : q.historyPlan!.clauses.map((clause) => ({ text: clause.text, weak: clause.weak })),
    sessionId: q.container?.sessionId,
    agentId: q.container?.agentId,
    workspaceId: q.workspaceId,
    role: q.role,
    includeToolOutput: q.includeToolOutput === true || q.role === 'tool',
    startTime: q.startTime,
    endTime: q.endTime,
    sort: q.sort,
    limit,
    boundaryScore: isScoreBoundary ? (boundary[0] as number) : undefined,
    boundaryTime: boundary === undefined ? undefined : (boundary[isScoreBoundary ? 1 : 0] as number),
    boundaryDocId: boundary === undefined ? undefined : (boundary.at(-1) as string),
    legacySkip,
    maxCandidates: Math.max(rawCap, 0),
    deadlineMs: budgets.queryDeadlineMs > 0 ? Math.max(1, remainingMs) : 0,
  };
}
