import type { ServicesAccessor } from '#/_base/di/instantiation';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { ISessionIndex, ISessionIndexMirror, type SessionSummary } from '#/app/sessionIndex/sessionIndex';
import {
  SESSION_GROUP_DETACHED_KEY,
  SESSION_GROUP_GENERATION_KEY,
  SESSION_GROUP_ID_KEY,
  SESSION_GROUP_ORIGIN_KEY,
  deriveSessionGroupToken,
  explicitSessionGroupId,
  isSessionGroupDetached,
  parseSessionGroupGeneration,
  resolveHomeGroupOrigin,
} from '#/app/sessionIndex/sessionGroup';
import { buildSessionSummary } from '#/app/sessionIndex/sessionIndexSource';
import { ISessionManager } from '#/app/sessionManager/sessionManager';
import { Error2, ErrorCodes } from '#/errors';
import { SESSION_LOCK_SCOPE, sessionLockKey } from '#/persistence/backends/node-fs/fileLock';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { IFileSystemStorageService, type IStorageLock } from '#/persistence/interface/storage';
import { ISessionMetadata, type SessionMeta } from '#/session/sessionMetadata/sessionMetadata';
import { encodeSessionMeta, normalizeSessionMeta } from '#/session/sessionMetadata/sessionMetadataService';

import {
  isPendingSessionMoveIntent,
  legacySessionMetaScopeOf,
  SESSION_MOVE_INTENT_SCOPE,
  SessionOwnershipLostError,
  sessionScopeOf,
  workspacePersistenceScope,
} from './internal/addressing';

const coldGroupChainsByStorage = new WeakMap<IFileSystemStorageService, Map<string, Promise<void>>>();

async function serializeColdGroupForStorage<T>(
  storage: IFileSystemStorageService | undefined,
  metaScope: string,
  work: () => Promise<T>,
): Promise<T> {
  if (storage === undefined) return work();
  let chains = coldGroupChainsByStorage.get(storage);
  if (chains === undefined) {
    chains = new Map();
    coldGroupChainsByStorage.set(storage, chains);
  }
  const previous = chains.get(metaScope) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  chains.set(metaScope, tail);
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (chains.get(metaScope) === tail) chains.delete(metaScope);
  }
}

async function withColdGroupLock<T>(
  storage: IFileSystemStorageService | undefined,
  metaScope: string,
  op: string,
  sessionId: string,
  work: () => Promise<T>,
): Promise<T> {
  return serializeColdGroupForStorage(storage, metaScope, async () => {
    if (storage === undefined || typeof storage.acquireLock !== 'function') {
      return work();
    }
    const lock: IStorageLock = await storage.acquireLock(SESSION_LOCK_SCOPE, sessionLockKey(metaScope), {
      waitForMs: 0,
      owner: { op, sessionId },
    });
    try {
      return await work();
    } finally {
      await lock.release();
    }
  });
}

async function requireExistingOwnedColdSession(
  docs: IAtomicDocumentStore,
  index: ISessionIndex,
  sessionId: string,
  workspaceId: string,
  metaScope: string,
): Promise<{
  readonly summary: SessionSummary;
  readonly raw: SessionMeta;
  readonly legacyMetaScope?: string;
}> {
  const pendingMove = await docs.get<unknown>(SESSION_MOVE_INTENT_SCOPE, `${sessionId}.json`);
  if (isPendingSessionMoveIntent(pendingMove)) {
    throw new Error2(
      ErrorCodes.SESSION_BUSY,
      `Session "${sessionId}" has an unresolved move intent; retry after recovery settles.`,
    );
  }
  const latestSummary = await index.get(sessionId);
  if (latestSummary === undefined || latestSummary.workspaceId !== workspaceId) {
    throw new SessionOwnershipLostError(sessionId, workspaceId);
  }
  let raw = await docs.get<SessionMeta>(metaScope, 'state.json');
  let legacyMetaScope: string | undefined;
  if (raw === undefined) {
    legacyMetaScope = legacySessionMetaScopeOf(metaScope);
    raw = await docs.get<SessionMeta>(legacyMetaScope, 'state.json');
  }
  if (raw === undefined) {
    throw new SessionOwnershipLostError(sessionId, workspaceId);
  }
  return { summary: latestSummary, raw, legacyMetaScope };
}

export interface EnsuredSessionGroup {
  readonly groupId: string;
  readonly originKey: string;
}

export interface DetachedSessionGroup {
  readonly detached: boolean;
  readonly sessionId: string;
  readonly previousGroupId?: string;
}

function nextEnsuredCustom(
  current: Record<string, unknown>,
  sessionId: string,
  originKey: string,
  indexedGroupId: string | undefined,
): { readonly groupId: string; readonly custom: Record<string, unknown>; readonly changed: boolean } {
  const existing = explicitSessionGroupId(current);
  if (existing !== undefined) {
    return { groupId: existing, custom: current, changed: false };
  }
  if (isSessionGroupDetached(current)) {
    const nextGen = parseSessionGroupGeneration(current) + 1;
    const groupId = deriveSessionGroupToken(originKey, sessionId, nextGen);
    const custom: Record<string, unknown> = { ...current };
    delete custom[SESSION_GROUP_DETACHED_KEY];
    delete custom[SESSION_GROUP_ORIGIN_KEY];
    custom[SESSION_GROUP_ID_KEY] = groupId;
    custom[SESSION_GROUP_GENERATION_KEY] = nextGen;
    return { groupId, custom, changed: true };
  }
  const gen = parseSessionGroupGeneration(current);
  const groupId = indexedGroupId ?? deriveSessionGroupToken(originKey, sessionId, gen);
  const custom: Record<string, unknown> = { ...current, [SESSION_GROUP_ID_KEY]: groupId };
  if (gen > 0) custom[SESSION_GROUP_GENERATION_KEY] = gen;
  return { groupId, custom, changed: true };
}

function nextDetachedCustom(current: Record<string, unknown>): Record<string, unknown> {
  const nextGen = Math.max(1, parseSessionGroupGeneration(current) + 1);
  const custom: Record<string, unknown> = { ...current };
  delete custom[SESSION_GROUP_ID_KEY];
  delete custom[SESSION_GROUP_ORIGIN_KEY];
  custom[SESSION_GROUP_DETACHED_KEY] = true;
  custom[SESSION_GROUP_GENERATION_KEY] = nextGen;
  return custom;
}

export async function ensureSessionGroupUnguarded(
  accessor: ServicesAccessor,
  sessionId: string,
): Promise<EnsuredSessionGroup> {
  const bootstrap = accessor.get(IBootstrapService);
  const storage = accessor.get(IFileSystemStorageService);
  const index = accessor.get(ISessionIndex);
  const manager = accessor.get(ISessionManager);
  const docs = accessor.get(IAtomicDocumentStore);
  const mirror = accessor.get(ISessionIndexMirror);
  const originKey = await resolveHomeGroupOrigin(bootstrap.homeDir, storage);
  const indexedSummary = await index.get(sessionId);
  const live = manager.get(sessionId);
  if (live !== undefined) {
    const metadata = live.accessor.get(ISessionMetadata);
    let resolvedGroupId = '';
    if (metadata.updateCustom !== undefined) {
      await metadata.updateCustom(
        (current) => {
          const decision = nextEnsuredCustom(current, sessionId, originKey, indexedSummary?.groupId);
          resolvedGroupId = decision.groupId;
          return decision.custom;
        },
        { touchUpdatedAt: false, allowReservedGroupWrite: true },
      );
    } else {
      const meta = await metadata.read();
      const decision = nextEnsuredCustom(meta.custom ?? {}, sessionId, originKey, indexedSummary?.groupId);
      resolvedGroupId = decision.groupId;
      if (decision.changed) {
        await metadata.update(
          { custom: decision.custom },
          { touchUpdatedAt: false, allowReservedGroupWrite: true },
        );
      }
    }
    return { groupId: resolvedGroupId, originKey };
  }
  if (indexedSummary === undefined) {
    throw new Error2(ErrorCodes.SESSION_NOT_FOUND, `session ${sessionId} does not exist`);
  }
  const metaScope = sessionScopeOf(
    workspacePersistenceScope(bootstrap.scope('sessions'), indexedSummary.workspaceId),
    sessionId,
  );
  return withColdGroupLock(storage, metaScope, 'cold-group-ensure', sessionId, async () => {
    const { summary, raw, legacyMetaScope } = await requireExistingOwnedColdSession(
      docs,
      index,
      sessionId,
      indexedSummary.workspaceId,
      metaScope,
    );
    const persisted = normalizeSessionMeta(raw, sessionId);
    const decision = nextEnsuredCustom(persisted.custom ?? {}, sessionId, originKey, summary.groupId);
    if (decision.changed || legacyMetaScope !== undefined) {
      const nextMeta: SessionMeta = { ...persisted, custom: decision.custom };
      const encoded = encodeSessionMeta(nextMeta);
      await docs.set(metaScope, 'state.json', encoded, { cooperative: true });
      if (legacyMetaScope !== undefined) await docs.delete(legacyMetaScope, 'state.json');
      mirror.record(buildSessionSummary({
        ...encoded,
        id: sessionId,
        workspaceId: summary.workspaceId,
        cwd: nextMeta.cwd ?? summary.cwd,
      }));
    }
    if (typeof mirror.drain === 'function') await mirror.drain();
    return { groupId: decision.groupId, originKey };
  });
}

export async function detachSessionGroupUnguarded(
  accessor: ServicesAccessor,
  sessionId: string,
): Promise<DetachedSessionGroup> {
  const bootstrap = accessor.get(IBootstrapService);
  const storage = accessor.get(IFileSystemStorageService);
  const index = accessor.get(ISessionIndex);
  const manager = accessor.get(ISessionManager);
  const docs = accessor.get(IAtomicDocumentStore);
  const mirror = accessor.get(ISessionIndexMirror);
  const indexedSummary = await index.get(sessionId);
  const live = manager.get(sessionId);
  if (live !== undefined) {
    const metadata = live.accessor.get(ISessionMetadata);
    let previousGroupId = indexedSummary?.groupId;
    if (metadata.updateCustom !== undefined) {
      await metadata.updateCustom(
        (current) => {
          previousGroupId = explicitSessionGroupId(current) ?? previousGroupId;
          return nextDetachedCustom(current);
        },
        { touchUpdatedAt: false, allowReservedGroupWrite: true },
      );
    } else {
      const meta = await metadata.read();
      const current = meta.custom ?? {};
      previousGroupId = explicitSessionGroupId(current) ?? previousGroupId;
      await metadata.update(
        { custom: nextDetachedCustom(current) },
        { touchUpdatedAt: false, allowReservedGroupWrite: true },
      );
    }
    return { detached: true, sessionId, previousGroupId };
  }
  if (indexedSummary === undefined) {
    throw new Error2(ErrorCodes.SESSION_NOT_FOUND, `session ${sessionId} does not exist`);
  }
  const metaScope = sessionScopeOf(
    workspacePersistenceScope(bootstrap.scope('sessions'), indexedSummary.workspaceId),
    sessionId,
  );
  return withColdGroupLock(storage, metaScope, 'cold-group-detach', sessionId, async () => {
    const { summary, raw, legacyMetaScope } = await requireExistingOwnedColdSession(
      docs,
      index,
      sessionId,
      indexedSummary.workspaceId,
      metaScope,
    );
    const persisted = normalizeSessionMeta(raw, sessionId);
    const current = persisted.custom ?? {};
    const previousGroupId = explicitSessionGroupId(current) ?? summary.groupId;
    const nextMeta: SessionMeta = { ...persisted, custom: nextDetachedCustom(current) };
    const encoded = encodeSessionMeta(nextMeta);
    await docs.set(metaScope, 'state.json', encoded, { cooperative: true });
    if (legacyMetaScope !== undefined) await docs.delete(legacyMetaScope, 'state.json');
    mirror.record(buildSessionSummary({
      ...encoded,
      id: sessionId,
      workspaceId: summary.workspaceId,
      cwd: nextMeta.cwd ?? summary.cwd,
    }));
    if (typeof mirror.drain === 'function') await mirror.drain();
    return { detached: true, sessionId, previousGroupId };
  });
}
