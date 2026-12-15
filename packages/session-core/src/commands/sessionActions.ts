/**
 * Session actions shared by the sidebar context menu and the session header
 * overflow menu: fork / undo / export / compact. Each one is a real
 * kap-server route — see `packages/protocol/src/rest/session.ts` and
 * kap-server `routes/sessionExport.ts`.
 */

import type { CompactSessionResponse, Session, SessionSeedMode } from '@kiki/protocol';
import { ErrorCode } from '@kiki/protocol/error-codes';

import { translate, type I18nKey, type Locale } from '../i18n/locale';
import { API_CODES, ApiError, isUnconfirmedTransportError } from '../transport';
import { randomUuid } from '../util/randomUuid';

const retainedActionCreationIds = new WeakMap<object, Map<string, string>>();

function acquireActionCreationId(client: object, key: string): string {
  let byKey = retainedActionCreationIds.get(client);
  if (byKey === undefined) {
    byKey = new Map();
    retainedActionCreationIds.set(client, byKey);
  }
  let creationId = byKey.get(key);
  if (creationId === undefined) {
    creationId = randomUuid().toLowerCase();
    byKey.set(key, creationId);
  }
  return creationId;
}

function clearActionCreationId(client: object, key: string, expectedId: string): void {
  const byKey = retainedActionCreationIds.get(client);
  if (byKey === undefined || byKey.get(key) !== expectedId) return;
  byKey.delete(key);
  if (byKey.size === 0) retainedActionCreationIds.delete(client);
}

export function isUncertainCreationError(error: unknown): boolean {
  if (isUnconfirmedTransportError(error)) return true;
  if (error instanceof ApiError) {
    return (
      error.code === API_CODES.TIMEOUT ||
      error.code === ErrorCode.SESSION_CREATE_OUTCOME_UNKNOWN
    );
  }
  return true;
}

/**
 * Runs a session-creating action with a stable retry-idempotent `creation_id`.
 * Retains the ID across unconfirmed transport/timeout errors and rotates it on
 * success or deterministic server-returned failures, comparing the stored ID
 * before clearing so a late completion cannot erase a newer intent's ID.
 */
export async function runWithActionCreationId<T>(
  client: object,
  key: string,
  operation: (creationId: string) => Promise<T>,
  explicitCreationId?: string,
): Promise<T> {
  const creationId = explicitCreationId ?? acquireActionCreationId(client, key);
  try {
    const result = await operation(creationId);
    if (explicitCreationId === undefined) clearActionCreationId(client, key, creationId);
    return result;
  } catch (error) {
    if (explicitCreationId === undefined && !isUncertainCreationError(error)) {
      clearActionCreationId(client, key, creationId);
    }
    throw error;
  }
}

export interface SessionActionClient {
  forkSession(sessionId: string, body: { readonly seed?: SessionSeedMode; readonly creation_id?: string }): Promise<Session>;
  /** Optional: transports without the promote route leave it out and the action stays hidden. */
  promoteAgent?(sessionId: string, agentId: string, body?: { readonly title?: string; readonly profile?: string; readonly creation_id?: string }): Promise<Session>;
  undoSession(sessionId: string, body: { readonly count: number }): Promise<unknown>;
  compactSession(sessionId: string, body: Record<string, never>): Promise<unknown>;
  exportSession(sessionId: string): Promise<{ blob: Blob; filename: string }>;
}

export interface SessionActionHost {
  saveBlob?: (blob: Blob, filename: string) => Promise<boolean>;
}

export interface SessionActionContext {
  client: SessionActionClient;
  host: SessionActionHost;
  refreshSessions: () => void;
  navigate: (path: string) => void;
}

/**
 * Dispatched after an action rewrote a session's history (undo). The open
 * SessionView resyncs its controller so the transcript matches the server.
 */
export const SESSION_REWRITTEN_EVENT = 'kiki:session-rewritten';

export function notifySessionRewritten(sessionId: string): void {
  window.dispatchEvent(new CustomEvent(SESSION_REWRITTEN_EVENT, { detail: { sessionId } }));
}

/** Fork → open the copy. The sidebar list catches up via invalidation. */
export async function forkSession(
  ctx: SessionActionContext,
  session: Session,
  options?: { readonly seed?: SessionSeedMode; readonly creationId?: string },
): Promise<void> {
  const key = JSON.stringify(['fork', session.id, options?.seed ?? null]);
  const fork = await runWithActionCreationId(
    ctx.client,
    key,
    (creationId) => ctx.client.forkSession(
      session.id,
      options?.seed === undefined ? { creation_id: creationId } : { seed: options.seed, creation_id: creationId },
    ),
    options?.creationId,
  );
  ctx.refreshSessions();
  ctx.navigate(`/s/${fork.id}`);
}

/**
 * Open a subagent as its own thread → navigate to it. The source session keeps
 * the subagent and its card; the new thread continues the conversation as main.
 */
export async function promoteAgentToThread(
  ctx: SessionActionContext,
  sessionId: string,
  agentId: string,
  options?: { readonly title?: string; readonly profile?: string; readonly creationId?: string },
): Promise<Session> {
  if (ctx.client.promoteAgent === undefined) throw new Error('promoteAgent is unavailable on this transport');
  const key = JSON.stringify(['promote', sessionId, agentId, options?.title ?? null, options?.profile ?? null]);
  const thread = await runWithActionCreationId(
    ctx.client,
    key,
    (creationId) => ctx.client.promoteAgent!(sessionId, agentId, {
      ...(options?.title === undefined ? {} : { title: options.title }),
      ...(options?.profile === undefined ? {} : { profile: options.profile }),
      creation_id: creationId,
    }),
    options?.creationId,
  );
  ctx.refreshSessions();
  ctx.navigate(`/s/${thread.id}`);
  return thread;
}

/** Undo the last turn (user message + agent reply). Server: 40911 when empty. */
export async function undoLastTurn(ctx: SessionActionContext, session: Session): Promise<void> {
  await ctx.client.undoSession(session.id, { count: 1 });
  ctx.refreshSessions();
  notifySessionRewritten(session.id);
}

/**
 * Compact older context into a summary. The transcript itself is unchanged
 * (compaction is context-level), so no resync is triggered.
 */
export async function compactSessionContext(
  ctx: SessionActionContext,
  session: Session,
): Promise<CompactSessionResponse> {
  const { compactSessionResponseSchema } = await import('@kiki/protocol/rest/session');
  const response = compactSessionResponseSchema.parse(await ctx.client.compactSession(session.id, {}));
  ctx.refreshSessions();
  return response;
}

/**
 * What a manual-compaction receipt means for the user. `duplicate` is the
 * server refusing a second request while one is running or queued; it is not a
 * success. `requested` covers older servers whose receipt carries no status.
 */
export type CompactReceiptOutcome = 'duplicate' | 'queued' | 'running' | 'requested';

export function compactReceiptOutcome(receipt: CompactSessionResponse): CompactReceiptOutcome {
  if (receipt.accepted === false) return 'duplicate';
  return receipt.status ?? 'requested';
}

/**
 * Export the diagnostic archive. The desktop build asks for a destination via
 * the native save dialog and writes through tauri-plugin-fs; the browser build
 * keeps the blob download. Resolves `true` when the archive was saved, `false`
 * when the user cancelled the save dialog.
 */
export async function exportSessionArchive(
  ctx: SessionActionContext,
  session: Session,
): Promise<boolean> {
  const { blob, filename } = await ctx.client.exportSession(session.id);
  if (ctx.host.saveBlob !== undefined) {
    return ctx.host.saveBlob(blob, filename);
  }
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    // Defer revocation so the download stack has materialized the blob.
    setTimeout(() => { URL.revokeObjectURL(url); }, 10_000);
  }
  return true;
}

function errorReason(error: ApiError): string | undefined {
  if (typeof error.details !== 'object' || error.details === null) return undefined;
  const reason = (error.details as { readonly reason?: unknown }).reason;
  return typeof reason === 'string' && reason !== '' ? reason : undefined;
}

function isCleanupBusyError(error: ApiError): boolean {
  return (
    typeof error.details === 'object' &&
    error.details !== null &&
    (error.details as { readonly cleanup?: unknown }).cleanup === true
  );
}

/** True when an error's structured details report a system-paused goal that remains paused. */
export function hasGoalPausedDetail(error: unknown): boolean {
  const details = error instanceof ApiError
    ? error.details
    : typeof error === 'object' && error !== null && 'details' in error
      ? (error as { readonly details?: unknown }).details
      : undefined;
  return (
    typeof details === 'object' &&
    details !== null &&
    (details as { readonly goal_paused?: unknown }).goal_paused === true
  );
}

/** Maps wire error codes to dictionary keys; null when there is no local copy. */
export function sessionActionErrorKey(error: unknown): I18nKey | null {
  if (error instanceof ApiError) {
    const reason = errorReason(error);
    switch (error.code) {
      case API_CODES.SESSION_UNDO_UNAVAILABLE:
        if (reason === 'compaction_boundary') return 'error.undoCompactionBoundary';
        if (reason === 'checkpoint_lost') return 'error.undoCheckpointLost';
        return 'error.nothingToUndo';
      case API_CODES.COMPACTION_UNABLE:
        return 'error.nothingToCompact';
      case API_CODES.SESSION_BUSY:
        if (isCleanupBusyError(error)) return 'error.sessionBusyCleanup';
        if (reason === 'pending_interaction') return 'error.sessionBusyInteraction';
        if (reason === 'compaction') return 'error.sessionBusyCompaction';
        if (reason === 'queued_prompt') return 'error.sessionBusyQueued';
        if (reason === 'background_work') return 'error.sessionBusyBackground';
        return 'error.sessionBusy';
      case API_CODES.MESSAGE_ACTION_UNAVAILABLE:
        if (reason === 'not_latest_user_input') return 'error.messageNotLatestUserInput';
        if (reason === 'not_latest_final_assistant') return 'error.messageNotLatestAssistant';
        if (reason === 'unsupported_origin_or_role') return 'error.messageUnsupportedOrigin';
        if (reason === 'assistant_has_no_completed_user_turn') return 'error.messageNoUserTurn';
        if (reason === 'not_final_assistant_boundary' || reason === 'unsupported_message_boundary') {
          return 'error.messageUnsupportedForkBoundary';
        }
        if (reason === 'target_not_found' || reason?.startsWith('message_not_found_in_session:') === true) {
          return 'error.messageNotFoundInHistory';
        }
        return 'error.messageActionUnavailable';
      case API_CODES.SESSION_CURSOR_MISMATCH:
        return 'error.sessionCursorMismatch';
      default:
        return null;
    }
  }
  return null;
}

/** Maps wire error codes to plain copy; falls back to the envelope message. */
export function sessionActionErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const key = sessionActionErrorKey(error);
    if (key !== null) return translate('en', key);
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

/** Localized detail for an action failure: dictionary copy, else the raw message. */
export function sessionActionErrorText(locale: Locale, error: unknown): string {
  const key = sessionActionErrorKey(error);
  return key === null ? sessionActionErrorMessage(error) : translate(locale, key);
}
