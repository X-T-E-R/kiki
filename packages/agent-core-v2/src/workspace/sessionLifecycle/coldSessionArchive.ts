
import { dirname, join } from 'node:path';

import type { ServicesAccessor } from '#/_base/di/instantiation';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IEventService } from '#/app/event/event';
import { IRetainedUsageService } from '#/app/retainedUsage/retainedUsage';
import { ISessionManager } from '#/app/sessionManager/sessionManager';
import { ISessionIndex, ISessionIndexMirror, type SessionSummary } from '#/app/sessionIndex/sessionIndex';
import { preserveReservedSessionGroupKeys } from '#/app/sessionIndex/sessionGroup';
import { buildSessionSummary } from '#/app/sessionIndex/sessionIndexSource';
import { detachSessionSharedCasAliases } from '#/app/storageGovernance/storageGovernanceService';
import { IUsageFactStore } from '#/app/usageFacts/usageFactStore';
import { Error2, ErrorCodes, isError2 } from '#/errors';
import { IHostFileSystem } from '#/os/interface/hostFileSystem';
import { SESSION_LOCK_SCOPE, sessionLockKey } from '#/persistence/backends/node-fs/fileLock';
import { IAppendLogStore } from '#/persistence/interface/appendLogStore';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { IFileSystemStorageService, type IStorageLock } from '#/persistence/interface/storage';
import {
  AGENT_META_OVERLAY_INDEX_KEY,
  mergeAgentMetaOverlay,
  type AgentMetaOverlayIndex,
  type BaseSessionMetaWithOverlay,
} from '#/session/sessionMetadata/agentMetaOverlay';
import { FORKED_FROM_KEY, PROMOTED_FROM_KEY, type SessionMeta } from '#/session/sessionMetadata/sessionMetadata';
import { normalizeSessionMeta, encodeSessionMeta, withoutAgentStatistics } from '#/session/sessionMetadata/sessionMetadataService';

import {
  hasAuthoritativeColdSessionBody,
  isPendingSessionMoveIntent,
  legacySessionMetaScopeOf,
  SESSION_MOVE_INTENT_SCOPE,
  SessionOwnershipLostError,
  sessionScopeOf,
  workspacePersistenceScope,
} from './internal/addressing';
import { SessionArchived } from './sessionLifecycleEvents';

async function cleanupCompactedOverlay(
  docs: IAtomicDocumentStore,
  scope: string,
  index: AgentMetaOverlayIndex,
): Promise<void> {
  await docs.delete(scope, AGENT_META_OVERLAY_INDEX_KEY).catch(() => {});
  const rowKeys = Object.values(index.entries)
    .filter((entry) => entry.deleted !== true)
    .map((entry) => entry.docKey);
  for (let offset = 0; offset < rowKeys.length; offset += 16) {
    const slice = rowKeys.slice(offset, offset + 16);
    await Promise.all(slice.map((key) => docs.delete(scope, key).catch(() => {})));
  }
}

export type ColdSessionArchiveOutcome = 'updated' | 'not_found';

function archiveServices(accessor: ServicesAccessor) {
  return {
    index: accessor.get(ISessionIndex),
    docs: accessor.get(IAtomicDocumentStore),
    storage: accessor.get(IFileSystemStorageService),
    bootstrap: accessor.get(IBootstrapService),
    mirror: accessor.get(ISessionIndexMirror),
    event: accessor.get(IEventService),
  };
}

type ArchiveServices = ReturnType<typeof archiveServices>;

function replaceCustomMetadata(
  existing: Record<string, unknown> | undefined,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const custom = preserveReservedSessionGroupKeys(existing, patch);
  for (const key of [PROMOTED_FROM_KEY, FORKED_FROM_KEY, 'goal']) {
    if (!Object.hasOwn(custom, key) && existing !== undefined && Object.hasOwn(existing, key)) {
      custom[key] = existing[key];
    }
  }
  return custom;
}

export async function setColdSessionArchived(
  accessor: ServicesAccessor,
  sessionId: string,
  archived: boolean,
): Promise<ColdSessionArchiveOutcome> {
  const outcome = await setColdArchived(archiveServices(accessor), sessionId, archived);
  return outcome.kind === 'updated' ? 'updated' : 'not_found';
}

export function restoreColdSession(
  accessor: ServicesAccessor,
  sessionId: string,
): Promise<ColdSessionProfileOutcome> {
  return setColdArchived(archiveServices(accessor), sessionId, false);
}

async function withColdSessionLock<T>(
  storage: IFileSystemStorageService | undefined,
  metaScope: string,
  op: string,
  work: () => Promise<T>,
): Promise<T> {
  if (storage === undefined || typeof storage.acquireLock !== 'function') {
    return work();
  }
  const lock: IStorageLock = await storage.acquireLock(SESSION_LOCK_SCOPE, sessionLockKey(metaScope), {
    waitForMs: 0,
    owner: { op },
  });
  try {
    return await work();
  } finally {
    await lock.release();
  }
}

async function setColdArchived(
  { index, docs, storage, bootstrap, mirror, event }: ArchiveServices,
  sessionId: string,
  archived: boolean,
  discovered?: SessionSummary,
): Promise<ColdSessionProfileOutcome> {
  const summary = discovered ?? await index.get(sessionId);
  if (summary === undefined) return { kind: 'not_found' };
  const metaScope = sessionScopeOf(
    workspacePersistenceScope(
      bootstrap.scope('sessions'),
      summary.workspaceId,
    ),
    sessionId,
  );
  return withColdSessionLock(storage, metaScope, archived ? 'cold-archive' : 'cold-restore', async () => {
    const pendingMove = await docs.get<unknown>(SESSION_MOVE_INTENT_SCOPE, `${sessionId}.json`);
    if (isPendingSessionMoveIntent(pendingMove)) {
      throw new Error2(
        ErrorCodes.SESSION_BUSY,
        `Session "${sessionId}" has an unresolved move intent; retry after recovery settles.`,
      );
    }
    const latestSummary = await index.get(sessionId);
    if (latestSummary === undefined || latestSummary.workspaceId !== summary.workspaceId) {
      return { kind: 'not_found' };
    }
    let raw = await docs.get<SessionMeta>(metaScope, 'state.json');
    let legacyMetaScope: string | undefined;
    if (raw === undefined) {
      legacyMetaScope = legacySessionMetaScopeOf(metaScope);
      raw = await docs.get<SessionMeta>(legacyMetaScope, 'state.json');
    }
    if (raw === undefined) return { kind: 'not_found' };
    const merged = legacyMetaScope !== undefined
      ? { meta: raw, index: undefined as AgentMetaOverlayIndex | undefined, revision: 0 }
      : await mergeAgentMetaOverlay(docs, metaScope, raw, storage);
    const persisted = normalizeSessionMeta(merged.meta, sessionId);
    const archivedAt = archived ? persisted.archived ? persisted.archivedAt : Date.now() : undefined;
    const nextMeta: SessionMeta = { ...persisted, archived, archivedAt };
    const cwd = nextMeta.cwd ?? latestSummary.cwd;
    const encodedBase = encodeSessionMeta(nextMeta);
    const encoded = merged.revision > 0
      ? { ...encodedBase, agentOverlayCompactedRevision: Math.max(merged.revision, (encodedBase as BaseSessionMetaWithOverlay).agentOverlayCompactedRevision ?? 0) }
      : encodedBase;
    await docs.set(metaScope, 'state.json', encoded, { cooperative: true });
    if (merged.index !== undefined) {
      await cleanupCompactedOverlay(docs, metaScope, merged.index);
    }
    if (legacyMetaScope !== undefined) await docs.delete(legacyMetaScope, 'state.json');
    mirror.record(
      buildSessionSummary({
        ...encoded,
        id: sessionId,
        workspaceId: summary.workspaceId,
        cwd,
      }),
    );
    if (typeof mirror.drain === 'function') await mirror.drain();
    if (archived && !persisted.archived) {
      event.publish(new SessionArchived({ payload: { sessionId } }));
    }
    return { kind: 'updated', workspaceId: summary.workspaceId, cwd, meta: nextMeta };
  });
}

export async function tryDeleteColdSession(
  accessor: ServicesAccessor,
  summary: SessionSummary,
): Promise<boolean> {
  let bootstrap: IBootstrapService;
  let hostFs: IHostFileSystem;
  let retainedUsage: IRetainedUsageService;
  let appendLogStore: IAppendLogStore;
  let index: ISessionIndex;
  let docs: IAtomicDocumentStore;
  let storage: IFileSystemStorageService | undefined;
  try {
    bootstrap = accessor.get(IBootstrapService);
    hostFs = accessor.get(IHostFileSystem);
    retainedUsage = accessor.get(IRetainedUsageService);
    appendLogStore = accessor.get(IAppendLogStore);
    index = accessor.get(ISessionIndex);
    docs = accessor.get(IAtomicDocumentStore);
    storage = accessor.get(IFileSystemStorageService);
  } catch {
    return false;
  }
  const sessionScope = sessionScopeOf(
    workspacePersistenceScope(bootstrap.scope('sessions'), summary.workspaceId),
    summary.id,
  );
  const sessionDir = join(bootstrap.homeDir, sessionScope);
  return withColdSessionLock(storage, sessionScope, 'cold-delete', async () => {
    const pendingMove = await docs.get<unknown>(SESSION_MOVE_INTENT_SCOPE, `${summary.id}.json`);
    if (isPendingSessionMoveIntent(pendingMove)) {
      throw new Error2(
        ErrorCodes.SESSION_BUSY,
        `Session "${summary.id}" has an unresolved move intent; retry after recovery settles.`,
      );
    }
    const latest = await index.get(summary.id);
    if (latest === undefined || latest.workspaceId !== summary.workspaceId) {
      throw new SessionOwnershipLostError(summary.id, summary.workspaceId);
    }
    const hasBody = await hasAuthoritativeColdSessionBody(storage, docs, sessionScope);
    if (!hasBody) {
      throw new SessionOwnershipLostError(summary.id, summary.workspaceId);
    }
    await retainedUsage.retainDeletedSession(latest);
    await hostFs.remove(sessionDir);
    await index.remove(summary.id);
    appendLogStore.append('', 'session_index.jsonl', { sessionId: summary.id, deleted: true });
    await appendLogStore.flush('', 'session_index.jsonl');
    return true;
  });
}

export interface ColdSessionProfilePatch {
  readonly title?: string;
  readonly private?: boolean;
  readonly metadata?: Record<string, unknown>;
}

export type ColdSessionProfileOutcome =
  | { readonly kind: 'not_found' }
  | { readonly kind: 'updated'; readonly workspaceId: string; readonly cwd?: string; readonly meta: SessionMeta };

export function updateColdSessionProfile(
  accessor: ServicesAccessor,
  sessionId: string,
  patch: ColdSessionProfilePatch,
): Promise<ColdSessionProfileOutcome> {
  const services = archiveServices(accessor);
  const usageFacts = patch.private === undefined ? undefined : accessor.get(IUsageFactStore);
  return applyColdProfilePatch(services, usageFacts, sessionId, patch);
}

async function applyColdProfilePatch(
  { index, docs, storage, bootstrap, mirror }: ArchiveServices,
  usageFacts: IUsageFactStore | undefined,
  sessionId: string,
  patch: ColdSessionProfilePatch,
): Promise<ColdSessionProfileOutcome> {
  const summary = await index.get(sessionId);
  if (summary === undefined) return { kind: 'not_found' };
  const metaScope = sessionScopeOf(
    workspacePersistenceScope(
      bootstrap.scope('sessions'),
      summary.workspaceId,
    ),
    sessionId,
  );
  return withColdSessionLock(storage, metaScope, 'cold-profile-patch', async () => {
    const pendingMove = await docs.get<unknown>(SESSION_MOVE_INTENT_SCOPE, `${sessionId}.json`);
    if (isPendingSessionMoveIntent(pendingMove)) {
      throw new Error2(
        ErrorCodes.SESSION_BUSY,
        `Session "${sessionId}" has an unresolved move intent; retry after recovery settles.`,
      );
    }
    const latestSummary = await index.get(sessionId);
    if (latestSummary === undefined || latestSummary.workspaceId !== summary.workspaceId) {
      return { kind: 'not_found' };
    }
    let raw = await docs.get<SessionMeta>(metaScope, 'state.json');
    let legacyMetaScope: string | undefined;
    if (raw === undefined) {
      legacyMetaScope = legacySessionMetaScopeOf(metaScope);
      raw = await docs.get<SessionMeta>(legacyMetaScope, 'state.json');
    }
    if (raw === undefined) return { kind: 'not_found' };
    const merged = legacyMetaScope !== undefined
      ? { meta: raw, index: undefined as AgentMetaOverlayIndex | undefined, revision: 0 }
      : await mergeAgentMetaOverlay(docs, metaScope, raw, storage);
    const persisted = normalizeSessionMeta(merged.meta, sessionId);
    const hasTitle = typeof patch.title === 'string';
    const hasPrivate = patch.private !== undefined;
    const hasCustom = patch.metadata !== undefined && Object.keys(patch.metadata).length > 0;
    if (!hasTitle && !hasPrivate && !hasCustom && legacyMetaScope === undefined) {
      return { kind: 'updated', workspaceId: summary.workspaceId, cwd: persisted.cwd ?? latestSummary.cwd, meta: persisted };
    }
    const isPrivate = patch.private ?? persisted.private;
    const nextMeta: SessionMeta = {
      ...persisted,
      title: hasTitle ? patch.title : persisted.title,
      titleKind: hasTitle ? 'custom' : persisted.titleKind,
      private: isPrivate,
      agents: isPrivate === true ? withoutAgentStatistics(persisted.agents) : persisted.agents,
      usage: isPrivate === true ? undefined : persisted.usage,
      custom: hasCustom ? replaceCustomMetadata(persisted.custom, patch.metadata) : persisted.custom,
      updatedAt: hasPrivate || hasCustom ? Date.now() : persisted.updatedAt,
    };
    const cwd = nextMeta.cwd ?? latestSummary.cwd;
    if (patch.private === true && usageFacts !== undefined) {
      await usageFacts.setSessionPrivacy(buildSessionSummary({ ...nextMeta, id: sessionId, workspaceId: summary.workspaceId, cwd }));
    }
    const encodedBase = encodeSessionMeta(nextMeta);
    const encoded = merged.revision > 0
      ? { ...encodedBase, agentOverlayCompactedRevision: Math.max(merged.revision, (encodedBase as BaseSessionMetaWithOverlay).agentOverlayCompactedRevision ?? 0) }
      : encodedBase;
    await docs.set(metaScope, 'state.json', encoded, { cooperative: true });
    if (merged.index !== undefined) {
      await cleanupCompactedOverlay(docs, metaScope, merged.index);
    }
    if (patch.private === true) {
      const statePath = storage.pathFor(metaScope, 'state.json');
      if (statePath !== undefined) {
        await detachSessionSharedCasAliases(dirname(statePath));
      }
    }
    if (legacyMetaScope !== undefined) await docs.delete(legacyMetaScope, 'state.json');
    const updatedSummary = buildSessionSummary({ ...encoded, id: sessionId, workspaceId: summary.workspaceId, cwd });
    if (patch.private === false && usageFacts !== undefined) {
      await usageFacts.setSessionPrivacy(updatedSummary);
    }
    mirror.record(updatedSummary);
    if (typeof mirror.drain === 'function') await mirror.drain();
    return { kind: 'updated', workspaceId: summary.workspaceId, cwd, meta: nextMeta };
  });
}

export type SessionArchiveBatchItemOutcome =
  | { id: string; ok: true }
  | { id: string; ok: false; reason: 'not_found' | 'error'; message: string };

export function setSessionArchivedBatch(
  accessor: ServicesAccessor,
  ids: readonly string[],
  archived: boolean,
): Promise<SessionArchiveBatchItemOutcome[]> {
  return setArchivedBatch(archiveServices(accessor), accessor.get(ISessionManager), ids, archived);
}

async function setArchivedBatch(
  services: ArchiveServices,
  manager: ISessionManager,
  ids: readonly string[],
  archived: boolean,
  discovered?: ReadonlyMap<string, SessionSummary>,
): Promise<SessionArchiveBatchItemOutcome[]> {
  const outcomes: (SessionArchiveBatchItemOutcome | undefined)[] = ids.map(() => undefined);
  const applyOne = async (id: string): Promise<SessionArchiveBatchItemOutcome> => {
    try {
      return await manager.withLifecycleSerialization(id, async (unguarded) => {
        const live = manager.get(id);
        if (live !== undefined) {
          if (archived) await unguarded.archive();
          else await unguarded.restore();
          return { id, ok: true };
        }
        const outcome = await setColdArchived(services, id, archived, discovered?.get(id));
        return outcome.kind === 'updated'
          ? { id, ok: true }
          : { id, ok: false, reason: 'not_found', message: `session ${id} does not exist` };
      });
    } catch (error) {
      return {
        id,
        ok: false,
        reason: 'error',
        message: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const BATCH_CONCURRENCY = 8;
  let next = 0;
  const workers = Array.from({ length: Math.min(BATCH_CONCURRENCY, ids.length) }, async () => {
    while (next < ids.length) {
      const index = next++;
      outcomes[index] = await applyOne(ids[index] as string);
    }
  });
  await Promise.all(workers);
  return outcomes as SessionArchiveBatchItemOutcome[];
}

export async function archiveSessionFamily(
  accessor: ServicesAccessor,
  id: string,
  excludedIds: readonly string[] = [],
): Promise<SessionArchiveBatchItemOutcome[]> {
  const services = archiveServices(accessor);
  const manager = accessor.get(ISessionManager);
  let family: readonly SessionSummary[];
  try {
    family = await services.index.archiveFamily(id, excludedIds);
  } catch (error) {
    if (isError2(error) && error.code === ErrorCodes.SESSION_INDEX_BUILDING) {
      return [{ id, ok: false, reason: 'error', message: error.message }];
    }
    throw error;
  }
  if (family.length === 0) return [{ id, ok: false, reason: 'not_found', message: `session ${id} does not exist` }];
  return setArchivedBatch(services, manager, family.map((summary) => summary.id), true, new Map(family.map((summary) => [summary.id, summary])));
}
