import type {
  ApprovalDecision,
  ApprovalRequest,
  CronDeliveryMode,
  DeferredAppendTiming,
  GoalSnapshot,
  Message,
  PermissionMode,
  PromptDeliveryReason,
  PromptStatus,
  QuestionRequest,
  Session,
  SessionPendingInteraction,
  SnapshotSubagent,
  Task,
  TokenUsage,
  ToolInputDisplay,
  UsageStatus,
} from '@kiki/protocol';
import type { NativeFact, NativeServerToolUsage, TranscriptGlobalCoverage, TranscriptRead, TranscriptTodoNotes, TranscriptTodoNotesMeta, TranscriptTodoNotesStatus } from '@kiki/transcript';

export type { NativeFact, NativeSourceCitation, NativeCodeExecutionFact, NativeServerToolUsage } from '@kiki/transcript';

import type { I18nKey, I18nParams } from '../../i18n/locale';
import type { MediaRef } from '../../composer/media';
import type { ContextBreakdown, WireTokenUsage } from '../../wire';

export interface UserBlock {
  readonly kind: 'user';
  readonly afterBranchBase?: boolean;
  readonly runtimeControls?: import('@kiki/transcript').TranscriptPromptRuntimeControls;
  readonly contentSource?: import('@kiki/transcript').ContentSource;
  readonly contentPending?: boolean;
  readonly promptTextParts?: readonly {
    readonly partIndex: number;
    readonly text: string;
    readonly offset: number;
    readonly totalLength: number;
    readonly hasOwnPresentation: boolean;
    readonly presentation?: import('@kiki/transcript').TextPresentation;
  }[];
  readonly id: string;
  readonly text: string;
  readonly presentation?: import('@kiki/transcript').TextPresentation;
  readonly media?: readonly MediaRef[];
  readonly queuedContent?: Message['content'];
  readonly sourceOrigin?: unknown;
  readonly via?: { readonly client: string; readonly channel: 'owner' | 'terminal' };
  readonly createdAt: string;
  readonly turnId?: string;
  readonly promptId?: string;
  readonly userMessageId?: string;
  readonly clientRequestId?: string;
  readonly optimisticStatus?: 'sending' | 'offline' | 'server';
  readonly optimisticSlow?: boolean;
  readonly optimisticPreserved?: boolean;
  readonly optimisticRetryable?: boolean;
  /** Local delivery status. A delivered message renders without a steer status. */
  readonly steerStatus?: 'sending' | 'preparing' | 'waiting' | 'unconfirmed' | 'held';
  /** Formatted admission error attached to a held durable prompt receipt. */
  readonly admissionError?: string;
  readonly promptStatus?: PromptStatus;
  /**
   * Terminal outcome of the prompt behind this message when it did not
   * complete. The bubble carries it; there is no separate timeline row.
   */
  readonly promptOutcome?: PromptOutcome;
  readonly agentMessage?: {
    readonly senderAgentId?: string;
    readonly senderTaskName?: string;
  };
  readonly bridgedPeer?: {
    readonly source?: { readonly hostId?: string; readonly workspaceId?: string; readonly sessionId?: string };
    readonly sourceHomeId?: string;
    readonly targetHomeId?: string;
    readonly bridgeId?: string;
    readonly revision?: number;
    readonly location?: 'local' | 'network';
    readonly messageId?: string;
  };
  readonly peerThread?: {
    readonly hostId?: string;
    readonly workspaceId?: string;
    readonly sessionId?: string;
    readonly personaId?: string;
    readonly senderName?: string;
    readonly messageId?: string;
  };
  readonly roomMessage?: {
    readonly roomId?: string;
    readonly messageId?: string;
    readonly targeted?: boolean;
  };
  readonly branchFold?: {
    readonly foldId?: string;
    readonly branchId: string;
    readonly branchTitle?: string;
    readonly asks?: readonly string[];
    readonly throughTurnId?: number;
    readonly done?: boolean;
  };
}

export interface PromptOutcome {
  readonly status: 'failed' | 'aborted' | 'blocked';
  /** When the prompt settled (`finishedAt`). */
  readonly at?: string;
  /** Terminal error of the turn it opened, when one is known. */
  readonly error?: string;
  /** Full diagnostic details of the terminal error when structured metadata or causes are present. */
  readonly errorDetails?: string;
  /** True when the message reached a turn; false when it never started. */
  readonly delivered: boolean;
  /**
   * True when the message is recorded in canonical conversation history (a
   * turn or a `message.delivery` context anchor), even if it never opened a
   * turn; false for prompt-only settlements that never entered model context.
   */
  readonly inHistory?: boolean;
}

/** A settled prompt whose message is outside the loaded window. */
export interface EarlierPromptOutcome {
  readonly promptId: string;
  readonly userMessageId?: string;
  readonly status: PromptOutcome['status'];
  readonly at?: string;
  /** Opening of the message text, for the expanded list. */
  readonly text?: string;
}

export interface SystemReminderBlock {
  readonly kind: 'system-reminder';
  readonly id: string;
  readonly contentSource?: import('@kiki/transcript').ContentSource;
  readonly text: string;
  readonly createdAt: string | undefined;
  readonly turnId?: string;
  readonly variant?: string;
  readonly ownerPromptId?: string;
  readonly disclosure?: unknown;
  /** The reminder's category and trigger facts, when its disclosure carries a known kind. */
  readonly category?: ReminderCategory;
}

export type ReminderCategoryKind = 'directive' | 'renew' | 'rebuild' | 'history' | 'progress';

export interface ReminderCategory {
  readonly kind: ReminderCategoryKind;
  readonly triggers: readonly string[];
  readonly epoch?: number;
  readonly userTurn?: string;
}

export type SystemVariant =
  | 'injection'
  | 'system_trigger'
  | 'compaction_summary'
  | 'hook_result'
  | 'cron_job'
  | 'cron_missed'
  | 'task'
  | 'thread_watch'
  | 'retry'
  | 'agent_message'
  | 'system';

export interface TaskNotificationMeta {
  readonly id?: string;
  readonly category?: string;
  readonly type?: string;
  readonly sourceKind?: string;
  readonly sourceId?: string;
  readonly agentId?: string;
  readonly title?: string;
  readonly severity?: string;
  readonly body?: string;
  readonly description?: string;
  readonly status?: 'completed' | 'failed' | 'timed_out' | 'killed' | 'lost' | 'cancelled' | 'archived' | 'deleted' | 'attention' | 'stopped';
  readonly stopReason?: string;
  readonly exitCode?: number | null;
  readonly durationMs?: number;
  readonly outputPreview?: string;
  readonly outputTruncated?: boolean;
  readonly outputBytes?: number;
  readonly totalBytes?: number;
  readonly outputFile?: string;
  readonly answerRaw?: string;
  readonly answers?: Readonly<Record<string, string>>;
  readonly questionOutcome?: 'answered' | 'dismissed';
}

export interface SystemBlock {
  readonly kind: 'system';
  readonly id: string;
  readonly contentSource?: import('@kiki/transcript').ContentSource;
  readonly variant: SystemVariant;
  readonly text: string;
  readonly createdAt: string | undefined;
  readonly turnId?: string;
  readonly source?: string;
  readonly originVariant?: string;
  readonly disclosure?: unknown;
  readonly category?: ReminderCategory;
  readonly ownerPromptId?: string;
  /** Task notifications: the background task the note is about. */
  readonly taskId?: string;
  readonly taskNotification?: TaskNotificationMeta;
  /** Hook results: the event that produced it (`kiki:<harness>:<event>` for Kiki's own hooks). */
  readonly hookEvent?: string;
}

export interface SkillBlock {
  readonly kind: 'skill';
  readonly id: string;
  readonly contentSource?: import('@kiki/transcript').ContentSource;
  readonly source: 'skill' | 'plugin';
  readonly name: string;
  readonly args: string | undefined;
  readonly text: string;
  readonly createdAt: string | undefined;
  readonly turnId?: string;
}

export interface AssistantBlock {
  readonly kind: 'assistant';
  readonly frameId?: string;
  readonly stepId?: string;
  readonly id: string;
  readonly text: string;
  readonly media?: readonly MediaRef[];
  readonly streaming: boolean;
  readonly createdAt: string | undefined;
  readonly turnId?: string;
  readonly stopped?: boolean;
  readonly messageId?: string;
  readonly nativeFacts?: readonly NativeFact[];
  readonly serverToolUsage?: NativeServerToolUsage;
}

export interface ThinkingBlock {
  readonly responseInstanceId?: string;
  readonly fragments?: readonly ThinkingBlock[];
  readonly kind: 'thinking';
  readonly frameId?: string;
  readonly stepId?: string;
  readonly id: string;
  readonly text: string;
  readonly streaming: boolean;
  readonly createdAt: string | undefined;
  readonly turnId?: string;
}

export type ToolStatus = 'running' | 'done' | 'error' | 'stopped';

export interface ToolAgentRef {
  readonly agentId: string;
  readonly role?: 'child';
}

export interface ToolBlock {
  readonly frameId?: string;
  readonly stepId?: string;
  readonly kind: 'tool';
  readonly id: string;
  readonly toolCallId: string;
  readonly name: string;
  readonly argsText: string;
  readonly args: unknown;
  readonly display: ToolInputDisplay | undefined;
  readonly description: string | undefined;
  readonly status: ToolStatus;
  readonly output: unknown;
  /** The tool output has an unread canonical continuation; its preview is not a receipt. */
  readonly outputPending?: boolean;
  /** Side-channel system note returned with the tool result (e.g. ReadMediaFile downsample/crop metadata). */
  readonly note?: string;
  /**
   * Media this call produced, taken from the frame's canonical attachment
   * references. An external harness reports its result bodies as attachment
   * ids rather than inline parts, so without this the timeline can only show
   * the placeholder text. Read through the same session-media path the
   * attachment's own preview uses.
   */
  readonly media?: readonly MediaRef[];
  readonly isError: boolean | undefined;
  /** Stable reason for a failure the engine reported, e.g. `codex_mcp_approval_denied`. */
  readonly errorCode?: string;
  /**
   * Epoch ms when the call started, taken from the tool frame's real
   * `startedAt` only — never from step/turn boundaries. `undefined` means the
   * timing is genuinely unknown (e.g. cold replay without frame timestamps) —
   * never a sentinel like 0, which would render as a fake 0ms duration.
   */
  readonly startedAt?: number;
  /**
   * Wall-clock duration. When `durationSource` is `'frame'` this is the real
   * per-tool duration computed from the frame's start/end timestamps; when it
   * is `'turn'` this is the enclosing turn's `durationMs` fallback and must
   * not be presented as the tool's own duration. `undefined` when nothing is
   * known.
   */
  readonly durationMs: number | undefined;
  /** Where `durationMs` came from: real frame endpoints or a turn-level fallback. */
  readonly durationSource?: 'frame' | 'turn';
  readonly progressText: string | undefined;
  readonly agentRefs?: readonly ToolAgentRef[];
  readonly turnId?: string;
}

/**
 * One destination's own outcome for a `SendMessage`, exactly as its receipt
 * reports it. `unsupported` is the media this destination did not take: the
 * message text still reached it, and those attachments did not.
 */
export interface MessageChannelDelivery {
  /** `internal` for this conversation, `im:<bindingId>` for a bound IM chat. */
  readonly channelId: string;
  /**
   * `unsupported` means this channel took none of the attachments and received
   * only the notice — nothing of the message itself reached it.
   */
  readonly status: 'delivered' | 'partial' | 'unsupported' | 'failed' | 'unknown';
  readonly messageIds?: readonly string[];
  /** Media kinds (`image`, `voice`, …) this channel did not receive. */
  readonly unsupported?: readonly string[];
  readonly detail?: string;
}

/**
 * Where a message reached, read off its channel receipts. `here` is this
 * conversation; `elsewhere` another destination only; `unconfirmed` means no
 * channel said it was delivered and at least one outcome is unknown. Absent on
 * receipts that predate channel reporting — those keep their old reading.
 */
export type MessageReach = 'here' | 'elsewhere' | 'unconfirmed';

/**
 * Speech in the message view: a delivered `SendMessage`, the persona's local
 * greeting, or the ordinary final reply a finished turn ended on. The last one
 * is a reading projection, not a delivery fact: it claims no SendMessage call,
 * no room or IM send, and carries no call identity — only the frame whose
 * bounded text continues.
 */
export interface MessageBlock {
  readonly kind: 'message';
  readonly id: string;
  readonly toolCallId?: string;
  readonly messageId?: string;
  readonly origin: 'send_message' | 'persona_greeting' | 'ordinary_final';
  /**
   * `pending` is a settled call whose delivery no channel confirmed: the
   * message may or may not have arrived, so it is never spoken as delivered.
   */
  readonly status: 'sending' | 'sent' | 'failed' | 'cancelled' | 'pending';
  readonly text: string;
  readonly to?: string;
  readonly replyTo?: string;
  readonly attachments: readonly MessageAttachment[];
  readonly deliveredTo: readonly string[];
  /** Per-destination receipts when the send reported channels. */
  readonly channels?: readonly MessageChannelDelivery[];
  /** Where the message reached; absent when the receipt reported no channels. */
  readonly reached?: MessageReach;
  readonly personaId?: string;
  readonly senderName?: string;
  readonly sourceSessionId?: string;
  readonly handoff?: {
    readonly targetPersonaId: string;
    readonly targetSessionId: string;
    readonly targetName: string;
    readonly messageId?: string;
  };
  readonly startedAt?: number;
  readonly turnId?: string;
  /**
   * The call's own error text when it settled without a receipt — the reason a
   * refused send was refused. Kept verbatim for diagnosis; the row says in the
   * reader's words that nothing was sent.
   */
  readonly failureDetail?: string;
  /** The original call remains available for process inspection and streaming argsText. */
  readonly sourceTool?: ToolBlock;
  /** The original messages array slot, stable while the call streams and settles. */
  readonly itemIndex?: number;
  /** The assistant body a promoted final reply speaks for, so its text keeps continuing. */
  readonly sourceBlock?: AssistantBlock;
}

export interface MessageAttachment {
  readonly blobId: string;
  readonly sourceId?: string;
  readonly path: string;
  readonly title?: string;
  readonly mimeType?: string;
  readonly size?: number;
  /**
   * The delivery intent the send declared (`image`, `audio`, `voice`, `video`,
   * `file`; open set). It is what the sender asked a channel to carry, not a
   * guess from the bytes: a `voice` intent is never read back as a plain file.
   */
  readonly kind?: string;
}

export type SubagentOutcome = 'completed' | 'failed' | 'cancelled' | 'timedOut';

export interface EndingTask {
  readonly id: string;
  readonly agent_id?: string;
  readonly status: string;
  readonly stop_reason?: string;
  readonly started_at?: string;
  readonly completed_at?: string;
  readonly output_preview?: string;
  readonly model?: string;
  readonly thinking_effort?: string;
}

/**
 * A subagent's run ended in a later turn than the one that dispatched it:
 * the task notification, read as the agent it is about. When the dispatch
 * sits in the same turn the card itself carries the end and no row is made.
 */
export interface SubagentEnding {
  readonly kind: 'subagent-ended';
  readonly id: string;
  readonly turnId: string | undefined;
  readonly agentId: string;
  readonly taskId: string;
  readonly task?: EndingTask;
  readonly outcome: SubagentOutcome;
  /** The notification this row stands for (its text is the fallback receipt). */
  readonly note: SystemBlock;
  /** The dispatch card is on this page, so the row can point back to it. */
  readonly dispatchOnPage: boolean;
  /** Specific run card id on this page when multiple runs exist for the same agent. */
  readonly dispatchCardId?: string;
}

export type ActivitySummaryMember = Block | SubagentEnding;

/** A contiguous stretch of internal activity (coalesced across silent turns); members retain original order. */
export interface ActivitySummary {
  readonly kind: 'activity-summary';
  readonly id: string;
  readonly turnId?: string;
  readonly turnIds?: readonly string[];
  readonly members: readonly ActivitySummaryMember[];
  readonly counts: {
    readonly tools: number;
    readonly reads: number;
    readonly commands: number;
    readonly thinking: number;
    readonly subagents: number;
    readonly memories: number;
  };
  /** Subagent runs that finished in this stretch (cross-turn endings or unabsorbed terminal events). */
  readonly agentsDone?: number;
  readonly sentMessages?: readonly { readonly subagentId: string; readonly name: string; readonly count: number }[];
  readonly running: boolean;
  readonly failed: number;
  /** Only measured tool-frame durations; turn-level fallbacks are not added repeatedly. */
  readonly durationMs?: number;
}

export interface ShellBlock {
  readonly frameId?: string;
  readonly stepId?: string;
  readonly outputTaskId?: string;
  readonly commandTaskId?: string;
  readonly kind: 'shell';
  readonly id: string;
  readonly commandId: string;
  readonly command: string | undefined;
  readonly output: string;
  /**
   * Set when `output` is only the tail of a longer task output; the full
   * body is read on demand through the transcript detail route.
   */
  readonly outputDetail?: { readonly agentId: string; readonly taskId: string };
  readonly done: boolean;
  readonly isError: boolean | undefined;
  readonly startedAt?: number;
  readonly turnId?: string;
}

export interface SubagentBlock {
  readonly kind: 'subagent';
  readonly id: string;
  readonly subagentId: string;
  readonly taskId?: string;
  readonly resultTaskId?: string;
  readonly absorbedTaskIds?: readonly string[];
  readonly resumed?: boolean;
  readonly parentAgentId: string | undefined;
  readonly parentToolCallId: string | undefined;
  readonly parentToolCallUuid?: string;
  readonly parentTurnId?: string;
  readonly name: string;
  readonly label?: string;
  readonly description: string | undefined;
  readonly instruction?: string;
  readonly model: string | undefined;
  readonly thinkingEffort: string | undefined;
  readonly thinkingEffortExplicit?: boolean;
  readonly executorId?: string;
  readonly executorProtocol?: string;
  readonly status: 'unknown' | 'idle' | 'lost' | 'running' | 'suspended' | 'completed' | 'failed' | 'cancelled';
  readonly summary: string | undefined;
  readonly error: string | undefined;
  readonly usage?: TokenUsage;
  /**
   * ISO start time from the task / tool-frame contract. `undefined` means the
   * start time is unknown — consumers must render "unknown" rather than
   * parsing an empty string into a NaN → fake 0ms duration.
   */
  readonly startedAt?: string;
  readonly endedAt: string | undefined;
  readonly toolCallCount: number;
  /** False means the numeric count is a placeholder, not evidence of zero tool calls. */
  readonly toolCallCountKnown?: boolean;
  readonly transcript: readonly Block[];
  readonly orphaned?: boolean;
}

export type SubagentLifecycleEvent =
  | 'spawned'
  | 'resumed'
  | 'sent'
  | 'completed'
  | 'failed'
  | 'cancelled';

/**
 * Compact one-line lifecycle entry for a subagent (G-4 dual-form timeline):
 * status dot + name + event + time, click jumps to the agent page. Each
 * lifecycle event lands in place at its own timestamp; the full SubagentBlock
 * card coexists for the currently active run and collapses to its own compact
 * form once terminal. GUI-local model — the wire contract only carries task
 * entities, taskrefs, and tool-frame agentRefs; events are derived at
 * projection time.
 */
export interface SubagentEventBlock {
  readonly kind: 'subagent-event';
  readonly id: string;
  readonly contentSource?: import('@kiki/transcript').ContentSource;
  readonly subagentId: string;
  readonly parentAgentId: string | undefined;
  readonly name: string;
  readonly event: SubagentLifecycleEvent;
  readonly status: SubagentBlock['status'];
  readonly at: string | undefined;
  readonly turnId?: string;
  readonly error?: string;
  readonly message?: string;
  readonly messageId?: string;
  readonly delivery?: 'queued' | 'delivered';
  readonly deliveredAt?: string;
  /**
   * Tool call that triggered this entry (sent/resumed). When the triggering
   * ToolBlock is on the page, the entry anchors right after it instead of
   * racing the timeline sort (equal timestamps would otherwise order
   * `subagent-event-…` before `tool-…`, inverting cause and effect).
   */
  readonly anchorToolCallId?: string;
}

export interface CompactionHistoryEntry {
  readonly id: string;
  readonly markerId?: string;
  readonly createdAt?: string;
  readonly startedAt?: string;
  readonly source?: 'auto' | 'manual';
  readonly reasonCodes?: readonly string[];
  readonly summary?: string;
  readonly summaryPending?: boolean;
}

export interface CompactionMetrics {
  readonly beforeTokens?: number;
  readonly afterTokens?: number;
  readonly beforeMessages?: number;
  readonly afterMessages?: number;
}

export interface NoticeBlock {
  readonly markerKind?: string;
  readonly goalChange?: import('@kiki/transcript').GoalMarkerChange;
  readonly planRevision?: {
    readonly version?: number;
    readonly path?: string;
    readonly id?: string;
  };
  readonly modelSwitchFrom?: string;
  readonly modelSwitchTo?: string;
  readonly compactionMetrics?: CompactionMetrics;
  readonly markerId?: string;
  readonly summary?: string;
  readonly summaryPending?: boolean;
  readonly errorDetails?: string;
  readonly compactionPhase?: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  readonly compactionFailure?: string;
  readonly compactionHistory?: readonly CompactionHistoryEntry[];
  readonly modelSwitch?: {
    readonly change?: 'model' | 'context' | 'effort' | 'resume' | 'binding';
    readonly operationId: string;
    readonly mode: 'direct' | 'compact' | 'fresh';
    readonly state: 'pending' | 'preparing' | 'completed' | 'failed' | 'cancelled';
    readonly from: string;
    readonly to: string;
    readonly summaryGenerated?: boolean;
    readonly windowEpoch?: number;
    readonly error?: { readonly code: string; readonly message: string };
  };
  readonly branchBase?: {
    readonly seedMode: 'fresh' | 'compact' | 'verbatim';
    readonly sourceAgentId: string;
    readonly inheritedMessages: number;
    readonly baseTurnId?: number;
  };
  readonly kind: 'notice';
  readonly id: string;
  readonly text: string;
  readonly tone: 'neutral' | 'danger';
  readonly createdAt?: string;
  readonly turnId?: string;
  readonly i18n?: { readonly key: I18nKey; readonly params?: I18nParams };
  readonly reasonCodes?: readonly string[];
  readonly markerRepeatCount?: number;
  /** External-engine runtime fact the GUI renders as a quiet in-turn note, not a divider. */
  readonly executor?: ExecutorNote;
  /**
   * Text an external client saved into this session (`external.text`). It is
   * the client's own record, never a `user`/`assistant` turn, so it keeps its
   * kind and source instead of borrowing the role it is not.
   */
  readonly externalText?: ExternalTextNote;
  /**
   * Set on the single `notice-prompt-outcomes-earlier` row: settled prompts
   * whose messages sit in history pages that are not loaded yet.
   */
  readonly earlierPromptOutcomes?: readonly EarlierPromptOutcome[];
  /**
   * Background task reference metadata (`media`, `other`, etc.) when this
   * notice was projected from a `taskref` item.
   */
  readonly taskRef?: {
    readonly taskId: string;
    readonly kind?: string;
    readonly state?: string;
  };
}

/**
 * External-engine records carried by a notice: a prompt-delivery status
 * (`executor.prompt.delivery`), an engine compaction, a whole-turn diff, or an
 * update Kiki could not map. `queued` is not delivered and never shown as such.
 */
export type ExecutorNote =
  | {
      readonly kind: 'hint';
      readonly method: 'native_steer' | 'next_turn_preamble' | 'undelivered';
      readonly status: 'delivered' | 'queued' | 'undelivered';
      readonly origin?: string;
    }
  | { readonly kind: 'compaction' }
  | { readonly kind: 'diff'; readonly diff: string }
  | { readonly kind: 'unknown'; readonly updateType?: string; readonly method?: string; readonly payload?: unknown }
  | {
      /**
       * The engine's own context accounting for its turn
       * (`executor.runtime.update` kind `usage`). It stays inside the engine's
       * turn and is labelled as the engine's, because the numbers describe the
       * engine's window, not Kiki's.
       */
      readonly kind: 'usage';
      readonly used: number;
      readonly size?: number;
    }
  | {
      /**
       * A session fact the engine reported that nothing else in the UI carries:
       * the identity it is actually running, or an image it dropped instead of
       * sending on. `observed` is the engine's own report — shown as what the
       * engine is running, never written back as a Kiki model choice.
       */
      readonly kind: 'session';
      readonly observed?: {
        readonly source?: string;
        readonly model?: string;
        readonly provider?: string;
        readonly version?: string;
      };
      readonly droppedImage?: {
        readonly reason?: string;
        readonly notes?: readonly string[];
      };
    };

/**
 * A text record an external client saved on purpose. `kind` is the client's
 * own claim about what the text is — a `user_excerpt` is the client handing
 * over what the user said there, never the user speaking in this session —
 * and `source` keeps the record attributable when the session outlives the
 * connection.
 */
export type ExternalTextNote = {
  readonly recordId: string;
  /**
   * The transcript marker's own id, exactly as the store holds it — not the
   * `agent-marker-…` display id derived from it. A long body is read back
   * through a content ref addressed to this id, and the server rejects
   * anything that is not the real marker.
   */
  readonly markerId: string;
  readonly kind: 'note' | 'user_excerpt' | 'assistant_excerpt' | 'handoff';
  readonly text: string;
  readonly title?: string;
  readonly sourceUrl?: string;
  readonly clientTime?: string;
  readonly source: {
    readonly driver: 'external';
    readonly connectionId: string;
    readonly clientName: string;
    readonly sessionRef: string;
  };
  readonly turn?: number;
};

export interface ApprovalResolution {
  readonly decision: ApprovalDecision | 'expired' | 'resolved_elsewhere';
  readonly resolvedAt: string;
  /** Set when an automatic reviewer (Approve-for-me mode) made the decision. */
  readonly reviewer?: ApprovalReviewer;
  /** User rejection note or plan revision feedback, when provided. */
  readonly feedback?: string;
  /** Plan review option chosen when resolving a plan_review approval. */
  readonly selectedLabel?: string;
}

export interface ApprovalReviewer {
  readonly backend: 'model' | 'jev';
  readonly reason: string;
  readonly confidence: number;
}

export interface ApprovalBlock {
  readonly kind: 'approval';
  readonly id: string;
  readonly request: ApprovalRequest;
  readonly resolution: ApprovalResolution | undefined;
  readonly requestContentPending?: boolean;
  readonly originAgentId?: string;
  readonly originUnknown?: boolean;
}

export type QuestionOutcome =
  | { readonly kind: 'answered'; readonly at: string; readonly answers?: Readonly<Record<string, string>> }
  | { readonly kind: 'dismissed'; readonly at: string }
  | { readonly kind: 'cancelled'; readonly at: string; readonly reason?: string }
  | { readonly kind: 'resolvedElsewhere'; readonly at: string }
  | { readonly kind: 'unavailable'; readonly at: string }
  | { readonly kind: 'expired' };

export interface QuestionBlock {
  readonly kind: 'question';
  readonly id: string;
  readonly request: QuestionRequest;
  readonly outcome: QuestionOutcome | undefined;
  readonly originAgentId?: string;
  readonly originUnknown?: boolean;
}

export type Block =
  | UserBlock
  | SystemReminderBlock
  | SystemBlock
  | SkillBlock
  | AssistantBlock
  | ThinkingBlock
  | ToolBlock
  | MessageBlock
  | ShellBlock
  | SubagentBlock
  | SubagentEventBlock
  | NoticeBlock
  | ApprovalBlock
  | QuestionBlock;

export interface TodoItem {
  readonly title: string;
  readonly status: string;
}

export interface SessionCursorState {
  readonly seq: number;
  readonly epoch: string | undefined;
}

export interface TurnTailInfo {
  readonly turnId: string;
  readonly state?: string;
  /**
   * Why a `cancelled` turn ended: `user` (an explicit stop), `aborted`,
   * `recovery` (found unfinished after a restart), or `unknown` (older
   * records without provenance). Absent on other states.
   */
  readonly cancellation?: 'user' | 'aborted' | 'recovery' | 'unknown';
  readonly error?: string;
  readonly errorDetails?: string;
  readonly endedAt: string;
  readonly durationMs: number | undefined;
  readonly ttftMs: number | undefined;
  readonly usage: WireTokenUsage | undefined;
  readonly tokensPerSecond: number | undefined;
}

/**
 * External-executor provenance of one turn, projected from the supplemental
 * `executor.turn.metadata` wire record onto `TranscriptTurn.execution`
 * (design: analyses/systems/2026-08-28-kiki-external-harness-engine-design.md
 * §8). GUI-local structural type — the transcript contract lands in
 * `packages/transcript` separately; fields are validated at projection time.
 */
export interface TurnExecutionInfo {
  readonly executorId: string;
  readonly protocol: string;
  readonly resumeMode: string | undefined;
  /** How the profile instructions reached the engine (`first_prompt_preamble`, `system_prompt_override`, …). */
  readonly profileDelivery?: string;
  readonly fidelity: 'full' | 'degraded';
  /** Stable loss codes (e.g. `tool_output_summary_only`); open set. */
  readonly losses: readonly string[];
}

/**
 * A provider retry in flight on the live turn's running step. Present only
 * while the engine is backing off between attempts; cleared by the step's
 * next upsert (progress or terminal), so the status line can name the wait
 * instead of showing minutes of unexplained silence.
 */
export interface TurnRetryInfo {
  readonly failedAttempt: number;
  readonly maxAttempts: number;
  readonly delayMs: number;
  readonly errorName?: string;
  readonly errorMessage?: string;
  readonly statusCode?: number;
}

/** Kind of a windowed global entity whose full body is read on demand. */
export type TranscriptDetailKind = 'task' | 'attachment' | 'prompt';

/** Load state of one on-demand detail read (absent = not requested). */
export type TranscriptDetailStatus =
  | { readonly status: 'loading' }
  | { readonly status: 'error'; readonly message: string };

/** `${kind}:${id}` — the key of {@link SessionViewState.detailLoads}. */
export function transcriptDetailKey(kind: TranscriptDetailKind, id: string): string {
  return `${kind}:${id}`;
}

/**
 * Where a loaded turn is missing content, as far as the client knows.
 * - `start`: before the first held step (and the turn's opening, when it has
 *   none): the beginning of the turn is not loaded.
 * - `between`: a head and a tail of the turn were read separately; what is
 *   missing lies right after the step `afterStepId`.
 * - `turn`: the place is unknown; treat the whole turn as not loaded.
 *
 * `reason` is `partial` when a bounded source window cut the turn, and
 * `stale` when the turn changed while this client received it below the
 * timeline's grade (or not at all), so what is held may be out of date
 * anywhere in it.
 */
export interface TurnGap {
  readonly at: 'start' | 'between' | 'turn';
  readonly afterStepId?: string;
  readonly reason: 'partial' | 'stale';
}

export type DurableIngressItem = import('@kiki/protocol').PromptItem & {
  readonly agent_id?: string;
};

export interface SessionViewState {
  readonly contentRefs?: readonly import('@kiki/transcript').ContentRef[];
  readonly version: number;
  readonly transcriptResetVersion: number;
  readonly sessionId: string;
  readonly session: Session | undefined;
  readonly blocks: readonly Block[];
  readonly cursor: SessionCursorState;
  readonly busy: boolean;
  readonly turnStartedAt: number | undefined;
  readonly turnFirstTokenAt: number | undefined;
  readonly turnTail: TurnTailInfo | undefined;
  readonly turnTerminals?: Readonly<Record<string, TurnTailInfo>>;
  /**
   * Turn ids the loaded transcript reports as failed. A failed turn wrote
   * whatever it wrote before stopping, so a view that speaks "the reply" must
   * exclude these turns by their own state — not by the latest tail, which
   * covers one turn, and not by a prompt record, which can sit outside the
   * loaded window.
   */
  readonly failedTurnIds?: readonly string[];
  readonly deliveredAgentMessages?: Readonly<Record<string, string>>;
  readonly lostTaskCount?: number;
  readonly turnRetry: TurnRetryInfo | undefined;
  readonly pendingInteraction: SessionPendingInteraction;
  readonly activePromptId: string | undefined;
  /** Running engine prompt, independent of whether its origin has a visible prompt row. */
  readonly abortablePromptId: string | undefined;
  /** Running main-agent turn, including steps admitted without a prompt record. */
  readonly abortableTurnId: number | undefined;
  readonly queuedPromptIds: readonly string[];
  readonly promptQueueHold: { readonly reason: 'recovery'; readonly count: number } | undefined;
  /**
   * Per-queued-prompt scheduling state (effective `append_timing` plus the
   * scheduling `revision` used as the optimistic-concurrency token for
   * `:timing`). Keyed by promptId; entries only exist while the prompt is
   * queued.
   */
  readonly queuedPromptMeta: Readonly<Record<string, QueuedPromptMeta>>;
  /** Server-owned durable ingress records retained while cold-session admission recovers. */
  readonly durableIngress?: readonly DurableIngressItem[];
  readonly model: string | undefined;
  /** Model alias last projected from the canonical transcript (`meta.agent.model`). */
  readonly transcriptModel?: string;
  readonly profile: string | undefined;
  readonly thinkingEffort: string | undefined;
  /** Thinking effort last projected from the canonical transcript (`meta.agent.thinkingEffort`). */
  readonly transcriptThinkingEffort?: string;
  readonly permissionMode: PermissionMode | undefined;
  readonly planMode: boolean;
  readonly goal: GoalSnapshot | null | undefined;
  readonly goalUpdatedAt: string | undefined;
  readonly contextTokens: number | undefined;
  readonly maxContextTokens: number | undefined;
  readonly contextBreakdown: ContextBreakdown | undefined;
  readonly usage: UsageStatus | undefined;
  /** turnId → external-executor provenance for turns that ran off-kiki. */
  readonly turnExecutions: Readonly<Record<string, TurnExecutionInfo>>;
  readonly todos: readonly TodoItem[];
  readonly todoNotes: TranscriptTodoNotes | undefined;
  readonly todoNotesMeta: TranscriptTodoNotesMeta | undefined;
  readonly todoNotesStatus: TranscriptTodoNotesStatus | undefined;
  /** Last todo entity-page provenance; a new baseline clears it and supplies historyRead instead. */
  readonly todoRead: TranscriptRead | undefined;
  readonly tasks: readonly Task[];
  /**
   * Compact REST snapshot roster (`snapshot.subagents`). Display fallback for
   * inline cards / Agent Tree when the child transcript is not folded on cold
   * open. Never used to invent cards that are not on the current page.
   */
  readonly snapshotSubagents: readonly SnapshotSubagent[];
  readonly agentCounts?: import('@kiki/protocol').SessionAgentCounts;
  /**
   * How much of each global collection the last windowed reset carried.
   * Undefined for servers that send the full collections.
   */
  readonly globalCoverage: TranscriptGlobalCoverage | undefined;
  /** On-demand detail reads in flight or failed, keyed by {@link transcriptDetailKey}. */
  readonly detailLoads: Readonly<Record<string, TranscriptDetailStatus>>;
  readonly resyncing: boolean;
  readonly resyncFailed: boolean;
  readonly resyncAttempt: number;
  readonly resyncError?: {
    readonly message: string;
    readonly code?: number;
    readonly requestId?: string;
    readonly retryable: boolean;
  };
  readonly loaded: boolean;
  /**
   * The main agent transcript has projected at least one snapshot/reset. The
   * session shell (`applyTranscriptShell`) flips `loaded` without any
   * transcript data, so consumers that reason about transcript-carried state
   * (queue contents, goal meta) must gate on this instead.
   */
  readonly transcriptReady: boolean;
  readonly loadError: string | undefined;
  /**
   * More history can be loaded above the oldest loaded row: older turns, a
   * truncated step prefix of the oldest turn, or an oldest turn whose
   * structure is incomplete.
   */
  readonly hasMoreHistory: boolean;
  /**
   * Loaded turns that are not complete: exactly the keys of `turnGaps`, in
   * timeline order. A bounded source window held only part of them
   * (`stepsPartial`), or they changed while this client received them below
   * the timeline's grade. Reading a turn's `steps` (`beginContentRead`)
   * completes it. The array keeps its identity while the set is unchanged, so
   * it can be a memo key.
   */
  readonly incompleteTurnIds: readonly string[];
  readonly nonUserTurnIds?: readonly string[];
  /**
   * Where each incomplete loaded turn is missing content, by turn id (see
   * {@link TurnGap}); absent or empty when every loaded turn is complete. The
   * object keeps its identity while unchanged.
   */
  readonly turnGaps?: Readonly<Record<string, TurnGap>>;
  /**
   * The timeline is shown from what the window holds while a raised baseline
   * is on its way (the grade was lowered — main while a subagent page was
   * open, a parked session — and raised again). Turns updated meanwhile are in
   * `turnGaps` as `stale`; everything else is current as of the last baseline.
   */
  readonly refreshing?: boolean;
  readonly historyCoverageKind: 'full' | 'tail' | 'unknown' | undefined;
  readonly historyRead: TranscriptRead | undefined;
  readonly oldestMessageId: string | undefined;
  readonly loadingOlder: boolean;
  readonly fetchedOlder: boolean;
  readonly olderError: string | undefined;
}

export function createViewState(sessionId: string): SessionViewState {
  return {
    version: 0,
    transcriptResetVersion: 0,
    sessionId,
    session: undefined,
    blocks: [],
    cursor: { seq: 0, epoch: undefined },
    busy: false,
    turnStartedAt: undefined,
    turnFirstTokenAt: undefined,
    turnTail: undefined,
    turnRetry: undefined,
    pendingInteraction: 'none',
    activePromptId: undefined,
    abortablePromptId: undefined,
    abortableTurnId: undefined,
    queuedPromptIds: [],
    promptQueueHold: undefined,
    queuedPromptMeta: {},
    durableIngress: [],
    model: undefined,
    profile: undefined,
    thinkingEffort: undefined,
    permissionMode: undefined,
    planMode: false,
    goal: undefined,
    goalUpdatedAt: undefined,
    contextTokens: undefined,
    maxContextTokens: undefined,
    contextBreakdown: undefined,
    usage: undefined,
    turnExecutions: {},
    todos: [],
    todoNotes: undefined,
    todoNotesMeta: undefined,
    todoNotesStatus: undefined,
    todoRead: undefined,
    tasks: [],
    snapshotSubagents: [],
    globalCoverage: undefined,
    detailLoads: {},
    resyncing: false,
    resyncFailed: false,
    resyncAttempt: 0,
    loaded: false,
    transcriptReady: false,
    loadError: undefined,
    hasMoreHistory: false,
    incompleteTurnIds: [],
    nonUserTurnIds: [],
    historyCoverageKind: undefined,
    historyRead: undefined,
    oldestMessageId: undefined,
    loadingOlder: false,
    fetchedOlder: false,
    olderError: undefined,
  };
}

export interface FloorEntry {
  readonly blockId: string;
  readonly preview: string;
}

export interface QueuedPromptMeta {
  readonly runtimeControls?: import('@kiki/transcript').TranscriptPromptRuntimeControls;
  readonly appendTiming: DeferredAppendTiming;
  readonly revision?: number;
  readonly userMessageId?: string;
  readonly steerAccepted?: boolean;
  readonly deliveryReason?: PromptDeliveryReason;
  readonly originKind?: 'cron_job';
  readonly content?: Message['content'];
  /**
   * The scheduled origin's delivery mode. Absent on records the server
   * admitted before modes existed; those stay ordinary FIFO.
   */
  readonly cronDeliveryMode?: CronDeliveryMode;
  /**
   * The engine's shared queue-order slot (model-switch control items occupy
   * slots in the same sequence). Absent for locally echoed prompts that the
   * server has not parked yet.
   */
  readonly queuePosition?: number;
}

export interface QueuedPromptPreview {
  readonly runtimeControls?: import('@kiki/transcript').TranscriptPromptRuntimeControls;
  readonly promptId: string;
  readonly userMessageId?: string;
  readonly text: string;
  readonly presentation?: import('@kiki/transcript').TextPresentation;
  readonly originKind?: 'cron_job';
  readonly steerAccepted?: boolean;
  readonly deliveryReason?: PromptDeliveryReason;
  /** Scheduled delivery mode; absent on a legacy cron record, which reads FIFO. */
  readonly cronDeliveryMode?: CronDeliveryMode;
  readonly media?: readonly MediaRef[];
  readonly content?: Message['content'];
  /** Effective append timing; absent on older servers, displays as agent_idle. */
  readonly appendTiming?: DeferredAppendTiming;
  readonly revision?: number;
  /** Shared queue-order slot, when the server has parked the prompt. */
  readonly queuePosition?: number;
}

export interface SpawnInstruction {
  readonly text: string;
  readonly source: 'transcript' | 'spawn-call';
  readonly turnId?: string;
  readonly duplicateBlockIds: readonly string[];
}

export function bump(state: SessionViewState, patch: Partial<SessionViewState>): SessionViewState {
  return { ...state, ...patch, version: state.version + 1 };
}
