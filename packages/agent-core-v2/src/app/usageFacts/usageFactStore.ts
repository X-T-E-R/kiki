import { createHash } from 'node:crypto';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { createDecorator, ref, type LiveRef } from '#/_base/di/instantiation';
import { Disposable, type IDisposable } from '#/_base/di/lifecycle';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { LifecycleScope } from '#/app/scopes';
import { ILogService } from '#/_base/log/log';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { ISessionManager } from '#/app/sessionManager/sessionManager';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { readCachedColdSessionMeta } from '#/session/sessionMetadata/coldSessionMetaRead';
import type { SessionSummary } from '#/app/sessionIndex/sessionIndex';
import { normalizeUsageFact, type UsageFact, type UsageFactTotals } from '#/agent/usage/usageFact';
import { UsageJsonStream, type UsageFactJsonObserver } from '#/agent/usage/usageJson';
import { parseWireAgentScope } from '#/agent/usage/wireAgentScope';
import { IAppendLogStore, type AppendLogCommit } from '#/persistence/interface/appendLogStore';
import { IFileSystemStorageService } from '#/persistence/interface/storage';
import { IUsageReadModel, type UsageImportProgress, type UsageReadModelSession, type UsageSourcePage } from '#/persistence/interface/usageReadModel';
import { AGENT_WIRE_RECORD_KEY, type WireRecord } from '#/wire/record';

export interface UsageFactCheckpoint {
  readonly generation: string;
  readonly offset: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly boundaryHash: string;
  readonly valid: boolean;
}

/** Read coverage is independent of canonical coverage. An incomplete read resumes through nextCursor or source import progress; only a fully validated batch publishes facts. */
export interface UsageFactSnapshot {
  readonly checkpoint?: UsageFactCheckpoint;
  readonly records: readonly UsageFact[];
  readonly readComplete?: boolean;
  readonly nextCursor?: string;
}
export interface UsageFactReadBudget { remainingRecords: number }
export interface UsageFactReadOptions { readonly budget?: UsageFactReadBudget; readonly cursor?: string; readonly pageSize?: number }
export interface UsageFactRange { readonly startAt?: number; readonly endAt?: number }
export interface IUsageFactStore {
  readonly _serviceBrand: undefined;
  setSessionPrivacy(summary: SessionSummary): Promise<void>;
  journalSize(scope: string, signal?: AbortSignal): Promise<number>;
  checkpoint(scope: string, signal?: AbortSignal): Promise<UsageFactCheckpoint | undefined>;
  read(scope: string, range?: UsageFactRange, signal?: AbortSignal, options?: UsageFactReadOptions): Promise<UsageFactSnapshot>;
  summary(scope: string, signal?: AbortSignal, options?: UsageFactReadOptions): Promise<{ checkpoint?: UsageFactCheckpoint; totals?: UsageFactTotals; readComplete?: boolean }>;
  commit(scope: string, start: number, checkpoint: UsageFactCheckpoint, records: readonly UsageFact[]): Promise<void>;
}
export const IUsageFactStore = createDecorator<IUsageFactStore>('usageFactStore');
interface FactBatch { readonly version: 1; readonly start: number; readonly checkpoint: UsageFactCheckpoint; readonly records: readonly UsageFact[] }
const LOG = 'facts.jsonl';
class FactBudgetReached extends Error {}
export class UsageFactCursorChangedError extends Error { constructor() { super('Usage fact cursor changed'); } }

const PRIVACY_CACHE_MAX_ENTRIES = 2048;
const EMPTY_COMMIT_COALESCE_MS = 2_000;
const RETAINED_LOG_MAX_ENTRIES = 64;
const RETAINED_LOG_IDLE_MS = 30_000;

interface PendingEmptyCommit {
  start: number;
  position: AppendLogCommit;
  timer?: ReturnType<typeof setTimeout>;
}

interface RetainedLogEntry {
  readonly directory: string;
  readonly owner: IDisposable;
  activeCount: number;
  timer?: ReturnType<typeof setTimeout>;
  retired: boolean;
}

export class UsageFactStore extends Disposable implements IUsageFactStore {
  declare readonly _serviceBrand: undefined;
  private readonly operations = new Map<string, Promise<unknown>>();
  private readonly pendingEmpty = new Map<string, PendingEmptyCommit>();
  private readonly retainedLogs = new Map<string, RetainedLogEntry>();
  private readonly damaged = new Set<string>();
  private readonly gappedSizes = new Map<string, number>();
  private readonly privacyEpochs = new Map<string, number>();
  private readonly privateSessions = new Map<string, Promise<string | undefined>>();
  private readonly privacyCache = new Map<string, { fingerprint: string; epoch: number; private: boolean; agentIds: ReadonlySet<string>; session?: UsageReadModelSession }>();
  private readonly privacyFlights = new Map<string, { fingerprint: string; epoch: number; result: Promise<boolean | undefined> }>();
  private disposed = false;
  private lastReadOnlyProjectionLogAt = 0;
  private logPendingProjection(error: unknown): void {
    const code = error !== null && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
    if (code === 'usage.read_only') {
      const now = Date.now();
      if (now - this.lastReadOnlyProjectionLogAt < 60_000) return;
      this.lastReadOnlyProjectionLogAt = now;
      this.log.debug('Usage projection pending in follower process; canonical source remains recoverable');
      return;
    }
    this.log.warn('Usage projection pending; canonical source remains recoverable', error);
  }
  constructor(
    @IAppendLogStore private readonly logs: IAppendLogStore,
    @IFileSystemStorageService private readonly storage: IFileSystemStorageService,
    @IUsageReadModel private readonly model: IUsageReadModel,
    @ILogService private readonly log: ILogService,
    @IAtomicDocumentStore private readonly documents: IAtomicDocumentStore,
    @ref(ISessionManager) private readonly sessions?: LiveRef<ISessionManager>,
  ) {
    super();
    this._register(logs.registerProjection({
      key: AGENT_WIRE_RECORD_KEY,
      prepare: (scope, records) => {
        const facts: UsageFact[] = [];
        let valid = true;
        const sourceAgentId = scope.slice(scope.lastIndexOf('/') + 1);
        for (const value of records) {
          if (value === null || typeof value !== 'object') continue;
          const raw = value as WireRecord;
          if (raw.type !== 'usage.record') continue;
          const fact = normalizeUsageFact(raw, sourceAgentId);
          if (fact === undefined) valid = false; else facts.push(fact);
        }
        return { facts, valid };
      },
      commit: (position, value) => {
        this.onProjectionCommit(position, value.facts, value.valid);
        return Promise.resolve();
      },
      onError: (error) => { this.logPendingProjection(error); },
    }));
  }
  private onProjectionCommit(position: AppendLogCommit, facts: readonly UsageFact[], valid: boolean): void {
    const scope = position.scope;
    if (facts.length === 0 && valid && !position.rewrite && !this.damaged.has(scope)) {
      const existing = this.pendingEmpty.get(scope);
      if (existing !== undefined) {
        clearTimeout(existing.timer);
        if (existing.position.generation === position.generation && existing.position.end === position.start) {
          existing.position = position;
          existing.timer = this.armEmptyCommitTimer(scope, existing);
          return;
        }
        this.pendingEmpty.delete(scope);
        void this.enqueueCommitWritten(existing.start, existing.position, [], true);
      }
      const entry: PendingEmptyCommit = { start: position.start, position };
      entry.timer = this.armEmptyCommitTimer(scope, entry);
      this.pendingEmpty.set(scope, entry);
      return;
    }
    const existing = this.takePendingEmpty(scope);
    let effectiveStart = position.start;
    if (existing !== undefined) {
      if (!position.rewrite && existing.position.generation === position.generation && existing.position.end === position.start) {
        effectiveStart = existing.start;
      } else if (!position.rewrite && position.start > 0) {
        void this.enqueueCommitWritten(existing.start, existing.position, [], true);
      }
    }
    void this.enqueueCommitWritten(effectiveStart, position, facts, valid);
  }
  private armEmptyCommitTimer(scope: string, entry: PendingEmptyCommit): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      if (this.disposed || this.pendingEmpty.get(scope) !== entry) return;
      this.pendingEmpty.delete(scope);
      void this.enqueueCommitWritten(entry.start, entry.position, [], true);
    }, EMPTY_COMMIT_COALESCE_MS);
    timer.unref?.();
    return timer;
  }
  private takePendingEmpty(scope: string): { readonly start: number; readonly position: AppendLogCommit } | undefined {
    const entry = this.pendingEmpty.get(scope);
    if (entry === undefined) return undefined;
    clearTimeout(entry.timer);
    this.pendingEmpty.delete(scope);
    return { start: entry.start, position: entry.position };
  }
  private enqueueCommitWritten(start: number, position: AppendLogCommit, records: readonly UsageFact[], valid: boolean): Promise<void> {
    return this.exclusive(position.scope, () => this.commitWritten(start, position, records, valid)).catch((error: unknown) => {
      this.logPendingProjection(error);
    });
  }
  private flushPendingEmpty(scope: string): Promise<void> | undefined {
    const pending = this.takePendingEmpty(scope);
    if (pending === undefined) return undefined;
    return this.enqueueCommitWritten(pending.start, pending.position, [], true);
  }
  private acquireRetainedLog(directory: string): RetainedLogEntry {
    const existing = this.retainedLogs.get(directory);
    if (existing !== undefined) {
      if (existing.timer !== undefined) {
        clearTimeout(existing.timer);
        existing.timer = undefined;
      }
      this.retainedLogs.delete(directory);
      this.retainedLogs.set(directory, existing);
      existing.activeCount += 1;
      return existing;
    }
    if (this.retainedLogs.size >= RETAINED_LOG_MAX_ENTRIES) {
      for (const candidate of this.retainedLogs.values()) {
        if (candidate.activeCount === 0) {
          void this.evictRetainedLog(candidate);
          break;
        }
      }
    }
    const entry: RetainedLogEntry = {
      directory,
      owner: this.logs.acquire(directory, LOG),
      activeCount: 1,
      retired: false,
    };
    this.retainedLogs.set(directory, entry);
    return entry;
  }
  private evictRetainedLog(entry: RetainedLogEntry): Promise<void> {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    if (this.retainedLogs.get(entry.directory) === entry) {
      this.retainedLogs.delete(entry.directory);
    }
    if (entry.retired) return Promise.resolve();
    entry.retired = true;
    return Promise.resolve(entry.owner.dispose()).catch(() => undefined);
  }
  private async releaseRetainedLog(entry: RetainedLogEntry, discard: boolean): Promise<void> {
    entry.activeCount -= 1;
    if (entry.activeCount > 0) return;
    if (discard || this.disposed || this.retainedLogs.get(entry.directory) !== entry) {
      await this.evictRetainedLog(entry);
      return;
    }
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      if (entry.activeCount === 0) void this.evictRetainedLog(entry);
    }, RETAINED_LOG_IDLE_MS);
    entry.timer.unref?.();
    await this.trimIdleRetainedLogs();
  }
  private async trimIdleRetainedLogs(): Promise<void> {
    if (this.retainedLogs.size <= RETAINED_LOG_MAX_ENTRIES) return;
    const evictions: Promise<void>[] = [];
    for (const candidate of this.retainedLogs.values()) {
      if (this.retainedLogs.size <= RETAINED_LOG_MAX_ENTRIES) break;
      if (candidate.activeCount === 0) evictions.push(this.evictRetainedLog(candidate));
    }
    if (evictions.length > 0) await Promise.allSettled(evictions);
  }
  private async releaseAllRetainedLogs(): Promise<void> {
    const entries = [...this.retainedLogs.values()];
    this.retainedLogs.clear();
    await Promise.allSettled(entries.map((entry) => this.evictRetainedLog(entry)));
  }
  override async dispose(): Promise<void> {
    this.disposed = true;
    await super.dispose();
    const pending = [...this.pendingEmpty.values()];
    this.pendingEmpty.clear();
    for (const entry of pending) {
      clearTimeout(entry.timer);
      void this.enqueueCommitWritten(entry.start, entry.position, [], true);
    }
    while (this.operations.size > 0) await Promise.allSettled(this.operations.values());
    await this.releaseAllRetainedLogs();
    this.gappedSizes.clear();
    this.privacyCache.clear();
    this.privacyFlights.clear();
    this.privateSessions.clear();
    this.privacyEpochs.clear();
  }
  async setSessionPrivacy(summary: SessionSummary): Promise<void> {
    const key = `${summary.workspaceId}/${summary.id}`;
    const session = `sessions/${key}`;
    this.privacyEpochs.set(session, (this.privacyEpochs.get(session) ?? 0) + 1);
    if (summary.private === true) {
      const prefix = `${session}/agents/`;
      for (const [scope, entry] of this.pendingEmpty) {
        if (scope.startsWith(prefix)) {
          clearTimeout(entry.timer);
          this.pendingEmpty.delete(scope);
        }
      }
    }
    const fingerprint = summary.private === true ? this.stateFingerprint(session) : undefined;
    if (fingerprint !== undefined) this.privateSessions.set(key, fingerprint);
    else this.privateSessions.delete(key);
    await Promise.all([fingerprint, this.model.setSessionPrivacy(summary.workspaceId, summary.id, summary.private === true)]);
  }
  private sessionEpoch(session: string): number {
    return this.privacyEpochs.get(session) ?? 0;
  }
  private async stateFingerprint(session: string): Promise<string | undefined> {
    if (this.storage.stat !== undefined) {
      const info = await this.storage.stat(session, 'state.json');
      return info === undefined ? undefined : `${info.size}:${info.revision}:${info.identity ?? ''}`;
    }
    const [size, mtime] = await Promise.all([
      this.storage.size(session, 'state.json'),
      this.storage.mtime(session, 'state.json'),
    ]);
    return size === undefined && mtime === undefined ? undefined : `${size ?? -1}:${mtime ?? -1}`;
  }
  private async readLivePrivacy(workspaceId: string, sessionId: string): Promise<boolean | undefined> {
    const live = this.sessions?.current?.get(sessionId);
    if (live === undefined) return undefined;
    try {
      const ctx = live.accessor.get(ISessionContext);
      if (ctx.workspaceId !== workspaceId) return undefined;
      if (typeof ctx.isPrivate === 'function') return ctx.isPrivate();
      return (await live.accessor.get(ISessionMetadata).read()).private === true;
    } catch {
      return undefined;
    }
  }
  private async isPrivate(scope: string): Promise<boolean> {
    const index = scope.lastIndexOf('/agents/');
    const session = index >= 0 ? scope.slice(0, index) : scope;
    const [workspaceId, sessionId] = session.split('/').slice(-2) as [string, string];
    const key = `${workspaceId}/${sessionId}`;
    const livePrivate = await this.readLivePrivacy(workspaceId, sessionId);
    if (livePrivate === true || (livePrivate === false && !this.privateSessions.has(key))) {
      return livePrivate;
    }
    while (true) {
      const epoch = this.sessionEpoch(session);
      const fingerprint = await this.stateFingerprint(session);
      if (epoch !== this.sessionEpoch(session)) continue;
      const fence = this.privateSessions.get(key);
      if (fence !== undefined) {
        const before = await fence;
        if (epoch !== this.sessionEpoch(session)) continue;
        if (fingerprint === before) return true;
      }
      if (fingerprint === undefined) {
        this.privacyCache.delete(session);
        return false;
      }
      const cached = this.privacyCache.get(session);
      if (cached?.fingerprint === fingerprint && cached.epoch === epoch) {
        this.privacyCache.delete(session);
        this.privacyCache.set(session, cached);
        return cached.private;
      }
      let flight = this.privacyFlights.get(session);
      if (flight?.fingerprint !== fingerprint || flight.epoch !== epoch) {
        const result = (async () => {
          const doc = await readCachedColdSessionMeta(this.storage, this.documents, session);
          const value = doc?.private === true;
          const after = await this.stateFingerprint(session);
          if (after !== fingerprint || epoch !== this.sessionEpoch(session)) return undefined;
          if (!value && fence !== undefined) {
            await this.model.setSessionPrivacy(workspaceId, sessionId, false);
            if (epoch !== this.sessionEpoch(session)) return undefined;
            this.privateSessions.delete(key);
          }
          this.privacyCache.delete(session);
          this.privacyCache.set(session, {
            fingerprint,
            epoch,
            private: value,
            agentIds: new Set(Object.keys(doc?.agents ?? {})),
            session: !value && doc !== undefined ? wireSessionOf(workspaceId, sessionId, doc) : undefined,
          });
          if (this.privacyCache.size > PRIVACY_CACHE_MAX_ENTRIES) {
            this.privacyCache.delete(this.privacyCache.keys().next().value!);
          }
          return value;
        })().finally(() => {
          if (this.privacyFlights.get(session)?.result === result) this.privacyFlights.delete(session);
        });
        flight = { fingerprint, epoch, result };
        this.privacyFlights.set(session, flight);
      }
      const value = await flight.result;
      if (value !== undefined && epoch === this.sessionEpoch(session)) return value;
    }
  }
  private async commitWritten(start: number, position: AppendLogCommit, records: readonly UsageFact[], valid: boolean): Promise<void> {
    const mtimeMs = await this.storage.mtime(position.scope, position.key) ?? 0;
    await this.commitBatch(position.scope, start, { generation: position.generation, offset: position.end, size: position.end, mtimeMs, boundaryHash: position.boundaryHash, valid }, records);
  }
  commit(scope: string, start: number, checkpoint: UsageFactCheckpoint, records: readonly UsageFact[]): Promise<void> {
    const pending = this.takePendingEmpty(scope);
    let effectiveStart = start;
    if (pending !== undefined) {
      if (start > 0 && pending.position.generation === checkpoint.generation && pending.position.end === start) {
        effectiveStart = pending.start;
      } else if (start > 0) {
        void this.enqueueCommitWritten(pending.start, pending.position, [], true);
      }
    }
    return this.exclusive(scope, () => this.commitBatch(scope, effectiveStart, checkpoint, records));
  }
  private async resolveWireOwner(scope: string): Promise<{ readonly workspaceId: string; readonly sessionId: string; readonly session?: UsageReadModelSession } | undefined> {
    const owner = parseWireAgentScope(scope);
    if (owner === undefined) return undefined;
    const live = this.sessions?.current?.get(owner.sessionId);
    if (live !== undefined) {
      try {
        const ctx = live.accessor.get(ISessionContext);
        if (ctx.workspaceId === owner.workspaceId) {
          if (ctx.ephemeral === true || ctx.isPrivate?.() === true) return owner;
          const meta = await live.accessor.get(ISessionMetadata).read();
          if (meta.private === true) return owner;
          return { ...owner, session: wireSessionOf(owner.workspaceId, owner.sessionId, meta) };
        }
      } catch (error) {
        this.log.warn('Failed to resolve live session metadata for usage wire owner', { scope, error: String(error) });
        return owner;
      }
    }
    const sessionScope = `sessions/${owner.workspaceId}/${owner.sessionId}`;
    const cached = this.privacyCache.get(sessionScope);
    if (cached !== undefined) {
      return { ...owner, session: cached.private ? undefined : cached.session };
    }
    return owner;
  }
  private async commitBatch(scope: string, start: number, checkpoint: UsageFactCheckpoint, records: readonly UsageFact[]): Promise<void> {
    if (await this.isPrivate(scope)) return;
    const directory = factDirectory(scope);
    const retained = this.acquireRetainedLog(directory);
    let failed = false;
    try {
      const batch: FactBatch = { version: 1, start, checkpoint, records };
      let startOffset: number | undefined;
      if (this.damaged.has(scope)) {
        if (start !== 0) return;
        await this.logs.rewrite(directory, LOG, [batch]);
        await this.model.abandon(scope);
        this.damaged.delete(scope);
        this.gappedSizes.delete(scope);
      } else {
        startOffset = await this.storage.size(directory, LOG) ?? 0;
        this.logs.append(directory, LOG, batch);
        await this.logs.flush(directory, LOG);
      }
      await this.prepare(scope, undefined, undefined, startOffset === undefined ? undefined : { startOffset, start, checkpoint });
    } catch (error) {
      failed = true;
      throw error;
    } finally { await this.releaseRetainedLog(retained, failed); }
  }
  async journalSize(scope: string, signal?: AbortSignal): Promise<number> {
    signal?.throwIfAborted();
    const pending = this.flushPendingEmpty(scope);
    if (await this.isPrivate(scope)) return 0;
    if (pending !== undefined) await abortable(pending, signal);
    return await abortable(this.storage.size(factDirectory(scope), LOG), signal) ?? 0;
  }
  checkpoint(scope: string, signal?: AbortSignal): Promise<UsageFactCheckpoint | undefined> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    void this.flushPendingEmpty(scope);
    return abortable(this.exclusive(scope, async () => {
      signal?.throwIfAborted();
      if (await this.isPrivate(scope)) return undefined;
      await abortable(this.logs.flush(factDirectory(scope), LOG), signal);
      const size = await this.storage.size(factDirectory(scope), LOG) ?? 0;
      const head = await this.model.source(scope, signal);
      if (head === undefined || head.journalOffset !== size || head.checkpoint?.generation !== await this.logs.generation(scope, AGENT_WIRE_RECORD_KEY)) return undefined;
      return head.checkpoint;
    }), signal);
  }
  read(scope: string, range?: UsageFactRange, signal?: AbortSignal, options: UsageFactReadOptions = {}): Promise<UsageFactSnapshot> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    void this.flushPendingEmpty(scope);
    return abortable(this.exclusive(scope, async () => {
      if (await this.isPrivate(scope)) return { records: [] };
      if (!await this.prepare(scope, signal, options.budget)) return { records: [], readComplete: false, nextCursor: options.cursor };
      const head = await this.model.source(scope, signal);
      if (head?.checkpoint === undefined) return { records: [] };
      let offset = 0;
      let until = head.ordinal;
      let checkpoint = head.checkpoint;
      if (options.cursor !== undefined) {
        let cursor: { scope: string; dataGeneration: string; offset: number; until: number; checkpoint: UsageFactCheckpoint; range?: UsageFactRange };
        try { cursor = JSON.parse(options.cursor); } catch { throw new UsageFactCursorChangedError(); }
        if (cursor === null || cursor.scope !== scope || cursor.dataGeneration !== head.dataGeneration || JSON.stringify(cursor.range) !== JSON.stringify(range) || !Number.isSafeInteger(cursor.offset) || cursor.offset < 0 || !Number.isSafeInteger(cursor.until) || cursor.until < cursor.offset || cursor.until > head.ordinal || cursor.checkpoint?.generation !== head.checkpoint.generation) throw new UsageFactCursorChangedError();
        offset = cursor.offset; until = cursor.until; checkpoint = cursor.checkpoint;
      }
      const records: UsageFact[] = [];
      const limit = options.pageSize ?? Infinity;
      let remaining = limit;
      do {
        signal?.throwIfAborted();
        if (offset >= until) return { checkpoint, records };
        const count = Math.min(1000, remaining, options.budget?.remainingRecords ?? Infinity, until - offset);
        if (count <= 0) return { checkpoint, records, readComplete: false, nextCursor: JSON.stringify({ scope, dataGeneration: head.dataGeneration, checkpoint, range, offset, until }) };
        if (options.budget !== undefined) options.budget.remainingRecords -= count;
        let page: Awaited<ReturnType<IUsageReadModel['read']>>;
        try { page = await this.model.read(scope, range, offset, count, signal, until); }
        catch (error) { if (options.budget !== undefined) options.budget.remainingRecords += count; throw error; }
        if (options.budget !== undefined) options.budget.remainingRecords += count - page.records.length;
        if (page.head?.dataGeneration !== head.dataGeneration) throw new UsageFactCursorChangedError();
        records.push(...page.records);
        remaining -= page.records.length;
        if (page.nextOffset === undefined) return { checkpoint, records };
        offset = page.nextOffset;
        await yieldToEventLoop(undefined, { signal });
      } while (offset < until);
      return { checkpoint, records };
    }), signal);
  }
  summary(scope: string, signal?: AbortSignal, options: UsageFactReadOptions = {}): ReturnType<IUsageFactStore['summary']> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    void this.flushPendingEmpty(scope);
    return abortable(this.exclusive(scope, async () => {
      if (await this.isPrivate(scope)) return {};
      if (!await this.prepare(scope, signal, options.budget)) return { readComplete: false };
      const result = await this.model.summary(scope, signal);
      return { checkpoint: result.head?.checkpoint, totals: result.totals };
    }), signal);
  }
  private async prepare(
    scope: string,
    signal?: AbortSignal,
    budget?: UsageFactReadBudget,
    commitHint?: { readonly startOffset: number; readonly start: number; readonly checkpoint: UsageFactCheckpoint },
  ): Promise<boolean> {
    signal?.throwIfAborted();
    const directory = factDirectory(scope);
    await abortable(this.logs.flush(directory, LOG), signal);
    const size = await this.storage.size(directory, LOG) ?? 0;
    if (size === 0) return true;
    let head = await this.model.source(scope, signal);
    let progress = await this.model.progress(scope, signal);
    if (size < (progress?.offset ?? head?.journalOffset ?? 0)) {
      await this.model.invalidate(scope);
      this.gappedSizes.delete(scope);
      progress = undefined;
      head = undefined;
    }
    let offset = progress?.offset ?? head?.journalOffset ?? 0;
    if (offset === size && progress === undefined) {
      this.gappedSizes.delete(scope);
      return true;
    }
    const priorCheckpoint = head?.pendingCheckpoint ?? head?.checkpoint;
    let jumpedGapEnd: number | undefined;
    if (progress === undefined && head !== undefined && head.journalOffset < size) {
      const previous = head.pendingCheckpoint ?? head.checkpoint;
      const hintContiguous = commitHint !== undefined && commitHint.startOffset < size &&
        (commitHint.startOffset === 0 || commitHint.startOffset >= head.journalOffset) &&
        (commitHint.start === 0 || (previous !== undefined && previous.generation === commitHint.checkpoint.generation && commitHint.start === previous.offset));
      if (hintContiguous) {
        offset = commitHint.startOffset;
        const generationReplaced = commitHint.start === 0 && previous?.generation !== commitHint.checkpoint.generation;
        if (!generationReplaced && commitHint.startOffset > head.journalOffset) {
          jumpedGapEnd = commitHint.startOffset;
        }
      } else {
        const scannedGapSize = this.gappedSizes.get(scope);
        if (scannedGapSize === size) return true;
        if (scannedGapSize !== undefined && scannedGapSize > offset && scannedGapSize < size) {
          offset = scannedGapSize;
          jumpedGapEnd = scannedGapSize;
        }
      }
    }
    const wireOwner = await this.resolveWireOwner(scope);
    const scanRange = async (
      startOffset: number,
      endOffset: number,
      initialHead: typeof head,
      initialProgress: typeof progress,
      historicalRescan = false,
    ): Promise<{ readonly sawDiscontinuous: boolean; readonly acceptedAny: boolean }> => {
      let cursor = startOffset;
      let currentProgress = initialProgress;
      let runningCheckpoint = initialHead?.pendingCheckpoint ?? initialHead?.checkpoint;
      let lastPageAccepted = false;
      let sawDiscontinuous = false;
      let acceptedAny = false;
      let ordinal = currentProgress?.ordinal ?? 0;
      let batchStart = currentProgress?.batchStart ?? cursor;
      let queued: UsageFact[] = [];
      let reset = false;
      const observer: UsageFactJsonObserver = {
        reset: () => { queued = []; ordinal = 0; reset = true; },
        record: (raw) => { const fact = raw as unknown as UsageFact; if (!validFact(fact)) throw new SyntaxError('Invalid usage fact'); queued.push(fact); ordinal++; },
      };
      let parser = currentProgress?.parser === undefined ? undefined : UsageJsonStream.resume(currentProgress.parser, observer);
      const pages: UsageSourcePage[] = [];
      const publish = async (): Promise<void> => {
        if (pages.length === 0) return;
        signal?.throwIfAborted();
        const accepted = pages.length === 1 ? await this.model.apply(pages[0]!) : await this.model.applyBatch(pages);
        if (!accepted) throw new UsageFactCursorChangedError();
        pages.length = 0;
        await yieldToEventLoop(undefined, { signal });
      };
      while (cursor < endOffset) {
        signal?.throwIfAborted();
        if ((budget?.remainingRecords ?? Infinity) <= 0) throw new FactBudgetReached();
        const count = Math.min(1 << 20, Math.max(4, (budget?.remainingRecords ?? Infinity) * 16), endOffset - cursor);
        let bytes: Uint8Array = new Uint8Array(0);
        for await (const chunk of this.storage.readStream(directory, LOG, { start: cursor, end: cursor + count - 1 }, { signal, chunkBytes: count })) { bytes = bytes.length === 0 ? chunk : Buffer.concat([bytes, chunk]); }
        if (bytes.length === 0) throw new SyntaxError('Truncated Usage journal');
        let consumed = 0;
        while (consumed < bytes.length) {
          if (parser === undefined) { batchStart = cursor; ordinal = 0; parser = new UsageJsonStream(observer); }
          const newline = bytes.indexOf(10, consumed);
          const end = newline >= 0 ? newline : utf8End(bytes, consumed);
          if (end === consumed && newline < 0) break;
          parser.write(new TextDecoder().decode(bytes.subarray(consumed, end)));
          const delta = end - consumed + Number(newline >= 0);
          cursor += delta;
          consumed += delta;
          if (budget !== undefined) budget.remainingRecords -= queued.length;
          const complete = newline >= 0;
          const batch = complete ? parser.finishBatch() as unknown as FactBatch : undefined;
          if (batch !== undefined && !validBatch(batch)) throw new SyntaxError('Invalid Usage batch envelope');
          const supersededHistoricalReplace = historicalRescan && batch !== undefined && runningCheckpoint !== undefined
            && batch.start === 0 && runningCheckpoint.generation === batch.checkpoint.generation
            && batch.checkpoint.offset <= runningCheckpoint.offset && (runningCheckpoint.valid || !batch.checkpoint.valid);
          const effectiveRecords = supersededHistoricalReplace ? [] : queued;
          const effectivePublish = batch === undefined ? undefined : supersededHistoricalReplace ? {
            start: runningCheckpoint!.offset,
            checkpoint: runningCheckpoint!,
            journalSize: size,
            ...(wireOwner === undefined ? {} : { kind: 'wire' as const, workspaceId: wireOwner.workspaceId, sessionId: wireOwner.sessionId, session: wireOwner.session }),
          } : {
            start: batch.start,
            checkpoint: batch.checkpoint,
            journalSize: size,
            ...(wireOwner === undefined ? {} : { kind: 'wire' as const, workspaceId: wireOwner.workspaceId, sessionId: wireOwner.sessionId, session: wireOwner.session }),
          };
          const next: UsageImportProgress = { batchStart, offset: cursor, ordinal: supersededHistoricalReplace ? 0 : ordinal, parser: complete ? undefined : parser.snapshot() };
          const page: UsageSourcePage = {
            source: scope,
            expected: currentProgress,
            progress: next,
            records: effectiveRecords,
            reset,
            publish: effectivePublish,
          };
          const prior = pages.at(-1);
          const isReplayed = batch !== undefined && runningCheckpoint !== undefined && (
            supersededHistoricalReplace ||
            (runningCheckpoint.generation === batch.checkpoint.generation && runningCheckpoint.offset === batch.checkpoint.offset && runningCheckpoint.size === batch.checkpoint.size && runningCheckpoint.mtimeMs === batch.checkpoint.mtimeMs && runningCheckpoint.boundaryHash === batch.checkpoint.boundaryHash && runningCheckpoint.valid === batch.checkpoint.valid) ||
            (batch.start > 0 && runningCheckpoint.generation === batch.checkpoint.generation && batch.checkpoint.offset <= runningCheckpoint.offset)
          );
          const contiguousWithRunning = batch !== undefined && !isReplayed && (
            batch.start === 0 || (runningCheckpoint !== undefined && runningCheckpoint.generation === batch.checkpoint.generation && batch.start === runningCheckpoint.offset)
          );
          const canCoalesce = lastPageAccepted && prior?.publish !== undefined && page.publish !== undefined && prior.progress.parser === undefined && page.expected === undefined
            && page.publish.start === prior.publish.checkpoint.offset && page.publish.start > 0 && page.publish.checkpoint.generation === prior.publish.checkpoint.generation
            && contiguousWithRunning;
          if (batch !== undefined && !contiguousWithRunning && !isReplayed) sawDiscontinuous = true;
          if (contiguousWithRunning) acceptedAny = true;
          if (canCoalesce) {
            pages[pages.length - 1] = { ...prior, progress: { ...next, ordinal: prior.progress.ordinal + page.progress.ordinal }, records: [...prior.records, ...page.records], publish: { ...page.publish, start: prior.publish.start, checkpoint: { ...page.publish.checkpoint, valid: prior.publish.checkpoint.valid && page.publish.checkpoint.valid } } };
            runningCheckpoint = pages.at(-1)!.publish!.checkpoint;
            lastPageAccepted = true;
          } else {
            pages.push(page);
            if (contiguousWithRunning) runningCheckpoint = batch.checkpoint;
            lastPageAccepted = contiguousWithRunning;
          }
          queued = []; reset = false;
          currentProgress = complete ? undefined : next;
          if (complete) parser = undefined;
          if ((budget?.remainingRecords ?? Infinity) <= 0 && cursor < endOffset) { await publish(); throw new FactBudgetReached(); }
          if (pages.length >= 128) await publish();
        }
        await publish();
      }
      if (parser !== undefined) throw new SyntaxError('Incomplete Usage batch');
      return { sawDiscontinuous, acceptedAny };
    };
    try {
      const firstPass = await scanRange(offset, size, head, progress);
      if (firstPass.acceptedAny && (jumpedGapEnd !== undefined || firstPass.sawDiscontinuous)) {
        const afterFirst = await this.model.source(scope, signal);
        const rescanEnd = jumpedGapEnd ?? size;
        const checkpointAdvanced = afterFirst !== undefined && !isDeepStrictEqual(afterFirst.pendingCheckpoint ?? afterFirst.checkpoint, priorCheckpoint);
        if (afterFirst !== undefined && afterFirst.journalOffset < rescanEnd && checkpointAdvanced) {
          const gapPass = await scanRange(afterFirst.journalOffset, rescanEnd, afterFirst, undefined, true);
          const afterGap = await this.model.source(scope, signal);
          if (!gapPass.sawDiscontinuous && afterGap !== undefined && afterGap.journalOffset === rescanEnd && afterGap.checkpoint !== undefined) {
            if (rescanEnd < size) {
              const ackCheckpoint = afterGap.pendingCheckpoint ?? afterGap.checkpoint;
              const ackPage: UsageSourcePage = {
                source: scope,
                expected: undefined,
                progress: { batchStart: rescanEnd, offset: size, ordinal: 0 },
                records: [],
                reset: false,
                publish: {
                  start: ackCheckpoint.offset,
                  checkpoint: ackCheckpoint,
                  journalSize: size,
                  ...(wireOwner === undefined ? {} : { kind: 'wire' as const, workspaceId: wireOwner.workspaceId, sessionId: wireOwner.sessionId, session: wireOwner.session }),
                },
              };
              if (!await this.model.apply(ackPage)) throw new UsageFactCursorChangedError();
            }
            this.gappedSizes.delete(scope);
            return true;
          }
          if (afterGap !== undefined && afterGap.journalOffset < size) this.gappedSizes.set(scope, size);
          else this.gappedSizes.delete(scope);
          return true;
        }
      }
      if (firstPass.sawDiscontinuous || jumpedGapEnd !== undefined) {
        const updatedHead = await this.model.source(scope, signal);
        if (updatedHead !== undefined && updatedHead.journalOffset < size) this.gappedSizes.set(scope, size);
        else this.gappedSizes.delete(scope);
      } else {
        this.gappedSizes.delete(scope);
      }
      return true;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof FactBudgetReached) return false;
      if (!(error instanceof SyntaxError)) throw error;
      this.damaged.add(scope);
      this.gappedSizes.delete(scope);
      await this.model.invalidate(scope);
      this.log.warn('Usage journal requires canonical recovery', error);
      return true;
    }
  }
  private exclusive<T>(scope: string, operation: () => Promise<T>): Promise<T> {
    const prior = this.operations.get(scope) ?? Promise.resolve();
    const next = prior.catch(() => undefined).then(operation);
    this.operations.set(scope, next);
    void next.finally(() => { if (this.operations.get(scope) === next) this.operations.delete(scope); }).catch(() => undefined);
    return next;
  }
}
function wireSessionOf(
  workspaceId: string,
  sessionId: string,
  meta: { readonly title?: unknown; readonly createdAt?: unknown; readonly updatedAt?: unknown; readonly archived?: unknown },
): UsageReadModelSession {
  return {
    id: sessionId,
    workspaceId,
    title: typeof meta.title === 'string' && meta.title.length > 0 ? meta.title : undefined,
    createdAt: typeof meta.createdAt === 'number' && Number.isFinite(meta.createdAt) ? meta.createdAt : 0,
    updatedAt: typeof meta.updatedAt === 'number' && Number.isFinite(meta.updatedAt) ? meta.updatedAt : 0,
    archived: meta.archived === true,
    deleted: false,
  };
}
function factDirectory(scope: string): string { return `cache/usage-facts-v1/${createHash('sha256').update(scope).digest('hex')}`; }
function validFact(record: UsageFact): boolean { return record !== null && typeof record === 'object' && Number.isFinite(record.time) && typeof record.model === 'string' && record.usage !== null && typeof record.usage === 'object' && Object.values(record.usage).every((token) => typeof token === 'number' && Number.isFinite(token) && token >= 0); }
function validBatch(value: FactBatch): boolean { const checkpoint = value.checkpoint; return value.version === 1 && Number.isSafeInteger(value.start) && value.start >= 0 && checkpoint !== null && typeof checkpoint === 'object' && typeof checkpoint.generation === 'string' && Number.isSafeInteger(checkpoint.offset) && checkpoint.offset >= value.start && Number.isSafeInteger(checkpoint.size) && checkpoint.size >= checkpoint.offset && Number.isFinite(checkpoint.mtimeMs) && typeof checkpoint.boundaryHash === 'string' && typeof checkpoint.valid === 'boolean' && Array.isArray(value.records); }
function utf8End(bytes: Uint8Array, start: number): number {
  let index = bytes.length - 1;
  while (index >= start && (bytes[index]! & 0xc0) === 0x80) index--;
  if (index < start) return bytes.length;
  const lead = bytes[index]!;
  const length = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return index + length <= bytes.length ? bytes.length : index;
}
function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise;
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => { reject(signal.reason); };
    if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
    void promise.then(resolve, reject).finally(() => { signal.removeEventListener('abort', abort); });
  });
}
registerScopedService(LifecycleScope.App, IUsageFactStore, UsageFactStore, ScopeActivation.OnScopeCreated, 'usage');
