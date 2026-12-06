import type {
  ApprovalResolveRequest, ApprovalResolveResult, CancelTaskQuery, CreateSessionBranchRequest,
  CreateSessionBranchResponse, DiscardSessionBranchRequest, DiscardSessionBranchResponse,
  EditMessageRequest, FoldSessionBranchRequest, FoldSessionBranchResponse, ForkSessionRequest,
  PromptAbortResponse, PromptMoveRequest, PromptMoveResult, PromptReplaceRequest, PromptReplaceResult, PromoteAgentRequest,
  PromptSteerRequest, PromptSteerResult, PromptTimingRequest, PromptTimingResult, PromptHoldRequest, PromptHoldResult, TurnAbortResponse,
  PromptSubmission, PromptSubmitResult, QuestionDismissResult, QuestionResolveRequest,
  QuestionResolveResult, RegenerateMessageRequest, Session, SetSessionBranchToolsLockRequest,
  SetSessionBranchToolsLockResponse, StartBtwSessionResponse,
} from '@kiki/protocol';
import type { CallOptions } from '../channel.js';
import type { SessionCommandChannel, SessionCommandName } from '../../contract/session/commandRoutes.js';

export interface SessionCommandsFacade {
  read(options?: CallOptions): Promise<Session>;
  submit(body: PromptSubmission): Promise<PromptSubmitResult>;
  edit(messageId: string, body: EditMessageRequest): Promise<PromptSubmitResult>;
  regenerate(messageId: string, body: RegenerateMessageRequest): Promise<PromptSubmitResult>;
  fork(body?: ForkSessionRequest, options?: CallOptions): Promise<Session>;
  btw(options?: CallOptions): Promise<StartBtwSessionResponse>;
  branch(body?: CreateSessionBranchRequest, options?: CallOptions): Promise<CreateSessionBranchResponse>;
  foldBranch(body: FoldSessionBranchRequest, options?: CallOptions): Promise<FoldSessionBranchResponse>;
  discardBranch(body: DiscardSessionBranchRequest): Promise<DiscardSessionBranchResponse>;
  setBranchToolsLock(body: SetSessionBranchToolsLockRequest): Promise<SetSessionBranchToolsLockResponse>;
  /** Copies a subagent's conversation into a new top-level thread; the source session is untouched. */
  promoteAgent(agentId: string, body?: PromoteAgentRequest, options?: CallOptions): Promise<Session>;
  abort(promptId: string, agentId?: string, queuedOnly?: boolean): Promise<PromptAbortResponse>;
  abortTurn(turnId: number): Promise<TurnAbortResponse>;
  move(promptId: string, body: PromptMoveRequest): Promise<PromptMoveResult>;
  replace(promptId: string, body: PromptReplaceRequest): Promise<PromptReplaceResult>;
  timing(promptId: string, body: PromptTimingRequest): Promise<PromptTimingResult>;
  hold(promptId: string, body: PromptHoldRequest): Promise<PromptHoldResult>;
  steer(promptId: string, agentId?: string): Promise<PromptSteerResult>;
  steerPrompts(body: PromptSteerRequest): Promise<PromptSteerResult>;
  approve(approvalId: string, body: ApprovalResolveRequest): Promise<ApprovalResolveResult>;
  answer(questionId: string, body: QuestionResolveRequest): Promise<QuestionResolveResult>;
  dismiss(questionId: string): Promise<QuestionDismissResult>;
  cancelTask(taskId: string, query?: CancelTaskQuery): Promise<{ cancelled: boolean }>;
}

export type SessionCommandValidator = (
  phase: 'input' | 'output',
  command: SessionCommandName,
  value: unknown,
) => unknown;

/** Main keeps the bare target; a child agent rides the `agent_id` query. */
function agentScoped(target: string, agentId: string | undefined): { target: string; query?: { agent_id: string } } {
  return agentId === undefined || agentId === 'main' ? { target } : { target, query: { agent_id: agentId } };
}

export function createSessionCommandsFacadeCore(
  channel: SessionCommandChannel | undefined,
  sessionId: string,
  validator?: SessionCommandValidator,
): SessionCommandsFacade {
  const invoke = async <T>(command: SessionCommandName, input: unknown, options?: CallOptions): Promise<T> => {
    if (channel === undefined) throw new Error('session commands are unavailable on this transport');
    const wireInput = validator === undefined ? input : validator('input', command, input);
    const result = await channel.execute(sessionId, command, wireInput, options);
    return (validator === undefined ? result : validator('output', command, result)) as T;
  };
  return {
    read: (options) => invoke('read', {}, options),
    submit: (body) => invoke('submit', { body }),
    edit: (target, body) => invoke('edit', { target, body }),
    regenerate: (target, body) => invoke('regenerate', { target, body }),
    fork: (body = {}, options) => invoke('fork', { body }, options),
    btw: (options) => invoke('btw', {}, options),
    branch: (body = {}, options) => invoke('branch', { body }, options),
    foldBranch: (body, options) => invoke('foldBranch', { body }, options),
    discardBranch: (body) => invoke('discardBranch', { body }),
    setBranchToolsLock: (body) => invoke('setBranchToolsLock', { body }),
    promoteAgent: (target, body = {}, options) => invoke('promoteAgent', { target, body }, options),
    abort: (target, agentId, queuedOnly) => invoke('abort', queuedOnly ? { target, query: { agent_id: agentId === 'main' ? undefined : agentId, queued_only: 'true' } } : agentScoped(target, agentId)),
    abortTurn: (turnId) => invoke('abortTurn', { target: String(turnId) }),
    move: (target, body) => invoke('move', { target, body }),
    replace: (target, body) => invoke('replace', { target, body }),
    timing: (target, body) => invoke('timing', { target, body }),
    hold: (target, body) => invoke('hold', { target, body }),
    steer: (target, agentId) => invoke('steer', agentScoped(target, agentId)),
    steerPrompts: (body) => invoke('steerPrompts', { body }),
    approve: (target, body) => invoke('approve', { target, body }),
    answer: (target, body) => invoke('answer', { target, body }),
    dismiss: (target) => invoke('dismiss', { target }),
    cancelTask: (target, query) => invoke('cancelTask', { target, query }),
  };
}
