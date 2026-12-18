import { join } from 'pathe';

import { Error2, ErrorCodes } from '#/errors';
import type { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import type { IFileSystemStorageService } from '#/persistence/interface/storage';
import { AGENT_WIRE_RECORD_KEY } from '#/wire/record';

export function workspacePersistenceScope(sessionsScope: string, workspaceId: string): string {
  return join(sessionsScope, workspaceId);
}

export function sessionScopeOf(handlerScope: string, sessionId: string): string {
  return `${handlerScope}/${sessionId}`;
}

export function sessionDirOf(homeDir: string, handlerScope: string, sessionId: string): string {
  return join(homeDir, sessionScopeOf(handlerScope, sessionId));
}

export function agentScopeOf(sessionScope: string, agentId: string): string {
  return `${sessionScope}/agents/${agentId}`;
}

export function legacySessionMetaScopeOf(sessionScope: string): string {
  return `${sessionScope}/session-meta`;
}

/** Durable scope storing in-flight cold session move intent records. */
export const SESSION_MOVE_INTENT_SCOPE = 'session-moves';

/** Raised when a cold or materializing session operation observes that the session is no longer owned by the expected workspace. */
export class SessionOwnershipLostError extends Error2 {
  constructor(sessionId: string, workspaceId: string) {
    super(
      ErrorCodes.SESSION_NOT_FOUND,
      `Session "${sessionId}" is no longer owned by workspace "${workspaceId}"`,
      { details: { sessionId, workspaceId } },
    );
    this.name = 'SessionOwnershipLostError';
  }
}

/** Reports whether a document read from `SESSION_MOVE_INTENT_SCOPE` is a pending cold move intent. */
export function isPendingSessionMoveIntent(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    record['version'] === 1 &&
    typeof record['sessionId'] === 'string' &&
    typeof record['sourceWorkspaceId'] === 'string' &&
    typeof record['targetWorkspaceId'] === 'string' &&
    (record['phase'] === 'prepared' || record['phase'] === 'moved' || record['phase'] === 'rewritten')
  );
}

/** Reports whether `sessionScope` still contains an authoritative session body (`state.json`, legacy `session-meta/state.json`, or any agent `wire.jsonl`). */
export async function hasAuthoritativeColdSessionBody(
  storage: IFileSystemStorageService | undefined,
  docs: IAtomicDocumentStore | undefined,
  sessionScope: string,
): Promise<boolean> {
  if (storage !== undefined && typeof storage.size === 'function') {
    if ((await storage.size(sessionScope, 'state.json')) !== undefined) return true;
    if ((await storage.size(legacySessionMetaScopeOf(sessionScope), 'state.json')) !== undefined) return true;
    if (typeof storage.list === 'function') {
      const agents = await storage.list(`${sessionScope}/agents`);
      for (const entry of agents) {
        const agentId = entry.endsWith('/') ? entry.slice(0, -1) : entry;
        if (agentId.length === 0 || agentId.includes('/') || agentId.includes('\\') || agentId === '.' || agentId === '..') {
          continue;
        }
        if ((await storage.size(agentScopeOf(sessionScope, agentId), AGENT_WIRE_RECORD_KEY)) !== undefined) {
          return true;
        }
      }
    }
    return false;
  }
  if (docs === undefined) return false;
  const direct = await docs.get<unknown>(sessionScope, 'state.json', { recoverMissing: false });
  if (direct !== undefined) return true;
  const legacy = await docs.get<unknown>(legacySessionMetaScopeOf(sessionScope), 'state.json', {
    recoverMissing: false,
  });
  return legacy !== undefined;
}
