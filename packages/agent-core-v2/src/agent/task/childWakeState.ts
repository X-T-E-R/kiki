import type { ServiceIdentifier } from '#/_base/di/instantiation';
import type { IAgentScopeHandle } from '#/_base/di/scope';
import { IAgentExecutionService } from '#/agent/execution/execution';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentPromptService } from '#/agent/prompt/prompt';
import { IAgentStateService } from '#/agent/state/agentState';
import { IAgentTaskService } from '#/agent/task/task';
import { autonomousReceiptsKey } from '#/session/subagent/autonomousReceiptOps';

/** Live execution and autonomous-wakeup projection for a materialized child agent. */
export interface LiveChildWakeState {
  readonly running: boolean;
  readonly autonomousActive: boolean;
  readonly pendingWake: boolean;
  readonly persistenceFailed: boolean;
  readonly stoppingOrUnavailable: boolean;
}

function optionalFromHandle<T>(handle: IAgentScopeHandle, id: ServiceIdentifier<T>): T | undefined {
  try {
    return handle.accessor.get(id);
  } catch {
    return undefined;
  }
}

/** Reads a child scope's live execution, autonomous-turn, and pending-wake status without mutating state. */
export function inspectLiveChildWakeState(handle: IAgentScopeHandle): LiveChildWakeState {
  const loop = optionalFromHandle(handle, IAgentLoopService)?.status();
  if (loop?.persistenceFailure !== undefined) {
    return {
      running: false,
      autonomousActive: false,
      pendingWake: false,
      persistenceFailed: true,
      stoppingOrUnavailable: false,
    };
  }
  const executionState = optionalFromHandle(handle, IAgentExecutionService)?.status().state;
  const stoppingOrUnavailable =
    executionState === 'cancelling' || executionState === 'broken' || executionState === 'closed';
  if (stoppingOrUnavailable) {
    return {
      running: false,
      autonomousActive: false,
      pendingWake: false,
      persistenceFailed: false,
      stoppingOrUnavailable: true,
    };
  }
  const states = optionalFromHandle(handle, IAgentStateService);
  const autonomousActive =
    states !== undefined &&
    states.has(autonomousReceiptsKey) &&
    states.get(autonomousReceiptsKey).active !== undefined;
  const loopActive =
    loop !== undefined &&
    !loop.finalizing &&
    (loop.state === 'running' || (loop.pendingTurnIds?.length ?? 0) > 0);
  const executionRunning = executionState === 'starting' || executionState === 'running';
  const promptService = optionalFromHandle(handle, IAgentPromptService);
  const prompts = promptService?.list();
  const promptQueued =
    prompts !== undefined &&
    (prompts.active !== undefined ||
      prompts.launching !== undefined ||
      promptService?.hasActivePendingWork?.() === true ||
      (promptService?.hasActivePendingWork === undefined && (prompts.pending?.length ?? 0) > 0 && prompts.hold === undefined));
  const wakeNotificationPending =
    optionalFromHandle(handle, IAgentTaskService)?.hasPendingWakeNotification?.() === true;
  return {
    running: autonomousActive || loopActive || executionRunning,
    autonomousActive,
    pendingWake: promptQueued || wakeNotificationPending,
    persistenceFailed: false,
    stoppingOrUnavailable: false,
  };
}
