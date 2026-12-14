import type { BindingAdvisory } from '@kiki/agent-profiles/bindingAdvisory';

import type { TokenUsage } from '#/kosong/contract/usage';

import {
  isAbortError,
  isSessionCloseCancellation,
  isUserCancellation,
} from '#/_base/utils/abort';
import { Error2 } from '#/_base/errors/errors';
import { toErrorDisplayMessage } from '#/_base/errors/errorMessage';
import { TaskErrors } from '#/agent/task/errors';
import {
  SESSION_CLOSED_REASON,
  type AgentTask,
  type AgentTaskInfoBase,
  type AgentTaskSink,
  type SubagentTaskInfo,
} from '#/agent/task/types';

type SubagentCompletion = {
  readonly result: string;
  readonly usage?: TokenUsage;
  readonly continued?: boolean;
};

export const AGENT_SEND_CONTINUED = 'The child has AgentSend follow-up input and is continuing automatically. Do not resend the message or resume the child; its next completion will be reported separately.';

export type SubagentHandle = {
  readonly agentId: string;
  readonly sourceRef?: import('@kiki/protocol').AgentRunSource;
  readonly profileName: string;
  readonly name?: string;
  readonly parentToolCallId?: string;
  readonly mainProfile?: boolean;
  readonly model?: string;
  readonly modelSelection?: 'auto';
  readonly thinkingEffort?: string;
  readonly thinkingEffortExplicit?: boolean;
  readonly parentSteering?: string;
  readonly executorId?: string;
  readonly executorProtocol?: string;
  readonly thinkingEffortSource?: import('#/agent/profile/profile').ThinkingEffortSource;
  readonly routeDetached?: boolean;
  readonly profileSource?: import('#/agent/profile/profile').ProfileBindingSource;
  readonly bindingAdvisories?: readonly BindingAdvisory[];
  readonly dispatchDecision?: import('#/app/agentProfileCatalog/subagentDispatch').SubagentDispatchDecision;
  readonly parentNotify?: 'enabled' | 'disabled';
  readonly queued?: boolean;
  readonly completion: Promise<SubagentCompletion>;
};

export type { SubagentTaskInfo } from '#/agent/task/types';

function errorMessage(err: unknown): string {
  return toErrorDisplayMessage(err);
}

export const EMPTY_AGENT_RECEIPT_REASON =
  'The agent ended without a final receipt. Inspect preserved work and the original turn, then resume the same agent with a new prompt ID and request a final receipt.';

function requireAgentReceipt(outcome: SubagentCompletion, agentId: string): void {
  if (outcome.result.trim().length > 0) return;
  throw new Error2(TaskErrors.codes.TASK_EMPTY_AGENT_RECEIPT, EMPTY_AGENT_RECEIPT_REASON, { details: { agentId } });
}

export function createSubagentExecutor(
  handle: SubagentHandle,
  abortController: AbortController,
): (signal: AbortSignal, output: (data: string) => void) => Promise<SubagentCompletion> {
  return async (signal, output) => {
    const requestAbort = (): void => {
      abortController.abort(signal.reason);
    };
    if (signal.aborted) {
      requestAbort();
    } else {
      signal.addEventListener('abort', requestAbort, { once: true });
    }

    try {
      const outcome = await handle.completion;
      requireAgentReceipt(outcome, handle.agentId);
      output(outcome.result);
      return outcome;
    } catch (error: unknown) {
      if (signal.aborted && (isAbortError(error) || error === signal.reason)) {
        throw error;
      }
      throw error;
    } finally {
      signal.removeEventListener('abort', requestAbort);
    }
  };
}

export class SubagentTask implements AgentTask {
  readonly kind = 'agent' as const;
  readonly idPrefix: string = 'agent';
  readonly agentId: string;
  readonly profile: string;
  readonly parentToolCallId?: string;
  readonly model?: string;
  readonly thinkingEffort?: string;
  readonly thinkingEffortExplicit?: boolean;
  readonly executorId?: string;
  readonly executorProtocol?: string;
  readonly collaborationTaskName?: string;
  readonly collaborationAgentType?: string;
  private continued = false;

  constructor(
    private readonly handle: SubagentHandle,
    private readonly runDescription: string,
    private readonly abortController: AbortController,
    collaboration?: { readonly taskName: string; readonly agentType: string },
    private readonly resolveParentSteering?: () => string | undefined,
  ) {
    this.agentId = handle.agentId;
    this.profile = handle.profileName;
    this.parentToolCallId = handle.parentToolCallId;
    this.model = handle.model;
    this.thinkingEffort = handle.thinkingEffort;
    this.thinkingEffortExplicit = handle.thinkingEffortExplicit;
    this.executorId = handle.executorId;
    this.executorProtocol = handle.executorProtocol;
    this.collaborationTaskName = collaboration?.taskName;
    this.collaborationAgentType = collaboration?.agentType;
  }

  get description(): string {
    return this.continued ? `${this.runDescription} — phase completed; child continuing after AgentSend` : this.runDescription;
  }

  async start(sink: AgentTaskSink): Promise<void> {
    const requestAbort = (): void => {
      this.abortController.abort(sink.signal.reason);
    };
    if (sink.signal.aborted) {
      requestAbort();
    } else {
      sink.signal.addEventListener('abort', requestAbort, { once: true });
    }

    try {
      const outcome = await this.handle.completion;
      requireAgentReceipt(outcome, this.agentId);
      this.continued = outcome.continued === true;
      const result = this.continued ? `${AGENT_SEND_CONTINUED}\n\n${outcome.result}` : outcome.result;
      if (sink.setFinalOutput !== undefined) sink.setFinalOutput(result);
      else sink.appendOutput(result);
      await sink.settle({ status: 'completed' });
    } catch (error: unknown) {
      if (isSessionCloseCancellation(error) || (sink.signal.aborted && isSessionCloseCancellation(sink.signal.reason))) {
        await sink.settle({ status: 'killed', stopReason: SESSION_CLOSED_REASON, stopSource: 'session_close' });
        return;
      }
      if (isUserCancellation(error)) {
        await sink.settle({ status: 'killed', stopReason: error.message, stopSource: 'user' });
        return;
      }
      if (sink.signal.aborted && (isAbortError(error) || error === sink.signal.reason)) {
        await sink.settle({ status: 'killed' });
        return;
      }
      await sink.settle({ status: 'failed', stopReason: errorMessage(error) });
    } finally {
      sink.signal.removeEventListener('abort', requestAbort);
    }
  }

  toInfo(base: AgentTaskInfoBase): SubagentTaskInfo {
    const resolved = this.resolveParentSteering?.();
    return {
      ...base,
      kind: 'agent',
      description: this.description,
      continued: this.continued || undefined,
      agentId: this.agentId,
      sourceRef: this.handle.sourceRef,
      profile: this.profile,
      parentToolCallId: this.parentToolCallId,
      model: this.model,
      thinkingEffort: this.thinkingEffort,
      thinkingEffortExplicit: this.thinkingEffortExplicit,
      parentSteering: resolved ?? this.handle.parentSteering,
      executorId: this.executorId,
      executorProtocol: this.executorProtocol,
      collaborationTaskName: this.collaborationTaskName,
      collaborationAgentType: this.collaborationAgentType,
    };
  }
}
