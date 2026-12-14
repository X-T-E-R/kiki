import {
  ErrorCodes,
  IBootstrapService,
  ISessionContext,
  ISessionIndex,
  ISessionManager,
  SessionIndexReconcilePendingError,
  isError2,
  type ISessionScopeHandle,
  type Scope,
  type SessionSummary,
} from '@kiki/agent-core-v2';
import type { SessionMediaFile } from '@kiki/agent-core-v2/agent/media/sessionMediaStore';
import { IBlobStore } from '@kiki/agent-core-v2/persistence/interface/blobStore';
import { agentScopeOf, sessionScopeOf, workspacePersistenceScope } from '@kiki/agent-core-v2/workspace/sessionLifecycle/internal/addressing';
import { parseMediaBlobRef } from '@kiki/transcript';

export function sessionScopeOfLive(
  core: Scope,
  live: ISessionScopeHandle,
  sessionId: string,
): string {
  const context = live.accessor.get(ISessionContext);
  if (typeof context.scope === 'function') return context.scope();
  const root = context.ephemeral === true
    ? workspacePersistenceScope(core.accessor.get(IBootstrapService).scope('ephemeral'), context.workspaceId)
    : workspacePersistenceScope(core.accessor.get(IBootstrapService).scope('sessions'), context.workspaceId);
  return sessionScopeOf(root, sessionId);
}

export async function resolveSessionMediaScope(
  core: Scope,
  sessionId: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  signal?.throwIfAborted();
  const liveScope = (): string | undefined => {
    try {
      const manager = core.accessor?.get(ISessionManager);
      if (manager === undefined || typeof manager.isEphemeral !== 'function') return undefined;
      const live = manager.get(sessionId);
      return live === undefined ? undefined : sessionScopeOfLive(core, live, sessionId);
    } catch {
      return undefined;
    }
  };
  const immediate = liveScope();
  if (immediate !== undefined) return immediate;
  let summary: SessionSummary | undefined;
  try {
    summary = await core.accessor.get(ISessionIndex).get(sessionId, undefined, signal);
  } catch (error) {
    if (
      error instanceof SessionIndexReconcilePendingError ||
      (isError2(error) && error.code === ErrorCodes.SESSION_INDEX_BUILDING)
    ) {
      const fallback = liveScope();
      if (fallback !== undefined) return fallback;
    }
    throw error;
  }
  signal?.throwIfAborted();
  if (summary !== undefined) {
    return sessionScopeOf(
      workspacePersistenceScope(core.accessor.get(IBootstrapService).scope('sessions'), summary.workspaceId),
      summary.id,
    );
  }
  return liveScope();
}

export async function openPersistedToolMedia(
  core: Scope,
  sessionScope: string,
  fileId: string,
): Promise<SessionMediaFile | undefined> {
  const ref = parseMediaBlobRef(fileId);
  if (ref?.kind !== 'agent') return undefined;
  const blobs = core.accessor.get(IBlobStore);
  const scope = `${agentScopeOf(sessionScope, ref.agentId)}/blobs`;
  const bytes = blobs.size === undefined ? await blobs.get(scope, ref.hash) : undefined;
  const size = blobs.size === undefined ? bytes?.byteLength : await blobs.size(scope, ref.hash);
  if (size === undefined) return undefined;
  return {
    name: 'tool-result.bin',
    mediaType: 'application/octet-stream',
    size,
    stream: bytes === undefined
      ? (range) => blobs.getStream(scope, ref.hash, range)
      : async function* (range) { yield range === undefined ? bytes : bytes.subarray(range.start, range.end + 1); },
  };
}
