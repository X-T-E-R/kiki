import { createDecorator } from "#/_base/di/instantiation";
import type {
  CreateGoalInput,
  GoalActor,
  GoalBudgetLimits,
  GoalSnapshot,
  GoalToolResult,
  UpdateGoalInput,
} from './types';

export interface GoalReasonInput {
  readonly reason?: string;
}

export interface ResumeGoalInput extends GoalReasonInput {
  readonly continueIfPaused?: boolean;
  readonly continueIfBlocked?: boolean;
}

export interface GoalHistoryRewriteHandle {
  markCancellingTurn(turnId: number | undefined): void;
  markCancellingPrompt(promptId: string | undefined): void;
  complete(options?: {
    readonly evaluateScheduling?: boolean;
    readonly replacementOutcome?: 'blocked' | 'failed' | 'cancelled';
  }): void;
}

export interface IAgentGoalService {
  readonly _serviceBrand: undefined;

  getGoal(): GoalToolResult;
  isGoalToolTarget(turnId: number, goalId: string): boolean;
  beginHistoryRewrite?(): GoalHistoryRewriteHandle;
  createGoal(input: CreateGoalInput, actor?: GoalActor): Promise<GoalSnapshot>;
  updateGoal(input: UpdateGoalInput, actor?: GoalActor): Promise<GoalSnapshot>;
  pauseGoal(input?: GoalReasonInput, actor?: GoalActor): Promise<GoalSnapshot>;
  resumeGoal(input?: ResumeGoalInput, actor?: GoalActor): Promise<GoalSnapshot>;
  completeGoal(input?: GoalReasonInput, actor?: GoalActor): Promise<GoalSnapshot>;
  cancelGoal(input?: GoalReasonInput, actor?: GoalActor): Promise<GoalSnapshot>;
  setBudgetLimits(
    input: { readonly budgetLimits: GoalBudgetLimits },
    actor?: GoalActor,
  ): Promise<GoalSnapshot>;
  markComplete(input?: GoalReasonInput, actor?: GoalActor): Promise<GoalSnapshot | null>;
  markBlocked(input?: GoalReasonInput, actor?: GoalActor): Promise<GoalSnapshot | null>;
}

export const IAgentGoalService = createDecorator<IAgentGoalService>('agentGoalService');
