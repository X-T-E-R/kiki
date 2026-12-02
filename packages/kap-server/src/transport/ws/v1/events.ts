import type { z } from 'zod';

import type { ContextMessage, LoopRecordedEvent } from '@kiki/agent-core-v2';
import {
  type agentEventSchema,
  type MessageContent,
  type ContextBreakdown,
  type Session,
  type SessionAttentionCursor,
  type SessionPendingInteraction,
  type Workspace,
  type PluginWsTopicEvent,
  type PortableSpacesChangedEvent,
  type RemoteConnectionsChangedEvent,
  type RoomChangedEvent,
} from '@kiki/protocol';
import type { PermissionMode } from '@kiki/agent-core-v2/agent/permissionPolicy/types';
import type { UsageStatus } from '@kiki/agent-core-v2/agent/usage/usage';
import type { AgentPhase } from '../../../services/legacyStatus/legacyStatus';
import type { ConfigResponse } from '../../../protocol/rest-config';

export type { PluginWsTopicEvent, PortableSpacesChangedEvent, RemoteConnectionsChangedEvent };

export interface AgentStatusUpdatedEvent {
  readonly type: 'agent.status.updated';
  readonly model?: string;
  readonly modelName?: string;
  readonly thinkingEffort?: string;
  readonly contextTokens?: number;
  readonly maxContextTokens?: number;
  readonly contextUsage?: number;
  readonly contextBreakdown?: ContextBreakdown;
  readonly planMode?: boolean;
  readonly permission?: PermissionMode;
  readonly usage?: UsageStatus;
  readonly phase?: AgentPhase;
}

export interface AgentCreatedEvent {
  readonly type: 'agent.created';
}

export interface AgentDisposedEvent {
  readonly type: 'agent.disposed';
}

export interface SessionMetaUpdatedEvent {
  readonly type: 'session.meta.updated';
  readonly title?: string;
  readonly patch?: Record<string, unknown>;
}

export interface SessionWorktreeChangedEvent {
  readonly type: 'session.worktree.changed';
  readonly worktreeId: string;
  readonly state: string;
  readonly inspection?: unknown;
}

export interface SessionCreatedEvent {
  readonly type: 'event.session.created';
  readonly session: Session;
}

export interface SessionHistoryRewrittenEvent {
  readonly type: 'event.session.history_rewritten';
  readonly reason: 'edit_resend' | 'regenerate';
  readonly target_message_id: string;
}

export interface WorkspaceCreatedEvent {
  readonly type: 'event.workspace.created';
  readonly workspace: Workspace;
}

export interface WorkspaceUpdatedEvent {
  readonly type: 'event.workspace.updated';
  readonly workspace: Workspace;
}

export interface WorkspaceDeletedEvent {
  readonly type: 'event.workspace.deleted';
  readonly workspace_id: string;
  readonly root: string;
}

export interface SessionWorkChangedEvent {
  readonly type: 'event.session.work_changed';
  readonly busy: boolean;
  readonly executing?: boolean;
  readonly cleanup_pending?: boolean;
  readonly main_turn_active?: boolean;
  readonly pending_interaction?: SessionPendingInteraction;
  readonly last_turn_reason?: 'completed' | 'cancelled' | 'failed';
  readonly attention_cursor?: SessionAttentionCursor;
}

type LegacySessionStatus =
  | 'idle'
  | 'running'
  | 'awaiting_approval'
  | 'awaiting_question'
  | 'aborted';

export interface SessionStatusChangedEvent {
  readonly type: 'event.session.status_changed';
  readonly status: LegacySessionStatus;
  readonly previous_status: LegacySessionStatus;
  readonly current_prompt_id?: string;
}

export interface ConfigChangedEvent {
  readonly type: 'event.config.changed';
  readonly changedFields: string[];
  readonly config: ConfigResponse;
}

export interface ConfigWarningItem {
  readonly domain?: string;
  readonly message: string;
}

/**
 * Global config warnings (deprecated keys / env vars in use, invalid
 * sections). Pushed live to every connection whenever the config service's
 * warning set changes; an empty `warnings` array means the last warning
 * cleared. Late joiners are not replayed — pull current warnings via the
 * config diagnostics RPC surface instead.
 */
export interface ConfigWarningEvent {
  readonly type: 'event.config.warning';
  readonly warnings: readonly ConfigWarningItem[];
}

/**
 * Plugin set mutation (install / enable / disable / remove from any client).
 * Bare fan-out signal — clients re-read the plugins REST surface.
 */
export interface PluginChangedEvent {
  readonly type: 'event.plugin.changed';
}

/**
 * Persona directory or state mutation (create / edit / archive / delete /
 * home-session claim / visibility toggle / disk change). Global fan-out;
 * clients re-read the personas REST surface.
 */
export interface PersonaChangedEvent {
  readonly type: 'event.persona.changed';
}

/**
 * Model catalog mutation after provider discovery / OAuth model refresh.
 * Global fan-out; clients invalidate cached `/models` and `/providers` reads.
 */
export interface ModelCatalogChangedEvent {
  readonly type: 'event.model_catalog.changed';
  readonly changed: readonly {
    readonly provider_id: string;
    readonly provider_name: string;
    readonly added: number;
    readonly removed: number;
  }[];
  readonly unchanged: readonly string[];
  readonly failed: readonly { readonly provider: string; readonly reason: string }[];
}

/**
 * Capability install progress transition. Global fan-out; clients update the
 * row live and re-read the capability once it settles (`running: false`).
 */
export interface CapabilityChangedEvent {
  readonly type: 'event.capability.changed';
  readonly capability_id: string;
  readonly install: {
    readonly running: boolean;
    readonly step?: string;
    readonly percent?: number;
    readonly error?: string;
    readonly note?: string;
  };
}

export interface PromptSubmittedEvent {
  readonly type: 'prompt.submitted';
  readonly promptId: string;
  readonly userMessageId: string;
  readonly status: 'running' | 'queued' | 'blocked';
  readonly content: readonly MessageContent[];
  readonly createdAt: string;
}

export type TaskLifecycleStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'timed_out'
  | 'killed'
  | 'lost';

export interface TaskInfoBase {
  readonly taskId: string;
  readonly description: string;
  readonly status: TaskLifecycleStatus;
  readonly detached?: boolean;
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly stopReason?: string;
  readonly cleanupPending?: boolean;
  readonly terminalNotificationSuppressed?: boolean;
  readonly timeoutMs?: number;
}

export interface ProcessTaskInfo extends TaskInfoBase {
  readonly kind: 'process';
  readonly command: string;
  readonly pid: number;
  readonly exitCode: number | null;
}

export interface AgentTaskInfo extends TaskInfoBase {
  readonly kind: 'agent';
  readonly agentId?: string;
  readonly profile?: string;
}

export interface QuestionTaskInfo extends TaskInfoBase {
  readonly kind: 'question';
  readonly questionCount: number;
  readonly toolCallId?: string;
}

export type TaskInfo =
  | ProcessTaskInfo
  | AgentTaskInfo
  | QuestionTaskInfo;

/**
 * Legacy background-task lifecycle events (`background.task.started` /
 * `background.task.terminated`). The v2 engine emits `task.started` /
 * `task.terminated`; the broadcaster re-spells them onto these legacy names so
 * older clients see a consistent stream.
 */
export interface BackgroundTaskStartedEvent {
  readonly type: 'background.task.started';
  readonly info: TaskInfo;
}

export interface BackgroundTaskTerminatedEvent {
  readonly type: 'background.task.terminated';
  readonly info: TaskInfo;
}

type CoreStreamEvent = z.infer<typeof agentEventSchema>;

export interface ContextAppendLoopEvent {
  readonly type: 'context.append_loop_event';
  readonly event: LoopRecordedEvent;
}

export interface ContextSplicedEvent {
  readonly type: 'context.spliced';
  readonly start: number;
  readonly deleteCount: number;
  readonly messages: readonly ContextMessage[];
}

export type AgentEvent =
  | CoreStreamEvent
  | ContextAppendLoopEvent
  | ContextSplicedEvent
  | AgentStatusUpdatedEvent
  | AgentCreatedEvent
  | AgentDisposedEvent
  | SessionMetaUpdatedEvent
  | SessionWorktreeChangedEvent
  | SessionCreatedEvent
  | SessionHistoryRewrittenEvent
  | WorkspaceCreatedEvent
  | WorkspaceUpdatedEvent
  | WorkspaceDeletedEvent
  | SessionWorkChangedEvent
  | SessionStatusChangedEvent
  | ConfigChangedEvent
  | ConfigWarningEvent
  | PluginChangedEvent
  | PersonaChangedEvent
  | PluginWsTopicEvent
  | ModelCatalogChangedEvent
  | PortableSpacesChangedEvent
  | RemoteConnectionsChangedEvent
  | CapabilityChangedEvent
  | PromptSubmittedEvent
  | BackgroundTaskStartedEvent
  | BackgroundTaskTerminatedEvent
  | RoomChangedEvent;

export type Event = AgentEvent & {
  agentId: string;
  sessionId: string;
  readonly time?: number;
  readonly step?: number;
  readonly stepId?: string;
};

export const VOLATILE_EVENT_TYPES = [
  'assistant.delta',
  'thinking.delta',
  'tool.call.delta',
  'tool.progress',
  'shell.output',
  'shell.started',
  'shell.completed',
  'agent.status.updated',
  'event.capability.changed',
  'event.portable_spaces.changed',
  'event.remote_connections.changed',
  'event.plugin.topic',
  'session.meta.updated',
] as const;

export type VolatileEventType = (typeof VOLATILE_EVENT_TYPES)[number];

const volatileEventTypeSet: ReadonlySet<string> = new Set(VOLATILE_EVENT_TYPES);

/**
 * Volatile-vs-durable classification for the global / model event paths (the
 * agent path uses the local `isVolatileSignal` in the broadcaster instead).
 */
export function isVolatileEventType(type: string): type is VolatileEventType {
  return volatileEventTypeSet.has(type);
}
