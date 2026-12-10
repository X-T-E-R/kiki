import { createHash, randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';

import { matchSingleMediaPathTag } from '@kiki/agent-core-v2/agent/media/mediaRef';
import { FileStorageService } from '@kiki/agent-core-v2/persistence/backends/node-fs/fileStorageService';
import { openPinnedLogicalRead, type PinnedLogicalRead } from '@kiki/agent-core-v2/persistence/coldSegmentLog';
import { readPinnedRange, wireFileAddress } from '@kiki/agent-core-v2/persistence/logicalWireFile';
import { normalizeLiteral, tokenize } from '@kiki/lexical';

import type { GlobalSearchIncomplete } from '../contract';
import { MAX_DOC_TEXT_CHARS, type MessageDoc, type StepTrackerState, type TitleDoc } from '../docs';
import { decodePageToken, encodePageToken, boundaryOf, matchDocs, paginateRows, type MatchedRow, type NormalizedQuery, type SearchBudgets } from '../match';
import { analyzeWireLine, type ExtractedWireMessage } from '../wireExtract';
import { openSearchDatabase } from './schema';
import { beforeDeadline, DEFAULT_SEARCH_BUDGETS, queryBudget, type SqliteQueryBudget } from './queryBudget';
import { encodeTerm, encodeTerms } from './terms';

const CHUNK = 1 << 20;
const MAX_LINE = 8 << 20;
const QUARANTINE_STRIKES = 2;
const MAX_BATCH_DOCS = 500;
const MAX_BATCH_CHARS = 4 << 20;
const BINARY = /data:[^;\s]+;base64,|[A-Za-z0-9+/]{256,}={0,2}/gi;
const EMPTY_STEP: StepTrackerState = { byUuid: {}, byToolCall: {}, begins: 0 };

function toSqliteInt(value: number): number {
  return Number.isFinite(value) ? Math.trunc(value) : 0;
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

export interface SqliteSessionInput {
  readonly id: string;
  readonly workspaceId: string;
  readonly dir: string;
  readonly updatedAt: number;
  readonly title?: string;
}

export interface SqliteSearchResult {
  readonly rows: MatchedRow[];
  readonly hasMore: boolean;
  readonly pageToken?: string;
  readonly incomplete?: GlobalSearchIncomplete;
}

export interface SqliteIndexOptions {
  readonly indexSubagents?: boolean;
  readonly walPauseBytes?: number;
  readonly walRetryMs?: number;
  readonly idleCheckpointMs?: number;
  readonly afterBatch?: () => Promise<void>;
  readonly batchMaxDocs?: () => number;
  readonly batchMaxChars?: () => number;
  readonly isStopped?: () => boolean;
  readonly sourceIdentity?: (dir: string) => Promise<string | undefined>;
}

export interface SqliteSyncStatus {
  readonly state: 'ready' | 'wal_stuck';
  readonly walBytes: number;
  readonly peakWalBytes: number;
  readonly wireBytesRead: number;
  readonly wireFilesRead: number;
  readonly hasQuarantinedFiles?: boolean;
  readonly indexedSessions?: number;
  readonly documents?: number;
}

interface FileRow {
  id: number; ino: string | null; size: number; mtime_ms: number; offset: number;
  tail_hash: string | null; turn_next: number; turn_has: number; step_state: string; policy: string;
}

function quoteTerm(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

async function identity(dir: string): Promise<string | undefined> {
  try {
    const st = await stat(dir, { bigint: true });
    return st.isDirectory() && st.ino > 0n && st.birthtimeNs > 0n
      ? `${st.dev}:${st.ino}:${st.birthtimeNs}` : undefined;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined;
    throw error;
  }
}

const EMPTY_BRANCH_AGENTS: ReadonlySet<string> = new Set();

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

export class SqliteSearchIndex {
  private readonly pendingSessions = new Map<string, SqliteSessionInput>();
  private readonly stmts = new Map<string, StatementSync>();
  private syncQueue: Promise<unknown> = Promise.resolve();
  private retryTimer?: NodeJS.Timeout;
  private idleTimer?: NodeJS.Timeout;
  private closed = false;
  private walStuck = false;
  private readBytes = 0;
  private peakWal = 0;
  private readFiles = new Set<string>();
  private cachedSessions = 0;
  private cachedDocuments = 0;
  private countsDirty = true;

  private stmt(sql: string): StatementSync {
    let cached = this.stmts.get(sql);
    if (cached === undefined) {
      cached = this.db.prepare(sql);
      this.stmts.set(sql, cached);
    }
    return cached;
  }

  private refreshCounts(): void {
    this.cachedSessions = (this.stmt('SELECT count(*) AS n FROM sessions').get() as { n: number }).n;
    this.cachedDocuments = (this.stmt('SELECT count(*) AS n FROM docs').get() as { n: number }).n;
    this.countsDirty = false;
  }

  private constructor(readonly db: DatabaseSync, readonly indexSubagents: boolean,
    private readonly path: string, private readonly options: SqliteIndexOptions,
    private readonly readOnly = false, private readonly bootSalt: string = randomUUID()) {
    if (readOnly) return;
    const inflight = db.prepare("SELECT v FROM meta WHERE k='inflight'").get() as { v: string } | undefined;
    if (inflight) {
      db.exec('BEGIN');
      try {
        db.prepare("INSERT INTO file_failures(path,strikes,error) VALUES(?,1,'indexer exited while indexing') ON CONFLICT(path) DO UPDATE SET strikes=strikes+1,error=excluded.error")
          .run(inflight.v);
        const failure = db.prepare('SELECT strikes FROM file_failures WHERE path=?').get(inflight.v) as { strikes: number };
        if (failure.strikes >= QUARANTINE_STRIKES) db.prepare("UPDATE files SET policy='quarantined' WHERE path=?").run(inflight.v);
        db.prepare("DELETE FROM meta WHERE k='inflight'").run();
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    }
    this.refreshCounts();
  }

  static async open(path: string, options: SqliteIndexOptions = {}): Promise<SqliteSearchIndex> {
    const db = await openSearchDatabase(path);
    try { return new SqliteSearchIndex(db, options.indexSubagents ?? false, path, options); }
    catch (error) { db.close(); throw error; }
  }

  static openReader(path: string, bootSalt?: string, options: SqliteIndexOptions = {}): SqliteSearchIndex {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      db.exec('PRAGMA query_only=ON; PRAGMA cache_size=-16384; PRAGMA mmap_size=0; PRAGMA busy_timeout=1000');
      return new SqliteSearchIndex(db, false, path, options, true, bootSalt);
    } catch (error) { db.close(); throw error; }
  }

  clearInflightOnBudgetExit(): void {
    if (this.db.isTransaction) {
      this.db.exec('ROLLBACK');
      this.countsDirty = true;
    }
    this.stmt("DELETE FROM meta WHERE k='inflight'").run();
  }

  get syncStatus(): SqliteSyncStatus {
    const walBytes = this.walBytes;
    this.peakWal = Math.max(this.peakWal, walBytes);
    if (this.readOnly || this.countsDirty) this.refreshCounts();
    return { state: this.walStuck ? 'wal_stuck' : 'ready', walBytes,
      peakWalBytes: this.peakWal, wireBytesRead: this.readBytes, wireFilesRead: this.readFiles.size,
      hasQuarantinedFiles: this.stmt("SELECT 1 FROM files WHERE path IN (SELECT path FROM file_failures WHERE strikes >= ?) AND policy='quarantined' LIMIT 1").get(QUARANTINE_STRIKES) !== undefined,
      indexedSessions: this.cachedSessions, documents: this.cachedDocuments };
  }

  resetReadCounters(): void { this.readBytes = 0; this.readFiles.clear(); }

  private get walBytes(): number {
    if (this.path === ':memory:') return 0;
    try { return statSync(`${this.path}-wal`).size; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
      throw error;
    }
  }

  private checkpoint(mode: 'PASSIVE' | 'TRUNCATE'): boolean {
    const result = this.db.prepare(`PRAGMA wal_checkpoint(${mode})`).get() as
      { busy: number; log: number; checkpointed: number };
    return result.busy === 0;
  }

  private scheduleRetry(): void {
    if (this.closed || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (this.closed) return;
      try {
        if (this.checkpoint('TRUNCATE')) {
          this.walStuck = false;
          const pending = [...this.pendingSessions.values()];
          this.pendingSessions.clear();
          for (const session of pending) void this.syncSession(session).catch(() => {});
        } else this.scheduleRetry();
      } catch { this.scheduleRetry(); }
    }, this.options.walRetryMs ?? 1000);
    this.retryTimer.unref();
  }

  private afterCommit(): void {
    if (this.path === ':memory:') return;
    this.peakWal = Math.max(this.peakWal, this.walBytes);
    this.checkpoint('PASSIVE');
    const bytes = this.walBytes;
    if (bytes >= Math.min(32 * 1048576, this.options.walPauseBytes ?? 256 * 1048576) &&
      !this.checkpoint('TRUNCATE') && bytes >= (this.options.walPauseBytes ?? 256 * 1048576)) {
      this.walStuck = true;
      this.scheduleRetry();
    }
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.closed || this.walStuck || this.db.isTransaction) return;
      try { this.checkpoint('TRUNCATE'); }
      catch { this.scheduleRetry(); }
    }, this.options.idleCheckpointMs ?? 30_000);
    this.idleTimer.unref();
  }

  close(): void {
    this.closed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.stmts.clear();
    this.db.close();
  }

  async reindex(): Promise<void> {
    await this.syncQueue;
    if (this.closed) throw new Error('search index is closed');
    const sessions = this.stmt('SELECT id FROM sessions').all() as { id: string }[];
    for (const { id } of sessions) {
      const removed = await this.removeSession(id);
      if (!removed) throw new Error('search reindex interrupted before completion');
    }
    this.stmt('DELETE FROM file_failures').run();
  }

  private get generation(): string {
    return `${this.bootSalt}:${(this.stmt("SELECT v FROM meta WHERE k='generation'").get() as { v: string }).v}`;
  }

  private bumpGeneration(): void {
    this.stmt("UPDATE meta SET v=CAST(v AS INTEGER)+1 WHERE k='generation'").run();
  }

  private insertDoc(fileId: number | null, sessionId: string, lineOffset: number, ord: number,
    role: string, time: number, turn: number | undefined, stepId: string | undefined, text: string): void {
    const info = this.stmt('INSERT INTO docs(file_id,session_id,line_offset,ord,role,time,turn,step_id,text) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(
        fileId,
        sessionId,
        toSqliteInt(lineOffset),
        toSqliteInt(ord),
        role,
        toSqliteInt(time),
        turn === undefined ? null : toSqliteInt(turn),
        stepId ?? null,
        text,
      );
    const id = Number(info.lastInsertRowid);
    this.stmt('INSERT INTO docs_terms(rowid,terms) VALUES(?,?)').run(id, encodeTerms(text));
    this.stmt('INSERT INTO docs_tri(rowid,text) VALUES(?,?)').run(id, normalizeLiteral(text));
    this.cachedDocuments += 1;
  }

  private deleteDocs(where: 'id' | 'file_id' | 'session_id', key: string | number): void {
    const selectStmt = this.stmt(`SELECT id,text FROM docs WHERE ${where}=?`);
    const deleteTermsStmt = this.stmt("INSERT INTO docs_terms(docs_terms,rowid,terms) VALUES('delete',?,?)");
    const deleteTriStmt = this.stmt("INSERT INTO docs_tri(docs_tri,rowid,text) VALUES('delete',?,?)");
    const deleteDocStmt = this.stmt('DELETE FROM docs WHERE id=?');
    let removed = 0;
    for (const row of selectStmt.iterate(key) as Iterable<{ id: number; text: string }>) {
      deleteTermsStmt.run(row.id, encodeTerms(row.text));
      deleteTriStmt.run(row.id, normalizeLiteral(row.text));
      deleteDocStmt.run(row.id);
      removed += 1;
    }
    this.cachedDocuments = Math.max(0, this.cachedDocuments - removed);
  }

  private async deleteDocsBatched(where: 'file_id' | 'session_id', key: string | number): Promise<boolean> {
    const db = this.db;
    const selectBatch = this.stmt(`SELECT id FROM docs WHERE ${where}=? LIMIT 128`);
    while (!this.closed && !this.options.isStopped?.()) {
      if (this.walStuck) return false;
      const docs = selectBatch.all(key) as { id: number }[];
      if (docs.length === 0) return true;
      db.exec('BEGIN');
      try {
        for (const doc of docs) this.deleteDocs('id', doc.id);
        this.bumpGeneration();
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); this.countsDirty = true; throw error; }
      this.afterCommit();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    return false;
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
    } finally { await fd.close(); }
  }

  reconcileSessions(current: ReadonlySet<string>): Promise<boolean> {
    const task = this.syncQueue.catch(() => {}).then(async () => {
      for (const id of this.pendingSessions.keys()) if (!current.has(id)) this.pendingSessions.delete(id);
      let after = '';
      while (!this.closed && !this.options.isStopped?.()) {
        const batch = this.db.prepare('SELECT id FROM sessions WHERE id>? ORDER BY id LIMIT 100')
          .all(after) as { id: string }[];
        if (batch.length === 0) return true;
        for (const { id } of batch) {
          if (!current.has(id) && !await this.removeSession(id)) return false;
          after = id;
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      return false;
    });
    this.syncQueue = task;
    return task;
  }

  private async removeSession(id: string): Promise<boolean> {
    const db = this.db;
    while (!this.closed && !this.options.isStopped?.()) {
      if (this.walStuck) return false;
      const docs = db.prepare('SELECT id FROM docs WHERE session_id=? LIMIT 128').all(id) as { id: number }[];
      const file = docs.length > 0 ? undefined : db.prepare('SELECT id,path FROM files WHERE session_id=? LIMIT 1')
        .get(id) as { id: number; path: string } | undefined;
      db.exec('BEGIN');
      try {
        for (const doc of docs) this.deleteDocs('id', doc.id);
        if (file) {
          db.prepare('DELETE FROM turn_openers WHERE file_id=? AND idx IN (SELECT idx FROM turn_openers WHERE file_id=? LIMIT 256)')
            .run(file.id, file.id);
          if (!db.prepare('SELECT 1 FROM turn_openers WHERE file_id=? LIMIT 1').get(file.id)) {
            db.prepare('DELETE FROM file_failures WHERE path=?').run(file.path);
            db.prepare('DELETE FROM files WHERE id=?').run(file.id);
          }
        } else if (docs.length === 0) {
          const removed = Number(this.stmt('DELETE FROM sessions WHERE id=?').run(id).changes);
          this.cachedSessions = Math.max(0, this.cachedSessions - removed);
        }
        this.bumpGeneration();
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); this.countsDirty = true; throw error; }
      this.afterCommit();
      if (docs.length === 0 && !file) { this.pendingSessions.delete(id); return true; }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    return false;
  }

  syncSession(session: SqliteSessionInput, retryOnWalRecovery = true): Promise<boolean> {
    const task = this.syncQueue.catch(() => {}).then(() => this.syncSessionInner(session, retryOnWalRecovery));
    this.syncQueue = task;
    return task;
  }

  retireSession(sessionId: string): Promise<boolean> {
    this.pendingSessions.delete(sessionId);
    const task = this.syncQueue.catch(() => {}).then(() => this.removeSession(sessionId));
    this.syncQueue = task;
    return task;
  }

  private async syncSessionInner(session: SqliteSessionInput, retryOnWalRecovery: boolean): Promise<boolean> {
    if (this.closed) throw new Error('search index is closed');
    const pause = (): false => {
      if (retryOnWalRecovery) this.pendingSessions.set(session.id, session);
      return false;
    };
    if (this.options.isStopped?.()) return false;
    if (this.walStuck) return pause();
    const id = await identity(session.dir);
    if (id === undefined) return this.removeSession(session.id);
    const db = this.db;
    const updatedAt = toSqliteInt(session.updatedAt);
    const existing = this.stmt('SELECT workspace_id,title,identity,dir,updated_at FROM sessions WHERE id=?').get(session.id) as
      { workspace_id: string; title: string; identity: string; dir: string; updated_at: number } | undefined;
    const fastMetaUnchanged =
      existing !== undefined &&
      existing.identity === id &&
      existing.dir === session.dir &&
      existing.workspace_id === session.workspaceId &&
      existing.updated_at === updatedAt &&
      !this.indexSubagents &&
      session.title !== undefined &&
      existing.title === session.title;
    const { title, branchAgents } = fastMetaUnchanged
      ? { title: existing.title, branchAgents: EMPTY_BRANCH_AGENTS }
      : await sessionMetaInfo(session.dir, this.indexSubagents);
    if (existing !== undefined && (existing.identity !== id || existing.dir !== session.dir)) {
      if (!await this.removeSession(session.id)) return this.walStuck ? pause() : false;
    }
    const rowUnchanged =
      existing !== undefined &&
      existing.identity === id &&
      existing.dir === session.dir &&
      existing.workspace_id === session.workspaceId &&
      existing.updated_at === updatedAt &&
      existing.title === title;
    if (!rowUnchanged) {
      db.exec('BEGIN');
      try {
        const inserted = existing === undefined || existing.identity !== id || existing.dir !== session.dir;
        this.stmt('INSERT INTO sessions(id,workspace_id,title,dir,identity,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET workspace_id=excluded.workspace_id,title=excluded.title,dir=excluded.dir,identity=excluded.identity,updated_at=excluded.updated_at')
          .run(session.id, session.workspaceId, title, session.dir, id, updatedAt);
        if (inserted) this.cachedSessions += 1;
        if (existing === undefined || existing.title !== title || existing.identity !== id) {
          if (existing !== undefined && existing.identity === id) {
            const oldTitle = this.stmt("SELECT id FROM docs WHERE session_id=? AND role='title'")
              .get(session.id) as { id: number } | undefined;
            if (oldTitle) this.deleteDocs('id', oldTitle.id);
            this.bumpGeneration();
          }
          if (title) this.insertDoc(null, session.id, -1, 0, 'title', updatedAt, undefined, undefined, title);
        }
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); this.countsDirty = true; throw error; }
    }
    const normalizedSession = updatedAt === session.updatedAt ? session : { ...session, updatedAt };
    const files = await wireFiles(session.dir, this.indexSubagents);
    for (const file of files) {
      if (this.options.isStopped?.()) return false;
      if (this.walStuck) return pause();
      await this.syncFile(normalizedSession, file.path, file.agentId, branchAgents.has(file.agentId));
    }
    if (this.walStuck) return pause();
    const paths = new Set(files.map((file) => file.path));
    const stored = this.stmt('SELECT id,path,agent_id,policy FROM files WHERE session_id=?').all(session.id) as {
      id: number; path: string; agent_id: string; policy: string;
    }[];
    for (const file of stored) {
      if (paths.has(file.path)) continue;
      if (!this.indexSubagents && file.agent_id !== 'main') {
        if (file.policy === 'skip') continue;
        if (file.policy === 'quarantined') {
          if (db.prepare('SELECT 1 FROM docs WHERE file_id=? LIMIT 1').get(file.id)) {
            if (!await this.deleteDocsBatched('file_id', file.id)) return this.walStuck ? pause() : false;
          }
          continue;
        }
        if (await stat(file.path).then((info) => info.isFile(), () => false)) {
          await this.syncFile(normalizedSession, file.path, file.agent_id, false);
          continue;
        }
      }
      if (!await this.removeFile(file.id)) return this.walStuck ? pause() : false;
    }
    return true;
  }

  private async removeFile(fileId: number): Promise<boolean> {
    if (!await this.deleteDocsBatched('file_id', fileId)) return false;
    const db = this.db;
    db.exec('BEGIN');
    try {
      db.prepare('DELETE FROM turn_openers WHERE file_id=?').run(fileId);
      db.prepare('DELETE FROM files WHERE id=?').run(fileId);
      this.bumpGeneration();
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); this.countsDirty = true; throw error; }
    this.afterCommit();
    return true;
  }

  private async syncFile(session: SqliteSessionInput, path: string, agentId: string, isBranch = false): Promise<void> {
    const db = this.db;
    let st = await stat(path);
    let fileSize = toSqliteInt(st.size);
    let file = this.stmt('SELECT * FROM files WHERE path=?').get(path) as FileRow | undefined;
    const policy = agentId === 'main' || this.indexSubagents ? 'full' : 'skip';
    if (policy === 'skip') {
      if (file?.policy === 'quarantined') {
        if (db.prepare('SELECT 1 FROM docs WHERE file_id=? LIMIT 1').get(file.id)) {
          await this.deleteDocsBatched('file_id', file.id);
        }
      } else if (file?.policy !== 'skip') {
        if (file && !await this.removeFile(file.id)) return;
        db.prepare("INSERT INTO files(session_id,agent_id,path,ino,size,mtime_ms,offset,tail_hash,turn_next,turn_has,step_state,policy) VALUES(?,?,?,?,?,?,0,NULL,0,0,?,'skip')")
          .run(session.id, agentId, path, String(st.ino), fileSize, st.mtimeMs, JSON.stringify(EMPTY_STEP));
      } else if (file.size !== fileSize || file.mtime_ms !== st.mtimeMs || file.ino !== String(st.ino)) {
        db.prepare('UPDATE files SET ino=?,size=?,mtime_ms=? WHERE id=?').run(String(st.ino), fileSize, st.mtimeMs, file.id);
      }
      return;
    }
    const failure = this.stmt('SELECT strikes FROM file_failures WHERE path=?').get(path) as { strikes: number } | undefined;
    if (failure && failure.strikes >= QUARANTINE_STRIKES) {
      if (!file) db.prepare("INSERT INTO files(session_id,agent_id,path,ino,size,mtime_ms,offset,tail_hash,turn_next,turn_has,step_state,policy) VALUES(?,?,?,?,?,?,0,NULL,0,0,?,'quarantined')")
        .run(session.id, agentId, path, String(st.ino), fileSize, st.mtimeMs, JSON.stringify(EMPTY_STEP));
      else if (file.policy !== 'quarantined') db.prepare("UPDATE files SET policy='quarantined' WHERE id=?").run(file.id);
      return;
    }
    if (file?.policy === 'quarantined') return;
    if (
      file !== undefined &&
      file.policy === policy &&
      file.offset === fileSize &&
      fileSize === file.size &&
      st.mtimeMs === file.mtime_ms &&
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
      fileSize = toSqliteInt(st.size);
      const changed = file && (fileSize !== file.size || st.mtimeMs !== file.mtime_ms || file.ino !== String(st.ino));
      const replace = file && (fileSize < file.offset || file.policy !== policy || (changed && file.offset > 0 &&
        (file.ino !== String(st.ino) || (fileSize === file.size && st.mtimeMs !== file.mtime_ms) ||
          file.tail_hash !== await this.tailHash(path, file.offset, pinned))));
      if (!replace && file?.offset === fileSize) {
        if (changed) db.prepare('UPDATE files SET size=?,mtime_ms=? WHERE id=?').run(fileSize, st.mtimeMs, file.id);
        return;
      }
      db.prepare("INSERT INTO meta(k,v) VALUES('inflight',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(path);
      if (replace && file) {
        if (!await this.removeFile(file.id)) return;
        file = undefined;
      }
      if (!file) {
        db.prepare("INSERT INTO files(session_id,agent_id,path,ino,size,mtime_ms,offset,tail_hash,turn_next,turn_has,step_state,policy) VALUES(?,?,?,?,?,?,0,NULL,0,0,?,?)")
          .run(session.id, agentId, path, String(st.ino), fileSize, st.mtimeMs, JSON.stringify(EMPTY_STEP), policy);
        file = db.prepare('SELECT * FROM files WHERE path=?').get(path) as unknown as FileRow;
      }
      if (!pinned?.sealed) fd = await open(path, 'r');
      let offset = file.offset;
      let position = offset;
      let pending = Buffer.alloc(0);
      let dropping = false;
      let next = file.turn_next;
      let hasTurn = !!file.turn_has;
      const parsedStep = JSON.parse(file.step_state) as StepTrackerState;
      let step: { begins: number; byUuid: Record<string, number>; byToolCall: Record<string, number> } = {
        begins: parsedStep.begins,
        byUuid: { ...parsedStep.byUuid },
        byToolCall: { ...parsedStep.byToolCall },
      };
      let docs = 0;
      let textBytes = 0;
      let skipped = 0;
      let resetAborted = false;
      const commit = async (): Promise<void> => {
        if (offset === file!.offset) return;
        const hash = await this.tailHash(path, offset, pinned);
        db.prepare('UPDATE files SET ino=?,size=?,mtime_ms=?,offset=?,tail_hash=?,turn_next=?,turn_has=?,step_state=? WHERE id=?')
          .run(String(st.ino), fileSize, st.mtimeMs, toSqliteInt(offset), hash, toSqliteInt(next), Number(hasTurn), JSON.stringify(step), file!.id);
        db.exec('COMMIT');
        file!.offset = offset;
        docs = 0;
        textBytes = 0;
        this.afterCommit();
        await this.options.afterBatch?.();
        db.exec('BEGIN');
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
            skipped++;
          }
          if (!dropping) pending = Buffer.concat([pending, piece]);
          if (nl < 0 || nl >= bytesRead) break;
          const lineOffset = offset;
          offset = position - bytesRead + nl + 1;
          if (pending.length > 0 && !dropping) {
            const line = pending.toString('utf8');
            if (line.includes('"type":"context.append_') || line.includes('"type":"context.undo"') || line.includes('"type":"branch.base"')) {
              const analysis = analyzeWireLine(line);
              if (analysis.turn.kind === 'open' || (analysis.turn.kind === 'ensure' && !hasTurn) || analysis.turn.kind === 'undo' || analysis.turn.kind === 'reset') {
                step = { begins: 0, byUuid: {}, byToolCall: {} };
              }
              if (analysis.turn.kind === 'open') {
                db.prepare('INSERT INTO turn_openers(file_id,idx,turn,anchor) VALUES(?,?,?,?)')
                  .run(file!.id, next, next, Number(analysis.turn.anchor));
                next++;
                hasTurn = true;
              } else if (analysis.turn.kind === 'ensure' && !hasTurn) {
                next++;
                hasTurn = true;
              } else if (analysis.turn.kind === 'undo') {
                const opener = db.prepare('SELECT idx,turn FROM turn_openers WHERE file_id=? AND anchor=1 ORDER BY idx DESC LIMIT 1 OFFSET ?')
                  .get(file!.id, analysis.turn.count - 1) as { idx: number; turn: number } | undefined;
                if (opener) {
                  db.prepare('DELETE FROM turn_openers WHERE file_id=? AND idx>=?').run(file!.id, opener.idx);
                  next = opener.turn;
                  hasTurn = !!(db.prepare('SELECT 1 FROM turn_openers WHERE file_id=? LIMIT 1').get(file!.id));
                }
              } else if (analysis.turn.kind === 'reset') {
                db.exec('ROLLBACK');
                this.countsDirty = true;
                const deleted = await this.deleteDocsBatched('file_id', file!.id);
                if (!deleted) {
                  resetAborted = true;
                  break;
                }
                db.exec('BEGIN');
                db.prepare('DELETE FROM turn_openers WHERE file_id=?').run(file!.id);
                this.bumpGeneration();
                next = 0;
                hasTurn = false;
                docs = 0;
                textBytes = 0;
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
              for (let i = 0; i < messages.length; i++) {
                const message = messages[i]!;
                const text = message.text.replace(BINARY, '[binary]').slice(0,
                  (!isBranch && agentId !== 'main') || message.role === 'tool' ? 4096 : MAX_DOC_TEXT_CHARS);
                if (!text) continue;
                const ordinal = message.stepUuid !== undefined ? step.byUuid[message.stepUuid] :
                  message.toolCallId !== undefined ? step.byToolCall[message.toolCallId] : undefined;
                const turn = hasTurn ? next - 1 : undefined;
                this.insertDoc(file!.id, session.id, lineOffset, i, message.role, message.time ?? session.updatedAt,
                  turn, turn !== undefined && ordinal !== undefined ? `t${turn}.${ordinal}` : undefined, text);
                docs++;
                textBytes += Buffer.byteLength(text);
              }
            }
          }
          pending = Buffer.alloc(0);
          dropping = false;
          start = nl + 1;
          if (docs >= (this.options.batchMaxDocs?.() ?? MAX_BATCH_DOCS) ||
            textBytes >= (this.options.batchMaxChars?.() ?? MAX_BATCH_CHARS)) await commit();
          if (this.walStuck || resetAborted) break;
        }
        if (pending.length > MAX_LINE) { dropping = true; pending = Buffer.alloc(0); skipped++; }
      };
      db.exec('BEGIN');
      try {
        if (pinned?.sealed) {
          if (position < st.size) {
            for await (const raw of pinned.read({ start: position, end: st.size - 1 }, { chunkBytes: CHUNK })) {
              if (this.walStuck || resetAborted) break;
              if (!raw.byteLength) continue;
              await consumeChunk(raw, raw.byteLength);
              if (resetAborted) break;
            }
          }
        } else {
          const chunk = Buffer.allocUnsafe(CHUNK);
          while (position < st.size && !this.walStuck && !resetAborted) {
            const { bytesRead } = await fd!.read(chunk, 0, Math.min(CHUNK, st.size - position), position);
            if (!bytesRead) break;
            await consumeChunk(chunk, bytesRead);
          }
        }
        if (!resetAborted) {
          if (skipped) db.prepare("INSERT INTO meta(k,v) VALUES('skipped_lines',?) ON CONFLICT(k) DO UPDATE SET v=CAST(v AS INTEGER)+excluded.v")
            .run(String(skipped));
          await commit();
          db.exec('COMMIT');
        }
        db.exec('BEGIN');
        try {
          db.prepare("DELETE FROM meta WHERE k='inflight' AND v=?").run(path);
          if (!this.walStuck && !resetAborted && file.offset === st.size) db.prepare('DELETE FROM file_failures WHERE path=?').run(path);
          db.exec('COMMIT');
        } catch (error) { db.exec('ROLLBACK'); throw error; }
      } catch (error) {
        if (db.isTransaction) { db.exec('ROLLBACK'); this.countsDirty = true; }
        db.prepare("DELETE FROM meta WHERE k='inflight' AND v=?").run(path);
        throw error;
      }
    } finally {
      await fd?.close();
      pinned?.close();
      await storage?.close();
    }
  }

  async search(q: NormalizedQuery, pageToken?: string, budgets: SearchBudgets = DEFAULT_SEARCH_BUDGETS,
    budget: SqliteQueryBudget = queryBudget(budgets)): Promise<SqliteSearchResult> {
    const db = this.db;
    const generation = this.generation;
    const page = decodePageToken(q, 'index', pageToken, generation);
    const { deadlineAt } = budget;
    if (Date.now() >= deadlineAt || budget.textCharsLeft < 0) return { rows: [], hasMore: false, incomplete: 'deadline' };
    budgets = { ...budgets, maxTextHits: Math.min(budgets.maxTextHits, budget.candidatesLeft),
      literalCandidateCap: Math.min(budgets.literalCandidateCap, budget.candidatesLeft) };
    let incomplete: GlobalSearchIncomplete | undefined;
    const terms = q.termsQuery ?? [...new Set(tokenize(q.query))];
    const literal = q.literalQuery ?? normalizeLiteral(q.query);
    let matchedIds: { rowid: number; rank?: number }[];
    const filters: string[] = [];
    const filterValues: (string | number)[] = [];
    if (q.container?.sessionId !== undefined) { filters.push('d.session_id=?'); filterValues.push(q.container.sessionId); }
    if (q.container?.agentId !== undefined) {
      filters.push("d.role!='title' AND f.agent_id=?"); filterValues.push(q.container.agentId);
    }
    if (q.workspaceId !== undefined) { filters.push('s.workspace_id=?'); filterValues.push(q.workspaceId); }
    if (q.role !== undefined) { filters.push('d.role=?'); filterValues.push(q.role); }
    if (q.historyPlan !== undefined) filters.push("d.role!='title'");
    if (q.startTime !== undefined) { filters.push('d.time>=?'); filterValues.push(q.startTime); }
    if (q.endTime !== undefined) { filters.push('d.time<=?'); filterValues.push(q.endTime); }
    const ranked = q.mode === 'terms' && q.sort === 'score' && filters.length === 0;
    if (q.role === undefined && q.includeToolOutput !== true) filters.push("d.role!='tool'");
    const joins = (table: string) => `JOIN docs d ON d.id=${table}.rowid
      JOIN sessions s ON s.id=d.session_id LEFT JOIN files f ON f.id=d.file_id`;
    const scopedWhere = filters.length > 0 ? ` AND ${filters.join(' AND ')}` : '';
    if (q.mode === 'terms') {
      if (terms.length === 0) matchedIds = [];
      else {
        const expression = terms.map((term) => quoteTerm(encodeTerm(term))).join(q.op === 'OR' ? ' OR ' : ' AND ');
        if (ranked) {
          matchedIds = db.prepare(`SELECT docs_terms.rowid, docs_terms.rank FROM docs_terms
            ${scopedWhere ? "JOIN docs d ON d.id=docs_terms.rowid" : ''}
            WHERE docs_terms MATCH ?${scopedWhere} ORDER BY rank LIMIT ?`)
            .all(expression, Math.min(budgets.maxTextHits, 64) + 1) as { rowid: number; rank: number }[];
        } else if (q.sort === 'time_desc' && page.kind === 'first' && q.historyPlan === undefined) {
          matchedIds = db.prepare(`SELECT docs_terms.rowid FROM docs_terms ${joins('docs_terms')}
            WHERE docs_terms MATCH ?${scopedWhere}
            ORDER BY d.time DESC, CASE WHEN d.role='title'
              THEN char(0)||'title'||char(92)||d.session_id
              ELSE d.session_id||'/'||f.agent_id||'/'||
                CASE WHEN f.path=s.dir||char(92)||'wire.jsonl' OR f.path=s.dir||'/wire.jsonl'
                  THEN 'root' ELSE 'agents' END||':'||d.line_offset||':'||d.ord END ASC LIMIT ?`)
            .all(expression, ...filterValues, Math.min(65, budgets.maxTextHits + 1)) as { rowid: number }[];
        } else {
          matchedIds = db.prepare(`SELECT docs_terms.rowid FROM docs_terms ${joins('docs_terms')}
            WHERE docs_terms MATCH ?${scopedWhere} LIMIT ?`)
            .all(expression, ...filterValues, budgets.maxTextHits + 1) as { rowid: number }[];
        }
      }
    } else if (Array.from(literal).length >= 3) {
      matchedIds = db.prepare(`SELECT docs_tri.rowid FROM docs_tri ${joins('docs_tri')}
        WHERE docs_tri MATCH ?${scopedWhere} LIMIT ?`)
        .all(quoteTerm(literal), ...filterValues, budgets.literalCandidateCap + 1) as { rowid: number }[];
    } else {
      const cjk = /^[\u3400-\u9FFF\u3040-\u30FF\uFF00-\uFFEF]{2}$/.test(literal);
      matchedIds = cjk
        ? db.prepare(`SELECT docs_terms.rowid FROM docs_terms ${joins('docs_terms')}
          WHERE docs_terms MATCH ?${scopedWhere} LIMIT ?`)
          .all(quoteTerm(encodeTerm(literal)), ...filterValues, budgets.literalCandidateCap + 1) as { rowid: number }[]
        : db.prepare(`SELECT d.id AS rowid FROM docs d JOIN sessions s ON s.id=d.session_id
          LEFT JOIN files f ON f.id=d.file_id WHERE 1=1${scopedWhere} LIMIT ?`)
          .all(...filterValues, budgets.literalCandidateCap + 1) as { rowid: number }[];
    }
    const cap = ranked ? Math.min(budgets.maxTextHits, 64) :
      q.mode === 'terms' ? budgets.maxTextHits : budgets.literalCandidateCap;
    if (matchedIds.length > cap) { matchedIds.length = cap; incomplete = 'candidate_cap'; }
    budget.candidatesLeft -= matchedIds.length;
    const rows: { key: string; value: MessageDoc | TitleDoc; score: number }[] = [];
    const DF_COUNT_CAP = 10_000;
    let N = 0;
    if (q.mode === 'terms' && !ranked) {
      if (Date.now() > deadlineAt - 25) {
        incomplete ??= 'deadline';
      } else {
        N = (db.prepare(`SELECT count(*) AS n FROM (SELECT 1 FROM docs d
          JOIN sessions s ON s.id=d.session_id LEFT JOIN files f ON f.id=d.file_id
          WHERE 1=1${scopedWhere} LIMIT ?)`).get(...filterValues, DF_COUNT_CAP) as { n: number }).n;
      }
    }
    const dfs = new Map<string, number>();
    if (q.mode === 'terms' && !ranked && N > 0) for (const term of terms) {
      if (Date.now() > deadlineAt - 25) { incomplete ??= 'deadline'; break; }
      dfs.set(term, (db.prepare(`SELECT count(*) AS n FROM (SELECT 1 FROM docs_terms ${joins('docs_terms')}
        WHERE docs_terms MATCH ?${scopedWhere} LIMIT ?)`)
        .get(quoteTerm(encodeTerm(term)), ...filterValues, DF_COUNT_CAP) as { n: number }).n);
    }
    const candidate = db.prepare('SELECT d.*,s.workspace_id,s.title,s.identity,s.dir,f.agent_id,f.path FROM docs d JOIN sessions s ON s.id=d.session_id LEFT JOIN files f ON f.id=d.file_id WHERE d.id=?');
    for (const { rowid, rank } of matchedIds) {
      if (Date.now() > deadlineAt - 25) { incomplete ??= 'deadline'; break; }
      const hit = candidate.get(rowid) as { id: number; file_id: number | null; session_id: string; line_offset: number; ord: number;
          role: MessageDoc['role'] | 'title'; time: number; turn: number | null; step_id: string | null;
          text: string; workspace_id: string; title: string; identity: string; dir: string;
          agent_id: string | null; path: string | null } | undefined;
      if (!hit) continue;
      const value: MessageDoc | TitleDoc = hit.role === 'title'
        ? { kind: 'title', sessionId: hit.session_id, workspaceId: hit.workspace_id, sessionTitle: hit.title,
          sessionIdentity: hit.identity, agentId: '', role: 'title', text: hit.text, time: hit.time }
        : { kind: 'message', sessionId: hit.session_id, workspaceId: hit.workspace_id,
          sessionTitle: hit.title, sessionIdentity: hit.identity, agentId: hit.agent_id!, role: hit.role,
          text: hit.text, time: hit.time, turn: hit.turn ?? undefined, stepId: hit.step_id ?? undefined };
      const tokens = q.mode === 'terms' && !ranked ? tokenize(hit.text) : [];
      let score = rank === undefined ? 0 : -rank;
      if (tokens.length > 0) for (const term of terms) {
        const frequency = tokens.filter((token) => token === term).length;
        if (frequency) score += (frequency / tokens.length) * Math.log(1 + N / (dfs.get(term) || 1));
      }
      rows.push({ key: hit.role === 'title' ? `\0title\\${hit.session_id}` :
        `${hit.session_id}/${hit.agent_id}/${hit.path === join(hit.dir, 'wire.jsonl') ? 'root' : 'agents'}:${hit.line_offset}:${hit.ord}`,
      value, score });
    }
    const matched = matchDocs(q, rows, page.kind === 'keyset' ? page.boundary : undefined, budget);
    incomplete ??= matched.incomplete;
    const valid: MatchedRow[] = [];
    const identities = new Map<string, Promise<string | undefined>>();
    for (let offset = 0; offset < matched.rows.length; offset += 16) {
      const batch = matched.rows.slice(offset, offset + 16);
      const verified = await this.verifySources(batch, budget, identities);
      if (verified === undefined) { incomplete = 'deadline'; break; }
      for (let i = 0; i < batch.length; i++) if (verified[i]) valid.push(batch[i]!);
    }
    const { pageRows, hasMore } = paginateRows(q, page, valid);
    return { rows: pageRows, hasMore, incomplete,
      pageToken: hasMore ? encodePageToken(q, 'index', boundaryOf(q, pageRows.at(-1)!), generation) : undefined };
  }

  private async verifySources(rows: readonly MatchedRow[], budget: SqliteQueryBudget,
    identities: Map<string, Promise<string | undefined>>): Promise<boolean[] | undefined> {
    if (Date.now() >= budget.deadlineAt) return undefined;
    const sources = this.db.prepare('SELECT dir,identity FROM sessions WHERE id=?');
    const checks = rows.map((row) => {
      const source = sources.get(row.value.sessionId) as { dir: string; identity: string } | undefined;
      if (!source || source.identity !== row.value.sessionIdentity) return Promise.resolve(false);
      let check = identities.get(source.dir);
      if (!check) {
        check = (this.options.sourceIdentity ?? identity)(source.dir);
        identities.set(source.dir, check);
      }
      return check.then((current) => current === source.identity);
    });
    return beforeDeadline(Promise.all(checks), budget.deadlineAt);
  }

  async sourcesCurrent(rows: readonly MatchedRow[], budget: SqliteQueryBudget): Promise<boolean | undefined> {
    const identities = new Map<string, Promise<string | undefined>>();
    for (let offset = 0; offset < rows.length; offset += 16) {
      const verified = await this.verifySources(rows.slice(offset, offset + 16), budget, identities);
      if (verified === undefined) return undefined;
      if (!verified.every(Boolean)) return false;
    }
    return true;
  }
}
