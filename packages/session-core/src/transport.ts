import { ErrorCode } from '@kiki/protocol/error-codes';
import type {
  ApprovalResolveRequest,
  ApprovalResolveResult,
  CancelTaskQuery,
  ConfigResponse,
  CreateSessionBranchRequest,
  CreateSessionBranchResponse,
  CronDeliveryMode,
  DeferredAppendTiming,
  DiscardSessionBranchRequest,
  DiscardSessionBranchResponse,
  FoldSessionBranchRequest,
  FoldSessionBranchResponse,
  MessageActionResponse,
  MessageContent,
  PageResponse,
  PatchConfigRequest,
  PermissionMode,
  PromptAbortResponse,
  PromptItem,
  PromptListResponse,
  TurnAbortResponse,
  PromptMoveRequest,
  PromptMoveResult,
  PromptPlanGate,
  PromptReplaceRequest,
  PromptReplaceResult,
  PromptSteerRequest,
  PromptSteerResult,
  PromptSubmission,
  PromptSubmitResult,
  PromptTimingRequest,
  PromptTimingResult,
  PromptHoldRequest,
  PromptHoldResult,
  PromoteAgentRequest,
  QuestionDismissResult,
  QuestionResolveRequest,
  QuestionResolveResult,
  RequestIdentityPolicyWire,
  Session,
  SessionSeedCarry,
  SessionSeedMode,
  SessionSubagentsQuery,
  SessionSubagentsResponse,
  SetSessionBranchToolsLockRequest,
  SetSessionBranchToolsLockResponse,
} from '@kiki/protocol';
import {
  GRADE_RANK,
  gradeFor,
  type AgentRunSource,
  type GoalMeta,
  type TranscriptGrade,
  type TranscriptGradeSpec,
  type TranscriptPromptDeliveryReason,
} from '@kiki/transcript';

export type ApiErrorSource = 'server' | 'transport';

export class ApiError extends Error {
  readonly code: number;
  readonly requestId: string | undefined;
  readonly data: unknown;
  /** Structured error context from the envelope (e.g. shortcut conflicts). */
  readonly details: unknown;
  /** Whether the failure came from the server envelope or the client transport. */
  readonly source: ApiErrorSource;
  /** Stable transport/server reason when the adapter supplied one. */
  readonly reason: string | undefined;

  constructor(envelope: {
    code: number;
    msg: string;
    data: unknown;
    request_id?: string;
    details?: unknown;
    source?: ApiErrorSource;
    reason?: string;
  }) {
    super(`${envelope.msg} (code ${envelope.code})`);
    this.name = 'ApiError';
    this.code = envelope.code;
    this.data = envelope.data;
    this.details = envelope.details;
    this.requestId = envelope.request_id;
    this.source = envelope.source ?? 'server';
    this.reason = envelope.reason;
  }
}

export const API_CODES = {
  INVALID_RESPONSE: -3,
  TIMEOUT: -2,
  SUCCESS: 0,
  REQUEST_INVALID: 40001,
  UNAUTHORIZED: 40101,
  SESSION_NOT_FOUND: 40401,
  PROMPT_NOT_FOUND: 40402,
  APPROVAL_NOT_FOUND: ErrorCode.APPROVAL_NOT_FOUND,
  QUESTION_NOT_FOUND: ErrorCode.QUESTION_NOT_FOUND,
  SKILL_NOT_FOUND: 40415,
  SESSION_BUSY: 40901,
  APPROVAL_ALREADY_RESOLVED: ErrorCode.APPROVAL_ALREADY_RESOLVED,
  PROMPT_ALREADY_COMPLETED: 40903,
  TASK_ALREADY_FINISHED: 40904,
  QUESTION_DISMISSED: ErrorCode.QUESTION_DISMISSED,
  COMPACTION_UNABLE: 40910,
  SESSION_UNDO_UNAVAILABLE: 40911,
  SKILL_NOT_ACTIVATABLE: 40912,
  APPROVAL_EXPIRED: ErrorCode.APPROVAL_EXPIRED,
  QUESTION_EXPIRED: ErrorCode.QUESTION_EXPIRED,
  TERMINAL_NOT_FOUND: 40414,
  SESSION_LOCKED: ErrorCode.SESSION_LOCKED,
  MESSAGE_ACTION_UNAVAILABLE: 40936,
  SESSION_CURSOR_MISMATCH: 40937,
  SESSION_INDEX_BUILDING: 40939,
} as const;

export function isUnconfirmedTransportError(error: unknown): boolean {
  return error instanceof ApiError && error.source === 'transport';
}

const API_ERROR_CODE_SUFFIX = /\s*\(code -?\d+\)$/;
const API_ERROR_CODE_PATTERN = /\(code (-?\d+)\)/;
const SESSION_LOCKED_TEXT_PATTERN =
  /\b(?:storage\.locked|session\.locked|SESSION_LOCKED)\b|\b(?:storage|session(?:\s+index)?)\s+is\s+locked\s+by\s+another\s+process\b|\bsession\s+"[^"]+"\s+is\s+active\s+in\s+another\s+process\b|\(code 40933\)/i;

/** Extract a numeric Kiki API/RPC error code from known error shapes or a `(code N)` suffix. */
export function extractApiErrorCode(error: unknown): number | undefined {
  if (error instanceof ApiError) return error.code;
  if (typeof error === 'object' && error !== null) {
    const code = (error as { readonly code?: unknown }).code;
    if (typeof code === 'number' && Number.isFinite(code)) return code;
    const message = (error as { readonly message?: unknown }).message;
    if (typeof message === 'string') {
      const match = API_ERROR_CODE_PATTERN.exec(message);
      if (match !== null) return Number(match[1]);
    }
  }
  return undefined;
}

/** Whether a raw error/protocol-detail string describes a `40933` (`SESSION_LOCKED` / `storage.locked`) conflict. */
export function isSessionLockedMessage(message: string | undefined): boolean {
  return typeof message === 'string' && SESSION_LOCKED_TEXT_PATTERN.test(message);
}

/**
 * Whether an error indicates the session is locked by another process/window
 * (`ErrorCode.SESSION_LOCKED` / `40933` / `storage.locked`). Locked sessions
 * cannot self-heal via high-frequency polling and require stopping automatic
 * retries until the user explicitly retries.
 */
export function isSessionLockedError(error: unknown): boolean {
  if (error === null || error === undefined) return false;
  if (typeof error === 'string') return isSessionLockedMessage(error);
  if (extractApiErrorCode(error) === API_CODES.SESSION_LOCKED) return true;
  if (typeof error === 'object') {
    const record = error as { readonly code?: unknown; readonly reason?: unknown; readonly message?: unknown };
    if (record.code === 'storage.locked' || record.code === 'session.locked' || record.code === 'SESSION_LOCKED') {
      return true;
    }
    if (record.reason === 'storage.locked' || record.reason === 'session.locked') {
      return true;
    }
    if (typeof record.message === 'string' && isSessionLockedMessage(record.message)) {
      return true;
    }
  }
  return false;
}

/**
 * The whole error text says the session entity is gone. A sentence having a
 * producer is not enough.
 *
 * Entity gone:
 * - `session.not_found` — protocol reason (`packages/protocol/src/error-codes.ts`)
 * - `session <id> does not exist`, `temporary session <id> does not exist`
 *   — index or stored-handle miss (`packages/kap-server/src/routes/sessions.ts`
 *   GET, `routes/snapshot.ts`, `services/messages/messageHistory.ts`)
 * - `session not found` — preview and media when the session record is absent
 *   (`routes/documentPreview.ts`, `routes/sessionMedia.ts`)
 *
 * Not entity gone: `session <id> not found`. `businessSnapshotDispatcher.ts`
 * and `transport/dispatcher.ts` throw it when `getLiveSessionById` misses.
 * That is a missing live handle, not proof the stored session is gone.
 * `session not found: <id>` is the history page, cold baseline, and transcript
 * route (`transport/klient/sessionViewHttp.ts`, `routes/transcript.ts`).
 */
export function isDefiniteSessionAbsenceMessage(message: string): boolean {
  const text = message.replace(API_ERROR_CODE_SUFFIX, '').trim();
  if (text === 'session.not_found') return true;
  if (/^session not found$/i.test(text)) return true;
  if (/^(?:temporary )?session \S+ does not exist$/i.test(text)) return true;
  return false;
}

/**
 * What a session view requests before any lease: every agent off except main,
 * at `turn`. The session holds that `turn` lease on main for as long as it is
 * open, so main's turn-level state (run state, tasks, subagent cards, pending
 * interactions) stays current whichever timeline is on screen, without
 * main's per-frame deltas.
 */
export const DEFAULT_TRANSCRIPT_GRADES: TranscriptGradeSpec = {
  '*': 'off',
  main: 'turn',
};

/** One holder's demand on one agent's timeline (see `SessionController.retainAgentView`). */
export interface TranscriptLease {
  readonly agentId: string;
  readonly grade: TranscriptGrade;
}

/**
 * The grades a session view requests for the leases held on it: each agent at
 * the highest grade of the leases on that agent, over `DEFAULT_TRANSCRIPT_GRADES`.
 * Nothing else counts — not how many listeners an agent has, and not the
 * leases on other agents. An `off` lease adds nothing, not even a key, so
 * taking one changes nothing the server is sent.
 */
export function transcriptGradesForLeases(leases: Iterable<TranscriptLease>): TranscriptGradeSpec {
  const grades: Record<string, TranscriptGrade | undefined> = { ...DEFAULT_TRANSCRIPT_GRADES };
  for (const { agentId, grade } of leases) {
    if (GRADE_RANK[grade] > GRADE_RANK[gradeFor(grades, agentId)]) grades[agentId] = grade;
  }
  return grades;
}

export interface SearchMessageHit {
  session_id: string;
  workspace_id: string;
  session_title: string;
  agent_id: string;
  role: 'user' | 'assistant' | 'tool' | 'title';
  snippet: string;
  time: number;
  turn?: number;
  step_id?: string;
  score: number;
}

export interface SessionCursor {
  readonly seq: number;
  readonly epoch?: string;
}

export interface MessageRunOverrides {
  readonly model?: string;
  readonly thinking?: string | null;
  readonly permission_mode?: PermissionMode;
  readonly plan_gate?: PromptPlanGate;
  readonly plan_mode?: boolean;
}

export interface EditMessageRequest extends MessageRunOverrides {
  readonly operation_id?: string;
  readonly content: MessageContent[];
  readonly expected_cursor: SessionCursor;
  readonly stop_active_work?: boolean;
}

export interface RegenerateMessageRequest extends MessageRunOverrides {
  readonly operation_id?: string;
  readonly expected_cursor: SessionCursor;
  readonly stop_active_work?: boolean;
}

export interface KikiForkSessionRequest {
  readonly title?: string;
  readonly metadata?: Record<string, unknown>;
  readonly seed?: SessionSeedMode;
  readonly carry?: SessionSeedCarry;
  readonly through_message_id?: string;
  readonly expected_cursor?: SessionCursor;
  readonly creation_id?: string;
}

export interface RuntimeConfigProjection {
  readonly cron?: {
    readonly debug: boolean;
    readonly noJitter: boolean;
    readonly noStale: boolean;
    readonly disabled: boolean;
    readonly manualTick: boolean;
    readonly clock?: string;
    readonly pollIntervalMs?: number | null;
  };
  readonly thread_communication?: { readonly enabled: boolean };
  readonly token_counting?: { readonly strategy: 'measured+estimated' | 'measured' | 'estimated' };
  readonly workspace_instance?: { readonly idleTtlMs?: number };
  readonly image?: { readonly maxEdgePx?: number; readonly readByteBudget?: number };
  readonly task?: {
    readonly maxRunningTasks?: number;
    readonly keepAliveOnExit?: boolean;
    readonly bashAutoBackgroundOnTimeout?: boolean;
    readonly bashTaskTimeoutS?: number;
    readonly killGracePeriodMs?: number;
    readonly printWaitCeilingS?: number;
    readonly printBackgroundMode?: 'exit' | 'drain' | 'steer';
    readonly printMaxTurns?: number;
    readonly bashFileToolHints?: boolean;
  };
  readonly identity?: {
    readonly name?: string;
    readonly slug?: string;
    readonly advertiseAsKimiCode?: boolean;
  };
  readonly extra_agent_dirs?: string[];
  readonly skip_builtin_profile_installation?: string[];
  readonly disabled_named_profiles?: string[];
  readonly disabled_skills?: string[];
  readonly mcp?: { readonly startupTimeoutMs?: number; readonly toolTimeoutMs?: number };
  readonly tools?: { readonly enabled?: string[]; readonly disabled?: string[]; readonly restored?: string[] };
  readonly agents?: {
    readonly enabled?: boolean;
    readonly notify_parent?: boolean;
    readonly delegation?: { readonly sub?: boolean; readonly independent?: boolean };
  };
  readonly loop_control?: {
    readonly maxStepsPerTurn?: number;
    readonly maxAttemptsPerStep?: number;
    readonly subagentContextStrategy?: 'summarize' | 'auto' | 'fresh';
    readonly skipUnstartedToolsOnInput?: boolean;
  };
  readonly retry?: {
    readonly maxAttempts?: number;
    readonly maxRetryAfterMs?: number;
    readonly retryPartialResponses?: boolean;
    readonly policies?: ReadonlyArray<{
      readonly match: string;
      readonly models?: ReadonlyArray<string>;
      readonly providers?: ReadonlyArray<string>;
      readonly maxAttempts?: number;
      readonly backoff?: number;
      readonly maxRetryAfterMs?: number;
      readonly retry?: boolean;
    }>;
  };
  readonly thinking?: { readonly enabled?: boolean; readonly effort?: string; readonly keep?: string };
}

export type KikiConfigResponse = Omit<ConfigResponse, 'subagent'> & RuntimeConfigProjection & {
  readonly subagent?: NonNullable<ConfigResponse['subagent']> & {
    readonly denyModels?: string[];
  };
};

export interface RuntimeConfigPatch {
  readonly cron?: {
    readonly debug: boolean;
    readonly no_jitter: boolean;
    readonly no_stale: boolean;
    readonly disabled: boolean;
    readonly manual_tick: boolean;
    readonly clock?: string;
    readonly poll_interval_ms?: number | null;
  };
  readonly thread_communication?: { readonly enabled: boolean | null };
  readonly token_counting?: { readonly strategy: 'measured+estimated' | 'measured' | 'estimated' };
  readonly workspace_instance?: { readonly idle_ttl_ms?: number };
  readonly image?: { readonly max_edge_px?: number; readonly read_byte_budget?: number };
  readonly task?: {
    readonly max_running_tasks?: number;
    readonly keep_alive_on_exit?: boolean;
    readonly bash_auto_background_on_timeout?: boolean;
    readonly bash_task_timeout_s?: number;
    readonly kill_grace_period_ms?: number;
    readonly print_wait_ceiling_s?: number;
    readonly print_background_mode?: 'exit' | 'drain' | 'steer';
    readonly print_max_turns?: number;
    readonly bash_file_tool_hints?: boolean;
  };
  readonly identity?: {
    readonly name?: string;
    readonly slug?: string;
    readonly advertise_as_kimi_code?: boolean;
  };
  readonly extra_agent_dirs?: string[];
  readonly skip_builtin_profile_installation?: string[];
  readonly disabled_named_profiles?: string[];
  readonly disabled_skills?: string[];
  readonly mcp?: { readonly startup_timeout_ms?: number; readonly tool_timeout_ms?: number };
  readonly tools?: { readonly enabled?: string[]; readonly disabled?: string[]; readonly restored?: string[] };
  readonly agents?: {
    readonly enabled?: boolean;
    readonly notify_parent?: boolean;
    readonly delegation?: { readonly sub?: boolean; readonly independent?: boolean };
  };
  readonly retry?: {
    readonly max_attempts?: number;
    readonly max_retry_after_ms?: number;
    readonly retry_partial_responses?: boolean;
    readonly policies?: ReadonlyArray<{
      readonly match: string;
      readonly models?: ReadonlyArray<string>;
      readonly providers?: ReadonlyArray<string>;
      readonly max_attempts?: number;
      readonly backoff?: number;
      readonly max_retry_after_ms?: number;
      readonly retry?: boolean;
    }>;
  };
  readonly thinking?: { readonly enabled?: boolean; readonly effort?: string; readonly keep?: string };
}

export type KikiConfigPatch = Omit<
  PatchConfigRequest,
  'subagent' | 'replace_domains' | 'request_identity'
> & RuntimeConfigPatch & {
  readonly request_identity?: RequestIdentityPolicyWire | null;
  readonly subagent?: NonNullable<PatchConfigRequest['subagent']> & {
    readonly deny_models?: string[];
  };
  readonly replace_domains?: readonly string[];
};

export type McpTransport = 'stdio' | 'http' | 'sse';

interface McpCommonConfig {
  readonly enabled?: boolean;
  readonly startupTimeoutMs?: number;
  readonly toolTimeoutMs?: number;
  readonly enabledTools?: readonly string[];
  readonly disabledTools?: readonly string[];
}

export type McpServerConfig =
  | (McpCommonConfig & {
      readonly transport: 'stdio';
      readonly command: string;
      readonly args?: readonly string[];
      readonly env?: Readonly<Record<string, string>>;
      readonly cwd?: string;
      readonly executor?: 'local' | 'kaos';
      readonly runtime_id?: string;
    })
  | (McpCommonConfig & {
      readonly transport: 'http';
      readonly url: string;
      readonly filesUrl?: string;
      readonly affinityScope?: 'agent' | 'session';
      readonly headers?: Readonly<Record<string, string>>;
      readonly auth?: 'oauth';
      readonly bearerTokenEnvVar?: string;
    })
  | (McpCommonConfig & {
      readonly transport: 'sse';
      readonly url: string;
      readonly headers?: Readonly<Record<string, string>>;
      readonly auth?: 'oauth';
      readonly bearerTokenEnvVar?: string;
    });

export type McpServerConfigView =
  | (Omit<Extract<McpServerConfig, { readonly transport: 'stdio' }>, 'env'> & {
      readonly envKeys?: readonly string[];
      readonly computerServeReady?: boolean;
    })
  | (Omit<Extract<McpServerConfig, { readonly transport: 'http' }>, 'headers'> & {
      readonly headerKeys?: readonly string[];
    })
  | (Omit<Extract<McpServerConfig, { readonly transport: 'sse' }>, 'headers'> & {
      readonly headerKeys?: readonly string[];
    });

export type McpManagedServerConfig = McpServerConfig | McpServerConfigView;

export interface McpManagedServer {
  readonly name: string;
  readonly config: McpManagedServerConfig;
  readonly source: 'global' | 'plugin' | 'caller';
  readonly origin: string;
  readonly mutable: boolean;
  readonly plugin?: { readonly id: string; readonly name: string };
}

export type AgentTranscriptFrame =
  | {
      kind: 'text';
      frameId: string;
      role: 'assistant' | 'user';
      text: string;
      taskId?: string;
      origin?: unknown;
    }
  | { kind: 'thinking'; frameId: string; text: string; responseInstanceId?: string; recordedStepId?: string }
  | {
      kind: 'tool';
      frameId: string;
      toolCallId: string;
      name: string;
      state: 'running' | 'done' | 'error' | 'interrupted';
      input?: unknown;
      output?: unknown;
      display?: unknown;
      error?: string;
      note?: string;
      errorCode?: string;
      inputText?: string;
      startedAt?: string;
      endedAt?: string;
      progress?: { text?: string };
      agentRefs?: readonly { readonly agentId: string; readonly role?: 'child' }[];
    }
  | { kind: 'notice'; frameId: string; level: 'error' | 'warning' | 'info'; message: string };

export interface AgentTranscriptTurn {
  readonly kind: 'turn';
  readonly turnId: string;
  readonly stepsPartial?: boolean;
  readonly prompt?: string;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly durationMs?: number;
  readonly execution?: unknown;
  readonly steps: readonly {
    stepId: string;
    providerResponseId?: string;
    startedAt?: string;
    endedAt?: string;
    frames: readonly AgentTranscriptFrame[];
  }[];
}

export interface AgentTranscriptInteraction {
  readonly interactionId: string;
  readonly interactionKind: 'approval' | 'question';
  readonly toolCallId?: string;
  readonly origin?: unknown;
  readonly anchor?: unknown;
  readonly state: 'pending' | 'approved' | 'rejected' | 'cancelled' | 'answered' | 'dismissed';
  readonly request?: unknown;
  readonly response?: unknown;
  /** Automatic reviewer provenance (Approve-for-me mode), mirrors @kiki/transcript. */
  readonly reviewer?: { readonly backend: 'model' | 'jev'; readonly reason: string; readonly confidence: number };
}

export interface AgentTranscriptAgent {
  readonly agentId: string;
  readonly type?: 'main' | 'sub' | 'independent';
  readonly parentAgentId?: string;
  readonly delegator?:
    | { readonly kind: 'agent'; readonly agentId: string }
    | { readonly kind: 'external'; readonly delegationId: string };
  readonly label?: string;
  readonly isBranch?: boolean;
  readonly branchSeed?: 'fresh' | 'compact' | 'verbatim';
  readonly branchInitiator?: 'user' | 'agent';
  readonly toolsLocked?: boolean;
  readonly branchSealed?: boolean;
  readonly branchBaseTurnId?: number;
  readonly branchBaseMessageId?: string;
  readonly createdAt?: string;
  readonly disposedAt?: string;
}

export interface AgentTranscriptStepUsage {
  readonly inputOther: number;
  readonly output: number;
  readonly inputCacheRead: number;
  readonly inputCacheCreation: number;
}

export interface AgentTranscriptTask {
  readonly taskId: string;
  readonly kind: 'shell' | 'subagent' | 'tool' | 'other';
  readonly state: 'running' | 'completed' | 'failed' | 'timed_out' | 'killed' | 'lost';
  readonly detached: boolean;
  readonly lifetime?: 'finite' | 'service';
  readonly name?: string;
  readonly subagentName?: string;
  readonly model?: string;
  readonly thinkingEffort?: string;
  readonly thinkingEffortExplicit?: boolean;
  readonly executorId?: string;
  readonly executorProtocol?: string;
  readonly parentToolCallId?: string;
  readonly toolCallId?: string;
  readonly questionCount?: number;
  readonly exitCode?: number | null;
  readonly taskKind?: string;
  readonly description?: string;
  readonly command?: string;
  readonly ownerTurnId?: number;
  readonly agentId?: string;
  readonly sourceRef?: AgentRunSource;
  readonly outputTail: string;
  /** Present when `outputTail` is truncated; the full task is read by reference. */
  readonly detailRef?: { readonly kind: 'task'; readonly taskId: string };
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly resultSummary?: string;
  readonly error?: string;
  readonly stateReason?: string;
  readonly usage?: AgentTranscriptStepUsage;
}

export interface AgentTranscriptAttachment {
  readonly attachmentId: string;
  readonly mediaType: string;
  readonly name?: string;
  readonly size?: number;
  readonly source?:
    | { readonly kind: 'url'; readonly url: string }
    | { readonly kind: 'file'; readonly fileId: string }
    | { readonly kind: 'session_media'; readonly fileId: string };
  readonly originalFileId?: string;
  readonly placeholder?: string;
  /** Present when `source` was omitted from the window; read it by reference. */
  readonly detailRef?: { readonly kind: 'attachment'; readonly attachmentId: string };
}

export interface AgentTranscriptTodo {
  readonly todoId: string;
  readonly items: readonly {
    readonly title: string;
    readonly status: 'pending' | 'in_progress' | 'done';
  }[];
  readonly updatedAt?: string;
}

export interface AgentTranscriptPrompt {
  readonly promptId: string;
  readonly status: 'running' | 'queued' | 'blocked' | 'completed' | 'failed' | 'aborted';
  readonly userMessageId?: string;
  readonly content?: unknown;
  readonly originKind?: 'cron_job';
  readonly originDeliveryMode?: CronDeliveryMode;
  readonly createdAt: string;
  readonly finishedAt?: string;
  readonly queuePosition?: number;
  readonly abortedBeforeStart?: boolean;
  readonly steeredAt?: string;
  readonly appendTiming?: DeferredAppendTiming;
  readonly deliveryReason?: TranscriptPromptDeliveryReason;
  readonly revision?: number;
}

export interface AgentTranscriptMeta {
  readonly goal?: GoalMeta;
  readonly modes?: {
    readonly plan?: { readonly reviewPath?: string; readonly version?: number };
  };
  readonly activity?: 'idle' | 'turn' | 'disposing' | 'unknown';
  readonly promptQueueHold?: {
    readonly reason: 'recovery';
    readonly count: number;
  };
  readonly agent?: {
    readonly model?: string;
    readonly thinkingEffort?: string;
    readonly usage?: {
      readonly byModel?: Readonly<Record<string, AgentTranscriptStepUsage>>;
      readonly currentTurn?: AgentTranscriptStepUsage;
      readonly total?: AgentTranscriptStepUsage;
    };
    readonly contextTokens?: number;
    readonly maxContextTokens?: number;
    readonly contextUsage?: number;
    readonly permission?: 'manual' | 'auto' | 'review' | 'yolo';
    readonly phase?: { readonly kind: string; readonly [key: string]: unknown };
  };
}

export interface AgentTranscriptResponse {
  readonly agent_id: string;
  readonly items: readonly (
    | AgentTranscriptTurn
    | { kind: 'marker'; markerId: string; marker: string; at?: string; payload?: unknown }
    | { kind: 'taskref'; refId: string; taskId: string; at?: string }
  )[];
  readonly has_more: boolean;
  readonly next_cursor?: string;
  readonly coverage?: { readonly kind: 'full' | 'tail' | 'unknown'; readonly hasMoreOlder: boolean };
  readonly read?: import('@kiki/transcript').TranscriptRead;
  readonly tool_call_count?: number;
  readonly cursor?: { readonly seq: number; readonly epoch?: string };
  readonly interactions?: readonly AgentTranscriptInteraction[];
  readonly agents?: readonly AgentTranscriptAgent[];
  readonly tasks?: readonly AgentTranscriptTask[];
  readonly todos?: readonly AgentTranscriptTodo[];
  readonly prompts?: readonly AgentTranscriptPrompt[];
  readonly meta?: AgentTranscriptMeta;
  readonly pending_interactions?: readonly string[];
  readonly seq?: number;
  readonly attachments?: readonly AgentTranscriptAttachment[];
  readonly origin?: unknown;
  readonly anchor?: unknown;
}

export interface SessionTransport {
  getSession(sessionId: string): Promise<Session>;
  searchSubagents?(
    sessionId: string,
    query?: SessionSubagentsQuery,
    options?: { readonly signal?: AbortSignal },
  ): Promise<SessionSubagentsResponse>;
  submitPrompt(sessionId: string, body: PromptSubmission): Promise<PromptSubmitResult>;
  /** HTTP-only durable ingress reconciliation; absent on memory/legacy transports. */
  listDurableIngress?(sessionId: string, options?: { readonly agentId?: string; readonly cursor?: string }): Promise<PromptListResponse>;
  getDurableIngress?(sessionId: string, promptId: string, agentId?: string): Promise<PromptItem>;
  resumeDurableIngress?(sessionId: string, promptId: string, body: PromptSubmission, agentId?: string): Promise<PromptItem>;
  editMessage(sessionId: string, messageId: string, body: EditMessageRequest, agentId?: string): Promise<MessageActionResponse>;
  regenerateMessage(sessionId: string, messageId: string, body: RegenerateMessageRequest, agentId?: string): Promise<MessageActionResponse>;
  forkSession(sessionId: string, body: KikiForkSessionRequest): Promise<Session>;
  createBranch?(sessionId: string, body?: CreateSessionBranchRequest): Promise<CreateSessionBranchResponse>;
  foldBranch?(sessionId: string, body: FoldSessionBranchRequest): Promise<FoldSessionBranchResponse>;
  discardBranch?(sessionId: string, body: DiscardSessionBranchRequest): Promise<DiscardSessionBranchResponse>;
  setBranchToolsLock?(sessionId: string, body: SetSessionBranchToolsLockRequest): Promise<SetSessionBranchToolsLockResponse>;
  /** `POST /sessions/{id}/agents/{agent_id}:promote` — open a subagent as its own thread; optional for older transports. */
  promoteAgent?(sessionId: string, agentId: string, body?: PromoteAgentRequest): Promise<Session>;
  abortPrompt(sessionId: string, promptId: string, agentId?: string, queuedOnly?: boolean): Promise<PromptAbortResponse>;
  abortTurn(sessionId: string, turnId: number): Promise<TurnAbortResponse>;
  movePrompt(sessionId: string, promptId: string, body: PromptMoveRequest, agentId?: string): Promise<PromptMoveResult>;
  replacePrompt(sessionId: string, promptId: string, body: PromptReplaceRequest, agentId?: string): Promise<PromptReplaceResult>;
  timingPrompt(sessionId: string, promptId: string, body: PromptTimingRequest, agentId?: string): Promise<PromptTimingResult>;
  /** Edit hold for a queued prompt (`POST …:hold`); optional for older transports. */
  holdPrompt?(sessionId: string, promptId: string, body: PromptHoldRequest, agentId?: string): Promise<PromptHoldResult>;
  steerPrompt(sessionId: string, promptId: string, agentId?: string): Promise<PromptSteerResult>;
  steerPrompts?(sessionId: string, body: PromptSteerRequest): Promise<PromptSteerResult>;
  resolveApproval(
    sessionId: string,
    approvalId: string,
    body: ApprovalResolveRequest & { readonly selected_option_id?: string },
  ): Promise<ApprovalResolveResult>;
  resolveQuestion(
    sessionId: string,
    questionId: string,
    body: QuestionResolveRequest,
  ): Promise<QuestionResolveResult>;
  dismissQuestion(sessionId: string, questionId: string): Promise<QuestionDismissResult>;
  cancelTask(
    sessionId: string,
    taskId: string,
    query?: CancelTaskQuery,
  ): Promise<{ cancelled: boolean }>;
}

export interface SessionListTransport {
  listSessions(query?: { readonly page_size?: number; readonly before_id?: string }): Promise<PageResponse<Session>>;
}
