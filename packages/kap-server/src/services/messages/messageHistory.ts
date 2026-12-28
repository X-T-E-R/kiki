import { performance } from 'node:perf_hooks';
import { stat } from 'node:fs/promises';
import {
  AGENT_WIRE_RECORD_KEY,
  IAgentBlobService,
  IAgentContextMemoryService,
  IAgentLifecycleService,
  IAgentScopeContext,
  IAppendLogStore,
  IBlobStore,
  IBootstrapService,
  ICpuWorkerService,
  IFileSystemStorageService,
  IQueryStore,
  ISessionContext,
  ISessionIndex,
  ISessionManager,
  ISessionMetadata,
  IWireService,
  MAIN_AGENT_ID,
  createContextTranscriptReducer,
  followSessionLifecycles,
  isQueryStoreValueTooLarge,
  type ContextMessage,
  type ContextTranscript,
  type IAgentScopeHandle,
  type Scope,
  type SessionSummary,
  type WireRecord,
} from '@kiki/agent-core-v2';
import type { ContentPart } from '@kiki/agent-core-v2/kosong/contract/message';
import { MISSING_MEDIA_PLACEHOLDER } from '@kiki/agent-core-v2/agent/blob/agentBlobService';
import { isSharedPointerCage } from '@kiki/agent-core-v2/_base/node/resourceDefaults';
import { logicalByteSize, readLogicalBytes } from '@kiki/agent-core-v2/persistence/coldSegmentLog';
import { readWireContextProjection } from '@kiki/agent-core-v2/persistence/wireContextRead';
import { agentScopeOf, sessionScopeOf, workspacePersistenceScope } from '@kiki/agent-core-v2/workspace/sessionLifecycle/internal/addressing';
import { parseMediaBlobRef } from '@kiki/transcript';

import type { Message, MessageRole } from '@kiki/protocol';
import { toProtocolMessage } from './messageProjection';

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;
const MESSAGE_HISTORY_CACHE_CAPACITY = 128;
export const MESSAGE_HISTORY_CACHE_MAX_ENTRY_BYTES = 2 << 20;
export const SHARED_CAGE_MESSAGE_HISTORY_CACHE_MAX_TOTAL_BYTES = 16 << 20;
export const DEFAULT_MESSAGE_HISTORY_CACHE_MAX_TOTAL_BYTES = 64 << 20;

export function defaultMessageHistoryCacheMaxTotalBytes(sharedCage: boolean = isSharedPointerCage()): number {
  return sharedCage ? SHARED_CAGE_MESSAGE_HISTORY_CACHE_MAX_TOTAL_BYTES : DEFAULT_MESSAGE_HISTORY_CACHE_MAX_TOTAL_BYTES;
}

export const MESSAGE_HISTORY_CACHE_MAX_TOTAL_BYTES = defaultMessageHistoryCacheMaxTotalBytes();
export const MESSAGE_HISTORY_SPILL_MAX_BYTES = 4 << 20;
const MESSAGE_HISTORY_ESTIMATE_MESSAGE_OVERHEAD_BYTES = 256;
const MESSAGE_HISTORY_ESTIMATE_PART_OVERHEAD_BYTES = 32;
const MESSAGE_HISTORY_ESTIMATE_TOOL_CALL_BYTES = 128;
const MESSAGE_HISTORY_ESTIMATE_TOOL_DECLARATION_BYTES = 4096;
const MESSAGE_HISTORY_ESTIMATE_ENTRY_OVERHEAD_BYTES = 512;
const MESSAGE_HISTORY_ESTIMATE_INDEX_ENTRY_BYTES = 64;
const MESSAGE_HISTORY_ESTIMATE_TIMESTAMP_BYTES = 8;
const MESSAGE_HISTORY_SPILL_COLLECTION = '__message_history_spill__';

interface MessageHistoryCacheEntry {
  readonly messages: ContextMessage[];
  readonly createdAtMs: number[];
  readonly explicitIndexes: Map<string, number>;
  readonly observedContext: ContextMessage[];
  readonly scope: string;
  readonly coldMtimeMs?: number;
  offset: number;
  bytes: number;
}

interface MessageHistoryCacheState {
  readonly cache: Map<string, MessageHistoryCacheEntry>;
  totalBytes: number;
  generation: number;
}

const messageHistoryCacheStates = new WeakMap<Scope, MessageHistoryCacheState>();
const messageHistoryLifecycleScopes = new WeakSet<Scope>();
const messageHistoryRefreshes = new WeakMap<Scope, Map<string, MessageHistoryFlight>>();
interface MessageHistoryFlight<T = MessageHistoryCacheEntry> {
  promise: Promise<T>;
  readonly controller: AbortController;
  waiters: number;
  settled: boolean;
}

const coldMessageHistoryRefreshes = new WeakMap<Scope, Map<string, MessageHistoryFlight>>();

/** Count a compatible, already-materialized history plus its live tail without reading the wire. */
export function cachedMessageCount(
  core: Scope,
  sessionId: string,
  contextMessages: readonly ContextMessage[],
): number | undefined {
  const entry = messageHistoryCacheStates.get(core)?.cache.get(sessionId);
  if (entry === undefined || entry.coldMtimeMs !== undefined || !contextTailCompatible(entry.observedContext, contextMessages)) return undefined;
  return entry.messages.length + contextMessages.length - entry.observedContext.length;
}

export function messageHistoryCacheReport(core: Scope): {
  readonly entries: number;
  readonly bytes: number;
  readonly refreshes: number;
} {
  const state = messageHistoryCacheStates.get(core);
  return {
    entries: state?.cache.size ?? 0,
    bytes: state?.totalBytes ?? 0,
    refreshes: messageHistoryRefreshes.get(core)?.size ?? 0,
  };
}

/** Sentinel — the route maps it to 40401. */
export class SessionNotFoundError extends Error {
  readonly sessionId: string;
  constructor(sessionId: string) {
    super(`session ${sessionId} does not exist`);
    this.name = 'SessionNotFoundError';
    this.sessionId = sessionId;
  }
}

/** Sentinel — the route maps it to 40403. */
export class MessageNotFoundError extends Error {
  readonly sessionId: string;
  readonly messageId: string;
  constructor(sessionId: string, messageId: string) {
    super(`message ${messageId} does not exist in session ${sessionId}`);
    this.name = 'MessageNotFoundError';
    this.sessionId = sessionId;
    this.messageId = messageId;
  }
}

export interface MessageListQuery {
  readonly before_id?: string | undefined;
  readonly after_id?: string | undefined;
  readonly page_size?: number | undefined;
  readonly role?: MessageRole | undefined;
  readonly order?: 'asc' | 'desc';
}

export interface PageResponse<T> {
  items: T[];
  has_more: boolean;
}

export interface MessageHistoryEntry {
  readonly index: number;
  readonly contextMessage: ContextMessage;
  readonly message: Message;
}

interface ReadMessageHistory {
  readonly createdAt: number;
  readonly messages: readonly ContextMessage[];
  readonly createdAtMs: readonly number[];
  readonly explicitIndexes: ReadonlyMap<string, number>;
  readonly hydrate: (messages: readonly ContextMessage[]) => Promise<readonly ContextMessage[]>;
  readonly dispose: () => Promise<void>;
}

export async function listMessages(
  core: Scope,
  sessionId: string,
  query: MessageListQuery,
  signal?: AbortSignal,
): Promise<PageResponse<Message>> {
  signal?.throwIfAborted();
  const summary = await core.accessor.get(ISessionIndex).get(sessionId);
  if (summary === undefined) throw new SessionNotFoundError(sessionId);
  const history = await openMessageHistory(core, sessionId, summary, signal);
  try {
    const requestedSize = query.page_size ?? DEFAULT_PAGE_SIZE;
    const pageSize = Math.min(Math.max(requestedSize, 1), MAX_PAGE_SIZE);
    const pivotId = query.before_id ?? query.after_id;
    const pivotIndex = pivotId === undefined
      ? undefined
      : resolveMessageIndex(sessionId, history.messages, history.explicitIndexes, pivotId);
    const high = query.before_id !== undefined && pivotIndex !== undefined
      ? pivotIndex - 1
      : history.messages.length - 1;
    const low = query.after_id !== undefined && pivotIndex !== undefined ? pivotIndex + 1 : 0;
    const selected: Array<{ readonly index: number; readonly message: ContextMessage }> = [];
    const ascending = query.order === 'asc';
    for (let index = ascending ? low : high; index >= low && index <= high && selected.length <= pageSize; index += ascending ? 1 : -1) {
      const message = history.messages[index];
      if (message !== undefined) selected.push({ index, message });
    }
    const hasMore = selected.length > pageSize;
    const page = selected.slice(0, pageSize);
    signal?.throwIfAborted();
    const hydrated = await history.hydrate(page.map((entry) => entry.message));
    const projected = hydrated.map((message, pageIndex) => {
      const index = page[pageIndex]!.index;
      return toProtocolMessage(sessionId, index, message, history.createdAt, history.createdAtMs[index]);
    });
    const filtered = query.role !== undefined
      ? projected.filter((message) => message.role === query.role)
      : projected;
    return { items: filtered, has_more: hasMore };
  } finally {
    await history.dispose();
  }
}

export async function getMessage(
  core: Scope,
  sessionId: string,
  messageId: string,
  signal?: AbortSignal,
): Promise<Message> {
  signal?.throwIfAborted();
  const summary = await core.accessor.get(ISessionIndex).get(sessionId);
  if (summary === undefined) throw new SessionNotFoundError(sessionId);
  const history = await openMessageHistory(core, sessionId, summary, signal);
  try {
    const index = resolveMessageIndex(
      sessionId,
      history.messages,
      history.explicitIndexes,
      messageId,
    );
    if (index === undefined) throw new MessageNotFoundError(sessionId, messageId);
    const contextMessage = history.messages[index];
    if (contextMessage === undefined) throw new MessageNotFoundError(sessionId, messageId);
    signal?.throwIfAborted();
    const [hydrated] = await history.hydrate([contextMessage]);
    return toProtocolMessage(
      sessionId,
      index,
      hydrated!,
      history.createdAt,
      history.createdAtMs[index],
    );
  } finally {
    await history.dispose();
  }
}

export async function loadMessageHistoryEntries(
  core: Scope,
  sessionId: string,
  target?: IAgentScopeHandle,
): Promise<readonly MessageHistoryEntry[]> {
  const live = core.accessor.get(ISessionManager).get(sessionId);
  if (live !== undefined || target !== undefined) {
    const createdAt = live !== undefined
      ? (await live.accessor.get(ISessionMetadata).read()).createdAt
      : (await core.accessor.get(ISessionIndex).get(sessionId))?.createdAt;
    if (createdAt === undefined) throw new SessionNotFoundError(sessionId);
    const agent = target ?? live?.accessor.get(IAgentLifecycleService).get(MAIN_AGENT_ID);
    if (agent === undefined) return [];
    const transcript = await readTranscript(core, agent);
    const history = agent.accessor.get(IAgentContextMemoryService).get();
    const merged = mergeLiveTail(transcript, history);
    let previousMs = Number.NEGATIVE_INFINITY;
    return merged.messages.map((contextMessage, index) => {
      const baseMs = merged.times[index] ?? createdAt + index;
      const createdAtMs = Math.max(previousMs + 1, baseMs);
      previousMs = createdAtMs;
      return {
        index,
        contextMessage,
        message: toProtocolMessage(sessionId, index, contextMessage, createdAt, createdAtMs),
      };
    });
  }
  const summary = await core.accessor.get(ISessionIndex).get(sessionId);
  if (summary === undefined) throw new SessionNotFoundError(sessionId);
  const history = await loadColdMessageHistory(core, sessionId, summary);
  try {
    let previousMs = Number.NEGATIVE_INFINITY;
    return history.messages.map((contextMessage, index) => {
      const baseMs = history.createdAtMs[index] ?? summary.createdAt + index;
      const createdAtMs = Math.max(previousMs + 1, baseMs);
      previousMs = createdAtMs;
      return {
        index,
        contextMessage,
        message: toProtocolMessage(sessionId, index, contextMessage, summary.createdAt, createdAtMs),
      };
    });
  } finally {
    await history.dispose();
  }
}

async function openMessageHistory(
  core: Scope,
  sessionId: string,
  summary: SessionSummary,
  signal?: AbortSignal,
): Promise<ReadMessageHistory> {
  signal?.throwIfAborted();
  const manager = core.accessor.get(ISessionManager);
  if (manager.tryAcquireLive !== undefined || manager.acquireLive !== undefined) {
    const lease =
      manager.tryAcquireLive?.(sessionId, 'messages-read') ??
      (manager.acquireLive !== undefined ? await manager.acquireLive(sessionId, 'messages-read') : undefined);
    if (lease !== undefined) {
      try {
        signal?.throwIfAborted();
        const agent = lease.handle.accessor.get(IAgentLifecycleService).get('main');
        if (agent !== undefined) {
          const entry = await refreshMessageHistoryCache(core, agent, sessionId, summary.createdAt, signal);
          return {
            createdAt: summary.createdAt,
            messages: entry.messages,
            createdAtMs: entry.createdAtMs,
            explicitIndexes: entry.explicitIndexes,
            hydrate: (messages) => rehydrate(agent, messages),
            dispose: async () => { await lease.dispose(); },
          };
        }
        await lease.dispose();
      } catch (error) {
        await lease.dispose();
        throw error;
      }
    }
    return loadColdMessageHistory(core, sessionId, summary, signal);
  }
  const live = manager.get(sessionId);
  if (live !== undefined) {
    const agent = live.accessor.get(IAgentLifecycleService).get('main');
    if (agent !== undefined) {
      const entry = await refreshMessageHistoryCache(core, agent, sessionId, summary.createdAt, signal);
      return {
        createdAt: summary.createdAt,
        messages: entry.messages,
        createdAtMs: entry.createdAtMs,
        explicitIndexes: entry.explicitIndexes,
        hydrate: (messages) => rehydrate(agent, messages),
        dispose: async () => {},
      };
    }
  }
  return loadColdMessageHistory(core, sessionId, summary, signal);
}

async function loadColdMessageHistory(
  core: Scope,
  sessionId: string,
  summary: SessionSummary,
  signal?: AbortSignal,
): Promise<ReadMessageHistory> {
  signal?.throwIfAborted();
  const sessionScope = sessionScopeOf(
    workspacePersistenceScope(core.accessor.get(IBootstrapService).scope('sessions'), summary.workspaceId),
    sessionId,
  );
  let refreshes = coldMessageHistoryRefreshes.get(core);
  if (refreshes === undefined) {
    refreshes = new Map();
    coldMessageHistoryRefreshes.set(core, refreshes);
  }
  let flight = refreshes.get(sessionId);
  if (flight === undefined) {
    const controller = new AbortController();
    const created: MessageHistoryFlight = {
      controller,
      waiters: 0,
      settled: false,
      promise: undefined as unknown as Promise<MessageHistoryCacheEntry>,
    };
    created.promise = refreshColdMessageHistory(
      core, sessionId, sessionScope, summary.createdAt, controller.signal,
    ).finally(() => {
      created.settled = true;
      if (refreshes.get(sessionId) === created) refreshes.delete(sessionId);
    });
    void created.promise.catch(() => undefined);
    flight = created;
    refreshes.set(sessionId, created);
  }
  flight.waiters += 1;
  try {
    const entry = await waitForColdHistory(flight.promise, signal);
    return {
      createdAt: summary.createdAt,
      messages: entry.messages,
      createdAtMs: entry.createdAtMs,
      explicitIndexes: entry.explicitIndexes,
      hydrate: (items) => rehydrateCold(core, sessionScope, items),
      dispose: async () => {},
    };
  } finally {
    flight.waiters -= 1;
    if (!flight.settled && flight.waiters === 0) {
      if (refreshes.get(sessionId) === flight) refreshes.delete(sessionId);
      flight.controller.abort();
    }
  }
}

function waitForColdHistory<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason instanceof Error
        ? signal.reason
        : new DOMException('The operation was aborted', 'AbortError'));
    };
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

async function refreshColdMessageHistory(
  core: Scope,
  sessionId: string,
  sessionScope: string,
  createdAt: number,
  signal?: AbortSignal,
): Promise<MessageHistoryCacheEntry> {
  ensureMessageHistoryLifecycle(core);
  const scope = agentScopeOf(sessionScope, 'main');
  const storage = core.accessor.get(IFileSystemStorageService);
  const [offset, mtime] = await Promise.all([
    logicalByteSize(storage, scope, AGENT_WIRE_RECORD_KEY),
    storage.mtime(scope, AGENT_WIRE_RECORD_KEY),
  ]);
  const state = messageHistoryCacheState(core);
  const generation = state.generation;
  const existing = state.cache.get(sessionId);
  if (existing !== undefined && existing.coldMtimeMs === (mtime ?? 0) &&
    existing.scope === scope && existing.offset === (offset ?? 0)) return existing;
  const spilled = existing === undefined ? await loadSpilledMessageHistory(core, sessionId) : undefined;
  signal?.throwIfAborted();
  if (spilled !== undefined && spilled.coldMtimeMs === (mtime ?? 0) &&
    spilled.scope === scope && spilled.offset === (offset ?? 0)) {
    admitMessageHistoryCacheEntry(state, sessionId, spilled, generation);
    return spilled;
  }
  signal?.throwIfAborted();
  const reducer = createContextTranscriptReducer();
  let sliceStart = performance.now();
  let sliceRecords = 0;
  for await (const record of core.accessor.get(IAppendLogStore).read<WireRecord>(scope, AGENT_WIRE_RECORD_KEY, { signal })) {
    signal?.throwIfAborted();
    reducer.add(record);
    sliceRecords += 1;
    if (sliceRecords >= 256 && performance.now() - sliceStart >= 8) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      signal?.throwIfAborted();
      sliceStart = performance.now();
      sliceRecords = 0;
    }
  }
  const transcript = reducer.result();
  const messages = [...transcript.entries];
  const entry: MessageHistoryCacheEntry = {
    messages,
    createdAtMs: buildCreatedAtMs(transcript.times, messages.length, createdAt),
    explicitIndexes: buildExplicitIndexes(messages),
    observedContext: [],
    scope,
    coldMtimeMs: mtime ?? 0,
    offset: offset ?? 0,
    bytes: 0,
  };
  const admission = admitMessageHistoryCacheEntry(state, sessionId, entry, generation);
  if (admission !== 'stale') {
    await persistSpilledMessageHistory(core, sessionId, entry, admission === 'spill');
  }
  return entry;
}

async function refreshMessageHistoryCache(
  core: Scope,
  agent: IAgentScopeHandle,
  sessionId: string,
  sessionCreatedAtMs: number,
  signal?: AbortSignal,
): Promise<MessageHistoryCacheEntry> {
  signal?.throwIfAborted();
  let refreshes = messageHistoryRefreshes.get(core);
  if (refreshes === undefined) {
    refreshes = new Map();
    messageHistoryRefreshes.set(core, refreshes);
  }
  let flight = refreshes.get(sessionId);
  if (flight === undefined) {
    const controller = new AbortController();
    const created: MessageHistoryFlight = { controller, waiters: 0, settled: false, promise: undefined as unknown as Promise<MessageHistoryCacheEntry> };
    created.promise = refreshMessageHistoryCacheNow(core, agent, sessionId, sessionCreatedAtMs, controller.signal).finally(() => {
      created.settled = true;
      if (refreshes.get(sessionId) === created) refreshes.delete(sessionId);
    });
    void created.promise.catch(() => {});
    flight = created;
    refreshes.set(sessionId, created);
  }
  flight.waiters++;
  try {
    return await waitForColdHistory(flight.promise, signal);
  } finally {
    flight.waiters--;
    if (!flight.settled && flight.waiters === 0) {
      if (refreshes.get(sessionId) === flight) refreshes.delete(sessionId);
      flight.controller.abort();
    }
  }
}

async function refreshMessageHistoryCacheNow(
  core: Scope,
  agent: IAgentScopeHandle,
  sessionId: string,
  sessionCreatedAtMs: number,
  signal?: AbortSignal,
): Promise<MessageHistoryCacheEntry> {
  signal?.throwIfAborted();
  ensureMessageHistoryLifecycle(core);
  const state = messageHistoryCacheState(core);
  const generation = state.generation;
  const contextMessages = agent.accessor.get(IAgentContextMemoryService).get();
  const ephemeral = core.accessor.get(ISessionManager).get(sessionId)?.accessor.get(ISessionContext).ephemeral === true;
  const existing = state.cache.get(sessionId) ?? (ephemeral ? undefined : await loadSpilledMessageHistory(core, sessionId));
  let entry: MessageHistoryCacheEntry;
  if (existing === undefined || existing.coldMtimeMs !== undefined) {
    entry = await rebuildMessageHistoryCache(core, agent, contextMessages, sessionCreatedAtMs, signal);
  } else {
    const tail = await readDurableWireTail(core, agent, existing, signal);
    signal?.throwIfAborted();
    const additions = Math.max(0, contextMessages.length - existing.observedContext.length);
    const compatible =
      contextTailCompatible(existing.observedContext, contextMessages) &&
      tail.creationTimes.length >= additions;
    if (tail.rewritten || !compatible) {
      entry = await rebuildMessageHistoryCache(core, agent, contextMessages, sessionCreatedAtMs, signal);
    } else {
      applyContextTail(existing, contextMessages, tail.creationTimes, sessionCreatedAtMs);
      existing.offset = tail.offset;
      entry = existing;
    }
  }
  signal?.throwIfAborted();
  const admission = admitMessageHistoryCacheEntry(state, sessionId, entry, generation);
  if (!ephemeral) {
    await persistSpilledMessageHistory(core, sessionId, entry, admission === 'spill');
  }
  return entry;
}

function messageHistoryCacheState(core: Scope): MessageHistoryCacheState {
  let state = messageHistoryCacheStates.get(core);
  if (state === undefined) {
    state = { cache: new Map(), totalBytes: 0, generation: 0 };
    messageHistoryCacheStates.set(core, state);
  }
  return state;
}

function ensureMessageHistoryLifecycle(core: Scope): void {
  if (messageHistoryLifecycleScopes.has(core)) return;
  messageHistoryLifecycleScopes.add(core);
  followSessionLifecycles(core.accessor, (service) => {
    const onClose = service.onDidCloseSession(({ sessionId }) =>
      dropMessageHistoryCacheEntry(core, sessionId),
    );
    const onArchive = service.onDidArchiveSession(({ sessionId }) =>
      dropMessageHistoryCacheEntry(core, sessionId),
    );
    return {
      dispose: () => {
        onClose.dispose();
        onArchive.dispose();
      },
    };
  });
}

function dropMessageHistoryCacheEntry(core: Scope, sessionId: string): void {
  const state = messageHistoryCacheStates.get(core);
  if (state === undefined) return;
  const existing = state.cache.get(sessionId);
  if (existing !== undefined) {
    state.cache.delete(sessionId);
    state.totalBytes -= existing.bytes;
  }
  state.generation += 1;
}

function admitMessageHistoryCacheEntry(
  state: MessageHistoryCacheState,
  sessionId: string,
  entry: MessageHistoryCacheEntry,
  generation: number,
): 'admitted' | 'spill' | 'stale' {
  const previous = state.cache.get(sessionId);
  if (previous !== undefined) {
    state.cache.delete(sessionId);
    state.totalBytes -= previous.bytes;
  }
  entry.bytes = estimateMessageHistoryEntryBytes(entry);
  if (generation !== state.generation) return 'stale';
  if (
    MESSAGE_HISTORY_CACHE_CAPACITY <= 0 ||
    MESSAGE_HISTORY_CACHE_MAX_ENTRY_BYTES <= 0 ||
    MESSAGE_HISTORY_CACHE_MAX_TOTAL_BYTES <= 0 ||
    entry.bytes > MESSAGE_HISTORY_CACHE_MAX_ENTRY_BYTES
  ) {
    return 'spill';
  }
  state.cache.set(sessionId, entry);
  state.totalBytes += entry.bytes;
  for (;;) {
    const overCapacity = state.cache.size > MESSAGE_HISTORY_CACHE_CAPACITY;
    const overBytes = state.totalBytes > MESSAGE_HISTORY_CACHE_MAX_TOTAL_BYTES;
    if (!overCapacity && !overBytes) return state.cache.has(sessionId) ? 'admitted' : 'spill';
    const oldest = state.cache.keys().next().value;
    if (oldest === undefined) return 'spill';
    const dropped = state.cache.get(oldest);
    state.cache.delete(oldest);
    if (dropped !== undefined) state.totalBytes -= dropped.bytes;
  }
}

async function loadSpilledMessageHistory(
  core: Scope,
  sessionId: string,
): Promise<MessageHistoryCacheEntry | undefined> {
  let store: IQueryStore | undefined;
  try {
    store = core.accessor.get(IQueryStore);
    const value = await store.get<{
      readonly messages: ContextMessage[];
      readonly createdAtMs: number[];
      readonly explicitIndexes: readonly [string, number][];
      readonly observedContext: ContextMessage[];
      readonly scope: string;
      readonly coldMtimeMs?: number;
      readonly offset: number;
      readonly bytes: number;
    }>(MESSAGE_HISTORY_SPILL_COLLECTION, sessionId);
    if (value === undefined) return undefined;
    if (value.bytes > MESSAGE_HISTORY_SPILL_MAX_BYTES) {
      await store.delete(MESSAGE_HISTORY_SPILL_COLLECTION, sessionId).catch(() => undefined);
      return undefined;
    }
    return { ...value, explicitIndexes: new Map(value.explicitIndexes) };
  } catch (error) {
    if (isQueryStoreValueTooLarge(error)) {
      await store?.delete(MESSAGE_HISTORY_SPILL_COLLECTION, sessionId).catch(() => undefined);
    }
    return undefined;
  }
}

async function persistSpilledMessageHistory(
  core: Scope,
  sessionId: string,
  entry: MessageHistoryCacheEntry,
  spill: boolean,
): Promise<void> {
  const store = core.accessor.get(IQueryStore);
  const estimatedBytes = entry.bytes > 0 ? entry.bytes : estimateMessageHistoryEntryBytes(entry);
  if (!spill || estimatedBytes > MESSAGE_HISTORY_SPILL_MAX_BYTES) {
    await store.delete(MESSAGE_HISTORY_SPILL_COLLECTION, sessionId).catch(() => undefined);
    return;
  }
  const payload = {
    messages: entry.messages,
    createdAtMs: entry.createdAtMs,
    explicitIndexes: [...entry.explicitIndexes],
    observedContext: entry.observedContext,
    scope: entry.scope,
    coldMtimeMs: entry.coldMtimeMs,
    offset: entry.offset,
    bytes: estimatedBytes,
  };
  let encodedBytes = 0;
  try {
    encodedBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  } catch {
    return;
  }
  if (encodedBytes > MESSAGE_HISTORY_SPILL_MAX_BYTES) {
    await store.delete(MESSAGE_HISTORY_SPILL_COLLECTION, sessionId).catch(() => undefined);
    return;
  }
  await store.put(MESSAGE_HISTORY_SPILL_COLLECTION, sessionId, payload).catch(() => undefined);
}

function estimateMessageHistoryEntryBytes(entry: MessageHistoryCacheEntry): number {
  let bytes = MESSAGE_HISTORY_ESTIMATE_ENTRY_OVERHEAD_BYTES;
  bytes += entry.createdAtMs.length * MESSAGE_HISTORY_ESTIMATE_TIMESTAMP_BYTES;
  bytes += entry.explicitIndexes.size * MESSAGE_HISTORY_ESTIMATE_INDEX_ENTRY_BYTES;
  bytes += estimateContextMessagesBytes(entry.messages);
  bytes += estimateContextMessagesBytes(entry.observedContext);
  return bytes;
}

function estimateContextMessagesBytes(messages: readonly ContextMessage[]): number {
  let bytes = 0;
  for (const message of messages) {
    bytes += MESSAGE_HISTORY_ESTIMATE_MESSAGE_OVERHEAD_BYTES;
    bytes += message.role.length * 2;
    if (message.id !== undefined) bytes += message.id.length * 2;
    if (message.name !== undefined) bytes += message.name.length * 2;
    if (message.note !== undefined) bytes += message.note.length * 2;
    if (message.toolCallId !== undefined) bytes += message.toolCallId.length * 2;
    if (message.providerMessageId !== undefined) bytes += message.providerMessageId.length * 2;
    for (const part of message.content) {
      bytes += estimateContentPartBytes(part);
    }
    for (const call of message.toolCalls) {
      bytes +=
        MESSAGE_HISTORY_ESTIMATE_TOOL_CALL_BYTES +
        call.id.length * 2 +
        call.name.length * 2 +
        (call.arguments?.length ?? 0) * 2;
    }
    if (message.tools !== undefined) {
      bytes += message.tools.length * MESSAGE_HISTORY_ESTIMATE_TOOL_DECLARATION_BYTES;
    }
  }
  return bytes;
}

function estimateContentPartBytes(part: ContextMessage['content'][number]): number {
  switch (part.type) {
    case 'text':
      return MESSAGE_HISTORY_ESTIMATE_PART_OVERHEAD_BYTES + part.text.length * 2;
    case 'think':
      return (
        MESSAGE_HISTORY_ESTIMATE_PART_OVERHEAD_BYTES +
        (part.think.length + (part.encrypted?.length ?? 0)) * 2
      );
    case 'image_url':
      return (
        MESSAGE_HISTORY_ESTIMATE_PART_OVERHEAD_BYTES +
        (part.imageUrl.url.length + (part.imageUrl.id?.length ?? 0) + (part.imageUrl.name?.length ?? 0)) * 2
      );
    case 'audio_url':
      return (
        MESSAGE_HISTORY_ESTIMATE_PART_OVERHEAD_BYTES +
        (part.audioUrl.url.length + (part.audioUrl.id?.length ?? 0)) * 2
      );
    case 'video_url':
      return (
        MESSAGE_HISTORY_ESTIMATE_PART_OVERHEAD_BYTES +
        (part.videoUrl.url.length + (part.videoUrl.id?.length ?? 0) + (part.videoUrl.name?.length ?? 0)) * 2
      );
  }
}

async function rebuildMessageHistoryCache(
  core: Scope,
  agent: IAgentScopeHandle,
  contextMessages: readonly ContextMessage[],
  sessionCreatedAtMs: number,
  signal?: AbortSignal,
): Promise<MessageHistoryCacheEntry> {
  signal?.throwIfAborted();
  await agent.accessor.get(IWireService).flush();
  signal?.throwIfAborted();
  const scope = agent.accessor.get(IAgentScopeContext).scope();
  const offset = await logicalByteSize(
    core.accessor.get(IFileSystemStorageService),
    scope,
    AGENT_WIRE_RECORD_KEY,
  ) ?? 0;
  const transcript = await readTranscript(core, agent, signal);
  const merged = mergeLiveTail(transcript, contextMessages);
  const messages = [...merged.messages];
  return {
    messages,
    createdAtMs: buildCreatedAtMs(merged.times, messages.length, sessionCreatedAtMs),
    explicitIndexes: buildExplicitIndexes(messages),
    observedContext: [...contextMessages],
    scope,
    offset,
    bytes: 0,
  };
}

async function readDurableWireTail(
  core: Scope,
  agent: IAgentScopeHandle,
  entry: MessageHistoryCacheEntry,
  signal?: AbortSignal,
): Promise<{ readonly offset: number; readonly creationTimes: number[]; readonly rewritten: boolean }> {
  signal?.throwIfAborted();
  await agent.accessor.get(IWireService).flush();
  signal?.throwIfAborted();
  const storage = core.accessor.get(IFileSystemStorageService);
  const size = await logicalByteSize(storage, entry.scope, AGENT_WIRE_RECORD_KEY) ?? 0;
  signal?.throwIfAborted();
  if (size < entry.offset) return { offset: size, creationTimes: [], rewritten: true };
  if (size === entry.offset) return { offset: size, creationTimes: [], rewritten: false };
  let pending = '';
  const records: WireRecord[] = [];
  const decoder = new TextDecoder();
  for await (const chunk of readLogicalBytes(
    storage,
    entry.scope,
    AGENT_WIRE_RECORD_KEY,
    { start: entry.offset, end: size - 1 },
    { signal },
  )) {
    signal?.throwIfAborted();
    pending += decoder.decode(chunk, { stream: true });
    let newline = pending.indexOf('\n');
    while (newline !== -1) {
      const line = pending.slice(0, newline).replace(/\r$/, '');
      pending = pending.slice(newline + 1);
      if (line.length > 0) records.push(JSON.parse(line) as WireRecord);
      newline = pending.indexOf('\n');
    }
  }
  pending += decoder.decode();
  if (pending.trim().length > 0) return { offset: entry.offset, creationTimes: [], rewritten: true };
  const creationTimes: number[] = [];
  let rewritten = false;
  for (const record of records) {
    if (
      record.type === 'context.undo' ||
      record.type === 'context.clear' ||
      record.type === 'context.apply_compaction'
    ) {
      rewritten = true;
    }
    if (record.type === 'context.append_message' && typeof record.time === 'number') {
      creationTimes.push(record.time);
    }
    if (record.type === 'context.append_loop_event') {
      const event = record['event'] as { readonly type?: string } | undefined;
      if (
        (event?.type === 'step.begin' || event?.type === 'tool.result') &&
        typeof record.time === 'number'
      ) {
        creationTimes.push(record.time);
      }
    }
  }
  return { offset: size, creationTimes, rewritten };
}

function contextTailCompatible(
  previous: readonly ContextMessage[],
  current: readonly ContextMessage[],
): boolean {
  if (current.length < previous.length) return false;
  const stableLength = Math.max(0, previous.length - 1);
  for (let index = 0; index < stableLength; index += 1) {
    if (previous[index] !== current[index]) return false;
  }
  if (previous.length === 0) return true;
  const oldTail = previous.at(-1)!;
  const currentAtTail = current[previous.length - 1];
  return oldTail === currentAtTail ||
    (currentAtTail !== undefined && sameMutableTailMessage(oldTail, currentAtTail));
}

function sameMutableTailMessage(left: ContextMessage, right: ContextMessage): boolean {
  return left.role === 'assistant' && right.role === 'assistant' && left.id === right.id;
}

function applyContextTail(
  entry: MessageHistoryCacheEntry,
  current: readonly ContextMessage[],
  creationTimes: readonly number[],
  sessionCreatedAtMs: number,
): void {
  const observedLength = entry.observedContext.length;
  if (observedLength > 0 && current[observedLength - 1] !== entry.observedContext.at(-1)) {
    const projectedIndex = entry.messages.length - 1;
    if (projectedIndex >= 0) entry.messages[projectedIndex] = current[observedLength - 1]!;
  }
  const additions = current.slice(observedLength);
  const relevantTimes = creationTimes.slice(-additions.length);
  for (let addition = 0; addition < additions.length; addition += 1) {
    const message = additions[addition]!;
    const index = entry.messages.length;
    entry.messages.push(message);
    const base = relevantTimes[addition]!;
    entry.createdAtMs.push(
      Math.max((entry.createdAtMs.at(-1) ?? Number.NEGATIVE_INFINITY) + 1, base, sessionCreatedAtMs + index),
    );
    if (message.id !== undefined && !entry.explicitIndexes.has(message.id)) {
      entry.explicitIndexes.set(message.id, index);
    }
  }
  entry.observedContext.splice(0, entry.observedContext.length, ...current);
}

function buildCreatedAtMs(
  times: readonly (number | undefined)[],
  length: number,
  sessionCreatedAtMs: number,
): number[] {
  const result: number[] = [];
  let previous = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < length; index += 1) {
    const value = Math.max(previous + 1, times[index] ?? sessionCreatedAtMs + index);
    result.push(value);
    previous = value;
  }
  return result;
}

function buildExplicitIndexes(messages: readonly ContextMessage[]): Map<string, number> {
  const indexes = new Map<string, number>();
  for (let index = 0; index < messages.length; index += 1) {
    const id = messages[index]?.id;
    if (id !== undefined && !indexes.has(id)) indexes.set(id, index);
  }
  return indexes;
}

function resolveMessageIndex(
  sessionId: string,
  messages: readonly ContextMessage[],
  explicitIndexes: ReadonlyMap<string, number>,
  messageId: string,
): number | undefined {
  const generatedPrefix = `msg_${sessionId}_`;
  if (messageId.startsWith(generatedPrefix)) {
    const suffix = messageId.slice(generatedPrefix.length);
    if (/^\d+$/.test(suffix)) {
      const index = Number(suffix);
      if (
        messageId === `${generatedPrefix}${String(index).padStart(6, '0')}` &&
        messages[index]?.id === undefined
      ) {
        return index;
      }
    }
  }
  return explicitIndexes.get(messageId);
}

/**
 * One agent's full, ascending, projected message history: the persisted
 * journal (flushed first) folded by the transcript reducer, the unflushed
 * live tail merged in, blob references rehydrated, and timestamps clamped
 * strictly increasing. Shared by the `messages` routes and the `snapshot`
 * route so all history-serving surfaces agree.
 */
export interface CapturedContextMessageHistory {
  readonly messages: readonly ContextMessage[];
  readonly times: readonly (number | undefined)[];
}

interface SnapshotHistoryWireMeta {
  readonly key: string;
  readonly identity?: string;
  readonly size: number;
}

interface SnapshotHistoryEntry {
  readonly fingerprint: string;
  readonly identity?: string;
  readonly offset: number;
  readonly refs: readonly WeakRef<ContextMessage>[];
  readonly times: readonly (number | undefined)[];
  readonly bytes: number;
}

const SNAPSHOT_HISTORY_CACHE_BYTES = 4 << 20;
const SNAPSHOT_WORKER_WIRE_THRESHOLD_BYTES = 1 << 20;
const snapshotHistoryCaches = new WeakMap<Scope, { bytes: number; entries: Map<string, SnapshotHistoryEntry> }>();
const snapshotHistoryFlights = new WeakMap<Scope, Map<string, MessageHistoryFlight<ContextTranscript> & { fingerprint: string }>>();

export async function captureContextMessageHistory(
  core: Scope,
  agent: IAgentScopeHandle,
  contextMessages: readonly ContextMessage[],
  signal?: AbortSignal,
): Promise<CapturedContextMessageHistory> {
  signal?.throwIfAborted();
  await agent.accessor.get(IWireService).flush();
  signal?.throwIfAborted();
  const scope = agent.accessor.get(IAgentScopeContext).scope();
  const storage = core.accessor.get(IFileSystemStorageService);
  const fingerprint = async (): Promise<SnapshotHistoryWireMeta> => {
    const path = storage.pathFor(scope, AGENT_WIRE_RECORD_KEY);
    if (path !== undefined) {
      try {
        const info = await stat(path, { bigint: true });
        signal?.throwIfAborted();
        return {
          key: `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`,
          identity: `${info.dev}:${info.ino}`,
          size: Number(info.size),
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        signal?.throwIfAborted();
        return { key: 'missing', size: 0 };
      }
    }
    const [size, mtime] = await Promise.all([
      logicalByteSize(storage, scope, AGENT_WIRE_RECORD_KEY),
      storage.mtime(scope, AGENT_WIRE_RECORD_KEY),
    ]);
    signal?.throwIfAborted();
    return { key: `${size}:${mtime}`, size: size ?? 0 };
  };
  const before = await fingerprint();
  const cache = snapshotHistoryCaches.get(core);
  const cached = cache?.entries.get(scope);
  if (cached?.fingerprint === before.key && cached.refs.length === contextMessages.length &&
    contextMessages.every((message, index) => cached.refs[index]?.deref() === message)) {
    return { messages: contextMessages, times: cached.times };
  }
  if (
    cached !== undefined &&
    before.identity !== undefined &&
    cached.identity === before.identity &&
    before.size > cached.offset &&
    contextMessages.length >= cached.refs.length
  ) {
    const incremental = await tryCaptureIncrementalHistory(core, storage, scope, cached, before.size, contextMessages, signal);
    if (incremental !== undefined) {
      const after = await fingerprint();
      if (after.key === before.key) {
        rememberSnapshotHistory(core, scope, before, contextMessages, incremental.times);
      }
      return incremental;
    }
  }
  let flights = snapshotHistoryFlights.get(core);
  if (flights === undefined) { flights = new Map(); snapshotHistoryFlights.set(core, flights); }
  let flight = flights.get(scope);
  if (flight === undefined || flight.fingerprint !== before.key) {
    const controller = new AbortController();
    const created: MessageHistoryFlight<ContextTranscript> & { fingerprint: string } = {
      controller, fingerprint: before.key, waiters: 0, settled: false, promise: undefined as unknown as Promise<ContextTranscript>,
    };
    created.promise = readSnapshotTranscript(core, agent, before.size, controller.signal).finally(() => {
      created.settled = true;
      if (flights.get(scope) === created) flights.delete(scope);
    });
    void created.promise.catch(() => {});
    flight = created;
    flights.set(scope, created);
  }
  flight.waiters++;
  let transcript: ContextTranscript;
  try { transcript = await waitForColdHistory(flight.promise, signal); }
  finally {
    flight.waiters--;
    if (!flight.settled && flight.waiters === 0) {
      if (flights.get(scope) === flight) flights.delete(scope);
      flight.controller.abort();
    }
  }
  const history = alignFrozenContextHistory(transcript, contextMessages);
  if (before.key === (await fingerprint()).key) {
    rememberSnapshotHistory(core, scope, before, contextMessages, history.times);
  }
  return history;
}

function rememberSnapshotHistory(
  core: Scope,
  scope: string,
  meta: SnapshotHistoryWireMeta,
  contextMessages: readonly ContextMessage[],
  times: readonly (number | undefined)[],
): void {
  let retained = snapshotHistoryCaches.get(core);
  if (retained === undefined) {
    retained = { bytes: 0, entries: new Map() };
    snapshotHistoryCaches.set(core, retained);
  }
  const previous = retained.entries.get(scope);
  if (previous !== undefined) {
    retained.entries.delete(scope);
    retained.bytes -= previous.bytes;
  }
  const bytes = 256 + times.length * 32;
  if (bytes > SNAPSHOT_HISTORY_CACHE_BYTES) return;
  while (retained.entries.size > 0 && (retained.bytes + bytes > SNAPSHOT_HISTORY_CACHE_BYTES || retained.entries.size >= 32)) {
    const oldest = retained.entries.keys().next().value!;
    retained.bytes -= retained.entries.get(oldest)!.bytes;
    retained.entries.delete(oldest);
  }
  retained.entries.set(scope, {
    fingerprint: meta.key,
    identity: meta.identity,
    offset: meta.size,
    refs: contextMessages.map((message) => new WeakRef(message)),
    times,
    bytes,
  });
  retained.bytes += bytes;
}

async function tryCaptureIncrementalHistory(
  core: Scope,
  storage: IFileSystemStorageService,
  scope: string,
  cached: SnapshotHistoryEntry,
  size: number,
  contextMessages: readonly ContextMessage[],
  signal?: AbortSignal,
): Promise<CapturedContextMessageHistory | undefined> {
  if (storage.readStream !== Object.getPrototypeOf(storage).readStream) return undefined;
  const logs = core.accessor.get(IAppendLogStore);
  if (logs.read !== Object.getPrototypeOf(logs).read) return undefined;
  const stableLength = Math.max(0, cached.refs.length - 1);
  for (let index = 0; index < stableLength; index += 1) {
    const previous = cached.refs[index]?.deref();
    if (previous === undefined || previous !== contextMessages[index]) return undefined;
  }
  if (cached.refs.length > 0) {
    const previousTail = cached.refs.at(-1)?.deref();
    const currentAtTail = contextMessages[cached.refs.length - 1];
    if (
      previousTail === undefined ||
      currentAtTail === undefined ||
      (previousTail !== currentAtTail && !sameMutableTailMessage(previousTail, currentAtTail))
    ) {
      return undefined;
    }
  }
  let pending = '';
  const decoder = new TextDecoder();
  const reducer = createContextTranscriptReducer();
  let sliceStart = performance.now();
  let sliceRecords = 0;
  for await (const chunk of readLogicalBytes(
    storage,
    scope,
    AGENT_WIRE_RECORD_KEY,
    { start: cached.offset, end: size - 1 },
    { signal },
  )) {
    signal?.throwIfAborted();
    pending += decoder.decode(chunk, { stream: true });
    let newline = pending.indexOf('\n');
    while (newline !== -1) {
      const line = pending.slice(0, newline).replace(/\r$/, '');
      pending = pending.slice(newline + 1);
      if (line.length > 0) {
        let record: WireRecord;
        try {
          record = JSON.parse(line) as WireRecord;
        } catch {
          return undefined;
        }
        if (
          record.type === 'context.undo' ||
          record.type === 'context.clear' ||
          record.type === 'context.apply_compaction' ||
          record.type === 'agent.model_switch'
        ) {
          return undefined;
        }
        reducer.add(record);
        sliceRecords += 1;
        if (sliceRecords >= 256 && performance.now() - sliceStart >= 8) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          signal?.throwIfAborted();
          sliceStart = performance.now();
          sliceRecords = 0;
        }
      }
      newline = pending.indexOf('\n');
    }
  }
  pending += decoder.decode();
  if (pending.trim().length > 0) return undefined;
  const tailTranscript = reducer.result();
  const additions = contextMessages.slice(cached.refs.length);
  if (additions.length === 0) {
    return { messages: contextMessages, times: cached.times };
  }
  const alignedTail = alignFrozenContextHistory(tailTranscript, additions);
  const hasUnresolvedIdentity = additions.some(
    (message, index) => contextMessageIdentity(message) !== undefined && alignedTail.times[index] === undefined,
  );
  if (hasUnresolvedIdentity) return undefined;
  return {
    messages: contextMessages,
    times: [...cached.times, ...alignedTail.times],
  };
}

async function readSnapshotTranscript(
  core: Scope,
  agent: IAgentScopeHandle,
  wireBytes: number,
  signal?: AbortSignal,
): Promise<ContextTranscript> {
  const logs = core.accessor.get(IAppendLogStore);
  if (wireBytes >= SNAPSHOT_WORKER_WIRE_THRESHOLD_BYTES && logs.read === Object.getPrototypeOf(logs).read) {
    let workers: ICpuWorkerService | undefined;
    try {
      workers = core.accessor.get(ICpuWorkerService);
    } catch {
      workers = undefined;
    }
    if (workers !== undefined) {
      const scope = agent.accessor.get(IAgentScopeContext).scope();
      const projection = await readWireContextProjection(
        workers.request.bind(workers),
        logs,
        core.accessor.get(IFileSystemStorageService),
        scope,
        AGENT_WIRE_RECORD_KEY,
        signal,
      );
      return projection.transcript;
    }
  }
  return readTranscript(core, agent, signal);
}

export async function loadMessageHistory(
  core: Scope,
  agent: IAgentScopeHandle,
  sessionId: string,
  sessionCreatedAtMs: number,
): Promise<Message[]> {
  const transcript = await readTranscript(core, agent);
  const merged = mergeLiveTail(
    transcript,
    agent.accessor.get(IAgentContextMemoryService).get(),
  );
  return projectMessageHistory(
    agent,
    sessionId,
    sessionCreatedAtMs,
    merged.messages,
    merged.times,
  );
}

export interface CapturedMessageHistoryTail {
  readonly items: Message[];
  readonly has_more: boolean;
}

/**
 * Projects only the newest `tailCount` messages of an already-captured
 * logical history: hydration, DTO mapping, and timestamp clamping run on the
 * tail slice alone. Message ids keep their absolute indexes
 * (`msg_<sessionId>_<absoluteIndex>`), the monotonic timestamp clamp is
 * seeded with the normalized end of the skipped prefix, and `has_more`
 * reports whether older messages exist beyond the tail.
 */
export async function loadCapturedMessageHistoryTail(
  agent: IAgentScopeHandle,
  sessionId: string,
  sessionCreatedAtMs: number,
  contextMessages: readonly ContextMessage[],
  contextMessageTimes: readonly (number | undefined)[],
  tailCount: number,
): Promise<CapturedMessageHistoryTail> {
  const startIndex = Math.max(0, contextMessages.length - Math.max(0, tailCount));
  const hydrated = await rehydrate(agent, contextMessages.slice(startIndex));
  return projectHydratedMessageHistoryTail(
    sessionId,
    sessionCreatedAtMs,
    hydrated,
    contextMessageTimes,
    startIndex,
  );
}

export function projectHydratedMessageHistoryTail(
  sessionId: string,
  sessionCreatedAtMs: number,
  hydratedTail: readonly ContextMessage[],
  contextMessageTimes: readonly (number | undefined)[],
  startIndex: number,
): CapturedMessageHistoryTail {
  let previousMs = normalizedPrefixEndMs(contextMessageTimes, startIndex, sessionCreatedAtMs);
  const items = hydratedTail.map((message, offset) => {
    const index = startIndex + offset;
    const baseMs = contextMessageTimes[index] ?? sessionCreatedAtMs + index;
    const createdAtMs = Math.max(previousMs + 1, baseMs);
    previousMs = createdAtMs;
    return toProtocolMessage(sessionId, index, message, sessionCreatedAtMs, createdAtMs);
  });
  return { items, has_more: startIndex > 0 };
}

function normalizedPrefixEndMs(
  times: readonly (number | undefined)[],
  startIndex: number,
  sessionCreatedAtMs: number,
): number {
  let previousMs = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < startIndex; index += 1) {
    const baseMs = times[index] ?? sessionCreatedAtMs + index;
    previousMs = Math.max(previousMs + 1, baseMs);
  }
  return previousMs;
}

async function projectMessageHistory(
  agent: IAgentScopeHandle,
  sessionId: string,
  sessionCreatedAtMs: number,
  contextMessages: readonly ContextMessage[],
  contextMessageTimes: readonly (number | undefined)[],
): Promise<Message[]> {
  const entries = await rehydrate(agent, contextMessages);
  let previousMs = Number.NEGATIVE_INFINITY;
  return entries.map((message, index) => {
    const baseMs = contextMessageTimes[index] ?? sessionCreatedAtMs + index;
    const createdAtMs = Math.max(previousMs + 1, baseMs);
    previousMs = createdAtMs;
    return toProtocolMessage(sessionId, index, message, sessionCreatedAtMs, createdAtMs);
  });
}

export async function rehydrateCold(
  core: Scope,
  sessionScope: string,
  messages: readonly ContextMessage[],
): Promise<readonly ContextMessage[]> {
  const blobs = core.accessor.get(IBlobStore);
  const out: ContextMessage[] = [];
  for (const message of messages) {
    const content: ContentPart[] = [];
    for (const part of message.content) {
      let updated: Record<string, unknown> | undefined;
      for (const [key, value] of Object.entries(part)) {
        if (value === null || typeof value !== 'object' || !('url' in value) || typeof value.url !== 'string') continue;
        if (!value.url.startsWith('blobref:')) continue;
        const ref = parseMediaBlobRef(value.url);
        const bytes = ref?.kind === 'mime'
          ? await blobs.get(`${agentScopeOf(sessionScope, 'main')}/blobs`, ref.hash).catch(() => undefined)
          : undefined;
        const url = bytes === undefined || ref?.kind !== 'mime'
          ? MISSING_MEDIA_PLACEHOLDER
          : `data:${ref.mime};base64,${Buffer.from(bytes).toString('base64')}`;
        updated ??= { ...part };
        updated[key] = { ...value, url };
      }
      content.push(updated === undefined ? part : updated as unknown as ContentPart);
    }
    out.push({ ...message, content });
  }
  return out;
}

export async function hydrateMessageTail(
  agent: IAgentScopeHandle,
  contextMessages: readonly ContextMessage[],
  tailCount: number,
): Promise<{ readonly hydratedTail: readonly ContextMessage[]; readonly startIndex: number }> {
  const startIndex = Math.max(0, contextMessages.length - Math.max(0, tailCount));
  const hydratedTail = await rehydrate(agent, contextMessages.slice(startIndex));
  return { hydratedTail, startIndex };
}

async function rehydrate(
  agent: IAgentScopeHandle,
  messages: readonly ContextMessage[],
): Promise<readonly ContextMessage[]> {
  const blobs = agent.accessor.get(IAgentBlobService);
  let changed = false;
  const out: ContextMessage[] = [];
  for (const msg of messages) {
    const content = await blobs.loadParts(msg.content);
    if (content === msg.content) {
      out.push(msg);
      continue;
    }
    changed = true;
    out.push({ ...msg, content: [...content] });
  }
  return changed ? out : messages;
}

async function readTranscript(core: Scope, agent: IAgentScopeHandle, signal?: AbortSignal): Promise<ContextTranscript> {
  signal?.throwIfAborted();
  await agent.accessor.get(IWireService).flush();
  signal?.throwIfAborted();
  const scope = agent.accessor.get(IAgentScopeContext).scope();
  const reducer = createContextTranscriptReducer();
  let sliceStart = performance.now();
  let sliceRecords = 0;
  for await (const record of core.accessor
    .get(IAppendLogStore)
    .read<WireRecord>(scope, AGENT_WIRE_RECORD_KEY, { signal })) {
    signal?.throwIfAborted();
    reducer.add(record);
    sliceRecords += 1;
    if (sliceRecords >= 256 && performance.now() - sliceStart >= 8) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      signal?.throwIfAborted();
      sliceStart = performance.now();
      sliceRecords = 0;
    }
  }
  return reducer.result();
}

export function alignFrozenContextHistory(
  transcript: ContextTranscript,
  contextMessages: readonly ContextMessage[],
): CapturedContextMessageHistory {
  const candidates = new Map<
    string,
    { readonly time: number | undefined; unique: boolean }
  >();
  for (let index = 0; index < transcript.entries.length; index++) {
    const identity = contextMessageIdentity(transcript.entries[index]!);
    if (identity === undefined) continue;
    const existing = candidates.get(identity);
    if (existing === undefined) {
      candidates.set(identity, { time: transcript.times[index], unique: true });
    } else {
      existing.unique = false;
    }
  }
  const directPrefix =
    transcript.entries.length === transcript.foldedLength &&
    contextMessages.length <= transcript.foldedLength;
  const times = contextMessages.map((message, index) => {
    const identity = contextMessageIdentity(message);
    if (identity !== undefined) {
      const candidate = candidates.get(identity);
      return candidate?.unique === true ? candidate.time : undefined;
    }
    const transcriptMessage = transcript.entries[index];
    if (
      directPrefix &&
      transcriptMessage !== undefined &&
      contextMessageIdentity(transcriptMessage) === undefined &&
      transcriptMessage.role === message.role
    ) {
      return transcript.times[index];
    }
    return undefined;
  });
  return { messages: contextMessages, times };
}

function contextMessageIdentity(message: ContextMessage): string | undefined {
  if (message.id !== undefined) return `message:${message.id}`;
  if (message.role === 'tool' && message.toolCallId !== undefined) {
    return `tool:${message.toolCallId}`;
  }
  return undefined;
}

function mergeLiveTail(
  transcript: ContextTranscript,
  contextMessages: readonly ContextMessage[],
): {
  readonly messages: readonly ContextMessage[];
  readonly times: readonly (number | undefined)[];
} {
  if (contextMessages.length <= transcript.foldedLength) {
    return { messages: transcript.entries, times: transcript.times };
  }
  const tail = contextMessages.slice(transcript.foldedLength);
  return {
    messages: [...transcript.entries, ...tail],
    times: [...transcript.times, ...tail.map(() => undefined)],
  };
}
