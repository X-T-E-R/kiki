import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { matchSingleMediaPathTag } from '@kiki/agent-core-v2/agent/media/mediaRef';
import { FileStorageService } from '@kiki/agent-core-v2/persistence/backends/node-fs/fileStorageService';
import { openPinnedLogicalRead, type PinnedLogicalRead } from '@kiki/agent-core-v2/persistence/coldSegmentLog';
import { readPinnedRange, wireFileAddress } from '@kiki/agent-core-v2/persistence/logicalWireFile';
import type {
  TantivyDocInput,
  TantivyIndexHandle,
  TantivySearchHit,
  TantivySearchRequest,
} from '@kiki/tantivy-native';

import type { GlobalSearchIncomplete } from '../contract';
import { MAX_DOC_TEXT_CHARS, type MessageDoc, type StepTrackerState, type TitleDoc } from '../docs';
import {
  boundaryOf,
  decodePageToken,
  encodePageToken,
  type MatchedRow,
  type NormalizedQuery,
  type SearchBudgets,
  type SortBoundary,
} from '../match';
import type { SearchSessionInput, SearchSyncStatus } from '../searchHost';
import { beforeDeadline, DEFAULT_SEARCH_BUDGETS, queryBudget, type SqliteQueryBudget } from '../sqlite/queryBudget';
import { analyzeWireLine, type ExtractedWireMessage } from '../wireExtract';
import { requireTantivyNative } from './loader';

const MANIFEST_VERSION = 1;
const CHUNK = 1 << 20;
const MAX_LINE = 8 << 20;
const QUARANTINE_STRIKES = 2;
const UPSERT_BATCH_DOCS = 500;
const UPSERT_BATCH_BYTES = 4 << 20;
const COMMIT_BATCH_DOCS = 4_000;
const COMMIT_BATCH_BYTES = 16 << 20;
const BINARY = /data:[^;\s]+;base64,|[A-Za-z0-9+/]{256,}={0,2}/gi;
const EMPTY_STEP: StepTrackerState = { byUuid: {}, byToolCall: {}, begins: 0 };
const EMPTY_BRANCH_AGENTS: ReadonlySet<string> = new Set();

interface TurnOpenerEntry {
  readonly idx: number;
  readonly turn: number;
  readonly anchor: boolean;
}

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
  turnOpeners: TurnOpenerEntry[];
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

export interface TantivySearchResult {
  readonly rows: MatchedRow[];
  readonly hasMore: boolean;
  readonly pageToken?: string;
  readonly incomplete?: GlobalSearchIncomplete;
}

export interface TantivyIndexOptions {
  readonly indexSubagents?: boolean;
  readonly writerHeapBytes?: number;
  readonly isStopped?: () => boolean;
  readonly sourceIdentity?: (dir: string) => Promise<string | undefined>;
}

function toSafeInt(value: number): number {
  return Number.isFinite(value) ? Math.trunc(value) : 0;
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

function subagentPrompt(line: string): ExtractedWireMessage | undefined {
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

async function identityOfDir(dir: string): Promise<string | undefined> {
  try {
    const st = await stat(dir, { bigint: true });
    return st.isDirectory() && st.ino > 0n && st.birthtimeNs > 0n
      ? `${st.dev}:${st.ino}:${st.birthtimeNs}` : undefined;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined;
    throw error;
  }
}

async function sessionMetaInfo(dir: string, includeBranchAgents: boolean): Promise<{ title: string; branchAgents: ReadonlySet<string> }> {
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

async function wireFiles(dir: string, indexSubagents: boolean): Promise<{ path: string; agentId: string }[]> {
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

function isLockBusyError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /LockBusy|Failed to acquire Lockfile/i.test(text);
}

function parseManifestPayload(raw: string | null | undefined): TantivyManifest | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<TantivyManifest>;
    if (
      parsed.version !== MANIFEST_VERSION ||
      typeof parsed.generation !== 'number' ||
      typeof parsed.sessions !== 'object' ||
      parsed.sessions === null ||
      typeof parsed.files !== 'object' ||
      parsed.files === null
    ) {
      return undefined;
    }
    return {
      version: MANIFEST_VERSION,
      generation: parsed.generation,
      cursorGeneration: typeof parsed.cursorGeneration === 'number' ? parsed.cursorGeneration : parsed.generation,
      sessions: parsed.sessions,
      files: parsed.files,
      fileFailures: typeof parsed.fileFailures === 'object' && parsed.fileFailures !== null ? parsed.fileFailures : {},
    };
  } catch {
    return undefined;
  }
}

function parseCommitGeneration(payload: string | null): number | undefined {
  if (payload === null || payload.length === 0) return undefined;
  const value = Number(payload);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

interface ManifestDbRow {
  readonly published_generation: number;
  readonly published_json: string;
  readonly pending_generation: number | null;
  readonly pending_json: string | null;
}

class ManifestStore {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(path: string, readonly readOnly: boolean) {
    this.db = readOnly ? new DatabaseSync(path, { readOnly: true }) : new DatabaseSync(path);
    this.db.exec('PRAGMA busy_timeout=5000');
    if (!readOnly) {
      this.db.exec('PRAGMA journal_mode=WAL');
      this.db.exec('PRAGMA synchronous=NORMAL');
      this.db.exec(
        'CREATE TABLE IF NOT EXISTS manifest_state (' +
        'id INTEGER PRIMARY KEY CHECK (id = 1), ' +
        'published_generation INTEGER NOT NULL, ' +
        'published_json TEXT NOT NULL, ' +
        'pending_generation INTEGER, ' +
        'pending_json TEXT' +
        ')',
      );
    }
  }

  readRow(): ManifestDbRow | undefined {
    try {
      const row = this.db.prepare(
        'SELECT published_generation, published_json, pending_generation, pending_json FROM manifest_state WHERE id = 1',
      ).get() as ManifestDbRow | undefined;
      return row;
    } catch {
      return undefined;
    }
  }

  writePublished(manifest: TantivyManifest): void {
    const json = JSON.stringify(manifest);
    this.db.prepare(
      'INSERT INTO manifest_state(id, published_generation, published_json, pending_generation, pending_json) ' +
      'VALUES(1, ?, ?, NULL, NULL) ' +
      'ON CONFLICT(id) DO UPDATE SET ' +
      'published_generation = excluded.published_generation, ' +
      'published_json = excluded.published_json, ' +
      'pending_generation = NULL, ' +
      'pending_json = NULL',
    ).run(manifest.generation, json);
  }

  stagePending(manifest: TantivyManifest): void {
    const json = JSON.stringify(manifest);
    const current = this.readRow();
    if (current === undefined) {
      this.db.prepare(
        'INSERT INTO manifest_state(id, published_generation, published_json, pending_generation, pending_json) ' +
        'VALUES(1, 0, ?, ?, ?)',
      ).run(JSON.stringify(createEmptyManifest()), manifest.generation, json);
      return;
    }
    this.db.prepare(
      'UPDATE manifest_state SET pending_generation = ?, pending_json = ? WHERE id = 1',
    ).run(manifest.generation, json);
  }

  promotePending(generation: number): void {
    this.db.prepare(
      'UPDATE manifest_state SET ' +
      'published_generation = pending_generation, ' +
      'published_json = pending_json, ' +
      'pending_generation = NULL, ' +
      'pending_json = NULL ' +
      'WHERE id = 1 AND pending_generation = ? AND pending_json IS NOT NULL',
    ).run(generation);
  }

  clearPending(): void {
    this.db.prepare(
      'UPDATE manifest_state SET pending_generation = NULL, pending_json = NULL WHERE id = 1',
    ).run();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.db.close(); } catch {}
  }
}

function toMatchedRow(hit: TantivySearchHit): MatchedRow {
  const value: MessageDoc | TitleDoc = hit.role === 'title'
    ? {
        kind: 'title',
        sessionId: hit.sessionId,
        workspaceId: hit.workspaceId,
        sessionTitle: hit.sessionTitle,
        sessionIdentity: hit.sessionIdentity,
        agentId: '',
        role: 'title',
        text: hit.text,
        time: hit.time,
      }
    : {
        kind: 'message',
        sessionId: hit.sessionId,
        workspaceId: hit.workspaceId,
        sessionTitle: hit.sessionTitle,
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

export class TantivySearchIndex {
  private readonly bootSalt: string;
  private readonly manifestDbPath: string;
  private manifestStore?: ManifestStore;
  private readonly indexSubagents: boolean;
  private manifest: TantivyManifest;
  private dirty = false;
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
    readonly readOnly: boolean,
    manifest: TantivyManifest,
    manifestStore: ManifestStore | undefined,
    private readonly options: TantivyIndexOptions,
    bootSalt: string,
  ) {
    this.manifestDbPath = join(dir, 'manifest.sqlite');
    this.manifestStore = manifestStore;
    this.indexSubagents = options.indexSubagents ?? false;
    this.manifest = manifest;
    this.bootSalt = bootSalt;
  }

  static async open(dir: string, options: TantivyIndexOptions = {}): Promise<TantivySearchIndex> {
    const tantivy = requireTantivyNative();
    await mkdir(dir, { recursive: true });
    const tantivyDir = join(dir, 'tantivy');
    const manifestDbPath = join(dir, 'manifest.sqlite');
    let readOnly = false;
    let handle: TantivyIndexHandle;
    try {
      handle = await tantivy.openIndex(tantivyDir, {
        writerHeapBytes: options.writerHeapBytes,
        readOnly: false,
      });
    } catch (error) {
      if (!isLockBusyError(error)) throw error;
      readOnly = true;
      handle = await tantivy.openIndex(tantivyDir, { readOnly: true });
    }
    let manifestStore: ManifestStore | undefined;
    try {
      const stats = await handle.stats();
      const tantivyGen = parseCommitGeneration(await handle.commitPayload());
      if (!readOnly || existsSync(manifestDbPath)) {
        manifestStore = new ManifestStore(manifestDbPath, readOnly);
      }
      const row = manifestStore?.readRow();
      let manifest: TantivyManifest | undefined;

      if (row !== undefined) {
        const published = parseManifestPayload(row.published_json);
        const pending = parseManifestPayload(row.pending_json);
        if (
          row.pending_generation !== null &&
          pending !== undefined &&
          tantivyGen === row.pending_generation
        ) {
          manifest = pending;
          if (!readOnly) manifestStore?.promotePending(row.pending_generation);
        } else if (
          published !== undefined &&
          (tantivyGen === row.published_generation || (tantivyGen === undefined && stats.numDocs === 0 && row.published_generation === 0))
        ) {
          manifest = published;
          if (!readOnly && row.pending_generation !== null) manifestStore?.clearPending();
        }
      }

      if (manifest === undefined) {
        manifest = createEmptyManifest();
        if (!readOnly) {
          if (stats.numDocs > 0 || tantivyGen !== undefined) {
            await handle.clearAll('0');
          }
          manifestStore?.writePublished(manifest);
        }
      }

      const freshStats = !readOnly && manifest.generation === 0 && stats.numDocs > 0 ? await handle.stats() : stats;
      const instance = new TantivySearchIndex(dir, handle, readOnly, manifest, manifestStore, options, randomUUID());
      instance.storeBytes = freshStats.storeBytes;
      instance.liveDocCount = freshStats.numDocs;
      return instance;
    } catch (error) {
      manifestStore?.close();
      await handle.close().catch(() => {});
      throw error;
    }
  }

  get generation(): string {
    return `${this.bootSalt}:${this.manifest.cursorGeneration}`;
  }

  get lastError(): string | undefined {
    return this.lastFileError;
  }

  get dbBytes(): number {
    return this.storeBytes;
  }

  get syncStatus(): SearchSyncStatus {
    const hasQuarantinedFiles = Object.values(this.manifest.files).some((file) => file.policy === 'quarantined');
    const indexedSessions = Object.keys(this.manifest.sessions).length;
    const documents = this.liveDocCount > 0 || indexedSessions === 0
      ? this.liveDocCount
      : this.estimatedDocCount();
    return {
      state: 'ready',
      walBytes: 0,
      peakWalBytes: 0,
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

  async flush(): Promise<void> {
    if (this.closed || this.readOnly) return;
    await this.flushUpsertBuffer();
    if (!this.dirty) return;
    const nextGeneration = this.manifest.generation + 1;
    const staged: TantivyManifest = { ...this.manifest, generation: nextGeneration };
    this.manifestStore?.stagePending(staged);
    const commitStats = await this.handle.commit(String(nextGeneration));
    this.manifest.generation = nextGeneration;
    this.manifestStore?.promotePending(nextGeneration);
    this.storeBytes = commitStats.storeBytes;
    this.liveDocCount = commitStats.numDocs;
    this.uncommittedDocs = 0;
    this.uncommittedBytes = 0;
    this.dirty = false;
  }

  private async maybeFlushCommit(): Promise<void> {
    if (this.pendingBatch.length >= UPSERT_BATCH_DOCS || this.pendingBatchBytes >= UPSERT_BATCH_BYTES) {
      await this.flushUpsertBuffer();
    }
    if (this.uncommittedDocs >= COMMIT_BATCH_DOCS || this.uncommittedBytes >= COMMIT_BATCH_BYTES) {
      await this.flush();
    }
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
    if (this.closed || !this.readOnly) return;
    const stats = await this.handle.reload();
    this.storeBytes = stats.storeBytes;
    this.liveDocCount = stats.numDocs;
    if (this.manifestStore === undefined && existsSync(this.manifestDbPath)) {
      this.manifestStore = new ManifestStore(this.manifestDbPath, true);
    }
    const row = this.manifestStore?.readRow();
    const diskManifest = parseManifestPayload(row?.published_json);
    if (diskManifest !== undefined) this.manifest = diskManifest;
  }

  async clearForReindex(): Promise<void> {
    if (this.closed) throw new Error('search index is closed');
    if (this.readOnly) throw new Error('another process owns the search index');
    this.pendingBatch = [];
    this.pendingBatchBytes = 0;
    this.uncommittedDocs = 0;
    this.uncommittedBytes = 0;
    const nextGeneration = this.manifest.generation + 1;
    const nextCursorGeneration = this.manifest.cursorGeneration + 1;
    const nextManifest: TantivyManifest = {
      ...createEmptyManifest(),
      generation: nextGeneration,
      cursorGeneration: nextCursorGeneration,
    };
    this.manifestStore?.stagePending(nextManifest);
    await this.handle.clearAll(String(nextGeneration));
    this.manifest = nextManifest;
    this.manifestStore?.promotePending(nextGeneration);
    this.liveDocCount = 0;
    this.dirty = false;
    this.lastFileError = undefined;
  }

  async removeSession(sessionId: string): Promise<boolean> {
    if (this.closed || this.readOnly || this.options.isStopped?.()) return false;
    await this.flushUpsertBuffer();
    const hadSession = Object.hasOwn(this.manifest.sessions, sessionId);
    const sessionFiles = Object.values(this.manifest.files).filter((file) => file.sessionId === sessionId);
    if (!hadSession && sessionFiles.length === 0) return true;
    await this.handle.deleteBySession(sessionId);
    delete this.manifest.sessions[sessionId];
    for (const file of sessionFiles) {
      delete this.manifest.files[file.path];
      delete this.manifest.fileFailures[file.path];
    }
    this.bumpGeneration();
    this.dirty = true;
    return true;
  }

  async reconcileSessions(current: ReadonlySet<string>): Promise<boolean> {
    if (this.closed || this.readOnly) return false;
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
    this.bumpGeneration();
    this.dirty = true;
  }

  private async tailHash(path: string, offset: number, pinned?: PinnedLogicalRead): Promise<string> {
    const length = Math.min(4096, offset);
    if (length <= 0) return createHash('sha1').digest('hex');
    if (pinned?.sealed) {
      const buf = await readPinnedRange(pinned, offset - length, length);
      this.readBytes += buf.byteLength;
      if (buf.byteLength) this.readFiles.add(path);
      return createHash('sha1').update(buf).digest('hex');
    }
    const fd = await open(path, 'r');
    try {
      const buf = Buffer.allocUnsafe(length);
      const { bytesRead } = await fd.read(buf, 0, length, offset - length);
      this.readBytes += bytesRead;
      if (bytesRead) this.readFiles.add(path);
      return createHash('sha1').update(buf.subarray(0, bytesRead)).digest('hex');
    } finally {
      await fd.close();
    }
  }

  async syncSession(session: SearchSessionInput): Promise<boolean> {
    if (this.closed) throw new Error('search index is closed');
    if (this.readOnly || this.options.isStopped?.()) return false;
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
      const titleChanged = existing === undefined || existing.title !== title || existing.identity !== id;
      if (existing !== undefined && titleChanged) {
        await this.flushUpsertBuffer();
        await this.handle.deleteByDocId(titleDocId(session.id));
        this.bumpGeneration();
        this.dirty = true;
      }
      this.manifest.sessions[session.id] = {
        workspaceId: session.workspaceId,
        title,
        dir: session.dir,
        identity: id,
        updatedAt,
        hasTitleDoc: title.length > 0,
      };
      if (titleChanged && title.length > 0) {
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
      } else {
        this.dirty = true;
      }
      await this.maybeFlushCommit();
    }

    const sessionMeta = this.manifest.sessions[session.id]!;
    const normalizedSession = updatedAt === session.updatedAt ? session : { ...session, updatedAt };
    const files = await wireFiles(session.dir, this.indexSubagents);
    for (const file of files) {
      if (this.options.isStopped?.()) return false;
      try {
        await this.syncFile(normalizedSession, sessionMeta, file.path, file.agentId, branchAgents.has(file.agentId));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.lastFileError = message;
        const previous = this.manifest.fileFailures[file.path];
        const strikes = (previous?.strikes ?? 0) + 1;
        this.manifest.fileFailures[file.path] = { strikes, error: message };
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
        }
        this.dirty = true;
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
            this.bumpGeneration();
            this.dirty = true;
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
          this.bumpGeneration();
          this.dirty = true;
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
        this.dirty = true;
      } else if (file.size !== fileSize || file.mtimeMs !== st.mtimeMs || file.ino !== String(st.ino)) {
        file.ino = String(st.ino);
        file.size = fileSize;
        file.mtimeMs = st.mtimeMs;
        this.dirty = true;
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
      this.dirty = true;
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
          this.dirty = true;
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
      }

      if (!pinned?.sealed) fd = await open(path, 'r');
      let offset = file.offset;
      let position = offset;
      let pending = Buffer.alloc(0);
      let dropping = false;
      let next = file.turnNext;
      let hasTurn = file.turnHas;
      const openers: TurnOpenerEntry[] = [...file.turnOpeners];
      let step: { begins: number; byUuid: Record<string, number>; byToolCall: Record<string, number> } = {
        begins: file.stepState.begins,
        byUuid: { ...file.stepState.byUuid },
        byToolCall: { ...file.stepState.byToolCall },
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
            if (
              line.includes('"type":"context.append_') ||
              line.includes('"type":"context.undo"') ||
              line.includes('"type":"branch.base"')
            ) {
              const analysis = analyzeWireLine(line);
              if (
                analysis.turn.kind === 'open' ||
                (analysis.turn.kind === 'ensure' && !hasTurn) ||
                analysis.turn.kind === 'undo' ||
                analysis.turn.kind === 'reset'
              ) {
                step = { begins: 0, byUuid: {}, byToolCall: {} };
              }
              if (analysis.turn.kind === 'open') {
                openers.push({ idx: next, turn: next, anchor: analysis.turn.anchor });
                next += 1;
                hasTurn = true;
              } else if (analysis.turn.kind === 'ensure' && !hasTurn) {
                next += 1;
                hasTurn = true;
              } else if (analysis.turn.kind === 'undo') {
                let anchorHits = 0;
                let cutIndex = -1;
                for (let idx = openers.length - 1; idx >= 0; idx -= 1) {
                  if (openers[idx]!.anchor) {
                    anchorHits += 1;
                    if (anchorHits === analysis.turn.count) {
                      cutIndex = idx;
                      break;
                    }
                  }
                }
                if (cutIndex >= 0) {
                  next = openers[cutIndex]!.turn;
                  openers.length = cutIndex;
                  hasTurn = openers.length > 0;
                }
              } else if (analysis.turn.kind === 'reset') {
                await this.flushUpsertBuffer();
                await this.handle.deleteByFileKey(path);
                file!.docCount = 0;
                this.bumpGeneration();
                openers.length = 0;
                next = 0;
                hasTurn = false;
                this.dirty = true;
              }

              if (analysis.step.kind === 'begin') {
                step.begins += 1;
                step.byUuid[analysis.step.uuid] = analysis.step.ordinal ?? step.begins;
              } else if (analysis.step.kind === 'call') {
                const ordinal = step.byUuid[analysis.step.uuid];
                if (ordinal !== undefined) step.byToolCall[analysis.step.toolCallId] = ordinal;
              }

              const prompt = agentId === 'main' || analysis.messages.length > 0 ? undefined : subagentPrompt(line);
              const messages = prompt === undefined ? analysis.messages : [prompt];
              for (let i = 0; i < messages.length; i += 1) {
                const message = messages[i]!;
                const text = message.text.replace(BINARY, '[binary]').slice(
                  0,
                  (!isBranch && agentId !== 'main') || message.role === 'tool' ? 4096 : MAX_DOC_TEXT_CHARS,
                );
                if (!text) continue;
                const ordinal = message.stepUuid !== undefined
                  ? step.byUuid[message.stepUuid]
                  : message.toolCallId !== undefined
                    ? step.byToolCall[message.toolCallId]
                    : undefined;
                const turn = hasTurn ? next - 1 : undefined;
                this.queueDoc({
                  docId: messageDocId(session.id, agentId, session.dir, path, lineOffset, i),
                  sessionId: session.id,
                  fileKey: path,
                  workspaceId: session.workspaceId,
                  agentId,
                  role: message.role,
                  sessionTitle: sessionMeta.title,
                  sessionIdentity: sessionMeta.identity,
                  time: toSafeInt(message.time ?? session.updatedAt),
                  turn,
                  stepId: turn !== undefined && ordinal !== undefined ? `t${turn}.${ordinal}` : undefined,
                  text,
                });
                file!.docCount += 1;
              }
              await this.maybeFlushCommit();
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
        file.ino = String(st.ino);
        file.size = fileSize;
        file.mtimeMs = st.mtimeMs;
        file.offset = toSafeInt(offset);
        file.tailHash = await this.tailHash(path, offset, pinned);
        file.turnNext = toSafeInt(next);
        file.turnHas = hasTurn;
        file.turnOpeners = openers;
        file.stepState = step;
        this.dirty = true;
      }
      if (file.offset === fileSize) {
        delete this.manifest.fileFailures[path];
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
  ): Promise<TantivySearchResult> {
    if (this.closed) throw new Error('search index is closed');
    const generation = this.generation;
    const page = decodePageToken(q, 'index', pageToken, generation);
    if (Date.now() >= budget.deadlineAt) {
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

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const remainingMs = budget.deadlineAt - Date.now();
      if (remainingMs <= 0) {
        incomplete = 'deadline';
        break;
      }
      const need = q.pageSize + 1 - valid.length;
      if (need <= 0) break;
      const fetchLimit = Math.max(need + 8, q.pageSize + 1);
      const req = buildTantivyRequest(q, fetchLimit, currentBoundary, legacySkip, budgets, remainingMs);
      const response = await this.handle.search(req);
      if (response.incomplete === 'deadline' || response.incomplete === 'candidate_cap') {
        incomplete ??= response.incomplete;
      }
      nativeHasMore = response.hasMore;
      const rows = response.hits.map(toMatchedRow);
      if (rows.length === 0) break;

      const verified = await this.verifySources(rows, budget, identities);
      if (verified === undefined) {
        incomplete = 'deadline';
        break;
      }
      for (let i = 0; i < rows.length; i += 1) {
        if (verified[i]) {
          valid.push(rows[i]!);
          if (valid.length >= q.pageSize + 1) break;
        }
      }
      if (valid.length >= q.pageSize + 1 || !nativeHasMore) break;
      currentBoundary = boundaryOf(q, rows.at(-1)!);
      legacySkip = undefined;
    }

    const hasMore = valid.length > q.pageSize || nativeHasMore;
    const pageRows = valid.slice(0, q.pageSize);
    return {
      rows: pageRows,
      hasMore: hasMore && pageRows.length > 0,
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
  ): Promise<boolean[] | undefined> {
    if (Date.now() >= budget.deadlineAt) return undefined;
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
    return beforeDeadline(Promise.all(checks), budget.deadlineAt);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    try {
      if (!this.readOnly && this.dirty) {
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
): TantivySearchRequest {
  const historyMode = q.historyPlan !== undefined &&
    (q.historyPlan.mode === 'auto' || q.historyPlan.mode === 'all' || q.historyPlan.mode === 'any')
    ? q.historyPlan.mode
    : undefined;
  const isScoreBoundary = boundary !== undefined && boundary.length === 3;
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
    maxCandidates: q.mode === 'literal' ? budgets.literalCandidateCap : budgets.maxTextHits,
    deadlineMs: Math.max(1, remainingMs),
  };
}
