import { createDecorator } from '#/_base/di/instantiation';
import type { Hooks } from '#/hooks';
import type { TaskOrigin } from '#/agent/contextMemory/types';
import type { ITaskHandle } from '#/app/task/task';
import type { IDisposable } from '#/_base/di/lifecycle';
import type { Event } from '#/_base/event';
import type { MediaTaskInfo } from './types';
import type {
  AgentTask,
  AgentTaskInfo,
  AgentTaskInfoBase,
  AgentTaskStatus,
  TaskLifetime,
} from './types';

export { AgentTaskPersistence } from './persist';
export type {
  AgentTask,
  AgentTaskInfo,
  AgentTaskInfoBase,
  AgentTaskReceipt,
  AgentTaskKind,
  AgentTaskStatus,
  TaskLifetime,
} from './types';

export interface AgentTaskLoadOptions {
  readonly replace?: boolean;
}

export interface AgentTaskOutputSnapshot {
  readonly outputPath?: string;
  readonly outputSizeBytes: number;
  readonly previewBytes: number;
  readonly truncated: boolean;
  readonly fullOutputAvailable: boolean;
  readonly preview: string;
}

export interface AgentTaskRetentionStats {
  readonly activeTaskCount: number;
  readonly cachedOutputCount: number;
  readonly retainedOutputBytes: number;
  readonly taskOutputSizes: readonly number[];
}

export interface AgentTaskOutputPage {
  readonly outputPath: string;
  readonly offset: number;
  readonly nextOffset: number;
  readonly totalBytes: number;
  readonly hasMore: boolean;
  readonly text: string;
}

export interface RegisterAgentTaskOptions {
  readonly detached?: boolean;
  readonly lifetime?: TaskLifetime;
  readonly timeoutMs?: number;
  readonly detachTimeoutMs?: number;
  readonly detachTimeoutMode?: 'post_detach' | 'total_budget';
  readonly autoBackgroundOnTimeout?: boolean;
  readonly signal?: AbortSignal;
  readonly steerSignal?: AbortSignal;
  readonly ownerTurnId?: number;
  readonly terminalNotificationSuppressed?: boolean;
  /** Preallocated by a transactional adapter before the task starts. */
  readonly taskId?: string;
  /** Keep the task private until a transactional caller commits registration. */
  readonly deferVisibility?: boolean;
}

export type ForegroundTaskReleaseReason = 'detached' | 'timeout_detached' | 'terminal';

export interface AgentTaskTrackOptions {
  readonly idPrefix?: string;
  readonly description: string;
  readonly detached?: boolean;
  readonly lifetime?: TaskLifetime;
  readonly timeoutMs?: number;
  readonly detachTimeoutMs?: number;
  readonly detachTimeoutMode?: 'post_detach' | 'total_budget';
  readonly autoBackgroundOnTimeout?: boolean;
  readonly signal?: AbortSignal;
  readonly steerSignal?: AbortSignal;
  readonly forceStop?: () => Promise<void>;
  readonly onDetach?: () => void;
  readonly toInfo: (base: AgentTaskInfoBase) => AgentTaskInfo;
}

export interface IAgentTaskEntry {
  readonly taskId: string;
  readonly onDidDetach: Promise<ForegroundTaskReleaseReason>;
}

export interface AgentTaskNotificationContext {
  readonly notificationType: string;
  readonly title: string;
  readonly body: string;
  readonly severity: 'info' | 'warning';
  readonly sourceKind: string;
  readonly sourceId: string;
}

export interface AgentTaskWaitDelivery {
  readonly taskId: string;
  readonly status: AgentTaskStatus;
}

export interface AgentTaskNotificationDeliveryContext {
  readonly origin: TaskOrigin;
  readonly signal?: AbortSignal;
}

export function timingBlockerScope(info: Pick<AgentTaskInfo, 'kind' | 'lifetime'>): 'agent' | 'finite_task' | undefined {
  if (info.kind === 'agent') return 'agent';
  if ((info.kind === 'process' || info.kind === 'media') && info.lifetime !== 'service') return 'finite_task';
  return undefined;
}

export interface IAgentTaskService {
  readonly _serviceBrand: undefined;
  readonly hooks: Hooks<{ onWillConsumeNotification: AgentTaskNotificationDeliveryContext }>;
  /** Invalidates work facts after task execution, restoration or terminal-delivery state changes. */
  readonly onDidChangeWork?: Event<void>;

  track(handle: ITaskHandle, options: AgentTaskTrackOptions): IAgentTaskEntry;
  allocateTaskId?(idPrefix: string): string;
  registerTask(task: AgentTask, options?: RegisterAgentTaskOptions): string;
  /** Persist and notify an already settled result without admitting new background work. */
  recordCompletedTask(info: AgentTaskInfo & { readonly status: Exclude<AgentTaskStatus, 'running'> }, finalOutput: string): Promise<void>;
  registerMediaRecovery?(handler: (info: MediaTaskInfo) => Promise<AgentTask | undefined>): IDisposable;
  resumeRestoration?(): Promise<void>;
  commitTaskRegistration?(taskId: string): void;
  rollbackTaskRegistration?(taskId: string, reason?: unknown): Promise<void>;
  getTask(taskId: string): AgentTaskInfo | undefined;
  getTaskSnapshot(taskId: string): Promise<AgentTaskInfo | undefined>;
  findPausedAgentTask(agentId: string, taskId?: string): Promise<AgentTaskInfo | undefined>;
  settlePausedAgentTask?(taskId: string, reason: string): Promise<AgentTaskInfo | undefined>;
  list(activeOnly?: boolean, limit?: number, offset?: number): readonly AgentTaskInfo[];
  count?(activeOnly?: boolean): number;
  hasUnfinishedWork(includeRestoration?: boolean): boolean;
  hasWorkPreventingPausedExit?(): boolean;
  hasPendingWakeNotification?(): boolean;
  /** True while tasks, cleanup, terminal notification handoff, or restoration still block deferred prompt timing. */
  hasTimingBlocker?(timing: 'subagents_done' | 'tasks_done'): boolean;
  checkpointExecutionWait(taskId: string): Promise<void>;
  restoreExecutionWait(taskId: string): Promise<void>;
  persistOutput(taskId: string): void;
  getOutputSnapshot(
    taskId: string,
    maxPreviewBytes: number,
  ): Promise<AgentTaskOutputSnapshot>;
  getOutputPage(taskId: string, offset: number, maxBytes: number): Promise<AgentTaskOutputPage | undefined>;
  readOutput(taskId: string, tail?: number): Promise<string>;
  suppressTerminalNotification(taskId: string): Promise<void>;
  /**
   * Silence every terminal notification in this agent scope from now on — the
   * teardown path calls it before stopping tasks, so a task that settles after
   * the agent is gone (or while it is being torn down) never notifies the
   * model or fires the notification hook.
   *
   * One-shot and irreversible: it arms a scope-wide latch plus aborts the
   * notifications already queued on the loop, and nothing re-arms the scope.
   * Only call it when the scope is going away; calling it on a live agent
   * permanently mutes every background-task notification for that scope.
   */
  suppressAllTerminalNotifications(): Promise<void>;
  markTasksDeliveredViaWait(tasks: readonly AgentTaskWaitDelivery[], toolCallId?: string, signal?: AbortSignal): void;
  /** Temporarily defers standalone task wake-up turns while a history rewrite quiesces this agent. */
  beginHistoryRewrite?(): IDisposable;
  detach(taskId: string): AgentTaskInfo | undefined;
  stop(taskId: string, reason?: string): Promise<AgentTaskInfo | undefined>;
  stopByUser(taskId: string): Promise<AgentTaskInfo | undefined>;
  stopForSessionClose?(taskId: string, reason?: string): Promise<AgentTaskInfo | undefined>;
  stopAll(reason?: string): Promise<readonly AgentTaskInfo[]>;
  stopAllOnExit(reason: string): Promise<readonly AgentTaskInfo[]>;
  wait(
    taskId: string,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<AgentTaskInfo | undefined>;
  waitForForegroundRelease(
    taskId: string,
  ): Promise<ForegroundTaskReleaseReason | undefined>;
  getRetentionStats?(): AgentTaskRetentionStats;
}

export const IAgentTaskService =
  createDecorator<IAgentTaskService>('agentTaskService');
