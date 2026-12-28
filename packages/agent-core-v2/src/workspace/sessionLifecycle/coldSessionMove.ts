import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import type { ServicesAccessor } from '#/_base/di/instantiation';
import { ILogService } from '#/_base/log/log';
import { workspaceRootKey } from '#/_base/utils/workdir-slug';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { CRON_SESSION_TAG, isConsumedOneShot, type CronTask } from '#/app/cron/cronTask';
import { ICronTaskPersistence } from '#/app/cron/cronTaskPersistence';
import { IEventService } from '#/app/event/event';
import {
  CHILD_SESSION_KIND_KEY,
  CREATED_BY_SESSION_ID_KEY,
  ISessionIndex,
  ISessionIndexMirror,
  PARENT_SESSION_ID_KEY,
  type SessionSummary,
} from '#/app/sessionIndex/sessionIndex';
import { buildSessionSummary } from '#/app/sessionIndex/sessionIndexSource';
import { ISessionManager } from '#/app/sessionManager/sessionManager';
import { IWorkspaceService } from '#/app/workspace/workspace';
import { Error2, ErrorCodes } from '#/errors';
import { IHostFileSystem } from '#/os/interface/hostFileSystem';
import {
  isFileLockActive,
  promptIngressLockKey,
  SESSION_LOCK_SCOPE,
  sessionLockKey,
} from '#/persistence/backends/node-fs/fileLock';
import { logicalByteSize, readLogicalBytes } from '#/persistence/coldSegmentLog';
import { IAppendLogStore } from '#/persistence/interface/appendLogStore';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import {
  IFileSystemStorageService,
  isStorageError,
  StorageErrors,
  type IStorageLock,
} from '#/persistence/interface/storage';
import { MAIN_AGENT_ID } from '#/session/agentLifecycle/agentLifecycle';
import {
  AGENT_META_OVERLAY_INDEX_KEY,
  mergeAgentMetaOverlay,
  type AgentMetaOverlayIndex,
} from '#/session/sessionMetadata/agentMetaOverlay';
import {
  externalClientMetaOf,
  isDelegationSeatSession,
  type AgentMeta,
  type SessionMeta,
} from '#/session/sessionMetadata/sessionMetadata';
import { SessionMetaUpdated } from '#/session/sessionMetadata/sessionMetaEvents';
import { encodeSessionMeta, normalizeSessionMeta } from '#/session/sessionMetadata/sessionMetadataService';
import { WireError, WireErrors } from '#/wire/errors';
import { WIRE_PROTOCOL_VERSION } from '#/wire/migration/migration';
import { AGENT_WIRE_RECORD_KEY } from '#/wire/record';
import {
  digestWireBytes,
  parseWireTranscriptReceipt,
  WIRE_TRANSCRIPT_RECEIPT_KEY,
  type WireTranscriptReceipt,
} from '#/wire/transcriptReceipt';

import {
  agentScopeOf,
  legacySessionMetaScopeOf,
  SESSION_MOVE_INTENT_SCOPE,
  sessionScopeOf,
  workspacePersistenceScope,
} from './internal/addressing';
import {
  hasOrphanedReadyTempFile,
  inspectAgentsForExternalRoots,
  inspectAgentWireForMove,
  isNotFoundFsError,
  isSafePathSegment,
  isSessionPathWithinSessionsRoot,
  isTailOnlyRuntimeSetBinding,
  listOrphanedReadyTempFiles,
  resolveAndValidateRebasedTargetCwd,
  resolveRegisteredTargetWorkspace,
  resolveSourceWorkspaceRoot,
  rewriteMovedSessionMeta,
  scanPromptIngressPendingWork,
  validateSessionStorageMovePreconditions,
  validateTargetWorkspaceDirectory,
} from './internal/coldSessionMoveChecks';

export { SESSION_MOVE_INTENT_SCOPE };

/** Machine-readable blocker codes reported by cold session move prechecks and errors. */
export type ColdSessionMoveBlockerCode =
  | 'session_not_found'
  | 'session_live'
  | 'session_locked'
  | 'session_ephemeral'
  | 'session_interrupted'
  | 'session_worktree'
  | 'session_non_local'
  | 'session_subagent_workspace_roots'
  | 'session_linked_children'
  | 'session_attached_cron'
  | 'session_pending_interaction'
  | 'session_queued_prompts'
  | 'session_unsettled_work'
  | 'session_unsupported_wire_version'
  | 'target_workspace_not_found'
  | 'target_workspace_invalid'
  | 'target_path_invalid'
  | 'target_same_workspace'
  | 'target_collision'
  | 'move_in_progress';

/** Structured, actionable reason preventing a cold session move. */
export interface ColdSessionMoveBlocker {
  readonly code: ColdSessionMoveBlockerCode;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

/** Input parameters for a cold session move or dry-run eligibility precheck. */
export interface MoveColdSessionRequest {
  readonly targetWorkspaceId?: string;
  readonly targetCwd?: string;
  readonly dryRun?: boolean;
}

/** Outcome returned by a cold session move or dry-run eligibility precheck. */
export interface MoveColdSessionResult {
  readonly sessionId: string;
  readonly moved: boolean;
  readonly dryRun: boolean;
  readonly eligible: boolean;
  readonly sourceWorkspaceId?: string;
  readonly sourceCwd?: string;
  readonly targetWorkspaceId?: string;
  readonly targetCwd?: string;
  readonly blockers: readonly ColdSessionMoveBlocker[];
  readonly summary?: SessionSummary;
}

/** Durable crash-recovery record written before renaming a session directory between workspace buckets. */
export interface SessionMoveIntent {
  readonly version: 1;
  readonly sessionId: string;
  readonly sourceWorkspaceId: string;
  readonly sourceCwd?: string;
  readonly targetWorkspaceId: string;
  readonly targetWorkspaceRoot?: string;
  readonly targetCwd: string;
  readonly startedAt: number;
  readonly phase: 'prepared' | 'moved' | 'rewritten';
}

interface RecoveryServices {
  readonly index: ISessionIndex;
  readonly mirror: ISessionIndexMirror;
  readonly docs: IAtomicDocumentStore;
  readonly storage: IFileSystemStorageService;
  readonly bootstrap: IBootstrapService;
  readonly event: IEventService;
  readonly hostFs: IHostFileSystem;
  readonly manager: ISessionManager;
  readonly appendLog: IAppendLogStore;
  readonly workspaces?: IWorkspaceService;
  readonly log?: ILogService;
}

interface MoveServices extends RecoveryServices {
  readonly workspaces: IWorkspaceService;
  readonly cronPersistence: ICronTaskPersistence;
}

function isUnknownServiceError(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith('[invokeFunction] unknown service');
}

function getOptionalLogService(accessor: ServicesAccessor): ILogService | undefined {
  try {
    return accessor.get(ILogService);
  } catch (error) {
    if (isUnknownServiceError(error)) {
      return undefined;
    }
    throw error;
  }
}

function getOptionalWorkspaceService(accessor: ServicesAccessor): IWorkspaceService | undefined {
  try {
    return accessor.get(IWorkspaceService);
  } catch (error) {
    if (isUnknownServiceError(error)) {
      return undefined;
    }
    throw error;
  }
}

/** Reports whether the current DI container provides all services required to reconcile pending cold session moves. */
export function hasColdMoveRecoveryServices(
  accessor: ServicesAccessor,
  managerOverride?: ISessionManager,
): boolean {
  try {
    const services = getRecoveryServices(accessor, managerOverride);
    return (
      services.index !== undefined &&
      services.mirror !== undefined &&
      services.docs !== undefined &&
      typeof services.docs.get === 'function' &&
      typeof services.docs.list === 'function' &&
      services.storage !== undefined &&
      typeof services.storage.acquireLock === 'function' &&
      services.bootstrap !== undefined &&
      typeof services.bootstrap.scope === 'function' &&
      services.event !== undefined &&
      services.hostFs !== undefined &&
      services.manager !== undefined &&
      services.appendLog !== undefined
    );
  } catch (error) {
    if (isUnknownServiceError(error)) return false;
    throw error;
  }
}

function getRecoveryServices(accessor: ServicesAccessor, managerOverride?: ISessionManager): RecoveryServices {
  return {
    index: accessor.get(ISessionIndex),
    mirror: accessor.get(ISessionIndexMirror),
    docs: accessor.get(IAtomicDocumentStore),
    storage: accessor.get(IFileSystemStorageService),
    bootstrap: accessor.get(IBootstrapService),
    event: accessor.get(IEventService),
    hostFs: accessor.get(IHostFileSystem),
    manager: managerOverride ?? accessor.get(ISessionManager),
    appendLog: accessor.get(IAppendLogStore),
    workspaces: getOptionalWorkspaceService(accessor),
    log: getOptionalLogService(accessor),
  };
}

function getMoveServices(accessor: ServicesAccessor, managerOverride?: ISessionManager): MoveServices {
  return {
    ...getRecoveryServices(accessor, managerOverride),
    workspaces: accessor.get(IWorkspaceService),
    cronPersistence: accessor.get(ICronTaskPersistence),
  };
}

function intentKeyFor(sessionId: string): string {
  return `${sessionId}.json`;
}

function sessionScopeFor(bootstrap: IBootstrapService, workspaceId: string, sessionId: string): string {
  return sessionScopeOf(workspacePersistenceScope(bootstrap.scope('sessions'), workspaceId), sessionId);
}

async function readSessionState(
  docs: IAtomicDocumentStore,
  scope: string,
  options?: { readonly readOnly?: boolean },
): Promise<{
  readonly raw: Record<string, unknown>;
  readonly legacyScope?: string;
  readonly overlayIndex?: AgentMetaOverlayIndex;
  readonly overlayRevision?: number;
} | undefined> {
  const readOptions = options?.readOnly === true ? { recoverMissing: false } : undefined;
  const direct = await docs.get<Record<string, unknown>>(scope, 'state.json', readOptions);
  if (direct !== undefined && typeof direct === 'object' && !Array.isArray(direct)) {
    const merged = await mergeAgentMetaOverlay(
      docs,
      scope,
      direct as Record<string, unknown> & { readonly agents?: Record<string, AgentMeta>; readonly updatedAt?: number },
    );
    return {
      raw: merged.meta,
      overlayIndex: merged.index,
      overlayRevision: merged.revision > 0 ? merged.revision : undefined,
    };
  }
  const legacyScope = legacySessionMetaScopeOf(scope);
  const legacy = await docs.get<Record<string, unknown>>(legacyScope, 'state.json', readOptions);
  if (legacy !== undefined && typeof legacy === 'object' && !Array.isArray(legacy)) {
    return { raw: legacy, legacyScope };
  }
  return undefined;
}

async function sessionScopeExists(
  storage: IFileSystemStorageService,
  docs: IAtomicDocumentStore,
  hostFs: IHostFileSystem,
  homeDir: string,
  scope: string,
  options?: { readonly readOnly?: boolean },
): Promise<boolean> {
  if ((await readSessionState(docs, scope, options)) !== undefined) return true;
  if ((await storage.list(scope)).length > 0) return true;
  try {
    await hostFs.lstat(join(homeDir, scope));
    return true;
  } catch (error) {
    if (isNotFoundFsError(error)) return false;
    throw error;
  }
}

async function findSessionSummaryReadOnly(
  services: MoveServices,
  sessionId: string,
): Promise<{
  readonly summary?: SessionSummary;
  readonly unrecoveredState: boolean;
  readonly lockedWorkspaceId?: string;
  readonly sourceWorkspaceId?: string;
}> {
  const { storage, docs, bootstrap, index } = services;
  if (typeof storage.list !== 'function') {
    return { summary: await index.get(sessionId), unrecoveredState: false };
  }
  const sessionsScope = bootstrap.scope('sessions');
  const workspaceIds = await storage.list(sessionsScope);
  let lockedWorkspaceId: string | undefined;
  for (const wsId of workspaceIds) {
    if (!isSafePathSegment(wsId)) continue;
    const sScope = sessionScopeFor(bootstrap, wsId, sessionId);
    let state: { readonly raw: Record<string, unknown>; readonly legacyScope?: string } | undefined;
    try {
      state = await readSessionState(docs, sScope, { readOnly: true });
    } catch {
      return { unrecoveredState: true, sourceWorkspaceId: wsId };
    }
    if (state !== undefined) {
      const normalized = normalizeSessionMeta(state.raw as unknown as SessionMeta, sessionId);
      const encoded = encodeSessionMeta(normalized);
      return {
        summary: buildSessionSummary({
          ...encoded,
          id: sessionId,
          workspaceId: wsId,
          cwd: normalized.cwd,
        }),
        unrecoveredState: false,
      };
    }
    const [directReady, legacyReady] = await Promise.all([
      hasOrphanedReadyTempFile(storage, sScope, 'state.json'),
      hasOrphanedReadyTempFile(storage, legacySessionMetaScopeOf(sScope), 'state.json'),
    ]);
    if (directReady || legacyReady) {
      return { unrecoveredState: true, sourceWorkspaceId: wsId };
    }
    if (lockedWorkspaceId === undefined) {
      const [sessionLocked, ingressLocked] = await Promise.all([
        probeLockKeyActive(storage, bootstrap.homeDir, sessionLockKey(sScope)),
        probeLockKeyActive(storage, bootstrap.homeDir, promptIngressLockKey(sScope)),
      ]);
      if (sessionLocked || ingressLocked) {
        lockedWorkspaceId = wsId;
      }
    }
  }
  return { unrecoveredState: false, lockedWorkspaceId };
}

function isLinkedChildOfSession(
  candidateId: string,
  rawState: Record<string, unknown>,
  sessionId: string,
): boolean {
  const custom = rawState['custom'];
  if (custom === null || typeof custom !== 'object' || Array.isArray(custom)) return false;
  const link = linkedParentDetails(candidateId, custom as Record<string, unknown>);
  return link !== undefined && (link['parentSessionId'] === sessionId || link['createdBySessionId'] === sessionId);
}

async function inspectOrphanedReadyStateForLink(
  storage: IFileSystemStorageService,
  scope: string,
  candidateId: string,
  sessionId: string,
): Promise<'linked' | 'unlinked' | 'unrecovered'> {
  const readyKeys = await listOrphanedReadyTempFiles(storage, scope, 'state.json');
  if (readyKeys.length === 0) return 'unlinked';
  let sawUnrecovered = false;
  for (const readyKey of readyKeys) {
    let bytes: Uint8Array | undefined;
    try {
      bytes = await storage.read(scope, readyKey, { recoverMissing: false });
    } catch {
      sawUnrecovered = true;
      continue;
    }
    if (bytes === undefined) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      sawUnrecovered = true;
      continue;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      sawUnrecovered = true;
      continue;
    }
    if (isLinkedChildOfSession(candidateId, parsed as Record<string, unknown>, sessionId)) {
      return 'linked';
    }
  }
  return sawUnrecovered ? 'unrecovered' : 'unlinked';
}

async function discoverLinkedChildrenForMove(
  services: MoveServices,
  sessionId: string,
  options: { readonly dryRun: boolean },
): Promise<{
  readonly childSessionIds: readonly string[];
  readonly unrecoveredSessionIds: readonly string[];
}> {
  const { storage, docs, bootstrap, index } = services;
  const childIds = new Set<string>();
  const unrecoveredIds = new Set<string>();
  if (typeof storage.list === 'function') {
    const sessionsScope = bootstrap.scope('sessions');
    const workspaceIds = await storage.list(sessionsScope);
    for (const wsId of workspaceIds) {
      if (!isSafePathSegment(wsId)) continue;
      const wsScope = workspacePersistenceScope(sessionsScope, wsId);
      const sessionIds = await storage.list(wsScope);
      for (const candidateId of sessionIds) {
        if (candidateId === sessionId || !isSafePathSegment(candidateId)) continue;
        const candidateScope = sessionScopeOf(wsScope, candidateId);
        let state: { readonly raw: Record<string, unknown> } | undefined;
        try {
          state = await readSessionState(docs, candidateScope, { readOnly: true });
        } catch {
          unrecoveredIds.add(candidateId);
          continue;
        }
        if (state !== undefined) {
          if (isLinkedChildOfSession(candidateId, state.raw, sessionId)) {
            childIds.add(candidateId);
          }
          continue;
        }
        const directReady = await inspectOrphanedReadyStateForLink(storage, candidateScope, candidateId, sessionId);
        if (directReady === 'linked') {
          childIds.add(candidateId);
          continue;
        }
        const legacyReady = await inspectOrphanedReadyStateForLink(
          storage,
          legacySessionMetaScopeOf(candidateScope),
          candidateId,
          sessionId,
        );
        if (legacyReady === 'linked') {
          childIds.add(candidateId);
        } else if (directReady === 'unrecovered' || legacyReady === 'unrecovered') {
          unrecoveredIds.add(candidateId);
        }
      }
    }
  }
  if (!options.dryRun) {
    if (typeof index.archiveFamily === 'function') {
      const family = await index.archiveFamily(sessionId, []);
      for (const item of family) {
        if (item.id !== sessionId) childIds.add(item.id);
      }
    } else {
      const children = await index.listRecent({ childOf: sessionId, includeArchived: true, limit: 1 });
      for (const item of children.items) {
        if (item.id !== sessionId) childIds.add(item.id);
      }
    }
  }
  return {
    childSessionIds: [...childIds],
    unrecoveredSessionIds: [...unrecoveredIds],
  };
}

const CRON_ORPHAN_READY_PATTERN = /\.json\.tmp\.\d+\.[0-9a-f]+\.ready$/;

async function listCronTasksReadOnly(
  storage: IFileSystemStorageService,
  docs: IAtomicDocumentStore,
  bootstrap: IBootstrapService,
  workspaceId: string,
): Promise<{ readonly tasks: readonly CronTask[]; readonly unrecovered: boolean }> {
  const cronScope = `${bootstrap.scope('cron')}/${workspaceId}`;
  const keys = await storage.list(cronScope);
  const tasks: CronTask[] = [];
  let unrecovered = false;
  for (const key of keys) {
    if (CRON_ORPHAN_READY_PATTERN.test(key)) {
      unrecovered = true;
      continue;
    }
    if (!key.endsWith('.json')) continue;
    try {
      const value = await docs.get<CronTask>(cronScope, key, { recoverMissing: false });
      if (value !== undefined && typeof value === 'object' && value !== null && typeof value.id === 'string') {
        tasks.push(value);
      }
    } catch {
      unrecovered = true;
    }
  }
  return { tasks, unrecovered };
}

function isValidMoveIntent(value: unknown): value is SessionMoveIntent {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (
    record['targetWorkspaceRoot'] !== undefined &&
    (typeof record['targetWorkspaceRoot'] !== 'string' || record['targetWorkspaceRoot'].length === 0)
  ) {
    return false;
  }
  return (
    record['version'] === 1 &&
    typeof record['sessionId'] === 'string' &&
    isSafePathSegment(record['sessionId']) &&
    typeof record['sourceWorkspaceId'] === 'string' &&
    isSafePathSegment(record['sourceWorkspaceId']) &&
    typeof record['targetWorkspaceId'] === 'string' &&
    isSafePathSegment(record['targetWorkspaceId']) &&
    typeof record['targetCwd'] === 'string' &&
    record['targetCwd'].length > 0 &&
    typeof record['startedAt'] === 'number' &&
    (record['phase'] === 'prepared' || record['phase'] === 'moved' || record['phase'] === 'rewritten')
  );
}

async function acquireOrderedLocks(
  storage: IFileSystemStorageService,
  lockKeys: readonly string[],
  owner: Readonly<Record<string, unknown>>,
  waitForMs = 0,
): Promise<readonly IStorageLock[]> {
  const keys = [...new Set(lockKeys)].toSorted();
  const acquired: IStorageLock[] = [];
  const deadline = waitForMs > 0 ? Date.now() + waitForMs : 0;
  try {
    for (const key of keys) {
      const remaining = waitForMs > 0 ? Math.max(0, deadline - Date.now()) : 0;
      acquired.push(
        await storage.acquireLock(SESSION_LOCK_SCOPE, key, {
          waitForMs: remaining,
          owner,
        }),
      );
    }
    return acquired;
  } catch (error) {
    await releaseLocks(acquired);
    throw error;
  }
}

function moveLockKeysFor(sourceScope: string, targetScope?: string): readonly string[] {
  const keys = [sessionLockKey(sourceScope), promptIngressLockKey(sourceScope)];
  if (targetScope !== undefined && targetScope !== sourceScope) {
    keys.push(sessionLockKey(targetScope), promptIngressLockKey(targetScope));
  }
  return keys;
}

async function releaseLocks(locks: readonly IStorageLock[]): Promise<void> {
  for (const lock of [...locks].toReversed()) {
    try {
      await lock.release();
    } catch {}
  }
}

async function probeLockKeyActive(
  storage: IFileSystemStorageService,
  homeDir: string,
  lockKey: string,
): Promise<boolean> {
  if (typeof storage.isLockActive === 'function') {
    return storage.isLockActive(SESSION_LOCK_SCOPE, lockKey);
  }
  return isFileLockActive(join(homeDir, SESSION_LOCK_SCOPE, lockKey));
}

function linkedParentDetails(
  sessionId: string,
  custom: Record<string, unknown> | undefined,
): Readonly<Record<string, string>> | undefined {
  if (custom === undefined) return undefined;
  const details: Record<string, string> = {};
  const parent = custom[PARENT_SESSION_ID_KEY];
  if (typeof parent === 'string' && parent.trim().length > 0 && parent.trim() !== sessionId) {
    details['parentSessionId'] = parent.trim();
  }
  const createdBy = custom[CREATED_BY_SESSION_ID_KEY];
  if (typeof createdBy === 'string' && createdBy.trim().length > 0 && createdBy.trim() !== sessionId) {
    details['createdBySessionId'] = createdBy.trim();
  }
  const childKind = custom[CHILD_SESSION_KIND_KEY];
  if (typeof childKind === 'string' && childKind.trim().length > 0) {
    details['childSessionKind'] = childKind.trim();
  }
  return Object.keys(details).length > 0 ? details : undefined;
}

async function reconcileMovedWireReceipt(
  storage: IFileSystemStorageService,
  targetAgentScope: string,
  targetWorkspaceId: string,
): Promise<void> {
  const previousBytes = await storage.read(targetAgentScope, WIRE_TRANSCRIPT_RECEIPT_KEY);
  if (previousBytes === undefined || previousBytes.byteLength === 0) return;
  let previous: WireTranscriptReceipt | undefined;
  try {
    previous = parseWireTranscriptReceipt(JSON.parse(Buffer.from(previousBytes).toString('utf8')));
  } catch {
    return;
  }
  if (previous === undefined || previous.state !== 'sealed' || !previous.trusted || previous.wire === undefined) {
    return;
  }
  const currentSize = await logicalByteSize(storage, targetAgentScope, AGENT_WIRE_RECORD_KEY);
  if (currentSize === undefined || currentSize <= previous.wire.size) return;

  const tailVerified = await isTailOnlyRuntimeSetBinding(
    storage,
    targetAgentScope,
    previous.wire.size,
    currentSize,
    targetWorkspaceId,
  );
  if (!tailVerified) return;

  if (previous.format === 1 && previous.wire.sha256 !== undefined) {
    const prefixDigest = await digestWireBytes(
      readLogicalBytes(storage, targetAgentScope, AGENT_WIRE_RECORD_KEY, {
        start: 0,
        end: previous.wire.size - 1,
      }),
    );
    if (prefixDigest.size !== previous.wire.size || prefixDigest.sha256 !== previous.wire.sha256) {
      return;
    }
  }

  const nextReceipt: WireTranscriptReceipt = {
    format: 2,
    epoch: randomUUID(),
    state: 'sealed',
    trusted: true,
    wire: { size: currentSize },
  };
  await storage.write(
    targetAgentScope,
    WIRE_TRANSCRIPT_RECEIPT_KEY,
    Buffer.from(JSON.stringify(nextReceipt)),
    { atomic: true },
  );
}

async function finalizeMovedSession(
  services: RecoveryServices,
  intent: SessionMoveIntent,
): Promise<SessionSummary> {
  const { index, mirror, docs, storage, bootstrap, event, appendLog } = services;
  const sourceScope = sessionScopeFor(bootstrap, intent.sourceWorkspaceId, intent.sessionId);
  const targetScope = sessionScopeFor(bootstrap, intent.targetWorkspaceId, intent.sessionId);
  const sourceSessionDir = join(bootstrap.homeDir, sourceScope);
  const targetSessionDir = join(bootstrap.homeDir, targetScope);

  const loaded = await readSessionState(docs, targetScope);
  if (loaded === undefined) {
    throw new Error2(
      ErrorCodes.SESSION_NOT_FOUND,
      `Moved session "${intent.sessionId}" is missing state.json in target workspace "${intent.targetWorkspaceId}".`,
    );
  }

  const rewrittenBase = rewriteMovedSessionMeta(
    loaded.raw,
    sourceSessionDir,
    targetSessionDir,
    intent.targetCwd,
  );
  const rewrittenRaw = loaded.overlayRevision !== undefined
    ? { ...rewrittenBase, agentOverlayCompactedRevision: loaded.overlayRevision }
    : rewrittenBase;
  await docs.set(targetScope, 'state.json', rewrittenRaw, { cooperative: true });
  if (loaded.overlayIndex !== undefined) {
    await docs.delete(targetScope, AGENT_META_OVERLAY_INDEX_KEY).catch(() => {});
    const rowKeys = Object.values(loaded.overlayIndex.entries)
      .filter((entry) => entry.deleted !== true)
      .map((entry) => entry.docKey);
    for (let offset = 0; offset < rowKeys.length; offset += 16) {
      const slice = rowKeys.slice(offset, offset + 16);
      await Promise.all(slice.map((key) => docs.delete(targetScope, key).catch(() => {})));
    }
  }
  if (loaded.legacyScope !== undefined) {
    await docs.delete(loaded.legacyScope, 'state.json');
  }

  const normalized = normalizeSessionMeta(rewrittenRaw as unknown as SessionMeta, intent.sessionId);
  const movedAgentIds = [...new Set([MAIN_AGENT_ID, ...Object.keys(normalized.agents ?? {})])];
  for (const agentId of movedAgentIds) {
    const targetAgentScope = agentScopeOf(targetScope, agentId);
    const inspection = await inspectAgentWireForMove(storage, targetAgentScope);
    if (inspection.wireSize === 0) continue;
    if (inspection.newerProtocolVersion !== undefined) {
      throw new WireError(
        WireErrors.codes.RECORDS_WRITE_FAILED,
        `Refusing to append to wire journal with newer protocol_version ${inspection.newerProtocolVersion} (current: ${WIRE_PROTOCOL_VERSION}); upgrade Kiki before moving`,
        {
          details: {
            scope: targetAgentScope,
            key: AGENT_WIRE_RECORD_KEY,
            wireVersion: inspection.newerProtocolVersion,
            currentVersion: WIRE_PROTOCOL_VERSION,
          },
        },
      );
    }
    if (inspection.unreadableWire) {
      throw new Error2(
        ErrorCodes.SESSION_BUSY,
        `Wire journal for agent "${agentId}" could not be read authoritatively during session move finalization.`,
        { details: { agentId, sessionId: intent.sessionId } },
      );
    }
    const binding = inspection.runtimeBinding;
    if (binding !== undefined && binding.runtimeId === 'local' && binding.workspaceId !== intent.targetWorkspaceId) {
      appendLog.append(targetAgentScope, AGENT_WIRE_RECORD_KEY, {
        type: 'runtime.set_binding',
        time: Date.now(),
        workspaceId: intent.targetWorkspaceId,
        runtimeId: 'local',
      });
      await appendLog.flush(targetAgentScope, AGENT_WIRE_RECORD_KEY);
    }
    await reconcileMovedWireReceipt(storage, targetAgentScope, intent.targetWorkspaceId);
  }

  await docs.set(SESSION_MOVE_INTENT_SCOPE, intentKeyFor(intent.sessionId), {
    ...intent,
    phase: 'rewritten',
  } satisfies SessionMoveIntent);

  const encoded = encodeSessionMeta({ ...normalized, cwd: intent.targetCwd });
  const nextSummary = buildSessionSummary({
    ...encoded,
    id: intent.sessionId,
    workspaceId: intent.targetWorkspaceId,
    cwd: intent.targetCwd,
  });

  await index.remove(intent.sessionId);
  mirror.record(nextSummary);
  await mirror.drain();

  const resolvedTargetWorkspaceRoot =
    intent.targetWorkspaceRoot ?? (await services.workspaces?.findRegisteredById(intent.targetWorkspaceId))?.root;
  appendLog.append('', 'session_index.jsonl', {
    sessionId: intent.sessionId,
    sessionDir: targetSessionDir,
    workDir: intent.targetCwd,
    ...(resolvedTargetWorkspaceRoot !== undefined ? { sourceRoot: resolvedTargetWorkspaceRoot } : {}),
  });
  await appendLog.flush('', 'session_index.jsonl');

  event.publish(new SessionMetaUpdated({ payload: { sessionId: intent.sessionId, agentId: MAIN_AGENT_ID, patch: {} } }));
  await docs.delete(SESSION_MOVE_INTENT_SCOPE, intentKeyFor(intent.sessionId));
  return nextSummary;
}

async function isDisposableEmptyDirectory(
  storage: IFileSystemStorageService,
  docs: IAtomicDocumentStore,
  hostFs: IHostFileSystem,
  dirPath: string,
  scope: string,
): Promise<boolean> {
  if ((await readSessionState(docs, scope)) !== undefined) return false;
  if ((await storage.list(scope)).length > 0) return false;
  let info;
  try {
    info = await hostFs.lstat(dirPath);
  } catch (error) {
    if (isNotFoundFsError(error)) return false;
    throw error;
  }
  if (!info.isDirectory || info.isSymbolicLink === true) return false;
  const entries = await hostFs.readdir(dirPath);
  return entries.length === 0;
}

async function recoverIntentLocked(
  services: RecoveryServices,
  intent: SessionMoveIntent,
): Promise<boolean> {
  const { docs, storage, bootstrap, hostFs, manager } = services;
  if (manager.get(intent.sessionId) !== undefined) return false;
  const sourceScope = sessionScopeFor(bootstrap, intent.sourceWorkspaceId, intent.sessionId);
  const targetScope = sessionScopeFor(bootstrap, intent.targetWorkspaceId, intent.sessionId);
  const sessionsRoot = join(bootstrap.homeDir, bootstrap.scope('sessions'));
  const sourceDir = join(bootstrap.homeDir, sourceScope);
  const targetDir = join(bootstrap.homeDir, targetScope);

  if (
    !(await isSessionPathWithinSessionsRoot(hostFs, sessionsRoot, sourceDir)) ||
    !(await isSessionPathWithinSessionsRoot(hostFs, sessionsRoot, targetDir))
  ) {
    await docs.delete(SESSION_MOVE_INTENT_SCOPE, intentKeyFor(intent.sessionId));
    return false;
  }

  const [sourceExists, targetExists] = await Promise.all([
    sessionScopeExists(storage, docs, hostFs, bootstrap.homeDir, sourceScope),
    sessionScopeExists(storage, docs, hostFs, bootstrap.homeDir, targetScope),
  ]);

  if (!sourceExists && !targetExists) {
    await docs.delete(SESSION_MOVE_INTENT_SCOPE, intentKeyFor(intent.sessionId));
    return true;
  }

  if (sourceExists && !targetExists) {
    await docs.delete(SESSION_MOVE_INTENT_SCOPE, intentKeyFor(intent.sessionId));
    return true;
  }

  if (!sourceExists && targetExists) {
    await finalizeMovedSession(services, intent);
    return true;
  }

  if (
    intent.phase === 'prepared' &&
    (await isDisposableEmptyDirectory(storage, docs, hostFs, targetDir, targetScope))
  ) {
    await hostFs.remove(targetDir);
    await docs.delete(SESSION_MOVE_INTENT_SCOPE, intentKeyFor(intent.sessionId));
    return true;
  }

  throw new Error2(
    ErrorCodes.SESSION_BUSY,
    `Session "${intent.sessionId}" has directories in both source workspace "${intent.sourceWorkspaceId}" and target workspace "${intent.targetWorkspaceId}"; refusing destructive recovery.`,
    {
      details: {
        sessionId: intent.sessionId,
        sourceWorkspaceId: intent.sourceWorkspaceId,
        targetWorkspaceId: intent.targetWorkspaceId,
        phase: intent.phase,
        conflict: 'dual_session_directories',
      },
    },
  );
}

async function recoverColdSessionMoveWithServices(
  services: RecoveryServices,
  sessionId: string,
  waitForMs = 0,
): Promise<boolean> {
  if (!isSafePathSegment(sessionId)) return false;
  const raw = await services.docs.get<unknown>(SESSION_MOVE_INTENT_SCOPE, intentKeyFor(sessionId));
  if (!isValidMoveIntent(raw)) return false;
  const sourceScope = sessionScopeFor(services.bootstrap, raw.sourceWorkspaceId, raw.sessionId);
  const targetScope = sessionScopeFor(services.bootstrap, raw.targetWorkspaceId, raw.sessionId);
  const locks = await acquireOrderedLocks(
    services.storage,
    moveLockKeysFor(sourceScope, targetScope),
    {
      op: 'cold-move-recover',
      sessionId: raw.sessionId,
    },
    waitForMs,
  );
  try {
    const latestRaw = await services.docs.get<unknown>(SESSION_MOVE_INTENT_SCOPE, intentKeyFor(sessionId));
    if (!isValidMoveIntent(latestRaw)) return false;
    return await recoverIntentLocked(services, latestRaw);
  } finally {
    await releaseLocks(locks);
  }
}

/** Reconciles an interrupted cold session move intent when the caller already holds lifecycle serialization for `sessionId`. */
export function recoverColdSessionMoveUnguarded(
  accessor: ServicesAccessor,
  sessionId: string,
  managerOverride?: ISessionManager,
  waitForMs = 0,
): Promise<boolean> {
  if (!isSafePathSegment(sessionId)) return Promise.resolve(false);
  const services = getRecoveryServices(accessor, managerOverride);
  return recoverColdSessionMoveWithServices(services, sessionId, waitForMs);
}

/** Reconciles an interrupted cold session move intent for one session, if present. */
export function recoverColdSessionMove(
  accessor: ServicesAccessor,
  sessionId: string,
  managerOverride?: ISessionManager,
): Promise<boolean> {
  if (!isSafePathSegment(sessionId)) return Promise.resolve(false);
  const services = getRecoveryServices(accessor, managerOverride);
  return services.manager.withLifecycleSerialization(sessionId, () =>
    recoverColdSessionMoveWithServices(services, sessionId),
  );
}

/** Reconciles all pending cold session move intents left behind by an earlier crash or restart. */
export function recoverPendingColdSessionMoves(
  accessor: ServicesAccessor,
  managerOverride?: ISessionManager,
): Promise<number> {
  const services = getRecoveryServices(accessor, managerOverride);
  return (async () => {
    const keys = await services.docs.list(SESSION_MOVE_INTENT_SCOPE);
    const intentKeys = keys.filter((key) => key.endsWith('.json'));
    if (intentKeys.length === 0) return 0;
    let recovered = 0;
    for (const key of intentKeys) {
      const sessionId = key.slice(0, -'.json'.length);
      if (!isSafePathSegment(sessionId)) continue;
      try {
        const didRecover = await services.manager.withLifecycleSerialization(sessionId, () =>
          recoverColdSessionMoveWithServices(services, sessionId),
        );
        if (didRecover) recovered += 1;
      } catch (error) {
        if (isStorageError(error, StorageErrors.codes.STORAGE_LOCKED)) {
          services.log?.warn('skipping locked cold session move intent during startup recovery', {
            sessionId,
          });
          continue;
        }
        services.log?.warn('cold session move startup recovery failed for session', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return recovered;
  })();
}

function errorForBlockers(blockers: readonly ColdSessionMoveBlocker[]): Error2 {
  const first = blockers[0]!;
  const details = { blockers };
  switch (first.code) {
    case 'session_not_found':
      return new Error2(ErrorCodes.SESSION_NOT_FOUND, first.message, { details });
    case 'session_locked':
      return new Error2(StorageErrors.codes.STORAGE_LOCKED, first.message, { details });
    case 'session_live':
    case 'session_interrupted':
    case 'session_pending_interaction':
    case 'session_queued_prompts':
    case 'session_unsettled_work':
    case 'move_in_progress':
      return new Error2(ErrorCodes.SESSION_BUSY, first.message, { details });
    case 'target_workspace_not_found':
      return new Error2(ErrorCodes.WORKSPACE_NOT_FOUND, first.message, { details });
    case 'target_workspace_invalid':
      return new Error2(ErrorCodes.FS_PATH_NOT_FOUND, first.message, { details });
    case 'session_ephemeral':
    case 'session_worktree':
    case 'session_non_local':
    case 'session_subagent_workspace_roots':
    case 'session_linked_children':
    case 'session_attached_cron':
    case 'session_unsupported_wire_version':
    case 'target_path_invalid':
    case 'target_same_workspace':
    case 'target_collision':
      return new Error2(ErrorCodes.REQUEST_INVALID, first.message, { details });
  }
}

/**
 * Cold-moves an unloaded local session directory between registered local workspaces,
 * or runs a non-mutating eligibility precheck when `request.dryRun` is true.
 */
export function moveColdSession(
  accessor: ServicesAccessor,
  sessionId: string,
  request: MoveColdSessionRequest,
  managerOverride?: ISessionManager,
): Promise<MoveColdSessionResult> {
  const dryRun = request.dryRun === true;
  const services = getMoveServices(accessor, managerOverride);

  if (!isSafePathSegment(sessionId)) {
    const blocker: ColdSessionMoveBlocker = {
      code: 'target_path_invalid',
      message: 'Session ID contains invalid path characters.',
      details: { sessionId },
    };
    if (dryRun) {
      return Promise.resolve({
        sessionId,
        moved: false,
        dryRun: true,
        eligible: false,
        blockers: [blocker],
      });
    }
    return Promise.reject(errorForBlockers([blocker]));
  }

  return services.manager.withLifecycleSerialization(sessionId, async () => {
    const {
      index,
      docs,
      storage,
      bootstrap,
      hostFs,
      manager,
      workspaces,
      cronPersistence,
    } = services;
    const blockers: ColdSessionMoveBlocker[] = [];

    const readOptions = dryRun ? { recoverMissing: false } : undefined;
    const existingIntentRaw = await docs.get<unknown>(SESSION_MOVE_INTENT_SCOPE, intentKeyFor(sessionId), readOptions);
    if (isValidMoveIntent(existingIntentRaw)) {
      if (dryRun) {
        blockers.push({
          code: 'move_in_progress',
          message: 'A previous move for this session did not finish cleanly; retry the move to recover it first.',
          details: {
            sourceWorkspaceId: existingIntentRaw.sourceWorkspaceId,
            targetWorkspaceId: existingIntentRaw.targetWorkspaceId,
            phase: existingIntentRaw.phase,
          },
        });
      } else {
        try {
          await recoverColdSessionMoveWithServices(services, sessionId);
        } catch (error) {
          if (isStorageError(error, StorageErrors.codes.STORAGE_LOCKED)) {
            throw errorForBlockers([{
              code: 'session_locked',
              message: 'Session is currently locked by another process.',
            }]);
          }
          throw error;
        }
      }
    } else if (dryRun && existingIntentRaw === undefined && (await hasOrphanedReadyTempFile(storage, SESSION_MOVE_INTENT_SCOPE, intentKeyFor(sessionId)))) {
      blockers.push({
        code: 'move_in_progress',
        message: 'A previous move intent has an unrecovered temporary file; retry the move to recover it first.',
      });
    }

    const isEphemeral = manager.isEphemeral(sessionId);
    if (isEphemeral) {
      blockers.push({
        code: 'session_ephemeral',
        message: 'Temporary sessions must be saved before moving to another workspace.',
      });
    }

    const isLive = manager.get(sessionId) !== undefined;
    if (isLive) {
      blockers.push({
        code: 'session_live',
        message: 'Unload or close the session before moving it to another workspace.',
      });
    }

    let summary: SessionSummary | undefined;
    if (dryRun) {
      const lookup = await findSessionSummaryReadOnly(services, sessionId);
      if (lookup.unrecoveredState) {
        blockers.push({
          code: 'session_unsettled_work',
          message: 'Session state has an unrecovered temporary file and must be recovered before moving.',
          details: { reason: 'unrecovered_state_temp_file' },
        });
        return {
          sessionId,
          moved: false,
          dryRun: true,
          eligible: false,
          sourceWorkspaceId: lookup.sourceWorkspaceId,
          blockers,
        };
      }
      if (lookup.summary === undefined && lookup.lockedWorkspaceId !== undefined) {
        blockers.push({
          code: 'session_locked',
          message: 'Session is currently locked by another process.',
        });
        return {
          sessionId,
          moved: false,
          dryRun: true,
          eligible: false,
          sourceWorkspaceId: lookup.lockedWorkspaceId,
          blockers,
        };
      }
      summary = lookup.summary;
    } else {
      summary = await index.get(sessionId);
    }
    if (summary === undefined) {
      if (blockers.length > 0) {
        if (dryRun) {
          return {
            sessionId,
            moved: false,
            dryRun: true,
            eligible: false,
            blockers,
          };
        }
        throw errorForBlockers(blockers);
      }
      throw new Error2(ErrorCodes.SESSION_NOT_FOUND, `Session "${sessionId}" does not exist or has no saved state.`);
    }

    const sourceWorkspaceId = summary.workspaceId;
    const sourceCwd = summary.cwd;
    const sessionsRoot = join(bootstrap.homeDir, bootstrap.scope('sessions'));

    if (sourceWorkspaceId.startsWith('ssh:')) {
      blockers.push({
        code: 'session_non_local',
        message: 'Remote or SSH workspace sessions cannot be cold-moved.',
        details: { sourceWorkspaceId },
      });
    } else if (!isSafePathSegment(sourceWorkspaceId)) {
      blockers.push({
        code: 'target_path_invalid',
        message: 'Source workspace ID contains invalid path characters.',
        details: { sourceWorkspaceId },
      });
    }

    const targetWorkspace = await resolveRegisteredTargetWorkspace(
      workspaces,
      hostFs,
      request,
      blockers,
      dryRun ? { readOnly: true, storage, docs } : undefined,
    );
    const targetWorkspaceId = targetWorkspace?.id;
    const validatedTarget = targetWorkspace === undefined
      ? undefined
      : await validateTargetWorkspaceDirectory(hostFs, targetWorkspace, blockers);

    const sourceScope = isSafePathSegment(sourceWorkspaceId)
      ? sessionScopeFor(bootstrap, sourceWorkspaceId, sessionId)
      : undefined;
    const targetScope = targetWorkspaceId !== undefined && isSafePathSegment(targetWorkspaceId)
      ? sessionScopeFor(bootstrap, targetWorkspaceId, sessionId)
      : undefined;

    const sourceDir = sourceScope === undefined ? undefined : join(bootstrap.homeDir, sourceScope);
    const targetDir = targetScope === undefined ? undefined : join(bootstrap.homeDir, targetScope);

    if (sourceDir !== undefined) {
      if (!(await isSessionPathWithinSessionsRoot(hostFs, sessionsRoot, sourceDir))) {
        blockers.push({
          code: 'target_path_invalid',
          message: 'Source session path resolves outside the Kiki sessions directory.',
        });
      }
    }
    if (targetDir !== undefined) {
      if (!(await isSessionPathWithinSessionsRoot(hostFs, sessionsRoot, targetDir))) {
        blockers.push({
          code: 'target_path_invalid',
          message: 'Target session path resolves outside the Kiki sessions directory.',
        });
      }
    }

    let heldLocks: readonly IStorageLock[] = [];
    if (dryRun) {
      if (sourceScope !== undefined && !isLive) {
        const [sessionLocked, ingressLocked] = await Promise.all([
          probeLockKeyActive(storage, bootstrap.homeDir, sessionLockKey(sourceScope)),
          probeLockKeyActive(storage, bootstrap.homeDir, promptIngressLockKey(sourceScope)),
        ]);
        if (sessionLocked || ingressLocked) {
          blockers.push({
            code: 'session_locked',
            message: 'Session is currently locked by another process.',
          });
        }
      }
      if (targetScope !== undefined && targetScope !== sourceScope) {
        const [targetLocked, targetIngressLocked] = await Promise.all([
          probeLockKeyActive(storage, bootstrap.homeDir, sessionLockKey(targetScope)),
          probeLockKeyActive(storage, bootstrap.homeDir, promptIngressLockKey(targetScope)),
        ]);
        if (targetLocked || targetIngressLocked) {
          blockers.push({
            code: 'session_locked',
            message: 'Target session slot is currently locked by another process.',
          });
        }
      }
    } else if (sourceScope !== undefined && !isLive && blockers.length === 0) {
      try {
        heldLocks = await acquireOrderedLocks(storage, moveLockKeysFor(sourceScope, targetScope), {
          op: 'cold-move',
          sessionId,
          sourceWorkspaceId,
          targetWorkspaceId,
        });
      } catch (error) {
        if (isStorageError(error, StorageErrors.codes.STORAGE_LOCKED)) {
          blockers.push({
            code: 'session_locked',
            message: 'Session is currently locked by another process.',
          });
        } else {
          throw error;
        }
      }
    }

    try {
      if (dryRun && blockers.some((item) => item.code === 'session_locked' || item.code === 'move_in_progress')) {
        return {
          sessionId,
          moved: false,
          dryRun: true,
          eligible: false,
          sourceWorkspaceId,
          sourceCwd,
          targetWorkspaceId,
          targetCwd: validatedTarget?.root,
          blockers,
        };
      }

      if (!dryRun && heldLocks.length > 0) {
        if (manager.get(sessionId) !== undefined) {
          blockers.push({
            code: 'session_live',
            message: 'Unload or close the session before moving it to another workspace.',
          });
        }
        const postLockIntent = await docs.get<unknown>(SESSION_MOVE_INTENT_SCOPE, intentKeyFor(sessionId));
        if (isValidMoveIntent(postLockIntent)) {
          blockers.push({
            code: 'move_in_progress',
            message: 'Another move for this session is already in progress.',
          });
        }
        const latestSummary = await index.get(sessionId);
        if (latestSummary === undefined || latestSummary.workspaceId !== sourceWorkspaceId) {
          throw new Error2(
            ErrorCodes.SESSION_NOT_FOUND,
            `Session "${sessionId}" changed workspace ownership while waiting to move.`,
          );
        }
      }

      const loadedState = sourceScope === undefined
        ? undefined
        : await readSessionState(docs, sourceScope, { readOnly: dryRun });
      if (loadedState === undefined) {
        if (
          dryRun &&
          sourceScope !== undefined &&
          ((await hasOrphanedReadyTempFile(storage, sourceScope, 'state.json')) ||
            (await hasOrphanedReadyTempFile(storage, legacySessionMetaScopeOf(sourceScope), 'state.json')))
        ) {
          blockers.push({
            code: 'session_unsettled_work',
            message: 'Session state has an unrecovered temporary file and must be recovered before moving.',
            details: { reason: 'unrecovered_state_temp_file' },
          });
          return {
            sessionId,
            moved: false,
            dryRun: true,
            eligible: false,
            sourceWorkspaceId,
            sourceCwd,
            targetWorkspaceId,
            targetCwd: validatedTarget?.root,
            blockers,
          };
        }
        throw new Error2(ErrorCodes.SESSION_NOT_FOUND, `Session "${sessionId}" has no saved state.json.`);
      }
      const rawMeta = loadedState.raw as unknown as SessionMeta;
      const effectiveSourceCwd = rawMeta.cwd ?? sourceCwd;
      const sourceWorkspaceRoot = await resolveSourceWorkspaceRoot(
        workspaces,
        storage,
        sourceWorkspaceId,
        effectiveSourceCwd,
        dryRun ? { readOnly: true, docs } : undefined,
      );

      let targetCwd: string | undefined = validatedTarget?.root;
      if (targetWorkspace !== undefined) {
        if (
          sourceWorkspaceId === targetWorkspace.id ||
          (sourceWorkspaceRoot !== undefined &&
            workspaceRootKey(sourceWorkspaceRoot) === workspaceRootKey(targetWorkspace.root))
        ) {
          blockers.push({
            code: 'target_same_workspace',
            message: 'Session already belongs to the selected target workspace.',
            details: { workspaceId: targetWorkspace.id },
          });
        }
        targetCwd = await resolveAndValidateRebasedTargetCwd(
          hostFs,
          sourceWorkspaceRoot,
          effectiveSourceCwd,
          targetWorkspace,
          validatedTarget,
          blockers,
        );
      }

      if (sourceDir !== undefined && targetDir !== undefined && targetDir !== sourceDir) {
        await validateSessionStorageMovePreconditions(hostFs, sourceDir, targetDir, blockers);
      }

      if (
        summary.interruptedWork !== undefined ||
        rawMeta.interruptedWork !== undefined ||
        summary.activeRunBootId !== undefined ||
        rawMeta.activeRunBootId !== undefined ||
        summary.executionPhase === 'running' ||
        summary.executionPhase === 'pausing' ||
        summary.executionPhase === 'paused' ||
        summary.executionPhase === 'resuming' ||
        rawMeta.executionPhase === 'running' ||
        rawMeta.executionPhase === 'pausing' ||
        rawMeta.executionPhase === 'paused' ||
        rawMeta.executionPhase === 'resuming'
      ) {
        blockers.push({
          code: 'session_interrupted',
          message: 'Session has interrupted, paused, or active execution state that must be settled before moving.',
        });
      }

      if (summary.worktree !== undefined || rawMeta.worktree !== undefined) {
        blockers.push({
          code: 'session_worktree',
          message: 'Git worktree sessions cannot be moved to another workspace.',
        });
      }

      if (
        rawMeta.custom?.['local_session'] !== undefined ||
        externalClientMetaOf(rawMeta) !== undefined ||
        isDelegationSeatSession({ id: sessionId, custom: rawMeta.custom }) ||
        (rawMeta.sshHosts !== undefined && Object.keys(rawMeta.sshHosts).length > 0)
      ) {
        blockers.push({
          code: 'session_non_local',
          message: 'Sessions bound to SSH hosts, external clients, imported local executors, or delegation seats cannot be moved.',
        });
      }

      const agentIds = [...new Set([MAIN_AGENT_ID, ...Object.keys(rawMeta.agents ?? {})])];
      if (sourceScope !== undefined) {
        const externalRoots = inspectAgentsForExternalRoots(rawMeta, join(bootstrap.homeDir, sourceScope));
        if (externalRoots.blockedAgents.length > 0) {
          blockers.push({
            code: 'session_subagent_workspace_roots',
            message: 'Session contains agent(s) with explicit workspace roots or external home directories.',
            details: { agentIds: externalRoots.blockedAgents, invalid: externalRoots.invalid },
          });
        }
      }

      const parentLink =
        linkedParentDetails(sessionId, rawMeta.custom) ?? linkedParentDetails(sessionId, summary.custom);
      const linkedDiscovery = await discoverLinkedChildrenForMove(services, sessionId, { dryRun });
      const linkedChildIds = linkedDiscovery.childSessionIds;
      if (parentLink !== undefined || linkedChildIds.length > 0) {
        blockers.push({
          code: 'session_linked_children',
          message:
            parentLink !== undefined && linkedChildIds.length === 0
              ? 'Session is an attached child session; linked sessions cannot be moved independently.'
              : `Session is part of a linked session tree (${linkedChildIds.length} child session(s)); linked sessions are not moved automatically.`,
          details: {
            ...parentLink,
            ...(linkedChildIds.length > 0 ? { childSessionIds: linkedChildIds } : {}),
          },
        });
      }
      if (linkedDiscovery.unrecoveredSessionIds.length > 0) {
        blockers.push({
          code: 'session_unsettled_work',
          message: 'Another session has an unrecovered temporary state file; linked child relationships cannot be verified safely.',
          details: {
            reason: 'unrecovered_linked_session_state',
            sessionIds: linkedDiscovery.unrecoveredSessionIds,
          },
        });
      }

      let cronTasks: readonly CronTask[];
      if (dryRun) {
        const cronRead = await listCronTasksReadOnly(storage, docs, bootstrap, sourceWorkspaceId);
        cronTasks = cronRead.tasks;
        if (cronRead.unrecovered) {
          blockers.push({
            code: 'session_unsettled_work',
            message: 'Workspace cron persistence contains an unrecovered temporary file and cannot be verified read-only.',
            details: { reason: 'unrecovered_cron_temp_file' },
          });
        }
      } else {
        cronTasks = await cronPersistence.list({ workspaceId: sourceWorkspaceId });
      }
      const attachedCron = cronTasks.filter(
        (task) => task.tags?.[CRON_SESSION_TAG] === sessionId && !isConsumedOneShot(task),
      );
      if (attachedCron.length > 0) {
        const scriptBound = attachedCron.some((task) => task.approvedScript !== undefined || task.trigger?.script !== undefined);
        blockers.push({
          code: 'session_attached_cron',
          message: scriptBound
            ? `Session has ${attachedCron.length} attached cron task(s), including script-bound schedules. Remove them before moving.`
            : `Session has ${attachedCron.length} attached cron task(s). Remove them before moving.`,
          details: {
            taskIds: attachedCron.map((task) => task.id),
            scriptBound,
          },
        });
      }

      if (sourceScope !== undefined) {
        const pendingInteractionIds: string[] = [];
        const queuedPromptIds: string[] = [];
        const unsettledWorkReasons: string[] = [];
        let nonLocalReported = blockers.some((item) => item.code === 'session_non_local');
        let newerVersionReported = false;
        for (const agentId of agentIds) {
          const inspection = await inspectAgentWireForMove(storage, agentScopeOf(sourceScope, agentId), {
            readOnly: dryRun,
          });
          if (inspection.newerProtocolVersion !== undefined && !newerVersionReported) {
            newerVersionReported = true;
            blockers.push({
              code: 'session_unsupported_wire_version',
              message: `Agent "${agentId}" wire journal uses newer protocol_version ${inspection.newerProtocolVersion} (current: ${WIRE_PROTOCOL_VERSION}); upgrade Kiki before moving.`,
              details: {
                agentId,
                wireVersion: inspection.newerProtocolVersion,
                currentVersion: WIRE_PROTOCOL_VERSION,
              },
            });
          }
          if (inspection.unreadableWire) {
            unsettledWorkReasons.push(`unreadable_wire:${agentId}`);
          }
          const runtimeId = inspection.runtimeBinding?.runtimeId;
          if (!nonLocalReported && runtimeId !== undefined && runtimeId !== 'local') {
            nonLocalReported = true;
            blockers.push({
              code: 'session_non_local',
              message: `Agent "${agentId}" is bound to non-local runtime "${runtimeId}" and cannot be moved.`,
              details: { agentId, runtimeId },
            });
          }
          pendingInteractionIds.push(...inspection.pendingInteractionIds);
          queuedPromptIds.push(...inspection.queuedPromptIds);
          unsettledWorkReasons.push(...inspection.unsettledWorkReasons);
        }

        const ingressCheck = await scanPromptIngressPendingWork(storage, docs, sourceScope, { readOnly: dryRun });
        queuedPromptIds.push(...ingressCheck.queuedPromptIds);
        if (ingressCheck.activeLocks.length > 0 && !blockers.some((item) => item.code === 'session_locked')) {
          blockers.push({
            code: 'session_locked',
            message: 'Session has an active durable prompt-ingress operation in progress.',
            details: { locks: ingressCheck.activeLocks },
          });
        }

        if (pendingInteractionIds.length > 0) {
          blockers.push({
            code: 'session_pending_interaction',
            message: 'Session has pending interaction(s) awaiting resolution.',
            details: { interactionIds: pendingInteractionIds },
          });
        }
        if (queuedPromptIds.length > 0) {
          blockers.push({
            code: 'session_queued_prompts',
            message: 'Session has durable queued prompt(s) awaiting delivery.',
            details: { promptIds: queuedPromptIds },
          });
        }
        if (unsettledWorkReasons.length > 0) {
          blockers.push({
            code: 'session_unsettled_work',
            message: 'Session has unsettled background tasks, subagents, model switches, or unreadable wire state.',
            details: { reasons: unsettledWorkReasons },
          });
        }
      }

      if (
        targetScope !== undefined &&
        targetScope !== sourceScope &&
        (await sessionScopeExists(storage, docs, hostFs, bootstrap.homeDir, targetScope, { readOnly: dryRun }))
      ) {
        blockers.push({
          code: 'target_collision',
          message: `Target workspace "${targetWorkspaceId}" already contains a session directory for "${sessionId}".`,
          details: { targetWorkspaceId, sessionId },
        });
      }

      if (dryRun) {
        return {
          sessionId,
          moved: false,
          dryRun: true,
          eligible: blockers.length === 0,
          sourceWorkspaceId,
          sourceCwd: effectiveSourceCwd,
          targetWorkspaceId,
          targetCwd,
          blockers,
        };
      }

      if (blockers.length > 0) {
        throw errorForBlockers(blockers);
      }

      if (sourceScope === undefined || targetScope === undefined || targetWorkspaceId === undefined || targetCwd === undefined) {
        throw errorForBlockers([{
          code: 'target_workspace_invalid',
          message: 'Target workspace could not be resolved.',
        }]);
      }

      const intent: SessionMoveIntent = {
        version: 1,
        sessionId,
        sourceWorkspaceId,
        sourceCwd: effectiveSourceCwd,
        targetWorkspaceId,
        targetWorkspaceRoot: targetWorkspace?.root,
        targetCwd,
        startedAt: Date.now(),
        phase: 'prepared',
      };
      await docs.set(SESSION_MOVE_INTENT_SCOPE, intentKeyFor(sessionId), intent);

      try {
        await storage.moveDirectory(sourceScope, targetScope);
      } catch (error) {
        const [targetNowExists, sourceStillExists] = await Promise.all([
          sessionScopeExists(storage, docs, hostFs, bootstrap.homeDir, targetScope),
          sessionScopeExists(storage, docs, hostFs, bootstrap.homeDir, sourceScope),
        ]);
        if (sourceStillExists && !targetNowExists) {
          await docs.delete(SESSION_MOVE_INTENT_SCOPE, intentKeyFor(sessionId));
        }
        throw error;
      }

      await docs.set(SESSION_MOVE_INTENT_SCOPE, intentKeyFor(sessionId), {
        ...intent,
        phase: 'moved',
      } satisfies SessionMoveIntent);

      const movedSummary = await finalizeMovedSession(services, {
        ...intent,
        phase: 'moved',
      });

      return {
        sessionId,
        moved: true,
        dryRun: false,
        eligible: true,
        sourceWorkspaceId,
        sourceCwd: effectiveSourceCwd,
        targetWorkspaceId,
        targetCwd,
        blockers: [],
        summary: movedSummary,
      };
    } finally {
      await releaseLocks(heldLocks);
    }
  });
}
