import { createDecorator, type ServiceIdentifier } from '#/_base/di/instantiation';
import type { Event } from '#/_base/event';
import type { ThreadDeliveryClaim } from '#/app/threadCommunication/threadMailboxStore';

export const AGENT_MESSAGE_BACKLOG_LIMIT = 128;

export interface AcceptedAgentMessage {
  readonly messageId: string;
  readonly sessionId: string;
  readonly sourceAgentId: string;
  readonly sourceTaskName: string;
  readonly senderKind?: 'user';
  readonly targetAgentId: string;
  readonly targetTaskName: string;
  readonly content: string;
  readonly acceptedAt: number;
  readonly targetSeq: number;
}

export interface AgentMessageAcceptance {
  readonly message: AcceptedAgentMessage;
  readonly deduplicated: boolean;
  readonly delivery: 'queued' | 'delivered';
  readonly payloadConflict: boolean;
  readonly resumed?: boolean;
}

/**
 * The same durable-mailbox acceptance with the caller's own body omitted: the
 * stored message already holds the complete content, so echoing it back only
 * pushes a long body through a bounded response path.
 */
export interface AgentMessageReceipt {
  readonly message: Omit<AcceptedAgentMessage, 'content'>;
  readonly deduplicated: boolean;
  readonly delivery: 'queued' | 'delivered';
  readonly payloadConflict: boolean;
  readonly resumed?: boolean;
}

export interface QueuedAgentMessage {
  readonly message: AcceptedAgentMessage;
  readonly claim: ThreadDeliveryClaim;
}

export interface AgentMessageDiscardInput {
  readonly sessionId: string;
  readonly agentIds: readonly string[];
  readonly reason: string;
  readonly signal?: AbortSignal;
}

export interface AgentMessageDiscardResult {
  readonly discarded: number;
}

export interface IAgentCollaborationMessageStore {
  readonly _serviceBrand: undefined;
  readonly onDidChangePending?: Event<{ readonly sessionId: string; readonly agentId: string }>;

  accept(input: {
    readonly sessionId: string;
    readonly sourceAgentId: string;
    readonly sourceTaskName: string;
    readonly senderKind?: 'user';
    readonly targetAgentId: string;
    readonly targetTaskName: string;
    readonly content: string;
    readonly idempotencyKey: string;
  }): Promise<AgentMessageAcceptance>;
  nextQueued(sessionId: string, targetAgentId: string): Promise<QueuedAgentMessage | undefined>;
  markDelivered(claim: ThreadDeliveryClaim): Promise<boolean>;
  /** Target agent ids of this session that still have undelivered messages. */
  listPendingAgents(sessionId: string, options?: { readonly signal?: AbortSignal }): Promise<readonly string[]>;
  /** Drops every undelivered message of the given targets; each drop is recorded as mailbox
   *  activity so the skip leaves an auditable trace. */
  discardPending(input: AgentMessageDiscardInput): Promise<AgentMessageDiscardResult>;
}

export const IAgentCollaborationMessageStore: ServiceIdentifier<IAgentCollaborationMessageStore> =
  createDecorator<IAgentCollaborationMessageStore>('agentCollaborationMessageStore');

/**
 * Recipient delivery flushes its canonical input, persists a receipt in the session's
 * `agent-message-receipts/<sourceAgentId>` outbox, then acknowledges the mailbox claim.
 * Sender transcript projection runs independently, deduplicates by message id and removes
 * the outbox entry only after its wire flush succeeds. A cold sender is not materialized
 * for a receipt; attachment recovers its outbox without running model or tool work.
 */
export interface IAgentCollaborationMessagingService {
  readonly _serviceBrand: undefined;
  hasOwnedContinuation?(agentId: string, turnId: number): boolean;

  sendUserMessage(input: {
    readonly targetAgentId: string;
    readonly content: string;
    readonly idempotencyKey: string;
  }): Promise<AgentMessageAcceptance>;
  /** Accepts exactly like `sendUserMessage` and reports the acceptance without `message.content`. */
  sendUserMessageReceipt(input: {
    readonly targetAgentId: string;
    readonly content: string;
    readonly idempotencyKey: string;
  }): Promise<AgentMessageReceipt>;
  send(input: {
    readonly sourceAgentId: string;
    readonly sourceTaskName: string;
    readonly sourceTurnId?: number;
    readonly senderKind?: 'user';
    readonly targetAgentId: string;
    readonly targetTaskName: string;
    readonly content: string;
    readonly idempotencyKey: string;
    readonly waitForRunningDelivery?: boolean;
    readonly idleWake?: 'owned-child' | 'parent';
  }): Promise<AgentMessageAcceptance>;
}

export const IAgentCollaborationMessagingService: ServiceIdentifier<IAgentCollaborationMessagingService> =
  createDecorator<IAgentCollaborationMessagingService>('agentCollaborationMessagingService');

export class AgentMessageMailboxFullError extends Error {
  constructor(readonly limit: number = AGENT_MESSAGE_BACKLOG_LIMIT) {
    super(`Named agent message backlog is full (${limit} queued messages).`);
    this.name = 'AgentMessageMailboxFullError';
  }
}
