import { randomUUID } from 'node:crypto';

import { isAbsolute, join, relative, resolve } from 'pathe';

import type { IInstantiationService } from '#/_base/di/instantiation';
import { Disposable, type IDisposable } from '#/_base/di/lifecycle';
import type { LedgerEntry } from '#/_base/lifecycle/ledger';
import {
  createScopedChildHandle,
  type ISessionScopeHandle,
} from '#/_base/di/scope';
import { unwrapErrorCause } from '#/_base/errors/errors';
import { onUnexpectedError } from '#/_base/errors/unexpectedError';
import { AsyncEmitter, Emitter, type Event, type IWaitUntil } from '#/_base/event';
import { ILogService } from '#/_base/log/log';
import { IWireService } from '#/wire/wire';
import { restoreSignal, timeRestorePhase } from '#/session/agentLifecycle/restoreTiming';
import { drainLogCloses } from '#/_base/log/logService';
import { DEFAULT_PLAN_MODE_SECTION } from '#/features/plan/configSection';
import { IAgentPlanService } from '#/features/plan/plan';
import { IAgentExecutionService } from '#/agent/execution/execution';
import { IAgentPromptService } from '#/agent/prompt/prompt';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentTaskService } from '#/agent/task/task';
import { TERMINAL_STATUSES, type AgentTaskStatus } from '#/agent/task/types';
import { pruneResumeRecords, type DispatchResumeRecord } from '#/session/dispatch/resume';
import { AGENT_META_OVERLAY_INDEX_KEY, mergeAgentMetaOverlay, type BaseSessionMetaWithOverlay } from '#/session/sessionMetadata/agentMetaOverlay';
import { LifecycleScope } from '#/app/scopes';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IConfigService } from '#/app/config/config';
import { IEventService } from '#/app/event/event';
import { SessionMetaUpdated } from '#/session/sessionMetadata/sessionMetaEvents';
import {
  CHILD_SESSION_KIND,
  CHILD_SESSION_KIND_KEY,
  CREATED_BY_AGENT_ID_KEY,
  CREATED_BY_SESSION_ID_KEY,
  ISessionIndex,
  ISessionIndexMirror,
  PARENT_SESSION_ID_KEY,
  SESSION_GROUP_ID_KEY,
  type SessionUsageSummary,
} from '#/app/sessionIndex/sessionIndex';
import { stripSessionGroupControls } from '#/app/sessionIndex/sessionGroup';
import { IPluginUsageService } from '#/app/pluginUsage/pluginUsage';
import { IRetainedUsageService } from '#/app/retainedUsage/retainedUsage';
import { ITelemetryService, privateSessionTelemetry } from '#/app/telemetry/telemetry';
import { ErrorCodes, Error2, isError2 } from '#/errors';
import { IHostFileSystem, type HostDirEntry } from '#/os/interface/hostFileSystem';
import { SESSION_LOCK_SCOPE, sessionLockKey } from '#/persistence/backends/node-fs/fileLock';
import {
  type AppendLogTruncation,
  IAppendLogStore,
} from '#/persistence/interface/appendLogStore';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import {
  IFileSystemStorageService,
  isStorageError,
  StorageErrors,
  type IStorageLock,
} from '#/persistence/interface/storage';
import { IAgentLifecycleService, MAIN_AGENT_ID, type AgentRemovalMode } from '#/session/agentLifecycle/agentLifecycle';
import { ensureMainAgent } from '#/session/agentLifecycle/mainAgent';
import { IAgentProfileService } from '#/agent/profile/profile';
import { isExternalExecutorProfile } from '#/agent/fullCompaction/proactiveRenewal';
import { resolveAgentEffectiveTrustTier } from '#/agent/profile/trustTier';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { ISessionDeliveryService, resolveCreateDeliveryMode } from '#/session/delivery/delivery';
import { IAgentUsageService } from '#/agent/usage/usage';
import { isSubagentMeta, labelsFromAgentMeta, subagentParentAgentId, subagentProfileName, subagentWorkspaceRoots } from '#/session/agentLifecycle/subagentMetadata';
import { ISessionActivityView } from '#/session/sessionActivity/sessionActivity';
import { ISessionSubagentService } from '#/session/subagent/subagent';
import { ISessionExecutionControl } from '#/session/executionControl/executionControl';
import { ISessionContext, sessionContextSeed } from '#/session/sessionContext/sessionContext';
import {
  sessionEphemeralMcpServersSeed,
  sessionPluginMcpServersSeed,
} from '#/session/mcp/ephemeralMcpServers';
import { sessionDeclaredUserToolsSeed } from '#/agent/userTool/userTool';
import { sessionAgentProfileCatalogSeed } from '#/session/sessionAgentProfileCatalog/agentProfileCatalogSeed';
import { ISessionAgentProfileCatalog } from '#/session/sessionAgentProfileCatalog/sessionAgentProfileCatalog';
import { DEFAULT_AGENT_PROFILE_NAME, type AgentProfile } from '#/app/agentProfileCatalog/agentProfileCatalog';
import { isFileId } from '#/app/file/fileService';
import { SESSION_MEDIA_DIR } from '#/agent/media/mediaRef';
import {
  type AgentMeta,
  externalClientMetaOf,
  FORKED_FROM_KEY,
  ISessionMetadata,
  PROMOTED_FROM_KEY,
  type SessionForkedFrom,
  type SessionMeta,
  type SessionPromotedFrom,
} from '#/session/sessionMetadata/sessionMetadata';
import { readAgentOutcome } from '#/session/sessionMetadata/agentOutcomeStore';
import { ISessionSkillCatalogData } from '#/session/sessionSkillCatalog/skillCatalogData';
import { ISessionInstructionsProvider } from '#/session/sessionInstructions/instructionsProvider';
import { ISessionContextSourceReloader } from '#/session/contextRebuild/contextSourceReloader';
import { ISessionMcpHandle } from '#/session/mcp/sessionMcpHandle';
import { ISessionWorkspaceInfo } from '#/session/workspaceInfo/workspaceInfo';
import { ISessionHookWorkspace } from '#/features/externalHooks/session/hookRules';
import { toEpochMs } from '#/session/sessionMetadata/sessionMetadataService';
import { ISessionToolPolicy } from '#/session/sessionToolPolicy/sessionToolPolicy';
import { ISessionTerminalService } from '#/session/terminal/terminalService';
import { IEventDispatcher } from '#/state/eventDispatcher';
import {
  AGENT_WIRE_RECORD_KEY,
  createWireMetadataRecord,
  type WireRecord,
} from '#/wire/record';
import { addUsage, type TokenUsage } from '#/kosong/contract/usage';
import { repairWireJournal } from '#/wire/repair';
import { WIRE_TRANSCRIPT_RECEIPT_KEY } from '#/wire/transcriptReceipt';
import { IModelService } from '#/kosong/model/model';
import { IProviderService } from '#/kosong/provider/provider';
import { isUntrustedTrustTier } from '#/kosong/provider/trustTier';
import { IWorkspaceContext } from '#/workspace/workspaceContext/workspaceContext';
import { IUserAgentProfileLoader } from '#/workspace/workspaceAgentProfileLoader/userAgentProfileLoader';
import { IPluginAgentProfileLoader } from '#/workspace/workspaceAgentProfileLoader/pluginAgentProfileLoader';
import {
  IExplicitAgentProfileLoader,
} from '#/workspace/workspaceAgentProfileLoader/explicitAgentProfileLoader';
import {
  IExtraAgentProfileLoader,
} from '#/workspace/workspaceAgentProfileLoader/extraAgentProfileLoader';
import {
  IWorkspaceAgentProfileLoader,
} from '#/workspace/workspaceAgentProfileLoader/workspaceAgentProfileLoader';
import { IWorkspaceDirs } from '#/workspace/workspaceDirs/workspaceDirs';
import { IAgentActivityView } from '#/agent/activityView/activityView';
import { BranchBase, ContextClear } from '#/agent/contextMemory/contextEvents';
import {
  PLUGIN_TOOL_CONTEXT_VERSION,
  PluginToolContextSeeded,
  readPluginToolContextState,
  resolveBranchPluginToolContextSeed,
} from '#/agent/plugin/pluginToolContextOps';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import { IAgentFullCompactionService } from '#/agent/fullCompaction/fullCompaction';
import { contextWindowEpochKey } from '#/agent/fullCompaction/windowEpoch';
import { IAgentStateService } from '#/agent/state/agentState';
import { IAgentTokenCountingService } from '#/agent/tokenCounting/tokenCounting';
import { IAgentExecutorRegistry } from '#/app/agentExecutor/agentExecutor';
import { buildBranchSeedMessages } from '#/features/btw/seedBuilder';
import { readTodoState, todoKey } from '#/session/todo/todoOps';
import { externalAcpForkRecords } from './internal/externalFork';
import { externalMaterialForkRecords } from './internal/externalMaterialFork';
import { IWorkspaceSkillCatalog } from '#/workspace/workspaceSkillCatalog/workspaceSkillCatalog';
import { IWorkspaceInstructionsService } from '#/workspace/workspaceInstructions/workspaceInstructions';
import { IWorkspaceMcpService } from '#/workspace/workspaceMcp/workspaceMcp';
import { PLUGIN_SKILL_SOURCE_ID } from '#/app/skillCatalog/skillSource';
import { IPluginService } from '#/app/plugin/plugin';
import { IPersonaStore, type PersonaSnapshot } from '#/app/persona/personaStore';
import { SESSION_STAGING_MARKER_KEY } from '#/app/sessionIndex/sessionIndexSource';

import {
  agentScopeOf,
  hasAuthoritativeColdSessionBody,
  isPendingSessionMoveIntent,
  legacySessionMetaScopeOf,
  SESSION_MOVE_INTENT_SCOPE,
  SessionOwnershipLostError,
  sessionDirOf,
  sessionScopeOf,
} from './internal/addressing';

const REPLAY_CHECKPOINT_CONCURRENCY = 8;
const EXIT_REPLAY_CHECKPOINT_TIMEOUT_MS = 500;
const COPY_CONCURRENCY = 16;
const AGENT_IO_CONCURRENCY = 4;
const STAGING_MARKER_BYTES = new Uint8Array([49]);

async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = Array.from<R>({ length: items.length });
  const workerCount = Math.min(Math.max(1, limit), items.length);
  let cursor = 0;
  let failed = false;
  let firstError: unknown;
  const run = async (): Promise<void> => {
    while (!failed) {
      if (signal?.aborted === true) {
        if (!failed) {
          failed = true;
          firstError = signal.reason ?? new Error('Aborted');
        }
        return;
      }
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      try {
        results[index] = await worker(items[index]!, index);
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => run()));
  if (failed) throw firstError;
  return results;
}

function raceBooleanWithSignal(promise: Promise<boolean>, signal?: AbortSignal): Promise<boolean> {
  if (signal === undefined) return promise;
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve, reject) => {
    const onAbort = () => resolve(false);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}
import { SessionArchived } from './sessionLifecycleEvents';
import {
  collectTargetedForkCopyFilter,
  mediaFileIdFromEntry,
  type ForkCopyFilter,
} from './internal/forkRetainedResources';
import {
  assertForkTurnIndex,
  countVisibleUserTurns,
  sliceMainRecordsAtTurn,
  sliceSubagentRecordsAtTime,
  type MainTurnSlice,
} from './internal/forkTurnSlice';
import {
  collectPromotedDescendantIds,
  filterPromotedDescendantRecords,
  filterPromotedRecords,
  normalizePromotedDescendantMeta,
  normalizePromotedTaskDocument,
  ownedAgentParentId,
  promotedExecutorSession,
  retargetPromotedRecords,
  settlePromotedWireRecords,
  sliceSettledAgentRecords,
  type PromotedAgentOutcome,
  type PromotedDescendantSource,
  type PromotedTaskDocument,
  type PromotionSource,
} from './internal/promoteAgent';
import {
  type CreateChildSessionOptions,
  type CreateSessionOptions,
  type ForkSessionOptions,
  type PromoteAgentOptions,
  type ResumeSessionOptions,
  type SessionArchivedEvent,
  type SessionCleanupReceipt,
  type SessionClosedEvent,
  type SessionCreatedEvent,
  type SessionForkedEvent,
  type SessionUnloadRefusal,
  type SessionWillCloseEvent,
  type SessionWillCreateEvent,
  ISessionLifecycleService,
} from './sessionLifecycle';

type MaterializeSessionOptions = Omit<CreateSessionOptions, 'sessionId'> & {
  readonly sessionId: string;
  readonly rollbackOnMaterializationFailure?: boolean;
  readonly skipIndexLookup?: boolean;
  readonly requireExistingOwnedSession?: boolean;
  readonly isCreating?: () => boolean;
};

const NO_ABORT = new AbortController().signal;
const CHECKPOINT_IDLE_DELAY_MS = 1_000;
const RESUME_PRUNE_INTERVAL_MS = 60_000;

const SESSION_CREATE_RELOAD_SKILL_SOURCES: readonly string[] = [
  'user',
  'explicit',
  'extra',
  PLUGIN_SKILL_SOURCE_ID,
];
const SKILL_RELOAD_THROTTLE_MS = 2_000;

function addUsageByModel(
  target: Record<string, TokenUsage>,
  byModel: Readonly<Record<string, TokenUsage>> | undefined,
): TokenUsage | undefined {
  if (byModel === undefined) return undefined;
  let total: TokenUsage | undefined;
  for (const [model, usage] of Object.entries(byModel)) {
    target[model] = target[model] === undefined ? { ...usage } : addUsage(target[model], usage);
    total = total === undefined ? { ...usage } : addUsage(total, usage);
  }
  return total;
}

function isPersistenceFailure(error: unknown): boolean {
  if (error instanceof AggregateError) return error.errors.some(isPersistenceFailure);
  const code = (error as { readonly code?: unknown } | undefined)?.code;
  return typeof code === 'string' && (code.startsWith('storage.') || code.startsWith('persistence.'));
}

function aggregateSessionUsage(
  handle: ISessionScopeHandle,
  coldDescendantRecords: readonly (readonly WireRecord[])[] = [],
  coldDescendantMetas: readonly AgentMeta[] = [],
): SessionUsageSummary | undefined {
  if (handle.accessor.get(ISessionContext).isPrivate?.() === true) return undefined;
  let total: TokenUsage | undefined;
  const byModel: Record<string, TokenUsage> = {};
  for (const agent of handle.accessor.get(IAgentLifecycleService).list()) {
    try {
      const status = agent.accessor.get(IAgentUsageService).status();
      const byModelTotal = addUsageByModel(byModel, status.byModel);
      const agentTotal = status.total ?? byModelTotal;
      if (agentTotal !== undefined) {
        total = total === undefined ? { ...agentTotal } : addUsage(total, agentTotal);
      }
    } catch {}
  }
  for (let index = 0; index < coldDescendantRecords.length; index += 1) {
    const records = coldDescendantRecords[index]!;
    let foundWireUsage = false;
    for (const record of records) {
      if (record.type !== 'usage.record') continue;
      const model = typeof record['model'] === 'string' ? record['model'] : undefined;
      const usage = record['usage'] as TokenUsage | undefined;
      if (model === undefined || usage === undefined || typeof usage.inputOther !== 'number') continue;
      foundWireUsage = true;
      byModel[model] = byModel[model] === undefined ? { ...usage } : addUsage(byModel[model]!, usage);
      total = total === undefined ? { ...usage } : addUsage(total, usage);
    }
    if (!foundWireUsage) {
      const meta = coldDescendantMetas[index];
      if (meta?.usage !== undefined) {
        total = total === undefined ? { ...meta.usage } : addUsage(total, meta.usage);
        if (meta.model !== undefined && meta.model.length > 0) {
          byModel[meta.model] = byModel[meta.model] === undefined
            ? { ...meta.usage }
            : addUsage(byModel[meta.model]!, meta.usage);
        }
      }
    }
  }
  if (total === undefined) return undefined;
  return {
    total,
    byModel: Object.keys(byModel).length === 0 ? undefined : byModel,
    wireComplete: true,
  };
}

export class SessionLifecycleService extends Disposable implements ISessionLifecycleService {
  declare readonly _serviceBrand: undefined;
  private readonly sessions = new Map<string, ISessionScopeHandle>();
  private readonly _onWillCreateSession = this._register(
    new Emitter<SessionWillCreateEvent>(),
  );
  readonly onWillCreateSession: Event<SessionWillCreateEvent> =
    this._onWillCreateSession.event;
  private readonly _onDidCreateSession = this._register(
    new AsyncEmitter<SessionCreatedEvent & IWaitUntil>(),
  );
  readonly onDidCreateSession: Event<SessionCreatedEvent & IWaitUntil> =
    this._onDidCreateSession.event;
  private readonly _onWillCloseSession = this._register(
    new AsyncEmitter<SessionWillCloseEvent & IWaitUntil>(),
  );
  readonly onWillCloseSession: Event<SessionWillCloseEvent & IWaitUntil> =
    this._onWillCloseSession.event;
  private readonly _onDidCloseSession = this._register(new Emitter<SessionClosedEvent>());
  readonly onDidCloseSession: Event<SessionClosedEvent> = this._onDidCloseSession.event;
  private readonly _onDidCleanup = this._register(new Emitter<SessionCleanupReceipt>());
  readonly onDidCleanup: Event<SessionCleanupReceipt> = this._onDidCleanup.event;
  private readonly _onDidArchiveSession = this._register(new Emitter<SessionArchivedEvent>());
  readonly onDidArchiveSession: Event<SessionArchivedEvent> = this._onDidArchiveSession.event;
  private readonly _onDidForkSession = this._register(new Emitter<SessionForkedEvent>());
  readonly onDidForkSession: Event<SessionForkedEvent> = this._onDidForkSession.event;
  private readonly _onDidReadyPendingEphemeralSave = this._register(new Emitter<string>());
  readonly onDidReadyPendingEphemeralSave: Event<string> = this._onDidReadyPendingEphemeralSave.event;
  private readonly resuming = new Map<string, Promise<ISessionScopeHandle | undefined>>();
  private readonly sessionLocks = new Map<string, IStorageLock>();
  private readonly lockReleases = new Map<string, Promise<void>>();
  private readonly deferredSessionLockReleases = new Set<string>();
  private readonly resumeFailures = new Map<string, Error>();
  private readonly ephemeralSessions = new Set<string>();
  private readonly ephemeralMovedToTarget = new Set<string>();
  private readonly pendingEphemeralSaves = new Map<string, IDisposable>();
  private readonly ephemeralSaveRequested = new Set<string>();
  private readonly ephemeralSaveErrors = new Map<string, string>();
  private readonly checkpointTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly checkpointSaves = new Map<string, Promise<boolean>>();
  private readonly checkpointSubscriptions = new Map<string, IDisposable>();
  private readonly resumePrunes = new Map<string, { at: number; running?: Promise<void> }>();
  private readonly receiptDiscoveries = new WeakMap<ISessionScopeHandle, ISessionSubagentService>();
  private readonly prePersistence = new WeakMap<ISessionScopeHandle, { revoke(): void; entry: LedgerEntry }[]>();
  private lastSkillReloadAt = 0;
  private inflightSkillReload?: Promise<void>;

  constructor(
    private readonly instantiation: IInstantiationService,
    @IWorkspaceContext private readonly workspaceContext: IWorkspaceContext,
    @IBootstrapService private readonly bootstrap: IBootstrapService,
    @IConfigService private readonly config: IConfigService,
    @ISessionIndex private readonly index: ISessionIndex,
    @ISessionIndexMirror private readonly indexMirror: ISessionIndexMirror,
    @IRetainedUsageService private readonly retainedUsage: IRetainedUsageService,
    @IAppendLogStore private readonly appendLogStore: IAppendLogStore,
    @IAtomicDocumentStore private readonly docs: IAtomicDocumentStore,
    @IFileSystemStorageService private readonly storage: IFileSystemStorageService,
    @ILogService private readonly log: ILogService,
    @IHostFileSystem private readonly hostFs: IHostFileSystem,
    @IEventService private readonly event: IEventService,
    @ITelemetryService private readonly telemetry: ITelemetryService,
    @IWorkspaceAgentProfileLoader
    private readonly workspaceAgentProfileLoader: IWorkspaceAgentProfileLoader,
    @IExtraAgentProfileLoader
    private readonly extraAgentProfileLoader: IExtraAgentProfileLoader,
    @IExplicitAgentProfileLoader
    private readonly explicitAgentProfileLoader: IExplicitAgentProfileLoader,
    @IUserAgentProfileLoader
    private readonly userAgentProfileLoader: IUserAgentProfileLoader,
    @IPluginAgentProfileLoader
    private readonly pluginAgentProfileLoader: IPluginAgentProfileLoader,
    @IWorkspaceDirs private readonly workspaceDirs: IWorkspaceDirs,
    @IWorkspaceSkillCatalog private readonly workspaceSkillCatalog: IWorkspaceSkillCatalog,
    @IWorkspaceInstructionsService private readonly workspaceInstructions: IWorkspaceInstructionsService,
    @IWorkspaceMcpService private readonly workspaceMcp: IWorkspaceMcpService,
    @IPluginService private readonly plugins: IPluginService,
    @IModelService private readonly models: IModelService,
    @IProviderService private readonly providers: IProviderService,
    private readonly acquireWorkspaceReference: () => IDisposable,
    onDispose?: () => void,
    private readonly hookWorkspace?: ISessionHookWorkspace,
  ) {
    super();
    if (onDispose !== undefined) this._register({ dispose: onDispose });
    this._register({
      dispose: () => {
        const pending = [...this.sessionLocks.keys()].map((sessionId) => this.releaseSessionLock(sessionId));
        Promise.all(pending).catch(onUnexpectedError);
      },
    });
  }

  override async dispose(): Promise<void> {
    const pendingSaves = [...this.ephemeralSaveRequested];
    for (const sessionId of pendingSaves) {
      try {
        await this.saveEphemeral(sessionId, { forceOnClose: true });
      } catch (error) {
        this.log.error('failed to flush pending temporary session save during disposal', { sessionId, error });
      }
    }
    for (const subscription of this.pendingEphemeralSaves.values()) await subscription.dispose();
    this.pendingEphemeralSaves.clear();
    this.ephemeralSaveRequested.clear();
    this.ephemeralSaveErrors.clear();
    const sessions = [...this.sessions].toReversed();
    for (const [, handle] of sessions) this.revokePrePersistence(handle);
    this.sessions.clear();
    for (const timer of this.checkpointTimers.values()) clearTimeout(timer);
    this.checkpointTimers.clear();
    for (const subscription of this.checkpointSubscriptions.values()) await subscription.dispose();
    this.checkpointSubscriptions.clear();
    this.checkpointSaves.clear();
    this.resumePrunes.clear();
    for (const [, handle] of sessions) {
      await this.receiptDiscoveries.get(handle)?.stopReceiptDiscovery();
      await handle.dispose();
    }
    await super.dispose();
  }

  private get workspaceId(): string {
    return this.workspaceContext.workspaceId;
  }

  private get handlerScope(): string {
    return this.workspaceContext.persistenceScope;
  }

  hasEphemeralSession(sessionId: string): boolean {
    return this.ephemeralSessions.has(sessionId);
  }

  isEphemeralMovedToTarget(sessionId: string): boolean {
    return this.ephemeralMovedToTarget.has(sessionId);
  }

  isEphemeralSavePending(sessionId: string): boolean {
    return this.ephemeralSaveRequested.has(sessionId) && !this.ephemeralSaveErrors.has(sessionId);
  }

  isEphemeralSaveProtected(sessionId: string): boolean {
    return this.ephemeralSaveRequested.has(sessionId);
  }

  ephemeralSaveError(sessionId: string): string | undefined {
    return this.ephemeralSaveErrors.get(sessionId);
  }

  private stopEphemeralSaveWatcher(sessionId: string): void {
    const existing = this.pendingEphemeralSaves.get(sessionId);
    if (existing === undefined) return;
    this.pendingEphemeralSaves.delete(sessionId);
    void Promise.resolve(existing.dispose()).catch(onUnexpectedError);
  }

  private clearPendingEphemeralSave(sessionId: string): void {
    this.stopEphemeralSaveWatcher(sessionId);
    this.ephemeralSaveRequested.delete(sessionId);
    this.ephemeralSaveErrors.delete(sessionId);
  }

  private queueEphemeralSave(sessionId: string, handle: ISessionScopeHandle): void {
    if (this.pendingEphemeralSaves.has(sessionId)) return;
    const activityView = handle.accessor.get(ISessionActivityView);
    const subscription = activityView.onDidChange((event) => {
      if (event.state.busy || event.state.pendingInteraction !== 'none') return;
      if (!this.pendingEphemeralSaves.has(sessionId)) return;
      this._onDidReadyPendingEphemeralSave.fire(sessionId);
    });
    this.pendingEphemeralSaves.set(sessionId, subscription);
    const current = activityView.state();
    if (!current.busy && current.pendingInteraction === 'none') {
      queueMicrotask(() => {
        if (this.pendingEphemeralSaves.has(sessionId)) {
          this._onDidReadyPendingEphemeralSave.fire(sessionId);
        }
      });
    }
  }

  private optionalPluginUsage(): IPluginUsageService | undefined {
    try {
      return this.instantiation.invokeFunction((accessor) => accessor.get(IPluginUsageService));
    } catch {
      return undefined;
    }
  }

  private ephemeralScopeOf(sessionId: string): string {
    return sessionScopeOf(`${this.bootstrap.scope('ephemeral')}/${this.workspaceId}`, sessionId);
  }

  private sessionScope(sessionId: string): string {
    const root = this.ephemeralSessions.has(sessionId) && !this.ephemeralMovedToTarget.has(sessionId)
      ? `${this.bootstrap.scope('ephemeral')}/${this.workspaceId}`
      : this.handlerScope;
    return sessionScopeOf(root, sessionId);
  }

  private async acquireSessionLock(sessionId: string, waitForSessionMs = 0): Promise<void> {
    if (this.sessionLocks.has(sessionId)) return;
    const releasing = this.lockReleases.get(sessionId);
    if (releasing !== undefined) await releasing;
    const lock = await this.storage.acquireLock(SESSION_LOCK_SCOPE, sessionLockKey(this.sessionScope(sessionId)), {
      waitForMs: Math.max(0, waitForSessionMs),
      owner: {
        sessionId,
        workspaceId: this.workspaceId,
        scope: this.sessionScope(sessionId),
      },
    });
    if (restoreSignal()?.aborted) {
      await lock.release();
      restoreSignal()!.throwIfAborted();
    }
    this.sessionLocks.set(sessionId, lock);
  }

  private releaseSessionLock(sessionId: string): Promise<void> {
    if (this.deferredSessionLockReleases.has(sessionId)) return Promise.resolve();
    const releasing = this.lockReleases.get(sessionId);
    if (releasing !== undefined) return releasing;
    const lock = this.sessionLocks.get(sessionId);
    if (lock === undefined) return Promise.resolve();
    this.sessionLocks.delete(sessionId);
    const promise = lock.release().finally(() => this.lockReleases.delete(sessionId));
    this.lockReleases.set(sessionId, promise);
    return promise;
  }

  private async assertNewSession(sessionId: string, skipIndexLookup = false): Promise<void> {
    if (this.sessions.has(sessionId) || (!skipIndexLookup && (await this.index.get(sessionId)) !== undefined)) {
      throw new Error2(ErrorCodes.SESSION_ALREADY_EXISTS, `Session "${sessionId}" already exists`);
    }
    for (const scope of new Set([this.sessionScope(sessionId), sessionScopeOf(this.handlerScope, sessionId)])) {
      try {
        await this.hostFs.stat(join(this.bootstrap.homeDir, scope));
      } catch (error) {
        if (isMissingFileError(error)) continue;
        throw error;
      }
      throw new Error2(ErrorCodes.SESSION_ALREADY_EXISTS, `Session "${sessionId}" already exists`);
    }
  }

  async create(opts: CreateSessionOptions): Promise<ISessionScopeHandle> {
    const generatedSessionId = opts.sessionId === undefined;
    const sessionId = opts.sessionId ?? createSessionId();
    if (opts.localSession !== undefined && (sessionId.startsWith('external:') || sessionId === opts.localSession.externalId)) {
      throw new Error2(ErrorCodes.CONFIG_INVALID, 'External source IDs cannot be used as Kiki session IDs');
    }
    if (!generatedSessionId && this.sessions.has(sessionId)) {
      throw new Error2(ErrorCodes.SESSION_ALREADY_EXISTS, `Session "${sessionId}" already exists`);
    }
    if (opts.ephemeral === true) this.ephemeralSessions.add(sessionId);
    this.triggerCreateSkillReload();
    let creating = true;
    let handle: ISessionScopeHandle;
    try {
      handle = await this.materializeSession({
        ...opts,
        sessionId,
        rollbackOnMaterializationFailure: true,
        skipIndexLookup: generatedSessionId,
        isCreating: () => creating,
      });
    } catch (error) {
      creating = false;
      this.ephemeralSessions.delete(sessionId);
      this.ephemeralMovedToTarget.delete(sessionId);
      throw error;
    }
    try {
      const main =
        opts.mainAgentBinding === undefined && opts.delivery === undefined
          ? undefined
          : await handle.accessor.get(IAgentLifecycleService).create({
              agentId: MAIN_AGENT_ID,
              binding: opts.mainAgentBinding === undefined ? undefined : { ...opts.mainAgentBinding, deferPromptContext: true },
            });
      if (main !== undefined || opts.delivery !== undefined) {
        const delivery = handle.accessor.get(ISessionDeliveryService);
        const persona = main?.accessor.get(IAgentProfileService).data().persona?.definition;
        await delivery.set(resolveCreateDeliveryMode({
          requested: opts.delivery,
          personaDelivery: persona?.delivery,
          hasPersona: persona !== undefined || opts.mainAgentBinding?.persona !== undefined,
        }));
      }
      if (this.config.get<boolean>(DEFAULT_PLAN_MODE_SECTION) === true) {
        const planAgent = main ?? (await ensureMainAgent(handle));
        await planAgent.accessor.get(IAgentPlanService).enter();
      }
      if (opts.localSession !== undefined) {
        const agent = main ?? await ensureMainAgent(handle);
        await agent.accessor.get(IAgentExecutionService).attachLocalSession(opts.localSession);
        const metadata = handle.accessor.get(ISessionMetadata);
        const meta = await metadata.read();
        await metadata.update({ custom: { ...meta.custom, local_session: opts.localSession } }, { touchUpdatedAt: false });
      }
      if (opts.worktree !== undefined) {
        await handle.accessor.get(ISessionMetadata).update({ worktree: opts.worktree }, { touchUpdatedAt: false });
      }
      if (opts.title !== undefined) {
        await handle.accessor.get(ISessionMetadata).setTitle(opts.title);
      }
      if (opts.initialCustom !== undefined && Object.keys(opts.initialCustom).length > 0) {
        const metadata = handle.accessor.get(ISessionMetadata);
        if (metadata.updateCustom !== undefined) {
          await metadata.updateCustom(
            (current) => ({ ...current, ...opts.initialCustom }),
            { touchUpdatedAt: false, allowReservedGroupWrite: true },
          );
        } else {
          await metadata.update(
            { custom: { ...(await metadata.read()).custom, ...opts.initialCustom } },
            { touchUpdatedAt: false, allowReservedGroupWrite: true },
          );
        }
      }
      if (opts.ephemeral !== true) {
        await this.appendSessionIndexEntry(sessionId, opts.workDir, opts.worktree?.sourceRoot);
      }
    } catch (error) {
      const sessionDir = handle.accessor.get(ISessionContext).sessionDir;
      return await this.rollbackSession(sessionId, handle, sessionDir, error);
    } finally {
      creating = false;
    }
    await this.announceCreated({ sessionId, handle, source: 'startup' });
    return handle;
  }

  private triggerCreateSkillReload(): void {
    if (this.inflightSkillReload !== undefined) return;
    if (Date.now() - this.lastSkillReloadAt < SKILL_RELOAD_THROTTLE_MS) return;
    const running = this.workspaceSkillCatalog
      .reloadSources(SESSION_CREATE_RELOAD_SKILL_SOURCES)
      .then(() => {
        this.lastSkillReloadAt = Date.now();
      })
      .catch(() => undefined)
      .finally(() => {
        if (this.inflightSkillReload === running) {
          this.inflightSkillReload = undefined;
        }
      });
    this.inflightSkillReload = running;
  }

  private async materializeSession(opts: MaterializeSessionOptions): Promise<ISessionScopeHandle> {
    const workspaceId = this.workspaceId;
    const sessionScope = this.sessionScope(opts.sessionId);
    const sessionDir = join(this.bootstrap.homeDir, sessionScope);
    const metaScope = sessionScope;
    const phase = <T>(name: string, action: () => Promise<T>) => timeRestorePhase(this.log, { sessionId: opts.sessionId, workspaceId }, name, action);
    await phase('materialize_config', () => Promise.all([this.config.ready, this.models.ready, this.providers.ready]));
    await phase('materialize_directories', () => this.workspaceDirs.ready.catch((error: unknown) => {
      this.log.warn(`workspace directories materialization degraded for session ${opts.sessionId}: ${String(error)}`);
    }));
    await phase('materialize_additional_directories', () => this.workspaceDirs.mergeAdditionalDirs(opts.workDir, opts.additionalDirs ?? []));
    let metadata: ISessionMetadata | undefined;
    let freshLock: IStorageLock | undefined;
    const isPrivate = () => metadata === undefined ? opts.private === true : (metadata.isPrivate?.() ?? metadata.snapshot().private === true);
    const ctx: ISessionContext = {
      _serviceBrand: undefined,
      sessionId: opts.sessionId,
      workspaceId,
      sessionDir,
      ephemeral: this.ephemeralSessions.has(opts.sessionId),
      isPrivate,
      ownsFreshSessionLock: opts.isCreating === undefined ? undefined : () =>
        opts.isCreating?.() === true && freshLock !== undefined && this.sessionLocks.get(opts.sessionId) === freshLock,
      metaScope,
      cwd: opts.workDir,
      scope: (subKey?: string): string =>
        subKey === undefined || subKey === '' ? sessionScope : `${sessionScope}/${subKey}`,
    };
    const [allPluginMcpServers, sessionPluginMcpServers] = await phase('materialize_plugins', () => Promise.all([
      this.plugins.enabledMcpServers('*').catch((error: unknown) => {
        this.log.warn(`plugin MCP enumeration degraded for session ${opts.sessionId}: ${String(error)}`);
        return {};
      }),
      this.plugins.enabledMcpServers(workspaceId, opts.sessionId).catch((error: unknown) => {
        this.log.warn(`session plugin MCP enumeration degraded for session ${opts.sessionId}: ${String(error)}`);
        return {};
      }),
    ]));
    let workspaceReference: IDisposable | undefined;
    const releaseWorkspaceReference = (): void | Promise<void> => {
      const reference = workspaceReference;
      workspaceReference = undefined;
      return reference?.dispose();
    };
    let sessionContainer: IInstantiationService | undefined;
    let handle: ISessionScopeHandle;
    const prePersistence: { revoke(): void; entry: LedgerEntry }[] = [];
    let resolvedUserTools = opts.userTools;
    try {
      await phase('materialize_lock', () => this.acquireSessionLock(opts.sessionId, opts.waitForSessionMs));
      if (opts.rollbackOnMaterializationFailure === true) {
        await this.assertNewSession(opts.sessionId, opts.skipIndexLookup === true);
        freshLock = this.sessionLocks.get(opts.sessionId);
      }
      if (opts.requireExistingOwnedSession === true) {
        const pendingMove = await this.docs.get<unknown>(SESSION_MOVE_INTENT_SCOPE, `${opts.sessionId}.json`);
        if (pendingMove !== undefined) {
          throw new Error2(
            ErrorCodes.SESSION_BUSY,
            `Session "${opts.sessionId}" has an unresolved move intent; retry after recovery settles.`,
          );
        }
        const persistedMeta = await this.readOrRecoverSessionMeta(opts.sessionId, opts.workDir);
        const legacyMeta = persistedMeta !== undefined
          ? undefined
          : await this.docs.get<SessionMeta>(legacySessionMetaScopeOf(sessionScope), 'state.json');
        const effectiveMeta = persistedMeta ?? legacyMeta;
        if (effectiveMeta === undefined) {
          throw new SessionOwnershipLostError(opts.sessionId, workspaceId);
        }
        const currentSummary = await this.index.get(opts.sessionId);
        if (currentSummary !== undefined && currentSummary.workspaceId !== workspaceId) {
          throw new SessionOwnershipLostError(opts.sessionId, workspaceId);
        }
        if (resolvedUserTools === undefined && effectiveMeta.declaredUserTools !== undefined) {
          resolvedUserTools = effectiveMeta.declaredUserTools;
        }
      }
      workspaceReference = this.acquireWorkspaceReference();
      handle = createScopedChildHandle(
        this.instantiation,
        LifecycleScope.Session,
        opts.sessionId,
        {
          seeds: [
            ...sessionContextSeed(ctx),
            [ITelemetryService, privateSessionTelemetry(this.telemetry.withContext({ sessionId: opts.sessionId }), isPrivate)],
            ...sessionAgentProfileCatalogSeed({
              _serviceBrand: undefined,
              workspaceKey: workspaceId,
            }),
            [ISessionSkillCatalogData, this.workspaceSkillCatalog.sessionData()],
            [ISessionInstructionsProvider, this.workspaceInstructions.sessionProvider()],
            [ISessionContextSourceReloader, {
              _serviceBrand: undefined,
              reload: async (trigger?: string) => {
                if (trigger !== undefined && trigger !== 'manual' && this.plugins.hasLoadedSnapshot()) {
                  return { instructionsChanged: false, pluginsChanged: false };
                }
                const beforeInstructions = JSON.stringify(this.workspaceInstructions.snapshot);
                const beforePlugins = JSON.stringify({
                  systemPrompts: await this.plugins.enabledSystemPrompts(workspaceId),
                  sessionStarts: await this.plugins.enabledSessionStarts(workspaceId),
                });
                if (trigger === undefined || trigger === 'manual' || !this.plugins.hasLoadedSnapshot()) {
                  await this.plugins.reloadPlugins();
                }
                const reloads = await Promise.allSettled([
                  this.workspaceAgentProfileLoader.reload(),
                  this.extraAgentProfileLoader.reload(),
                  this.explicitAgentProfileLoader.reload(),
                  this.userAgentProfileLoader.reload(),
                  this.pluginAgentProfileLoader.reload(),
                  this.workspaceSkillCatalog.reload(),
                  this.workspaceInstructions.reload(),
                ]);
                for (const outcome of reloads) {
                  if (outcome.status === 'rejected') {
                    this.log.warn(`session context source reload degraded: ${String(outcome.reason)}`);
                  }
                }
                const afterPlugins = JSON.stringify({
                  systemPrompts: await this.plugins.enabledSystemPrompts(workspaceId),
                  sessionStarts: await this.plugins.enabledSessionStarts(workspaceId),
                });
                return {
                  instructionsChanged: beforeInstructions !== JSON.stringify(this.workspaceInstructions.snapshot),
                  pluginsChanged: beforePlugins !== afterPlugins,
                };
              },
            }],
            [ISessionMcpHandle, this.workspaceMcp.sessionHandle()],
            [ISessionWorkspaceInfo, this.workspaceDirs.sessionInfo()],
            ...sessionEphemeralMcpServersSeed(opts.mcpServers ?? {}, opts.mcpServerInherit),
            ...sessionDeclaredUserToolsSeed(resolvedUserTools ?? []),
            ...sessionPluginMcpServersSeed({
              allNames: Object.keys(allPluginMcpServers),
              enabled: sessionPluginMcpServers,
            }),
          ],
          configureContainer: (container) => {
            sessionContainer = container;
            container.onWillDispose(() => {
              for (const participant of prePersistence) participant.revoke();
              if (this.sessions.get(opts.sessionId) !== handle) return;
              this.sessions.delete(opts.sessionId);
              this.disposeCheckpointScheduling(opts.sessionId);
            });
            if (this.hookWorkspace !== undefined) container.provide(ISessionHookWorkspace, this.hookWorkspace);
            container.anchorKernelEntry(
              () => this.releaseSessionLock(opts.sessionId),
              'sessionLifecycle:sessionLock',
            );
            container.anchorKernelEntry(
              releaseWorkspaceReference,
              'sessionLifecycle:workspaceReference',
            );
            this._onWillCreateSession.fire({
              sessionId: opts.sessionId,
              readSeed: (id) => container.invokeFunction((accessor) => accessor.get(id)),
              contributeSeed: (id, value) => {
                container.provide(id, value);
              },
              onSessionDispose: (dispose) => {
                container.anchorKernelEntry(dispose, 'sessionLifecycle:willCreateParticipant');
              },
              onSessionDrain: (revoke, dispose) => {
                prePersistence.push({ revoke, entry: container.anchorKernelEntry(dispose, 'sessionLifecycle:prePersistence') });
              },
            });
          },
        },
      ) as ISessionScopeHandle;
      if (prePersistence.length > 0) this.prePersistence.set(handle, prePersistence);
    } catch (error) {
      try {
        await sessionContainer?.dispose();
      } finally {
        await releaseWorkspaceReference();
        await this.releaseSessionLock(opts.sessionId);
      }
      throw error;
    }
    try {
      const sessionMetadata = handle.accessor.get(ISessionMetadata);
      await phase('materialize_metadata', () => sessionMetadata.ready);
      metadata = sessionMetadata;
      const currentMeta = metadata.snapshot();
      const metaPatch: Partial<SessionMeta> = {};
      if (opts.private !== undefined && currentMeta.private !== opts.private) {
        (metaPatch as { private?: boolean }).private = opts.private;
      }
      if (opts.userTools !== undefined && opts.userTools.length > 0 && currentMeta.declaredUserTools === undefined) {
        (metaPatch as { declaredUserTools?: readonly import('#/agent/userTool/userTool').UserToolRegistration[] }).declaredUserTools = opts.userTools.map((tool) => ({ ...tool }));
      }
      if (Object.keys(metaPatch).length > 0) {
        await metadata.update(metaPatch, { touchUpdatedAt: false });
      }
      await phase('materialize_tool_policy', () => handle.accessor.get(ISessionToolPolicy).ready);
      await phase('materialize_delivery', () => handle.accessor.get(ISessionDeliveryService).ready);
      await Promise.all([
        phase('materialize_workspace_profiles', () => this.workspaceAgentProfileLoader.ready),
        phase('materialize_extra_profiles', () => this.extraAgentProfileLoader.ready),
        phase('materialize_explicit_profiles', () => this.explicitAgentProfileLoader.ready),
        phase('materialize_user_profiles', () => this.userAgentProfileLoader.ready),
        phase('materialize_plugin_profiles', () => this.pluginAgentProfileLoader.ready),
      ]);
    } catch (error) {
      void this.explicitAgentProfileLoader.reload().catch(() => undefined);
      if (opts.rollbackOnMaterializationFailure === true) {
        return this.rollbackSession(opts.sessionId, handle, sessionDir, error);
      }
      await handle.dispose();
      await this.releaseSessionLock(opts.sessionId);
      throw error;
    }
    this.sessions.set(opts.sessionId, handle);
    this.installCheckpointScheduling(opts.sessionId, handle);
    return handle;
  }

  private async appendSessionIndexEntry(sessionId: string, workDir: string, sourceRoot?: string): Promise<void> {
    const sessionDir = sessionDirOf(this.bootstrap.homeDir, this.handlerScope, sessionId);
    this.appendLogStore.append('', 'session_index.jsonl', {
      sessionId,
      sessionDir,
      workDir,
      ...(sourceRoot === undefined ? {} : { sourceRoot }),
    });
    await this.appendLogStore.flush('', 'session_index.jsonl');
  }

  private async announceCreated(event: SessionCreatedEvent): Promise<void> {
    await this._onDidCreateSession.fireAsync(event, NO_ABORT);
    event.handle.accessor
      .get(ITelemetryService)
      .track2('session_started', { resumed: event.source === 'resume' });
  }

  get(sessionId: string): ISessionScopeHandle | undefined {
    if (this.resuming.has(sessionId)) return undefined;
    return this.sessions.get(sessionId);
  }

  resume(sessionId: string, opts?: ResumeSessionOptions): Promise<ISessionScopeHandle | undefined> {
    const inflight = this.resuming.get(sessionId);
    if (inflight !== undefined) return inflight;
    const live = this.sessions.get(sessionId);
    if (live !== undefined) return Promise.resolve(live);
    this.resumeFailures.delete(sessionId);
    const promise = this.doResume(sessionId, opts)
      .catch((error: unknown) => {
        this.telemetry
          .withContext({ sessionId })
          .track2('session_load_failed', {
            reason: isError2(error) ? error.code : error instanceof Error ? error.name : 'unknown',
          });
        this.resumeFailures.set(sessionId, error instanceof Error ? error : new Error('session resume failed'));
        throw error;
      })
      .finally(() => this.resuming.delete(sessionId));
    this.resuming.set(sessionId, promise);
    return promise;
  }

  async whenResumeSettled(sessionId: string): Promise<void> {
    await this.resuming.get(sessionId);
    const failure = this.resumeFailures.get(sessionId);
    if (failure !== undefined) throw failure;
  }

  private async doResume(
    sessionId: string,
    opts?: ResumeSessionOptions,
  ): Promise<ISessionScopeHandle | undefined> {
    const live = this.sessions.get(sessionId);
    if (live !== undefined) return live;

    const summary = await this.index.get(sessionId);
    if (summary === undefined || summary.workspaceId !== this.workspaceId) return undefined;
    const workDir = summary.cwd ?? this.workspaceContext.cwd;

    const phase = <T>(name: string, action: () => Promise<T>) => timeRestorePhase(this.log, { sessionId, workspaceId: this.workspaceId }, name, action);
    let handle: ISessionScopeHandle;
    try {
      handle = await phase('session_materialize', () => this.materializeSession({
        sessionId,
        workDir,
        additionalDirs: opts?.additionalDirs,
        waitForSessionMs: opts?.waitForSessionMs,
        mcpServers: opts?.mcpServers,
        requireExistingOwnedSession: true,
      }));
    } catch (error) {
      if (error instanceof SessionOwnershipLostError) return undefined;
      throw error;
    }
    try {
      const agents = handle.accessor.get(IAgentLifecycleService);
      if (agents.get(MAIN_AGENT_ID) === undefined) {
        await phase('main_agent_create', () => agents.create({ agentId: MAIN_AGENT_ID }));
      }
      await phase('session_announce', () => this.announceCreated({ sessionId, handle, source: 'resume' }));
      const control = handle.accessor.get(ISessionExecutionControl);
      await control.ready();
      const receipts = handle.accessor.get(ISessionSubagentService);
      receipts.startReceiptDiscovery(control);
      this.receiptDiscoveries.set(handle, receipts);
    } catch (error) {
      this.sessions.delete(sessionId);
      await handle.dispose();
      throw error;
    }
    return handle;
  }

  list(): readonly ISessionScopeHandle[] {
    const ready: ISessionScopeHandle[] = [];
    for (const [id, handle] of this.sessions) {
      if (!this.resuming.has(id)) ready.push(handle);
    }
    return ready;
  }

  private installCheckpointScheduling(sessionId: string, handle: ISessionScopeHandle): void {
    const previous = this.checkpointSubscriptions.get(sessionId)?.dispose();
    if (previous instanceof Promise) previous.catch(onUnexpectedError);
    try {
      const activity = handle.accessor.get(ISessionActivityView);
      this.checkpointSubscriptions.set(
        sessionId,
        activity.onDidChange((event) => {
          if (event.cause !== 'turn_ended' && event.cause !== 'background') return;
          if (event.cause === 'turn_ended') void this.pruneResumeHistoryThrottled(sessionId, handle);
          this.scheduleCheckpoint(sessionId, handle, CHECKPOINT_IDLE_DELAY_MS);
        }),
      );
    } catch {
      this.checkpointSubscriptions.delete(sessionId);
    }
  }

  private scheduleCheckpoint(sessionId: string, handle: ISessionScopeHandle, delay: number, attempt = 0): void {
    if (this.checkpointTimers.has(sessionId)) return;
    const timer = setTimeout(() => {
      this.checkpointTimers.delete(sessionId);
      if (this.sessions.get(sessionId) !== handle) return;
      const activity = handle.accessor.get(ISessionActivityView).state();
      if (activity.busy || activity.pendingInteraction !== 'none') return;
      const retry = () => {
        if (attempt < 3) this.scheduleCheckpoint(sessionId, handle, [100, 500, 2_000][attempt]!, attempt + 1);
      };
      void this.pruneResumeHistoryThrottled(sessionId, handle, true).then(() => this.saveReplayCheckpoints(sessionId, handle)).then((saved) => {
        if (saved || this.sessions.get(sessionId) !== handle) return;
        const reasons = handle.accessor.get(IAgentLifecycleService).list().map((agent) => ({
          agentId: agent.id,
          reason: agent.accessor.get(IEventDispatcher).replayCheckpointSkipReason?.(),
        }));
        if (attempt < 3) {
          this.log.debug('session replay checkpoint deferred', { sessionId, attempt, reasons });
          retry();
        } else {
          this.log.warn('session replay checkpoint recovery exhausted', { sessionId, attempts: attempt + 1, reasons });
        }
      }, (error: unknown) => {
        if (this.sessions.get(sessionId) !== handle) return;
        this.log.warn('session replay checkpoint failed', {
          sessionId,
          attempt: attempt + 1,
          retrying: attempt < 3,
          error: error instanceof Error ? error.message : String(error),
        });
        retry();
      });
    }, delay);
    timer.unref?.();
    this.checkpointTimers.set(sessionId, timer);
  }

  private async saveReplayCheckpoints(
    sessionId: string,
    handle: ISessionScopeHandle,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (signal?.aborted) return false;
    const current = this.sessions.get(sessionId);
    if (current !== handle) return false;
    const ongoing = this.checkpointSaves.get(sessionId);
    if (ongoing !== undefined) return raceBooleanWithSignal(ongoing, signal);
    const save = this.writeReplayCheckpoints(sessionId, handle, signal);
    this.checkpointSaves.set(sessionId, save);
    try {
      return await raceBooleanWithSignal(save, signal);
    } finally {
      if (this.checkpointSaves.get(sessionId) === save) this.checkpointSaves.delete(sessionId);
    }
  }

  private async writeReplayCheckpoints(
    sessionId: string,
    handle: ISessionScopeHandle,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const agents = handle.accessor.get(IAgentLifecycleService).list();
    if (agents.length === 0) return true;
    let saved = true;
    let cursor = 0;
    const workers = Array.from(
      { length: Math.min(REPLAY_CHECKPOINT_CONCURRENCY, agents.length) },
      async () => {
        while (cursor < agents.length) {
          if (signal?.aborted) {
            saved = false;
            return;
          }
          const agent = agents[cursor++]!;
          try {
            const dispatcher = agent.accessor.get(IEventDispatcher);
            if (dispatcher.saveReplayCheckpoint !== undefined && !(await dispatcher.saveReplayCheckpoint(signal))) {
              saved = false;
            }
          } catch (error) {
            saved = false;
            this.log.warn('agent replay checkpoint failed; keeping canonical journal', {
              sessionId,
              agentId: agent.id,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      },
    );
    await Promise.all(workers);
    return saved;
  }

  private disposeCheckpointScheduling(sessionId: string): void {
    const timer = this.checkpointTimers.get(sessionId);
    if (timer !== undefined) clearTimeout(timer);
    this.checkpointTimers.delete(sessionId);
    this.resumePrunes.delete(sessionId);
    const previous = this.checkpointSubscriptions.get(sessionId)?.dispose();
    if (previous instanceof Promise) previous.catch(onUnexpectedError);
    this.checkpointSubscriptions.delete(sessionId);
  }

  async close(sessionId: string, mode: AgentRemovalMode = 'preserve-pending'): Promise<void> {
    const handle = this.sessions.get(sessionId);
    if (handle === undefined) return;
    const operationId = randomUUID();
    const cleanupReason = mode === 'cancel' ? 'delete' : 'exit';
    let sessionDisposed = false;
    let lockReleased = false;
    let failureDomain: SessionCleanupReceipt['failureDomain'];
    try {
      const failures: Array<{ readonly error: unknown; readonly domain: SessionCleanupReceipt['failureDomain'] }> = [];
      const collect = async (
        stage: string,
        operation: () => void | Promise<void>,
        domain: SessionCleanupReceipt['failureDomain'],
      ): Promise<void> => {
        this.log.info('session cleanup waiting', { operationId, sessionId, reason: cleanupReason, stage });
        try {
          await operation();
        } catch (error) {
          failures.push({ error, domain });
          this.log.warn('session cleanup stage rejected', { operationId, sessionId, stage, failureDomain: domain });
        }
      };
      await collect('will_close', () => this.announceWillClose({ sessionId, handle, reason: 'exit' }), 'cleanup');
      await collect('replay_checkpoints', async () => {
        const activity = handle.accessor.get(ISessionActivityView).state();
        if (activity.busy || activity.pendingInteraction !== 'none') return;
        const saved = await this.saveReplayCheckpoints(
          sessionId,
          handle,
          AbortSignal.timeout(EXIT_REPLAY_CHECKPOINT_TIMEOUT_MS),
        );
        if (!saved) this.log.warn('session replay checkpoint was not saved during close', { sessionId });
      }, 'cleanup');
      await collect('checkpoint_scheduling', () => this.disposeCheckpointScheduling(sessionId), 'cleanup');
      let usageFallback: SessionUsageSummary | undefined;
      await collect('usage_snapshot', () => { usageFallback = aggregateSessionUsage(handle); }, 'cleanup');
      await collect('agents', () => this.drainAgents(handle, mode), undefined);
      if (failures.length > 0 && failures.at(-1)?.domain === undefined) {
        const failure = failures.at(-1)!;
        failures[failures.length - 1] = {
          error: failure.error,
          domain: isPersistenceFailure(failure.error) ? 'persistence' : 'cleanup',
        };
      }
      await collect('scope_producers', () => this.drainPrePersistence(handle), 'cleanup');
      await collect('usage_persistence', () => this.persistUsage(handle, usageFallback), 'persistence');
      await collect('append_retirements', () => this.appendLogStore.drainRetirements(), 'persistence');
      await collect('metadata_writes', () => handle.accessor.get(ISessionMetadata).drain(), 'persistence');
      const persistenceFailure = failures.find((failure) => failure.domain === 'persistence');
      if (persistenceFailure !== undefined) {
        failureDomain = 'persistence';
        throw persistenceFailure.error;
      }
      this.sessions.delete(sessionId);
      await collect('session_scope', async () => {
        await handle.dispose();
        sessionDisposed = true;
      }, 'cleanup');
      await collect('log_closes', () => drainLogCloses(), 'cleanup');
      await collect('session_lock', async () => {
        await this.releaseSessionLock(sessionId);
        lockReleased = true;
      }, 'cleanup');
      this._onDidCloseSession.fire({ sessionId, reason: 'exit' });
      if (failures.length > 0) {
        const persistenceFailure = failures.find((failure) => failure.domain === 'persistence');
        const primary = persistenceFailure ?? failures[0]!;
        failureDomain = primary.domain;
        throw primary.error;
      }
      this.emitCleanupReceipt(sessionId, cleanupReason, 'resolved', 'closed', undefined, undefined, 0, operationId);
    } catch (error) {
      this.emitCleanupReceipt(
        sessionId,
        cleanupReason,
        'rejected',
        'cleanup_failed',
        error,
        failureDomain ?? (isPersistenceFailure(error) ? 'persistence' : 'cleanup'),
        sessionDisposed && lockReleased ? 0 : 1,
        operationId,
      );
      throw error;
    }
  }

  async unload(
    sessionId: string,
    canCommit: () => boolean = () => true,
    onRefused?: (reason: SessionUnloadRefusal) => void,
  ): Promise<boolean> {
    const refuse = (reason: SessionUnloadRefusal): false => {
      onRefused?.(reason);
      return false;
    };
    const handle = this.sessions.get(sessionId);
    if (handle === undefined) return refuse('not_live');
    const agents = handle.accessor.get(IAgentLifecycleService);
    const residentReason = (): SessionUnloadRefusal | undefined => {
      const activity = handle.accessor.get(ISessionActivityView).state();
      if (activity.busy) return 'busy';
      if (activity.pendingInteraction !== 'none') return 'pending_interaction';
      const blocker = this.unloadBlocker(handle);
      if (blocker !== undefined) return blocker;
      if (agents.countPendingBackgroundTasks() > 0) return 'background_tasks';
      if (handle.accessor.get(ISessionTerminalService).countLiveTerminals() > 0) return 'live_terminals';
      return undefined;
    };
    const initial = residentReason();
    if (initial !== undefined) return refuse(initial);
    const externalRoot = await this.docs.get(
      join(sessionScopeOf(this.handlerScope, sessionId), 'external-delegation'),
      'root',
    );
    if (externalRoot !== undefined) return refuse('external_delegation');
    if (!(await this.saveReplayCheckpoints(sessionId, handle))) return refuse('checkpoint_incomplete');
    const usageFallback = aggregateSessionUsage(handle);
    await this.persistUsage(handle, usageFallback);
    await this.appendLogStore.drainRetirements();
    await handle.accessor.get(ISessionMetadata).drain();
    const final = residentReason();
    if (final !== undefined) return refuse(final);
    if (!canCommit()) return refuse('superseded');
    if (this.prePersistence.has(handle)) {
      await this.drainPrePersistence(handle);
      for (const agent of agents.list()) {
        await agent.accessor.get(IEventDispatcher).flush();
        await agent.accessor.get(IWireService).sealTranscriptEpoch?.();
      }
      await this.appendLogStore.drainRetirements();
      await handle.accessor.get(ISessionMetadata).drain();
    }
    for (const agent of agents.list()) {
      agent.accessor.get(IAgentPromptService).preservePendingForClose();
    }
    this.disposeCheckpointScheduling(sessionId);
    this.sessions.delete(sessionId);
    await handle.dispose();
    await drainLogCloses();
    await this.releaseSessionLock(sessionId);
    this._onDidCloseSession.fire({ sessionId, reason: 'evict' });
    this.emitCleanupReceipt(sessionId, 'evict', 'resolved', 'closed');
    return true;
  }

  private pruneResumeHistoryThrottled(sessionId: string, handle: ISessionScopeHandle, force = false): Promise<void> {
    const state = this.resumePrunes.get(sessionId);
    if (state?.running !== undefined) return state.running;
    const now = Date.now();
    if (!force && state !== undefined && now - state.at < RESUME_PRUNE_INTERVAL_MS) return Promise.resolve();
    const running = this.pruneResumeHistory(handle).catch((error: unknown) => {
      this.log.warn('dispatch resume history prune failed', { sessionId, error: error instanceof Error ? error.message : String(error) });
    }).finally(() => {
      if (this.resumePrunes.get(sessionId)?.running === running) this.resumePrunes.set(sessionId, { at: Date.now() });
    });
    this.resumePrunes.set(sessionId, { at: now, running });
    return running;
  }

  private async pruneResumeHistory(handle: ISessionScopeHandle): Promise<void> {
    const metadata = handle.accessor.get(ISessionMetadata);
    const lifecycle = handle.accessor.get(IAgentLifecycleService);
    const saved = await metadata.read();
    let referenced: Set<string> | undefined;
    const referencedAgents = (): Set<string> => {
      if (referenced === undefined) {
        referenced = new Set();
        for (const agent of lifecycle.list()) {
          for (const task of agent.accessor.get(IAgentTaskService).list(true)) {
            if (task.kind === 'agent' && task.agentId !== undefined) referenced.add(task.agentId);
          }
        }
      }
      return referenced;
    };
    const settledRecord = (id: string) => {
      const target = lifecycle.get(id);
      if (target === undefined) return () => false;
      const prompts = target.accessor.get(IAgentPromptService).list();
      const loop = target.accessor.get(IAgentLoopService).status();
      const tasks = target.accessor.get(IAgentTaskService);
      const parentTasks = lifecycle.list().map((agent) => agent.accessor.get(IAgentTaskService));
      const queuedPromptIds = new Set([prompts.active, prompts.launching, ...prompts.pending]
        .flatMap((prompt) => prompt === undefined ? [] : [prompt.id]));
      const openTurns = new Set([...loop.pendingTurnIds, ...(loop.activeTurnId === undefined ? [] : [loop.activeTurnId])]);
      const agentQuiescent = (): boolean => {
        if (prompts.active !== undefined || prompts.launching !== undefined || prompts.pending.length > 0) return false;
        if (loop.state !== 'idle' || loop.pendingTurnIds.length > 0 || loop.hasPendingRequests) return false;
        const execution = target.accessor.get(IAgentExecutionService).status().state;
        return (execution === 'idle' || execution === 'closed') && !tasks.hasUnfinishedWork() && !referencedAgents().has(id);
      };
      return (record: DispatchResumeRecord): boolean => {
        if (prompts.hold !== undefined || prompts.pending.some((item) =>
          item.deliveryReason === 'external_retry' || item.deliveryReason === 'interrupted_turn')) return false;
        if (record.turnId === undefined) return agentQuiescent();
        if (openTurns.has(record.turnId)) return false;
        const requestKind = record.request?.kind ?? record.requestKind;
        const promptId = requestKind === 'prompt'
          ? (record.request?.kind === 'prompt' ? record.request.promptId : record.promptId) ?? `resume-prompt:${record.operationId}`
          : undefined;
        if (promptId !== undefined && queuedPromptIds.has(promptId)) return false;
        if (record.taskId !== undefined) {
          const task = tasks.getTask(record.taskId) ?? parentTasks.map((owner) => owner.getTask(record.taskId!)).find((info) => info !== undefined);
          return task !== undefined && TERMINAL_STATUSES.has(task.status);
        }
        return !referencedAgents().has(id);
      };
    };
    await Promise.all(Object.entries(saved.agents ?? {}).filter(([, meta]) =>
      Object.keys(meta.labels ?? {}).filter((key) => key.startsWith('dispatchResume:')).length > 32,
    ).map(([id]) => metadata.updateAgent(id, (meta) => pruneResumeRecords(meta, settledRecord(id)))));
  }

  private unloadBlocker(handle: ISessionScopeHandle): SessionUnloadRefusal | undefined {
    for (const agent of handle.accessor.get(IAgentLifecycleService).list()) {
      const promptService = agent.accessor.get(IAgentPromptService);
      const prompts = promptService.list();
      const hasActivePending = promptService.hasActivePendingWork?.() ?? (prompts.pending.length > 0 || prompts.hold !== undefined);
      if (prompts.active !== undefined || prompts.launching !== undefined || hasActivePending) return 'agent_prompt';
      const loop = agent.accessor.get(IAgentLoopService).status();
      if (loop.state !== 'idle' || loop.pendingTurnIds.length > 0 || loop.hasPendingRequests) return 'agent_loop';
      const executionState = agent.accessor.get(IAgentExecutionService).status().state;
      if (executionState !== 'idle' && executionState !== 'closed') return 'agent_execution';
    }
    return undefined;
  }

  async archive(sessionId: string): Promise<void> {
    const handle = this.sessions.get(sessionId);
    if (handle === undefined) return;
    const meta = handle.accessor.get(ISessionMetadata);
    this.revokePrePersistence(handle);
    await this.saveReplayCheckpoints(sessionId, handle);
    this.disposeCheckpointScheduling(sessionId);
    const usageFallback = aggregateSessionUsage(handle);
    await this.drainAgents(handle);
    await this.drainPrePersistence(handle);
    await this.persistUsage(handle, usageFallback);
    await this.appendLogStore.drainRetirements();
    await meta.setArchived(true);
    this.event.publish(new SessionArchived({ payload: { sessionId } }));
    await this.announceWillClose({ sessionId, handle, reason: 'archive' });
    await meta.drain();
    this.sessions.delete(sessionId);
    await handle.dispose();
    await drainLogCloses();
    if (typeof this.indexMirror.drain === 'function') await this.indexMirror.drain();
    await this.releaseSessionLock(sessionId);
    this._onDidArchiveSession.fire({ sessionId });
    this.emitCleanupReceipt(sessionId, 'archive', 'resolved', 'closed');
  }

  async restore(
    sessionId: string,
    opts?: ResumeSessionOptions,
  ): Promise<ISessionScopeHandle | undefined> {
    const handle = await this.resume(sessionId, opts);
    if (handle === undefined) return undefined;
    await handle.accessor.get(ISessionMetadata).setArchived(false);
    return handle;
  }

  private async recoverEphemeralSession(sessionId: string, workDir: string, hadMain: boolean): Promise<void> {
    if (!this.ephemeralSessions.has(sessionId) || this.sessions.has(sessionId)) return;
    const persistedMeta = await this.docs.get<SessionMeta>(this.sessionScope(sessionId), 'state.json');
    const handle = await this.materializeSession({
      sessionId,
      workDir,
      private: persistedMeta?.private,
      userTools: persistedMeta?.declaredUserTools,
    });
    try {
      if (hadMain) {
        const agents = handle.accessor.get(IAgentLifecycleService);
        if (agents.get(MAIN_AGENT_ID) === undefined) {
          await agents.create({ agentId: MAIN_AGENT_ID });
        }
      }
      await this.announceCreated({ sessionId, handle, source: 'resume' });
    } catch (error) {
      this.sessions.delete(sessionId);
      await handle.dispose();
      throw error;
    }
  }

  async saveEphemeral(
    sessionId: string,
    options?: { readonly forceOnClose?: boolean },
  ): Promise<'saved' | 'queued'> {
    if (!this.ephemeralSessions.has(sessionId)) {
      throw new Error2(ErrorCodes.SESSION_NOT_FOUND, `temporary session ${sessionId} does not exist`);
    }
    const ephemeralScope = this.ephemeralScopeOf(sessionId);
    const ephemeralDir = join(this.bootstrap.homeDir, ephemeralScope);
    const targetScope = sessionScopeOf(this.handlerScope, sessionId);
    const targetDir = join(this.bootstrap.homeDir, targetScope);
    const targetExists = this.ephemeralMovedToTarget.has(sessionId) || await this.directoryExists(targetDir);
    if (targetExists) {
      this.ephemeralMovedToTarget.add(sessionId);
    }
    let sessionCwd: string | undefined;

    this.ephemeralSaveRequested.add(sessionId);
    this.ephemeralSaveErrors.delete(sessionId);
    if (!targetExists) {
      const handle = this.sessions.get(sessionId);
      let hadMain = false;
      if (handle !== undefined) {
        const activity = handle.accessor.get(ISessionActivityView).state();
        if (options?.forceOnClose !== true && (activity.busy || activity.pendingInteraction !== 'none')) {
          this.queueEphemeralSave(sessionId, handle);
          return 'queued';
        }
        const context = handle.accessor.get(ISessionContext);
        sessionCwd = context.cwd;
        hadMain = handle.accessor.get(IAgentLifecycleService).get(MAIN_AGENT_ID) !== undefined;
      }

      try {
        this.stopEphemeralSaveWatcher(sessionId);
        if (handle !== undefined) {
          await this.close(sessionId);
        } else {
          if (!(await this.directoryExists(ephemeralDir))) {
            throw new Error2(ErrorCodes.SESSION_NOT_FOUND, `temporary session ${sessionId} is closed`);
          }
          const closedMeta = await this.docs.get<SessionMeta>(ephemeralScope, 'state.json');
          sessionCwd = closedMeta?.cwd ?? this.workspaceContext.cwd;
          hadMain = closedMeta?.agents?.[MAIN_AGENT_ID] !== undefined;
        }
        const meta = await this.docs.get<SessionMeta>(ephemeralScope, 'state.json');
        if (meta === undefined) {
          throw new Error2(ErrorCodes.SESSION_NOT_FOUND, `temporary session ${sessionId} metadata is missing`);
        }
        await this.storage.moveDirectory(ephemeralScope, targetScope);
        this.ephemeralMovedToTarget.add(sessionId);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        if (!(await this.directoryExists(targetDir)) && (await this.directoryExists(ephemeralDir))) {
          try {
            await this.recoverEphemeralSession(sessionId, sessionCwd ?? this.workspaceContext.cwd, hadMain);
          } catch (recoveryError) {
            this.log.error('failed to recover temporary session after save failure', {
              sessionId,
              error: recoveryError,
            });
          }
        }
        this.ephemeralSaveErrors.set(sessionId, detail);
        this.event.publish(
          new SessionMetaUpdated({
            payload: {
              agentId: MAIN_AGENT_ID,
              sessionId,
              patch: {
                ephemeral: true,
                ephemeralSavePending: false,
                ephemeralSaveError: detail,
              },
            },
          }),
        );
        throw error;
      }
    }

    const staleHandle = this.sessions.get(sessionId);
    if (staleHandle !== undefined && staleHandle.accessor.get(ISessionContext).ephemeral === true) {
      const activity = staleHandle.accessor.get(ISessionActivityView).state();
      if (options?.forceOnClose !== true && (activity.busy || activity.pendingInteraction !== 'none')) {
        this.queueEphemeralSave(sessionId, staleHandle);
        return 'queued';
      }
    }

    try {
      if (staleHandle !== undefined && staleHandle.accessor.get(ISessionContext).ephemeral === true) {
        this.stopEphemeralSaveWatcher(sessionId);
        sessionCwd ??= staleHandle.accessor.get(ISessionContext).cwd;
        await this.close(sessionId);
      }
      const rawMovedMeta = await this.docs.get<SessionMeta>(targetScope, 'state.json');
      if (rawMovedMeta === undefined) {
        throw new Error2(ErrorCodes.SESSION_NOT_FOUND, `temporary session ${sessionId} metadata is missing`);
      }
      const mergedMoved = await mergeAgentMetaOverlay(this.docs, targetScope, rawMovedMeta, this.storage);
      const movedMeta = mergedMoved.meta;
      const updatedMeta = rewriteSavedEphemeralAgentHomedirs(movedMeta, ephemeralDir, targetDir);
      if (updatedMeta !== movedMeta || mergedMoved.index !== undefined) {
        const compacted: BaseSessionMetaWithOverlay = mergedMoved.revision > 0
          ? { ...updatedMeta, agentOverlayCompactedRevision: mergedMoved.revision }
          : updatedMeta;
        await this.docs.set(targetScope, 'state.json', compacted);
        if (mergedMoved.index !== undefined) {
          await this.docs.delete(targetScope, AGENT_META_OVERLAY_INDEX_KEY).catch(() => {});
        }
      }
      const effectiveCwd = sessionCwd ?? updatedMeta.cwd ?? this.workspaceContext.cwd;
      await this.optionalPluginUsage()?.promoteEphemeralSession?.(sessionId);
      await this.appendSessionIndexEntry(sessionId, effectiveCwd, updatedMeta.worktree?.sourceRoot);
      this.indexMirror.record({
        id: sessionId,
        workspaceId: this.workspaceId,
        cwd: effectiveCwd,
        title: updatedMeta.title,
        lastPrompt: updatedMeta.lastPrompt,
        createdAt: updatedMeta.createdAt,
        updatedAt: Math.max(updatedMeta.updatedAt, updatedMeta.activityUpdatedAt ?? 0),
        ownUpdatedAt: updatedMeta.updatedAt,
        archived: updatedMeta.archived,
        private: updatedMeta.private,
        archivedAt: updatedMeta.archivedAt,
        custom: updatedMeta.custom,
        lastTurnReason: updatedMeta.lastTurnReason,
        usage: updatedMeta.usage,
        worktree: updatedMeta.worktree,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.ephemeralSaveErrors.set(sessionId, detail);
      this.event.publish(
        new SessionMetaUpdated({
          payload: {
            agentId: MAIN_AGENT_ID,
            sessionId,
            patch: {
              ephemeral: true,
              ephemeralSavePending: false,
              ephemeralSaveError: detail,
            },
          },
        }),
      );
      throw error;
    }
    this.clearPendingEphemeralSave(sessionId);
    this.ephemeralSessions.delete(sessionId);
    this.ephemeralMovedToTarget.delete(sessionId);
    this.event.publish(
      new SessionMetaUpdated({
        payload: {
          agentId: MAIN_AGENT_ID,
          sessionId,
          patch: {
            ephemeral: false,
            ephemeralSavePending: false,
            ephemeralSaveError: null,
          },
        },
      }),
    );
    return 'saved';
  }

  async delete(sessionId: string, onRemoved?: () => void): Promise<void> {
    const inflight = this.resuming.get(sessionId);
    if (inflight !== undefined) {
      await inflight.catch(() => undefined);
    }
    const ephemeral = this.ephemeralSessions.has(sessionId);
    this.clearPendingEphemeralSave(sessionId);
    const handle = this.sessions.get(sessionId);
    const summary = ephemeral ? undefined : await this.index.get(sessionId);
    const persistedHere = summary !== undefined && summary.workspaceId === this.workspaceId;
    if (handle === undefined && !persistedHere && !ephemeral) {
      throw new Error2(ErrorCodes.SESSION_NOT_FOUND, `session ${sessionId} does not exist`);
    }
    if (handle !== undefined) await this.close(sessionId, 'cancel');
    if (ephemeral) {
      const ephemeralScope = this.ephemeralScopeOf(sessionId);
      const ephemeralDir = join(this.bootstrap.homeDir, ephemeralScope);
      const targetScope = sessionScopeOf(this.handlerScope, sessionId);
      const targetDir = join(this.bootstrap.homeDir, targetScope);
      const retentionScope = (await this.directoryExists(ephemeralDir))
        ? ephemeralScope
        : ((await this.directoryExists(targetDir)) ? targetScope : ephemeralScope);
      await this.retainedUsage.retainEphemeralUsage?.(retentionScope, this.workspaceId);
      await this.hostFs.remove(ephemeralDir);
      if (retentionScope === targetScope || await this.directoryExists(targetDir)) {
        await this.hostFs.remove(targetDir);
      }
      this.optionalPluginUsage()?.clearEphemeralSession?.(sessionId);
      this.ephemeralSessions.delete(sessionId);
      this.ephemeralMovedToTarget.delete(sessionId);
      try {
        onRemoved?.();
      } catch {
        this.log.error('session removal callback failed after the session directory was deleted', {
          sessionId, eventType: 'session.removalCallbackFailed',
        });
      }
      return;
    }

    const sessionScope = this.sessionScope(sessionId);
    const sessionDir = join(this.bootstrap.homeDir, sessionScope);
    const deletePersisted = async (): Promise<void> => {
      const pendingMove = await this.docs.get<unknown>(SESSION_MOVE_INTENT_SCOPE, `${sessionId}.json`);
      if (isPendingSessionMoveIntent(pendingMove)) {
        throw new Error2(
          ErrorCodes.SESSION_BUSY,
          `Session "${sessionId}" has an unresolved move intent; retry after recovery settles.`,
        );
      }
      const latestSummary = await this.index.get(sessionId);
      if (latestSummary === undefined || latestSummary.workspaceId !== this.workspaceId) {
        throw new SessionOwnershipLostError(sessionId, this.workspaceId);
      }
      if (handle === undefined) {
        const hasBody = await hasAuthoritativeColdSessionBody(this.storage, this.docs, sessionScope);
        if (!hasBody) {
          throw new SessionOwnershipLostError(sessionId, this.workspaceId);
        }
      }
      await this.retainedUsage.retainDeletedSession(latestSummary);
      await this.hostFs.remove(sessionDir);
      this.ephemeralSessions.delete(sessionId);
      this.ephemeralMovedToTarget.delete(sessionId);
      try {
        await this.index.remove(sessionId);
        this.appendLogStore.append('', 'session_index.jsonl', { sessionId, deleted: true });
        await this.appendLogStore.flush('', 'session_index.jsonl');
      } finally {
        try {
          onRemoved?.();
        } catch {
          this.log.error('session removal callback failed after the session directory was deleted', {
            sessionId, eventType: 'session.removalCallbackFailed',
          });
        }
      }
    };

    if (typeof this.storage.acquireLock === 'function') {
      const lock = await this.storage.acquireLock(SESSION_LOCK_SCOPE, sessionLockKey(sessionScope), {
        waitForMs: 0,
        owner: { op: 'session-delete', sessionId },
      });
      try {
        await deletePersisted();
      } finally {
        await lock.release();
      }
    } else {
      await deletePersisted();
    }
  }

  private emitCleanupReceipt(
    sessionId: string,
    reason: SessionCleanupReceipt['reason'],
    callerOutcome: SessionCleanupReceipt['callerOutcome'],
    cleanupOutcome: SessionCleanupReceipt['cleanupOutcome'],
    error?: unknown,
    failureDomain?: SessionCleanupReceipt['failureDomain'],
    resourcesAfter = cleanupOutcome === 'closed' ? 0 : 1,
    operationId = randomUUID(),
  ): void {
    const normalized = error instanceof Error ? error : undefined;
    const errorCode = normalized === undefined ? undefined : (normalized as { readonly code?: unknown }).code;
    this.log.info('session cleanup settled', { operationId, sessionId, reason, callerOutcome, cleanupOutcome, resourcesAfter });
    this._onDidCleanup.fire({
      operationId,
      sessionId,
      reason,
      callerOutcome,
      terminalOwner: 'session',
      cleanupOutcome,
      resourcesBefore: 1,
      resourcesAfter,
      ...(failureDomain === undefined ? {} : { failureDomain }),
      ...(typeof errorCode === 'string' ? { errorCode } : {}),
      ...(normalized === undefined ? {} : { errorName: normalized.name, errorMessage: normalized.message }),
      settledAt: Date.now(),
    });
  }

  private revokePrePersistence(handle: ISessionScopeHandle): void {
    for (const participant of this.prePersistence.get(handle) ?? []) participant.revoke();
  }

  private async drainPrePersistence(handle: ISessionScopeHandle): Promise<void> {
    this.revokePrePersistence(handle);
    for (const participant of [...this.prePersistence.get(handle) ?? []].toReversed()) await participant.entry.dispose();
  }

  private async announceWillClose(event: SessionWillCloseEvent): Promise<void> {
    this.revokePrePersistence(event.handle);
    await this._onWillCloseSession.fireAsync(event, NO_ABORT);
  }

  private async persistUsage(
    handle: ISessionScopeHandle,
    fallback: SessionUsageSummary | undefined,
  ): Promise<void> {
    const metadata = handle.accessor.get(ISessionMetadata);
    if (metadata.isPrivate?.() ?? metadata.snapshot().private === true) return;
    const current = metadata.usage();
    const usage = current?.wireComplete === true ? current : fallback ?? current;
    if (usage === undefined) return;
    await metadata.update({ usage }, { touchUpdatedAt: false });
  }

  private async drainAgents(handle: ISessionScopeHandle, mode: AgentRemovalMode = 'cancel'): Promise<void> {
    handle.accessor.get(ISessionExecutionControl).abortPendingPauseForClose?.();
    await this.receiptDiscoveries.get(handle)?.stopReceiptDiscovery();
    this.receiptDiscoveries.delete(handle);
    const agentLifecycle = handle.accessor.get(IAgentLifecycleService);
    const failures: unknown[] = [];
    const agents = agentLifecycle.list();
    if (mode === 'preserve-pending') {
      for (const agent of agents) agent.accessor.get(IAgentPromptService).preservePendingForClose();
    }
    const outcomes = await Promise.allSettled(
      agents.map((agent) => agentLifecycle.remove(agent.id, mode)),
    );
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') {
        failures.push(outcome.reason);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
      const persistence = failures.find((failure) => isPersistenceFailure(failure));
      if (persistence instanceof Error) throw persistence;
      throw new AggregateError(failures, 'Failed to drain one or more agents.');
    }
  }

  private async rollbackSession(
    sessionId: string,
    handle: ISessionScopeHandle | undefined,
    sessionDir: string | undefined,
    error: unknown,
  ): Promise<never> {
    this.sessions.delete(sessionId);
    this.deferredSessionLockReleases.add(sessionId);
    const cleanupErrors: unknown[] = [];
    if (handle !== undefined) {
      try {
        await this.drainAgents(handle);
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
    }
    if (handle !== undefined) {
      try {
        await handle.accessor.get(ISessionMetadata).drain();
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
    }
    if (handle !== undefined) {
      try {
        await handle.dispose();
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
    }
    if (sessionDir !== undefined) {
      try {
        await this.hostFs.remove(sessionDir);
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
    }
    if (!this.ephemeralSessions.has(sessionId)) {
      try {
        await this.index.remove(sessionId);
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
    }
    this.ephemeralSessions.delete(sessionId);
    this.deferredSessionLockReleases.delete(sessionId);
    try {
      await this.releaseSessionLock(sessionId);
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError);
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError([error, ...cleanupErrors], `failed to roll back session ${sessionId}`, {
        cause: error,
      });
    }
    throw error;
  }

  /** Forks conversation context into a new Session scope without inheriting scheduled tasks.
   *  Fails before allocating or copying a target when the
   *  source holds an external-delegation root: that root is Session-scoped authority rather than
   *  ordinary conversation state, and with no authority-transfer protocol in the MVP, cloning it
   *  would leave its child ownership dangling. */
  async fork(opts: ForkSessionOptions): Promise<ISessionScopeHandle> {
    const sourceId = opts.sourceSessionId;

    const sourceHandle = this.sessions.get(sourceId);
    const indexSummary = sourceHandle === undefined ? await this.index.get(sourceId) : undefined;
    if (
      (sourceHandle === undefined && indexSummary === undefined) ||
      (indexSummary !== undefined && indexSummary.workspaceId !== this.workspaceId)
    ) {
      throw new Error2(ErrorCodes.SESSION_NOT_FOUND, `session ${sourceId} does not exist`);
    }
    const repairSource = sourceHandle === undefined;
    let anyActiveTurn = hasActiveTurnOnSession(sourceHandle, opts.externalMaterialOnly === true);
    assertForkTurnIndex(opts.turnIndex);

    const sourceQuiescenceLeases: IDisposable[] = [];
    const releaseSourceQuiescence = async (): Promise<void> => {
      for (const lease of sourceQuiescenceLeases.splice(0)) {
        await lease.dispose();
      }
    };

    let targetId: string | undefined;
    let target: ISessionScopeHandle | undefined;
    let targetSessionDir: string | undefined;
    try {
      if (sourceHandle !== undefined) {
        for (const agent of sourceHandle.accessor.get(IAgentLifecycleService).list()) {
          if (opts.externalMaterialOnly === true && agent.id !== MAIN_AGENT_ID) continue;
          const lease = agent.accessor.get(IAgentLoopService).tryAcquireQuiescence({ pendingSteps: 'preserve' });
          if (lease === undefined) {
            anyActiveTurn = true;
          } else {
            sourceQuiescenceLeases.push(lease);
          }
        }
        await sourceHandle.accessor.get(ISessionMetadata).drain();
      }
      if (hasActiveTurnOnSession(sourceHandle, opts.externalMaterialOnly === true)) anyActiveTurn = true;
      const sourceMeta =
        sourceHandle !== undefined
          ? await sourceHandle.accessor.get(ISessionMetadata).read()
          : await this.readMetaFromDisk(sourceId);

      const sourceContext = sourceHandle?.accessor.get(ISessionContext);
      const sourceScope = sourceContext?.scope() ?? sessionScopeOf(this.handlerScope, sourceId);
      const sourceSessionDir = sourceContext?.sessionDir ?? sessionDirOf(this.bootstrap.homeDir, this.handlerScope, sourceId);

      const externalRoot = await this.docs.get(
        join(sourceScope, 'external-delegation'),
        'root',
      );
      if (externalRoot !== undefined) {
        throw new Error2(
          ErrorCodes.SESSION_FORK_EXTERNAL_DELEGATION,
          'A Session with an external delegation root cannot be forked.',
        );
      }
      if (opts.externalMaterialOnly === true && externalClientMetaOf(sourceMeta ?? {}) === undefined) {
        throw new Error2(
          ErrorCodes.REQUEST_INVALID,
          'externalMaterialOnly requires an external-client source session.',
        );
      }

      const generatedTargetId = opts.newSessionId === undefined;
      targetId = opts.newSessionId ?? createSessionId();
      if (!generatedTargetId) {
        await this.assertNewSession(targetId);
      }

      let latestSourceMeta = sourceMeta;
      let sourceAgents: Readonly<Record<string, AgentMeta>> = sourceMeta?.agents ?? {};
      let agentIds: string[] = [];
      const retainedAgentIds: string[] = [];
      let mainSourceRecords: WireRecord[] | undefined;
      let turnSlice: MainTurnSlice | undefined;
      const rawRecordsByAgent = new Map<string, readonly WireRecord[]>();
      let copyFilter: ForkCopyFilter | undefined;

      const loadForkSourceRecords = async (): Promise<void> => {
        latestSourceMeta = sourceHandle !== undefined
          ? await sourceHandle.accessor.get(ISessionMetadata).read()
          : sourceMeta;
        if (hasActiveTurnOnSession(sourceHandle, opts.externalMaterialOnly === true)) anyActiveTurn = true;
        sourceAgents = latestSourceMeta?.agents ?? sourceMeta?.agents ?? {};
        agentIds = opts.externalMaterialOnly === true
          ? [MAIN_AGENT_ID]
          : Object.keys(sourceAgents);
        opts.signal?.throwIfAborted();
        mainSourceRecords ??= await this.readSourceWireRecords(sourceHandle, sourceId, MAIN_AGENT_ID, repairSource);
        if (opts.turnIndex !== undefined && turnSlice === undefined) {
          turnSlice = sliceMainRecordsAtTurn(
            mainSourceRecords,
            sourceId,
            opts.turnIndex,
            opts.throughUserMessage,
            opts.throughMessageId,
          );
        }
        const excludedAgentIds = turnSlice?.excludedSubagentIds !== undefined && turnSlice.excludedSubagentIds.size > 0
          ? expandExcludedSubagentIds(sourceAgents, turnSlice.excludedSubagentIds)
          : undefined;
        const nonMainAgentIds = agentIds.filter((id) => id !== MAIN_AGENT_ID && excludedAgentIds?.has(id) !== true);
        const nonMainRecordsList = await runWithConcurrency(
          nonMainAgentIds,
          AGENT_IO_CONCURRENCY,
          async (agentId) => {
            const loaded = await this.readSourceWireRecords(sourceHandle, sourceId, agentId, repairSource);
            return turnSlice === undefined ? loaded : sliceSubagentRecordsAtTime(loaded, turnSlice.cutoffTime);
          },
          opts.signal,
        );
        const nonMainRecordsById = new Map<string, readonly WireRecord[]>();
        for (let index = 0; index < nonMainAgentIds.length; index += 1) {
          nonMainRecordsById.set(nonMainAgentIds[index]!, nonMainRecordsList[index]!);
        }
        for (const agentId of agentIds) {
          if (agentId === MAIN_AGENT_ID) {
            rawRecordsByAgent.set(agentId, turnSlice === undefined ? mainSourceRecords : turnSlice.records);
            retainedAgentIds.push(agentId);
            continue;
          }
          if (excludedAgentIds?.has(agentId) === true) continue;
          const subagentRecords = nonMainRecordsById.get(agentId) ?? [];
          if (turnSlice !== undefined && subagentRecords.length === 0) continue;
          rawRecordsByAgent.set(agentId, subagentRecords);
          retainedAgentIds.push(agentId);
        }
        if (hasActiveTurnOnSession(sourceHandle, opts.externalMaterialOnly === true)) anyActiveTurn = true;
      };

      if (opts.turnIndex !== undefined) {
        mainSourceRecords = await this.readSourceWireRecords(sourceHandle, sourceId, MAIN_AGENT_ID, repairSource);
        turnSlice = sliceMainRecordsAtTurn(
          mainSourceRecords,
          sourceId,
          opts.turnIndex,
          opts.throughUserMessage,
          opts.throughMessageId,
        );
        await loadForkSourceRecords();
        if (!anyActiveTurn && hasUnsettledForkRecords(rawRecordsByAgent, opts.throughUserMessage === true)) {
          anyActiveTurn = true;
        }
        const recordsForFilter = new Map<string, readonly WireRecord[]>();
        for (const agentId of retainedAgentIds) {
          const raw = rawRecordsByAgent.get(agentId) ?? [];
          if (!anyActiveTurn) {
            recordsForFilter.set(
              agentId,
              opts.externalMaterialOnly === true && agentId === MAIN_AGENT_ID
                ? externalMaterialForkRecords(raw)
                : raw,
            );
          } else if (agentId === MAIN_AGENT_ID) {
            const prepared = opts.externalMaterialOnly === true ? externalMaterialForkRecords(raw) : raw;
            const base = opts.throughUserMessage === true
              ? filterSettledForkRecords(prepared)
              : filterSettledForkRecords(sliceSettledAgentRecords(prepared).records);
            recordsForFilter.set(agentId, base);
          } else {
            recordsForFilter.set(agentId, filterSettledForkRecords(sliceSettledAgentRecords(raw).records));
          }
        }
        const sourceMediaFileIds = await this.listSourceMediaFileIds(sourceSessionDir);
        copyFilter = collectTargetedForkCopyFilter({
          recordsByAgent: recordsForFilter,
          retainedAgentIds: new Set(retainedAgentIds),
          sourceSessionDir,
          sourceAgents,
          sourceMediaFileIds,
        });
      }

      opts.signal?.throwIfAborted();
      await this.acquireSessionLock(targetId);
      try {
        await this.assertNewSession(targetId, generatedTargetId);
      } catch (error) {
        await this.releaseSessionLock(targetId);
        throw error;
      }
      const targetScope = sessionScopeOf(this.handlerScope, targetId);
      targetSessionDir = sessionDirOf(this.bootstrap.homeDir, this.handlerScope, targetId);
      await this.markSessionStaging(targetScope, opts.signal);
      await this.copySessionFiles(
        sourceSessionDir,
        targetSessionDir,
        opts.signal,
        copyFilter,
      );
      if (opts.externalMaterialOnly === true) {
        await this.pruneExternalMaterialForkFiles(targetSessionDir);
      }
      opts.signal?.throwIfAborted();

      target = await this.materializeSession({
        sessionId: targetId,
        workDir: this.workspaceContext.cwd,
        private: opts.private ?? sourceMeta?.private,
      });
      const targetCtx = target.accessor.get(ISessionContext);
      const targetMeta = target.accessor.get(ISessionMetadata);

      if (opts.turnIndex === undefined) {
        await loadForkSourceRecords();
      }
      let settledMainLastTurnReason = latestSourceMeta?.lastTurnReason ?? sourceMeta?.lastTurnReason;
      const isAcpExecutor = (id: string) =>
        this.instantiation.invokeFunction((accessor) => accessor.get(IAgentExecutorRegistry).get(id)?.protocol === 'acp-v1');

      const descendantIdSet = new Set(retainedAgentIds.filter((id) => id !== MAIN_AGENT_ID));
      const taskDocsByAgent = new Map<string, ReadonlyMap<string, PromotedTaskDocument>>();
      if (turnSlice === undefined && opts.externalMaterialOnly !== true && (anyActiveTurn || sourceHandle !== undefined)) {
        const docsList = await runWithConcurrency(
          retainedAgentIds,
          AGENT_IO_CONCURRENCY,
          (agentId) => this.readPromotedTaskDocuments(join(sourceSessionDir, 'agents', agentId), agentId, descendantIdSet),
          opts.signal,
        );
        for (let index = 0; index < retainedAgentIds.length; index += 1) {
          const agentId = retainedAgentIds[index]!;
          const docs = docsList[index]!;
          taskDocsByAgent.set(agentId, docs);
          if (!anyActiveTurn && hasUnsettledTaskDocuments(docs)) {
            anyActiveTurn = true;
          }
        }
        if (hasActiveTurnOnSession(sourceHandle, false)) {
          anyActiveTurn = true;
        }
      }
      if (!anyActiveTurn && hasUnsettledForkRecords(rawRecordsByAgent, opts.throughUserMessage === true)) {
        anyActiveTurn = true;
      }
      await releaseSourceQuiescence();
      opts.signal?.throwIfAborted();

      const coldDescendantRecords: (readonly WireRecord[])[] = [];
      const coldDescendantMetas: AgentMeta[] = [];
      let settledMainRecords: readonly WireRecord[] | undefined;

      if (!anyActiveTurn) {
        await runWithConcurrency(
          retainedAgentIds,
          AGENT_IO_CONCURRENCY,
          async (agentId) => {
            const agentRecords = rawRecordsByAgent.get(agentId) ?? [];
            const writtenRecords = detachForkExecutorSessionRefs(
              opts.externalMaterialOnly === true && agentId === MAIN_AGENT_ID
                ? externalMaterialForkRecords(agentRecords)
                : agentRecords,
              isAcpExecutor,
              agentId === MAIN_AGENT_ID && opts.throughUserMessage === true,
            );
            await this.copyAgentWire({
              sourceHandle,
              sourceSessionId: sourceId,
              agentId,
              targetSessionId: targetCtx.sessionId,
              records: writtenRecords,
            });
          },
          opts.signal,
        );

        const descendantIds = retainedAgentIds.filter((id) => id !== MAIN_AGENT_ID);
        await runWithConcurrency(
          descendantIds,
          AGENT_IO_CONCURRENCY,
          async (agentId) => {
            const sourceAgent = sourceAgents[agentId]!;
            const nextMeta: AgentMeta = {
              ...sourceAgent,
              homedir: join(targetSessionDir!, 'agents', agentId),
            };
            await targetMeta.registerAgent(agentId, nextMeta);
            coldDescendantRecords.push(rawRecordsByAgent.get(agentId) ?? []);
            coldDescendantMetas.push(nextMeta);
          },
          opts.signal,
        );
        if (turnSlice !== undefined) {
          await this.pruneTruncatedForkFiles(targetSessionDir, agentIds, retainedAgentIds);
        }
      } else {
        await this.pruneTruncatedForkFiles(targetSessionDir, agentIds, retainedAgentIds);

        const agentOutcomes = new Map<string, PromotedAgentOutcome>();
        let mainSettleTime = Date.now();
        const orderedAgentIds = [
          ...retainedAgentIds.filter((id) => id === MAIN_AGENT_ID),
          ...retainedAgentIds.filter((id) => id !== MAIN_AGENT_ID),
        ];
        const pendingDescendants: {
          readonly descendant: PromotedDescendantSource;
          readonly settleTime: number;
          readonly settledRecords: readonly WireRecord[];
        }[] = [];

        for (const agentId of orderedAgentIds) {
          opts.signal?.throwIfAborted();
          const rawRecords = rawRecordsByAgent.get(agentId) ?? [];
          const sourceAgentDir = join(sourceSessionDir, 'agents', agentId);
          const targetAgentDir = join(targetSessionDir, 'agents', agentId);
          const cachedTaskDocs = taskDocsByAgent.get(agentId);
          if (agentId === MAIN_AGENT_ID) {
            const prepared = opts.externalMaterialOnly === true
              ? externalMaterialForkRecords(rawRecords)
              : rawRecords;
            let baseRecords: readonly WireRecord[];
            if (opts.throughUserMessage === true) {
              settledMainLastTurnReason = sliceSettledAgentRecords(prepared.slice(0, -1)).lastTurnReason;
              baseRecords = filterSettledForkRecords(prepared);
            } else {
              const sliced = sliceSettledAgentRecords(prepared);
              settledMainLastTurnReason = sliced.lastTurnReason;
              baseRecords = filterSettledForkRecords(sliced.records);
            }
            const taskDocuments = turnSlice === undefined && opts.externalMaterialOnly !== true
              ? (cachedTaskDocs ?? await this.readPromotedTaskDocuments(sourceAgentDir, MAIN_AGENT_ID, descendantIdSet))
              : undefined;
            const settled = settlePromotedWireRecords(baseRecords, {
              sourceRootAgentId: MAIN_AGENT_ID,
              targetAgentId: MAIN_AGENT_ID,
              taskDocuments,
            });
            mainSettleTime = settled.settleTime;
            if (turnSlice === undefined && opts.externalMaterialOnly !== true) {
              await this.copyPromotedTaskOutputs(sourceAgentDir, targetAgentDir, settled.tasks);
            }
            for (const [subagentId, outcome] of settled.agentOutcomes) {
              if ((agentOutcomes.get(subagentId)?.completedAt ?? 0) <= outcome.completedAt) {
                agentOutcomes.set(subagentId, outcome);
              }
            }
            await this.copyAgentWire({
              sourceHandle,
              sourceSessionId: sourceId,
              agentId: MAIN_AGENT_ID,
              targetSessionId: targetCtx.sessionId,
              records: settled.records,
            });
            settledMainRecords = settled.records;
          } else {
            const sourceAgent: AgentMeta = sourceAgents[agentId] ?? { type: 'sub' };
            const sliced = sliceSettledAgentRecords(rawRecords);
            const taskDocuments = turnSlice === undefined
              ? (cachedTaskDocs ?? await this.readPromotedTaskDocuments(sourceAgentDir, agentId, descendantIdSet))
              : undefined;
            const settled = settlePromotedWireRecords(filterSettledForkRecords(sliced.records), {
              sourceRootAgentId: MAIN_AGENT_ID,
              targetAgentId: agentId,
              isDescendant: true,
              fallbackTime: Math.max(mainSettleTime, sourceAgent.createdAt ?? 0, sourceAgent.completedAt ?? 0),
              taskDocuments,
            });
            if (turnSlice === undefined) {
              await this.copyPromotedTaskOutputs(sourceAgentDir, targetAgentDir, settled.tasks);
            }
            for (const [subagentId, outcome] of settled.agentOutcomes) {
              if ((agentOutcomes.get(subagentId)?.completedAt ?? 0) <= outcome.completedAt) {
                agentOutcomes.set(subagentId, outcome);
              }
            }
            await this.copyAgentWire({
              sourceHandle,
              sourceSessionId: sourceId,
              agentId,
              targetSessionId: targetCtx.sessionId,
              records: settled.records,
            });
            const parentAgentId = subagentParentAgentId(sourceAgent) ??
              (sourceAgent.labels?.['branch'] === 'true' ? (sourceAgent.forkedFrom ?? MAIN_AGENT_ID) : MAIN_AGENT_ID);
            pendingDescendants.push({
              descendant: {
                agentId,
                parentAgentId,
                agentMeta: sourceAgent,
                records: sliced.records,
                lastTurnReason: sliced.lastTurnReason,
                wasOpen: sliced.wasOpen,
              },
              settleTime: settled.settleTime,
              settledRecords: settled.records,
            });
          }
        }

        for (const { descendant, settleTime, settledRecords } of pendingDescendants) {
          const outcome = agentOutcomes.get(descendant.agentId);
          const normalized = normalizePromotedDescendantMeta(descendant, {
            sourceRootAgentId: MAIN_AGENT_ID,
            targetAgentHome: join(targetSessionDir, 'agents', descendant.agentId),
            settleTime,
            outcome: outcome?.taskId === descendant.agentMeta.taskId || descendant.agentMeta.taskId === undefined
              ? outcome
              : undefined,
          });
          await targetMeta.registerAgent(descendant.agentId, normalized);
          coldDescendantRecords.push(settledRecords);
          coldDescendantMetas.push(normalized);
        }
      }

      await runWithConcurrency(
        retainedAgentIds,
        AGENT_IO_CONCURRENCY,
        async (agentId) => {
          const agentDir = join(targetSessionDir!, 'agents', agentId);
          const tasks = await this.readPromotedTaskDocuments(agentDir, agentId);
          if (tasks.size === 0) return;
          const quiet = new Map([...tasks].map(([taskId, task]) => [taskId, {
            ...task,
            info: normalizePromotedTaskDocument(task.info, MAIN_AGENT_ID, Date.now())!,
          }]));
          await this.copyPromotedTaskOutputs(agentDir, agentDir, quiet);
        },
        opts.signal,
      );

      const title = opts.title ?? `Fork: ${sourceMeta?.title || sourceId}`;

      opts.signal?.throwIfAborted();
      if (retainedAgentIds.includes(MAIN_AGENT_ID)) {
        const sourceAgent = sourceAgents[MAIN_AGENT_ID] ?? { type: 'main' as const };
        await target.accessor.get(IAgentLifecycleService).create({
          agentId: MAIN_AGENT_ID,
          copiedIdentity: true,
          forkedFrom: sourceAgent.forkedFrom,
          labels: labelsFromAgentMeta(sourceAgent),
          delegator: sourceAgent.delegator,
        });
      }

      if (opts.seed === 'fresh' || opts.seed === 'compact') {
        const mainHandle = target.accessor.get(IAgentLifecycleService).get(MAIN_AGENT_ID);
        if (mainHandle !== undefined) {
          const mainContext = mainHandle.accessor.get(IAgentContextMemoryService);
          const mainHistoryBeforeClear = mainContext.get();
          const mainStates = mainHandle.accessor.get(IAgentStateService);
          const mainToolContext = readPluginToolContextState(mainStates);
          const mainTodos = readTodoState(mainStates.get(todoKey));
          const mainEpoch = mainStates.get(contextWindowEpochKey);
          const tokenCounting = mainHandle.accessor.get(IAgentTokenCountingService);
          const forkMainUntrusted = isUntrustedTrustTier(resolveAgentEffectiveTrustTier({
            modelAlias: mainHandle.accessor.get(IAgentProfileService).data().modelAlias,
            scope: mainHandle.accessor.get(IAgentScopeContext),
            models: this.models,
            providers: this.providers,
            lifecycle: target.accessor.get(IAgentLifecycleService),
            metadata: target.accessor.get(ISessionMetadata),
          }));
          const built = await buildBranchSeedMessages({
            stripSensitivePromptSections: forkMainUntrusted,
            mode: opts.seed,
            carry: opts.carry,
            sourceHistory: mainHistoryBeforeClear,
            sourceAgentId: MAIN_AGENT_ID,
            sessionId: sourceId,
            epoch: mainEpoch,
            notes: mainTodos.notes,
            meta: mainTodos.notesMeta,
            todos: mainTodos.items,
            estimateText: (text) => tokenCounting.estimateText(text),
            summarize: opts.seed === 'compact'
              ? async (settled, compactCount) => {
                  const signal = opts.signal ?? new AbortController().signal;
                  const canTrySourceHot =
                    opts.turnIndex === undefined &&
                    !anyActiveTurn &&
                    opts.externalMaterialOnly !== true &&
                    sourceHandle !== undefined;
                  if (canTrySourceHot) {
                    const sourceMain = sourceHandle.accessor.get(IAgentLifecycleService).get(MAIN_AGENT_ID);
                    if (sourceMain !== undefined) {
                      const sourceStates = sourceMain.accessor.get(IAgentStateService);
                      const sourceEpoch = sourceStates.get(contextWindowEpochKey);
                      const sourceProfileData = sourceMain.accessor.get(IAgentProfileService).data();
                      const targetProfileData = mainHandle.accessor.get(IAgentProfileService).data();
                      const sourceHistory = sourceMain.accessor.get(IAgentContextMemoryService).get();
                      const historyMatches =
                        !isExternalExecutorProfile(sourceProfileData) &&
                        !isExternalExecutorProfile(targetProfileData) &&
                        sourceEpoch === mainEpoch &&
                        sourceProfileData.modelAlias === targetProfileData.modelAlias &&
                        sourceHistory.length === settled.length &&
                        sourceHistory.every((msg, idx) =>
                          msg.role === settled[idx]?.role &&
                          msg.id === settled[idx]?.id &&
                          msg.toolCallId === settled[idx]?.toolCallId &&
                          JSON.stringify(msg.content) === JSON.stringify(settled[idx]?.content) &&
                          JSON.stringify(msg.toolCalls) === JSON.stringify(settled[idx]?.toolCalls),
                        );
                      if (historyMatches) {
                        const sourceCompactor = sourceMain.accessor.get(IAgentFullCompactionService);
                        if (typeof sourceCompactor.prepareSummary === 'function') {
                          return sourceCompactor.prepareSummary({
                            authorizedHistory: settled,
                            compactCount,
                            disposition: 'fork_seed',
                            scope: {
                              sessionId: sourceId,
                              agentId: MAIN_AGENT_ID,
                              windowEpoch: sourceEpoch,
                              allowSourceCacheEnvelope: true,
                            },
                          }, signal);
                        }
                      }
                    }
                  }
                  const compactor = mainHandle.accessor.get(IAgentFullCompactionService);
                  if (typeof compactor.prepareSummary === 'function') {
                    return compactor.prepareSummary({
                      authorizedHistory: settled,
                      compactCount,
                      disposition: 'fork_seed',
                      scope: {
                        sessionId: targetId,
                        agentId: MAIN_AGENT_ID,
                        windowEpoch: mainEpoch,
                        allowSourceCacheEnvelope: false,
                      },
                    }, signal);
                  }
                  return compactor.prepareModelSwitchSummary(settled, signal);
                }
              : undefined,
          });
          const mainDispatcher = mainHandle.accessor.get(IEventDispatcher);
          await mainDispatcher.dispatch(new ContextClear({}));
          if (built.messages.length > 0) {
            mainContext.append(...built.messages);
          }
          await mainDispatcher.dispatch(new BranchBase({
            version: 1,
            parentAgentId: MAIN_AGENT_ID,
            seed: opts.seed,
            inheritedCount: built.inheritedCount,
            baseAnchor: built.baseAnchor,
          }));
          const toolContextSeed = resolveBranchPluginToolContextSeed({
            mode: opts.seed,
            parentState: mainToolContext,
            parentHistory: mainHistoryBeforeClear,
            baseAnchor: built.baseAnchor,
          });
          await mainDispatcher.dispatch(new PluginToolContextSeeded({
            version: PLUGIN_TOOL_CONTEXT_VERSION,
            seed: opts.seed,
            lineageComplete: toolContextSeed.lineageComplete,
            touchedOwners: toolContextSeed.touchedOwners,
          }));
          await mainDispatcher.flush();
        }
      }

      let forkedCustom = forkCustomMetadata(sourceMeta?.custom, opts.metadata);
      if (opts.externalMaterialOnly === true && forkedCustom !== undefined) {
        delete forkedCustom['externalClient'];
        if (Object.keys(forkedCustom).length === 0) forkedCustom = undefined;
      }
      const resolvedGroupId = opts.groupId;
      const totalVisibleTurns = opts.turnIndex === undefined
        ? countVisibleUserTurns(settledMainRecords ?? mainSourceRecords ?? [])
        : undefined;
      const resolvedTurnIndex =
        opts.turnIndex !== undefined
          ? opts.turnIndex
          : totalVisibleTurns !== undefined && totalVisibleTurns > 0
            ? totalVisibleTurns - 1
            : undefined;
      const sourceTitle = latestSourceMeta?.title ?? sourceMeta?.title;
      const forkedFrom: SessionForkedFrom = {
        sessionId: sourceId,
        title: sourceTitle !== undefined && sourceTitle.length > 0 ? sourceTitle : undefined,
        throughMessageId: opts.throughMessageId,
        turnIndex: resolvedTurnIndex,
        throughUserMessage: opts.throughUserMessage,
        seed: opts.seed ?? 'verbatim',
        forkedAt: Date.now(),
      };
      await targetMeta.update({
        title,
        titleKind: opts.title !== undefined ? 'custom' : sourceMeta?.titleKind,
        forkedFrom: sourceId,
        archived: false,
        updatedAt: toEpochMs(sourceMeta?.updatedAt) || Date.now(),
        lastPrompt: turnSlice === undefined ? sourceMeta?.lastPrompt : turnSlice.lastPrompt,
        lastTurnReason: anyActiveTurn ? settledMainLastTurnReason : sourceMeta?.lastTurnReason,
        usage: aggregateSessionUsage(target, coldDescendantRecords, coldDescendantMetas),
        custom: {
          ...forkedCustom,
          [FORKED_FROM_KEY]: forkedFrom,
          ...(resolvedGroupId !== undefined ? { [SESSION_GROUP_ID_KEY]: resolvedGroupId } : {}),
        },
      }, { allowReservedGroupWrite: resolvedGroupId !== undefined });

      opts.signal?.throwIfAborted();
      await this.clearSessionStaging(targetScope);
      await this.appendSessionIndexEntry(targetId, this.workspaceContext.cwd);
      this._onDidForkSession.fire({
        sourceSessionId: sourceId,
        sessionId: targetId,
        handle: target,
      });
      await this.announceCreated({ sessionId: targetId, handle: target, source: 'fork' });
      return target;
    } catch (error) {
      if (targetId === undefined || targetSessionDir === undefined) throw error;
      return await this.rollbackSession(targetId, target, targetSessionDir, error);
    } finally {
      await releaseSourceQuiescence();
    }
  }

  async createChild(opts: CreateChildSessionOptions): Promise<ISessionScopeHandle> {
    const title =
      opts.title ??
      `Child: ${(await this.resolveSourceTitle(opts.sourceSessionId)) ?? opts.sourceSessionId}`;
    const metadata = {
      ...opts.metadata,
      [PARENT_SESSION_ID_KEY]: opts.sourceSessionId,
      [CHILD_SESSION_KIND_KEY]: CHILD_SESSION_KIND,
    };
    return this.fork({
      sourceSessionId: opts.sourceSessionId,
      newSessionId: opts.newSessionId,
      private: opts.private,
      title,
      metadata,
      groupId: opts.groupId,
      signal: opts.signal,
    });
  }

  private async resolveSourceTitle(sourceId: string): Promise<string | undefined> {
    const live = this.sessions.get(sourceId);
    if (live !== undefined) {
      return (await live.accessor.get(ISessionMetadata).read()).title;
    }
    return (await this.index.get(sourceId))?.title;
  }

  /** Source half of a subagent promotion: validates the subagent and reads its settled journal without touching the source. */
  async readPromotionSource(opts: PromoteAgentOptions): Promise<PromotionSource> {
    opts.signal?.throwIfAborted();
    const sourceId = opts.sourceSessionId;
    if (opts.agentId === MAIN_AGENT_ID) {
      throw new Error2(ErrorCodes.REQUEST_INVALID, 'The main agent is already a thread; fork the session instead.');
    }
    const sourceHandle = this.sessions.get(sourceId);
    const indexSummary = await this.index.get(sourceId);
    if (
      (sourceHandle === undefined && indexSummary === undefined) ||
      (indexSummary !== undefined && indexSummary.workspaceId !== this.workspaceId)
    ) {
      throw new Error2(ErrorCodes.SESSION_NOT_FOUND, `session ${sourceId} does not exist`);
    }
    if (sourceHandle !== undefined) await sourceHandle.accessor.get(ISessionMetadata).drain();
    const sourceMetadata = sourceHandle?.accessor.get(ISessionMetadata);
    const sourceMeta = sourceMetadata !== undefined
      ? await sourceMetadata.read()
      : await this.readMetaFromDisk(sourceId);
    const sourceScope = sourceHandle?.accessor.get(ISessionContext).metaScope ?? sessionScopeOf(this.handlerScope, sourceId);
    const hydratePromotionAgent = async (id: string, meta: AgentMeta | undefined): Promise<AgentMeta | undefined> => {
      if (meta === undefined) return undefined;
      if (sourceMetadata?.readAgentWithOutcome !== undefined) {
        return (await sourceMetadata.readAgentWithOutcome(id)) ?? meta;
      }
      return readAgentOutcome(this.docs, sourceScope, meta);
    };
    const agentMeta = await hydratePromotionAgent(opts.agentId, sourceMeta?.agents?.[opts.agentId]);
    if (agentMeta === undefined) {
      throw new Error2(ErrorCodes.AGENT_NOT_FOUND, `Agent "${opts.agentId}" does not exist in session ${sourceId}`, {
        details: { sessionId: sourceId, agentId: opts.agentId },
      });
    }
    if (!isSubagentMeta(agentMeta)) {
      throw new Error2(ErrorCodes.REQUEST_INVALID, `Agent "${opts.agentId}" is not a subagent and cannot become a thread.`);
    }
    if (agentMeta.delegator?.kind === 'external') {
      throw new Error2(ErrorCodes.REQUEST_INVALID, `Agent "${opts.agentId}" is owned by an external delegation and cannot become a thread.`);
    }
    const sourceContext = sourceHandle?.accessor.get(ISessionContext);
    opts.signal?.throwIfAborted();
    const settled = sliceSettledAgentRecords(await this.readSourceWireRecords(sourceHandle, sourceId, opts.agentId, false));
    const descendantNodes = collectPromotedDescendantIds(sourceMeta?.agents, opts.agentId);
    const descendants = await runWithConcurrency(
      descendantNodes,
      AGENT_IO_CONCURRENCY,
      async (node): Promise<PromotedDescendantSource> => {
        const hydratedDescendantMeta = (await hydratePromotionAgent(node.agentId, node.agentMeta)) ?? node.agentMeta;
        const descendantSettled = sliceSettledAgentRecords(
          await this.readSourceWireRecords(sourceHandle, sourceId, node.agentId, false),
        );
        return {
          agentId: node.agentId,
          parentAgentId: node.parentAgentId,
          agentMeta: hydratedDescendantMeta,
          records: descendantSettled.records,
          lastTurnReason: descendantSettled.lastTurnReason,
          wasOpen: descendantSettled.wasOpen,
        };
      },
      opts.signal,
    );
    const sessionCwd = sourceContext?.cwd ?? indexSummary?.cwd ?? sourceMeta?.cwd ?? this.workspaceContext.cwd;
    const sourceSessionDir = sourceContext?.sessionDir ?? sessionDirOf(this.bootstrap.homeDir, this.handlerScope, sourceId);
    const ephemeralSessionDir = join(
      this.bootstrap.homeDir,
      this.bootstrap.scope('ephemeral'),
      sourceContext?.workspaceId ?? this.workspaceId,
      sourceId,
    );
    const sourceMediaDirs = [...new Set([
      join(sourceSessionDir, SESSION_MEDIA_DIR),
      join(ephemeralSessionDir, SESSION_MEDIA_DIR),
    ])];
    const roots = subagentWorkspaceRoots(agentMeta, opts.agentId);
    const ownRoots = roots !== undefined && await this.directoryExists(roots.workDir) ? roots : undefined;
    return {
      sourceSessionId: sourceId,
      private: sourceMeta?.private,
      agentId: opts.agentId,
      agentMeta,
      records: settled.records,
      lastTurnReason: settled.lastTurnReason,
      descendants,
      sourceSessionScope: sourceContext?.scope() ?? sessionScopeOf(this.handlerScope, sourceId),
      sourceSessionDir,
      sourceMediaDirs,
      sourceTitle: sourceMeta?.title,
      sessionCwd,
      workDir: ownRoots?.workDir ?? sessionCwd,
      additionalDirs: ownRoots?.additionalDirs,
    };
  }

  /**
   * Target half of a subagent promotion: writes the retargeted journal as the new session's `main`,
   * copies the agent's and its descendants' blobs, spilled tool results, tasks and referenced session
   * media, then binds a main agent with no delegator while registering settled descendant subagents.
   */
  async materializePromotion(source: PromotionSource, opts: PromoteAgentOptions): Promise<ISessionScopeHandle> {
    opts.signal?.throwIfAborted();
    const generatedTargetId = opts.newSessionId === undefined;
    const targetId = opts.newSessionId ?? createSessionId();
    if (!generatedTargetId && this.sessions.has(targetId)) {
      throw new Error2(ErrorCodes.SESSION_ALREADY_EXISTS, `Session "${targetId}" already exists`);
    }
    await this.acquireSessionLock(targetId);
    try {
      await this.assertNewSession(targetId, generatedTargetId);
    } catch (error) {
      await this.releaseSessionLock(targetId);
      throw error;
    }
    const targetScope = sessionScopeOf(this.handlerScope, targetId);
    const targetSessionDir = sessionDirOf(this.bootstrap.homeDir, this.handlerScope, targetId);
    let target: ISessionScopeHandle | undefined;
    try {
      opts.signal?.throwIfAborted();
      await this.markSessionStaging(targetScope, opts.signal);
      const descendants = source.descendants ?? [];
      const descendantIdSet = new Set(descendants.map((item) => item.agentId));
      const sourceAgentDir = join(source.sourceSessionDir, 'agents', source.agentId);
      const sourceMainHome = source.agentMeta.homedir ?? sourceAgentDir;
      const targetAgentDir = join(targetSessionDir, 'agents', MAIN_AGENT_ID);
      const targetMediaDir = join(targetSessionDir, SESSION_MEDIA_DIR);
      const descendantPathMappings = descendants.map((item) => [
        item.agentMeta.homedir ?? join(source.sourceSessionDir, 'agents', item.agentId),
        join(targetSessionDir, 'agents', item.agentId),
      ] as const);

      await this.copyPromotedAgentDirs(sourceAgentDir, targetAgentDir, MAIN_AGENT_ID, opts.signal);
      const settledMain = settlePromotedWireRecords(filterPromotedRecords(source.records), {
        sourceRootAgentId: source.agentId,
        targetAgentId: MAIN_AGENT_ID,
        taskDocuments: await this.readPromotedTaskDocuments(sourceAgentDir, source.agentId, descendantIdSet),
      });
      await this.copyPromotedTaskOutputs(sourceAgentDir, targetAgentDir, settledMain.tasks);
      const agentOutcomes = new Map(settledMain.agentOutcomes);
      const retargetedMain = retargetPromotedRecords(
        settledMain.records,
        source.agentId,
        sourceMainHome,
        targetAgentDir,
        source.sourceMediaDirs,
        targetMediaDir,
        { extraPathMappings: descendantPathMappings },
      );
      const allFileIds = new Set<string>(retargetedMain.fileIds);
      const foreignBlobJobs: { readonly targetAgentId: string; readonly agentId: string; readonly hash: string }[] =
        retargetedMain.foreignBlobs.map((blob) => ({ targetAgentId: MAIN_AGENT_ID, agentId: blob.agentId, hash: blob.hash }));

      const preparedDescendants = await runWithConcurrency(
        descendants,
        AGENT_IO_CONCURRENCY,
        async (descendant) => {
          const sourceDescDir = join(source.sourceSessionDir, 'agents', descendant.agentId);
          const sourceDescHome = descendant.agentMeta.homedir ?? sourceDescDir;
          const targetDescDir = join(targetSessionDir, 'agents', descendant.agentId);
          await this.copyPromotedAgentDirs(sourceDescDir, targetDescDir, descendant.agentId, opts.signal);
          const fallbackTime = Math.max(
            settledMain.settleTime,
            descendant.agentMeta.createdAt ?? 0,
            descendant.agentMeta.completedAt ?? 0,
          );
          const settledDesc = settlePromotedWireRecords(filterPromotedDescendantRecords(descendant.records), {
            sourceRootAgentId: source.agentId,
            targetAgentId: descendant.agentId,
            isDescendant: true,
            fallbackTime,
            taskDocuments: await this.readPromotedTaskDocuments(sourceDescDir, descendant.agentId, descendantIdSet),
          });
          await this.copyPromotedTaskOutputs(sourceDescDir, targetDescDir, settledDesc.tasks);
          const extraPathMappings: (readonly [string, string])[] = [
            [sourceMainHome, targetAgentDir],
            ...descendantPathMappings.filter(([from]) => from !== sourceDescHome),
          ];
          const retargetedDesc = retargetPromotedRecords(
            settledDesc.records,
            source.agentId,
            sourceDescHome,
            targetDescDir,
            source.sourceMediaDirs,
            targetMediaDir,
            {
              targetOwnerAgentId: descendant.agentId,
              preservedAgentIds: descendantIdSet,
              extraPathMappings,
            },
          );
          return { descendant, settledDesc, retargetedDesc, targetDescDir };
        },
        opts.signal,
      );

      for (const { descendant, settledDesc, retargetedDesc } of preparedDescendants) {
        for (const [agentId, outcome] of settledDesc.agentOutcomes) {
          if ((agentOutcomes.get(agentId)?.completedAt ?? 0) <= outcome.completedAt) agentOutcomes.set(agentId, outcome);
        }
        for (const fileId of retargetedDesc.fileIds) allFileIds.add(fileId);
        for (const blob of retargetedDesc.foreignBlobs) {
          foreignBlobJobs.push({ targetAgentId: descendant.agentId, agentId: blob.agentId, hash: blob.hash });
        }
      }

      await this.copyPromotedForeignBlobs(
        source.sourceSessionId,
        source.sourceSessionScope,
        targetScope,
        foreignBlobJobs,
        opts.signal,
      );

      const normalizedDescendants = preparedDescendants.map(({ descendant, settledDesc, retargetedDesc, targetDescDir }) => ({
        agentId: descendant.agentId,
        meta: normalizePromotedDescendantMeta(descendant, {
          sourceRootAgentId: source.agentId,
          targetAgentHome: targetDescDir,
          settleTime: settledDesc.settleTime,
          outcome: agentOutcomes.get(descendant.agentId)?.taskId === descendant.agentMeta.taskId || descendant.agentMeta.taskId === undefined
            ? agentOutcomes.get(descendant.agentId) : undefined,
        }),
        records: retargetedDesc.records,
      }));

      await this.copyPromotedMedia(source.sourceSessionScope, targetScope, allFileIds, opts.signal);
      opts.signal?.throwIfAborted();

      const wireCopies: { readonly agentId: string; readonly records: readonly WireRecord[] }[] = [
        { agentId: MAIN_AGENT_ID, records: retargetedMain.records },
        ...normalizedDescendants.map((item) => ({ agentId: item.agentId, records: item.records })),
      ];
      await runWithConcurrency(
        wireCopies,
        AGENT_IO_CONCURRENCY,
        async (item) => {
          await this.copyAgentWire({
            sourceHandle: undefined,
            sourceSessionId: source.sourceSessionId,
            agentId: item.agentId,
            targetSessionId: targetId,
            records: [...item.records],
          });
        },
        opts.signal,
      );
      opts.signal?.throwIfAborted();

      target = await this.materializeSession({
        sessionId: targetId,
        workDir: source.workDir,
        private: opts.private ?? source.private,
        additionalDirs: source.additionalDirs,
      });

      const catalog = target.accessor.get(ISessionAgentProfileCatalog);
      await catalog.ready;
      const personaSnapshot = opts.profile === undefined
        ? await this.resolvePromotedPersona(source.agentMeta.personaId)
        : undefined;
      const sourceProfileName = subagentProfileName(source.agentMeta) ??
        (source.records.findLast((record) => record.type === 'profile.bind')?.['profileName'] as string | undefined) ??
        personaSnapshot?.definition.profile;
      const profile = this.resolvePromotedProfile(catalog, opts.profile, sourceProfileName);
      const targetExecutor = profile.executor ?? 'native';
      const sameExecutor = (source.agentMeta.executor ?? 'native') === targetExecutor;
      const carriedModel = sameExecutor ? source.agentMeta.model : undefined;
      const model = opts.model ?? (
        carriedModel !== undefined && (targetExecutor !== 'native' || this.models.resolveId(carriedModel) !== undefined)
          ? carriedModel
          : undefined
      );
      const thinking = opts.thinking ?? (sameExecutor ? source.agentMeta.thinkingEffort : undefined);
      const main = await target.accessor.get(IAgentLifecycleService).create({
        agentId: MAIN_AGENT_ID,
        copiedIdentity: true,
        binding: {
          profile: profile.name,
          ...(personaSnapshot === undefined ? {} : { persona: personaSnapshot.definition.id, personaSnapshot }),
          model,
          thinking,
          strictThinking: opts.thinking !== undefined,
        },
      });
      if (sameExecutor && targetExecutor !== 'native') {
        const continuation = promotedExecutorSession(retargetedMain.records, source.agentMeta, main.accessor.get(IAgentProfileService).data());
        if (continuation !== undefined) await main.accessor.get(IEventDispatcher).dispatch(continuation);
      }
      const targetMeta = target.accessor.get(ISessionMetadata);
      if (normalizedDescendants.length > 0) {
        await Promise.all(normalizedDescendants.map((item) => targetMeta.registerAgent(item.agentId, item.meta)));
      }

      const agentName = source.agentMeta.userLabel ?? source.agentMeta.displayName ?? sourceProfileName ?? source.agentId;
      const promotedFrom: SessionPromotedFrom = {
        sessionId: source.sourceSessionId,
        agentId: source.agentId,
        agentName,
        profile: sourceProfileName,
        promotedAt: Date.now(),
      };
      const inherited = stripSessionGroupControls(withoutGoal(opts.metadata));
      const resolvedGroupId = opts.groupId;
      await targetMeta.update({
        title: opts.title ?? agentName,
        titleKind: opts.title !== undefined ? 'custom' : 'generated',
        forkedFrom: source.sourceSessionId,
        promotedFrom,
        archived: false,
        lastTurnReason: source.lastTurnReason,
        usage: aggregateSessionUsage(
          target,
          normalizedDescendants.map((item) => item.records),
          normalizedDescendants.map((item) => item.meta),
        ),
        custom: {
          ...inherited,
          ...opts.initialCustom,
          [PROMOTED_FROM_KEY]: promotedFrom,
          ...(resolvedGroupId !== undefined ? { [SESSION_GROUP_ID_KEY]: resolvedGroupId } : {}),
        },
      }, { allowReservedGroupWrite: resolvedGroupId !== undefined });
      opts.signal?.throwIfAborted();
      await this.clearSessionStaging(targetScope);
      await this.appendSessionIndexEntry(targetId, source.workDir);
      await this.announceCreated({ sessionId: targetId, handle: target, source: 'fork' });
      return target;
    } catch (error) {
      return this.rollbackSession(targetId, target, targetSessionDir, error);
    }
  }

  private resolvePromotedProfile(
    catalog: ISessionAgentProfileCatalog,
    requested: string | undefined,
    sourceProfileName: string | undefined,
  ): AgentProfile {
    if (requested !== undefined) {
      const profile = catalog.get(requested);
      if (profile === undefined) {
        throw new Error2(ErrorCodes.PROFILE_UNKNOWN, `Agent profile "${requested}" is unavailable or disabled. Choose an enabled main-agent profile.`);
      }
      if (profile.main !== true) {
        throw new Error2(ErrorCodes.REQUEST_INVALID, `Agent profile "${profile.name}" is not a main-agent profile. Choose an enabled main-agent profile.`);
      }
      return profile;
    }
    const sourceProfile = sourceProfileName === undefined ? undefined : catalog.get(sourceProfileName);
    if (sourceProfile?.main === true) return sourceProfile;
    const fallback = catalog.get(DEFAULT_AGENT_PROFILE_NAME);
    if (fallback?.main === true) return fallback;
    const defaultProfile = catalog.getDefault();
    if (defaultProfile.main === true) return defaultProfile;
    const main = catalog.list().find((candidate) => candidate.main === true);
    if (main !== undefined) return main;
    throw new Error2(ErrorCodes.PROFILE_UNKNOWN, 'No enabled main-agent profile is available for the promoted thread.');
  }

  private async resolvePromotedPersona(personaId: string | undefined): Promise<PersonaSnapshot | undefined> {
    if (personaId === undefined || typeof this.instantiation.invokeFunction !== 'function') return undefined;
    let store: IPersonaStore | undefined;
    try {
      store = this.instantiation.invokeFunction((accessor) => accessor.get(IPersonaStore));
    } catch {
      return undefined;
    }
    return store.get(personaId);
  }

  private async markSessionStaging(targetScope: string, signal?: AbortSignal): Promise<void> {
    if (typeof this.storage.write !== 'function') return;
    await this.storage.write(targetScope, SESSION_STAGING_MARKER_KEY, STAGING_MARKER_BYTES, { atomic: false, signal });
  }

  private async clearSessionStaging(targetScope: string): Promise<void> {
    if (typeof this.storage.delete !== 'function') return;
    try {
      await this.storage.delete(targetScope, SESSION_STAGING_MARKER_KEY);
    } catch (error) {
      if (isStorageError(error, StorageErrors.codes.STORAGE_NOT_FOUND) || isMissingFileError(error)) return;
      throw error;
    }
  }

  private async copyPromotedMedia(
    sourceScope: string,
    targetScope: string,
    fileIds: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<void> {
    if (fileIds.size === 0) return;
    const sourceMedia = `${sourceScope}/${SESSION_MEDIA_DIR}`;
    const targetMedia = `${targetScope}/${SESSION_MEDIA_DIR}`;
    const validIds = [...fileIds].filter((fileId) => isFileId(fileId));
    const keyBatches = await runWithConcurrency(
      validIds,
      COPY_CONCURRENCY,
      async (fileId) => {
        const keys = (await this.storage.list(sourceMedia, fileId)).filter((key) =>
          (key === fileId || key.startsWith(`${fileId}.`)) && !key.includes('.tmp.'));
        return [...keys, `meta/${fileId}.json`];
      },
      signal,
    );
    const allKeys = [...new Set(keyBatches.flat())];
    await runWithConcurrency(
      allKeys,
      COPY_CONCURRENCY,
      async (key) => {
        const data = await this.storage.read(sourceMedia, key);
        if (data !== undefined) await this.storage.write(targetMedia, key, data, { atomic: false, signal });
      },
      signal,
    );
  }

  private async copyPromotedAgentDirs(
    sourceAgentDir: string,
    targetAgentDir: string,
    targetAgentId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    for (const name of ['blobs', 'tool-results']) {
      signal?.throwIfAborted();
      let children: readonly HostDirEntry[];
      try {
        children = await this.hostFs.readdir(join(sourceAgentDir, name));
      } catch (error) {
        if (isMissingFileError(error)) continue;
        throw error;
      }
      await this.hostFs.mkdir(join(targetAgentDir, name), { recursive: true });
      await this.copySessionDirEntries(
        join(sourceAgentDir, name),
        join(targetAgentDir, name),
        children,
        `agents/${targetAgentId}/${name}`,
        signal,
      );
    }
  }

  private async copyPromotedForeignBlobs(
    sourceSessionId: string,
    sourceSessionScope: string,
    targetScope: string,
    foreignBlobs: readonly { readonly targetAgentId: string; readonly agentId: string; readonly hash: string }[],
    signal?: AbortSignal,
  ): Promise<void> {
    if (foreignBlobs.length === 0) return;
    const writtenKeys = new Set<string>();
    await runWithConcurrency(
      foreignBlobs,
      COPY_CONCURRENCY,
      async (blob) => {
        const data = await this.storage.read(`${sourceSessionScope}/agents/${blob.agentId}/blobs`, blob.hash);
        if (data === undefined) {
          throw new Error2(
            ErrorCodes.FS_PATH_NOT_FOUND,
            `Shared blob "${blob.hash}" from agent "${blob.agentId}" is missing; the source thread was not changed.`,
            { details: { sessionId: sourceSessionId, agentId: blob.agentId, hash: blob.hash } },
          );
        }
        const writeKey = `${blob.targetAgentId}\0${blob.hash}`;
        if (writtenKeys.has(writeKey)) return;
        writtenKeys.add(writeKey);
        await this.storage.write(`${targetScope}/agents/${blob.targetAgentId}/blobs`, blob.hash, data, { atomic: false, signal });
      },
      signal,
    );
  }

  private async readPromotedTaskDocuments(
    sourceAgentDir: string,
    ownerAgentId: string,
    descendantIds?: ReadonlySet<string>,
  ): Promise<ReadonlyMap<string, PromotedTaskDocument>> {
    const documents = new Map<string, PromotedTaskDocument>();
    const sourceTasks = join(sourceAgentDir, 'tasks');
    let tasks: readonly HostDirEntry[];
    try {
      tasks = await this.hostFs.readdir(sourceTasks);
    } catch (error) {
      if (isMissingFileError(error)) return documents;
      throw error;
    }
    for (const task of tasks) {
      if (!task.isFile || !task.name.endsWith('.json') || task.name.includes('.tmp')) continue;
      const taskId = task.name.slice(0, -'.json'.length);
      let rawBytes: Uint8Array;
      try {
        rawBytes = await this.hostFs.readBytes(join(sourceTasks, task.name));
      } catch (error) {
        if (isMissingFileError(error)) continue;
        throw error;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder().decode(rawBytes));
      } catch {
        continue;
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const info = parsed as Record<string, unknown>;
      if (info['taskId'] !== taskId || (info['ownerAgentId'] !== undefined && info['ownerAgentId'] !== ownerAgentId)) continue;
      if (descendantIds !== undefined && info['kind'] === 'agent' && typeof info['agentId'] === 'string' && !descendantIds.has(info['agentId'])) continue;
      let output: Uint8Array | undefined;
      try {
        output = await this.hostFs.readBytes(join(sourceTasks, taskId, 'output.log'));
      } catch (error) {
        if (!isMissingFileError(error)) throw error;
      }
      documents.set(taskId, { info, output });
    }
    return documents;
  }

  private async copyPromotedTaskOutputs(
    sourceAgentDir: string,
    targetAgentDir: string,
    tasks: ReadonlyMap<string, PromotedTaskDocument>,
  ): Promise<void> {
    if (tasks.size === 0) return;
    const targetTasksDir = join(targetAgentDir, 'tasks');
    await this.hostFs.mkdir(targetTasksDir, { recursive: true });
    for (const [taskId, task] of tasks) {
      await this.hostFs.writeBytes(join(targetTasksDir, `${taskId}.json`), new TextEncoder().encode(JSON.stringify(task.info)));
      let output = task.output;
      if (output === undefined) {
        try {
          output = await this.hostFs.readBytes(join(sourceAgentDir, 'tasks', taskId, 'output.log'));
        } catch (error) {
          if (!isMissingFileError(error)) throw error;
        }
      }
      if (output !== undefined) {
        const targetTask = join(targetTasksDir, taskId);
        await this.hostFs.mkdir(targetTask, { recursive: true });
        await this.hostFs.writeBytes(join(targetTask, 'output.log'), output);
      }
    }
  }

  private async directoryExists(path: string): Promise<boolean> {
    try {
      await this.hostFs.stat(path);
      return true;
    } catch (error) {
      if (isMissingFileError(error)) return false;
      throw error;
    }
  }

  private async copyAgentWire(args: {
    readonly sourceHandle: ISessionScopeHandle | undefined;
    readonly sourceSessionId: string;
    readonly agentId: string;
    readonly targetSessionId: string;
    readonly records?: readonly WireRecord[];
  }): Promise<void> {
    const records = (args.records ??
      (await this.readSourceWireRecords(args.sourceHandle, args.sourceSessionId, args.agentId)))
      .filter((record) => record.type !== 'cron.add' && record.type !== 'cron.delete' && record.type !== 'cron.cursor');
    if (records.length === 0) {
      records.push(createWireMetadataRecord());
    } else if (records[0]?.type !== 'metadata') {
      records.unshift(createWireMetadataRecord());
    }
    records.push(forkedRecord());

    await this.appendLogStore.rewrite(
      agentScopeOf(sessionScopeOf(this.handlerScope, args.targetSessionId), args.agentId),
      AGENT_WIRE_RECORD_KEY,
      records,
    );
  }

  private async readSourceWireRecords(
    sourceHandle: ISessionScopeHandle | undefined,
    sourceSessionId: string,
    agentId: string,
    repair = true,
  ): Promise<WireRecord[]> {
    if (sourceHandle !== undefined) {
      const agentHandle = sourceHandle.accessor.get(IAgentLifecycleService).get(agentId);
      if (agentHandle !== undefined) {
        await agentHandle.accessor.get(IEventDispatcher).flush();
      }
    }
    const sessionScope = sourceHandle?.accessor.get(ISessionContext).scope() ?? sessionScopeOf(this.handlerScope, sourceSessionId);
    const scope = agentScopeOf(sessionScope, agentId);
    let truncation: AppendLogTruncation | undefined;
    const records = await collect(
      this.appendLogStore.read<WireRecord>(scope, AGENT_WIRE_RECORD_KEY, {
        onTruncate: (info) => {
          truncation = info;
        },
      }),
    );
    if (repair && truncation !== undefined) {
      await repairWireJournal(
        {
          appendLog: this.appendLogStore,
          storage: this.storage,
          log: this.log,
          telemetry: this.telemetry,
        },
        scope,
        AGENT_WIRE_RECORD_KEY,
        records,
        truncation,
      );
    }
    return records;
  }

  private async pruneExternalMaterialForkFiles(targetSessionDir: string): Promise<void> {
    const agentsDir = join(targetSessionDir, 'agents');
    let entries: readonly HostDirEntry[];
    try {
      entries = await this.hostFs.readdir(agentsDir);
    } catch (error) {
      if (isMissingFileError(error)) return;
      throw error;
    }
    await Promise.all(entries
      .filter((entry) => entry.name !== MAIN_AGENT_ID)
      .map((entry) => this.hostFs.remove(join(agentsDir, entry.name))));
    await Promise.all([
      this.hostFs.remove(join(agentsDir, MAIN_AGENT_ID, 'tasks')),
      this.hostFs.remove(join(agentsDir, MAIN_AGENT_ID, 'cron')),
    ]);
  }

  private async pruneTruncatedForkFiles(
    targetSessionDir: string,
    agentIds: readonly string[],
    retainedAgentIds: readonly string[],
  ): Promise<void> {
    const retained = new Set(retainedAgentIds);
    const knownAgentDirs = new Set(agentIds);
    try {
      const copiedEntries = await this.hostFs.readdir(join(targetSessionDir, 'agents'));
      for (const entry of copiedEntries) knownAgentDirs.add(entry.name);
    } catch (error) {
      if (!isMissingFileError(error)) throw error;
    }
    const removals: Promise<void>[] = [];
    for (const agentId of knownAgentDirs) {
      if (retained.has(agentId)) continue;
      removals.push(this.hostFs.remove(join(targetSessionDir, 'agents', agentId)));
    }
    for (const agentId of retainedAgentIds) {
      const agentDir = join(targetSessionDir, 'agents', agentId);
      removals.push(this.hostFs.remove(join(agentDir, 'tasks')));
      removals.push(this.hostFs.remove(join(agentDir, 'cron')));
    }
    await Promise.all(removals);
  }

  private async listSourceMediaFileIds(sourceDir: string): Promise<ReadonlySet<string>> {
    const ids = new Set<string>();
    const scanDir = async (dir: string, isMetadata: boolean): Promise<void> => {
      let entries: readonly HostDirEntry[];
      try {
        entries = await this.hostFs.readdir(dir);
      } catch (error) {
        if (isMissingFileError(error)) return;
        throw error;
      }
      for (const entry of entries) {
        if (!entry.isFile) continue;
        const fileId = mediaFileIdFromEntry(entry.name, isMetadata);
        if (fileId !== undefined) ids.add(fileId);
      }
    };
    await Promise.all([
      scanDir(join(sourceDir, 'media'), false),
      scanDir(join(sourceDir, 'media', 'meta'), true),
    ]);
    return ids;
  }

  private async copySessionFiles(
    sourceDir: string,
    targetDir: string,
    signal?: AbortSignal,
    filter?: ForkCopyFilter,
  ): Promise<void> {
    signal?.throwIfAborted();
    let entries: readonly HostDirEntry[];
    try {
      entries = await this.hostFs.readdir(sourceDir);
    } catch (error) {
      if (isMissingFileError(error)) return;
      throw error;
    }
    await this.copySessionDirEntries(sourceDir, targetDir, entries, '', signal, filter);
  }

  private async copySessionDirEntries(
    sourceDir: string,
    targetDir: string,
    entries: readonly HostDirEntry[],
    relBase: string,
    signal?: AbortSignal,
    filter?: ForkCopyFilter,
  ): Promise<void> {
    const targetDirs = new Set<string>();
    const files: { readonly sourcePath: string; readonly targetPath: string }[] = [];
    const stack: {
      readonly src: string;
      readonly dst: string;
      readonly rel: string;
      readonly entries: readonly HostDirEntry[];
    }[] = [{ src: sourceDir, dst: targetDir, rel: relBase, entries }];
    while (stack.length > 0) {
      signal?.throwIfAborted();
      const current = stack.pop()!;
      for (const entry of current.entries) {
        const rel = current.rel === '' ? entry.name : `${current.rel}/${entry.name}`;
        if (
          rel === 'state.json' ||
          rel === SESSION_STAGING_MARKER_KEY ||
          rel === 'logs' ||
          rel === 'external-delegation' ||
          rel === 'upcoming-goals.json' ||
          rel === 'execution-control.json' ||
          entry.name === 'prompt-ingress' ||
          entry.name === 'replay-checkpoints' ||
          entry.name === 'autonomous-receipts-v1' ||
          (/^agents\/[^/]+$/.test(current.rel) && entry.name === 'cron') ||
          entry.name === AGENT_WIRE_RECORD_KEY ||
          entry.name === WIRE_TRANSCRIPT_RECEIPT_KEY
        ) {
          continue;
        }
        if (entry.isSymbolicLink === true) continue;
        if (/^agents\/[^/]+$/.test(current.rel)) {
          const coldLock = `${AGENT_WIRE_RECORD_KEY}.cold.lock`;
          if (entry.isDirectory && entry.name === `${AGENT_WIRE_RECORD_KEY}.readers`) continue;
          if (entry.isFile && (entry.name === coldLock || entry.name.startsWith(`${coldLock}.tmp-`) ||
            entry.name.startsWith(`${coldLock}.watch-`) || entry.name.startsWith(`${coldLock}.bid-`))) continue;
        }
        const sourcePath = join(current.src, entry.name);
        const targetPath = join(current.dst, entry.name);
        if (entry.isDirectory) {
          if (filter !== undefined && !filter.shouldEnterDir(rel)) continue;
          let children: readonly HostDirEntry[];
          try {
            children = await this.hostFs.readdir(sourcePath);
          } catch (error) {
            if (isMissingFileError(error)) continue;
            throw error;
          }
          if (filter === undefined) targetDirs.add(targetPath);
          stack.push({ src: sourcePath, dst: targetPath, rel, entries: children });
        } else if (entry.isFile) {
          if (filter !== undefined && !filter.shouldCopyFile(rel)) continue;
          targetDirs.add(current.dst);
          files.push({ sourcePath, targetPath });
        }
      }
    }
    for (const dir of targetDirs) {
      signal?.throwIfAborted();
      await this.hostFs.mkdir(dir, { recursive: true });
    }
    await runWithConcurrency(
      files,
      COPY_CONCURRENCY,
      async ({ sourcePath, targetPath }) => {
        if (typeof this.hostFs.copyFile === 'function') {
          await this.hostFs.copyFile(sourcePath, targetPath);
          return;
        }
        const data = await this.hostFs.readBytes(sourcePath);
        await this.hostFs.writeBytes(targetPath, data);
      },
      signal,
    );
  }

  private async readOrRecoverSessionMeta(sessionId: string, fallbackCwd?: string): Promise<SessionMeta | undefined> {
    const scope = this.sessionScope(sessionId);
    let current: unknown;
    let corrupt = false;
    try {
      current = await this.docs.get<unknown>(scope, 'state.json');
    } catch (error) {
      if (!isStorageError(error, StorageErrors.codes.STORAGE_DECODE_FAILED)) throw error;
      corrupt = true;
    }
    if (!corrupt && current !== undefined) {
      if (current !== null && typeof current === 'object' && !Array.isArray(current)) {
        return current as SessionMeta;
      }
      corrupt = true;
    }
    const wireMtime = await this.storage.mtime(`${scope}/agents/main`, 'wire.jsonl').catch(() => undefined);
    if (!corrupt && wireMtime === undefined) return undefined;
    if (corrupt) {
      const raw = await this.storage.read(scope, 'state.json').catch(() => undefined);
      if (raw !== undefined) {
        await this.storage.write(scope, `state.json.corrupt-${Date.now()}`, raw).catch(() => {});
        await this.storage.delete(scope, 'state.json').catch(() => {});
      }
    }
    if (wireMtime === undefined) return undefined;
    const now = wireMtime > 0 ? wireMtime : Date.now();
    const rebuilt: SessionMeta = {
      id: sessionId,
      version: 2,
      cwd: fallbackCwd ?? this.workspaceContext.cwd,
      createdAt: now,
      updatedAt: now,
      archived: false,
      agents: {
        main: {
          type: 'main',
          createdAt: now,
        },
      },
    };
    await this.docs.set(scope, 'state.json', rebuilt);
    this.log.warn('session lifecycle recovered corrupt or missing state.json from wire.jsonl', { sessionId, scope });
    return rebuilt;
  }

  private async readMetaFromDisk(sessionId: string): Promise<SessionMeta | undefined> {
    return this.readOrRecoverSessionMeta(sessionId);
  }
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of iterable) items.push(item);
  return items;
}

function isMissingFileError(error: unknown): boolean {
  const unwrapped = unwrapErrorCause(error);
  if (unwrapped === null || typeof unwrapped !== 'object') return false;
  const code = (unwrapped as { readonly code?: unknown }).code;
  return code === 'ENOENT';
}

function rewriteSavedEphemeralAgentHomedirs(
  meta: SessionMeta,
  ephemeralDir: string,
  targetDir: string,
): SessionMeta {
  const agents = meta.agents;
  if (agents === undefined) return meta;
  const resolvedEphemeral = resolve(ephemeralDir);
  let changed = false;
  const nextAgents: Record<string, AgentMeta> = {};
  for (const [agentId, agentMeta] of Object.entries(agents)) {
    if (typeof agentMeta.homedir !== 'string' || agentMeta.homedir.length === 0) {
      nextAgents[agentId] = agentMeta;
      continue;
    }
    const rel = relative(resolvedEphemeral, resolve(agentMeta.homedir));
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
      nextAgents[agentId] = {
        ...agentMeta,
        homedir: rel === '' ? targetDir : join(targetDir, rel),
      };
      changed = true;
    } else {
      nextAgents[agentId] = agentMeta;
    }
  }
  return changed ? { ...meta, agents: nextAgents } : meta;
}

function createSessionId(): string {
  return `session_${randomUUID()}`;
}

function forkedRecord(): WireRecord {
  return { type: 'forked', time: Date.now() };
}

function forkCustomMetadata(
  source: Record<string, unknown> | undefined,
  input: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const inherited = stripSessionGroupControls(withoutGoal(source));
  delete inherited[CREATED_BY_SESSION_ID_KEY];
  delete inherited[CREATED_BY_AGENT_ID_KEY];
  const merged = { ...inherited, ...stripSessionGroupControls(withoutGoal(input)) };
  return Object.keys(merged).length === 0 ? undefined : merged;
}

function withoutGoal(value: Record<string, unknown> | undefined): Record<string, unknown> {
  if (value === undefined) return {};
  const { goal: _drop, ...rest } = value as { goal?: unknown; [key: string]: unknown };
  return rest;
}

function hasActiveTurnOnSession(
  sourceHandle: ISessionScopeHandle | undefined,
  externalMaterialOnly: boolean,
): boolean {
  if (sourceHandle === undefined) return false;
  for (const agent of sourceHandle.accessor.get(IAgentLifecycleService).list()) {
    if (externalMaterialOnly && agent.id !== MAIN_AGENT_ID) continue;
    if (agent.accessor.get(IAgentActivityView).state().turn !== undefined) return true;
  }
  return false;
}

function hasUnsettledTaskDocuments(docs: ReadonlyMap<string, PromotedTaskDocument>): boolean {
  for (const doc of docs.values()) {
    const status = doc.info['status'];
    if (typeof status === 'string' && !TERMINAL_STATUSES.has(status as AgentTaskStatus)) {
      return true;
    }
  }
  return false;
}

function hasUnsettledForkRecords(
  recordsByAgent: ReadonlyMap<string, readonly WireRecord[]>,
  throughUserMessage: boolean,
): boolean {
  for (const [agentId, records] of recordsByAgent) {
    const openTaskIds = new Set<string>();
    const openSubagents = new Set<string>();
    const openInteractions = new Set<string>();
    const openPrompts = new Set<string>();
    const openModelSwitches = new Set<string>();
    let lastTurnEnded = -1;
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index]!;
      if (record.type === 'turn.ended') lastTurnEnded = index;
      if (record.type === 'task.started') {
        const info = record['info'];
        const taskId = info !== null && typeof info === 'object' ? (info as Record<string, unknown>)['taskId'] : undefined;
        if (typeof taskId === 'string') openTaskIds.add(taskId);
      } else if (record.type === 'task.terminated') {
        const info = record['info'];
        const taskId = info !== null && typeof info === 'object'
          ? (info as Record<string, unknown>)['taskId']
          : record['taskId'];
        if (typeof taskId === 'string') openTaskIds.delete(taskId);
      } else if (record.type === 'subagent.spawned' || record.type === 'subagent.started' || record.type === 'subagent.suspended') {
        const key = typeof record['taskId'] === 'string' ? record['taskId'] : record['subagentId'];
        if (typeof key === 'string') openSubagents.add(key);
      } else if (record.type === 'subagent.completed' || record.type === 'subagent.failed') {
        const taskId = record['taskId'];
        const subagentId = record['subagentId'];
        if (typeof taskId === 'string') openSubagents.delete(taskId);
        if (typeof subagentId === 'string') openSubagents.delete(subagentId);
      } else if (record.type === 'interaction.request') {
        const id = record['id'];
        if (typeof id === 'string') openInteractions.add(id);
      } else if (record.type === 'interaction.resolved') {
        const id = record['id'];
        if (typeof id === 'string') openInteractions.delete(id);
      } else if (record.type.startsWith('permission.approval.')) {
        return true;
      } else if (record.type === 'prompt.enqueued' || record.type === 'prompt.submitted') {
        const id = typeof record['id'] === 'string' ? record['id'] : record['promptId'];
        if (typeof id === 'string') openPrompts.add(id);
        else return true;
      } else if (record.type === 'prompt.completed' || record.type === 'prompt.aborted' || record.type === 'prompt.outcome_committed') {
        const terminal = record['terminal'];
        const terminalPromptId = terminal !== null && typeof terminal === 'object'
          ? (terminal as Record<string, unknown>)['promptId']
          : undefined;
        const id = typeof record['id'] === 'string'
          ? record['id']
          : typeof record['promptId'] === 'string'
            ? record['promptId']
            : terminalPromptId;
        if (typeof id === 'string') openPrompts.delete(id);
      } else if (record.type === 'prompt.model_switch_queued') {
        const id = record['id'];
        if (typeof id === 'string') openModelSwitches.add(id);
        else return true;
      } else if (record.type === 'prompt.model_switch_status') {
        const id = record['id'];
        const status = record['status'];
        if (typeof id === 'string' && (status === 'completed' || status === 'cancelled' || status === 'failed')) {
          openModelSwitches.delete(id);
        }
      }
    }
    if (
      openTaskIds.size > 0 ||
      openSubagents.size > 0 ||
      openInteractions.size > 0 ||
      openPrompts.size > 0 ||
      openModelSwitches.size > 0
    ) {
      return true;
    }
    const inspectEnd = agentId === MAIN_AGENT_ID && throughUserMessage ? records.length - 1 : records.length;
    let openAfterEnded = false;
    for (let index = Math.max(0, lastTurnEnded + 1); index < inspectEnd; index += 1) {
      const record = records[index]!;
      if (
        record.type === 'branch.base' ||
        record.type === 'context.clear' ||
        (record.type === 'agent.branch_sealed' && record['sealed'] === true)
      ) {
        openAfterEnded = false;
        continue;
      }
      if (
        record.type === 'turn.prompt' ||
        record.type === 'turn.steer' ||
        record.type === 'turn.started' ||
        record.type === 'turn.step.retrying' ||
        record.type === 'turn.step.interrupted' ||
        record.type === 'context.append_loop_event' ||
        record.type.startsWith('prompt.')
      ) {
        openAfterEnded = true;
      }
    }
    if (openAfterEnded) return true;
  }
  return false;
}

function detachForkExecutorSessionRefs(
  records: readonly WireRecord[],
  isAcp: (executorId: string) => boolean,
  throughUserMessage: boolean,
): readonly WireRecord[] {
  const acpPrepared = externalAcpForkRecords(records, isAcp, throughUserMessage);
  return acpPrepared.map((record) => {
    if (record.type !== 'executor.session.updated') return record;
    if (typeof record['executorId'] === 'string' && isAcp(record['executorId'])) return record;
    return {
      ...record,
      sessionRef: { executorId: record['executorId'], version: 1, ref: { copiedIdentity: true } },
      profileDeliveredSessionId: undefined,
      lastCumulativeUsage: undefined,
    };
  });
}

function filterSettledForkRecords(records: readonly WireRecord[]): readonly WireRecord[] {
  return records.flatMap((record) => {
    if (record.type === 'cron.fired') return [record];
    return filterPromotedDescendantRecords([record]);
  });
}

function expandExcludedSubagentIds(
  agents: Readonly<Record<string, AgentMeta>>,
  roots: ReadonlySet<string>,
): ReadonlySet<string> {
  const excluded = new Set<string>(roots);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [agentId, meta] of Object.entries(agents)) {
      if (excluded.has(agentId)) continue;
      const parentId = ownedAgentParentId(meta);
      if (parentId !== undefined && excluded.has(parentId)) {
        excluded.add(agentId);
        grew = true;
      }
    }
  }
  return excluded;
}
