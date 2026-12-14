import { Disposable, type IDisposable } from '#/_base/di/lifecycle';
import { Emitter } from '#/_base/event';
import { createDecorator } from '#/_base/di/instantiation';
import { onUnexpectedError } from '#/_base/errors/unexpectedError';
import { randomUUID } from 'node:crypto';

import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { ISessionManager } from '#/app/sessionManager/sessionManager';
import { ThreadMailboxBacklogError } from '#/app/threadCommunication/mailboxErrors';
import {
  IThreadMailboxStore,
  threadMailboxClaimRequestId,
  type AcceptedThreadMessage,
  type ThreadDeliveryClaim,
} from '#/app/threadCommunication/threadMailboxStore';
import type { ThreadRef } from '#/app/threadCommunication/threadCommunication';

import {
  AgentMessageMailboxFullError,
  IAgentCollaborationMessageStore,
  type AcceptedAgentMessage,
  type AgentMessageAcceptance,
  type AgentMessageDiscardResult,
} from './messageMailbox';

export const MAILBOX_HOST_ID = 'agent-collaboration-v2';
const CLAIM_LEASE_MS = 30_000;

interface AgentMailboxEnvelopeV1 {
  readonly v: 1;
  readonly kind: 'agent_collaboration_message';
  readonly sourceTaskName: string;
  readonly senderKind?: 'user';
  readonly targetTaskName: string;
  readonly content: string;
}

interface AgentPendingAck {
  readonly claim: ThreadDeliveryClaim;
  readonly requestId: string;
}

export class AgentCollaborationMessageStoreAdapter extends Disposable implements IAgentCollaborationMessageStore {
  declare readonly _serviceBrand: undefined;

  private readonly claimRequestIds = new Map<string, string>();
  private readonly cleanupClaimRequestIds = new Map<string, string>();
  private readonly pendingAcks = new Map<string, AgentPendingAck>();

  private readonly pendingChanged = this._register(new Emitter<{ sessionId: string; agentId: string }>());
  readonly onDidChangePending = this.pendingChanged.event;

  constructor(@IThreadMailboxStore private readonly mailbox: IThreadMailboxStore) { super(); }

  async accept(input: {
    readonly sessionId: string;
    readonly sourceAgentId: string;
    readonly sourceTaskName: string;
    readonly senderKind?: 'user';
    readonly targetAgentId: string;
    readonly targetTaskName: string;
    readonly content: string;
    readonly idempotencyKey: string;
  }): Promise<AgentMessageAcceptance> {
    const envelope: AgentMailboxEnvelopeV1 = {
      v: 1,
      kind: 'agent_collaboration_message',
      sourceTaskName: input.sourceTaskName,
      senderKind: input.senderKind,
      targetTaskName: input.targetTaskName,
      content: input.content,
    };
    try {
      const accepted = await this.mailbox.acceptMessage({
        producer: { kind: 'peer_thread', source: agentRef(input.sessionId, input.sourceAgentId) },
        target: agentRef(input.sessionId, input.targetAgentId),
        content: JSON.stringify(envelope),
        idempotencyKey: input.idempotencyKey,
      });
      if (!accepted.deduplicated) this.pendingChanged.fire({ sessionId: input.sessionId, agentId: input.targetAgentId });
      return {
        message: toAgentMessage(accepted.message),
        deduplicated: accepted.deduplicated,
        delivery: toAgentDelivery(accepted.delivery),
        payloadConflict: accepted.payloadConflict,
      };
    } catch (error) {
      if (error instanceof ThreadMailboxBacklogError) {
        throw new AgentMessageMailboxFullError(error.limit);
      }
      throw error;
    }
  }

  async nextQueued(sessionId: string, targetAgentId: string): Promise<{
    readonly message: AcceptedAgentMessage;
    readonly claim: ThreadDeliveryClaim;
  } | undefined> {
    const target = agentRef(sessionId, targetAgentId);
    const key = threadIdentity(target);
    const pendingAck = this.pendingAcks.get(key);
    if (pendingAck !== undefined) await this.completePendingAck(key, pendingAck);
    const requestId = this.claimRequestIds.get(key) ?? randomUUID();
    this.claimRequestIds.set(key, requestId);
    const claim = await this.mailbox.claimNext({
      target,
      consumerId: `agent-collaboration/${sessionId}/${targetAgentId}`,
      leaseMs: CLAIM_LEASE_MS,
    }, {
      requestId,
    });
    if (this.claimRequestIds.get(key) === requestId) this.claimRequestIds.delete(key);
    return claim === undefined ? undefined : { message: toAgentMessage(claim.message), claim };
  }

  markDelivered(claim: ThreadDeliveryClaim): Promise<boolean> {
    const key = threadIdentity(claim.message.target);
    let pending = this.pendingAcks.get(key);
    if (pending === undefined) {
      pending = {
        claim,
        requestId: threadMailboxClaimRequestId('agent-ack', claim),
      };
      this.pendingAcks.set(key, pending);
    }
    return this.completePendingAck(key, pending);
  }

  private async completePendingAck(key: string, pending: AgentPendingAck): Promise<boolean> {
    const changed = await this.mailbox.acknowledgeDelivery(pending.claim, {
      requestId: pending.requestId,
    });
    if (this.pendingAcks.get(key) === pending) this.pendingAcks.delete(key);
    if (changed) this.pendingChanged.fire({ sessionId: pending.claim.message.target.workspaceId, agentId: pending.claim.message.target.sessionId });
    return changed;
  }

  async listPendingAgents(
    sessionId: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly string[]> {
    const signal = options?.signal;
    throwIfAborted(signal);
    const targets = await this.mailbox.listPendingTargets({
      scope: { hostId: MAILBOX_HOST_ID, workspaceId: sessionId },
      signal,
    });
    throwIfAborted(signal);
    const agents = new Set<string>();
    for (const target of targets) {
      if (target.hostId !== MAILBOX_HOST_ID || target.workspaceId !== sessionId) continue;
      agents.add(target.sessionId);
    }
    return [...agents];
  }

  async discardPending(input: {
    readonly sessionId: string;
    readonly agentIds: readonly string[];
    readonly reason: string;
    readonly signal?: AbortSignal;
  }): Promise<AgentMessageDiscardResult> {
    let discarded = 0;
    for (const agentId of input.agentIds) {
      throwIfAborted(input.signal);
      discarded += await this.discardTarget(agentRef(input.sessionId, agentId), input.reason, input.signal);
    }
    return { discarded };
  }

  private async discardTarget(target: ThreadRef, reason: string, signal?: AbortSignal): Promise<number> {
    let discarded = 0;
    const key = threadIdentity(target);
    const consumerId = `agent-collaboration-cleanup/${target.workspaceId}/${target.sessionId}`;
    for (;;) {
      throwIfAborted(signal);
      const claim = await this.claimForDiscard(target, key, consumerId, signal);
      if (claim === undefined) return discarded;
      throwIfAborted(signal);
      const changed = await this.mailbox.markUndeliverable(claim, reason, {
        requestId: threadMailboxClaimRequestId('agent-cleanup', claim),
        signal,
      });
      if (!changed) continue;
      discarded += 1;
      this.pendingChanged.fire({ sessionId: target.workspaceId, agentId: target.sessionId });
      throwIfAborted(signal);
      await this.mailbox.appendActivity({
        target,
        kind: 'message_undeliverable',
        reason,
        messageId: claim.message.messageId,
      }, {
        requestId: threadMailboxClaimRequestId('agent-cleanup-activity', claim),
        signal,
      });
    }
  }

  private async claimForDiscard(
    target: ThreadRef,
    key: string,
    consumerId: string,
    signal?: AbortSignal,
  ): Promise<ThreadDeliveryClaim | undefined> {
    throwIfAborted(signal);
    const requestId = this.cleanupClaimRequestIds.get(key) ?? randomUUID();
    this.cleanupClaimRequestIds.set(key, requestId);
    const claim = await this.mailbox.claimNext({
      target,
      consumerId,
      leaseMs: CLAIM_LEASE_MS,
    }, {
      requestId,
      signal,
    });
    if (this.cleanupClaimRequestIds.get(key) === requestId) this.cleanupClaimRequestIds.delete(key);
    return claim;
  }
}

export interface AgentCollaborationMailboxCleanupShutdownOptions {
  readonly timeoutMs?: number;
}

export interface AgentCollaborationMailboxCleanupDrainResult {
  readonly timedOut: boolean;
  readonly pendingSessionIds: readonly string[];
}

export interface IAgentCollaborationMailboxCleanup {
  readonly _serviceBrand: undefined;
  /** Waits for currently accepted session-deletion discards to settle without stopping future deliveries. */
  drain(options?: AgentCollaborationMailboxCleanupShutdownOptions): Promise<AgentCollaborationMailboxCleanupDrainResult>;
  /** Stops accepting new session-deletion discards, waits for accepted work up to `timeoutMs`, and cancels any remaining flights on expiry. */
  shutdown(options?: AgentCollaborationMailboxCleanupShutdownOptions): Promise<AgentCollaborationMailboxCleanupDrainResult>;
}

export const IAgentCollaborationMailboxCleanup =
  createDecorator<IAgentCollaborationMailboxCleanup>('agentCollaborationMailboxCleanup');

export class AgentCollaborationMailboxCleanup extends Disposable implements IAgentCollaborationMailboxCleanup {
  declare readonly _serviceBrand: undefined;

  private readonly activeDiscards = new Map<Promise<void>, {
    readonly sessionId: string;
    readonly controller: AbortController;
  }>();
  private deleteSubscription: IDisposable | undefined;
  private closing = false;
  private shutdownFlight: Promise<AgentCollaborationMailboxCleanupDrainResult> | undefined;

  constructor(
    @ISessionManager private readonly sessions: ISessionManager,
    @IAgentCollaborationMessageStore private readonly store: IAgentCollaborationMessageStore,
  ) {
    super();
    if (sessions.onDidDeleteSession !== undefined) {
      this.deleteSubscription = this._register(sessions.onDidDeleteSession((event) => {
        if (this.closing) return;
        this.trackDiscard(event.sessionId);
      }));
    }
  }

  drain(
    options?: AgentCollaborationMailboxCleanupShutdownOptions,
  ): Promise<AgentCollaborationMailboxCleanupDrainResult> {
    return this.waitForDiscards(options?.timeoutMs, false);
  }

  shutdown(
    options?: AgentCollaborationMailboxCleanupShutdownOptions,
  ): Promise<AgentCollaborationMailboxCleanupDrainResult> {
    this.closing = true;
    const subscription = this.deleteSubscription;
    this.deleteSubscription = undefined;
    if (subscription !== undefined) void this._store.delete(subscription);
    this.shutdownFlight ??= this.waitForDiscards(options?.timeoutMs, true);
    return this.shutdownFlight;
  }

  override async dispose(): Promise<void> {
    await this.shutdown();
    await super.dispose();
  }

  private trackDiscard(sessionId: string): void {
    const controller = new AbortController();
    const signal = controller.signal;
    const work = this.discardSession(sessionId, signal)
      .catch((error: unknown) => {
        if (signal.aborted) return;
        onUnexpectedError(error);
      })
      .finally(() => {
        this.activeDiscards.delete(work);
      });
    this.activeDiscards.set(work, { sessionId, controller });
  }

  private async discardSession(sessionId: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    const agentIds = await this.store.listPendingAgents(sessionId, { signal });
    if (signal.aborted || agentIds.length === 0) return;
    await this.store.discardPending({ sessionId, agentIds, reason: 'session deleted', signal });
  }

  private async waitForDiscards(
    timeoutMs: number | undefined,
    abortOnTimeout: boolean,
  ): Promise<AgentCollaborationMailboxCleanupDrainResult> {
    if (this.activeDiscards.size === 0) {
      return { timedOut: false, pendingSessionIds: [] };
    }
    const deadline = timeoutMs === undefined ? undefined : Date.now() + Math.max(0, timeoutMs);
    while (this.activeDiscards.size > 0) {
      const pending = [...this.activeDiscards.keys()];
      if (deadline === undefined) {
        await Promise.allSettled(pending);
        continue;
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let expired = false;
      try {
        await Promise.race([
          Promise.allSettled(pending),
          new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              expired = true;
              resolve();
            }, remainingMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      if (expired) break;
    }
    if (this.activeDiscards.size === 0) {
      return { timedOut: false, pendingSessionIds: [] };
    }
    const pendingSessionIds = [...new Set([...this.activeDiscards.values()].map((entry) => entry.sessionId))];
    if (abortOnTimeout) {
      const cancelError = new Error('Agent collaboration mailbox cleanup cancelled on shutdown.');
      for (const entry of this.activeDiscards.values()) {
        entry.controller.abort(cancelError);
      }
      for (let i = 0; i < 16 && this.activeDiscards.size > 0; i++) {
        await Promise.resolve();
      }
    }
    return { timedOut: true, pendingSessionIds };
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error ? signal.reason : new Error('Agent collaboration mailbox operation aborted.');
}

function agentRef(sessionId: string, agentId: string): ThreadRef {
  return { hostId: MAILBOX_HOST_ID, workspaceId: sessionId, sessionId: agentId };
}

function threadIdentity(target: ThreadRef): string {
  return `${target.hostId}\u0000${target.workspaceId}\u0000${target.sessionId}`;
}

function toAgentMessage(message: AcceptedThreadMessage): AcceptedAgentMessage {
  if (message.producer.kind !== 'peer_thread') {
    throw new Error(`Named-agent mailbox message "${message.messageId}" has an invalid producer.`);
  }
  const source = message.producer.source;
  if (
    source.hostId !== MAILBOX_HOST_ID ||
    message.target.hostId !== MAILBOX_HOST_ID ||
    source.workspaceId !== message.target.workspaceId
  ) {
    throw new Error(`Named-agent mailbox message "${message.messageId}" has an invalid address.`);
  }
  const envelope = parseEnvelope(message.messageId, message.content);
  return {
    messageId: message.messageId,
    sessionId: message.target.workspaceId,
    sourceAgentId: source.sessionId,
    sourceTaskName: envelope.sourceTaskName,
    senderKind: envelope.senderKind,
    targetAgentId: message.target.sessionId,
    targetTaskName: envelope.targetTaskName,
    content: envelope.content,
    acceptedAt: message.acceptedAt,
    targetSeq: message.targetSeq,
  };
}

function parseEnvelope(messageId: string, value: string): AgentMailboxEnvelopeV1 {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(`Named-agent mailbox message "${messageId}" has an invalid envelope.`);
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw new Error(`Named-agent mailbox message "${messageId}" has an invalid envelope.`);
  }
  const envelope = parsed as Partial<AgentMailboxEnvelopeV1>;
  if (
    envelope.v !== 1 ||
    envelope.kind !== 'agent_collaboration_message' ||
    typeof envelope.sourceTaskName !== 'string' ||
    (envelope.senderKind !== undefined && envelope.senderKind !== 'user') ||
    typeof envelope.targetTaskName !== 'string' ||
    typeof envelope.content !== 'string'
  ) {
    throw new Error(`Named-agent mailbox message "${messageId}" has an invalid envelope.`);
  }
  return envelope as AgentMailboxEnvelopeV1;
}

function toAgentDelivery(
  delivery: 'pending' | 'delivered' | 'undeliverable',
): AgentMessageAcceptance['delivery'] {
  if (delivery === 'pending') return 'queued';
  if (delivery === 'delivered') return 'delivered';
  throw new Error('Named-agent mailbox message is undeliverable.');
}

registerScopedService(
  LifecycleScope.App,
  IAgentCollaborationMessageStore,
  AgentCollaborationMessageStoreAdapter,
  ScopeActivation.OnScopeCreated,
  'agentCollaborationMessageStore',
);

registerScopedService(
  LifecycleScope.App,
  IAgentCollaborationMailboxCleanup,
  AgentCollaborationMailboxCleanup,
  ScopeActivation.OnScopeCreated,
  'agentCollaborationMailboxCleanup',
);
