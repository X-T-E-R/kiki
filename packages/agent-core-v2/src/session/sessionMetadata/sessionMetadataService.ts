import { ref, type LiveRef } from '#/_base/di/instantiation';
import { Service } from '#/_base/di/service';
import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { Emitter, type Event } from '#/_base/event';
import { ILogService } from '#/_base/log/log';
import { BugIndicatingError } from '#/_base/errors/errors';
import { defineState } from '#/state/state';
import { ISessionIndexMirror, type SessionSummary } from '#/app/sessionIndex/sessionIndex';
import { preserveReservedSessionGroupKeys } from '#/app/sessionIndex/sessionGroup';
import { buildSessionSummary, summaryEquals } from '#/app/sessionIndex/sessionIndexSource';
import { IUsageFactStore } from '#/app/usageFacts/usageFactStore';
import { addSessionUsage } from '#/app/sessionIndex/sessionUsageSummary';
import type { TokenUsage } from '#/kosong/contract/usage';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { IFileSystemStorageService } from '#/persistence/interface/storage';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionStateService } from '#/session/state/sessionState';

import {
  AGENT_META_OVERLAY_COMPACT_LIMIT,
  AGENT_META_OVERLAY_INDEX_KEY,
  AGENT_META_OVERLAY_THRESHOLD,
  agentMetaOverlayRowKey,
  canHaveAgentMetaOverlay,
  mergeAgentMetaOverlay,
  type AgentMetaOverlayEntry,
  type AgentMetaOverlayIndex,
  type AgentMetaOverlayRowDocument,
  type BaseSessionMetaWithOverlay,
} from './agentMetaOverlay';
import { AgentOutcomeDocuments } from './agentOutcomeStore';
import {
  DispatchResumeDocuments,
  collectAgentResumeRefs,
  collectReclaimedResumeRefs,
} from './dispatchResumeStore';
import {
  ISessionMetadata,
  SESSION_META_VERSION,
  parseSessionExecutionPhase,
  parseSessionInterruptedWork,
  type AgentMeta,
  type SessionMeta,
  type SessionMetadataChangedEvent,
  type SessionMetadataWrite,
  type SessionTitleKind,
} from './sessionMetadata';

const META_KEY = 'state.json';
const DEFERRED_FLUSH_DELAY_MS = 1_000;
const USAGE_FLUSH_DELAY_MS = 15_000;
const AGENT_UPDATE_WINDOW_MS = 50;
const AGENT_CHANGE_LOG_LIMIT = 256;
const OVERLAY_WRITE_CONCURRENCY = 16;

interface AgentUpdateBatch {
  readonly mutations: Array<{
    readonly agentId: string;
    readonly apply: (agents: Record<string, AgentMeta>) => boolean;
    readonly touchUpdatedAt: boolean;
    readonly resolve: () => void;
    readonly reject: (error: unknown) => void;
  }>;
  readonly release: () => void;
  readonly ready: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
}

const metadataInstances = new Set<SessionMetadata>();
const pendingActivityPropagation = new Set<Promise<void>>();

/** Drains every session at process shutdown; session lifecycle operations use their own metadata.drain(). */
export async function drainSessionMetadataWrites(includeActivityPropagation = true): Promise<void> {
  const results = await Promise.allSettled([...metadataInstances].map((metadata) => metadata.drain()));
  if (includeActivityPropagation) {
    await Promise.allSettled(pendingActivityPropagation);
    results.push(...await Promise.allSettled([...metadataInstances].map((metadata) => metadata.drain())));
  }
  const failures = results.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'Session metadata writes failed');
}

export function trackSessionMetadataWork(work: Promise<void>): void {
  const tracked = work.catch(() => {});
  pendingActivityPropagation.add(tracked);
  void tracked.finally(() => pendingActivityPropagation.delete(tracked));
}

export const sessionMetadataDataKey = defineState<SessionMeta | undefined>(
  'sessionMetadata.data',
  () => undefined,
);

export class SessionMetadata extends Service implements ISessionMetadata {
  declare readonly _serviceBrand: undefined;

  private disposed = false;
  private disposing = false;
  private initialized = false;
  readonly ready: Promise<void>;
  readonly onDidChangeMetadata: Event<SessionMetadataChangedEvent>;

  private readonly _onDidChangeMetadata = this._register(
    new Emitter<SessionMetadataChangedEvent>(),
  );
  private readonly scope: string;
  private updateQueue: Promise<void> = Promise.resolve();
  private readonly pendingWrites = new Set<Promise<void>>();
  private agentBatch: AgentUpdateBatch | undefined;
  private pendingRunUpdate: { readonly patch: SessionMetadataWrite; readonly done: Promise<void> } | undefined;
  private createdDocument = false;
  private usageDirty = false;
  private usageTimer: ReturnType<typeof setTimeout> | undefined;
  private usageTimerDue = 0;
  private deferredGeneration = 0;
  private usageFlushInFlight: Promise<void> | undefined;
  private readonly flushUsage = (): Promise<void> => {
    if (this.usageTimer !== undefined) {
      clearTimeout(this.usageTimer);
      this.usageTimer = undefined;
    }
    const ongoing = this.usageFlushInFlight;
    if (ongoing !== undefined) return ongoing;
    if (!this.usageDirty || this.disposed) return Promise.resolve();
    const flush = this.flushUsageNow();
    this.usageFlushInFlight = flush;
    void flush.then(
      () => {
        if (this.usageFlushInFlight === flush) this.usageFlushInFlight = undefined;
      },
      () => {
        if (this.usageFlushInFlight === flush) this.usageFlushInFlight = undefined;
      },
    );
    return flush;
  };
  private readonly onUsageTimer = (): void => {
    void this.flushUsage().catch(() => {});
  };

  private readonly deferredChanges = new Set<keyof SessionMeta>();
  private detached: {
    readonly source: SessionMeta;
    readonly value: SessionMeta;
    readonly agentsSource: SessionMeta['agents'];
    readonly agentsValue: SessionMeta['agents'];
    readonly agentsRev: number;
  } | undefined;
  private readonly detachedAgentClones = new WeakMap<AgentMeta, AgentMeta>();
  private lastMirroredSummary: SessionSummary | undefined;
  private readonly outcomes: AgentOutcomeDocuments;
  private readonly resumes: DispatchResumeDocuments;
  private readonly pendingCleanups = new Set<Promise<void>>();
  private overlayIndex: AgentMetaOverlayIndex | undefined;
  private overlayRevision = 0;
  private baseCompactedRevision = 0;
  private baseSupportsOverlay = false;
  private agentsRev = 0;
  private readonly agentChangeLog: Array<{ readonly rev: number; readonly ids: readonly string[] }> = [];

  private recordAgentChanges(ids: readonly string[] | 'all'): void {
    this.agentsRev += 1;
    if (ids === 'all') {
      this.agentChangeLog.length = 0;
      return;
    }
    if (ids.length === 0) return;
    this.agentChangeLog.push({ rev: this.agentsRev, ids });
    if (this.agentChangeLog.length > AGENT_CHANGE_LOG_LIMIT) {
      this.agentChangeLog.splice(0, this.agentChangeLog.length - AGENT_CHANGE_LOG_LIMIT);
    }
  }

  private trackCleanup(run: Promise<void>): Promise<void> {
    const tracked = run.catch(() => {});
    this.pendingCleanups.add(tracked);
    void tracked.finally(() => {
      this.pendingCleanups.delete(tracked);
    });
    return tracked;
  }

  private async drainPendingCleanups(): Promise<void> {
    while (this.pendingCleanups.size > 0) {
      await Promise.allSettled(this.pendingCleanups);
    }
  }

  private async deleteOverlayRowKeys(rowKeys: readonly string[]): Promise<void> {
    if (rowKeys.length === 0) return;
    for (let offset = 0; offset < rowKeys.length; offset += OVERLAY_WRITE_CONCURRENCY) {
      const slice = rowKeys.slice(offset, offset + OVERLAY_WRITE_CONCURRENCY);
      await Promise.all(slice.map((key) => this.store.delete(this.scope, key).catch(() => {})));
    }
  }

  private async persist(): Promise<PersistedSessionMeta> {
    const sourceAgents = this.data.agents;
    const resumeProjected = await this.resumes.project(this.data);
    this.outcomes.preserveRefs(sourceAgents, resumeProjected.meta.agents);
    const projected = await this.outcomes.project(resumeProjected.meta);
    const compactedRevision = this.overlayRevision > 0 ? this.overlayRevision : undefined;
    const encodedBase = encodeSessionMeta(projected.encoded);
    const encoded: PersistedSessionMeta = compactedRevision === undefined
      ? encodedBase
      : { ...encodedBase, agentOverlayCompactedRevision: compactedRevision };
    await this.store.set(this.scope, META_KEY, encoded, { cooperative: true });
    this.baseCompactedRevision = compactedRevision ?? 0;
    this.baseSupportsOverlay = canHaveAgentMetaOverlay(encoded);
    const previousIndex = this.overlayIndex;
    this.overlayIndex = undefined;
    const residentAgents = projected.resident.agents ?? resumeProjected.meta.agents;
    this.applyProjectedResidentAgents(sourceAgents, residentAgents);
    if (previousIndex !== undefined) {
      await this.store.delete(this.scope, AGENT_META_OVERLAY_INDEX_KEY).catch(() => {});
      const rowKeys = Object.values(previousIndex.entries)
        .filter((entry) => entry.deleted !== true)
        .map((entry) => entry.docKey);
      if (rowKeys.length > 0) {
        void this.trackCleanup(this.deleteOverlayRowKeys(rowKeys));
      }
    }
    if (resumeProjected.reclaimedRefs.length > 0) {
      void this.trackCleanup(this.resumes.deletePayloads(resumeProjected.reclaimedRefs));
    }
    return encoded;
  }

  private async persistAgentOverlay(
    mutatedIds: readonly string[],
    agents: Record<string, AgentMeta>,
    touched: boolean,
    nextUpdatedAt: number,
  ): Promise<{ readonly residentAgents: Record<string, AgentMeta>; readonly reclaimedRefs: readonly string[]; readonly deletedRowKeys: readonly string[] }> {
    const residentAgents: Record<string, AgentMeta> = { ...agents };
    const nextRevision = ++this.overlayRevision;
    const prevEntries = this.overlayIndex?.entries ?? {};
    const nextEntries: Record<string, AgentMetaOverlayEntry> = { ...prevEntries };
    const rowsToWrite: Array<{ readonly key: string; readonly doc: AgentMetaOverlayRowDocument }> = [];
    const reclaimedRefs: string[] = [];
    const deletedRowKeys: string[] = [];
    for (const id of mutatedIds) {
      const current = agents[id];
      const prevEntry = prevEntries[id];
      const docKey = agentMetaOverlayRowKey(id, nextRevision);
      if (current === undefined) {
        nextEntries[id] = { docKey, revision: nextRevision, deleted: true };
        if (prevEntry !== undefined && prevEntry.deleted !== true) {
          deletedRowKeys.push(prevEntry.docKey);
        }
        continue;
      }
      const resumeProjected = await this.resumes.projectAgent(id, current);
      if (resumeProjected.reclaimedRefs.length > 0) reclaimedRefs.push(...resumeProjected.reclaimedRefs);
      this.outcomes.preserveAgentRef(current, resumeProjected.agent);
      const outcomeProjected = await this.outcomes.projectAgent(id, resumeProjected.agent);
      residentAgents[id] = outcomeProjected.resident;
      rowsToWrite.push({
        key: docKey,
        doc: {
          version: 1,
          agentId: id,
          revision: nextRevision,
          meta: outcomeProjected.encoded,
        },
      });
      nextEntries[id] = { docKey, revision: nextRevision };
      if (prevEntry !== undefined && prevEntry.deleted !== true && prevEntry.docKey !== docKey) {
        deletedRowKeys.push(prevEntry.docKey);
      }
    }
    const writtenKeys: string[] = [];
    try {
      for (let offset = 0; offset < rowsToWrite.length; offset += OVERLAY_WRITE_CONCURRENCY) {
        const slice = rowsToWrite.slice(offset, offset + OVERLAY_WRITE_CONCURRENCY);
        await Promise.all(
          slice.map(async ({ key, doc }) => {
            await this.store.set(this.scope, key, doc, { cooperative: true });
            writtenKeys.push(key);
          }),
        );
      }
      const nextIndex: AgentMetaOverlayIndex = {
        version: 1,
        revision: nextRevision,
        baseCompactedRevision: this.baseCompactedRevision > 0 ? this.baseCompactedRevision : undefined,
        updatedAt: touched ? nextUpdatedAt : this.overlayIndex?.updatedAt,
        entries: nextEntries,
      };
      await this.store.set(this.scope, AGENT_META_OVERLAY_INDEX_KEY, nextIndex, { cooperative: true });
      this.overlayIndex = nextIndex;
    } catch (error) {
      if (writtenKeys.length > 0) {
        await this.trackCleanup(this.deleteOverlayRowKeys(writtenKeys));
      }
      throw error;
    }
    return { residentAgents, reclaimedRefs, deletedRowKeys };
  }

  private applyProjectedResidentAgents(
    sourceAgents: SessionMeta['agents'],
    residentAgents: SessionMeta['agents'],
  ): void {
    if (sourceAgents === undefined || residentAgents === undefined || sourceAgents === residentAgents) return;
    const currentAgents = this.data.agents;
    if (currentAgents === undefined) return;
    if (currentAgents === sourceAgents) {
      this.data = { ...this.data, agents: residentAgents };
      return;
    }
    let changed = false;
    const merged: Record<string, AgentMeta> = { ...currentAgents };
    for (const [id, current] of Object.entries(currentAgents)) {
      const compacted = residentAgents[id];
      if (current === sourceAgents[id] && compacted !== undefined && compacted !== current) {
        merged[id] = compacted;
        changed = true;
      }
    }
    if (changed) this.data = { ...this.data, agents: merged };
  }

  private async persistAbsorbingDeferred(): Promise<{ readonly absorbed: readonly (keyof SessionMeta)[]; readonly encoded: PersistedSessionMeta }> {
    const generation = this.deferredGeneration;
    const absorbed = [...this.deferredChanges];
    const encoded = await this.persist();
    if (!this.usageDirty || this.deferredGeneration !== generation) return { absorbed: [], encoded };
    this.usageDirty = false;
    this.deferredChanges.clear();
    if (this.usageTimer !== undefined) clearTimeout(this.usageTimer);
    this.usageTimer = undefined;
    return { absorbed, encoded };
  }

  private deferChanges(changed: readonly (keyof SessionMeta)[]): void {
    for (const key of changed) this.deferredChanges.add(key);
    this.deferredGeneration += 1;
    this.usageDirty = true;
    const delay = changed.every((key) => key === 'usage') ? USAGE_FLUSH_DELAY_MS : DEFERRED_FLUSH_DELAY_MS;
    const due = Date.now() + delay;
    if (this.usageTimer !== undefined) {
      if (due >= this.usageTimerDue) return;
      clearTimeout(this.usageTimer);
    }
    this.usageTimerDue = due;
    this.usageTimer = setTimeout(this.onUsageTimer, delay);
    this.usageTimer.unref?.();
  }

  private async flushUsageNow(): Promise<void> {
    if (this.disposed || !this.usageDirty) return;
    await this.enqueueUpdate(async () => {
      if (this.disposed || !this.usageDirty) return;
      this.usageDirty = false;
      const changed = [...this.deferredChanges];
      this.deferredChanges.clear();
      try {
        const encoded = await this.persist();
        if (this.disposed) return;
        this.mirrorToReadModel(encoded);
        this._onDidChangeMetadata.fire({ changed });
      } catch (error) {
        this.usageDirty = true;
        for (const key of changed) this.deferredChanges.add(key);
        this.log.warn('session deferred metadata write failed', {
          sessionId: this.ctx.sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    });
  }

  constructor(
    @ISessionStateService private readonly states: ISessionStateService,
    @ISessionContext private readonly ctx: ISessionContext,
    @IAtomicDocumentStore private readonly store: IAtomicDocumentStore,
    @ILogService private readonly log: ILogService,
    @ISessionIndexMirror private readonly mirror: ISessionIndexMirror,
    @ref(IUsageFactStore) private readonly usageFacts: LiveRef<IUsageFactStore>,
    @ref(IFileSystemStorageService) private readonly storage?: LiveRef<IFileSystemStorageService>,
  ) {
    super();
    this._register({
      dispose: () => {
        this.disposed = true;
        metadataInstances.delete(this);
        if (this.usageTimer !== undefined) clearTimeout(this.usageTimer);
        this.usageTimer = undefined;
      },
    });
    metadataInstances.add(this);
    this.states.contributeState(sessionMetadataDataKey);
    this.scope = ctx.metaScope;
    this.outcomes = new AgentOutcomeDocuments(store, this.scope, (agentId, error, operation) => {
      this.log.warn(operation === 'write' ? 'agent outcome sidecar write failed; retaining the complete inline receipt'
        : 'agent outcome sidecar read failed; retaining the saved inline preview', {
        sessionId: this.ctx.sessionId, agentId, error: error instanceof Error ? error.message : String(error),
      });
    });
    this.resumes = new DispatchResumeDocuments(store, this.scope, (agentId, operationId, error, operation) => {
      this.log.warn(
        operation === 'write'
          ? 'dispatch resume payload sidecar write failed; retaining inline record'
          : 'dispatch resume payload sidecar cleanup failed',
        {
          sessionId: this.ctx.sessionId,
          agentId,
          operationId,
          error: error instanceof Error ? error.message : String(error),
        },
      );
    });
    this.onDidChangeMetadata = this._onDidChangeMetadata.event;
    this.ready = this.load().then(() => { this.initialized = true; });
  }

  override async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposing = true;
    let flushError: unknown;
    let flushFailed = false;
    try {
      await this.drain();
    } catch (error) {
      flushFailed = true;
      flushError = error;
    }
    await this.drainPendingCleanups();
    this.disposed = true;
    metadataInstances.delete(this);
    if (this.usageTimer !== undefined) clearTimeout(this.usageTimer);
    this.usageTimer = undefined;
    let disposeError: unknown;
    let disposeFailed = false;
    try {
      await super.dispose();
    } catch (error) {
      disposeFailed = true;
      disposeError = error;
    }
    if (flushFailed && disposeFailed) {
      throw new AggregateError([flushError, disposeError], 'Session metadata disposal failed');
    }
    if (flushFailed) throw flushError;
    if (disposeFailed) throw disposeError;
  }

  private get data(): SessionMeta {
    return this.states.get(sessionMetadataDataKey) as SessionMeta;
  }

  private set data(value: SessionMeta) {
    this.states.set(sessionMetadataDataKey, value);
  }

  async read(): Promise<SessionMeta> {
    await this.ready;
    return this.data;
  }

  snapshot(): SessionMeta {
    if (!this.initialized) throw new BugIndicatingError('Session metadata snapshot requires ready');
    const data = this.data;
    if (this.detached?.source !== data) {
      const agentsValue =
        this.detached !== undefined && this.detached.agentsSource === data.agents
          ? this.detached.agentsValue
          : this.cloneAgentsIncremental(data.agents);
      const base = structuredClone({ ...data, agents: undefined });
      const value: SessionMeta = data.agents === undefined ? base : { ...base, agents: agentsValue };
      this.detached = { source: data, value, agentsSource: data.agents, agentsValue, agentsRev: this.agentsRev };
    }
    return this.detached.value;
  }

  private cloneAgentsIncremental(agents: SessionMeta['agents']): SessionMeta['agents'] {
    if (agents === undefined) return undefined;
    const prevDetached = this.detached;
    if (prevDetached?.agentsValue !== undefined) {
      const delta = this.getChangedAgentIdsSince(prevDetached.agentsRev);
      if (delta !== undefined && delta.length <= 64) {
        if (delta.length === 0 && Object.keys(agents).length === Object.keys(prevDetached.agentsValue).length) {
          return prevDetached.agentsValue;
        }
        const next: Record<string, AgentMeta> = { ...prevDetached.agentsValue };
        for (const id of delta) {
          const agent = agents[id];
          if (agent === undefined) {
            delete next[id];
          } else {
            let copy = this.detachedAgentClones.get(agent);
            if (copy === undefined) {
              copy = structuredClone(agent);
              this.detachedAgentClones.set(agent, copy);
            }
            next[id] = copy;
          }
        }
        return next;
      }
    }
    return this.cloneAgents(agents);
  }

  private cloneAgents(agents: SessionMeta['agents']): SessionMeta['agents'] {
    if (agents === undefined) return undefined;
    const cloned: Record<string, AgentMeta> = {};
    for (const [id, agent] of Object.entries(agents)) {
      let copy = this.detachedAgentClones.get(agent);
      if (copy === undefined) {
        copy = structuredClone(agent);
        this.detachedAgentClones.set(agent, copy);
      }
      cloned[id] = copy;
    }
    return cloned;
  }

  agentsRevision(): number {
    return this.agentsRev;
  }

  getChangedAgentIdsSince(sinceRevision: number): readonly string[] | undefined {
    if (sinceRevision === this.agentsRev) return [];
    if (sinceRevision > this.agentsRev || this.agentChangeLog.length === 0) return undefined;
    const oldest = this.agentChangeLog[0]!;
    if (oldest.rev > sinceRevision + 1) return undefined;
    const changed = new Set<string>();
    for (const entry of this.agentChangeLog) {
      if (entry.rev > sinceRevision) {
        for (const id of entry.ids) changed.add(id);
      }
    }
    return [...changed];
  }

  writeDispatchResumePayload(
    agentId: string,
    operationId: string,
    fingerprint: string,
    request: import('#/session/subagent/subagent').AgentRunRequest,
  ): Promise<{ readonly payloadRef: string; readonly payloadSha256: string }> {
    return this.resumes.writePayload(agentId, operationId, fingerprint, request);
  }

  isPrivate(): boolean {
    if (!this.initialized) throw new BugIndicatingError('Session metadata isPrivate requires ready');
    return this.data.private === true;
  }

  isArchived(): boolean {
    if (!this.initialized) throw new BugIndicatingError('Session metadata isArchived requires ready');
    return this.data.archived === true;
  }

  peekAgent(agentId: string): AgentMeta | undefined {
    if (!this.initialized) throw new BugIndicatingError('Session metadata peekAgent requires ready');
    return this.data.agents?.[agentId];
  }

  async readAgentWithOutcome(agentId: string): Promise<AgentMeta | undefined> {
    await this.ready;
    return this.outcomes.readAgent(this.data, agentId);
  }

  async readHydrated(): Promise<SessionMeta> {
    await this.ready;
    return this.outcomes.hydrateAll(this.data);
  }

  async getAgentExecutor(agentId: string): Promise<string | undefined> {
    await this.ready;
    return this.data.agents?.[agentId]?.executor;
  }

  usage(): SessionMeta['usage'] {
    return this.data.usage;
  }

  createdByLoad(): boolean {
    return this.createdDocument;
  }

  recordUsage(model: string, usage: TokenUsage, usageKnown?: boolean): void {
    if (this.disposed || this.disposing || this.data.private === true) return;
    this.data = { ...this.data, usage: addSessionUsage(this.data.usage, model, usage, usageKnown) };
    this.deferChanges(['usage']);
  }

  async update(
    patch: SessionMetadataWrite,
    opts?: {
      readonly touchUpdatedAt?: boolean;
      readonly deferPersistence?: boolean;
      readonly allowReservedGroupWrite?: boolean;
    },
  ): Promise<void> {
    if (opts?.deferPersistence === true && patch.private === undefined) {
      const work = this.ready.then(() => {
        if (this.disposed || this.disposing) return;
        if (patch.agents !== undefined) throw new BugIndicatingError('Agent metadata requires an immediate durable update');
        this.mergePatch(patch, opts);
        this.deferChanges(Object.keys(patch) as (keyof SessionMeta)[]);
      });
      return this.trackWrite(work);
    }
    if (opts?.touchUpdatedAt === false && ('activeRunBootId' in patch || 'activeRunAgentIds' in patch) &&
      Object.keys(patch).every((key) => key === 'activeRunBootId' || key === 'activeRunAgentIds')) {
      if (this.pendingRunUpdate !== undefined) {
        Object.assign(this.pendingRunUpdate.patch, patch);
        return this.pendingRunUpdate.done;
      }
      const merged = { ...patch };
      const done = this.enqueueUpdate(async () => {
        if (this.pendingRunUpdate?.patch === merged) this.pendingRunUpdate = undefined;
        await this.applyUpdate(merged, opts);
      });
      this.pendingRunUpdate = { patch: merged, done };
      return done;
    }
    return this.enqueueUpdate(async () => {
      await this.applyUpdate(patch, opts);
    });
  }

  async updateCustom(
    updater: (current: Record<string, unknown>) => Record<string, unknown>,
    opts?: {
      readonly touchUpdatedAt?: boolean;
      readonly allowReservedGroupWrite?: boolean;
    },
  ): Promise<SessionMeta> {
    return this.enqueueUpdate(async () => {
      await this.ready;
      if (this.disposed) return this.data;
      const current = this.data.custom ?? {};
      const proposed = updater({ ...current });
      const nextCustom =
        opts?.allowReservedGroupWrite === true
          ? proposed
          : preserveReservedSessionGroupKeys(current, proposed);
      if (JSON.stringify(current) === JSON.stringify(nextCustom)) return this.data;
      await this.applyUpdate({ custom: nextCustom }, opts);
      return this.data;
    });
  }

  private mergePatch(
    patch: SessionMetadataWrite,
    opts?: { readonly touchUpdatedAt?: boolean; readonly allowReservedGroupWrite?: boolean },
  ): void {
    const updatedAt =
      patch.updatedAt ?? (opts?.touchUpdatedAt === false ? this.data.updatedAt : Date.now());
    const activityUpdatedAt = patch.activityUpdatedAt === undefined ? this.data.activityUpdatedAt
      : Math.max(this.data.activityUpdatedAt ?? 0, patch.activityUpdatedAt);
    const agents = patch.agents === undefined ? this.data.agents : Object.fromEntries(
      Object.entries(patch.agents).map(([agentId, meta]) => {
        const existing = this.data.agents?.[agentId];
        return [agentId, existing === undefined || existing.createdAt === meta.createdAt ? meta : { ...meta, createdAt: existing.createdAt }];
      }),
    );
    const isPrivate = patch.private ?? this.data.private;
    const nextAgents = isPrivate === true && (agents !== this.data.agents || this.data.private !== true)
      ? withoutAgentStatistics(agents) : agents;
    const nextCustom =
      patch.custom === undefined
        ? this.data.custom
        : opts?.allowReservedGroupWrite === true
          ? patch.custom
          : preserveReservedSessionGroupKeys(this.data.custom, patch.custom);
    this.outcomes.preserveRefs(this.data.agents, nextAgents);
    const agentsChanged = nextAgents !== this.data.agents;
    this.data = { ...this.data, ...patch, custom: nextCustom, private: isPrivate, agents: nextAgents, updatedAt, activityUpdatedAt };
    if (agentsChanged) this.recordAgentChanges('all');
    if (isPrivate === true && this.data.usage !== undefined) this.data = { ...this.data, usage: undefined };
  }

  private async applyUpdate(
    patch: SessionMetadataWrite,
    opts?: { readonly touchUpdatedAt?: boolean; readonly allowReservedGroupWrite?: boolean },
  ): Promise<boolean> {
    await this.ready;
    if (this.disposed) return false;
    const prevSnapshot = this.data;
    let absorbed: readonly (keyof SessionMeta)[];
    let encoded: SessionMeta;
    try {
      this.mergePatch(patch, opts);
      if (patch.private === true && this.ctx.ephemeral !== true) {
        await this.usageFacts?.current?.setSessionPrivacy(buildSessionSummary({ ...this.data, workspaceId: this.ctx.workspaceId }));
      }
      const persisted = await this.persistAbsorbingDeferred();
      absorbed = persisted.absorbed;
      encoded = persisted.encoded;
    } catch (error) {
      const rolledBack: Record<string, unknown> = { ...this.data };
      for (const key of Object.keys(patch) as (keyof SessionMeta)[]) {
        rolledBack[key] = prevSnapshot[key];
      }
      rolledBack['updatedAt'] = prevSnapshot.updatedAt;
      rolledBack['activityUpdatedAt'] = prevSnapshot.activityUpdatedAt;
      if (patch.private === true) {
        rolledBack['agents'] = prevSnapshot.agents;
        if (rolledBack['usage'] === undefined && prevSnapshot.usage !== undefined) {
          rolledBack['usage'] = prevSnapshot.usage;
        }
      }
      this.data = rolledBack as unknown as SessionMeta;
      throw error;
    }
    if (this.disposed) return false;
    if (patch.private === false && this.ctx.ephemeral !== true) {
      await this.usageFacts?.current?.setSessionPrivacy(buildSessionSummary({ ...encoded, workspaceId: this.ctx.workspaceId }));
    }
    this.mirrorToReadModel(encoded);
    this._onDidChangeMetadata.fire({
      changed: [...new Set<keyof SessionMeta>([...Object.keys(patch) as (keyof SessionMeta)[], ...absorbed, ...(patch.private === true ? ['usage', 'agents'] as const : [])])],
    });
    return true;
  }

  async setTitle(title: string): Promise<void> {
    await this.update({ title, titleKind: 'custom' }, { touchUpdatedAt: false });
  }

  async setGeneratedTitleIfUncustomized(
    title: string,
    opts?: { force?: boolean; expected?: Pick<SessionMeta, 'title' | 'titleKind'> },
  ): Promise<boolean> {
    return this.enqueueUpdate(async () => {
      await this.ready;
      if (opts?.expected !== undefined &&
        (this.data.title !== opts.expected.title || this.data.titleKind !== opts.expected.titleKind)) return false;
      if (opts?.force !== true && this.data.titleKind === 'custom') return false;
      return this.applyUpdate({ title, titleKind: 'generated' }, { touchUpdatedAt: false });
    });
  }

  async setArchived(archived: boolean): Promise<void> {
    await this.update(
      archived ? { archived: true, archivedAt: Date.now() } : { archived: false, archivedAt: undefined },
      { touchUpdatedAt: false },
    );
  }

  registerAgent(agentId: string, meta: AgentMeta): Promise<void> {
    return this.enqueueAgentUpdate(agentId, (agents) => {
      const existing = agents[agentId];
      const copy = structuredClone(meta);
      const next = this.outcomes.preserveAgentRef(
        existing,
        this.agentStatisticsPolicy(existing === undefined ? copy : { ...copy, createdAt: existing.createdAt }),
      );
      if (existing !== undefined && agentMetaEquals(existing, next) && this.outcomes.sameOutcome(existing, next)) return false;
      agents[agentId] = next;
      return true;
    });
  }

  updateAgent(agentId: string, updater: (current: AgentMeta) => AgentMeta): Promise<void> {
    if (this.initialized && !this.disposed && !this.disposing && this.agentBatch === undefined && this.pendingWrites.size === 0) {
      const current = this.data.agents?.[agentId];
      if (current === undefined) return Promise.resolve();
      let updated: AgentMeta;
      try {
        updated = updater(structuredClone(current));
      } catch (error) {
        return Promise.reject(error);
      }
      const next = this.outcomes.preserveAgentRef(
        current,
        this.agentStatisticsPolicy({ ...updated, createdAt: current.createdAt }),
      );
      if (agentMetaEquals(current, next) && this.outcomes.sameOutcome(current, next)) return Promise.resolve();
    }
    return this.enqueueAgentUpdate(agentId, (agents) => {
      const current = agents[agentId];
      if (current === undefined) return false;
      const updated = updater(structuredClone(current));
      const next = this.outcomes.preserveAgentRef(
        current,
        this.agentStatisticsPolicy({ ...updated, createdAt: current.createdAt }),
      );
      if (agentMetaEquals(current, next) && this.outcomes.sameOutcome(current, next)) return false;
      agents[agentId] = next;
      return true;
    });
  }

  private agentStatisticsPolicy(agent: AgentMeta): AgentMeta {
    return this.data.private === true ? { ...agent, usage: undefined, toolCallCount: undefined } : agent;
  }

  unregisterAgent(agentId: string): Promise<void> {
    return this.enqueueAgentUpdate(agentId, (agents) => {
      if (agents[agentId] === undefined) return false;
      this.outcomes.invalidateAgent(agentId);
      delete agents[agentId];
      return true;
    }, true);
  }

  private enqueueAgentUpdate(agentId: string, apply: (agents: Record<string, AgentMeta>) => boolean, touchUpdatedAt = false): Promise<void> {
    if (this.disposed || this.disposing) return Promise.resolve();
    if (this.agentBatch === undefined) {
      let release!: () => void;
      const ready = new Promise<void>((resolve) => { release = resolve; });
      const batch: AgentUpdateBatch = { mutations: [], ready, release: () => {
        if (batch.timer !== undefined) clearTimeout(batch.timer);
        batch.timer = undefined;
        if (this.agentBatch === batch) this.agentBatch = undefined;
        release();
      } };
      this.agentBatch = batch;
      batch.timer = setTimeout(release, AGENT_UPDATE_WINDOW_MS);
      const run = this.enqueueUpdate(async () => {
        await batch.ready;
        batch.release();
        await this.ready;
        const previous = this.data.agents;
        const previousUpdatedAt = this.data.updatedAt;
        const agents = { ...previous };
        const mutatedIds = new Set<string>();
        let changed = false;
        let touched = false;
        for (const mutation of batch.mutations) {
          try {
            const applied = mutation.apply(agents);
            if (applied) {
              mutatedIds.add(mutation.agentId);
              changed = true;
              touched ||= mutation.touchUpdatedAt;
            }
          } catch (error) { mutation.reject(error); }
        }
        if (!changed || this.disposed) return;
        const nextUpdatedAt = touched ? Date.now() : previousUpdatedAt;
        const reclaimedResumeRefs: string[] = [];
        for (const id of mutatedIds) {
          const prevMeta = previous?.[id];
          const nextMeta = agents[id];
          if (nextMeta === undefined) {
            reclaimedResumeRefs.push(...collectAgentResumeRefs(prevMeta));
          } else {
            reclaimedResumeRefs.push(...collectReclaimedResumeRefs(prevMeta, nextMeta));
          }
        }
        const previousAgentsCount = previous === undefined ? 0 : Object.keys(previous).length;
        const existingEntries = this.overlayIndex?.entries;
        let nextDirtyCount = existingEntries === undefined ? 0 : Object.keys(existingEntries).length;
        for (const id of mutatedIds) {
          if (existingEntries === undefined || !Object.hasOwn(existingEntries, id)) {
            nextDirtyCount += 1;
          }
        }
        const useOverlay =
          this.baseSupportsOverlay &&
          (previousAgentsCount >= AGENT_META_OVERLAY_THRESHOLD || this.overlayIndex !== undefined) &&
          nextDirtyCount <= AGENT_META_OVERLAY_COMPACT_LIMIT;
        if (useOverlay) {
          this.data = { ...this.data, agents, updatedAt: nextUpdatedAt };
          let overlayResult: Awaited<ReturnType<SessionMetadata['persistAgentOverlay']>>;
          try {
            overlayResult = await this.persistAgentOverlay([...mutatedIds], agents, touched, nextUpdatedAt);
          } catch (error) {
            this.data = { ...this.data, agents: previous, updatedAt: previousUpdatedAt };
            throw error;
          }
          this.data = { ...this.data, agents: overlayResult.residentAgents, updatedAt: nextUpdatedAt };
          this.recordAgentChanges([...mutatedIds]);
          const allReclaimed = [...reclaimedResumeRefs, ...overlayResult.reclaimedRefs];
          if (allReclaimed.length > 0) void this.trackCleanup(this.resumes.deletePayloads(allReclaimed));
          if (overlayResult.deletedRowKeys.length > 0) {
            void this.trackCleanup(this.deleteOverlayRowKeys(overlayResult.deletedRowKeys));
          }
          this.mirrorToReadModel(this.data);
          this._onDidChangeMetadata.fire({ changed: ['agents'] });
          return;
        }
        this.data = { ...this.data, agents, updatedAt: nextUpdatedAt };
        let persisted: { readonly absorbed: readonly (keyof SessionMeta)[]; readonly encoded: PersistedSessionMeta };
        try {
          persisted = await this.persistAbsorbingDeferred();
        } catch (error) {
          this.data = { ...this.data, agents: previous, updatedAt: previousUpdatedAt };
          throw error;
        }
        this.recordAgentChanges([...mutatedIds]);
        if (reclaimedResumeRefs.length > 0) void this.trackCleanup(this.resumes.deletePayloads(reclaimedResumeRefs));
        this.mirrorToReadModel(persisted.encoded);
        this._onDidChangeMetadata.fire({ changed: [...new Set<keyof SessionMeta>(['agents', ...persisted.absorbed])] });
      }, false);
      void run.then(
        () => { for (const mutation of batch.mutations) mutation.resolve(); },
        (error: unknown) => { for (const mutation of batch.mutations) mutation.reject(error); },
      );
    }
    const batch = this.agentBatch;
    return new Promise<void>((resolve, reject) => { batch.mutations.push({ agentId, apply, touchUpdatedAt, resolve, reject }); });
  }

  async drain(): Promise<void> {
    if (this.disposed) return;
    this.pendingRunUpdate = undefined;
    this.agentBatch?.release();
    await this.ready.catch(() => undefined);
    if (!this.initialized) {
      await Promise.allSettled(this.pendingWrites);
      await this.drainPendingCleanups();
      return;
    }
    const results = await Promise.allSettled([...this.pendingWrites, this.flushUsage()]);
    const remaining = await Promise.allSettled(this.pendingWrites);
    await this.drainPendingCleanups();
    const failures = [...new Set([...results, ...remaining].flatMap((result) => result.status === 'rejected' ? [result.reason] : []))];
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, 'Session metadata drain failed');
    if (this.usageDirty) {
      await this.flushUsage();
      await this.drainPendingCleanups();
    }
  }

  private trackWrite<T>(run: Promise<T>): Promise<T> {
    const tracked = run.then(() => undefined);
    this.pendingWrites.add(tracked);
    void tracked.then(() => this.pendingWrites.delete(tracked), () => this.pendingWrites.delete(tracked));
    return run;
  }

  private enqueueUpdate<T>(work: () => Promise<T>, releaseBatch = true): Promise<T> {
    this.pendingRunUpdate = undefined;
    if (releaseBatch) this.agentBatch?.release();
    const run = this.updateQueue.then(work, work);
    this.updateQueue = run.then(() => undefined, () => undefined);
    return this.trackWrite(run);
  }

  private mirrorToReadModel(source: SessionMeta = this.data): void {
    if (this.ctx.ephemeral === true) return;
    try {
      const summary = buildSessionSummary({
        id: source.id,
        workspaceId: this.ctx.workspaceId,
        cwd: this.ctx.cwd,
        worktree: source.worktree,
        title: source.title,
        lastPrompt: source.lastPrompt,
        delivery: source.delivery,
        createdAt: source.createdAt,
        updatedAt: source.updatedAt,
        activityUpdatedAt: source.activityUpdatedAt,
        archived: source.archived === true,
        private: source.private,
        archivedAt: source.archivedAt,
        executionPhase: source.executionPhase,
        forkedFrom: source.forkedFrom,
        custom: source.custom,
        lastTurnReason: source.lastTurnReason,
        interruptedWork: source.interruptedWork,
        activeRunBootId: source.activeRunBootId,
        usage: source.usage,
        agents: source.agents,
      });
      if (this.lastMirroredSummary !== undefined && summaryEquals(this.lastMirroredSummary, summary)) return;
      this.mirror.record(summary);
      this.lastMirroredSummary = summary;
    } catch (error) {
      this.log.warn('session index mirror record failed; the read model heals by reconciliation', {
        sessionId: this.ctx.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async load(): Promise<void> {
    const existing = await this.store.get<SessionMeta>(this.scope, META_KEY);
    if (existing !== undefined) {
      this.baseSupportsOverlay = canHaveAgentMetaOverlay(existing as BaseSessionMetaWithOverlay);
      const merged = await mergeAgentMetaOverlay(this.store, this.scope, existing, this.storage?.current);
      const mergedBase = merged.meta as BaseSessionMetaWithOverlay;
      this.baseCompactedRevision =
        typeof mergedBase.agentOverlayCompactedRevision === 'number' &&
        Number.isSafeInteger(mergedBase.agentOverlayCompactedRevision) &&
        mergedBase.agentOverlayCompactedRevision >= 0
          ? mergedBase.agentOverlayCompactedRevision
          : 0;
      this.overlayIndex = merged.index;
      this.overlayRevision = merged.revision;
      this.data = this.outcomes.prepareLoaded(normalizeSessionMeta(merged.meta, this.ctx.sessionId));
      if (
        this.data.agents === undefined ||
        this.data.custom === undefined ||
        sessionMetaTitleNeedsMigration(existing, this.data)
      ) {
        if (this.data.agents === undefined) {
          this.createdDocument = true;
        }
        this.data = {
          ...this.data,
          agents: this.data.agents ?? {},
          custom: this.data.custom ?? {},
        };
        await this.persist();
      }
      return;
    }
    const now = Date.now();
    this.data = {
      id: this.ctx.sessionId,
      version: SESSION_META_VERSION,
      cwd: this.ctx.cwd,
      delivery: 'reply',
      createdAt: now,
      updatedAt: now,
      archived: false,
      private: this.ctx.isPrivate?.(),
      agents: {},
      custom: {},
    };
    const encoded = await this.persist();
    this.createdDocument = true;
    this.mirrorToReadModel(encoded);
    this.log.debug('session metadata created', { sessionId: this.ctx.sessionId });
  }
}

export function withoutAgentStatistics(agents: SessionMeta['agents']): SessionMeta['agents'] {
  return agents === undefined ? undefined : Object.fromEntries(Object.entries(agents).map(([id, agent]) => [
    id, { ...agent, usage: undefined, toolCallCount: undefined },
  ]));
}

function agentMetaEquals(a: AgentMeta, b: AgentMeta): boolean {
  return (
    a.createdAt === b.createdAt &&
    a.homedir === b.homedir &&
    a.type === b.type &&
    (a.parentAgentId ?? null) === (b.parentAgentId ?? null) &&
    delegatorEquals(a.delegator, b.delegator) &&
    a.forkedFrom === b.forkedFrom &&
    a.displayName === b.displayName &&
    a.userLabel === b.userLabel &&
    a.personaId === b.personaId &&
    a.model === b.model &&
    a.modelName === b.modelName &&
    (a.modelBinding === b.modelBinding || JSON.stringify(a.modelBinding) === JSON.stringify(b.modelBinding)) &&
    a.thinkingEffort === b.thinkingEffort &&
    a.thinkingEffortExplicit === b.thinkingEffortExplicit &&
    a.executor === b.executor &&
    a.executorProtocol === b.executorProtocol &&
    (a.execution === b.execution || JSON.stringify(a.execution) === JSON.stringify(b.execution)) &&
    (a.executorAuth === b.executorAuth || JSON.stringify(a.executorAuth) === JSON.stringify(b.executorAuth)) &&
    (a.negotiated === b.negotiated || JSON.stringify(a.negotiated) === JSON.stringify(b.negotiated)) &&
    a.allowKikiSubagents === b.allowKikiSubagents &&
    a.status === b.status &&
    a.completedAt === b.completedAt &&
    a.branchTurn?.startedAt === b.branchTurn?.startedAt &&
    a.branchTurn?.endedAt === b.branchTurn?.endedAt &&
    a.branchTurn?.outcome === b.branchTurn?.outcome &&
    a.resultSummary === b.resultSummary &&
    a.error === b.error &&
    a.cancelSource === b.cancelSource &&
    a.taskId === b.taskId &&
    (a.runSources === b.runSources || JSON.stringify(a.runSources) === JSON.stringify(b.runSources)) &&
    (a.usage === b.usage || JSON.stringify(a.usage) === JSON.stringify(b.usage)) &&
    a.contextTokens === b.contextTokens &&
    a.toolCallCount === b.toolCallCount &&
    recordEquals(a.labels, b.labels)
  );
}

function delegatorEquals(a: AgentMeta['delegator'], b: AgentMeta['delegator']): boolean {
  if (a?.kind !== b?.kind) return false;
  if (a === undefined || b === undefined) return true;
  return a.kind === 'agent' && b.kind === 'agent'
    ? a.agentId === b.agentId
    : a.kind === 'external' && b.kind === 'external' && a.delegationId === b.delegationId;
}

function recordEquals(a: AgentMeta['labels'], b: AgentMeta['labels']): boolean {
  const entriesA = Object.entries(a ?? {});
  const entriesB = Object.entries(b ?? {});
  return (
    entriesA.length === entriesB.length && entriesA.every(([key, value]) => b?.[key] === value)
  );
}

export function normalizeSessionMeta(raw: SessionMeta, sessionId: string): SessionMeta {
  const legacy = raw as unknown as LegacySessionMeta;
  const normalizedTitle = normalizeSessionTitle(legacy);
  const {
    createdAt: legacyCreatedAt,
    updatedAt: legacyUpdatedAt,
    workDir: legacyWorkDir,
    titleSource: _legacyTitleSource,
    isCustomTitle: _legacyIsCustomTitle,
    customTitle: _legacyCustomTitle,
    agentOverlayCompactedRevision: rawCompactedRevision,
    ...clean
  } = legacy;
  const compactedRevision =
    typeof rawCompactedRevision === 'number' &&
    Number.isSafeInteger(rawCompactedRevision) &&
    rawCompactedRevision >= 0
      ? rawCompactedRevision
      : undefined;
  const cwd =
    clean.cwd ?? (typeof legacyWorkDir === 'string' && legacyWorkDir.length > 0
      ? legacyWorkDir
      : undefined);
  const { title, titleKind } = normalizedTitle;
  const normalized: BaseSessionMetaWithOverlay = {
    ...clean,
    id: clean.version === SESSION_META_VERSION ? clean.id : sessionId,
    version: SESSION_META_VERSION,
    cwd,
    title,
    titleKind,
    executionPhase: parseSessionExecutionPhase(clean.executionPhase),
    interruptedWork: parseSessionInterruptedWork(clean.interruptedWork),
    activeRunBootId: typeof clean.activeRunBootId === 'string' && clean.activeRunBootId.length > 0 ? clean.activeRunBootId : undefined,
    activeRunAgentIds: parseStringList(clean.activeRunAgentIds),
    lastRecoveredAt: typeof clean.lastRecoveredAt === 'number' && Number.isFinite(clean.lastRecoveredAt) && clean.lastRecoveredAt >= 0 ? clean.lastRecoveredAt : undefined,
    recoveredLostTaskIds: parseStringList(clean.recoveredLostTaskIds),
    createdAt: toEpochMs(legacyCreatedAt),
    updatedAt: toEpochMs(legacyUpdatedAt),
    archived: clean.archived === true,
    usage: clean.private === true ? undefined : clean.usage,
    agents: clean.private === true ? withoutAgentStatistics(clean.agents) : clean.agents,
    ...(compactedRevision === undefined ? {} : { agentOverlayCompactedRevision: compactedRevision }),
  };
  return normalized;
}

type LegacySessionMeta = Omit<SessionMeta, 'createdAt' | 'updatedAt'> & {
  readonly createdAt?: unknown;
  readonly updatedAt?: unknown;
  readonly workDir?: unknown;
  readonly titleSource?: unknown;
  readonly isCustomTitle?: unknown;
  readonly customTitle?: unknown;
  readonly agentOverlayCompactedRevision?: unknown;
};

function normalizeSessionTitle(
  raw: LegacySessionMeta,
): Pick<SessionMeta, 'title' | 'titleKind'> {
  const title = typeof raw.title === 'string' ? raw.title : undefined;
  if (title !== undefined && raw.isCustomTitle === true) {
    return { title, titleKind: 'custom' };
  }
  if (title !== undefined && isSessionTitleKind(raw.titleKind)) {
    return { title, titleKind: raw.titleKind };
  }
  if (title !== undefined && raw.isCustomTitle === false) {
    return { title, titleKind: 'replaceable' };
  }
  if (typeof raw.customTitle === 'string') {
    return { title: raw.customTitle, titleKind: 'custom' };
  }
  return title === undefined ? {} : { title, titleKind: 'replaceable' };
}

function isSessionTitleKind(value: unknown): value is SessionTitleKind {
  return value === 'replaceable' || value === 'generated' || value === 'custom';
}

function parseStringList(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const parsed: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item.length > 0) parsed.push(item);
  }
  return parsed.length > 0 ? parsed : undefined;
}

type PersistedSessionMeta = BaseSessionMetaWithOverlay & { readonly isCustomTitle: boolean };

export function encodeSessionMeta(meta: SessionMeta): PersistedSessionMeta {
  const { custom } = JSON.parse(JSON.stringify({ custom: meta.custom })) as Pick<SessionMeta, 'custom'>;
  return { ...meta, custom, isCustomTitle: meta.titleKind === 'custom' };
}

function sessionMetaTitleNeedsMigration(raw: SessionMeta, normalized: SessionMeta): boolean {
  const record = raw as unknown as Record<string, unknown>;
  return (
    raw.title !== normalized.title ||
    raw.titleKind !== normalized.titleKind ||
    record['isCustomTitle'] !== (normalized.titleKind === 'custom') ||
    Object.hasOwn(record, 'titleSource') ||
    Object.hasOwn(record, 'customTitle')
  );
}

export function toEpochMs(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 0;
}

registerScopedService(
  LifecycleScope.Session,
  ISessionMetadata,
  SessionMetadata,
  ScopeActivation.OnScopeCreated,
  'sessionMetadata',
);
