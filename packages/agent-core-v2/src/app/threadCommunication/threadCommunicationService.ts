import { createHash, randomUUID } from 'node:crypto';
import { setImmediate as yieldToEventLoop, setTimeout as delay } from 'node:timers/promises';

import { createKimiDeviceId } from '@kiki/oauth';

import { isDisposedContainerError } from '#/_base/di/errors';
import { Disposable, DisposableStore, toDisposable } from '#/_base/di/lifecycle';
import { Emitter, type Event } from '#/_base/event';
import { isPromiseLike } from '#/_base/lifecycle/disposer';
import { onUnexpectedError } from '#/_base/errors/unexpectedError';
import { ILogService } from '#/_base/log/log';
import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService, type ISessionScopeHandle } from '#/_base/di/scope';
import { IThreadTurnStore, type ThreadTurnSource } from './threadTurnStore';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IConfigService } from '#/app/config/config';
import { IInstantiationService } from '#/_base/di/instantiation';
import { ICapabilitySnapshotService } from '#/app/capabilitySnapshot/capabilitySnapshot';
import { IOptionalCapabilityPolicy } from '#/app/optionalCapability/policy';
import { ISessionIndex, type SessionSummary } from '#/app/sessionIndex/sessionIndex';
import { DELETED_PRIVACY_DIR, RETAINED_USAGE_SCOPE, deletedPrivacyKey } from '#/app/retainedUsage/retainedUsage';
import { ISessionManager } from '#/app/sessionManager/sessionManager';
import { IAgentPromptService, type PromptHandle } from '#/agent/prompt/prompt';
import { type PeerThreadOrigin, type PromptOrigin } from '#/agent/contextMemory/types';
import { Error2, ErrorCodes, fromErrorPayload, isError2, toErrorPayload, type ErrorPayload } from '#/errors';
import { isStorageError, StorageErrors } from '#/persistence/interface/storage';
import { IAgentLifecycleService, MAIN_AGENT_ID } from '#/session/agentLifecycle/agentLifecycle';
import { ensureMainAgent } from '#/session/agentLifecycle/mainAgent';
import { delegatorRef } from '#/session/agentLifecycle/subagentMetadata';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { ISessionActivityView, type SessionActivityState } from '#/session/sessionActivity/sessionActivity';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import {
  agentScopeOf,
  sessionScopeOf,
  workspacePersistenceScope,
} from '#/workspace/sessionLifecycle/internal/addressing';
import { IWireService } from '#/wire/wire';

import {
  IThreadCommunicationService,
  type BridgePermissionCeilingInput,
  type ListThreadMessagesInput,
  type ListThreadMessagesResult,
  type ThreadCommunicationMessage,
  type ThreadMessageDeliveryEvent,
  type ThreadMessageEndpoint,
  type CreateBridgedThreadInput,
  type CreateBridgedThreadResult,
  type ListThreadsInput,
  type ListThreadsResult,
  type ReadThreadInput,
  type ReadThreadResult,
  type SendRoomMessageInput,
  type CancelRoomDeliveriesInput,
  type WaitRoomDeliveryInput,
  type SendThreadMessageInput,
  type SendThreadMessageResult,
  type ThreadActivity,
  type ThreadActivityKind,
  type ThreadCaller,
  type ThreadDeliveryReasonCode,
  type ThreadRef,
  type ThreadSummary,
  type WaitThreadResult,
  type WaitThreadsInput,
  type WaitThreadsResult,
  type WatchThreadTerminalInput,
} from './threadCommunication';
import type { PermissionMode } from '#/agent/permissionPolicy/types';
import {
  extractResyncCursor,
  extractTerminalPreview,
  formatTerminalWatchMessage,
  formatWatchStoppedMessage,
  isCursorInvalidWatchError,
  isUnrecoverableWatchError,
} from './terminalWatch';
import {
  IThreadMailboxStore,
  threadMailboxClaimRequestId,
  type AcceptedThreadMessage,
  type ThreadDeliveryClaim,
  type ThreadMessageAcceptance,
  type ThreadMessageProducer,
} from './threadMailboxStore';
import { ThreadActivityCursorExpiredError, ThreadMailboxBacklogError } from './mailboxErrors';
import { formatUndeliverableNotification, threadDeliveryReasonCode } from './deliveryFailure';
import {
  SEND_PEER_THREAD_MESSAGE,
  SPACE_THREAD_ROUTER,
  RECHECK_BRIDGED_THREADS,
  ACCEPT_BRIDGED_THREAD_MESSAGE,
  type SpaceThreadConnector,
  type IThreadPeerSendCapability,
  type SendPeerThreadMessageInput,
} from './peerThreadCapability';

const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 100;
const DEFAULT_READ_LIMIT = 20;
const MAX_READ_LIMIT = 100;
const MAX_WAIT_THREADS = 8;
const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
const MAX_WAIT_TIMEOUT_MS = 60_000;
const WAIT_POLL_MS = 200;
const WAIT_ACTIVITY_LIMIT = 64;
const DELIVERY_LEASE_MS = 30_000;
const DELIVERY_RETRY_DELAYS_MS = [100, 250, 500] as const;
const FAST_DELIVERY_TIMEOUT_MS = 5_000;
const READ_HISTORY_PREP_BUDGET_MS = 4_500;
const MAX_BACKGROUND_TARGET_DRAINS = 4;
const ROOM_DELIVERY_RECEIPT_TTL_MS = 5 * 60_000;
const ROOM_DELIVERY_RECEIPT_SCOPE = 'thread-communication';

type CursorPayload = ListCursor | ReadCursor | ActivityCursor;

interface ListCursor {
  readonly v: 1;
  readonly kind: 'list';
  readonly before: string;
  readonly workspaceId?: string;
}

interface ReadCursor {
  readonly v: 1;
  readonly kind: 'read';
  readonly beforeTurnId: number;
  readonly thread: string;
  readonly source?: ThreadTurnSource;
}

interface ActivityCursor {
  readonly v: 1;
  readonly kind: 'activity';
  readonly epoch: string;
  readonly seq: number;
  readonly thread: string;
}

interface TargetDrainState {
  readonly target: ThreadRef;
  requested: boolean;
  running?: Promise<SendThreadMessageResult['delivery']>;
}

interface RoomDeliveryTarget {
  readonly target: ThreadRef;
  readonly roomId: string;
  readonly generation?: number;
}

interface PersistedRoomDeliveryReceipt {
  readonly target: RoomDeliveryTarget;
  readonly status: 'pending' | 'completed' | 'failed';
  readonly error?: string;
  readonly errorPayload?: ErrorPayload;
}

interface RoomDeliveryReceipt {
  readonly target: RoomDeliveryTarget;
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
  timer?: ReturnType<typeof setTimeout>;
  cancelPending?: () => void;
}

export class ThreadCommunicationService extends Disposable implements IThreadCommunicationService, IThreadPeerSendCapability {
  declare readonly _serviceBrand: undefined;
  readonly hostId: string;

  private connector?: SpaceThreadConnector;
  private readonly pendingBridgeClaims = new Map<string, ThreadDeliveryClaim>();
  private bridgeRecheckFlight?: Promise<void>;

  [RECHECK_BRIDGED_THREADS](targets: readonly ThreadRef[]): Promise<void> {
    if (this.bridgeRecheckFlight !== undefined) return this.bridgeRecheckFlight;
    const flight = this.recheckBridgedThreads(targets); this.bridgeRecheckFlight = flight;
    void flight.finally(() => { if (this.bridgeRecheckFlight === flight) this.bridgeRecheckFlight = undefined; }).catch(() => {});
    return flight;
  }

  private async recheckBridgedThreads(targets: readonly ThreadRef[]): Promise<void> {
    for (const claim of this.pendingBridgeClaims.values()) {
      if (claim.leaseUntil <= Date.now()) { this.pendingBridgeClaims.delete(claim.message.messageId); continue; }
      const delivery = await this.deliverClaim(claim);
      if (delivery !== 'pending') this.pendingBridgeClaims.delete(claim.message.messageId);
    }
    for (const target of targets) await this.requestTargetDrain(target);
  }

  [SPACE_THREAD_ROUTER](connector: SpaceThreadConnector | undefined): void {
    this.connector = connector;
  }

  async [ACCEPT_BRIDGED_THREAD_MESSAGE](input: {
    producer: Extract<ThreadMessageProducer, { kind: 'bridged_peer' }>;
    target: ThreadRef;
    content: string;
    idempotencyKey: string;
    signal?: AbortSignal;
    deliveryTimeoutMs?: number;
  }): Promise<SendThreadMessageResult> {
    if (this.connector === undefined) throw new Error2(ErrorCodes.THREAD_CROSS_HOST, 'No space bridge is installed.');
    await this.connector.beforeDelivery({ ...input, messageId: '', acceptedAt: Date.now(), targetSeq: 0 });
    const result = await this.sendProducedMessage(input);
    if (!result.deduplicated && result.delivery !== 'undeliverable') {
      this.cancelSendWatchesForReply(input.producer.source, input.target);
    }
    return result;
  }

  private needsBridge(ref: ThreadRef): boolean {
    return ref.bridgeId !== undefined || ref.connectionId !== undefined || !['local', '', this.hostId].includes(ref.hostId);
  }

  private requireConnector(): SpaceThreadConnector {
    if (this.connector === undefined) throw new Error2(ErrorCodes.THREAD_CROSS_HOST, 'An approved space bridge is required.');
    return this.connector;
  }

  private readonly messageDeliveryEmitter = this._register(new Emitter<ThreadMessageDeliveryEvent>());
  readonly onDidChangeMessageDelivery: Event<ThreadMessageDeliveryEvent> = this.messageDeliveryEmitter.event;
  private readonly observedSessions = new Map<string, DisposableStore>();
  private readonly observedSessionKeysById = new Map<string, string>();
  private recovery: Promise<void> | undefined;
  private readonly detached = new Set<Promise<void>>();
  private readonly targetDrains = new Map<string, TargetDrainState>();
  private readonly backgroundTargets = new Map<string, ThreadRef>();
  private backgroundDrains = 0;
  private readonly claimRequestIds = new Map<string, string>();
  private readonly pendingSyncDelivery = new Map<string, {
    resolved: boolean;
    undeliverable?: {
      readonly claim: ThreadDeliveryClaim;
      readonly reasonCode: ThreadDeliveryReasonCode;
      readonly reason: string;
    };
  }>();
  private readonly pendingSendWatches = new Map<string, boolean>();
  private readonly roomDeliveryTargets = new Map<string, RoomDeliveryTarget>();
  private readonly roomDeliveryReceipts = new Map<string, RoomDeliveryReceipt>();
  private readonly terminalWatches = new Map<string, {
    readonly controller: AbortController;
    readonly watchId: string;
    readonly callerRef: ThreadRef;
    readonly target: ThreadRef;
    readonly kind: 'send' | 'create' | 'watch';
  }>();
  private readonly mailboxController = new AbortController();
  private readonly shutdownSignal: Promise<void>;
  private resolveShutdown!: () => void;
  private closing = false;
  private shutdownFlight: Promise<void> | undefined;

  constructor(
    @IBootstrapService private readonly bootstrap: IBootstrapService,
    @IConfigService private readonly config: IConfigService,
    @ICapabilitySnapshotService private readonly capabilities: ICapabilitySnapshotService,
    @ISessionIndex private readonly sessions: ISessionIndex,
    @ISessionManager private readonly sessionManager: ISessionManager,
    @IThreadMailboxStore private readonly mailbox: IThreadMailboxStore,
    @IThreadTurnStore private readonly turns: IThreadTurnStore,
    @IAtomicDocumentStore private readonly documents: IAtomicDocumentStore,
    @ILogService private readonly log: ILogService,
    @IInstantiationService private readonly instantiation: IInstantiationService,
  ) {
    super();
    this.hostId = createKimiDeviceId(bootstrap.homeDir);
    this.shutdownSignal = new Promise((resolve) => {
      this.resolveShutdown = resolve;
    });
    this._register(toDisposable(async () => {
      for (const store of this.observedSessions.values()) await store.dispose();
      this.observedSessions.clear();
      this.observedSessionKeysById.clear();
    }));
    this._register(this.followLifecycle(this.sessionManager));
  }

  shutdown(): Promise<void> {
    this.shutdownFlight ??= this.doShutdown();
    return this.shutdownFlight;
  }

  private async doShutdown(): Promise<void> {
    this.closing = true;
    for (const receipt of this.roomDeliveryReceipts.values()) {
      if (receipt.timer !== undefined) clearTimeout(receipt.timer);
      receipt.reject(new Error('Thread communication is shutting down.'));
    }
    this.roomDeliveryReceipts.clear();
    this.roomDeliveryTargets.clear();
    for (const entry of this.terminalWatches.values()) entry.controller.abort();
    this.terminalWatches.clear();
    this.mailboxController.abort(new Error('Thread communication is shutting down.'));
    this.resolveShutdown();
    await this.dispose();
    await this.recovery?.catch(() => {});
    while (this.detached.size > 0) {
      await Promise.all(this.detached);
    }
  }

  async listMessages(input: ListThreadMessagesInput = {}): Promise<ListThreadMessagesResult> {
    const limit = boundedLimit(input.limit, 50, 100);
    if (input.peerSessionId !== undefined && input.sessionId === undefined) {
      throw new Error2(ErrorCodes.REQUEST_INVALID, 'peerSessionId requires sessionId.');
    }
    const conditions = JSON.stringify([input.workspaceId ?? null, input.sessionId ?? null, input.peerSessionId ?? null]);
    let before: string | undefined;
    let generation: string | undefined;
    let history: ListThreadMessagesResult['history'];
    if (input.cursor !== undefined) {
      try {
        const cursor = JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8')) as Record<string, unknown>;
        if (cursor['v'] !== 2 || cursor['kind'] !== 'messages' || cursor['conditions'] !== conditions ||
            typeof cursor['generation'] !== 'string' ||
            typeof cursor['before'] !== 'string' || !/^\d{16}\/[^/]+$/.test(cursor['before'])) throw new Error('invalid');
        before = cursor['before'];
        generation = cursor['generation'];
      } catch { throw cursorError('Communication cursor is invalid or does not match the filters.'); }
    }
    if (input.sessionId !== undefined) {
      const summary = await this.sessions.get(input.sessionId);
      if (summary === undefined || input.workspaceId !== undefined && summary.workspaceId !== input.workspaceId) {
        throw new Error2(ErrorCodes.THREAD_NOT_FOUND, 'Thread not found in the requested workspace.');
      }
    }
    const deletedPrivacyScope = `${this.bootstrap.scope(RETAINED_USAGE_SCOPE)}/${DELETED_PRIVACY_DIR}`;
    const endpoints = new Map<string, Promise<{ readonly value: ThreadMessageEndpoint; readonly private: boolean }>>();
    const endpoint = (ref: ThreadRef): Promise<{ readonly value: ThreadMessageEndpoint; readonly private: boolean }> => {
      const key = `${ref.hostId}\0${ref.workspaceId}\0${ref.sessionId}`;
      let pending = endpoints.get(key);
      if (pending === undefined) {
        pending = (async () => {
          const summary = await this.sessions.get(ref.sessionId, ref.workspaceId);
          const exists = ref.hostId === this.hostId && summary?.workspaceId === ref.workspaceId;
          const deletedPrivate = !exists && ref.hostId === this.hostId &&
            await this.documents.get(deletedPrivacyScope, deletedPrivacyKey(ref.workspaceId, ref.sessionId)) !== undefined;
          return {
            value: { ref, title: exists ? summary.title : undefined, deleted: !exists, archived: exists && summary.archived },
            private: (exists && summary.private === true) || deletedPrivate,
          };
        })();
        endpoints.set(key, pending);
      }
      return pending;
    };
    const group = input.sessionId !== undefined ? `session:${input.sessionId}` :
      input.workspaceId !== undefined ? `workspace:${input.workspaceId}` : 'all';
    const items: ThreadCommunicationMessage[] = [];
    let scanned = 0;
    let bytes = 0;
    let hasMore = false;
    while (items.length < limit && scanned < 500 && bytes < (2 << 20)) {
      const page = await this.mailbox.readMessages({ group, before, generation, peerOnly: input.peerSessionId !== undefined,
        limit: Math.min(100, limit - items.length) });
      if (page.cursorExpired || generation !== undefined && page.history !== undefined && page.history.generation !== generation) {
        throw cursorError('Communication history coverage changed. Refresh from the first page.');
      }
      history = page.history;
      generation = history?.generation ?? 'unversioned';
      hasMore = page.nextBefore !== undefined;
      scanned += Math.max(1, page.items.length);
      for (const record of page.items) {
        bytes += Buffer.byteLength(record.message.content);
        before = record.order;
        const message = record.message;
        if (
          message.target.hostId !== this.hostId ||
          message.producer.kind === 'external_client' ||
          (message.producer.kind === 'peer_thread' && message.producer.rawNotification === true)
        ) continue;
        if (message.producer.kind === 'room') {
          if (input.peerSessionId !== undefined) continue;
          const targetResult = await endpoint(message.target);
          if (targetResult.private) continue;
          const target = targetResult.value;
          if (target.deleted || input.workspaceId !== undefined && target.ref.workspaceId !== input.workspaceId) continue;
          items.push({ messageId: message.messageId, source: { kind: 'room', roomId: message.producer.roomId }, target,
            content: message.content, acceptedAt: message.acceptedAt, targetSeq: message.targetSeq, delivery: record.delivery,
            reason: record.reason, reasonDetail: record.reason,
            reasonCode: record.delivery === 'undeliverable' ? record.reasonCode ?? 'delivery_failed' : undefined });
          continue;
        }
        const [sourceResult, targetResult] = await Promise.all([endpoint(message.producer.source), endpoint(message.target)]);
        if (sourceResult.private || targetResult.private) continue;
        const source = sourceResult.value;
        const target = targetResult.value;
        if (source.deleted && target.deleted) continue;
        if (input.workspaceId !== undefined && ![source, target].some((side) => !side.deleted && side.ref.workspaceId === input.workspaceId)) continue;
        if (input.peerSessionId !== undefined && ![source, target].some((side) => side.ref.sessionId === input.peerSessionId)) continue;
        items.push({ messageId: message.messageId, source: { kind: 'thread', thread: source }, target,
          content: message.content, acceptedAt: message.acceptedAt, targetSeq: message.targetSeq,
          delivery: record.delivery, reason: record.reason, reasonDetail: record.reason,
          reasonCode: record.delivery === 'undeliverable' ? record.reasonCode ?? 'delivery_failed' : undefined });
      }
      if (page.nextBefore !== undefined) before = page.nextBefore;
      if (!hasMore || history !== undefined && history.state !== 'complete') break;
    }
    const scanBudget = hasMore && items.length < limit && (scanned >= 500 || bytes >= (2 << 20));
    const incomplete = history !== undefined && history.state !== 'complete' ? 'history_preparing' as const :
      scanBudget ? 'scan_budget' as const : undefined;
    if (scanBudget) this.log.warn('Communication history scan budget reached', { scanned, bytes });
    return { items, incomplete, history, nextCursor: hasMore && before !== undefined ? Buffer.from(JSON.stringify({
      v: 2, kind: 'messages', conditions, before, generation,
    })).toString('base64url') : undefined };
  }

  resolveBridgePermissionCeiling(input: BridgePermissionCeilingInput): PermissionMode | undefined {
    return this.connector?.permissionCeiling?.(input);
  }

  async watchTerminal(input: WatchThreadTerminalInput): Promise<void> {
    await this.ensureRecovery();
    const callerRef: ThreadRef = { hostId: this.hostId, workspaceId: input.caller.workspaceId, sessionId: input.caller.sessionId };
    if (sameThread(callerRef, this.normalizeSelfCheckTarget(input.target))) {
      throw new Error2(ErrorCodes.THREAD_SELF_SEND, 'A thread cannot watch itself.');
    }
    await this.requireThread(callerRef, input.caller);
    if (this.needsBridge(input.target)) {
      await this.requireConnector().assertCanWatch?.({ caller: input.caller, target: input.target });
    } else {
      const localTarget = this.requireLocalHost(input.target);
      await this.requireThread(localTarget, input.caller);
    }
    this.startTerminalWatch(input.caller, callerRef, input.target, input.cursor, undefined, false, 'watch');
  }

  async createThread(input: CreateBridgedThreadInput): Promise<CreateBridgedThreadResult> {
    input.signal?.throwIfAborted();
    await this.requireBridgeCaller(input.caller);
    const connector = this.requireConnector();
    if (input.notifyOnTerminal === true) {
      if (input.prompt === undefined) {
        throw new Error2(ErrorCodes.REQUEST_INVALID, 'notify_on_terminal requires prompt to be provided.');
      }
      await connector.assertCanWatch?.({
        caller: input.caller,
        bridgeId: input.bridgeId,
        connectionId: input.connectionId,
        workspaceId: input.workspaceId,
        signal: input.signal,
      });
    }
    const created = await connector.create(input);
    if (input.notifyOnTerminal === true && created.promptStarted) {
      const callerRef: ThreadRef = {
        hostId: this.hostId,
        workspaceId: input.caller.workspaceId,
        sessionId: input.caller.sessionId,
      };
      const watchKeyHash = createHash('sha256')
        .update(`${created.ref.sessionId}\0${input.idempotencyKey}`)
        .digest('hex')
        .slice(0, 32);
      this.startTerminalWatch(
        input.caller,
        callerRef,
        created.ref,
        created.activityCursor,
        `create:${watchKeyHash}`,
        true,
        'create',
      );
    }
    return created;
  }

  async listThreads(input: ListThreadsInput = {}): Promise<ListThreadsResult> {
    input.signal?.throwIfAborted();
    return waitWithSignal(this.doListThreads(input), input.signal);
  }

  private async doListThreads(input: ListThreadsInput): Promise<ListThreadsResult> {
    await this.ensureRecovery();
    if (!(await this.globalEnabled(input.caller))) return { threads: [] };
    if (input.bridgeId !== undefined || input.connectionId !== undefined) {
      await this.requireBridgeCaller(input.caller);
      return this.requireConnector().list(input);
    }
    const limit = boundedLimit(input.limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);
    const decoded = input.cursor === undefined ? undefined : decodeCursor(input.cursor, 'list');
    if (decoded !== undefined && decoded.workspaceId !== input.workspaceId) {
      throw cursorError('List cursor does not match the requested workspace.');
    }

    const threads: ThreadSummary[] = [];
    const workspaceAdmission = new Map<string, boolean>();
    let before = decoded?.before;
    let terminal = false;
    let pagesScanned = 0;
    while (threads.length <= limit && !terminal) {
      input.signal?.throwIfAborted();
      if (pagesScanned > 0) await yieldToEventLoop();
      pagesScanned++;
      const page = await this.sessions.listRecent({
        workspaceIds: input.workspaceId === undefined ? undefined : [input.workspaceId],
        includeArchived: false,
        before,
        limit: MAX_LIST_LIMIT,
      });
      if (page.items.length === 0) break;
      const uncachedWorkspaces: string[] = [];
      const seenWorkspaces = new Set<string>();
      for (const summary of page.items) {
        if (!workspaceAdmission.has(summary.workspaceId) && !seenWorkspaces.has(summary.workspaceId)) {
          seenWorkspaces.add(summary.workspaceId);
          uncachedWorkspaces.push(summary.workspaceId);
        }
      }
      for (let offset = 0; offset < uncachedWorkspaces.length; offset += 16) {
        input.signal?.throwIfAborted();
        const slice = uncachedWorkspaces.slice(offset, offset + 16);
        const statuses = await Promise.all(slice.map((workspaceId) => this.workspaceEnabled(workspaceId)));
        for (let index = 0; index < slice.length; index++) {
          workspaceAdmission.set(slice[index]!, statuses[index]!);
        }
      }
      let lastScanned: string | undefined;
      for (const summary of page.items) {
        lastScanned = summary.id;
        const enabled = workspaceAdmission.get(summary.workspaceId) === true;
        const ownPrivateSession = summary.id === input.caller?.sessionId && summary.workspaceId === input.caller?.workspaceId;
        const isEphemeral = typeof this.sessionManager.isEphemeral === 'function' && this.sessionManager.isEphemeral(summary.id) === true;
        if (!enabled || isEphemeral || (summary.private === true && !ownPrivateSession)) continue;
        threads.push(this.toThreadSummary(summary));
        if (threads.length > limit) break;
      }
      if (threads.length > limit) break;
      terminal = page.nextCursor === undefined;
      before = lastScanned ?? page.nextCursor;
    }

    const hasMore = threads.length > limit;
    const visible = threads.slice(0, limit);
    const lastVisible = visible.at(-1);
    return {
      threads: visible,
      nextCursor: hasMore && lastVisible !== undefined
        ? encodeCursor({ v: 1, kind: 'list', before: lastVisible.ref.sessionId, workspaceId: input.workspaceId })
        : undefined,
    };
  }

  async readThread(input: ReadThreadInput): Promise<ReadThreadResult> {
    input.signal?.throwIfAborted();
    return waitWithSignal(this.doReadThread(input), input.signal);
  }

  private async doReadThread(input: ReadThreadInput): Promise<ReadThreadResult> {
    await this.ensureRecovery();
    if (this.needsBridge(input.thread)) {
      const connector = this.requireConnector();
      await this.requireBridgeCaller(input.caller);
      return connector.read(input);
    }
    const localCandidate = this.requireLocalHost(input.thread);
    const resolved = await this.resolveLocalThreadWorkspace(localCandidate);
    if (resolved === undefined) {
      if (this.connector?.discoverAndRead !== undefined && input.caller !== undefined) {
        await this.requireBridgeCaller(input.caller);
        const discovered = await this.connector.discoverAndRead(input);
        if (discovered !== undefined) return discovered;
      }
      throw new Error2(ErrorCodes.THREAD_NOT_FOUND, `Thread "${input.thread.sessionId}" does not exist.`);
    }
    input = { ...input, thread: resolved };
    const summary = await this.requireThread(input.thread, input.caller);
    const limit = boundedLimit(input.limit, DEFAULT_READ_LIMIT, MAX_READ_LIMIT);
    const decoded = input.cursor === undefined ? undefined : decodeCursor(input.cursor, 'read');
    const identity = threadIdentity(input.thread);
    if (decoded !== undefined && decoded.thread !== identity) {
      throw cursorError('Read cursor does not match the requested thread.');
    }
    const handlerScope = workspacePersistenceScope(this.bootstrap.scope('sessions'), summary.workspaceId);
    const wireScope = agentScopeOf(sessionScopeOf(handlerScope, summary.id), MAIN_AGENT_ID);
    if (input.contentRef !== undefined) return { thread: input.thread, turns: [], view: { segment: await this.turns.content(wireScope, input.contentRef, input.signal) } };
    await waitWithSignal(this.flushLiveMain(summary.id), input.signal);
    const beforeTurnId = decoded?.beforeTurnId ?? Number.MAX_SAFE_INTEGER;
    let page = await this.turns.read(wireScope, beforeTurnId, limit, decoded?.source, input.signal);
    if (page.preparing && page.turns.length === 0 && (decoded === undefined || decoded.source !== undefined)) {
      const prepDeadline = Date.now() + READ_HISTORY_PREP_BUDGET_MS;
      while (page.preparing && page.turns.length === 0 && Date.now() < prepDeadline) {
        input.signal?.throwIfAborted();
        await yieldToEventLoop();
        page = await this.turns.read(wireScope, beforeTurnId, limit, page.source, input.signal);
      }
    }
    const nextBefore = page.preparing ? beforeTurnId : page.turns[0]?.turnId;
    return {
      thread: input.thread,
      turns: page.turns,
      incomplete: page.preparing ? 'history_preparing' : undefined,
      nextCursor: page.hasMore && nextBefore !== undefined
        ? encodeCursor({ v: 1, kind: 'read', beforeTurnId: nextBefore, thread: identity, source: page.source })
        : undefined,
    };
  }

  async sendMessage(input: SendThreadMessageInput): Promise<SendThreadMessageResult> {
    if ((input as { readonly notifyOnTerminal?: unknown }).notifyOnTerminal === true) {
      throw new Error2(ErrorCodes.REQUEST_INVALID, 'external_client send does not support notify_on_terminal.');
    }
    return this.sendProducedMessage({
      producer: { kind: 'external_client' },
      caller: input.caller,
      target: input.target,
      content: input.content,
      idempotencyKey: input.idempotencyKey,
      signal: input.signal,
      deliveryTimeoutMs: input.deliveryTimeoutMs,
    });
  }

  async sendRoomMessage(input: SendRoomMessageInput): Promise<SendThreadMessageResult> {
    validateSendInput(input);
    return this.sendProducedMessage({
      producer: { kind: 'room', roomId: input.roomId, targeted: input.targeted, generation: input.generation, queueWhenBusy: input.queueWhenBusy, requireCommunication: input.requireCommunication },
      caller: input.requireCommunication === true ? input.target : undefined,
      target: input.target,
      content: input.content,
      idempotencyKey: input.idempotencyKey,
      signal: input.signal,
      deliveryTimeoutMs: input.deliveryTimeoutMs,
    }, input.requireCommunication === true);
  }

  async cancelRoomDeliveries(input: CancelRoomDeliveriesInput): Promise<void> {
    await this.ensureRecovery();
    requireNonEmpty(input.roomId, 'roomId');
    await this.mailbox.cancelProducer({ kind: 'room', roomId: input.roomId, generation: input.generation }, {
      signal: this.mailboxController.signal,
    });
    for (const [messageId, target] of this.roomDeliveryTargets) {
      if (target.roomId !== input.roomId || (input.generation !== undefined && target.generation !== input.generation)) continue;
      const receipt = this.roomDeliveryReceipts.get(messageId);
      receipt?.cancelPending?.();
      if (receipt === undefined) this.roomDeliveryTargets.delete(messageId);
    }
  }

  async waitRoomDelivery(input: WaitRoomDeliveryInput): Promise<void> {
    input.signal?.throwIfAborted();
    return waitWithSignal(this.doWaitRoomDelivery(input), input.signal);
  }

  private async doWaitRoomDelivery(input: WaitRoomDeliveryInput): Promise<void> {
    await this.ensureRecovery();
    this.requireLocalHost(input.target);
    requireNonEmpty(input.messageId, 'messageId');
    let target = this.roomDeliveryTargets.get(input.messageId);
    const persisted = await this.readRoomDeliveryReceipt(input.messageId);
    if (persisted?.status === 'completed') return;
    if (persisted?.status === 'failed') {
      throw persisted.errorPayload === undefined
        ? new Error2(ErrorCodes.THREAD_DELIVERY_FAILED, persisted.error ?? 'Room delivery failed.')
        : fromErrorPayload(persisted.errorPayload);
    }
    if (target === undefined) {
      if (persisted === undefined) return;
      target = persisted.target;
      this.roomDeliveryTargets.set(input.messageId, target);
    }
    if (this.roomDeliveryReceipts.get(input.messageId) === undefined) {
      this.ensureRoomDeliveryReceipt(input.messageId, target);
    }
    await this.requestTargetDrain(target.target, input.messageId);
    const receipt = this.roomDeliveryReceipts.get(input.messageId);
    if (receipt === undefined) return;
    await waitWithSignal(receipt.promise, input.signal);
  }

  async [SEND_PEER_THREAD_MESSAGE](input: SendPeerThreadMessageInput): Promise<SendThreadMessageResult> {
    const deadline = Date.now() + (input.deliveryTimeoutMs ?? FAST_DELIVERY_TIMEOUT_MS);
    input.signal?.throwIfAborted();
    await waitWithSignal(this.ensureRecovery(), input.signal);
    validateSendInput(input);
    const source = this.requireLocalHost(input.source);
    if (sameThread(source, this.normalizeSelfCheckTarget(input.target))) {
      throw new Error2(ErrorCodes.THREAD_SELF_SEND, 'A thread cannot send a message to itself.');
    }
    const caller: ThreadCaller = {
      sessionId: source.sessionId,
      workspaceId: source.workspaceId,
      ...(input.executingAgentId === undefined ? {} : { agentId: input.executingAgentId }),
    };
    const peer: SendPeerThreadMessageInput = {
      signal: input.signal,
      deliveryTimeoutMs: input.deliveryTimeoutMs,
      cause: input.cause,
      source,
      target: input.target,
      content: input.content,
      idempotencyKey: input.idempotencyKey,
      sender: input.sender,
      allowWhenDisabled: input.allowWhenDisabled,
    };
    await waitWithSignal(this.requireThread(peer.source, caller, this.needsBridge(peer.target) || peer.allowWhenDisabled !== true), input.signal);
    input.signal?.throwIfAborted();
    let watchCursor: string | undefined;
    const resolvedLocalTarget = this.needsBridge(peer.target)
      ? undefined
      : await this.requireResolvedLocalThread(peer.target);
    const effectiveTarget = resolvedLocalTarget ?? peer.target;
    if (resolvedLocalTarget !== undefined && sameThread(peer.source, resolvedLocalTarget)) {
      throw new Error2(ErrorCodes.THREAD_SELF_SEND, 'A thread cannot send a message to itself.');
    }
    if (input.notifyOnTerminal === true) {
      if (this.needsBridge(effectiveTarget)) {
        await this.requireConnector().assertCanWatch?.({ caller, target: effectiveTarget, signal: peer.signal });
      } else {
        await waitWithSignal(this.requireThread(effectiveTarget, caller, peer.allowWhenDisabled !== true), input.signal);
      }
      const baseline = await this.waitThreads({
        caller,
        threads: [{ thread: effectiveTarget }],
        timeoutMs: 0,
        signal: peer.signal,
      });
      watchCursor = baseline.threads[0]?.cursor;
    }
    let result: SendThreadMessageResult;
    if (this.needsBridge(effectiveTarget)) {
      result = await this.requireConnector().send({ ...peer, target: effectiveTarget, deliveryTimeoutMs: Math.max(0, deadline - Date.now()) });
      if (input.notifyOnTerminal === true && !result.deduplicated && result.delivery !== 'undeliverable') {
        this.startTerminalWatch(
          caller,
          source,
          effectiveTarget,
          watchCursor,
          sendWatchId(result.messageId),
          true,
          'send',
        );
      }
    } else {
      result = await this.sendProducedMessage({
        producer: {
          kind: 'peer_thread',
          source: peer.source,
          sender: peer.sender,
          allowWhenDisabled: peer.allowWhenDisabled,
        },
        caller,
        target: effectiveTarget,
        content: peer.content,
        idempotencyKey: peer.idempotencyKey,
        signal: peer.signal,
        deliveryTimeoutMs: Math.max(0, deadline - Date.now()),
        watchOnAccepted: input.notifyOnTerminal === true
          ? { caller, source, target: effectiveTarget, cursor: watchCursor }
          : undefined,
      }, peer.allowWhenDisabled !== true);
      if (!result.deduplicated && result.delivery !== 'undeliverable') {
        this.cancelSendWatchesForReply(peer.source, effectiveTarget);
      }
    }
    return result;
  }

  private async sendProducedMessage(input: {
    readonly producer: ThreadMessageProducer;
    readonly caller?: ThreadCaller;
    readonly target: ThreadRef;
    readonly content: string;
    readonly idempotencyKey: string;
    readonly signal?: AbortSignal;
    readonly deliveryTimeoutMs?: number;
    readonly watchOnAccepted?: {
      readonly caller: ThreadCaller;
      readonly source: ThreadRef;
      readonly target: ThreadRef;
      readonly cursor: string | undefined;
    };
  }, requireCommunication = true): Promise<SendThreadMessageResult> {
    const deadline = Date.now() + (input.deliveryTimeoutMs ?? FAST_DELIVERY_TIMEOUT_MS);
    input.signal?.throwIfAborted();
    await waitWithSignal(this.ensureRecovery(), input.signal);
    validateSendInput(input);
    const resolvedTarget = await this.requireResolvedLocalThread(input.target);
    input = { ...input, target: resolvedTarget };
    await waitWithSignal(this.requireThread(input.target, input.caller, requireCommunication), input.signal);
    input.signal?.throwIfAborted();
    const storedInput = {
      producer: input.producer,
      target: input.target,
      content: input.content,
      idempotencyKey: input.idempotencyKey,
    };
    let accepted: ThreadMessageAcceptance;
    try {
      accepted = await this.mailbox.acceptMessage(storedInput, {
        signal: this.mailboxController.signal,
      });
    } catch (error) {
      if (error instanceof ThreadMailboxBacklogError) {
        throw new Error2(ErrorCodes.THREAD_LIMIT_EXCEEDED, error.message, {
          details: { limit: error.limit },
        });
      }
      throw error;
    }
    if (accepted.payloadConflict) {
      throw new Error2(
        ErrorCodes.THREAD_IDEMPOTENCY_CONFLICT,
        'The idempotency key was already used with different message content.',
        { details: { idempotencyKey: input.idempotencyKey } },
      );
    }
    let delivery = accepted.delivery;
    if (input.producer.kind === 'room') {
      const target = {
        target: accepted.message.target,
        roomId: input.producer.roomId,
        generation: input.producer.generation,
      } satisfies RoomDeliveryTarget;
      this.roomDeliveryTargets.set(accepted.message.messageId, target);
      if (!accepted.deduplicated) {
        await this.persistRoomDeliveryReceipt(accepted.message.messageId, {
          target,
          status: 'pending',
        });
      }
      if (delivery === 'undeliverable') this.roomDeliveryTargets.delete(accepted.message.messageId);
    }
    let watchSuppressed = false;
    if (delivery === 'pending') {
      const trackSyncBounce =
        input.producer.kind === 'peer_thread' &&
        input.producer.rawNotification !== true &&
        !this.pendingSyncDelivery.has(accepted.message.messageId);
      const trackWatch =
        input.watchOnAccepted !== undefined &&
        !accepted.deduplicated &&
        !this.pendingSendWatches.has(accepted.message.messageId);
      const syncWait: {
        resolved: boolean;
        undeliverable?: {
          readonly claim: ThreadDeliveryClaim;
          readonly reasonCode: ThreadDeliveryReasonCode;
          readonly reason: string;
        };
      } | undefined = trackSyncBounce ? { resolved: false } : undefined;
      if (syncWait !== undefined) {
        this.pendingSyncDelivery.set(accepted.message.messageId, syncWait);
      }
      if (trackWatch) {
        this.pendingSendWatches.set(accepted.message.messageId, false);
      }
      try {
        delivery = await waitBoundedDelivery(
          this.deliverMessage(accepted.message),
          input.signal,
          Math.max(0, deadline - Date.now()),
        );
      } finally {
        if (syncWait !== undefined) {
          syncWait.resolved = true;
          this.pendingSyncDelivery.delete(accepted.message.messageId);
        }
        if (trackWatch) {
          watchSuppressed = this.pendingSendWatches.get(accepted.message.messageId) === true;
          this.pendingSendWatches.delete(accepted.message.messageId);
        }
      }
      if (delivery === 'pending' && syncWait?.undeliverable !== undefined) {
        if (input.signal?.aborted !== true && Date.now() < deadline) {
          delivery = 'undeliverable';
        } else {
          const failed = syncWait.undeliverable;
          this.detach(this.deliverUndeliverableNotification(failed.claim, failed.reasonCode, failed.reason));
        }
      }
    }
    if (
      input.watchOnAccepted !== undefined &&
      !accepted.deduplicated &&
      delivery !== 'undeliverable' &&
      !watchSuppressed
    ) {
      this.startTerminalWatch(
        input.watchOnAccepted.caller,
        input.watchOnAccepted.source,
        input.watchOnAccepted.target,
        input.watchOnAccepted.cursor,
        sendWatchId(accepted.message.messageId),
        true,
        'send',
      );
    }
    return {
      messageId: accepted.message.messageId,
      targetSeq: accepted.message.targetSeq,
      acceptedAt: accepted.message.acceptedAt,
      deduplicated: accepted.deduplicated,
      delivery,
    };
  }

  async waitThreads(input: WaitThreadsInput): Promise<WaitThreadsResult> {
    input.signal?.throwIfAborted();
    const deadline = Date.now() + boundedTimeout(input.timeoutMs);
    return waitWithSignal(this.doWaitThreads(input, deadline), input.signal);
  }

  private async doWaitThreads(input: WaitThreadsInput, deadline: number): Promise<WaitThreadsResult> {
    await this.ensureRecovery();
    if (input.threads.length === 0 || input.threads.length > MAX_WAIT_THREADS) {
      throw new Error2(
        ErrorCodes.THREAD_LIMIT_EXCEEDED,
        `ThreadWait accepts between 1 and ${MAX_WAIT_THREADS} threads.`,
      );
    }
    input.signal?.throwIfAborted();
    const timeoutMs = boundedTimeout(input.timeoutMs);
    const seen = new Set<string>();
    for (const item of input.threads) {
      const key = threadIdentity({ ...item.thread, hostId: ['local', ''].includes(item.thread.hostId) ? this.hostId : item.thread.hostId });
      if (seen.has(key)) throw new Error2(ErrorCodes.REQUEST_INVALID, 'ThreadWait contains duplicate threads.');
      seen.add(key);
    }
    if (input.threads.some((item) => this.needsBridge(item.thread))) {
      const connector = this.requireConnector();
      await this.requireBridgeCaller(input.caller);
      return connector.wait({ ...input, timeoutMs });
    }
    input = {
      ...input,
      threads: await Promise.all(
        input.threads.map(async (item) => ({ ...item, thread: await this.requireResolvedLocalThread(item.thread) })),
      ),
    };
    for (const item of input.threads) {
      if (!(await this.globalEnabled(input.caller)) || !(await this.workspaceEnabled(item.thread.workspaceId))) throw threadDisabled(item.thread.workspaceId);
    }
    const baselines = await Promise.all(
      input.threads.map(async (item) => {
        if (item.cursor !== undefined) {
          const cursor = decodeCursor(item.cursor, 'activity');
          if (cursor.thread !== threadIdentity(item.thread)) {
            throw cursorError('Activity cursor does not match the requested thread.');
          }
          return cursor;
        }
        const page = await this.mailbox.readActivity(item.thread, Number.MAX_SAFE_INTEGER, 1, {
          signal: this.mailboxController.signal,
        });
        return {
          v: 1,
          kind: 'activity',
          epoch: page.epoch,
          seq: page.latestSeq,
          thread: threadIdentity(item.thread),
        } satisfies ActivityCursor;
      }),
    );

    for (;;) {
      await this.recordTerminalLifecycleChanges(input.threads.map((item) => item.thread));
      const results = await Promise.all(
        input.threads.map((item, index) => this.readWaitResult(item.thread, baselines[index]!)),
      );
      if (results.some((result) => result.activities.length > 0)) {
        return { threads: results, timedOut: false };
      }
      if (this.closing || Date.now() >= deadline) return { threads: results, timedOut: true };
      await waitWithSignal(Promise.race([
        sleep(Math.min(WAIT_POLL_MS, Math.max(0, deadline - Date.now()))),
        this.shutdownSignal,
      ]), input.signal);
    }
  }

  async getWorkspaceOverride(workspaceId: string): Promise<boolean | undefined> {
    await this.ensureRecovery();
    requireNonEmpty(workspaceId, 'workspaceId');
    return this.mailbox.getWorkspaceOverride(workspaceId, {
      signal: this.mailboxController.signal,
    });
  }

  async setWorkspaceOverride(workspaceId: string, enabled: boolean): Promise<void> {
    await this.ensureRecovery();
    requireNonEmpty(workspaceId, 'workspaceId');
    await this.mailbox.setWorkspaceOverride(workspaceId, enabled, {
      signal: this.mailboxController.signal,
    });
  }

  async clearWorkspaceOverride(workspaceId: string): Promise<void> {
    await this.ensureRecovery();
    requireNonEmpty(workspaceId, 'workspaceId');
    await this.mailbox.clearWorkspaceOverride(workspaceId, {
      signal: this.mailboxController.signal,
    });
  }

  async isWorkspaceEnabled(workspaceId: string, caller?: ThreadCaller): Promise<boolean> {
    return this.globalEnabled(caller).then(async (enabled) => enabled && this.workspaceEnabled(workspaceId));
  }

  private async globalEnabled(caller?: ThreadCaller): Promise<boolean> {
    await this.capabilities.ready;
    const policy = this.optionalPolicy();
    if (policy !== undefined && caller?.sessionId !== undefined) {
      await policy.load(caller.sessionId);
      return policy.admit('thread', { sessionId: caller.sessionId, workspaceId: caller.workspaceId, agentId: caller.agentId }).admitted;
    }
    if (policy !== undefined) return policy.anyMayUse('thread');
    return this.capabilities.threadEnabled(caller?.workspaceId, caller?.sessionId);
  }

  private optionalPolicy(): IOptionalCapabilityPolicy | undefined {
    try {
      return this.instantiation.invokeFunction((accessor) => accessor.get(IOptionalCapabilityPolicy)) ?? undefined;
    } catch {
      return undefined;
    }
  }

  private async workspaceEnabled(workspaceId: string): Promise<boolean> {
    return (await this.mailbox.getWorkspaceOverride(workspaceId, {
      signal: this.mailboxController.signal,
    })) !== false;
  }

  private async resolveLocalThreadWorkspace(ref: ThreadRef): Promise<ThreadRef | undefined> {
    const local = this.requireLocalHost(ref);
    if (local.workspaceId !== '') {
      const summary = await this.sessions.get(local.sessionId, local.workspaceId);
      return summary !== undefined && summary.workspaceId === local.workspaceId ? local : undefined;
    }
    const summary = await this.sessions.get(local.sessionId);
    if (summary === undefined) return undefined;
    return { ...local, workspaceId: summary.workspaceId };
  }

  private async requireResolvedLocalThread(ref: ThreadRef): Promise<ThreadRef> {
    const local = this.requireLocalHost(ref);
    if (local.workspaceId !== '') return local;
    const summary = await this.sessions.get(local.sessionId);
    if (summary === undefined) {
      throw new Error2(ErrorCodes.THREAD_NOT_FOUND, `Thread "${local.sessionId}" does not exist.`);
    }
    return { ...local, workspaceId: summary.workspaceId };
  }

  private requireLocalHost(ref: ThreadRef): ThreadRef {
    const hostId = ref.hostId === 'local' || ref.hostId === '' || ref.hostId === undefined ? this.hostId : ref.hostId;
    if (hostId !== this.hostId || ref.bridgeId !== undefined || ref.connectionId !== undefined) {
      throw new Error2(ErrorCodes.THREAD_CROSS_HOST, 'The local mailbox accepts only this home; peer tools need an approved space bridge for another home.', {
        details: { hostId: ref.hostId },
      });
    }
    return { ...ref, hostId };
  }

  private async requireBridgeCaller(caller?: ThreadCaller): Promise<void> {
    if (caller === undefined) throw new Error2(ErrorCodes.REQUEST_INVALID, 'Space thread operations require an executing thread.');
    await this.requireThread({ ...caller, hostId: this.hostId }, caller);
  }

  private async requireThread(ref: ThreadRef, caller?: ThreadCaller, requireCommunication = true): Promise<SessionSummary> {
    this.requireLocalHost(ref);
    if (requireCommunication && (!(await this.globalEnabled(caller)) || !(await this.workspaceEnabled(ref.workspaceId)))) {
      throw threadDisabled(ref.workspaceId);
    }
    const summary = await this.sessions.get(ref.sessionId, ref.workspaceId);
    if (summary === undefined || summary.workspaceId !== ref.workspaceId) {
      throw new Error2(ErrorCodes.THREAD_NOT_FOUND, `Thread "${ref.sessionId}" does not exist.`);
    }
    if (summary.archived) {
      throw new Error2(ErrorCodes.THREAD_ARCHIVED, `Thread "${ref.sessionId}" is archived.`);
    }
    return summary;
  }

  private toThreadSummary(summary: SessionSummary): ThreadSummary {
    const live = this.liveSession(summary.id);
    let state: ThreadSummary['state'] = 'cold';
    if (live !== undefined) {
      const activity = live.accessor.get(ISessionActivityView).state();
      const executing = activity.executing ?? activity.mainTurnActive;
      state = activity.cleanupPending === true ? 'cleanup_pending' : executing === undefined ? 'unknown' : executing ? 'running' : 'idle';
    }
    return {
      ref: {
        hostId: this.hostId,
        workspaceId: summary.workspaceId,
        sessionId: summary.id,
      },
      title: summary.title,
      updatedAt: summary.updatedAt,
      createdAt: summary.createdAt,
      state,
    };
  }

  private deliverMessage(
    message: AcceptedThreadMessage,
  ): Promise<SendThreadMessageResult['delivery']> {
    return this.requestTargetDrain(message.target, message.messageId);
  }

  private async threadLabel(ref: ThreadRef): Promise<string> {
    if (ref.hostId !== this.hostId) return `${ref.sessionId} (host ${ref.hostId})`;
    const summary = await this.sessions.get(ref.sessionId, ref.workspaceId).catch(() => undefined);
    const title = summary?.workspaceId === ref.workspaceId ? summary.title : undefined;
    return title === undefined || title === '' ? ref.sessionId : `"${title}" (${ref.sessionId})`;
  }

  private normalizeSelfCheckTarget(ref: ThreadRef): ThreadRef {
    const hostId = ref.hostId === 'local' || ref.hostId === '' ? this.hostId : ref.hostId;
    return { hostId, workspaceId: ref.workspaceId, sessionId: ref.sessionId };
  }

  private cancelSendWatchesForReply(senderRef: ThreadRef, recipientRef: ThreadRef): void {
    const normalizedSender = this.normalizeSelfCheckTarget(senderRef);
    const normalizedRecipient = this.normalizeSelfCheckTarget(recipientRef);
    for (const [key, record] of this.terminalWatches) {
      if (record.kind !== 'send') continue;
      if (!sameThread(record.callerRef, normalizedRecipient)) continue;
      if (!sameThread(this.normalizeSelfCheckTarget(record.target), normalizedSender)) continue;
      record.controller.abort();
      this.terminalWatches.delete(key);
    }
  }

  private cancelWatchesForCaller(sessionId: string): void {
    for (const [key, record] of this.terminalWatches) {
      if (record.callerRef.sessionId !== sessionId) continue;
      record.controller.abort();
      this.terminalWatches.delete(key);
    }
  }

  private cancelSendWatchForMessage(messageId: string): void {
    const watchId = sendWatchId(messageId);
    for (const [key, record] of this.terminalWatches) {
      if (record.kind !== 'send' || record.watchId !== watchId) continue;
      record.controller.abort();
      this.terminalWatches.delete(key);
    }
  }

  private isStopping(): boolean {
    return this.closing || this.mailboxController.signal.aborted || this._store.isDisposed;
  }

  private localTargetActivityState(target: ThreadRef): SessionActivityState | undefined {
    if (this.needsBridge(target)) return undefined;
    const live = this.liveSession(target.sessionId);
    if (live === undefined) return undefined;
    if (live.accessor.get(ISessionContext).workspaceId !== target.workspaceId) return undefined;
    return live.accessor.get(ISessionActivityView).state();
  }

  private async awaitLocalTargetIdle(target: ThreadRef, signal: AbortSignal): Promise<boolean> {
    if (this.needsBridge(target) || signal.aborted || this.closing) return false;
    const live = this.liveSession(target.sessionId);
    if (live === undefined) return true;
    if (live.accessor.get(ISessionContext).workspaceId !== target.workspaceId) return true;
    const activity = live.accessor.get(ISessionActivityView);
    const current = activity.state();
    if (!current.busy || current.pendingInteraction !== 'none') return true;
    return new Promise<boolean>((resolve) => {
      const subs = new DisposableStore();
      let settled = false;
      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        void subs.dispose();
        signal.removeEventListener('abort', onAbort);
        resolve(ok);
      };
      const onAbort = (): void => finish(false);
      subs.add(
        activity.onDidChange((event) => {
          if (!event.state.busy || event.state.pendingInteraction !== 'none') finish(true);
        }),
      );
      if (this.sessionManager.onDidCloseSession !== undefined) {
        subs.add(this.sessionManager.onDidCloseSession((event) => {
          if (event.sessionId === target.sessionId) finish(true);
        }));
      }
      if (this.sessionManager.onDidArchiveSession !== undefined) {
        subs.add(this.sessionManager.onDidArchiveSession((event) => {
          if (event.sessionId === target.sessionId) finish(true);
        }));
      }
      if (this.sessionManager.onDidDeleteSession !== undefined) {
        subs.add(this.sessionManager.onDidDeleteSession((event) => {
          if (event.sessionId === target.sessionId) finish(true);
        }));
      }
      signal.addEventListener('abort', onAbort, { once: true });
      const recheck = activity.state();
      if (!recheck.busy || recheck.pendingInteraction !== 'none') finish(true);
    });
  }

  private startTerminalWatch(
    caller: ThreadCaller,
    callerRef: ThreadRef,
    target: ThreadRef,
    initialCursor: string | undefined,
    explicitWatchId?: string,
    preserveIfSameOrActive = false,
    kind: 'send' | 'create' | 'watch' = 'watch',
  ): void {
    if (this.closing || this.mailboxController.signal.aborted) return;
    if (sameThread(callerRef, this.normalizeSelfCheckTarget(target))) return;
    const normalizedTarget: ThreadRef = this.needsBridge(target) ? target : this.requireLocalHost(target);
    const key = `${threadIdentity(callerRef)}\0${caller.agentId ?? MAIN_AGENT_ID}\0${threadIdentity(normalizedTarget)}`;
    const watchId = explicitWatchId ?? randomUUID();
    const previous = this.terminalWatches.get(key);
    if (previous !== undefined) {
      if (preserveIfSameOrActive && previous.watchId === watchId) {
        return;
      }
      previous.controller.abort();
    }
    const controller = new AbortController();
    const record = { controller, watchId, callerRef, target: normalizedTarget, kind };
    this.terminalWatches.set(key, record);
    const signal = AbortSignal.any([controller.signal, this.mailboxController.signal]);
    this.detach(
      this.runTerminalWatch({
        key,
        watchId,
        controller,
        signal,
        caller,
        callerRef,
        target: normalizedTarget,
        initialCursor,
      }),
    );
  }

  private async runTerminalWatch(input: {
    readonly key: string;
    readonly watchId: string;
    readonly controller: AbortController;
    readonly signal: AbortSignal;
    readonly caller: ThreadCaller;
    readonly callerRef: ThreadRef;
    readonly target: ThreadRef;
    readonly initialCursor: string | undefined;
  }): Promise<void> {
    const { key, watchId, controller, signal, caller, callerRef, target } = input;
    const watchStartedAt = Date.now();
    let cursor = input.initialCursor;
    let transientErrors = 0;
    try {
      while (!signal.aborted && !this.closing) {
        let result: WaitThreadsResult;
        try {
          result = await this.waitThreads({
            caller,
            threads: [{ thread: target, cursor }],
            timeoutMs: DEFAULT_WAIT_TIMEOUT_MS,
            signal,
          });
        } catch (error) {
          if (signal.aborted || this.closing) return;
          if (isCursorInvalidWatchError(error)) {
            const nextCursor = extractResyncCursor(error);
            if (nextCursor !== undefined && nextCursor !== cursor) {
              cursor = nextCursor;
              const reconciled = await this.reconcileAfterCursorResync(
                caller,
                callerRef,
                target,
                cursor,
                watchId,
                watchStartedAt,
                signal,
              );
              if (reconciled.terminated) return;
              if (reconciled.cursor !== undefined) cursor = reconciled.cursor;
              continue;
            }
          }
          if (isUnrecoverableWatchError(error) || isCursorInvalidWatchError(error)) {
            const reason = error instanceof Error ? error.message : String(error);
            const notificationId = `notify-terminal-stop:${watchId}`;
            await this.deliverWatchNotification(
              caller,
              callerRef,
              target,
              formatWatchStoppedMessage(target, reason, {
                notificationId,
                agentId: caller.agentId,
              }),
              notificationId,
              signal,
            );
            return;
          }
          transientErrors += 1;
          const backoffMs = Math.min(DEFAULT_WAIT_TIMEOUT_MS, 1_000 * 2 ** Math.min(transientErrors - 1, 5));
          await delay(backoffMs, undefined, { signal, ref: false }).catch(() => {});
          continue;
        }
        transientErrors = 0;
        const entry = result.threads[0];
        if (entry !== undefined) cursor = entry.cursor;
        if (result.timedOut || entry === undefined || entry.activities.length === 0) continue;
        let activities = entry.activities;
        let preview: string | undefined;
        let previewError: string | undefined;
        let hasTerminal = activities.some((activity) => activity.kind === 'terminal');
        let hasDeletedOrArchived = activities.some(
          (activity) => activity.kind === 'lifecycle' && (activity.reason === 'deleted' || activity.reason === 'archived'),
        );
        let hasAttention = activities.some((activity) => activity.kind === 'attention');
        let shouldTerminate = hasTerminal || hasDeletedOrArchived;
        if (!shouldTerminate && !hasAttention) continue;
        const onlyCompletedTerminal =
          hasTerminal &&
          !hasDeletedOrArchived &&
          !hasAttention &&
          activities.every((activity) => activity.kind !== 'terminal' || activity.reason === 'completed');
        if (onlyCompletedTerminal && this.localTargetActivityState(target)?.busy === true) {
          const settled = await this.awaitLocalTargetIdle(target, signal);
          if (!settled || signal.aborted || this.closing) return;
          try {
            const followUp = await this.waitThreads({
              caller,
              threads: [{ thread: target, cursor }],
              timeoutMs: 0,
              signal,
            });
            const followUpEntry = followUp.threads[0];
            if (followUpEntry !== undefined) {
              cursor = followUpEntry.cursor;
              if (followUpEntry.activities.length > 0) {
                activities = followUpEntry.activities;
                hasTerminal = activities.some((activity) => activity.kind === 'terminal');
                hasDeletedOrArchived = activities.some(
                  (activity) => activity.kind === 'lifecycle' && (activity.reason === 'deleted' || activity.reason === 'archived'),
                );
                hasAttention = activities.some((activity) => activity.kind === 'attention');
                shouldTerminate = hasTerminal || hasDeletedOrArchived;
                if (!shouldTerminate && !hasAttention) continue;
              }
            }
          } catch {
            if (signal.aborted || this.closing) return;
          }
        }
        if (hasTerminal && !hasDeletedOrArchived) {
          try {
            const readResult = await this.readThread({ caller, thread: target, limit: 1, signal });
            preview = extractTerminalPreview(readResult);
          } catch (error) {
            previewError = error instanceof Error ? error.message : String(error);
          }
        }
        if (signal.aborted || this.closing) return;
        const lastSeq = activities.at(-1)!.seq;
        const notificationId = shouldTerminate
          ? `notify-terminal:${watchId}:${lastSeq}`
          : `notify-attention:${watchId}:${lastSeq}`;
        const content = formatTerminalWatchMessage(target, activities, preview, previewError, {
          notificationId,
          agentId: caller.agentId,
        });
        await this.deliverWatchNotification(
          caller,
          callerRef,
          target,
          content,
          notificationId,
          signal,
        );
        if (shouldTerminate) return;
      }
    } finally {
      if (this.terminalWatches.get(key)?.controller === controller) {
        this.terminalWatches.delete(key);
      }
    }
  }

  private async reconcileAfterCursorResync(
    caller: ThreadCaller,
    callerRef: ThreadRef,
    target: ThreadRef,
    resyncCursor: string,
    watchId: string,
    watchStartedAt: number,
    signal: AbortSignal,
  ): Promise<{ readonly terminated: boolean; readonly cursor?: string }> {
    if (signal.aborted || this.closing) return { terminated: true };
    let updatedCursor = resyncCursor;
    try {
      const probe = await this.waitThreads({
        caller,
        threads: [{ thread: target, cursor: resyncCursor }],
        timeoutMs: 0,
        signal,
      });
      const entry = probe.threads[0];
      if (entry !== undefined) updatedCursor = entry.cursor;
      if (entry !== undefined && entry.activities.length > 0) {
        const hasTerminal = entry.activities.some((activity) => activity.kind === 'terminal');
        const hasDeletedOrArchived = entry.activities.some(
          (activity) => activity.kind === 'lifecycle' && (activity.reason === 'deleted' || activity.reason === 'archived'),
        );
        const hasAttention = entry.activities.some((activity) => activity.kind === 'attention');
        const shouldTerminate = hasTerminal || hasDeletedOrArchived;
        if (shouldTerminate || hasAttention) {
          let preview: string | undefined;
          let previewError: string | undefined;
          if (hasTerminal && !hasDeletedOrArchived) {
            try {
              const readResult = await this.readThread({ caller, thread: target, limit: 1, signal });
              preview = extractTerminalPreview(readResult);
            } catch (error) {
              previewError = error instanceof Error ? error.message : String(error);
            }
          }
          if (signal.aborted || this.closing) return { terminated: true };
          const lastSeq = entry.activities.at(-1)!.seq;
          const notificationId = shouldTerminate
            ? `notify-terminal:${watchId}:${lastSeq}`
            : `notify-attention:${watchId}:${lastSeq}`;
          await this.deliverWatchNotification(
            caller,
            callerRef,
            target,
            formatTerminalWatchMessage(target, entry.activities, preview, previewError, {
              notificationId,
              agentId: caller.agentId,
            }),
            notificationId,
            signal,
          );
          if (shouldTerminate) return { terminated: true, cursor: updatedCursor };
        }
        return { terminated: false, cursor: updatedCursor };
      }
    } catch {
      return { terminated: false, cursor: updatedCursor };
    }
    try {
      const readResult = await this.readThread({ caller, thread: target, limit: 1, signal });
      if (signal.aborted || this.closing) return { terminated: true };
      const latestTurn = readResult.turns.at(-1);
      if (latestTurn !== undefined && latestTurn.endedAt >= watchStartedAt) {
        if (latestTurn.reason === 'completed' && this.localTargetActivityState(target)?.busy === true) {
          return { terminated: false, cursor: updatedCursor };
        }
        const preview = extractTerminalPreview(readResult);
        const notificationId = `notify-terminal:${watchId}:reconciled:${latestTurn.turnId}`;
        const synthesized: ThreadActivity = {
          ref: target,
          seq: latestTurn.turnId,
          kind: 'terminal',
          at: latestTurn.endedAt,
          reason: latestTurn.reason,
          turnId: latestTurn.turnId,
        };
        await this.deliverWatchNotification(
          caller,
          callerRef,
          target,
          formatTerminalWatchMessage(target, [synthesized], preview, undefined, {
            notificationId,
            agentId: caller.agentId,
          }),
          notificationId,
          signal,
        );
        return { terminated: true, cursor: updatedCursor };
      }
    } catch {}
    return { terminated: false, cursor: updatedCursor };
  }

  private async deliverWatchNotification(
    caller: ThreadCaller,
    callerRef: ThreadRef,
    target: ThreadRef,
    content: string,
    idempotencyKey: string,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted || this.closing) return;
    const callerSummary = await this.sessions.get(callerRef.sessionId, callerRef.workspaceId).catch(() => undefined);
    if (callerSummary === undefined || callerSummary.workspaceId !== callerRef.workspaceId || callerSummary.archived === true) {
      return;
    }
    try {
      await this.sendProducedMessage({
        producer: {
          kind: 'peer_thread',
          source: target,
          sender: { sessionId: target.sessionId, name: `thread-watch:${target.sessionId}` },
          allowWhenDisabled: true,
          targetAgentId: caller.agentId,
          rawNotification: true,
        },
        caller,
        target: callerRef,
        content,
        idempotencyKey,
        signal,
      }, false);
    } catch (error) {
      if (!signal.aborted && !this.closing) {
        this.log.warn('Failed to deliver terminal watch notification to caller thread', {
          callerSessionId: callerRef.sessionId,
          targetSessionId: target.sessionId,
          error,
        });
      }
    }
  }

  private scheduleTargetDrain(target: ThreadRef): void {
    this.backgroundTargets.set(threadIdentity(target), target);
    this.pumpBackgroundTargets();
  }

  private pumpBackgroundTargets(): void {
    while (!this.closing && this.backgroundDrains < MAX_BACKGROUND_TARGET_DRAINS) {
      const target = this.backgroundTargets.values().next().value;
      if (target === undefined) return;
      this.backgroundDrains += 1;
      this.detach(this.requestTargetDrain(target).finally(() => {
        this.backgroundDrains -= 1;
        this.pumpBackgroundTargets();
      }));
    }
  }

  private requestTargetDrain(
    target: ThreadRef,
    observedMessageId?: string,
  ): Promise<SendThreadMessageResult['delivery']> {
    if (this.closing) return Promise.resolve('pending');
    const key = threadIdentity(target);
    this.backgroundTargets.delete(key);
    let state = this.targetDrains.get(key);
    if (state === undefined) {
      state = { target, requested: false };
      this.targetDrains.set(key, state);
    }
    state.requested = true;
    if (state.running !== undefined) {
      return state.running.then(() => 'pending');
    }
    const running = this.runTargetDrain(state, observedMessageId);
    state.running = running;
    void running.finally(() => {
      if (state.running === running) state.running = undefined;
      if (!state.requested || this.closing) this.targetDrains.delete(key);
    }).catch(() => {});
    return running;
  }

  private async runTargetDrain(
    state: TargetDrainState,
    observedMessageId?: string,
  ): Promise<SendThreadMessageResult['delivery']> {
    let observed: SendThreadMessageResult['delivery'] = 'pending';
    do {
      state.requested = false;
      const delivery = await this.drainTarget(state.target, observedMessageId);
      if (delivery !== 'pending') observed = delivery;
    } while (state.requested && !this.closing);
    return observed;
  }

  private async drainTarget(
    target: ThreadRef,
    observedMessageId?: string,
  ): Promise<SendThreadMessageResult['delivery']> {
    let observed: SendThreadMessageResult['delivery'] = 'pending';
    for (;;) {
      if (this.closing) return observed;
      const key = threadIdentity(target);
      const requestId = this.claimRequestIds.get(key) ?? randomUUID();
      this.claimRequestIds.set(key, requestId);
      const claim = await this.mailbox.claimNext({
        target,
        consumerId: `thread-communication/${this.hostId}`,
        leaseMs: DELIVERY_LEASE_MS,
      }, {
        requestId,
        signal: this.mailboxController.signal,
      });
      this.claimRequestIds.delete(key);
      if (claim === undefined || this.closing) return observed;
      const delivery = await this.deliverClaim(claim);
      if (claim.message.messageId === observedMessageId) observed = delivery;
      if (delivery === 'pending') return observed;
    }
  }

  private ensureRoomDeliveryReceipt(
    messageId: string,
    target: RoomDeliveryTarget,
  ): RoomDeliveryReceipt {
    const existing = this.roomDeliveryReceipts.get(messageId);
    if (existing !== undefined) return existing;
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<void>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    const receipt: RoomDeliveryReceipt = { target, promise, resolve, reject };
    const retire = (): void => {
      if (this.closing) return;
      receipt.timer = setTimeout(() => {
        if (this.roomDeliveryReceipts.get(messageId) !== receipt) return;
        this.roomDeliveryReceipts.delete(messageId);
        this.roomDeliveryTargets.delete(messageId);
        void this.documents.delete(ROOM_DELIVERY_RECEIPT_SCOPE, messageId).catch(() => {});
      }, ROOM_DELIVERY_RECEIPT_TTL_MS);
      receipt.timer.unref?.();
    };
    void promise.then(retire, retire);
    this.roomDeliveryReceipts.set(messageId, receipt);
    return receipt;
  }

  private async persistRoomDeliveryReceipt(
    messageId: string,
    receipt: PersistedRoomDeliveryReceipt,
  ): Promise<void> {
    await this.documents.set(ROOM_DELIVERY_RECEIPT_SCOPE, messageId, receipt);
  }

  private readRoomDeliveryReceipt(messageId: string): Promise<PersistedRoomDeliveryReceipt | undefined> {
    return this.documents.get<PersistedRoomDeliveryReceipt>(ROOM_DELIVERY_RECEIPT_SCOPE, messageId);
  }

  private resolveRoomDelivery(messageId: string): void {
    const receipt = this.roomDeliveryReceipts.get(messageId);
    const target = receipt?.target ?? this.roomDeliveryTargets.get(messageId);
    if (target !== undefined) {
      void this.persistRoomDeliveryReceipt(messageId, { target, status: 'completed' }).catch((persistError) => {
        this.log.error('Failed to persist completed room delivery receipt', { messageId, error: persistError });
      });
    }
    receipt?.resolve();
  }

  private rejectRoomDelivery(messageId: string, error: unknown): void {
    const receipt = this.roomDeliveryReceipts.get(messageId);
    const target = receipt?.target ?? this.roomDeliveryTargets.get(messageId);
    if (target !== undefined) {
      void this.persistRoomDeliveryReceipt(messageId, {
        target,
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
        errorPayload: toErrorPayload(error),
      }).catch((persistError) => {
        this.log.error('Failed to persist failed room delivery receipt', { messageId, error: persistError });
      });
    }
    receipt?.reject(error);
  }

  private trackRoomPromptOutcome(messageId: string, handle: PromptHandle): void {
    void handle.completion.then((completion) => {
      if (completion.state === 'completed') this.resolveRoomDelivery(messageId);
      else if (completion.result?.type === 'failed') {
        this.rejectRoomDelivery(messageId, completion.result.error);
      } else {
        this.rejectRoomDelivery(messageId, new Error2(
          completion.state === 'cancelled' ? ErrorCodes.EXECUTOR_CANCELLED : ErrorCodes.THREAD_DELIVERY_FAILED,
          `Room prompt ${completion.state}.`,
        ));
      }
    }, (error: unknown) => {
      this.rejectRoomDelivery(messageId, error);
    });
  }

  private async requireThreadForDelivery(
    target: ThreadRef,
    requireCommunication: boolean,
    retryTransientRead: boolean,
  ): Promise<SessionSummary> {
    if (!retryTransientRead) {
      return this.requireThread(target, target, requireCommunication);
    }
    for (let attempt = 0;; attempt++) {
      try {
        return await this.requireThread(target, target, requireCommunication);
      } catch (error) {
        const waitMs = DELIVERY_RETRY_DELAYS_MS[attempt];
        if (
          isTerminalBounceError(error) ||
          isStorageError(error, StorageErrors.codes.STORAGE_CORRUPTED) ||
          waitMs === undefined ||
          this.isStopping()
        ) {
          throw error;
        }
        await delay(waitMs, undefined, { signal: this.mailboxController.signal, ref: false });
      }
    }
  }

  private async resumeTargetSession(sessionId: string): Promise<ISessionScopeHandle | undefined> {
    for (let attempt = 0;; attempt++) {
      try {
        return await waitWithSignal(this.sessionManager.resume(sessionId, { priority: 'background' }), this.mailboxController.signal);
      } catch (error) {
        const waitMs = DELIVERY_RETRY_DELAYS_MS[attempt];
        const transient =
          (isError2(error) && error.code === ErrorCodes.SESSION_BUSY) ||
          isStorageError(error, StorageErrors.codes.STORAGE_LOCKED);
        if (!transient || waitMs === undefined || this.closing || this.mailboxController.signal.aborted) {
          throw error;
        }
        await delay(waitMs, undefined, { signal: this.mailboxController.signal, ref: false });
      }
    }
  }

  private async deliveryAgent(session: ISessionScopeHandle, agentId = MAIN_AGENT_ID) {
    if (agentId === MAIN_AGENT_ID) return ensureMainAgent(session);
    const lifecycle = session.accessor.get(IAgentLifecycleService);
    const live = lifecycle.get(agentId);
    if (live !== undefined) return live;
    const { agents } = await session.accessor.get(ISessionMetadata).read();
    if (agents === undefined || !Object.hasOwn(agents, agentId)) {
      throw new Error2(ErrorCodes.AGENT_NOT_FOUND, `Notification target agent "${agentId}" no longer exists.`);
    }
    this.mailboxController.signal.throwIfAborted();
    return lifecycle.create({ agentId, delegator: delegatorRef(agents[agentId]), requireExisting: true });
  }

  private async buildDeliveryPromptInput(
    message: AcceptedThreadMessage,
  ): Promise<Parameters<IAgentPromptService['enqueue']>[0]> {
    const origin: PromptOrigin = message.producer.kind === 'bridged_peer'
      ? { ...message.producer, messageId: message.messageId, acceptedAt: message.acceptedAt }
      : message.producer.kind === 'peer_thread'
        ? {
            kind: 'peer_thread',
            source: {
              ...message.producer.source,
              personaId: message.producer.sender?.personaId ?? message.producer.source.personaId,
              name: message.producer.sender?.name ?? message.producer.source.name,
            },
            messageId: message.messageId,
            acceptedAt: message.acceptedAt,
            notification: message.producer.rawNotification === true ? true : undefined,
          } satisfies PeerThreadOrigin
        : message.producer.kind === 'room'
          ? {
              kind: 'room_message',
              roomId: message.producer.roomId,
              messageId: message.messageId,
              targeted: message.producer.targeted === true,
              generation: message.producer.generation,
            }
          : { kind: 'external_thread', messageId: message.messageId, acceptedAt: message.acceptedAt };
    const text = message.producer.kind === 'bridged_peer'
      ? `Verified message from space ${message.producer.sourceHomeId} · thread ${message.producer.source.sessionId} (${message.producer.location}):\n\n${message.content}`
      : message.producer.kind === 'peer_thread' && message.producer.rawNotification !== true
        ? `Message from thread ${await this.threadLabel(message.producer.source)}:\n\n${message.content}`
        : message.content;
    return {
      id: message.messageId,
      message: {
        id: message.messageId,
        role: 'user' as const,
        content: [{
          type: 'text' as const,
          text,
          presentation: text === message.content ? undefined : {
            spans: [{ start: 0, end: text.length - message.content.length, kind: 'source' as const }],
          },
        }],
        toolCalls: [],
        origin,
      },
    };
  }

  private async deliverClaim(
    claim: ThreadDeliveryClaim,
  ): Promise<SendThreadMessageResult['delivery']> {
    const message = claim.message;
    const roomReceipt = message.producer.kind === 'room'
      ? this.ensureRoomDeliveryReceipt(message.messageId, {
          target: message.target,
          roomId: message.producer.roomId,
          generation: message.producer.generation,
        })
      : undefined;
    let prompt!: IAgentPromptService;
    let handle: PromptHandle | undefined;
    let input: Parameters<IAgentPromptService['enqueue']>[0] | undefined;
    try {
      if (message.producer.kind === 'bridged_peer') {
        if (await this.requireConnector().beforeDelivery(message) === 'pending') {
          this.pendingBridgeClaims.set(message.messageId, claim);
          return 'pending';
        }
        this.pendingBridgeClaims.delete(message.messageId);
        await this.requireThread(message.target, message.target);
      }
      const allowWhenDisabled = message.producer.kind === 'peer_thread' && message.producer.allowWhenDisabled === true;
      const isRawNotification = message.producer.kind === 'peer_thread' && message.producer.rawNotification === true;
      const requireCommunication = message.producer.kind === 'room' ? message.producer.requireCommunication === true : !allowWhenDisabled;
      for (let attempt = 0;; attempt++) {
        try {
          if (requireCommunication && !(await this.globalEnabled(message.target))) return 'pending';
          await this.requireThreadForDelivery(message.target, requireCommunication, isRawNotification);
          const session = await this.resumeTargetSession(message.target.sessionId);
          if (session === undefined) {
            throw new Error2(ErrorCodes.THREAD_NOT_FOUND, `Thread "${message.target.sessionId}" does not exist.`);
          }
          this.mailboxController.signal.throwIfAborted();
          const requestedAgentId = message.producer.kind === 'peer_thread' ? message.producer.targetAgentId : undefined;
          const targetAgent = await waitWithSignal(this.deliveryAgent(session, requestedAgentId), this.mailboxController.signal);
          this.mailboxController.signal.throwIfAborted();
          prompt = targetAgent.accessor.get(IAgentPromptService);
          input ??= await this.buildDeliveryPromptInput(message);
          const prior = prompt.lookup(message.messageId, input);
          if (prior === undefined || prior.phase === 'pending') handle = await prompt.enqueue(input);
          break;
        } catch (error) {
          const waitMs = DELIVERY_RETRY_DELAYS_MS[attempt];
          if (!isDisposedContainerError(error) || waitMs === undefined || this.isStopping()) {
            throw error;
          }
          this.log.warn('Target session disposed during thread message delivery; retrying with fresh session handle', {
            messageId: message.messageId,
            targetSessionId: message.target.sessionId,
            attempt: attempt + 1,
            waitMs,
          });
          await delay(waitMs, undefined, { signal: this.mailboxController.signal, ref: false });
        }
      }
    } catch (error) {
      if (this.isStopping()) return 'pending';
      if (roomReceipt !== undefined) this.rejectRoomDelivery(message.messageId, error);
      return this.recordUndeliverable(claim, error);
    }
    if (handle === undefined || input === undefined) return this.acknowledgeClaim(claim);
    const enqueued = handle;
    if (roomReceipt !== undefined) {
      roomReceipt.cancelPending = () => {
        if (enqueued.state === 'pending') prompt.abort(enqueued.id, new Error('Queued room delivery cancelled.'));
      };
      this.trackRoomPromptOutcome(message.messageId, handle);
    }
    if (isPromptAcceptedState(handle.state)) {
      return this.acknowledgeClaim(claim);
    }
    if (handle.state === 'pending' && message.producer.kind === 'room' && message.producer.queueWhenBusy === true) {
      this.detach(this.observePromptOutcome(claim, handle));
      return 'pending';
    }
    if (handle.state === 'pending') {
      try {
        await prompt.steer([message.messageId]);
      } catch (error) {
        if (!(isError2(error) && error.code === ErrorCodes.PROMPT_NOT_FOUND)) {
          if (this.isStopping()) return 'pending';
          if (isDisposedContainerError(error)) {
            this.detach(this.reconcileDisposedSteer(claim, prompt, handle, input));
            return 'pending';
          }
          return this.recordUndeliverable(claim, error);
        }
        this.detach(this.observePromptOutcome(claim, handle));
        return 'pending';
      }
      if (this.isStopping()) return 'pending';
      return this.acknowledgeClaim(claim);
    }
    this.detach(this.observePromptOutcome(claim, handle));
    return 'pending';
  }

  private async reconcileDisposedSteer(
    claim: ThreadDeliveryClaim,
    originalPrompt: IAgentPromptService,
    handle: PromptHandle,
    input: Parameters<IAgentPromptService['enqueue']>[0],
  ): Promise<void> {
    const settleAndDrain = async (): Promise<void> => {
      if (this.isStopping()) return;
      await this.acknowledgeClaim(claim);
      await this.requestTargetDrain(claim.message.target);
    };
    if (isPromptAcceptedState(handle.state)) {
      await settleAndDrain();
      return;
    }
    const settled = Promise.race([handle.launched, handle.completion]).then(
      () => 'settled' as const,
      () => 'failed' as const,
    );
    const shutdown = this.shutdownSignal.then(() => 'shutdown' as const);
    for (let attempt = 0; attempt < DELIVERY_RETRY_DELAYS_MS.length; attempt++) {
      const waitMs = DELIVERY_RETRY_DELAYS_MS[attempt]!;
      const outcome = await Promise.race([
        settled,
        shutdown,
        delay(waitMs, 'recheck' as const, { signal: this.mailboxController.signal, ref: false }).catch(() => 'shutdown' as const),
      ]);
      if (outcome === 'shutdown' || this.isStopping()) return;
      if (outcome === 'settled') {
        await settleAndDrain();
        return;
      }
      try {
        const session = await this.resumeTargetSession(claim.message.target.sessionId);
        if (session === undefined) {
          throw new Error2(ErrorCodes.THREAD_NOT_FOUND, `Thread "${claim.message.target.sessionId}" does not exist.`);
        }
        this.mailboxController.signal.throwIfAborted();
        const requestedAgentId = claim.message.producer.kind === 'peer_thread' ? claim.message.producer.targetAgentId : undefined;
        const targetAgent = await waitWithSignal(this.deliveryAgent(session, requestedAgentId), this.mailboxController.signal);
        this.mailboxController.signal.throwIfAborted();
        const freshPrompt = targetAgent.accessor.get(IAgentPromptService);
        const prior = freshPrompt.lookup(claim.message.messageId, input);
        if (prior !== undefined && prior.phase !== 'pending') {
          await settleAndDrain();
          return;
        }
        if (freshPrompt === originalPrompt) {
          if (isPromptAcceptedState(handle.state)) {
            await settleAndDrain();
            return;
          }
          if (outcome === 'recheck') {
            await this.observePromptOutcome(claim, handle);
            return;
          }
        }
        const resumedHandle = await freshPrompt.enqueue(input);
        if (isPromptAcceptedState(resumedHandle.state)) {
          await settleAndDrain();
          return;
        }
        await this.observePromptOutcome(claim, resumedHandle);
        return;
      } catch (error) {
        if (this.isStopping()) return;
        if (isDisposedContainerError(error) && attempt + 1 < DELIVERY_RETRY_DELAYS_MS.length) {
          continue;
        }
        if (outcome === 'recheck') {
          await this.observePromptOutcome(claim, handle);
          return;
        }
        await this.recordUndeliverable(claim, error);
        await this.requestTargetDrain(claim.message.target);
        return;
      }
    }
    await this.observePromptOutcome(claim, handle);
  }

  private async observePromptOutcome(
    claim: ThreadDeliveryClaim,
    handle: PromptHandle,
  ): Promise<void> {
    try {
      const outcome = await Promise.race([
        Promise.race([handle.launched, handle.completion]).then(() => 'launched' as const),
        this.shutdownSignal.then(() => 'shutdown' as const),
      ]);
      if (outcome === 'shutdown' || this.isStopping()) return;
      await this.acknowledgeClaim(claim);
    } catch (error) {
      if (this.isStopping()) return;
      await this.recordUndeliverable(claim, error);
    }
    await this.requestTargetDrain(claim.message.target);
  }

  private async acknowledgeClaim(
    claim: ThreadDeliveryClaim,
  ): Promise<SendThreadMessageResult['delivery']> {
    try {
      const changed = await this.mailbox.acknowledgeDelivery(claim, {
        requestId: threadMailboxClaimRequestId('thread-ack', claim),
        signal: this.mailboxController.signal,
      });
      if (changed) this.emitMessageDelivery(claim, 'delivered');
      return changed ? 'delivered' : 'pending';
    } catch (error) {
      if (claim.message.producer.kind !== 'bridged_peer') throw error;
      if (!this.closing) this.pendingBridgeClaims.set(claim.message.messageId, claim);
      this.log.warn('Bridge prompt is durable; mailbox acknowledgement will retry', { messageId: claim.message.messageId });
      return 'pending';
    }
  }

  private async recordUndeliverable(
    claim: ThreadDeliveryClaim,
    error: unknown,
  ): Promise<SendThreadMessageResult['delivery']> {
    if (this.isStopping()) return 'pending';
    const reasonCode = threadDeliveryReasonCode(error);
    const reason = error instanceof Error ? error.message : String(error);
    const changed = await this.mailbox.markUndeliverable(claim, { code: reasonCode, detail: reason }, {
      requestId: threadMailboxClaimRequestId('thread-undeliverable', claim),
      signal: this.mailboxController.signal,
    });
    if (!changed) return 'pending';
    const isPeerBounceSource =
      claim.message.producer.kind === 'peer_thread' &&
      claim.message.producer.rawNotification !== true;
    if (isPeerBounceSource) {
      if (this.pendingSendWatches.has(claim.message.messageId)) {
        this.pendingSendWatches.set(claim.message.messageId, true);
      }
      this.cancelSendWatchForMessage(claim.message.messageId);
    }
    if (claim.message.producer.kind === 'room') {
      this.rejectRoomDelivery(claim.message.messageId, new Error(reason));
    }
    try {
      await this.mailbox.appendActivity({
        target: claim.message.target,
        kind: 'message_undeliverable',
        reason,
        messageId: claim.message.messageId,
      }, {
        requestId: threadMailboxClaimRequestId('thread-undeliverable-activity', claim),
        signal: this.mailboxController.signal,
      });
    } catch (activityError) {
      if (!this.isStopping()) {
        this.log.warn('Failed to append undeliverable thread activity', {
          messageId: claim.message.messageId,
          targetSessionId: claim.message.target.sessionId,
          error: activityError,
        });
      }
    }
    this.emitMessageDelivery(claim, 'undeliverable', reason);
    if (isPeerBounceSource) {
      const syncWait = this.pendingSyncDelivery.get(claim.message.messageId);
      if (syncWait !== undefined && !syncWait.resolved) {
        syncWait.undeliverable = { claim, reasonCode, reason };
      } else {
        this.detach(this.deliverUndeliverableNotification(claim, reasonCode, reason));
      }
    } else if (
      claim.message.producer.kind === 'peer_thread' &&
      claim.message.producer.rawNotification === true &&
      claim.message.idempotencyKey.startsWith('notify-undeliverable:') &&
      !isSkippedBounceTargetError(error) &&
      !this.isStopping()
    ) {
      this.log.warn('Failed to deliver undeliverable notification to sender thread', {
        senderSessionId: claim.message.target.sessionId,
        targetSessionId: claim.message.producer.source.sessionId,
        messageId: claim.message.messageId,
        error,
      });
    }
    return 'undeliverable';
  }

  private async deliverUndeliverableNotification(
    claim: ThreadDeliveryClaim,
    reasonCode: ThreadDeliveryReasonCode,
    reason: string,
  ): Promise<void> {
    if (this.isStopping()) return;
    const producer = claim.message.producer;
    if (producer.kind !== 'peer_thread' || producer.rawNotification === true) return;
    const senderRef = producer.source;
    if (senderRef.hostId !== this.hostId || sameThread(senderRef, claim.message.target)) return;
    const notificationId = `notify-undeliverable:${claim.message.messageId}`;
    const targetLabel = await this.threadLabel(claim.message.target);
    const content = formatUndeliverableNotification({
      target: claim.message.target,
      targetLabel,
      messageId: claim.message.messageId,
      reasonCode,
      reason,
      notificationId,
    });
    for (let attempt = 0;; attempt++) {
      if (this.isStopping()) return;
      try {
        await this.sendProducedMessage({
          producer: {
            kind: 'peer_thread',
            source: claim.message.target,
            sender: { sessionId: claim.message.target.sessionId, name: `thread-delivery:${claim.message.target.sessionId}` },
            allowWhenDisabled: true,
            rawNotification: true,
          },
          caller: {
            sessionId: senderRef.sessionId,
            workspaceId: senderRef.workspaceId,
          },
          target: senderRef,
          content,
          idempotencyKey: notificationId,
          signal: this.mailboxController.signal,
        }, false);
        return;
      } catch (error) {
        if (this.isStopping() || isSkippedBounceTargetError(error)) return;
        const waitMs = DELIVERY_RETRY_DELAYS_MS[attempt];
        if (
          isTerminalBounceError(error) ||
          isStorageError(error, StorageErrors.codes.STORAGE_CORRUPTED) ||
          waitMs === undefined
        ) {
          this.log.warn('Failed to deliver undeliverable notification to sender thread', {
            senderSessionId: senderRef.sessionId,
            targetSessionId: claim.message.target.sessionId,
            messageId: claim.message.messageId,
            error,
          });
          return;
        }
        await delay(waitMs, undefined, { signal: this.mailboxController.signal, ref: false }).catch(() => {});
      }
    }
  }

  private emitMessageDelivery(
    claim: ThreadDeliveryClaim,
    delivery: 'delivered' | 'undeliverable',
    reason?: string,
  ): void {
    const producer = claim.message.producer;
    const sourceSessionId =
      producer.kind === 'peer_thread' || producer.kind === 'bridged_peer'
        ? producer.source.sessionId
        : producer.kind === 'room'
          ? producer.sender?.sessionId
          : undefined;
    this.messageDeliveryEmitter.fire({
      messageId: claim.message.messageId,
      sourceSessionId,
      targetSessionId: claim.message.target.sessionId,
      delivery,
      updatedAt: Date.now(),
      reason,
    });
  }

  private ensureRecovery(): Promise<void> {
    if (this.recovery !== undefined) return this.recovery;
    const flight = this.recoverPendingDeliveries().then((completed) => {
      if (!completed && this.recovery === flight) this.recovery = undefined;
    }).catch((error) => {
      if (this.recovery === flight) this.recovery = undefined;
      throw error;
    });
    this.recovery = flight;
    return flight;
  }

  private async recoverPendingDeliveries(): Promise<boolean> {
    if (this.bootstrap.interactive === false) return false;
    await this.config.ready;
    if (this.closing || (!(await this.globalEnabled()) && !this.capabilities.anySessionThreadEnabled())) return false;
    const targets = await this.mailbox.listPendingTargets({
      signal: this.mailboxController.signal,
    });
    for (const target of targets) {
      if (this.closing) return false;
      if (target.hostId !== this.hostId) continue;
      this.scheduleTargetDrain(target);
    }
    return true;
  }

  private async flushLiveMain(sessionId: string): Promise<void> {
    const live = this.liveSession(sessionId);
    const main = live?.accessor.get(IAgentLifecycleService).get(MAIN_AGENT_ID);
    await main?.accessor.get(IWireService).flush();
  }

  private followLifecycle(lifecycle: ISessionManager): DisposableStore {
    const store = new DisposableStore();
    for (const session of lifecycle.list()) this.observeSession(session);
    if (lifecycle.onDidCreateSession !== undefined) {
      store.add(lifecycle.onDidCreateSession((event) => this.observeSession(event.handle)));
    }
    if (lifecycle.onDidForkSession !== undefined) {
      store.add(lifecycle.onDidForkSession((event) => this.observeSession(event.handle)));
    }
    if (lifecycle.onDidArchiveSession !== undefined) {
      store.add(
        lifecycle.onDidArchiveSession((event) => {
          this.cancelWatchesForCaller(event.sessionId);
          const ref = this.refForLifecycleSession(lifecycle, event.sessionId);
          this.detachObservedSession(event.sessionId);
          if (!this.closing && ref !== undefined) this.detach(this.appendLifecycle(ref, 'archived'));
        }),
      );
    }
    if (lifecycle.onDidDeleteSession !== undefined) {
      store.add(
        lifecycle.onDidDeleteSession((event) => {
          this.cancelWatchesForCaller(event.sessionId);
          const ref = this.refForLifecycleSession(lifecycle, event.sessionId);
          this.detachObservedSession(event.sessionId);
          if (!this.closing && ref !== undefined) this.detach(this.appendLifecycle(ref, 'deleted'));
        }),
      );
    }
    if (lifecycle.onDidCloseSession !== undefined) {
      store.add(
        lifecycle.onDidCloseSession((event) => {
          const ref = this.detachObservedSession(event.sessionId);
          if (this.closing || ref === undefined) return;
          this.detach(this.appendLifecycle(ref, 'closed'));
        }),
      );
    }
    return store;
  }

  private liveSession(sessionId: string): ISessionScopeHandle | undefined {
    return this.sessionManager.get(sessionId);
  }

  private observeSession(handle: ISessionScopeHandle): void {
    const ctx = handle.accessor.get(ISessionContext);
    const ref: ThreadRef = {
      hostId: this.hostId,
      workspaceId: ctx.workspaceId,
      sessionId: ctx.sessionId,
    };
    const key = threadIdentity(ref);
    if (this.observedSessions.has(key)) return;
    const store = new DisposableStore();
    const activity = handle.accessor.get(ISessionActivityView);
    let previousState = activity.state();
    let deferredCompleted = false;
    store.add(
      activity.onDidChange((event) => {
        if (this.closing) return;
        const prev = previousState;
        previousState = event.state;
        if (event.cause === 'turn_started' || event.state.mainTurnActive) {
          deferredCompleted = false;
        } else if (event.cause === 'turn_ended') {
          const reason = event.state.lastTurnReason ?? 'failed';
          if (reason === 'completed') {
            if (event.state.busy) {
              deferredCompleted = true;
            } else {
              deferredCompleted = false;
              this.detach(this.appendActivityIfEnabled(ref, 'terminal', reason));
            }
          } else {
            const subagentOnlyEnd = !prev.mainTurnActive && prev.busy && event.state.busy;
            if (!subagentOnlyEnd) {
              deferredCompleted = false;
              this.detach(this.appendActivityIfEnabled(ref, 'terminal', reason));
            }
          }
        } else if (deferredCompleted && !event.state.busy && !event.state.mainTurnActive) {
          deferredCompleted = false;
          this.detach(
            this.appendActivityIfEnabled(
              ref,
              'terminal',
              event.state.lastTurnReason ?? 'completed',
            ),
          );
        }
        if (event.cause === 'interaction' && event.state.pendingInteraction !== 'none') {
          this.detach(this.appendActivityIfEnabled(
            ref,
            'attention',
            event.state.pendingInteraction,
          ));
        }
      }),
    );
    this.observedSessions.set(key, store);
    this.observedSessionKeysById.set(ctx.sessionId, key);
  }

  private refForLifecycleSession(
    lifecycle: ISessionManager,
    sessionId: string,
  ): ThreadRef | undefined {
    const session = lifecycle.get(sessionId);
    if (session !== undefined) {
      const ctx = session.accessor.get(ISessionContext);
      return { hostId: this.hostId, workspaceId: ctx.workspaceId, sessionId };
    }
    const observed = this.observedSessionKeysById.get(sessionId);
    return observed === undefined ? undefined : parseThreadIdentity(observed);
  }

  private detachObservedSession(sessionId: string): ThreadRef | undefined {
    const key = this.observedSessionKeysById.get(sessionId);
    if (key === undefined) return undefined;
    this.observedSessionKeysById.delete(sessionId);
    const store = this.observedSessions.get(key);
    this.observedSessions.delete(key);
    const result = store?.dispose();
    if (isPromiseLike(result)) result.catch(onUnexpectedError);
    return parseThreadIdentity(key);
  }

  private appendLifecycle(ref: ThreadRef, reason: string): Promise<unknown> {
    return this.appendActivityIfEnabled(ref, 'lifecycle', reason);
  }

  private appendActivityIfEnabled(
    target: ThreadRef,
    kind: ThreadActivityKind,
    reason: string,
  ): Promise<unknown> {
    return this.globalEnabled(target).then((enabled) => {
      if (!enabled || this.closing || this.bootstrap.interactive === false) return undefined;
      return this.mailbox.appendActivity({ target, kind, reason }, {
        signal: this.mailboxController.signal,
      });
    });
  }

  private async recordTerminalLifecycleChanges(refs: readonly ThreadRef[]): Promise<void> {
    for (const ref of refs) {
      const summary = await this.sessions.get(ref.sessionId, ref.workspaceId);
      const reason =
        summary === undefined || summary.workspaceId !== ref.workspaceId
          ? 'deleted'
          : summary.archived
            ? 'archived'
            : undefined;
      if (reason === undefined) continue;
      let page;
      try {
        page = await this.mailbox.readActivity(ref, 0, WAIT_ACTIVITY_LIMIT, {
          signal: this.mailboxController.signal,
        });
      } catch (error) {
        if (!(error instanceof ThreadActivityCursorExpiredError)) throw error;
        page = await this.mailbox.readActivity(ref, error.minSeq - 1, WAIT_ACTIVITY_LIMIT, {
          signal: this.mailboxController.signal,
        });
      }
      const alreadyRecorded = page.activities.some(
        (activity) => activity.kind === 'lifecycle' && activity.reason === reason,
      );
      if (!alreadyRecorded) await this.appendLifecycle(ref, reason);
    }
  }

  private async readWaitResult(ref: ThreadRef, cursor: ActivityCursor): Promise<WaitThreadResult> {
    let page;
    try {
      page = await this.mailbox.readActivity(ref, cursor.seq, WAIT_ACTIVITY_LIMIT, {
        signal: this.mailboxController.signal,
      });
    } catch (error) {
      if (!(error instanceof ThreadActivityCursorExpiredError)) throw error;
      throw new Error2(
        ErrorCodes.THREAD_CURSOR_INVALID,
        'Activity cursor is older than retained history; retry ThreadWait without this cursor.',
        {
          details: {
            resyncCursor: encodeCursor({
              v: 1,
              kind: 'activity',
              epoch: error.epoch,
              seq: Math.max(0, error.minSeq - 1),
              thread: threadIdentity(ref),
            }),
          },
        },
      );
    }
    if (page.epoch !== cursor.epoch) {
      throw cursorError('Activity cursor belongs to an expired mailbox epoch.');
    }
    const activities: ThreadActivity[] = page.activities.map((activity) => ({
      ref,
      seq: activity.seq,
      kind: activity.kind,
      at: activity.at,
      reason: activity.reason,
      turnId: activity.turnId,
      messageId: activity.messageId,
    }));
    const seq = activities.at(-1)?.seq ?? cursor.seq;
    return {
      thread: ref,
      cursor: encodeCursor({
        v: 1,
        kind: 'activity',
        epoch: page.epoch,
        seq,
        thread: threadIdentity(ref),
      }),
      activities,
    };
  }

  private detach(operation: Promise<unknown>): void {
    let guarded!: Promise<void>;
    guarded = operation.then(
      () => {},
      (error) => this.log.error('Detached thread communication operation failed', { error }),
    ).finally(() => this.detached.delete(guarded));
    this.detached.add(guarded);
  }

}

function boundedLimit(value: number | undefined, fallback: number, max: number): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < 1 || resolved > max) {
    throw new Error2(ErrorCodes.THREAD_LIMIT_EXCEEDED, `limit must be an integer from 1 to ${max}.`);
  }
  return resolved;
}

function boundedTimeout(value: number | undefined): number {
  const resolved = value ?? DEFAULT_WAIT_TIMEOUT_MS;
  if (!Number.isInteger(resolved) || resolved < 0 || resolved > MAX_WAIT_TIMEOUT_MS) {
    throw new Error2(
      ErrorCodes.THREAD_LIMIT_EXCEEDED,
      `timeoutMs must be an integer from 0 to ${MAX_WAIT_TIMEOUT_MS}.`,
    );
  }
  return resolved;
}

function validateSendInput(input: SendThreadMessageInput): void {
  requireNonEmpty(input.content, 'content');
  requireNonEmpty(input.idempotencyKey, 'idempotencyKey');
  if (input.content.length > 100_000) {
    throw new Error2(ErrorCodes.THREAD_LIMIT_EXCEEDED, 'Message content exceeds 100000 characters.');
  }
  if (input.idempotencyKey.length > 256) {
    throw new Error2(ErrorCodes.THREAD_LIMIT_EXCEEDED, 'idempotencyKey exceeds 256 characters.');
  }
}

function requireNonEmpty(value: string, name: string): void {
  if (value.trim().length === 0) {
    throw new Error2(ErrorCodes.REQUEST_INVALID, `${name} must not be empty.`);
  }
}

function threadDisabled(workspaceId: string): Error2 {
  return new Error2(
    ErrorCodes.THREAD_DISABLED,
    `Thread communication is disabled for workspace "${workspaceId}".`,
  );
}

function cursorError(message: string): Error2 {
  return new Error2(ErrorCodes.THREAD_CURSOR_INVALID, message);
}

function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeCursor<K extends CursorPayload['kind']>(
  value: string,
  kind: K,
): Extract<CursorPayload, { readonly kind: K }> {
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as CursorPayload;
    if (parsed.v !== 1 || parsed.kind !== kind) throw new Error('kind');
    if (kind === 'list' && typeof (parsed as ListCursor).before !== 'string') throw new Error('list');
    if (kind === 'read') {
      const read = parsed as ReadCursor;
      if (!Number.isSafeInteger(read.beforeTurnId) || typeof read.thread !== 'string') throw new Error('read');
      const source = read.source;
      if (source !== undefined && (source === null || typeof source !== 'object' ||
        typeof source.generation !== 'string' || typeof source.epoch !== 'string' ||
        !Number.isSafeInteger(source.watermark) || source.watermark < 0 || typeof source.proof !== 'string')) throw new Error('read source');
    }
    if (
      kind === 'activity' &&
      (typeof (parsed as ActivityCursor).epoch !== 'string' ||
        !Number.isSafeInteger((parsed as ActivityCursor).seq) ||
        typeof (parsed as ActivityCursor).thread !== 'string')
    ) {
      throw new Error('activity');
    }
    return parsed as Extract<CursorPayload, { readonly kind: K }>;
  } catch {
    throw cursorError(`Invalid ${kind} cursor.`);
  }
}

function threadIdentity(ref: ThreadRef): string {
  return `${ref.hostId}\u0000${ref.workspaceId}\u0000${ref.sessionId}`;
}

function parseThreadIdentity(value: string): ThreadRef {
  const [hostId = '', workspaceId = '', sessionId = ''] = value.split('\u0000');
  return { hostId, workspaceId, sessionId };
}

function sameThread(left: ThreadRef, right: ThreadRef): boolean {
  return threadIdentity(left) === threadIdentity(right);
}

function sendWatchId(messageId: string): string {
  return `send:${createHash('sha256').update(messageId).digest('hex').slice(0, 32)}`;
}

function isSkippedBounceTargetError(error: unknown): boolean {
  return isError2(error) && (
    error.code === ErrorCodes.THREAD_NOT_FOUND ||
    error.code === ErrorCodes.THREAD_ARCHIVED ||
    error.code === ErrorCodes.THREAD_CROSS_HOST
  );
}

function isTerminalBounceError(error: unknown): boolean {
  if (isSkippedBounceTargetError(error)) return true;
  if (!isError2(error)) return false;
  return (
    error.code === ErrorCodes.THREAD_DISABLED ||
    error.code === ErrorCodes.THREAD_IDEMPOTENCY_CONFLICT ||
    error.code === ErrorCodes.THREAD_LIMIT_EXCEEDED ||
    error.code === ErrorCodes.REQUEST_INVALID
  );
}

function isTerminalPromptState(state: PromptHandle['state']): boolean {
  return state === 'completed' || state === 'failed' || state === 'cancelled' || state === 'blocked';
}

function isPromptAcceptedState(state: PromptHandle['state']): boolean {
  return state === 'running' || state === 'steered' || isTerminalPromptState(state);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function waitBoundedDelivery(
  deliveryPromise: Promise<SendThreadMessageResult['delivery']>,
  signal?: AbortSignal,
  timeoutMs = FAST_DELIVERY_TIMEOUT_MS,
): Promise<SendThreadMessageResult['delivery']> {
  void deliveryPromise.catch(() => {});
  if (signal?.aborted || timeoutMs <= 0) return Promise.resolve('pending');
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  return new Promise<SendThreadMessageResult['delivery']>((resolve, reject) => {
    onAbort = () => resolve('pending');
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => resolve('pending'), timeoutMs);
    timer.unref?.();
    deliveryPromise.then(
      (delivery) => resolve(delivery),
      (error) => reject(error),
    );
  }).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
    if (signal !== undefined && onAbort !== undefined) {
      signal.removeEventListener('abort', onAbort);
    }
  });
}

registerScopedService(
  LifecycleScope.App,
  IThreadCommunicationService,
  ThreadCommunicationService,
  ScopeActivation.OnScopeCreated,
  'threadCommunication',
);
