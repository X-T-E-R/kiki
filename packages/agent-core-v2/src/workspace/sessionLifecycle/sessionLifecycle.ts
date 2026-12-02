import { createDecorator, type ServiceIdentifier } from '#/_base/di/instantiation';
import type { ISessionScopeHandle } from '#/_base/di/scope';
import { type Event, type IWaitUntil } from '#/_base/event';
import type { BindAgentInput } from '#/agent/profile/profile';
import type { SessionWorktree } from '#/app/git/worktreeModel';
import type { SessionSeedCarry, SessionSeedMode } from '#/features/btw/seedBuilder';
import type { McpServerConfig } from '#/mcpCore/config-schema';
import type { UserToolRegistration } from '#/agent/userTool/userTool';

export type SessionCreateSource = 'startup' | 'resume' | 'fork';

export type SessionCloseReason = 'exit' | 'archive';

export interface CreateSessionOptions {
  readonly sessionId?: string;
  readonly workDir: string;
  readonly title?: string;
  readonly initialCustom?: Record<string, unknown>;
  readonly worktree?: SessionWorktree;
  readonly ephemeral?: boolean;
  readonly private?: boolean;
  readonly additionalDirs?: readonly string[];
  readonly delivery?: 'reply' | 'message';
  readonly mainAgentBinding?: BindAgentInput;
  readonly localSession?: import('#/app/agentExecutor/localSessionRef').LocalExecutorSessionSource;
  readonly waitForSessionMs?: number;
  /**
   * Ephemeral per-session MCP servers: connected only for this session,
   * visible only to this session (an entry shadows a workspace server of the
   * same name), never persisted to any MCP config file, and released when
   * the session closes. Not carried over by fork or resume.
   */
  readonly mcpServers?: Readonly<Record<string, McpServerConfig>>;
  /**
   * Subset of `mcpServers` keys that subagents inherit by default.
   * Ephemeral session MCP servers not listed here default to opt-in (`inherit: false`).
   */
  readonly mcpServerInherit?: ReadonlySet<string>;
  /**
   * Session-declared user tools registered on turn 0 without mutating wire history.
   */
  readonly userTools?: readonly UserToolRegistration[];
}

export interface ForkSessionOptions {
  readonly sourceSessionId: string;
  readonly newSessionId?: string;
  readonly private?: boolean;
  readonly title?: string;
  readonly metadata?: Record<string, unknown>;
  readonly groupId?: string;
  /**
   * Zero-based index of the user-visible turn to retain through. When omitted,
   * the complete session is copied (the existing fork behavior).
   */
  readonly turnIndex?: number;
  readonly throughUserMessage?: boolean;
  readonly throughMessageId?: string;
  readonly externalMaterialOnly?: boolean;
  readonly seed?: SessionSeedMode;
  readonly carry?: SessionSeedCarry;
  readonly signal?: AbortSignal;
}

export interface ResumeSessionOptions {
  readonly forExecutionControl?: true;
  readonly priority?: import('#/session/agentLifecycle/restoreTiming').RestorePriority;
  readonly additionalDirs?: readonly string[];
  readonly waitForSessionMs?: number;
  /**
   * Ephemeral per-session MCP servers — the same semantics as
   * `CreateSessionOptions.mcpServers`: a session-owned overlay connected for
   * this session only, never persisted, released when the session closes.
   * Ignored when the session is already live (resume passes through).
   */
  readonly mcpServers?: Readonly<Record<string, McpServerConfig>>;
}

export interface CreateChildSessionOptions {
  readonly sourceSessionId: string;
  readonly newSessionId?: string;
  readonly private?: boolean;
  readonly title?: string;
  readonly metadata?: Record<string, unknown>;
  readonly groupId?: string;
  readonly signal?: AbortSignal;
}

/**
 * Copies a subagent's conversation into a new top-level session whose `main` agent continues it.
 * The source session, its subagent and the subagent's run are left untouched; a running subagent is
 * read up to its last closed step boundary.
 */
export interface PromoteAgentOptions {
  readonly sourceSessionId: string;
  readonly agentId: string;
  readonly newSessionId?: string;
  readonly private?: boolean;
  readonly title?: string;
  /** Main-agent profile for the new thread; defaults to the subagent's profile when it may run as main. */
  readonly profile?: string;
  readonly model?: string;
  readonly thinking?: string;
  readonly metadata?: Record<string, unknown>;
  readonly groupId?: string;
  readonly initialCustom?: Record<string, unknown>;
  readonly signal?: AbortSignal;
}

export interface SessionCreatedEvent {
  readonly sessionId: string;
  readonly handle: ISessionScopeHandle;
  readonly source: SessionCreateSource;
}

export interface SessionClosedEvent {
  readonly sessionId: string;
  readonly reason?: 'exit' | 'evict';
}

export type SessionCleanupReason = 'exit' | 'archive' | 'evict' | 'delete';
export type SessionCleanupCallerOutcome = 'resolved' | 'rejected';
export type SessionCleanupOutcome = 'closed' | 'cleanup_failed';
export type SessionFailureDomain = 'persistence' | 'cleanup';

export interface SessionCleanupReceipt {
  readonly operationId: string;
  readonly sessionId: string;
  readonly reason: SessionCleanupReason;
  readonly callerOutcome: SessionCleanupCallerOutcome;
  readonly terminalOwner: 'session';
  readonly cleanupOutcome: SessionCleanupOutcome;
  readonly resourcesBefore: number;
  readonly resourcesAfter: number;
  readonly failureDomain?: SessionFailureDomain;
  readonly errorCode?: string;
  readonly errorName?: string;
  readonly errorMessage?: string;
  readonly settledAt: number;
}

export interface SessionWillCloseEvent {
  readonly sessionId: string;
  readonly handle: ISessionScopeHandle;
  readonly reason: SessionCloseReason;
}

export interface SessionArchivedEvent {
  readonly sessionId: string;
}

export interface SessionDeletedEvent {
  readonly sessionId: string;
}

export interface SessionForkedEvent {
  readonly sourceSessionId: string;
  readonly sessionId: string;
  readonly handle: ISessionScopeHandle;
}

/**
 * Participation surface of `onWillCreateSession` — the business-lifecycle
 * moment "a session is being created", fired synchronously before the new
 * session's services activate (the `will` half of `onDidCreateSession`;
 * resume and fork are creations too). Workspace-scope participants step
 * into the creation through the session domain's own vocabulary — read the
 * session's seeded facts (`readSeed`), contribute or replace a session seed
 * (`contributeSeed`; a seed already projected by the workspace seed
 * adapters is replaced), and attach teardown work to the session's lifetime
 * (`onSessionDispose` — runs with the session's teardown on every path:
 * close, archive, delete, a failed create, workspace teardown). The event
 * carries only facts the lifecycle itself owns; anything a participant
 * needs beyond them travels as a session-domain seed.
 */
export interface SessionWillCreateEvent {
  readonly sessionId: string;
  readSeed<T>(id: ServiceIdentifier<T>): T;
  contributeSeed<T>(id: ServiceIdentifier<T>, value: T): void;
  onSessionDispose(dispose: () => void | Promise<void>): void;
  onSessionDrain?(revoke: () => void, dispose: () => void | Promise<void>): void;
}

/** Why `unload` kept a session resident. */
export type SessionUnloadRefusal =
  | 'not_live'
  | 'busy'
  | 'pending_interaction'
  | 'agent_prompt'
  | 'agent_loop'
  | 'agent_execution'
  | 'background_tasks'
  | 'live_terminals'
  | 'external_delegation'
  | 'checkpoint_incomplete'
  | 'superseded';

export interface ISessionLifecycleService {
  readonly _serviceBrand: undefined;

  readonly onWillCreateSession: Event<SessionWillCreateEvent>;
  readonly onDidCreateSession: Event<SessionCreatedEvent & IWaitUntil>;
  readonly onWillCloseSession: Event<SessionWillCloseEvent & IWaitUntil>;
  readonly onDidCloseSession: Event<SessionClosedEvent>;
  readonly onDidCleanup?: Event<SessionCleanupReceipt>;
  readonly onDidArchiveSession: Event<SessionArchivedEvent>;
  readonly onDidForkSession: Event<SessionForkedEvent>;
  create(opts: CreateSessionOptions): Promise<ISessionScopeHandle>;
  get(sessionId: string): ISessionScopeHandle | undefined;
  list(): readonly ISessionScopeHandle[];
  resume(sessionId: string, opts?: ResumeSessionOptions): Promise<ISessionScopeHandle | undefined>;
  close(sessionId: string): Promise<void>;
  unload?(sessionId: string, canCommit?: () => boolean, onRefused?: (reason: SessionUnloadRefusal) => void): Promise<boolean>;
  archive(sessionId: string): Promise<void>;
  restore(sessionId: string, opts?: ResumeSessionOptions): Promise<ISessionScopeHandle | undefined>;
  /**
   * Deletes the session. `onRemoved` runs once the session directory is gone, before the
   * remaining bookkeeping, and runs even when that bookkeeping throws: a session that no
   * longer exists on disk must be reported as removed, or per-session data outside the
   * session directory would be orphaned forever.
   */
  delete(sessionId: string, onRemoved?: () => void): Promise<void>;
  fork(opts: ForkSessionOptions): Promise<ISessionScopeHandle>;
  createChild(opts: CreateChildSessionOptions): Promise<ISessionScopeHandle>;
}

export const ISessionLifecycleService: ServiceIdentifier<ISessionLifecycleService> =
  createDecorator<ISessionLifecycleService>('sessionLifecycleService');
