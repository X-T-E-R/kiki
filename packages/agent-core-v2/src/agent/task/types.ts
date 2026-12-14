import type { CancellationSource } from '#/_base/utils/abort';

export type AgentTaskStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'timed_out'
  | 'killed'
  | 'lost';

export const SESSION_CLOSED_REASON = 'Session closed';

export const TERMINAL_STATUSES: ReadonlySet<AgentTaskStatus> = new Set<AgentTaskStatus>([
  'completed',
  'failed',
  'timed_out',
  'killed',
  'lost',
]);
export type AgentTaskSettlementStatus = 'completed' | 'failed' | 'timed_out' | 'killed';

export interface AgentTaskSettlement {
  readonly status: AgentTaskSettlementStatus;
  readonly stopReason?: string;
  readonly stopSource?: CancellationSource;
}

export type TaskLifetime = 'finite' | 'service';

export interface AgentTaskReceipt {
  readonly schemaVersion: 1;
  readonly path: string;
  readonly mediaType: 'text/plain; charset=utf-8';
  readonly bytes: number;
  readonly sha256: string;
  readonly contentState: 'final' | 'unavailable';
  readonly committedAt: string;
  readonly sourceTurnId?: number;
}

export interface AgentTaskInfoBase {
  readonly taskId: string;
  readonly description: string;
  readonly status: AgentTaskStatus;
  readonly detached?: boolean;
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly stopReason?: string;
  readonly stopSource?: CancellationSource;
  readonly cleanupPending?: boolean;
  readonly terminalNotificationSuppressed?: boolean;
  readonly timeoutMs?: number;
  readonly lifetime?: TaskLifetime;
  readonly ownerAgentId?: string;
  readonly ownerTurnId?: number;
  readonly goalId?: string;
  readonly receipt?: AgentTaskReceipt;
  readonly receiptVerification?: 'verified' | 'legacy_unverified' | 'invalid';
}

export interface ProcessTaskInfo extends AgentTaskInfoBase {
  readonly kind: 'process';
  readonly command: string;
  readonly pid: number;
  readonly exitCode: number | null;
}

export interface SubagentTaskInfo extends AgentTaskInfoBase {
  readonly kind: 'agent';
  readonly continued?: boolean;
  readonly sourceRef?: import('@kiki/protocol').AgentRunSource;
  readonly agentId?: string;
  readonly profile?: string;
  readonly parentToolCallId?: string;
  readonly model?: string;
  readonly thinkingEffort?: string;
  readonly thinkingEffortExplicit?: boolean;
  readonly parentSteering?: string;
  readonly executorId?: string;
  readonly executorProtocol?: string;
  readonly collaborationTaskName?: string;
  readonly collaborationAgentType?: string;
}

export interface QuestionTaskInfo extends AgentTaskInfoBase {
  readonly kind: 'question';
  readonly questionCount: number;
  readonly toolCallId?: string;
}

export interface MediaTaskInfo extends AgentTaskInfoBase {
  readonly kind: 'media';
  readonly jobId: string;
}

export type AgentTaskInfoByKind = {
  readonly process: ProcessTaskInfo;
  readonly agent: SubagentTaskInfo;
  readonly question: QuestionTaskInfo;
  readonly media: MediaTaskInfo;
};

export type AgentTaskKind = keyof AgentTaskInfoByKind;

export type AgentTaskInfo = AgentTaskInfoByKind[AgentTaskKind];

export interface AgentTaskSink {
  readonly signal: AbortSignal;
  appendOutput(chunk: string): void;
  setFinalOutput?(text: string): void;
  settle(settlement: AgentTaskSettlement): Promise<boolean>;
}

export interface AgentTask {
  readonly idPrefix: string;
  readonly kind: AgentTaskKind;
  readonly description: string;
  readonly timeoutMs?: number;

  start(sink: AgentTaskSink): void | Promise<void>;
  onDetach?(): void;
  forceStop?(): Promise<void>;
  toInfo(base: AgentTaskInfoBase): AgentTaskInfo;
  /**
   * The real terminal outcome this task already observed but could not publish
   * because its cleanup stayed unconfirmed. `AgentTaskService` keeps it until a
   * later stop confirms cleanup, so the late confirmation cannot rewrite an
   * exited run as stopped.
   */
  settledOutcome?(): AgentTaskSettlement | undefined;
}
