import { createDecorator, type ServiceIdentifier } from '#/_base/di/instantiation';
import type { ISessionScopeHandle } from '#/_base/di/scope';
import type { IDisposable } from '#/_base/di/lifecycle';
import type { Event, IWaitUntil } from '#/_base/event';
import type {
  MoveColdSessionRequest,
  MoveColdSessionResult,
} from '#/workspace/sessionLifecycle/coldSessionMove';
import type {
  CreateChildSessionOptions,
  CreateSessionOptions,
  ForkSessionOptions,
  PromoteAgentOptions,
  ResumeSessionOptions,
  SessionArchivedEvent,
  SessionClosedEvent,
  SessionCreatedEvent,
  SessionDeletedEvent,
  SessionForkedEvent,
  SessionWillCloseEvent,
  SessionWillCreateEvent,
} from '#/workspace/sessionLifecycle/sessionLifecycle';

export interface CreateManagedSessionOptions extends CreateSessionOptions {
  readonly workspaceId?: string;
}

export interface UnguardedSessionLifecycle {
  archive(): Promise<void>;
  restore(): Promise<ISessionScopeHandle | undefined>;
  delete(): Promise<void>;
}

export interface SessionLease extends IDisposable {
  readonly handle: ISessionScopeHandle;
}

export interface AcquireLiveSessionOptions {
  readonly preserveIdle?: boolean;
}

export interface SessionResidencyReport {
  readonly liveSessions: number;
  readonly pinnedSessions: number;
  readonly idleSessions: number;
  readonly pendingRestores: number;
  readonly lifecycleOperations: number;
  readonly evictionAttempts: number;
  readonly evictionSuccesses: number;
  readonly evictionFailures: number;
  /** Eviction candidates skipped before `unload`, by reason. */
  readonly evictionSkips?: Readonly<Record<string, number>>;
  /** `unload` refusals that kept a session resident, by reason. */
  readonly unloadRefusals?: Readonly<Record<string, number>>;
  /** Currently held session leases, by acquisition reason. */
  readonly pinsByReason?: Readonly<Record<string, number>>;
}

export type SaveEphemeralResult = 'saved' | 'queued';

export interface EphemeralSessionEntry {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly handle?: ISessionScopeHandle;
  readonly movedToTarget: boolean;
}

export interface ISessionManager {
  readonly _serviceBrand: undefined;
  readonly onWillAccessSession?: Event<string>;
  registerMaintenanceBarrier?(
    barrier: (sessionId: string) => Promise<void> | void,
    isActive?: (sessionId: string) => boolean,
  ): IDisposable;
  readonly onWillCreateSession?: Event<SessionWillCreateEvent>;
  readonly onDidCreateSession?: Event<SessionCreatedEvent & IWaitUntil>;
  readonly onWillCloseSession?: Event<SessionWillCloseEvent & IWaitUntil>;
  readonly onDidCloseSession?: Event<SessionClosedEvent>;
  readonly onDidArchiveSession?: Event<SessionArchivedEvent>;
  readonly onDidDeleteSession?: Event<SessionDeletedEvent>;
  readonly onDidForkSession?: Event<SessionForkedEvent>;
  readonly onDidSaveEphemeral?: Event<{ readonly sessionId: string }>;
  create(options: CreateManagedSessionOptions): Promise<ISessionScopeHandle>;
  resume(sessionId: string, options?: ResumeSessionOptions): Promise<ISessionScopeHandle | undefined>;
  acquire?(sessionId: string, reason: string, options?: ResumeSessionOptions, signal?: AbortSignal): Promise<SessionLease | undefined>;
  acquireLive?(sessionId: string, reason: string, options?: AcquireLiveSessionOptions): Promise<SessionLease | undefined>;
  /** Synchronously pins an already-live healthy session without waiting behind non-closing lifecycle operations; returns `undefined` if cold, closing, archiving, deleting, or evicting. */
  tryAcquireLive?(sessionId: string, reason: string, options?: AcquireLiveSessionOptions): SessionLease | undefined;
  get(sessionId: string): ISessionScopeHandle | undefined;
  residencyReport?(): SessionResidencyReport;
  evictIfIdle?(sessionId: string, options?: { readonly ignoreIdleTtl?: boolean }): Promise<boolean>;
  whenResumeSettled(sessionId: string): Promise<void>;
  withLifecycleSerialization<T>(
    sessionId: string,
    work: (unguarded: UnguardedSessionLifecycle) => Promise<T>,
  ): Promise<T>;
  list(): readonly ISessionScopeHandle[];
  listEphemeral(): readonly ISessionScopeHandle[];
  ephemeralEntry?(sessionId: string): EphemeralSessionEntry | undefined;
  listEphemeralEntries?(): readonly EphemeralSessionEntry[];
  isEphemeral(sessionId: string): boolean;
  isEphemeralSavePending?(sessionId: string): boolean;
  ephemeralSaveError?(sessionId: string): string | undefined;
  saveEphemeral(sessionId: string): Promise<SaveEphemeralResult>;
  close(sessionId: string): Promise<void>;
  closeWorkspace?(workspaceId: string): Promise<void>;
  archive(sessionId: string): Promise<void>;
  /** Cold-moves an unloaded local session between registered local workspaces, or prechecks eligibility when `dryRun` is true. */
  move?(sessionId: string, request: MoveColdSessionRequest): Promise<MoveColdSessionResult>;
  restore(sessionId: string, options?: ResumeSessionOptions): Promise<ISessionScopeHandle | undefined>;
  delete(sessionId: string): Promise<void>;
  fork(options: ForkSessionOptions): Promise<ISessionScopeHandle>;
  createChild(options: CreateChildSessionOptions): Promise<ISessionScopeHandle>;
  /** Opens a subagent as its own top-level thread, in the workspace of the subagent's working directory. */
  promoteAgent?(options: PromoteAgentOptions): Promise<ISessionScopeHandle>;
  /** Durably establishes and returns the opener session's deterministic group token without touching recency. */
  ensureSessionGroup?(sessionId: string): Promise<{ readonly groupId: string; readonly originKey: string }>;
  /** Explicitly detaches a session from its group and cuts legacy edges without touching recency. */
  detachSessionGroup?(sessionId: string): Promise<{ readonly detached: boolean; readonly sessionId: string; readonly previousGroupId?: string }>;
}

export const ISessionManager: ServiceIdentifier<ISessionManager> = createDecorator<ISessionManager>('sessionManager');
