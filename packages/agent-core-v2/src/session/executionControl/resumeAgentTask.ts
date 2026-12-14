import { createHash } from 'node:crypto';
import type { ServiceIdentifier } from '#/_base/di/instantiation';
import type { IAgentScopeHandle } from '#/_base/di/scope';
import { toErrorDisplayMessage } from '#/_base/errors/errorMessage';
import { ILogService } from '#/_base/log/log';
import { Error2, ErrorCodes } from '#/errors';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import { IAgentExecutionService } from '#/agent/execution/execution';
import { IAgentLoopService, type Turn } from '#/agent/loop/loop';
import { IAgentProfileService } from '#/agent/profile/profile';
import { IAgentTaskService, type AgentTaskInfo } from '#/agent/task/task';
import { SESSION_CLOSED_REASON } from '#/agent/task/types';
import { SubagentTask } from '#/agent/tools/agent/subagent-task';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IAgentLifecycleService } from '#/session/agentLifecycle/agentLifecycle';
import { latestAssistantText, runAgentTurn } from '#/session/subagent/runAgentTurn';
import { mirrorAgentRun } from '#/session/subagent/mirrorAgentRun';
import type { AgentRunHandle, AgentRunRequest } from '#/session/subagent/subagent';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import {
  COLLABORATION_AGENT_TYPE_LABEL,
  COLLABORATION_LATEST_TASK_LABEL,
  COLLABORATION_TASK_NAME_LABEL,
} from '#/session/agentCollaboration/registry';
import type { ExecutionInFlightAgentTask } from './executionControl';

export const HOT_SWITCH_CONTINUATION_PROMPT =
  'The Kiki runtime restarted during hot-switch before your step completed; inspect your saved state and continue your current assignment.';

function isSessionCloseInterruptedTask(
  task: Pick<AgentTaskInfo, 'status' | 'stopSource' | 'stopReason' | 'terminalNotificationSuppressed'>,
): boolean {
  if (task.status !== 'killed') return false;
  if (task.stopSource !== undefined) return task.stopSource === 'session_close';
  return task.terminalNotificationSuppressed === true && task.stopReason === SESSION_CLOSED_REASON;
}

function optionalService<T>(handle: IAgentScopeHandle, token: ServiceIdentifier<T>): T | undefined {
  try {
    return handle.accessor.get(token);
  } catch {
    return undefined;
  }
}

function failureTaskIdFor(pauseOperationId: string, originalTaskId: string): string {
  const suffix = createHash('sha256').update(`${pauseOperationId}:${originalTaskId}`).digest('hex').slice(0, 8);
  return `agent-resume-failed-${suffix}`;
}

export async function recoverInterruptedAgentTask(
  parent: IAgentScopeHandle,
  child: IAgentScopeHandle | undefined,
  snapshot: ExecutionInFlightAgentTask,
  options: {
    readonly pauseOperationId: string;
    readonly childRunning?: boolean;
    readonly creationError?: unknown;
  },
): Promise<boolean> {
  const parentTasks = optionalService(parent, IAgentTaskService);
  if (parentTasks === undefined) return false;
  const activeParentTasks = parentTasks.list?.(true) ?? [];
  if (activeParentTasks.some(task => task.kind === 'agent' && task.taskId === snapshot.taskId)) {
    return false;
  }
  const metadata = optionalService(parent, ISessionMetadata);
  const childMeta = metadata === undefined
    ? undefined
    : metadata.peekAgent !== undefined
      ? metadata.peekAgent(snapshot.agentId)
      : metadata.snapshot().agents?.[snapshot.agentId];
  let existingTask = parentTasks.getTask?.(snapshot.taskId);
  if (existingTask === undefined && parentTasks.findPausedAgentTask !== undefined) {
    existingTask = await parentTasks.findPausedAgentTask(snapshot.agentId, snapshot.taskId);
  }
  if (existingTask !== undefined) {
    if (existingTask.status === 'completed' || existingTask.status === 'failed' || existingTask.status === 'timed_out') {
      return false;
    }
    if (existingTask.status === 'killed' && !isSessionCloseInterruptedTask(existingTask)) {
      return false;
    }
  }
  if (childMeta?.taskId === snapshot.taskId && childMeta.status === 'completed') {
    return false;
  }
  const activeForSameAgent = activeParentTasks.find(
    task => task.kind === 'agent' && task.agentId === snapshot.agentId && task.taskId !== snapshot.taskId,
  );
  if (activeForSameAgent !== undefined) {
    await notifyInterruptedAgentTaskFailure(
      parent,
      parentTasks,
      snapshot,
      existingTask,
      options.pauseOperationId,
      new Error2(
        ErrorCodes.AGENT_ALREADY_RUNNING,
        `Subagent "${snapshot.agentId}" already has an active task (${activeForSameAgent.taskId}); interrupted task "${snapshot.taskId}" was not restarted separately`,
      ),
    );
    return true;
  }
  if (options.childRunning === true) return false;
  if (options.creationError !== undefined || child === undefined) {
    await notifyInterruptedAgentTaskFailure(
      parent,
      parentTasks,
      snapshot,
      existingTask,
      options.pauseOperationId,
      options.creationError ?? new Error2(ErrorCodes.AGENT_NOT_FOUND, `Interrupted subagent "${snapshot.agentId}" could not be restored`),
    );
    return true;
  }
  const childExecution = optionalService(child, IAgentExecutionService);
  if (childExecution?.status().state === 'running' || childExecution?.status().state === 'starting') {
    return false;
  }
  const childLoop = optionalService(child, IAgentLoopService);
  if (childLoop?.status().state === 'running') {
    return false;
  }
  const controller = new AbortController();
  const promptId = `hot-switch-resume:${options.pauseOperationId}:${snapshot.taskId}`;
  const request: AgentRunRequest = {
    kind: 'prompt',
    prompt: HOT_SWITCH_CONTINUATION_PROMPT,
    promptId,
  };
  try {
    const run: AgentRunHandle = childExecution !== undefined
      ? await childExecution.run(request, { signal: controller.signal, parentReceiptManaged: true })
      : await runAgentTurn(child, request, { signal: controller.signal, parentReceiptManaged: true });
    const profileName = snapshot.profile ?? 'worker';
    const taskName = snapshot.collaborationTaskName ?? childMeta?.labels?.[COLLABORATION_TASK_NAME_LABEL];
    const agentType = snapshot.collaborationAgentType ?? childMeta?.labels?.[COLLABORATION_AGENT_TYPE_LABEL] ?? profileName;
    const resolveParentSteering = (): string | undefined => {
      try {
        return child.accessor.get(IAgentProfileService).getParentSteering?.();
      } catch {
        return undefined;
      }
    };
    const reuseTaskId = existingTask?.status === 'running' ? snapshot.taskId : undefined;
    let resolveTaskId!: (taskId: string | undefined) => void;
    const taskIdPromise = new Promise<string | undefined>((resolve) => {
      resolveTaskId = resolve;
    });
    const mirrored = mirrorAgentRun(parent, {
      agentId: child.id,
      turn: run.turn,
      completion: run.completion,
    }, {
      profileName,
      signal: controller.signal,
      cancel: (reason) => { controller.abort(reason); },
      deferStarted: reuseTaskId !== undefined,
      resolveTaskId: () => taskIdPromise,
    });
    let registeredTaskId: string;
    try {
      registeredTaskId = parentTasks.registerTask(new SubagentTask({
        agentId: child.id,
        name: taskName,
        sourceRef: snapshot.sourceRef,
        profileName,
        parentToolCallId: snapshot.parentToolCallId,
        model: snapshot.model,
        thinkingEffort: snapshot.thinkingEffort,
        thinkingEffortExplicit: snapshot.thinkingEffortExplicit,
        executorId: snapshot.executorId,
        executorProtocol: snapshot.executorProtocol,
        parentSteering: resolveParentSteering() ?? snapshot.parentSteering,
        completion: mirrored.then(result => ({ result: result.summary, usage: result.usage, continued: result.continued })),
      }, snapshot.description, controller, taskName === undefined ? undefined : { taskName, agentType }, resolveParentSteering), {
        taskId: reuseTaskId,
        detached: snapshot.detached ?? true,
        lifetime: snapshot.lifetime,
        timeoutMs: snapshot.timeoutMs,
      });
    } catch (registerError) {
      controller.abort(registerError);
      resolveTaskId(undefined);
      void mirrored.catch(() => {});
      throw registerError;
    }
    resolveTaskId(registeredTaskId);
    if (metadata?.updateAgent !== undefined && registeredTaskId !== snapshot.taskId) {
      await metadata.updateAgent(child.id, (current) => ({
        ...current,
        labels: { ...current.labels, [COLLABORATION_LATEST_TASK_LABEL]: registeredTaskId },
      })).catch(() => {});
    }
    return true;
  } catch (error) {
    await notifyInterruptedAgentTaskFailure(
      parent,
      parentTasks,
      snapshot,
      existingTask,
      options.pauseOperationId,
      error,
    );
    return true;
  }
}

async function notifyInterruptedAgentTaskFailure(
  parent: IAgentScopeHandle,
  tasks: IAgentTaskService,
  snapshot: ExecutionInFlightAgentTask,
  existingTask: AgentTaskInfo | undefined,
  pauseOperationId: string,
  error: unknown,
): Promise<void> {
  const reason = `Automatic resume after hot-switch failed for subagent ${snapshot.agentId}: ${toErrorDisplayMessage(error)}`;
  try {
    if (existingTask?.status === 'running' && tasks.settlePausedAgentTask !== undefined) {
      await tasks.settlePausedAgentTask(snapshot.taskId, reason);
      return;
    }
    if (tasks.recordCompletedTask === undefined) return;
    const now = Date.now();
    await tasks.recordCompletedTask({
      kind: 'agent',
      taskId: failureTaskIdFor(pauseOperationId, snapshot.taskId),
      description: snapshot.description,
      status: 'failed',
      detached: true,
      startedAt: existingTask?.startedAt ?? now,
      endedAt: now,
      stopReason: reason,
      ownerAgentId: parent.id,
      ownerTurnId: existingTask?.ownerTurnId,
      goalId: existingTask?.goalId,
      agentId: snapshot.agentId,
      sourceRef: snapshot.sourceRef,
      profile: snapshot.profile,
      parentToolCallId: snapshot.parentToolCallId,
      model: snapshot.model,
      thinkingEffort: snapshot.thinkingEffort,
      thinkingEffortExplicit: snapshot.thinkingEffortExplicit,
      parentSteering: snapshot.parentSteering,
      executorId: snapshot.executorId,
      executorProtocol: snapshot.executorProtocol,
      collaborationTaskName: snapshot.collaborationTaskName,
      collaborationAgentType: snapshot.collaborationAgentType,
    }, reason);
  } catch (notifyError) {
    optionalService(parent, ILogService)?.error('interrupted subagent failure notification could not be recorded', {
      agentId: snapshot.agentId,
      taskId: snapshot.taskId,
      error: notifyError,
    });
  }
}

export async function resumeAgentTask(child: IAgentScopeHandle, turn: Turn): Promise<void> {
  const parentId = child.accessor.get(IAgentScopeContext).parentAgentId;
  if (parentId === undefined) return;
  const parent = child.accessor.get(IAgentLifecycleService).get(parentId);
  if (parent === undefined) throw new Error2(ErrorCodes.AGENT_NOT_FOUND, 'The saved execution task owner is unavailable');
  const tasks = parent.accessor.get(IAgentTaskService);
  const metadata = child.accessor.get(ISessionMetadata);
  const meta = metadata.peekAgent !== undefined ? metadata.peekAgent(child.id) : metadata.snapshot().agents?.[child.id];
  const info = await tasks.findPausedAgentTask(child.id, meta?.labels?.[COLLABORATION_LATEST_TASK_LABEL]);
  if (info?.kind !== 'agent') return;
  const controller = new AbortController();
  const durable = turn.durableResult ?? turn.result;
  const cancelTurn = (): void => { turn.cancel(controller.signal.reason); };
  if (controller.signal.aborted) cancelTurn();
  else controller.signal.addEventListener('abort', cancelTurn, { once: true });
  void durable.then(
    () => { controller.signal.removeEventListener('abort', cancelTurn); },
    () => { controller.signal.removeEventListener('abort', cancelTurn); },
  );
  const completion = durable.then(result => {
    if (result.type === 'failed') throw result.error;
    if (result.type === 'cancelled') throw result.reason;
    return { summary: latestAssistantText(child.accessor.get(IAgentContextMemoryService).get()
      .filter(message => message.source?.turnId === turn.id)) };
  });
  const profileName = info.profile ?? 'worker';
  const taskName = info.collaborationTaskName ?? meta?.labels?.[COLLABORATION_TASK_NAME_LABEL];
  const agentType = info.collaborationAgentType ?? meta?.labels?.[COLLABORATION_AGENT_TYPE_LABEL] ?? profileName;
  const resolveParentSteering = (): string | undefined => {
    try {
      return child.accessor.get(IAgentProfileService).getParentSteering?.();
    } catch {
      return undefined;
    }
  };
  const mirrored = mirrorAgentRun(parent, {
    agentId: child.id,
    turn,
    completion,
  }, {
    profileName, signal: controller.signal,
    cancel: (reason) => { controller.abort(reason); },
    deferStarted: true, resolveTaskId: () => info.taskId,
  });
  tasks.registerTask(new SubagentTask({
    agentId: child.id, name: taskName, sourceRef: info.sourceRef, profileName,
    parentToolCallId: info.parentToolCallId, model: info.model,
    thinkingEffort: info.thinkingEffort, thinkingEffortExplicit: info.thinkingEffortExplicit,
    executorId: info.executorId, executorProtocol: info.executorProtocol,
    parentSteering: resolveParentSteering() ?? info.parentSteering,
    completion: mirrored.then(result => ({ result: result.summary, usage: result.usage, continued: result.continued })),
  }, info.description, controller, taskName === undefined ? undefined : { taskName, agentType }, resolveParentSteering), {
    taskId: info.taskId,
    detached: info.detached,
    lifetime: info.lifetime,
    timeoutMs: info.timeoutMs,
  });
}

export async function settleUnresumedAgentTask(child: IAgentScopeHandle): Promise<void> {
  let parentId: string | undefined;
  try {
    parentId = child.accessor.get(IAgentScopeContext).parentAgentId;
  } catch {
    return;
  }
  if (parentId === undefined) return;
  let parent: IAgentScopeHandle | undefined;
  try {
    parent = child.accessor.get(IAgentLifecycleService).get(parentId);
  } catch {
    return;
  }
  if (parent === undefined) return;
  let tasks: IAgentTaskService;
  try {
    tasks = parent.accessor.get(IAgentTaskService);
  } catch {
    return;
  }
  if (tasks.findPausedAgentTask === undefined || tasks.settlePausedAgentTask === undefined) return;
  let latestTaskId: string | undefined;
  try {
    const metadata = child.accessor.get(ISessionMetadata);
    const agent = metadata.peekAgent !== undefined ? metadata.peekAgent(child.id) : metadata.snapshot().agents?.[child.id];
    latestTaskId = agent?.labels?.[COLLABORATION_LATEST_TASK_LABEL];
  } catch {
    latestTaskId = undefined;
  }
  const info = await tasks.findPausedAgentTask(child.id, latestTaskId);
  if (info?.kind !== 'agent') return;
  await tasks.settlePausedAgentTask(info.taskId, 'Execution ended before the pause point and was not resumed.');
}
