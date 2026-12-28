
import { freemem, totalmem } from 'node:os';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';

import { DisposableStore, toDisposable, type IDisposable } from '#/_base/di/lifecycle';
import { isPromiseLike } from '#/_base/lifecycle/disposer';
import { hostMemoryPressureThresholdBytes } from '#/_base/node/resourceDefaults';
import { abortable } from '#/_base/utils/abort';
import { onUnexpectedError } from '#/_base/errors/unexpectedError';
import { IInstantiationService } from '#/_base/di/instantiation';
import { restorePriority, restoreQueueObserver, restoreSignal, throwIfRestoreAborted, timeRestorePhase, withRestoreLifetime, withoutRestoreAttempt, type RestoreLifetime, type RestorePriority } from '#/session/agentLifecycle/restoreTiming';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { IFileSystemStorageService } from '#/persistence/interface/storage';
import { sessionScopeOf, workspacePersistenceScope } from '#/workspace/sessionLifecycle/internal/addressing';
import { setColdSessionArchived, tryDeleteColdSession } from '#/workspace/sessionLifecycle/coldSessionArchive';
import {
  hasColdMoveRecoveryServices,
  moveColdSession,
  recoverColdSessionMoveUnguarded,
  recoverPendingColdSessionMoves,
  type MoveColdSessionRequest,
  type MoveColdSessionResult,
} from '#/workspace/sessionLifecycle/coldSessionMove';
import {
  detachSessionGroupUnguarded,
  ensureSessionGroupUnguarded,
  type DetachedSessionGroup,
  type EnsuredSessionGroup,
} from '#/workspace/sessionLifecycle/sessionGroupAuthority';
import { Emitter, type Event, type IWaitUntil } from '#/_base/event';
import { ScopeActivation, registerScopedService, type ISessionScopeHandle } from '#/_base/di/scope';
import { LifecycleScope } from '#/app/scopes';
import { Error2, ErrorCodes, isError2 } from '#/errors';
import { IConfigService } from '#/app/config/config';
import { IFlagService } from '#/app/flag/flag';
import { ISessionIndex } from '#/app/sessionIndex/sessionIndex';
import { IAgentLifecycleService } from '#/session/agentLifecycle/agentLifecycle';
import { ISessionActivityView } from '#/session/sessionActivity/sessionActivity';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { withForkCheckpointSource } from '#/state/eventDispatcherService';
import { IWireService } from '#/wire/wire';
import {
  type CreateChildSessionOptions,
  type ForkSessionOptions,
  type PromoteAgentOptions,
  type ResumeSessionOptions,
  type SessionArchivedEvent,
  type SessionClosedEvent,
  type SessionCreatedEvent,
  type SessionDeletedEvent,
  type SessionForkedEvent,
  type SessionWillCloseEvent,
  type SessionWillCreateEvent,
} from '#/workspace/sessionLifecycle/sessionLifecycle';
import type { SessionLifecycleService } from '#/workspace/sessionLifecycle/sessionLifecycleService';
import { IWorkspaceInstanceManager } from '#/workspace/workspaceInstance/workspaceInstanceManager';

import {
  DEFAULT_SESSION_RESIDENCY_CONFIG,
  SESSION_RESIDENCY_SECTION,
  type SessionResidencyConfig,
} from './configSection';
import { SESSION_IDLE_EVICTION_FLAG_ID } from './flag';
import {
  ISessionManager,
  type AcquireLiveSessionOptions,
  type CreateManagedSessionOptions,
  type EphemeralSessionEntry,
  type SaveEphemeralResult,
  type SessionLease,
  type SessionResidencyReport,
  type UnguardedSessionLifecycle,
} from './sessionManager';

interface SessionResidencyEntry {
  pins: number;
  readonly pinReasons: Map<string, number>;
  idleSince: number | undefined;
  preservedIdleSince?: number;
  lastAccess: number;
  generation: number;
  activitySubscription?: IDisposable;
  closing?: Promise<void | boolean>;
  closingPending?: number;
  evictionCommitted?: boolean;
}

interface SessionControllerEntry {
  readonly workspaceId: string;
  readonly generation: string;
  readonly controller: SessionLifecycleService;
  readonly subscriptions: DisposableStore;
  sessionCount: number;
}

interface PendingResumeEntry {
  promise: Promise<ISessionScopeHandle | undefined>;
  readonly lifetime: RestoreLifetime;
  priority: RestorePriority;
}

interface RestoreQueueEntry {
  readonly sessionId: string;
  priority: RestorePriority;
  readonly wake: (admittedAs: RestorePriority) => void;
  readonly evict: (error: Error) => void;
  readonly reporters: Set<(position: number) => void>;
}

export interface HostMemoryProbe {
  readonly freeBytes: () => number;
  readonly totalBytes: () => number;
}

const IDLE_TTL_SWEEP_BUDGET_MS = 2_000;

export class SessionManager implements ISessionManager {
  declare readonly _serviceBrand: undefined;
  private readonly sessions = new Map<string, ISessionScopeHandle>();
  private readonly ephemeral = new Map<string, { workspaceId: string; controller: SessionLifecycleService }>();
  private readonly owners = new Map<string, SessionLifecycleService>();
  private readonly pendingResumes = new Map<string, PendingResumeEntry>();
  private readonly restoreDisposal = new AbortController();
  private readonly resumeFailures = new Map<string, Error>();
  private readonly lifecycleChains = new Map<string, Promise<void>>();
  private readonly controllers = new Map<string, SessionControllerEntry>();
  private readonly controllerEntries = new Set<SessionControllerEntry>();
  private readonly controllerWorkspaces = new Map<SessionLifecycleService, string>();
  private readonly workspaceOperations = new Map<string, Set<Promise<unknown>>>();
  private readonly closingWorkspaces = new Set<string>();
  private readonly residency = new Map<string, SessionResidencyEntry>();
  private evictionTimer: ReturnType<typeof setInterval> | undefined;
  private evictionSweep: Promise<void> | undefined;
  private residencyReclaim: Promise<void> | undefined;
  private disposed = false;
  private activeRestores = 0;
  private activeBackgroundRestores = 0;
  private readonly restoreQueue: RestoreQueueEntry[] = [];
  private readonly configSubscription: IDisposable | undefined;
  private evictionAttempts = 0;
  private evictionSuccesses = 0;
  private evictionFailures = 0;
  private readonly evictionSkips = new Map<string, number>();
  private readonly unloadRefusals = new Map<string, number>();
  private readonly willAccessEmitter = new Emitter<string>();
  readonly onWillAccessSession: Event<string> = this.willAccessEmitter.event;
  private readonly maintenanceBarriers = new Set<{
    readonly barrier: (sessionId: string) => Promise<void> | void;
    readonly isActive?: (sessionId: string) => boolean;
  }>();
  private readonly willCreateEmitter = new Emitter<SessionWillCreateEvent>();
  readonly onWillCreateSession: Event<SessionWillCreateEvent> = this.willCreateEmitter.event;
  private readonly didCreateEmitter = new Emitter<SessionCreatedEvent & IWaitUntil>();
  readonly onDidCreateSession = this.didCreateEmitter.event;
  private readonly willCloseEmitter = new Emitter<SessionWillCloseEvent & IWaitUntil>();
  readonly onWillCloseSession = this.willCloseEmitter.event;
  private readonly didCloseEmitter = new Emitter<SessionClosedEvent>();
  readonly onDidCloseSession = this.didCloseEmitter.event;
  private readonly didArchiveEmitter = new Emitter<SessionArchivedEvent>();
  readonly onDidArchiveSession = this.didArchiveEmitter.event;
  private readonly didDeleteEmitter = new Emitter<SessionDeletedEvent>();
  readonly onDidDeleteSession = this.didDeleteEmitter.event;
  private readonly didForkEmitter = new Emitter<SessionForkedEvent>();
  readonly onDidForkSession = this.didForkEmitter.event;
  private readonly didSaveEphemeralEmitter = new Emitter<{ readonly sessionId: string }>();
  readonly onDidSaveEphemeral = this.didSaveEphemeralEmitter.event;

  constructor(
    @IWorkspaceInstanceManager private readonly workspaces: IWorkspaceInstanceManager,
    @ISessionIndex private readonly index: ISessionIndex,
    @IConfigService private readonly config?: IConfigService,
    @IFlagService private readonly flags?: IFlagService,
    @IInstantiationService private readonly instantiation?: IInstantiationService,
    private readonly hostMemoryProbe?: HostMemoryProbe,
  ) {
    this.configSubscription = this.config?.onDidSectionChange?.((event) => {
      if (event.domain === SESSION_RESIDENCY_SECTION) this.wakeRestoreQueue();
    });
    void this.startEvictionScheduler();
    if (this.instantiation !== undefined) {
      const recovery = this.instantiation.invokeFunction((accessor) =>
        hasColdMoveRecoveryServices(accessor, this)
          ? recoverPendingColdSessionMoves(accessor, this)
          : undefined,
      );
      if (recovery !== undefined) {
        void recovery.catch((error: unknown) => {
          if (!this.disposed) onUnexpectedError(error);
        });
      }
    }
  }

  private async recoverPendingMoveUnguarded(sessionId: string, waitForMs = 0): Promise<void> {
    if (this.instantiation === undefined) return;
    const recovery = this.instantiation.invokeFunction((accessor) =>
      hasColdMoveRecoveryServices(accessor, this)
        ? recoverColdSessionMoveUnguarded(accessor, sessionId, this, waitForMs)
        : undefined,
    );
    if (recovery !== undefined) await recovery;
  }

  registerMaintenanceBarrier(
    barrier: (sessionId: string) => Promise<void> | void,
    isActive?: (sessionId: string) => boolean,
  ): IDisposable {
    const entry = { barrier, isActive };
    this.maintenanceBarriers.add(entry);
    return toDisposable(() => {
      this.maintenanceBarriers.delete(entry);
    });
  }

  private hasActiveMaintenanceBarrier(sessionId: string): boolean {
    for (const entry of this.maintenanceBarriers) {
      if (entry.isActive === undefined || entry.isActive(sessionId)) return true;
    }
    return false;
  }

  private async awaitSessionMaintenanceRelease(sessionId: string): Promise<void> {
    this.willAccessEmitter.fire(sessionId);
    if (this.maintenanceBarriers.size === 0) return;
    const barriers = [...this.maintenanceBarriers];
    await Promise.all(barriers.map(({ barrier }) => Promise.resolve(barrier(sessionId))));
  }

  async create(options: CreateManagedSessionOptions): Promise<ISessionScopeHandle> {
    const lease = await this.workspaces.acquire(
      options.workspaceId === undefined
        ? { root: options.workDir }
        : { workspaceId: options.workspaceId, root: options.workDir },
    );
    const workspaceId = lease.instance.id;
    const create = async () => {
      await this.reclaimBeforeAdmission(options.sessionId);
      return this.runWorkspaceOperation(
        workspaceId,
        () => {
          if (options.sessionId !== undefined && this.sessions.has(options.sessionId)) {
            throw new Error2(ErrorCodes.SESSION_ALREADY_EXISTS, `Session "${options.sessionId}" already exists`);
          }
          return this.controllerForWorkspace(workspaceId).create(options);
        },
        () => lease.dispose(),
      );
    };
    if (options.sessionId === undefined) return create();
    return this.serializeLifecycle(options.sessionId, create);
  }

  resume(
    sessionId: string,
    options?: ResumeSessionOptions,
  ): Promise<ISessionScopeHandle | undefined> {
    this.willAccessEmitter.fire(sessionId);
    const closing = this.finishCommittedEviction(sessionId);
    if (closing) return closing.then(() => this.resume(sessionId, options));
    this.touchResidency(sessionId);
    const priority = this.resolveRestorePriority(options);
    const inflight = this.pendingResumes.get(sessionId);
    if (inflight !== undefined) {
      if (options?.forExecutionControl) inflight.lifetime.ownerManaged = true;
      if (priority === 'interactive') this.promotePendingRestore(sessionId, inflight);
      else this.attachRestoreQueueReporter(sessionId);
      return inflight.promise;
    }
    this.resumeFailures.delete(sessionId);
    const lifetime: RestoreLifetime = { ownerManaged: options?.forExecutionControl === true, signal: this.restoreDisposal.signal };
    const pending: PendingResumeEntry = { promise: Promise.resolve(undefined), lifetime, priority };
    const restoreTimeoutMs = this.residencyConfig().restoreTimeoutMs;
    const promise = this.serializeLifecycle(sessionId, () => withRestoreLifetime(lifetime, async () => {
      const phase = <T>(name: string, action: () => Promise<T>) => timeRestorePhase(undefined, { sessionId }, name, action);
      const live = this.sessions.get(sessionId);
      if (live !== undefined) return live;
      if (!lifetime.ownerManaged) this.startResidencyReclaim(sessionId);
      const releaseRestore = await phase('restore_queue', () => this.reserveRestoreSlot(sessionId, pending));
      try {
        await this.awaitSessionMaintenanceRelease(sessionId);
        await this.recoverPendingMoveUnguarded(sessionId, options?.waitForSessionMs);
        let target = await phase('restore_workspace', () => this.controllerForSession(sessionId));
        if (target === undefined) return undefined;
        let resumed = await phase('session_resume', () => this.runWorkspaceOperation(
          target!.workspaceId,
          () => target!.controller.resume(sessionId, options),
          target!.release,
        ));
        if (resumed === undefined) {
          await this.recoverPendingMoveUnguarded(sessionId, options?.waitForSessionMs);
          const nextSummary = await this.index.get(sessionId);
          if (nextSummary !== undefined && nextSummary.workspaceId !== target.workspaceId) {
            target = await phase('restore_workspace', () => this.controllerForSession(sessionId));
            if (target !== undefined) {
              resumed = await phase('session_resume', () => this.runWorkspaceOperation(
                target!.workspaceId,
                () => target!.controller.resume(sessionId, options),
                target!.release,
              ));
            }
          }
        }
        return resumed;
      } finally {
        releaseRestore();
      }
    }, restoreTimeoutMs)).finally(() => this.pendingResumes.delete(sessionId));
    pending.promise = promise;
    this.pendingResumes.set(sessionId, pending);
    void promise.then(
      (handle) => {
        if (handle === undefined && !this.sessions.has(sessionId)) this.dropResidency(sessionId);
      },
      (error: unknown) => {
        this.resumeFailures.set(
          sessionId,
          error instanceof Error ? error : new Error('session resume failed'),
        );
        if (!this.sessions.has(sessionId)) this.dropResidency(sessionId);
      },
    );
    return promise;
  }

  async acquire(
    sessionId: string,
    reason: string,
    options?: ResumeSessionOptions,
    signal?: AbortSignal,
  ): Promise<SessionLease | undefined> {
    signal?.throwIfAborted();
    this.willAccessEmitter.fire(sessionId);
    const liveFast = this.tryAcquireLive(sessionId, reason);
    if (liveFast !== undefined) return liveFast;
    for (let closing = this.finishCommittedEviction(sessionId); closing; closing = this.finishCommittedEviction(sessionId)) {
      if (signal) await abortable(closing, signal);
      else await closing;
    }
    const entry = this.ensureResidency(sessionId);
    this.addPin(entry, reason);
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      this.releasePin(sessionId, entry, reason);
    };
    let detach: (() => void) | undefined;
    try {
      const restore = this.resume(sessionId, options);
      const handle = signal === undefined ? await restore : await new Promise<ISessionScopeHandle | undefined>((resolve, reject) => {
        const aborted = (): void => { release(); reject(signal.reason); };
        detach = () => signal.removeEventListener('abort', aborted);
        signal.addEventListener('abort', aborted, { once: true });
        restore.then(resolve, reject);
        if (signal.aborted) aborted();
      });
      signal?.throwIfAborted();
      if (handle === undefined) { release(); return undefined; }
      return { handle, dispose: release };
    } catch (error) {
      release();
      throw error;
    } finally {
      detach?.();
    }
  }

  tryAcquireLive(sessionId: string, reason: string, options?: AcquireLiveSessionOptions): SessionLease | undefined {
    if (this.hasActiveMaintenanceBarrier(sessionId)) return undefined;
    const existing = this.residency.get(sessionId);
    if (existing?.evictionCommitted || existing?.closing !== undefined || (existing?.closingPending ?? 0) > 0) {
      return undefined;
    }
    const controller = this.owners.get(sessionId);
    const workspaceId = controller === undefined ? undefined : this.controllerWorkspaces.get(controller);
    if (workspaceId !== undefined && this.closingWorkspaces.has(workspaceId)) {
      return undefined;
    }
    const preserveIdle = options?.preserveIdle === true;
    const handle = preserveIdle ? this.sessions.get(sessionId) : this.get(sessionId);
    if (handle === undefined) return undefined;
    const entry = this.ensureResidency(sessionId);
    if (entry.evictionCommitted || entry.closing !== undefined || (entry.closingPending ?? 0) > 0) {
      return undefined;
    }
    this.addPin(entry, reason, preserveIdle);
    let released = false;
    return {
      handle,
      dispose: () => {
        if (released) return;
        released = true;
        this.releasePin(sessionId, entry, reason);
      },
    };
  }

  acquireLive(sessionId: string, reason: string, options?: AcquireLiveSessionOptions): Promise<SessionLease | undefined> {
    return this.serializeLifecycle(sessionId, async () => {
      const preserveIdle = options?.preserveIdle === true;
      const handle = preserveIdle
        ? (this.residency.get(sessionId)?.evictionCommitted ? undefined : this.sessions.get(sessionId))
        : this.get(sessionId);
      if (handle === undefined) return undefined;
      const entry = this.ensureResidency(sessionId);
      this.addPin(entry, reason, preserveIdle);
      let released = false;
      return {
        handle,
        dispose: () => {
          if (released) return;
          released = true;
          this.releasePin(sessionId, entry, reason);
        },
      };
    });
  }

  get(sessionId: string): ISessionScopeHandle | undefined {
    if (this.residency.get(sessionId)?.evictionCommitted) return undefined;
    const handle = this.sessions.get(sessionId);
    if (handle !== undefined) {
      const entry = this.residency.get(sessionId);
      if (entry !== undefined) entry.lastAccess = Date.now();
    }
    return handle;
  }

  residencyReport(): SessionResidencyReport {
    let pinnedSessions = 0;
    let idleSessions = 0;
    const pinsByReason: Record<string, number> = {};
    for (const entry of this.residency.values()) {
      if (entry.pins > 0) pinnedSessions += 1;
      else if (entry.idleSince !== undefined) idleSessions += 1;
      for (const [reason, count] of entry.pinReasons) pinsByReason[reason] = (pinsByReason[reason] ?? 0) + count;
    }
    return {
      liveSessions: this.sessions.size,
      pinnedSessions,
      idleSessions,
      pendingRestores: this.pendingResumes.size,
      lifecycleOperations: this.lifecycleChains.size,
      evictionAttempts: this.evictionAttempts,
      evictionSuccesses: this.evictionSuccesses,
      evictionFailures: this.evictionFailures,
      evictionSkips: Object.fromEntries(this.evictionSkips),
      unloadRefusals: Object.fromEntries(this.unloadRefusals),
      pinsByReason,
    };
  }

  async evictIfIdle(sessionId: string, options?: { readonly ignoreIdleTtl?: boolean }): Promise<boolean> {
    if (!this.evictionEnabled()) return this.skipEviction('disabled');
    if (this.isEphemeral(sessionId)) return this.skipEviction('ephemeral');
    return this.serializeLifecycle(sessionId, async () => {
      const entry = this.residency.get(sessionId);
      const controller = this.owners.get(sessionId);
      if (entry === undefined || controller === undefined) return this.skipEviction('not_live');
      if (entry.pins > 0) return this.skipEviction('pinned');
      const idleSince = entry.idleSince;
      if (idleSince === undefined) return this.skipEviction('active');
      const config = this.residencyConfig();
      const overHeap = this.isOverResidentHeap(config);
      const overCapacity = this.sessions.size > config.maxLiveSessions;
      const now = Date.now();
      const minimum = overCapacity || overHeap ? config.minIdleMs : config.idleTtlMs;
      if (options?.ignoreIdleTtl !== true && now - idleSince < minimum) {
        const allowYoungOverCapacity =
          (overCapacity || (overHeap && this.isUnderHostMemoryPressure(config))) && !this.hasAgedIdleCandidate(sessionId, config.minIdleMs, now);
        if (!allowYoungOverCapacity) return this.skipEviction('idle_ttl');
      }
      const generation = entry.generation;
      this.evictionAttempts += 1;
      try {
        if (entry.generation !== generation || entry.pins > 0) return this.skipEviction('pinned');
        const workspaceId = this.controllerWorkspaces.get(controller);
        if (workspaceId === undefined || controller.unload === undefined) return this.skipEviction('no_controller');
        const unloading: Promise<boolean> = Promise.resolve().then(() => this.runWorkspaceOperation(
          workspaceId,
          () => controller.unload!(
            sessionId,
            () => {
              if (entry.generation !== generation || entry.pins > 0) return false;
              entry.closing = unloading;
              entry.evictionCommitted = true;
              return true;
            },
            (reason) => { this.unloadRefusals.set(reason, (this.unloadRefusals.get(reason) ?? 0) + 1); },
          ),
        ));
        try {
          const unloaded = await unloading;
          if (unloaded) this.evictionSuccesses += 1;
          return unloaded;
        } finally {
          if (entry.closing === unloading && this.residency.get(sessionId) === entry) entry.closing = undefined;
        }
      } catch (error) {
        this.evictionFailures += 1;
        if (this.residency.get(sessionId) === entry) {
          entry.idleSince = entry.pins === 0 && !this.isSessionActive(this.sessions.get(sessionId)) ? Date.now() : undefined;
        }
        throw error;
      }
    });
  }

  private finishCommittedEviction(sessionId: string): Promise<void | boolean> | undefined {
    const entry = this.residency.get(sessionId);
    if (!entry?.evictionCommitted) return undefined;
    return entry.closing ??= this.close(sessionId).finally(() => { entry.closing = undefined; });
  }

  async whenResumeSettled(sessionId: string): Promise<void> {
    await this.pendingResumes.get(sessionId)?.promise;
    const failure = this.resumeFailures.get(sessionId);
    if (failure !== undefined) throw failure;
    await this.owners.get(sessionId)?.whenResumeSettled(sessionId);
  }

  private serializeLifecycle<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    const prev = this.lifecycleChains.get(sessionId) ?? Promise.resolve();
    const run = prev.then(work, work);
    const next = run.then(
      () => undefined,
      () => undefined,
    );
    this.lifecycleChains.set(sessionId, next);
    void next.finally(() => {
      if (this.lifecycleChains.get(sessionId) === next) this.lifecycleChains.delete(sessionId);
    });
    return run;
  }

  private serializeLifecycleForKeys<T>(keys: readonly string[], work: () => Promise<T>): Promise<T> {
    const [first, ...rest] = keys;
    if (first === undefined) return work();
    return this.serializeLifecycle(first, () => this.serializeLifecycleForKeys(rest, work));
  }

  private lifecycleKeys(...ids: (string | undefined)[]): string[] {
    return [...new Set(ids.filter((id): id is string => id !== undefined))].toSorted();
  }

  withLifecycleSerialization<T>(
    sessionId: string,
    work: (unguarded: UnguardedSessionLifecycle) => Promise<T>,
  ): Promise<T> {
    this.willAccessEmitter.fire(sessionId);
    return this.serializeLifecycle(sessionId, async () => {
      await this.awaitSessionMaintenanceRelease(sessionId);
      return work({
        archive: () => this.archiveInner(sessionId),
        restore: () => this.restoreInner(sessionId),
        delete: () => this.deleteInner(sessionId),
      });
    });
  }

  list(): readonly ISessionScopeHandle[] {
    return [...this.sessions.values()];
  }

  listEphemeral(): readonly ISessionScopeHandle[] {
    return [...this.ephemeral.keys()].flatMap((id) => {
      const handle = this.sessions.get(id);
      return handle === undefined ? [] : [handle];
    });
  }

  ephemeralEntry(sessionId: string): EphemeralSessionEntry | undefined {
    const entry = this.ephemeral.get(sessionId);
    if (entry === undefined) return undefined;
    return {
      sessionId,
      workspaceId: entry.workspaceId,
      handle: this.sessions.get(sessionId),
      movedToTarget: entry.controller.isEphemeralMovedToTarget(sessionId),
    };
  }

  listEphemeralEntries(): readonly EphemeralSessionEntry[] {
    return [...this.ephemeral.entries()].map(([sessionId, entry]) => ({
      sessionId,
      workspaceId: entry.workspaceId,
      handle: this.sessions.get(sessionId),
      movedToTarget: entry.controller.isEphemeralMovedToTarget(sessionId),
    }));
  }

  isEphemeral(sessionId: string): boolean {
    return this.ephemeral.has(sessionId);
  }

  isEphemeralSavePending(sessionId: string): boolean {
    return this.ephemeral.get(sessionId)?.controller.isEphemeralSavePending(sessionId) === true;
  }

  ephemeralSaveError(sessionId: string): string | undefined {
    return this.ephemeral.get(sessionId)?.controller.ephemeralSaveError(sessionId);
  }

  async saveEphemeral(sessionId: string): Promise<SaveEphemeralResult> {
    return this.serializeLifecycle(sessionId, async () => {
      const target = this.ephemeral.get(sessionId);
      if (target === undefined) {
        throw new Error2(ErrorCodes.SESSION_NOT_FOUND, `temporary session ${sessionId} does not exist`);
      }
      let result: SaveEphemeralResult = 'queued';
      try {
        result = await this.runWorkspaceOperation(target.workspaceId, () => target.controller.saveEphemeral(sessionId));
        return result;
      } finally {
        if (result === 'saved' || !target.controller.hasEphemeralSession(sessionId)) {
          this.ephemeral.delete(sessionId);
          this.didSaveEphemeralEmitter.fire({ sessionId });
          this.retireControllerIfIdle(target.workspaceId, target.controller);
        }
      }
    });
  }

  private async savePendingEphemeralOnCloseInner(sessionId: string): Promise<void> {
    const target = this.ephemeral.get(sessionId);
    if (target === undefined) return;
    try {
      await this.runWorkspaceOperation(target.workspaceId, () =>
        target.controller.saveEphemeral(sessionId, { forceOnClose: true }),
      );
    } finally {
      if (!target.controller.hasEphemeralSession(sessionId)) {
        this.ephemeral.delete(sessionId);
        this.didSaveEphemeralEmitter.fire({ sessionId });
        this.retireControllerIfIdle(target.workspaceId, target.controller);
      }
    }
  }

  private beginClosingPending(sessionId: string): () => void {
    const entry = this.residency.get(sessionId);
    if (entry === undefined) return () => {};
    entry.closingPending = (entry.closingPending ?? 0) + 1;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      entry.closingPending = Math.max(0, (entry.closingPending ?? 1) - 1);
    };
  }

  async close(sessionId: string): Promise<void> {
    const endPending = this.beginClosingPending(sessionId);
    try {
      await this.serializeLifecycle(sessionId, async () => {
        const temporary = this.ephemeral.get(sessionId);
        if (temporary !== undefined) {
          if (temporary.controller.isEphemeralSaveProtected(sessionId)) {
            await this.savePendingEphemeralOnCloseInner(sessionId);
            return;
          }
          await this.deleteInner(sessionId);
          return;
        }
        const controller = this.owners.get(sessionId);
        if (controller === undefined) return;
        const workspaceId = this.controllerWorkspaces.get(controller);
        if (workspaceId === undefined) return;
        await this.runWorkspaceOperation(workspaceId, () => controller.close(sessionId));
      });
    } finally {
      endPending();
    }
  }

  async closeWorkspace(workspaceId: string): Promise<void> {
    this.closingWorkspaces.add(workspaceId);
    try {
      await this.waitForWorkspaceOperations(workspaceId);
      const entries = [...this.controllerEntries].filter(
        (entry) => entry.workspaceId === workspaceId,
      );
      for (const entry of entries) {
        for (const handle of entry.controller.list()) {
          if (this.isEphemeral(handle.id)) {
            if (entry.controller.isEphemeralSaveProtected(handle.id)) {
              await entry.controller.saveEphemeral(handle.id, { forceOnClose: true });
              if (!entry.controller.hasEphemeralSession(handle.id)) {
                this.ephemeral.delete(handle.id);
                this.didSaveEphemeralEmitter.fire({ sessionId: handle.id });
              }
            } else {
              await entry.controller.delete(handle.id, () => {
                this.ephemeral.delete(handle.id);
                this.didDeleteEmitter.fire({ sessionId: handle.id });
              });
            }
          } else {
            await entry.controller.close(handle.id);
          }
        }
      }
      for (const entry of entries) this.retireEntryIfIdle(workspaceId, entry);
    } finally {
      this.closingWorkspaces.delete(workspaceId);
    }
  }

  private async archiveInner(sessionId: string): Promise<void> {
    await this.awaitSessionMaintenanceRelease(sessionId);
    await this.recoverPendingMoveUnguarded(sessionId);
    if (this.isEphemeral(sessionId)) {
      throw new Error2(ErrorCodes.REQUEST_INVALID, 'temporary sessions cannot be archived');
    }
    if (!this.sessions.has(sessionId)) {
      await this.instantiation!.invokeFunction((accessor) => setColdSessionArchived(accessor, sessionId, true));
      return;
    }
    const target = await this.controllerForSession(sessionId);
    if (target === undefined) return;
    await this.runWorkspaceOperation(
      target.workspaceId,
      () => target.controller.archive(sessionId),
      target.release,
    );
  }

  async archive(sessionId: string): Promise<void> {
    this.willAccessEmitter.fire(sessionId);
    const endPending = this.beginClosingPending(sessionId);
    try {
      await this.serializeLifecycle(sessionId, () => this.archiveInner(sessionId));
    } finally {
      endPending();
    }
  }

  move(sessionId: string, request: MoveColdSessionRequest): Promise<MoveColdSessionResult> {
    if (this.instantiation === undefined) {
      throw new Error2(ErrorCodes.INTERNAL, 'Session manager cannot move sessions without instantiation service');
    }
    return this.instantiation.invokeFunction((accessor) => moveColdSession(accessor, sessionId, request, this));
  }

  private async restoreInner(
    sessionId: string,
    options?: ResumeSessionOptions,
  ): Promise<ISessionScopeHandle | undefined> {
    await this.awaitSessionMaintenanceRelease(sessionId);
    await this.recoverPendingMoveUnguarded(sessionId, options?.waitForSessionMs);
    let target = await this.controllerForSession(sessionId);
    if (target === undefined) return undefined;
    let restored = await this.runWorkspaceOperation(
      target.workspaceId,
      () => target!.controller.restore(sessionId, options),
      target.release,
    );
    if (restored === undefined) {
      await this.recoverPendingMoveUnguarded(sessionId, options?.waitForSessionMs);
      const nextSummary = await this.index.get(sessionId);
      if (nextSummary !== undefined && nextSummary.workspaceId !== target.workspaceId) {
        target = await this.controllerForSession(sessionId);
        if (target !== undefined) {
          restored = await this.runWorkspaceOperation(
            target.workspaceId,
            () => target!.controller.restore(sessionId, options),
            target!.release,
          );
        }
      }
    }
    return restored;
  }

  async restore(sessionId: string, options?: ResumeSessionOptions): Promise<ISessionScopeHandle | undefined> {
    this.willAccessEmitter.fire(sessionId);
    return this.serializeLifecycle(sessionId, () => this.restoreInner(sessionId, options));
  }

  async delete(sessionId: string): Promise<void> {
    this.willAccessEmitter.fire(sessionId);
    const endPending = this.beginClosingPending(sessionId);
    try {
      await this.serializeLifecycle(sessionId, () => this.deleteInner(sessionId));
    } finally {
      endPending();
    }
  }

  private async deleteInner(sessionId: string): Promise<void> {
    await this.awaitSessionMaintenanceRelease(sessionId);
    await this.recoverPendingMoveUnguarded(sessionId);
    const temporary = this.ephemeral.get(sessionId);
    if (
      temporary === undefined &&
      !this.sessions.has(sessionId) &&
      !this.pendingResumes.has(sessionId) &&
      this.instantiation !== undefined
    ) {
      const summary = await this.index.get(sessionId);
      if (summary === undefined) {
        throw new Error2(ErrorCodes.SESSION_NOT_FOUND, `session ${sessionId} does not exist`);
      }
      if (
        !this.controllers.has(summary.workspaceId) &&
        !this.closingWorkspaces.has(summary.workspaceId) &&
        !this.workspaceOperations.has(summary.workspaceId)
      ) {
        const deletedCold = await this.instantiation.invokeFunction((accessor) =>
          tryDeleteColdSession(accessor, summary),
        );
        if (deletedCold) {
          this.didDeleteEmitter.fire({ sessionId });
          return;
        }
      }
    }
    const target = temporary === undefined ? await this.controllerForSession(sessionId) : { ...temporary, release: undefined };
    if (target === undefined) {
      throw new Error2(ErrorCodes.SESSION_NOT_FOUND, `session ${sessionId} does not exist`);
    }
    await this.runWorkspaceOperation(
      target.workspaceId,
      () => target.controller.delete(sessionId, () => {
        this.ephemeral.delete(sessionId);
        this.didDeleteEmitter.fire({ sessionId });
      }),
      target.release,
    );
    if (temporary !== undefined) {
      this.retireControllerIfIdle(target.workspaceId, target.controller);
    }
  }

  async fork(options: ForkSessionOptions): Promise<ISessionScopeHandle> {
    this.willAccessEmitter.fire(options.sourceSessionId);
    return this.serializeLifecycleForKeys(
      this.lifecycleKeys(options.sourceSessionId, options.newSessionId),
      async () => {
        await this.awaitSessionMaintenanceRelease(options.sourceSessionId);
        const target = await this.controllerForSession(options.sourceSessionId);
        if (target === undefined) {
          throw new Error2(
            ErrorCodes.SESSION_NOT_FOUND,
            `session ${options.sourceSessionId} does not exist`,
          );
        }
        const sourceHandle = this.sessions.get(options.sourceSessionId);
        if (options.turnIndex === undefined) {
          await this.prepareForkSourceCheckpoints(sourceHandle);
        }
        return this.runWorkspaceOperation(
          target.workspaceId,
          () => withForkCheckpointSource(
            {
              sourceSessionId: options.sourceSessionId,
              sourceAgentWire: (agentId) => this.readLiveAgentWire(sourceHandle, agentId),
            },
            () => target.controller.fork(options),
          ),
          target.release,
        );
      },
    );
  }

  async createChild(options: CreateChildSessionOptions): Promise<ISessionScopeHandle> {
    this.willAccessEmitter.fire(options.sourceSessionId);
    return this.serializeLifecycleForKeys(
      this.lifecycleKeys(options.sourceSessionId, options.newSessionId),
      async () => {
        await this.awaitSessionMaintenanceRelease(options.sourceSessionId);
        const target = await this.controllerForSession(options.sourceSessionId);
        if (target === undefined) {
          throw new Error2(
            ErrorCodes.SESSION_NOT_FOUND,
            `session ${options.sourceSessionId} does not exist`,
          );
        }
        const sourceHandle = this.sessions.get(options.sourceSessionId);
        return this.runWorkspaceOperation(
          target.workspaceId,
          () => withForkCheckpointSource(
            {
              sourceSessionId: options.sourceSessionId,
              sourceAgentWire: (agentId) => this.readLiveAgentWire(sourceHandle, agentId),
            },
            () => target.controller.createChild(options),
          ),
          target.release,
        );
      },
    );
  }

  private readLiveAgentWire(
    sourceHandle: ISessionScopeHandle | undefined,
    agentId: string,
  ): IWireService | undefined {
    try {
      const agents = sourceHandle?.accessor?.get(IAgentLifecycleService);
      return agents?.get(agentId)?.accessor?.get(IWireService);
    } catch {
      return undefined;
    }
  }

  private async prepareForkSourceCheckpoints(
    sourceHandle: ISessionScopeHandle | undefined,
  ): Promise<void> {
    if (sourceHandle === undefined || this.isSessionActive(sourceHandle)) return;
    let agents: IAgentLifecycleService | undefined;
    try {
      agents = sourceHandle.accessor?.get(IAgentLifecycleService);
    } catch {
      return;
    }
    if (agents === undefined) return;
    for (const agent of agents.list()) {
      try {
        await agent.accessor.get(IEventDispatcher).saveReplayCheckpoint?.();
      } catch {
      }
    }
  }

  async promoteAgent(options: PromoteAgentOptions): Promise<ISessionScopeHandle> {
    options.signal?.throwIfAborted();
    this.willAccessEmitter.fire(options.sourceSessionId);
    const snapshot = await this.serializeLifecycle(options.sourceSessionId, async () => {
      options.signal?.throwIfAborted();
      await this.awaitSessionMaintenanceRelease(options.sourceSessionId);
      const source = await this.controllerForSession(options.sourceSessionId);
      if (source === undefined) {
        throw new Error2(ErrorCodes.SESSION_NOT_FOUND, `session ${options.sourceSessionId} does not exist`);
      }
      return this.runWorkspaceOperation(
        source.workspaceId,
        () => source.controller.readPromotionSource(options),
        source.release,
      );
    });
    options.signal?.throwIfAborted();
    const lease = await this.workspaces.acquire({ root: snapshot.workDir });
    const workspaceId = lease.instance.id;
    const promote = () => this.runWorkspaceOperation(
      workspaceId,
      () => this.controllerForWorkspace(workspaceId).materializePromotion(snapshot, options),
      () => lease.dispose(),
    );
    return options.newSessionId === undefined ? promote() : this.serializeLifecycle(options.newSessionId, promote);
  }

  async ensureSessionGroup(sessionId: string): Promise<EnsuredSessionGroup> {
    if (this.instantiation === undefined) {
      throw new Error2(ErrorCodes.INTERNAL, 'Session manager cannot resolve group authority without instantiation service');
    }
    const instantiation = this.instantiation;
    this.willAccessEmitter.fire(sessionId);
    return this.serializeLifecycle(sessionId, async () => {
      await this.awaitSessionMaintenanceRelease(sessionId);
      await this.recoverPendingMoveUnguarded(sessionId);
      return instantiation.invokeFunction((accessor) => ensureSessionGroupUnguarded(accessor, sessionId));
    });
  }

  async detachSessionGroup(sessionId: string): Promise<DetachedSessionGroup> {
    if (this.instantiation === undefined) {
      throw new Error2(ErrorCodes.INTERNAL, 'Session manager cannot detach group without instantiation service');
    }
    const instantiation = this.instantiation;
    this.willAccessEmitter.fire(sessionId);
    return this.serializeLifecycle(sessionId, async () => {
      await this.awaitSessionMaintenanceRelease(sessionId);
      await this.recoverPendingMoveUnguarded(sessionId);
      return instantiation.invokeFunction((accessor) => detachSessionGroupUnguarded(accessor, sessionId));
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.restoreDisposal.abort();
    await Promise.allSettled([this.residencyReclaim, this.evictionSweep, ...[...this.pendingResumes.values()].map(({ promise }) => promise)]);
    await this.configSubscription?.dispose();
    if (this.evictionTimer !== undefined) clearInterval(this.evictionTimer);
    for (const state of this.residency.values()) await state.activitySubscription?.dispose();
    this.residency.clear();
    for (const { controller, subscriptions } of [...this.controllerEntries].toReversed()) {
      await subscriptions.dispose();
      await controller.dispose();
    }
    this.controllerEntries.clear();
    this.controllers.clear();
    this.controllerWorkspaces.clear();
    this.workspaceOperations.clear();
    this.closingWorkspaces.clear();
    this.sessions.clear();
    this.ephemeral.clear();
    this.owners.clear();
    this.pendingResumes.clear();
    this.resumeFailures.clear();
    this.lifecycleChains.clear();
    this.willCreateEmitter.dispose();
    this.didCreateEmitter.dispose();
    this.willCloseEmitter.dispose();
    this.didCloseEmitter.dispose();
    this.didArchiveEmitter.dispose();
    this.didDeleteEmitter.dispose();
    this.didForkEmitter.dispose();
    this.didSaveEphemeralEmitter.dispose();
  }

  private async isUnstartedSession(sessionId: string): Promise<boolean> {
    if (this.instantiation === undefined) return false;
    let stores: {
      docs?: IAtomicDocumentStore;
      storage?: IFileSystemStorageService;
      bootstrap?: IBootstrapService;
    };
    try {
      stores = this.instantiation.invokeFunction(accessor => ({
        docs: accessor.get(IAtomicDocumentStore),
        storage: accessor.get(IFileSystemStorageService),
        bootstrap: accessor.get(IBootstrapService),
      }));
    } catch {
      return false;
    }
    if (stores.docs === undefined || stores.storage === undefined || stores.bootstrap === undefined) return false;
    const summary = await this.index.get(sessionId);
    if (summary === undefined) return false;
    const scope = sessionScopeOf(workspacePersistenceScope(stores.bootstrap.scope('sessions'), summary.workspaceId), sessionId);
    const metadata = await stores.docs.get<{ agents?: Record<string, unknown> }>(scope, 'state.json');
    if (metadata === undefined || Object.keys(metadata.agents ?? {}).length > 0) return false;
    const size = await stores.storage.size(`${scope}/agents/main`, 'wire.jsonl');
    return size === undefined || size === 0;
  }

  private resolveRestorePriority(options?: ResumeSessionOptions): RestorePriority {
    if (options?.forExecutionControl === true || options?.priority === 'interactive' || restorePriority() === 'interactive') {
      return 'interactive';
    }
    if (options?.priority === 'background' || restorePriority() === 'background') {
      return 'background';
    }
    return 'interactive';
  }

  private canAdmitRestore(priority: RestorePriority, limit: number): boolean {
    if (this.activeRestores >= limit) return false;
    if (priority === 'interactive') return true;
    if (limit <= 1) return this.activeRestores === 0;
    return this.activeBackgroundRestores < Math.max(1, Math.floor(limit / 2)) && this.activeRestores < limit - 1;
  }

  private ensureRestoreQueueSpace(priority: RestorePriority, maxQueuedRestores: number): boolean {
    if (maxQueuedRestores <= 0) return false;
    let backgroundQueued = 0;
    for (const entry of this.restoreQueue) {
      if (entry.priority !== 'interactive') backgroundQueued += 1;
    }
    if (priority === 'background') {
      const backgroundQueueLimit = maxQueuedRestores === 1 ? 1 : Math.max(1, Math.floor(maxQueuedRestores / 2));
      return backgroundQueued < backgroundQueueLimit && this.restoreQueue.length < maxQueuedRestores;
    }
    if (this.restoreQueue.length < maxQueuedRestores) return true;
    for (let index = this.restoreQueue.length - 1; index >= 0; index -= 1) {
      const candidate = this.restoreQueue[index]!;
      if (candidate.priority !== 'interactive') {
        this.restoreQueue.splice(index, 1);
        candidate.evict(new Error2(ErrorCodes.SESSION_BUSY, 'Session restore queue is full. Retry the saved message after another session finishes restoring.'));
        return true;
      }
    }
    return false;
  }

  private insertRestoreQueueEntry(entry: RestoreQueueEntry): void {
    if (entry.priority === 'interactive') {
      const firstBackground = this.restoreQueue.findIndex((queued) => queued.priority !== 'interactive');
      if (firstBackground >= 0) {
        this.restoreQueue.splice(firstBackground, 0, entry);
        return;
      }
    }
    this.restoreQueue.push(entry);
  }

  private reportRestoreQueuePositions(): void {
    this.restoreQueue.forEach((entry, index) => {
      const position = index + 1;
      for (const report of entry.reporters) report(position);
    });
  }

  private attachRestoreQueueReporter(sessionId: string): RestoreQueueEntry | undefined {
    const entry = this.restoreQueue.find((queued) => queued.sessionId === sessionId);
    const observer = restoreQueueObserver();
    if (entry !== undefined && observer !== undefined) {
      entry.reporters.add(observer);
      observer(this.restoreQueue.indexOf(entry) + 1);
    }
    return entry;
  }

  private promotePendingRestore(sessionId: string, pending: PendingResumeEntry): void {
    pending.priority = 'interactive';
    const entry = this.restoreQueue.find((queued) => queued.sessionId === sessionId);
    if (entry === undefined) return;
    const observer = restoreQueueObserver();
    if (observer !== undefined) entry.reporters.add(observer);
    if (entry.priority !== 'interactive') {
      const index = this.restoreQueue.indexOf(entry);
      if (index >= 0) this.restoreQueue.splice(index, 1);
      entry.priority = 'interactive';
      this.insertRestoreQueueEntry(entry);
      this.wakeRestoreQueue();
      return;
    }
    if (observer !== undefined) observer(this.restoreQueue.indexOf(entry) + 1);
  }

  private async reserveRestoreSlot(sessionId: string, pending: PendingResumeEntry): Promise<() => void> {
    if (this.sessions.has(sessionId) || await this.isUnstartedSession(sessionId)) return () => {};
    const config = this.residencyConfig();
    const priority = pending.priority;
    let admittedAs: RestorePriority;
    if (!this.canAdmitRestore(priority, config.maxConcurrentRestores)) {
      if (!this.ensureRestoreQueueSpace(priority, config.maxQueuedRestores)) {
        throw new Error2(ErrorCodes.SESSION_BUSY, 'Session restore queue is full. Retry the saved message after another session finishes restoring.');
      }
      const signal = restoreSignal();
      const reporters = new Set<(position: number) => void>();
      const observer = restoreQueueObserver();
      if (observer !== undefined) reporters.add(observer);
      admittedAs = await new Promise<RestorePriority>((resolve, reject) => {
        const entry: RestoreQueueEntry = {
          sessionId,
          priority,
          wake: (grantedAs) => {
            signal?.removeEventListener('abort', aborted);
            this.activeRestores += 1;
            if (grantedAs === 'background') this.activeBackgroundRestores += 1;
            resolve(grantedAs);
          },
          evict: (error) => {
            signal?.removeEventListener('abort', aborted);
            reject(error);
          },
          reporters,
        };
        const aborted = () => {
          const index = this.restoreQueue.indexOf(entry);
          if (index >= 0) this.restoreQueue.splice(index, 1);
          signal?.removeEventListener('abort', aborted);
          this.wakeRestoreQueue();
          reject(signal?.reason);
        };
        this.insertRestoreQueueEntry(entry);
        this.reportRestoreQueuePositions();
        signal?.addEventListener('abort', aborted, { once: true });
        if (signal?.aborted) aborted();
      });
    } else {
      admittedAs = priority;
      this.activeRestores += 1;
      if (admittedAs === 'background') this.activeBackgroundRestores += 1;
    }
    let released = false;
    const signal = restoreSignal();
    const release = () => {
      if (released) return;
      released = true;
      signal?.removeEventListener('abort', release);
      this.activeRestores = Math.max(0, this.activeRestores - 1);
      if (admittedAs === 'background') {
        this.activeBackgroundRestores = Math.max(0, this.activeBackgroundRestores - 1);
      }
      this.wakeRestoreQueue();
    };
    signal?.addEventListener('abort', release, { once: true });
    if (signal?.aborted) release();
    return release;
  }

  private wakeRestoreQueue(): void {
    const limit = this.residencyConfig().maxConcurrentRestores;
    let index = 0;
    while (this.activeRestores < limit && index < this.restoreQueue.length) {
      const entry = this.restoreQueue[index]!;
      if (!this.canAdmitRestore(entry.priority, limit)) {
        index += 1;
        continue;
      }
      this.restoreQueue.splice(index, 1);
      entry.wake(entry.priority);
    }
    this.reportRestoreQueuePositions();
  }

  private ensureResidency(sessionId: string): SessionResidencyEntry {
    let entry = this.residency.get(sessionId);
    if (entry === undefined) {
      entry = {
        pins: 0,
        pinReasons: new Map(),
        idleSince: Date.now(),
        lastAccess: Date.now(),
        generation: 0,
      };
      this.residency.set(sessionId, entry);
    }
    return entry;
  }

  private isSessionActive(handle: ISessionScopeHandle | undefined): boolean {
    if (handle === undefined) return false;
    try {
      const state = handle.accessor.get(ISessionActivityView).state();
      return state.busy || state.pendingInteraction !== 'none';
    } catch {
      return false;
    }
  }

  private touchResidency(sessionId: string): void {
    const entry = this.ensureResidency(sessionId);
    entry.lastAccess = Date.now();
    entry.generation += 1;
    entry.preservedIdleSince = undefined;
    entry.idleSince = entry.pins === 0 && !this.isSessionActive(this.sessions.get(sessionId)) ? Date.now() : undefined;
  }

  private registerResidency(sessionId: string, handle: ISessionScopeHandle): void {
    const entry = this.ensureResidency(sessionId);
    const previous = entry.activitySubscription?.dispose();
    if (isPromiseLike(previous)) previous.catch(onUnexpectedError);
    const update = (): void => {
      const active = this.isSessionActive(handle);
      if (active) entry.preservedIdleSince = undefined;
      entry.idleSince = entry.pins === 0 && !active
        ? (entry.idleSince ?? entry.preservedIdleSince ?? Date.now())
        : undefined;
      if (entry.pins === 0) entry.preservedIdleSince = undefined;
      entry.generation += 1;
    };
    try {
      entry.activitySubscription = handle.accessor.get(ISessionActivityView).onDidChange(update);
    } catch {
      entry.activitySubscription = undefined;
    }
    update();
  }

  private addPin(entry: SessionResidencyEntry, reason: string, preserveIdle = false): void {
    if (preserveIdle) {
      if (entry.pins === 0 && entry.idleSince !== undefined) entry.preservedIdleSince = entry.idleSince;
    } else {
      entry.preservedIdleSince = undefined;
    }
    entry.pins += 1;
    entry.pinReasons.set(reason, (entry.pinReasons.get(reason) ?? 0) + 1);
    entry.generation += 1;
    entry.idleSince = undefined;
  }

  private skipEviction(reason: string): false {
    this.evictionSkips.set(reason, (this.evictionSkips.get(reason) ?? 0) + 1);
    return false;
  }

  private releasePin(sessionId: string, expected: SessionResidencyEntry, reason: string): void {
    const remaining = (expected.pinReasons.get(reason) ?? 0) - 1;
    if (remaining > 0) expected.pinReasons.set(reason, remaining);
    else expected.pinReasons.delete(reason);
    const entry = this.residency.get(sessionId);
    if (entry !== expected) return;
    entry.pins = Math.max(0, entry.pins - 1);
    entry.generation += 1;
    if (entry.pins === 0) {
      const handle = this.sessions.get(sessionId);
      if (handle === undefined) {
        this.dropResidency(sessionId);
      } else {
        this.registerResidency(sessionId, handle);
      }
    }
  }

  private dropResidency(sessionId: string): void {
    const entry = this.residency.get(sessionId);
    const previous = entry?.activitySubscription?.dispose();
    if (isPromiseLike(previous)) previous.catch(onUnexpectedError);
    this.residency.delete(sessionId);
  }

  private residencyConfig(): Required<SessionResidencyConfig> {
    const configured = this.config?.get<SessionResidencyConfig>(SESSION_RESIDENCY_SECTION) ?? {};
    return { ...DEFAULT_SESSION_RESIDENCY_CONFIG, ...configured };
  }

  private evictionEnabled(): boolean {
    return this.flags?.enabled(SESSION_IDLE_EVICTION_FLAG_ID) === true;
  }

  private isOverResidentHeap(config: Required<SessionResidencyConfig>): boolean {
    if (config.maxResidentHeapBytes <= 0) return false;
    const { heapUsed, external } = process.memoryUsage();
    return heapUsed + external >= config.maxResidentHeapBytes;
  }

  private isUnderHostMemoryPressure(config: Required<SessionResidencyConfig>): boolean {
    if (config.maxResidentHeapBytes <= 0) return false;
    if (this.hostMemoryProbe === undefined && process.env['VITEST'] !== undefined) return false;
    const total = this.hostMemoryProbe !== undefined ? this.hostMemoryProbe.totalBytes() : totalmem();
    const threshold = hostMemoryPressureThresholdBytes(total);
    if (threshold <= 0) return false;
    const free = this.hostMemoryProbe !== undefined ? this.hostMemoryProbe.freeBytes() : freemem();
    return Number.isFinite(free) && free < threshold;
  }

  private isUnderMemoryPressure(config: Required<SessionResidencyConfig>): boolean {
    return this.isOverResidentHeap(config) || this.isUnderHostMemoryPressure(config);
  }

  private hasAgedIdleCandidate(excludeSessionId: string, minIdleMs: number, now: number): boolean {
    for (const [id, entry] of this.residency.entries()) {
      if (
        id !== excludeSessionId &&
        entry.pins === 0 &&
        entry.idleSince !== undefined &&
        this.sessions.has(id) &&
        !this.isEphemeral(id) &&
        now - entry.idleSince >= minIdleMs
      ) {
        return true;
      }
    }
    return false;
  }

  private async reclaimBeforeAdmission(openingSessionId?: string): Promise<void> {
    if (this.disposed || !this.evictionEnabled()) return;
    const config = this.residencyConfig();
    if (this.sessions.size < config.maxLiveSessions && !this.isUnderMemoryPressure(config)) return;
    if (this.residencyReclaim !== undefined) {
      await this.residencyReclaim;
      if (this.disposed) return;
      const latest = this.residencyConfig();
      if (this.sessions.size < latest.maxLiveSessions) return;
    }
    this.startResidencyReclaim(openingSessionId, true);
    await this.residencyReclaim;
  }

  private startResidencyReclaim(openingSessionId?: string, forAdmission = openingSessionId !== undefined): void {
    if (this.residencyReclaim !== undefined || !this.evictionEnabled()) return;
    this.residencyReclaim = withoutRestoreAttempt(() => this.reclaimIdleResidency(openingSessionId, forAdmission))
      .catch(onUnexpectedError).finally(() => { this.residencyReclaim = undefined; });
  }

  private async reclaimIdleResidency(openingSessionId?: string, forAdmission = openingSessionId !== undefined): Promise<void> {
    const config = this.residencyConfig();
    const targetSize = config.maxLiveSessions - (forAdmission ? 1 : 0);
    const skipped = new Set<string>();
    for (let remaining = this.sessions.size; remaining > 0 && !this.disposed; remaining--) {
      const hostPressure = this.isUnderHostMemoryPressure(config);
      const overCapacity = this.sessions.size > targetSize;
      if (!overCapacity && !hostPressure && !this.isOverResidentHeap(config)) return;
      const forceYoung = overCapacity || hostPressure;
      const now = Date.now();
      const idleCandidates = [...this.residency.entries()]
        .filter(([id, entry]) => id !== openingSessionId && !skipped.has(id) && entry.pins === 0 &&
          entry.idleSince !== undefined && this.sessions.has(id) && !this.isEphemeral(id))
        .toSorted((left, right) => left[1].lastAccess - right[1].lastAccess);
      const candidate = idleCandidates.find(([, entry]) => now - entry.idleSince! >= config.minIdleMs) ??
        (forceYoung ? idleCandidates[0] : undefined);
      if (candidate === undefined) return;
      const unloaded = await this.evictIfIdle(candidate[0], { ignoreIdleTtl: forceYoung });
      if (unloaded) {
        if (!overCapacity || this.sessions.size <= targetSize) return;
      } else {
        skipped.add(candidate[0]);
      }
    }
  }

  private async startEvictionScheduler(): Promise<void> {
    await this.config?.ready;
    if (this.disposed || !this.evictionEnabled() || this.evictionTimer !== undefined) return;
    const interval = this.residencyConfig().sweepIntervalMs;
    if (interval <= 0) return;
    this.evictionTimer = setInterval(() => void this.evictOne().catch(() => undefined), interval);
    this.evictionTimer.unref?.();
  }

  private async evictOne(): Promise<void> {
    if (this.disposed || !this.evictionEnabled()) return;
    if (this.evictionSweep !== undefined) return this.evictionSweep;
    const sweep = this.runEvictionSweep().finally(() => {
      if (this.evictionSweep === sweep) this.evictionSweep = undefined;
    });
    this.evictionSweep = sweep;
    return sweep;
  }

  private async runEvictionSweep(): Promise<void> {
    if (this.disposed || !this.evictionEnabled()) return;
    const config = this.residencyConfig();
    if (this.isUnderMemoryPressure(config)) {
      this.startResidencyReclaim(undefined, false);
      await this.residencyReclaim;
      return;
    }
    const deadline = performance.now() + IDLE_TTL_SWEEP_BUDGET_MS;
    const now = Date.now();
    const idleCandidates = [...this.residency.entries()]
      .filter(([id, entry]) => entry.pins === 0 && entry.idleSince !== undefined && this.sessions.has(id) && !this.isEphemeral(id))
      .toSorted((left, right) => left[1].lastAccess - right[1].lastAccess);
    const expiredCandidates = idleCandidates.filter(([, entry]) => now - entry.idleSince! >= config.idleTtlMs);
    const attempted = new Set<string>();
    let evicted = 0;
    for (const [sessionId] of expiredCandidates) {
      if (this.disposed || !this.evictionEnabled()) return;
      if (attempted.size > 0) {
        if (performance.now() >= deadline) break;
        await yieldToEventLoop();
        if (this.disposed || !this.evictionEnabled()) return;
        if (performance.now() >= deadline) break;
      }
      attempted.add(sessionId);
      let unloaded = false;
      try {
        unloaded = await this.evictIfIdle(sessionId);
      } catch (error) {
        onUnexpectedError(error);
      }
      if (unloaded) evicted += 1;
    }
    if (evicted > 0 || this.disposed || !this.evictionEnabled()) return;
    if (attempted.size > 0 && performance.now() >= deadline) return;
    const capacityPressure = this.sessions.size > config.maxLiveSessions;
    if (!capacityPressure) return;
    const agedCandidates = idleCandidates.filter(([id, entry]) => !attempted.has(id) && now - entry.idleSince! >= config.minIdleMs);
    for (const [sessionId] of agedCandidates) {
      attempted.add(sessionId);
      if (await this.evictIfIdle(sessionId)) return;
    }
    if (this.sessions.size > config.maxLiveSessions) {
      for (const [sessionId] of idleCandidates) {
        if (attempted.has(sessionId)) continue;
        if (await this.evictIfIdle(sessionId, { ignoreIdleTtl: true })) return;
      }
    }
  }

  private controllerForWorkspace(workspaceId: string): SessionLifecycleService {
    const workspace = this.workspaces.get(workspaceId);
    if (workspace === undefined) throw new Error(`workspace ${workspaceId} is not materialized`);
    const generation = workspace.program.sessionControllerGeneration;
    const existing = this.controllers.get(workspaceId);
    if (existing?.generation === generation) return existing.controller;
    const controller = workspace.program.createSessionController();
    const subscriptions = new DisposableStore();
    const entry: SessionControllerEntry = {
      workspaceId,
      generation,
      controller,
      subscriptions,
      sessionCount: 0,
    };
    subscriptions.add(controller.onWillCreateSession((event) => this.willCreateEmitter.fire(event)));
    subscriptions.add(controller.onDidCreateSession((event) => {
      entry.sessionCount += 1;
      this.sessions.set(event.sessionId, event.handle);
      this.owners.set(event.sessionId, controller);
      if (event.handle.accessor?.get(ISessionContext).ephemeral === true) {
        this.ephemeral.set(event.sessionId, { workspaceId, controller });
      }
      this.registerResidency(event.sessionId, event.handle);
      this.didCreateEmitter.fire(event);
    }));
    subscriptions.add(controller.onWillCloseSession((event) => this.willCloseEmitter.fire(event)));
    subscriptions.add(controller.onDidCloseSession((event) => {
      entry.sessionCount -= 1;
      this.sessions.delete(event.sessionId);
      this.owners.delete(event.sessionId);
      this.dropResidency(event.sessionId);
      this.didCloseEmitter.fire(event);
      this.retireEntryIfIdle(workspaceId, entry);
    }));
    subscriptions.add(controller.onDidArchiveSession((event) => {
      entry.sessionCount -= 1;
      this.sessions.delete(event.sessionId);
      this.owners.delete(event.sessionId);
      this.dropResidency(event.sessionId);
      this.didArchiveEmitter.fire(event);
      this.retireEntryIfIdle(workspaceId, entry);
    }));
    subscriptions.add(controller.onDidForkSession((event) => this.didForkEmitter.fire(event)));
    subscriptions.add(controller.onDidReadyPendingEphemeralSave((sessionId) => {
      if (this.disposed || !this.isEphemeral(sessionId) || !controller.isEphemeralSavePending(sessionId)) return;
      void this.saveEphemeral(sessionId).catch((error) => {
        if (isError2(error) && error.code === ErrorCodes.SESSION_NOT_FOUND) return;
        onUnexpectedError(error);
      });
    }));
    this.controllerEntries.add(entry);
    this.controllerWorkspaces.set(controller, workspaceId);
    this.controllers.set(workspaceId, entry);
    if (existing !== undefined) this.retireEntryIfIdle(workspaceId, existing);
    return controller;
  }

  private hasEphemeralController(controller: SessionLifecycleService): boolean {
    for (const entry of this.ephemeral.values()) {
      if (entry.controller === controller) return true;
    }
    return false;
  }

  private retireControllerIfIdle(workspaceId: string, controller: SessionLifecycleService): void {
    for (const entry of this.controllerEntries) {
      if (entry.controller === controller) {
        this.retireEntryIfIdle(workspaceId, entry);
        return;
      }
    }
  }

  private retireEntryIfIdle(workspaceId: string, entry: SessionControllerEntry): void {
    if (entry.sessionCount !== 0 || !this.controllerEntries.has(entry)) return;
    if (this.hasEphemeralController(entry.controller)) return;
    this.controllerEntries.delete(entry);
    this.controllerWorkspaces.delete(entry.controller);
    if (this.controllers.get(workspaceId) === entry) this.controllers.delete(workspaceId);
    const subscriptions = entry.subscriptions.dispose();
    if (isPromiseLike(subscriptions)) subscriptions.catch(onUnexpectedError);
    const controller = entry.controller.dispose();
    if (isPromiseLike(controller)) controller.catch(onUnexpectedError);
  }

  private async controllerForSession(sessionId: string): Promise<{
    readonly workspaceId: string;
    readonly controller: SessionLifecycleService;
    readonly release?: () => void;
  } | undefined> {
    const live = this.owners.get(sessionId);
    if (live !== undefined) {
      const workspaceId = this.controllerWorkspaces.get(live);
      if (workspaceId === undefined) return undefined;
      return { workspaceId, controller: live };
    }
    const summary = await this.index.get(sessionId);
    if (summary === undefined) return undefined;
    const lease = await this.workspaces.acquire({
      workspaceId: summary.workspaceId,
      root: summary.cwd,
    });
    try {
      throwIfRestoreAborted();
      return {
        workspaceId: lease.instance.id,
        controller: this.controllerForWorkspace(lease.instance.id),
        release: () => lease.dispose(),
      };
    } catch (error) {
      lease.dispose();
      throw error;
    }
  }

  private runWorkspaceOperation<T>(
    workspaceId: string,
    operation: () => Promise<T>,
    release?: () => void,
  ): Promise<T> {
    if (this.closingWorkspaces.has(workspaceId)) {
      release?.();
      return Promise.reject(new Error(`workspace ${workspaceId} is closing`));
    }
    const promise = Promise.resolve().then(operation);
    let operations = this.workspaceOperations.get(workspaceId);
    if (operations === undefined) {
      operations = new Set();
      this.workspaceOperations.set(workspaceId, operations);
    }
    operations.add(promise);
    return promise.finally(() => {
      operations.delete(promise);
      if (operations.size === 0) this.workspaceOperations.delete(workspaceId);
      release?.();
    });
  }

  private async waitForWorkspaceOperations(workspaceId: string): Promise<void> {
    while (true) {
      const operations = this.workspaceOperations.get(workspaceId);
      if (operations === undefined || operations.size === 0) return;
      await Promise.allSettled(operations);
    }
  }
}

registerScopedService(LifecycleScope.App, ISessionManager, SessionManager, ScopeActivation.OnScopeCreated, 'sessionManager');
