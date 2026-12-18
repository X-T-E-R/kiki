import { ref, type LiveRef } from '#/_base/di/instantiation';
import { Disposable, toDisposable } from '#/_base/di/lifecycle';
import { Emitter } from '#/_base/event';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { ILogService } from '#/_base/log/log';
import { IntervalTimer } from '#/_base/utils/timer';
import { IFlagService } from '#/app/flag/flag';
import { IFileSystemStorageService, StorageError, StorageErrors } from '#/persistence/interface/storage';
import { IQueryStore } from '#/persistence/interface/queryStore';
import {
  hasAuthoritativeColdSessionBody,
  sessionScopeOf,
  workspacePersistenceScope,
} from '#/workspace/sessionLifecycle/internal/addressing';

import { ISessionIndexMirror, type SessionIndexMutation, type SessionSummary } from './sessionIndex';
import {
  SESSION_INDEX_MANIFEST,
  buildAdvanceSessionIndexRevisionOp,
  recencyColumn,
  sessionCollection,
  sessionCountersCollection,
  stripRecencyField,
  withRecencyField,
  type SessionWorkspaceCounts,
} from './sessionIndexModel';
import { buildAffectedSidebarUnitOps, inheritLegacyGroupId } from './sidebarUnitOps';

const READ_MODEL_FLAG = 'persistence_minidb_readmodel';

const FLUSH_INTERVAL_MS = 100;
const FLUSH_BATCH_SIZE = 500;
const MAX_PENDING = FLUSH_BATCH_SIZE;
const MAX_CONSECUTIVE_FAILURES = 5;
const RESOURCE_EXHAUSTION_COOLDOWN_MS = 60_000;

export function isSessionIndexResourceExhaustionError(error: unknown): boolean {
  if (error instanceof StorageError && error.code === StorageErrors.codes.STORAGE_DISK_FULL) return true;
  const candidate = error as { code?: unknown; errcode?: unknown } | null;
  const code = candidate?.code;
  if (code === 'ENOSPC' || code === 'SQLITE_FULL' || code === 'ERR_OUT_OF_MEMORY') return true;
  if (typeof candidate?.errcode === 'number' && (candidate.errcode & 255) === 13) return true;
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return /\b(?:ENOSPC|SQLITE_FULL|database or disk is full|out of memory|heap limit)\b/iu.test(message);
}

const pendingDrains = new Set<Promise<void>>();

export async function drainSessionIndexMirror(): Promise<void> {
  await Promise.all(pendingDrains);
}

export class SessionIndexMirror extends Disposable implements ISessionIndexMirror {
  declare readonly _serviceBrand: undefined;

  private readonly changeEmitter = this._register(new Emitter<SessionIndexMutation>());
  readonly onDidChange = this.changeEmitter.event;
  private readonly pendingMap = new Map<string, SessionSummary>();
  private readonly timer = this._register(new IntervalTimer({ unref: true }));
  private exclusiveTail: Promise<void> = Promise.resolve();
  private flushing: Promise<void> | undefined;
  private consecutiveFailures = 0;
  private resourceExhaustionCooldownUntilValue = 0;
  private mutationEpochValue = 0;
  private dirtyEpochValue = 0;
  private settledDirtyEpoch = 0;
  private flushRevisionCountValue = 0;
  private lastReadModelEnabled: boolean;
  private disposed = false;

  constructor(
    @IQueryStore private readonly queryStore: IQueryStore,
    @IFlagService private readonly flags: IFlagService,
    @ILogService private readonly log: ILogService,
    @ref(IFileSystemStorageService) private readonly storageRef?: LiveRef<IFileSystemStorageService>,
    @ref(IBootstrapService) private readonly bootstrapRef?: LiveRef<IBootstrapService>,
  ) {
    super();
    this.lastReadModelEnabled = this.flags.enabled(READ_MODEL_FLAG);
    this._register(
      toDisposable(() => {
        this.disposed = true;
        const pending = this.drain().catch(() => {});
        pendingDrains.add(pending);
        void pending.finally(() => pendingDrains.delete(pending));
      }),
    );
  }

  record(summary: SessionSummary): void {
    if (this.disposed) return;
    const enabled = this.observeReadModelFlag();
    this.mutationEpochValue += 1;
    if (!enabled || this.isDirty()) {
      this.markDirty();
      this.changeEmitter.fire({ id: summary.id, workspaceId: summary.workspaceId, private: summary.private });
      return;
    }
    if (!this.pendingMap.has(summary.id) && this.pendingMap.size >= MAX_PENDING) {
      this.markDirty();
      this.changeEmitter.fire({ id: summary.id, workspaceId: summary.workspaceId, private: summary.private });
      return;
    }
    this.pendingMap.set(summary.id, summary);
    this.changeEmitter.fire({ id: summary.id, workspaceId: summary.workspaceId, private: summary.private });
    if (this.pendingMap.size >= FLUSH_BATCH_SIZE) {
      void this.flush();
    } else if (!this.timer.isSet()) {
      this.timer.cancelAndSet(() => void this.flush(), FLUSH_INTERVAL_MS);
    }
  }

  epoch(): number {
    this.observeReadModelFlag();
    return this.mutationEpochValue;
  }

  dirtyEpoch(): number | undefined {
    this.observeReadModelFlag();
    return this.isDirty() ? this.dirtyEpochValue : undefined;
  }

  settleDirty(epoch: number): void {
    if (!this.observeReadModelFlag()) return;
    this.settledDirtyEpoch = Math.max(
      this.settledDirtyEpoch,
      Math.min(epoch, this.dirtyEpochValue),
    );
    if (!this.isDirty()) {
      this.consecutiveFailures = 0;
      this.resourceExhaustionCooldownUntilValue = 0;
    }
  }

  flushRevisionCount(): number {
    return this.flushRevisionCountValue;
  }

  resourceExhaustionCooldownUntil(): number {
    return this.resourceExhaustionCooldownUntilValue;
  }

  clearResourceExhaustionCooldown(): void {
    this.resourceExhaustionCooldownUntilValue = 0;
  }

  invalidate(id: string): void {
    if (this.disposed) return;
    const enabled = this.observeReadModelFlag();
    this.mutationEpochValue += 1;
    this.changeEmitter.fire({ id });
    this.pendingMap.delete(id);
    if (this.pendingMap.size === 0) this.timer.cancel();
    if (!enabled || this.isDirty()) this.markDirty();
  }

  pending(): readonly SessionSummary[] {
    if (!this.observeReadModelFlag() || this.isDirty()) return [];
    return [...this.pendingMap.values()];
  }

  acknowledge(summaries: readonly SessionSummary[]): void {
    if (!this.observeReadModelFlag() || this.isDirty()) return;
    for (const summary of summaries) {
      if (this.pendingMap.get(summary.id) === summary) this.pendingMap.delete(summary.id);
    }
    if (this.pendingMap.size === 0) this.timer.cancel();
  }

  runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const guarded = (): Promise<T> =>
      this.queryStore.withExclusive === undefined
        ? operation()
        : this.queryStore.withExclusive(operation);
    const result = this.exclusiveTail.then(guarded, guarded);
    this.exclusiveTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async evict(id: string): Promise<void> {
    await this.runExclusive(async () => {
      this.invalidate(id);
    });
  }

  async drain(): Promise<void> {
    this.timer.cancel();
    if (!this.observeReadModelFlag() || this.isDirty()) return;
    if (this.flushing !== undefined) await this.flushing;
    while (this.pendingMap.size > 0 && this.observeReadModelFlag() && !this.isDirty()) {
      const before = new Map(this.pendingMap);
      await this.flush();
      if (!this.observeReadModelFlag() || this.isDirty()) return;
      const progressed = this.consecutiveFailures === 0 &&
        [...before.entries()].some(([id, summary]) => this.pendingMap.get(id) !== summary);
      if (!progressed && this.pendingMap.size > 0) {
        this.log.warn('session index mirror drain made no progress; leaving the rest dirty', {
          pending: this.pendingMap.size,
        });
        return;
      }
    }
  }

  private observeReadModelFlag(): boolean {
    const enabled = this.flags.enabled(READ_MODEL_FLAG);
    if (enabled === this.lastReadModelEnabled) return enabled;
    this.lastReadModelEnabled = enabled;
    if (!enabled) {
      if (this.pendingMap.size > 0) this.markDirty();
      else this.timer.cancel();
    }
    return enabled;
  }

  private isDirty(): boolean {
    return this.dirtyEpochValue > this.settledDirtyEpoch;
  }

  private markDirty(): void {
    this.dirtyEpochValue = Math.max(this.dirtyEpochValue, this.mutationEpochValue);
    this.pendingMap.clear();
    this.timer.cancel();
  }

  private flush(): Promise<void> {
    if (this.flushing !== undefined) return this.flushing;
    if (!this.observeReadModelFlag() || this.isDirty()) return Promise.resolve();
    this.flushing = this.runExclusive(() => this.flushChunk())
      .catch((error: unknown) => {
        this.registerFlushFailure(error);
        this.log.warn('failed to acquire session index mirror lock', { error: String(error) });
      })
      .finally(() => {
        this.flushing = undefined;
        if (
          this.observeReadModelFlag() &&
          !this.isDirty() &&
          this.pendingMap.size > 0 &&
          this.consecutiveFailures < MAX_CONSECUTIVE_FAILURES &&
          Date.now() >= this.resourceExhaustionCooldownUntilValue
        ) {
          this.timer.cancelAndSet(() => void this.flush(), FLUSH_INTERVAL_MS);
        }
      });
    return this.flushing;
  }

  private registerFlushFailure(error?: unknown): boolean {
    if (error !== undefined && isSessionIndexResourceExhaustionError(error)) {
      this.resourceExhaustionCooldownUntilValue = Math.max(
        this.resourceExhaustionCooldownUntilValue,
        Date.now() + RESOURCE_EXHAUSTION_COOLDOWN_MS,
      );
      this.consecutiveFailures = MAX_CONSECUTIVE_FAILURES;
      this.markDirty();
      return true;
    }
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures < MAX_CONSECUTIVE_FAILURES) return false;
    this.markDirty();
    return true;
  }

  private async flushChunk(): Promise<void> {
    if (!this.observeReadModelFlag() || this.isDirty()) return;
    const chunk = [...this.pendingMap.entries()].slice(0, FLUSH_BATCH_SIZE);
    if (chunk.length === 0) return;
    try {
      const manifest = await this.queryStore.getCheckpoint(SESSION_INDEX_MANIFEST);
      if (manifest === undefined) {
        const pending = this.pendingMap.size;
        if (this.registerFlushFailure()) {
          this.log.warn('session index mirror switching to authoritative catch-up', {
            pending,
            failures: this.consecutiveFailures,
          });
        }
        return;
      }
      const collection = sessionCollection(manifest.seq);
      const counters = sessionCountersCollection(manifest.seq);
      const ids = chunk.map(([id]) => id);
      const olds = await this.queryStore.getMany<SessionSummary>(collection, ids);

      const deltas = new Map<string, { active: number; archived: number }>();
      const bump = (workspaceId: string, field: 'active' | 'archived', by: number): void => {
        const entry = deltas.get(workspaceId) ?? { active: 0, archived: 0 };
        entry[field] += by;
        deltas.set(workspaceId, entry);
      };
      const effectiveChunk: Array<readonly [string, SessionSummary]> = [];
      const unitChanges: Array<{
        readonly id: string;
        readonly old: SessionSummary | undefined;
        readonly next: SessionSummary;
      }> = [];
      const storage = this.storageRef?.current;
      const bootstrap = this.bootstrapRef?.current;
      const sessionsScope = bootstrap?.scope('sessions');
      const canVerifyCrossWorkspace =
        storage !== undefined &&
        typeof storage.size === 'function' &&
        sessionsScope !== undefined;
      for (const [id, rawSummary] of chunk) {
        const rawOld = olds.get(id);
        const old = rawOld === undefined ? undefined : stripRecencyField(manifest.seq, rawOld);
        const summary = inheritLegacyGroupId(rawSummary, old);
        if (old !== undefined && old.workspaceId !== summary.workspaceId && canVerifyCrossWorkspace) {
          const nextScope = sessionScopeOf(workspacePersistenceScope(sessionsScope, summary.workspaceId), id);
          const nextHasBody = await hasAuthoritativeColdSessionBody(storage, undefined, nextScope);
          if (!nextHasBody) {
            const oldScope = sessionScopeOf(workspacePersistenceScope(sessionsScope, old.workspaceId), id);
            const oldHasBody = await hasAuthoritativeColdSessionBody(storage, undefined, oldScope);
            if (oldHasBody) {
              this.log.warn('discarding stale cross-workspace session index mirror update', {
                sessionId: id,
                staleWorkspaceId: summary.workspaceId,
                currentWorkspaceId: old.workspaceId,
              });
              continue;
            }
          }
        }
        effectiveChunk.push([id, summary]);
        unitChanges.push({ id, old, next: summary });
        if (old === undefined) {
          bump(summary.workspaceId, summary.archived ? 'archived' : 'active', 1);
        } else if (old.workspaceId !== summary.workspaceId) {
          bump(old.workspaceId, old.archived ? 'archived' : 'active', -1);
          bump(summary.workspaceId, summary.archived ? 'archived' : 'active', 1);
        } else if (old.archived !== summary.archived) {
          bump(summary.workspaceId, old.archived ? 'archived' : 'active', -1);
          bump(summary.workspaceId, summary.archived ? 'archived' : 'active', 1);
        }
      }
      if (effectiveChunk.length === 0) {
        this.acknowledge(chunk.map(([, summary]) => summary));
        this.consecutiveFailures = 0;
        return;
      }

      const [current, unitOps] = await Promise.all([
        this.queryStore.getMany<SessionWorkspaceCounts>(counters, [...deltas.keys()]),
        buildAffectedSidebarUnitOps(this.queryStore, manifest.seq, unitChanges),
      ]);
      const ops = [
        ...effectiveChunk.map(([id, summary]) => ({
          kind: 'put' as const,
          collection,
          key: id,
          value: withRecencyField(manifest.seq, summary),
          columns: { [recencyColumn(manifest.seq)]: summary.updatedAt },
        })),
        ...unitOps,
        ...[...deltas.entries()].map(([workspaceId, delta]) => {
          const base = current.get(workspaceId) ?? { active: 0, archived: 0 };
          const value: SessionWorkspaceCounts = {
            active: Math.max(0, base.active + delta.active),
            archived: Math.max(0, base.archived + delta.archived),
          };
          return { kind: 'put' as const, collection: counters, key: workspaceId, value };
        }),
      ];
      const revOp = await buildAdvanceSessionIndexRevisionOp(this.queryStore);
      this.flushRevisionCountValue += 1;
      await this.queryStore.batch([...ops, revOp]);
      this.acknowledge(chunk.map(([, summary]) => summary));
      this.consecutiveFailures = 0;
    } catch (error) {
      const pending = this.pendingMap.size;
      const dirty = this.registerFlushFailure(error);
      this.log.warn('failed to flush session index mirror chunk', {
        pending,
        failures: this.consecutiveFailures,
        error: String(error),
      });
      if (dirty) {
        this.log.warn('session index mirror switching to authoritative catch-up', {
          pending,
          failures: this.consecutiveFailures,
        });
      }
    }
  }
}

registerScopedService(
  LifecycleScope.App,
  ISessionIndexMirror,
  SessionIndexMirror,
  ScopeActivation.OnScopeCreated,
  'sessionIndex',
);
