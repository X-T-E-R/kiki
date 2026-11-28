import { createDecorator, type ServiceIdentifier } from '#/_base/di/instantiation';
import type { NegotiatedExecutorCapabilities } from '#/app/agentExecutor/capabilities';
import type { Event } from '#/_base/event';
import type { TokenUsage } from '#/kosong/contract/usage';
import type { SessionWorktree } from '#/app/git/worktreeModel';
import type {
  Page,
  SidebarCompoundPageResult,
  SidebarGroupMembersResult,
  SidebarQueryMemberFilter,
  SidebarResolveUnitsResult,
} from '#/persistence/interface/queryStore';
import type { UsageFactTotals } from '#/agent/usage/usageFact';
import type { SessionExecutionPhase, SessionInterruptedWork } from '#/session/sessionMetadata/sessionMetadata';

export {
  RESERVED_SESSION_GROUP_KEYS,
  SESSION_GROUP_DETACHED_KEY,
  SESSION_GROUP_GENERATION_KEY,
  SESSION_GROUP_ID_KEY,
  SESSION_GROUP_ORIGIN_KEY,
  type SessionGroupOrigin,
} from './sessionGroup';

export const PARENT_SESSION_ID_KEY = 'parent_session_id';

export const CHILD_SESSION_KIND_KEY = 'child_session_kind';

export const CHILD_SESSION_KIND = 'child';

export const CREATED_BY_SESSION_ID_KEY = 'created_by_session_id';
export const CREATED_BY_AGENT_ID_KEY = 'created_by_agent_id';

export interface SessionUsageSummary {
  readonly total: TokenUsage;
  readonly byModel?: Readonly<Record<string, TokenUsage>>;
  readonly wireComplete?: boolean;
  readonly accounting?: UsageFactTotals;
}

export interface SessionSummary {
  readonly id: string;
  readonly personaId?: string;
  readonly workspaceId: string;
  readonly cwd?: string;
  readonly worktree?: SessionWorktree;
  readonly title?: string;
  readonly lastPrompt?: string;
  readonly delivery?: 'reply' | 'message';
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly ownUpdatedAt?: number;
  readonly archived: boolean;
  readonly private?: boolean;
  /** Archive time (epoch ms); absent for sessions archived before the field
   *  existed — callers fall back to `updatedAt` for display. */
  readonly archivedAt?: number;
  readonly executionPhase?: SessionExecutionPhase;
  readonly custom?: Record<string, unknown>;
  readonly lastTurnReason?: 'completed' | 'cancelled' | 'failed';
  readonly interruptedWork?: SessionInterruptedWork;
  readonly activeRunBootId?: string;
  readonly usage?: SessionUsageSummary;
  readonly executorId?: string;
  readonly negotiated?: NegotiatedExecutorCapabilities;
  readonly allowKikiSubagents?: boolean;
  readonly groupId?: string;
  readonly groupDetached?: boolean;
}

export interface SessionListQuery {
  /**
   * Restrict to sessions persisted under any of these workspace ids. A single
   * workspace is `[id]`; callers resolving a legacy split bucket (one
   * directory, several id spellings — see `IWorkspaceAliases.resolveAliasIds`)
   * pass the whole alias set and get one merged listing. Absent lists every
   * bucket.
   */
  readonly workspaceIds?: readonly string[];
  readonly sessionId?: string;
  readonly includeArchived?: boolean;
  readonly limit?: number;
  readonly childOf?: string;
  /** Keyset cursor: the page strictly older than this session id. */
  readonly before?: string;
  readonly beforePosition?: { readonly updatedAt: number; readonly id: string };
  /** Keyset cursor: the page strictly newer than this session id. */
  readonly after?: string;
  readonly signal?: AbortSignal;
}

export interface SidebarUnitListQuery {
  readonly filter: SidebarQueryMemberFilter;
  readonly sort?: 'updated_desc' | 'created_desc' | 'title';
  readonly limit: number;
  readonly memberLimit: number;
  readonly maxRows?: number;
  readonly cursor?: { readonly sortAt: number; readonly sortText?: string; readonly typedUnitId: string };
  readonly explain?: boolean;
  readonly signal?: AbortSignal;
}

export interface SidebarUnitListResult extends SidebarCompoundPageResult<SessionSummary> {
  readonly revision: number;
  readonly generation?: number;
}

export interface SidebarGroupMemberListQuery {
  readonly groupId: string;
  readonly filter: SidebarQueryMemberFilter;
  readonly limit: number;
  readonly cursor?: { readonly ownUpdatedAt: number; readonly id: string };
  readonly signal?: AbortSignal;
}

export interface SidebarGroupMemberListResult extends SidebarGroupMembersResult<SessionSummary> {
  readonly revision: number;
  readonly generation?: number;
}

export interface SidebarUnitResolveQuery {
  readonly sessionIds: readonly string[];
  readonly groupIds: readonly string[];
  readonly filter: SidebarQueryMemberFilter;
  readonly memberLimit: number;
  readonly signal?: AbortSignal;
}

export interface SidebarUnitResolveResult extends SidebarResolveUnitsResult<SessionSummary> {
  readonly revision: number;
  readonly generation?: number;
}

export interface SessionCountQuery {
  readonly workspaceIds?: readonly string[];
  readonly includeArchived?: boolean;
  readonly signal?: AbortSignal;
}

export type SessionIndexState = 'uninitialized' | 'preparing' | 'ready' | 'degraded';

export interface SessionIndexStatus {
  readonly source: 'read-model' | 'authoritative';
  readonly state: SessionIndexState;
  /** Published read-model generation; absent until the first projection. */
  readonly generation?: number;
  /** Why the index last entered `degraded` (authoritative fallback). */
  readonly reason?: string;
  /** How many times the index entered `degraded` in this process. */
  readonly degradedCount: number;
}

export interface ISessionIndex {
  readonly _serviceBrand: undefined;

  /**
   * Open the read model and make it servable: open the query store, create
   * the schema, restore the published generation (running the initial
   * projection when none exists), and start background reconciliation.
   * Single-flight; a no-op when the read-model flag is off.
   */
  prepare(options?: { deadlineMs?: number }): Promise<SessionIndexStatus>;
  readonly onDidChangeStatus: Event<SessionIndexStatus>;
  status(): SessionIndexStatus;
  get(id: string, workspaceId?: string, signal?: AbortSignal): Promise<SessionSummary | undefined>;
  /** Fresh authoritative metadata discovery; exclusions cut whole attached subtrees, never the root. */
  archiveFamily(id: string, excludedIds: readonly string[]): Promise<SessionSummary[]>;
  /** Recency-ordered keyset page over the persisted session set. */
  listRecent(query: SessionListQuery): Promise<Page<SessionSummary>>;
  /** Bounded single-snapshot sidebar unit page with hydrated group members. */
  listSidebarUnits?(query: SidebarUnitListQuery): Promise<SidebarUnitListResult>;
  /** Indexed continuation over eligible members of one session group. */
  listSidebarGroupMembers?(query: SidebarGroupMemberListQuery): Promise<SidebarGroupMemberListResult>;
  /** Single-snapshot batch resolution of session and group units. */
  resolveSidebarUnits?(query: SidebarUnitResolveQuery): Promise<SidebarUnitResolveResult>;
  /** Materialized count over the given workspace-id set. */
  count(query: SessionCountQuery): Promise<number>;
  /**
   * The one write: evict a deleted session's derived/cached state so `get`
   * stops answering for the id — the authoritative record (the session
   * directory) is deleted by the caller (`sessionLifecycle.delete`).
   */
  remove(id: string): Promise<void>;
  /** Force a reconciliation pass against persisted session directories. */
  reconcileNow?(options?: { reuseFingerprints?: boolean }): Promise<void>;
}

export const ISessionIndex: ServiceIdentifier<ISessionIndex> =
  createDecorator<ISessionIndex>('sessionIndex');

export interface SessionIndexMutation {
  readonly id: string;
  readonly workspaceId?: string;
  readonly private?: boolean;
}

export interface ISessionIndexMirror {
  readonly _serviceBrand: undefined;
  readonly onDidChange: Event<SessionIndexMutation>;

  /**
   * Enqueue the latest summary of a session for read-your-writes and eventual
   * read-model mirroring. Synchronous and coalescing (only the newest summary
   * per session is kept); never throws.
   */
  record(summary: SessionSummary): void;
  epoch(): number;
  dirtyEpoch(): number | undefined;
  settleDirty(epoch: number): void;
  flushRevisionCount?(): number;
  resourceExhaustionCooldownUntil?(): number;
  clearResourceExhaustionCooldown?(): void;
  invalidate(id: string): void;
  /** Summaries accepted but not yet flushed (read-your-writes window). */
  pending(): readonly SessionSummary[];
  /** Forget only summaries that are still the exact observed pending versions. */
  acknowledge(summaries: readonly SessionSummary[]): void;
  runExclusive<T>(operation: () => Promise<T>): Promise<T>;
  /**
   * Forget a session on the delete path: drop any queued summary and wait
   * out an in-flight flush that may still carry it, so the caller's
   * follow-up query-store delete is not resurrected by the mirror.
   */
  evict(id: string): Promise<void>;
  /** Flush queued summaries when the read model is enabled. */
  drain(): Promise<void>;
}

export const ISessionIndexMirror: ServiceIdentifier<ISessionIndexMirror> =
  createDecorator<ISessionIndexMirror>('sessionIndexMirror');
