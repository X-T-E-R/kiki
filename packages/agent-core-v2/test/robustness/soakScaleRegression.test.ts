import { createHash } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DisposableStore } from '#/_base/di/lifecycle';
import { SyncDescriptor } from '#/_base/di/descriptors';
import { createServices, TestInstantiationService } from '#/_base/di/test';
import { Emitter, Event } from '#/_base/event';
import { IAgentBlobService } from '#/agent/blob/agentBlobService';
import { IAgentContextInjectorService } from '#/agent/contextInjector/contextInjector';
import { AgentContextInjectorService } from '#/agent/contextInjector/contextInjectorService';
import { ContextAppendLoopEvent, ContextSpliced } from '#/agent/contextMemory/contextEvents';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import type { ContextMessage } from '#/agent/contextMemory/types';
import { fingerprintCanonicalMessage } from '#/agent/llmRequester/turnCacheEnvelope';
import { IAgentLoopService } from '#/agent/loop/loop';
import {
  TurnEnded,
  turnKey,
  TurnPrompt,
  type TurnModelState,
} from '#/agent/loop/turnOps';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IAgentStateService } from '#/agent/state/agentState';
import { AgentStateService } from '#/agent/state/agentStateService';
import { IAgentSystemReminderService } from '#/agent/systemReminder/systemReminder';
import { AgentSystemReminderService } from '#/agent/systemReminder/systemReminderService';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { AgentToolRegistryService } from '#/agent/toolRegistry/toolRegistryService';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { CapabilitySnapshotService } from '#/app/capabilitySnapshot/capabilitySnapshotService';
import { ColdCompactionService } from '#/app/coldCompaction/coldCompactionService';
import { IConfigService } from '#/app/config/config';
import type { ICpuWorkerService } from '#/app/cpuWorker/cpuWorkerService';
import type { Message } from '#/kosong/contract/message';
import { IEventBus } from '#/app/event/eventBus';
import { EventBusService } from '#/app/event/eventBusService';
import { RoomService } from '#/app/room/roomService';
import { ISessionIndex } from '#/app/sessionIndex/sessionIndex';
import { ISessionManager } from '#/app/sessionManager/sessionManager';
import { WorkspacePathIndex } from '#/os/backends/node-local/workspacePathIndex';
import { JsonAtomicDocumentStore } from '#/persistence/backends/node-fs/atomicDocumentStore';
import { FileStorageService } from '#/persistence/backends/node-fs/fileStorageService';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { IFileSystemStorageService } from '#/persistence/interface/storage';
import { readPersistedAgentProfileSnapshot } from '#/session/agentProfileSnapshot';
import { IEventDispatcher } from '#/state/eventDispatcher';
import {
  EventDispatcherService,
  withForkCheckpointSource,
} from '#/state/eventDispatcherService';
import { IWireService, type WireJournalReadOptions } from '#/wire/wire';
import type { WireRecord } from '#/wire/record';
import {
  agentScopeOf,
  sessionScopeOf,
  workspacePersistenceScope,
} from '#/workspace/sessionLifecycle/internal/addressing';
import { registerLogServices } from '../_base/log/stubs';
import { registerContextMemoryServices, type StubContextMemory } from '../agent/contextMemory/stubs';
import { runWillBeginStepHooks, stubLoopWithHooks, stubWire } from '../agent/loop/stubs';

const noopBlob: IAgentBlobService = {
  _serviceBrand: undefined,
  offloadParts: async (parts) => parts,
  loadParts: async (parts) => parts,
  isBlobRef: () => false,
};

function makeTurnWireRecords(turnCount: number, startTurnId = 1): WireRecord[] {
  const records: WireRecord[] = [];
  for (let i = startTurnId; i < startTurnId + turnCount; i += 1) {
    records.push({
      type: 'turn.prompt',
      turnId: i,
      input: [{ type: 'text', text: `prompt ${i}` }],
      origin: { kind: 'user' },
      time: i * 10,
    });
    records.push({
      type: 'context.append_loop_event',
      turnId: i,
      stepId: `t${i}.1`,
      event: {
        role: 'assistant',
        content: [{ type: 'text', text: `reply ${i}` }],
      },
      time: i * 10 + 1,
    });
    records.push({
      type: 'context.append_loop_event',
      turnId: i,
      stepId: `t${i}.1`,
      event: {
        role: 'tool',
        toolCallId: `tc_${i}`,
        content: [{ type: 'text', text: 'ok' }],
      },
      time: i * 10 + 2,
    });
    records.push({
      type: 'turn.ended',
      turnId: i,
      reason: 'completed',
      time: i * 10 + 3,
    });
  }
  return records;
}

function buildWireBytes(records: readonly WireRecord[]): { bytes: Buffer; offsets: number[] } {
  const chunks: Buffer[] = [];
  const offsets: number[] = [];
  let cursor = 0;
  for (const record of records) {
    offsets.push(cursor);
    const line = Buffer.from(`${JSON.stringify(record)}\n`, 'utf8');
    chunks.push(line);
    cursor += line.length;
  }
  return { bytes: Buffer.concat(chunks), offsets };
}

function createByteIndexedWire(
  records: readonly WireRecord[],
  bytes: Buffer,
  offsets: readonly number[],
  readLog: WireJournalReadOptions[],
): IWireService {
  const headHash = createHash('sha256')
    .update(bytes.subarray(0, Math.min(bytes.length, 65_536)))
    .digest('hex');
  return {
    _serviceBrand: undefined,
    seal: async () => {},
    appendRecord: () => {},
    flush: async () => {},
    journalIdentity: async () => ({
      size: bytes.length,
      mtimeMs: 1_000,
      headHash,
      storeGeneration: 'gen-1',
    }),
    journalSha256: async (endByte) => {
      if (endByte > bytes.length) return undefined;
      return createHash('sha256').update(bytes.subarray(0, endByte)).digest('hex');
    },
    journalBoundarySha256: async (endByte) => {
      if (endByte > bytes.length) return undefined;
      const start = Math.max(0, endByte - 4096);
      return createHash('sha256').update(bytes.subarray(start, endByte)).digest('hex');
    },
    readJournal: async function* (options?: WireJournalReadOptions) {
      readLog.push(options ?? {});
      const startByte = options?.startByte ?? 0;
      for (let i = 0; i < records.length; i += 1) {
        if (offsets[i]! < startByte) continue;
        yield records[i]!;
      }
    },
  };
}

function makeAgentScopeContext(workspaceId: string, sessionId: string, agentId: string): IAgentScopeContext {
  const base = agentScopeOf(sessionScopeOf(workspacePersistenceScope('sessions', workspaceId), sessionId), agentId);
  return {
    _serviceBrand: undefined,
    agentId,
    scope: (sub?: string) => (sub ? `${base}/${sub}` : base),
  };
}

describe('Lens 1 soak/memory/scale regressions (agent-core-v2)', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('folds 5,000 turns in silent replay via directSilentFold with exact parity and frozen state', async () => {
    const turnCount = 5_000;
    const records = makeTurnWireRecords(turnCount);
    const disposables = new DisposableStore();
    const ix = new TestInstantiationService();
    disposables.add(ix);
    ix.stub(IEventBus, new EventBusService());
    ix.stub(IAgentBlobService, noopBlob);
    ix.stub(IWireService, {
      _serviceBrand: undefined,
      seal: async () => {},
      appendRecord: () => {},
      flush: async () => {},
      readJournal: async function* () {
        for (const r of records) yield r;
      },
    });
    ix.stub(IAgentStateService, new SyncDescriptor(AgentStateService));
    ix.stub(IEventDispatcher, new SyncDescriptor(EventDispatcherService));

    const state = ix.get(IAgentStateService);
    state.contributeState(turnKey);
    const dispatcher = ix.get(IEventDispatcher);

    const startedAt = performance.now();
    await dispatcher.restore();
    const elapsedMs = performance.now() - startedAt;

    const restored = state.get(turnKey);
    expect(restored.nextTurnId).toBe(turnCount + 1);
    expect(restored.activeTurnIds).toHaveLength(turnCount);
    expect(restored.activeTurnIds?.[0]).toBe(1);
    expect(restored.activeTurnIds?.[turnCount - 1]).toBe(turnCount);
    expect(restored.openTurnIds).toEqual([]);
    expect(restored.anchorTurnIds).toHaveLength(turnCount);
    expect(Object.isFrozen(restored)).toBe(true);
    expect(Object.isFrozen(restored.activeTurnIds)).toBe(true);
    expect(elapsedMs).toBeLessThan(1_500);

    const sampleCount = 50;
    const liveIx = new TestInstantiationService();
    disposables.add(liveIx);
    liveIx.stub(IEventBus, new EventBusService());
    liveIx.stub(IAgentBlobService, noopBlob);
    liveIx.stub(IWireService, {
      _serviceBrand: undefined,
      seal: async () => {},
      appendRecord: () => {},
      flush: async () => {},
      readJournal: async function* () {},
    });
    liveIx.stub(IAgentStateService, new SyncDescriptor(AgentStateService));
    liveIx.stub(IEventDispatcher, new SyncDescriptor(EventDispatcherService));
    const liveState = liveIx.get(IAgentStateService);
    liveState.contributeState(turnKey);
    const liveDispatcher = liveIx.get(IEventDispatcher);
    await liveDispatcher.restore();
    for (let i = 1; i <= sampleCount; i += 1) {
      await liveDispatcher.dispatch(
        new TurnPrompt({
          turnId: i,
          input: [{ type: 'text', text: `prompt ${i}` }],
          origin: { kind: 'user' },
        }),
      );
      await liveDispatcher.dispatch(
        new ContextAppendLoopEvent({
          event: { type: 'step.begin', uuid: `u-${i}`, turnId: String(i), step: 1 },
        }),
      );
      await liveDispatcher.dispatch(new TurnEnded({ turnId: i, reason: 'completed' }));
    }
    const sampleSilentIx = new TestInstantiationService();
    disposables.add(sampleSilentIx);
    sampleSilentIx.stub(IEventBus, new EventBusService());
    sampleSilentIx.stub(IAgentBlobService, noopBlob);
    sampleSilentIx.stub(IWireService, {
      _serviceBrand: undefined,
      seal: async () => {},
      appendRecord: () => {},
      flush: async () => {},
      readJournal: async function* () {
        for (const r of makeTurnWireRecords(sampleCount)) yield r;
      },
    });
    sampleSilentIx.stub(IAgentStateService, new SyncDescriptor(AgentStateService));
    sampleSilentIx.stub(IEventDispatcher, new SyncDescriptor(EventDispatcherService));
    const sampleSilentState = sampleSilentIx.get(IAgentStateService);
    sampleSilentState.contributeState(turnKey);
    await sampleSilentIx.get(IEventDispatcher).restore();
    expect(sampleSilentState.get(turnKey)).toEqual(liveState.get(turnKey));

    disposables.dispose();
  });

  it('restores forked agent from source checkpoint tail and falls back on prefix mismatch', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kiki-fork-ckpt-'));
    tempDirs.push(dir);
    const storage = new FileStorageService(dir);
    const documents = new JsonAtomicDocumentStore(storage);
    const workspaceId = 'ws-1';
    const sourceSessionId = 'sess-src';
    const forkSessionId = 'sess-fork';
    const agentId = 'main';

    const prefixRecords = makeTurnWireRecords(300, 1);
    const prefixWire = buildWireBytes(prefixRecords);
    const sourceReadLog: WireJournalReadOptions[] = [];

    const disposables = new DisposableStore();
    const srcIx = new TestInstantiationService();
    disposables.add(srcIx);
    srcIx.stub(IEventBus, new EventBusService());
    srcIx.stub(IAgentBlobService, noopBlob);
    srcIx.stub(IAtomicDocumentStore, documents);
    srcIx.stub(IAgentScopeContext, makeAgentScopeContext(workspaceId, sourceSessionId, agentId));
    const sourceWire = createByteIndexedWire(
      prefixRecords,
      prefixWire.bytes,
      prefixWire.offsets,
      sourceReadLog,
    );
    srcIx.stub(IWireService, sourceWire);
    srcIx.stub(IAgentStateService, new SyncDescriptor(AgentStateService));
    srcIx.stub(IEventDispatcher, new SyncDescriptor(EventDispatcherService));

    const srcState = srcIx.get(IAgentStateService);
    srcState.contributeState(turnKey);
    const srcDispatcher = srcIx.get(IEventDispatcher);
    await srcDispatcher.restore();
    const saved = await srcDispatcher.saveReplayCheckpoint?.();
    expect(saved).toBe(true);

    const tailRecords = makeTurnWireRecords(1, 301);
    const forkRecords = [...prefixRecords, ...tailRecords];
    const forkWire = buildWireBytes(forkRecords);
    const forkReadLog: WireJournalReadOptions[] = [];

    const forkIx = new TestInstantiationService();
    disposables.add(forkIx);
    forkIx.stub(IEventBus, new EventBusService());
    forkIx.stub(IAgentBlobService, noopBlob);
    forkIx.stub(IAtomicDocumentStore, documents);
    forkIx.stub(IAgentScopeContext, makeAgentScopeContext(workspaceId, forkSessionId, agentId));
    forkIx.stub(
      IWireService,
      createByteIndexedWire(forkRecords, forkWire.bytes, forkWire.offsets, forkReadLog),
    );
    forkIx.stub(IAgentStateService, new SyncDescriptor(AgentStateService));
    forkIx.stub(IEventDispatcher, new SyncDescriptor(EventDispatcherService));

    const forkState = forkIx.get(IAgentStateService);
    forkState.contributeState(turnKey);
    const forkDispatcher = forkIx.get(IEventDispatcher);

    await withForkCheckpointSource(
      { sourceSessionId, sourceAgentWire: () => sourceWire },
      () => forkDispatcher.restore(),
    );

    expect(forkReadLog).toHaveLength(1);
    expect(forkReadLog[0]?.startByte).toBe(prefixWire.bytes.length);
    const restoredFork = forkState.get(turnKey) as TurnModelState;
    expect(restoredFork.nextTurnId).toBe(302);
    expect(restoredFork.activeTurnIds).toHaveLength(301);
    expect(restoredFork.activeTurnIds?.[300]).toBe(301);

    const truncatedRecords = makeTurnWireRecords(120, 1);
    const truncatedWire = buildWireBytes(truncatedRecords);
    const truncatedReadLog: WireJournalReadOptions[] = [];
    const truncIx = new TestInstantiationService();
    disposables.add(truncIx);
    truncIx.stub(IEventBus, new EventBusService());
    truncIx.stub(IAgentBlobService, noopBlob);
    truncIx.stub(IAtomicDocumentStore, documents);
    truncIx.stub(IAgentScopeContext, makeAgentScopeContext(workspaceId, 'sess-fork-trunc', agentId));
    truncIx.stub(
      IWireService,
      createByteIndexedWire(
        truncatedRecords,
        truncatedWire.bytes,
        truncatedWire.offsets,
        truncatedReadLog,
      ),
    );
    truncIx.stub(IAgentStateService, new SyncDescriptor(AgentStateService));
    truncIx.stub(IEventDispatcher, new SyncDescriptor(EventDispatcherService));

    const truncState = truncIx.get(IAgentStateService);
    truncState.contributeState(turnKey);
    await withForkCheckpointSource(
      { sourceSessionId, sourceAgentWire: () => sourceWire },
      () => truncIx.get(IEventDispatcher).restore(),
    );

    expect(truncatedReadLog).toHaveLength(1);
    expect(truncatedReadLog[0]?.startByte).toBeUndefined();
    expect(truncState.get(turnKey).activeTurnIds).toHaveLength(120);

    await disposables.dispose();
  });

  it('caches canonical message fingerprints across projected wrapper copies and invalidates on text mutation', () => {
    const sharedParts = Array.from({ length: 2_000 }, (_, i) => ({
      type: 'text' as const,
      text: `message payload ${i} ${'x'.repeat(256)}`,
    }));

    const firstPassMessages: Message[] = sharedParts.map((part) => ({
      role: 'user' as const,
      content: [part],
      toolCalls: [],
    }));
    const secondPassMessages: Message[] = sharedParts.map((part) => ({
      role: 'user' as const,
      content: [part],
      toolCalls: [],
    }));

    const firstHashes = firstPassMessages.map((msg) => fingerprintCanonicalMessage(msg));
    const secondStart = performance.now();
    const secondHashes = secondPassMessages.map((msg) => fingerprintCanonicalMessage(msg));
    const secondElapsedMs = performance.now() - secondStart;

    expect(secondHashes).toEqual(firstHashes);
    expect(secondElapsedMs).toBeLessThan(200);

    const part = { type: 'text' as const, text: 'hello' };
    const withoutToolCalls = fingerprintCanonicalMessage({
      role: 'assistant',
      content: [part],
    } as unknown as Message);
    const withEmptyToolCalls = fingerprintCanonicalMessage({
      role: 'assistant',
      content: [part],
      toolCalls: [],
    });
    expect(withoutToolCalls).not.toBe(withEmptyToolCalls);

    const mutablePart = { type: 'text' as const, text: 'before' };
    const hashBefore = fingerprintCanonicalMessage({
      role: 'user',
      content: [mutablePart],
      toolCalls: [],
    });
    mutablePart.text = 'after';
    const hashAfter = fingerprintCanonicalMessage({
      role: 'user',
      content: [mutablePart],
      toolCalls: [],
    });
    expect(hashAfter).not.toBe(hashBefore);
  });

  it('indexes context injections incrementally across 5,000 messages and invalidates on splice', async () => {
    const disposables = new DisposableStore();
    const loop = stubLoopWithHooks();
    const ix = createServices(disposables, {
      base: [registerContextMemoryServices, registerLogServices],
      strict: true,
      additionalServices: (reg) => {
        reg.defineInstance(IAgentLoopService, loop);
        reg.defineInstance(IWireService, stubWire());
        reg.defineInstance(IAgentStateService, new AgentStateService());
        reg.define(IAgentToolRegistryService, AgentToolRegistryService);
        reg.define(IAgentSystemReminderService, AgentSystemReminderService);
        reg.define(IAgentContextInjectorService, AgentContextInjectorService);
      },
    });
    const context = ix.get(IAgentContextMemoryService) as StubContextMemory;
    const svc = ix.get(IAgentContextInjectorService);

    for (let p = 0; p < 15; p += 1) {
      const idx = p;
      svc.register(`provider_${idx}`, ({ lastInjectedAt }) =>
        lastInjectedAt === null ? `state-${idx}-v1` : undefined,
      );
    }

    for (let i = 0; i < 5_000; i += 1) {
      context.append({
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: [{ type: 'text', text: `msg-${i}` }],
        toolCalls: [],
        origin: { kind: i % 2 === 0 ? 'user' : 'assistant' },
      } as ContextMessage);
    }

    await runWillBeginStepHooks(loop);
    const afterFirstLength = context.get().length;
    expect(afterFirstLength).toBe(5_015);

    const steadyStart = performance.now();
    for (let step = 0; step < 30; step += 1) {
      context.append({
        role: 'user',
        content: [{ type: 'text', text: `steady-${step}` }],
        toolCalls: [],
        origin: { kind: 'user' },
      } as ContextMessage);
      await runWillBeginStepHooks(loop);
    }
    const steadyElapsedMs = performance.now() - steadyStart;
    expect(steadyElapsedMs).toBeLessThan(300);
    expect(context.get().length).toBe(afterFirstLength + 30);

    const bus = ix.get(IEventBus);
    const beforeSplice = context.get().length;
    context.clear();
    const replacement: ContextMessage = {
      role: 'user',
      content: [{ type: 'text', text: 'after-clear' }],
      toolCalls: [],
      origin: { kind: 'user' },
    };
    context.append(replacement);
    bus.publish(new ContextSpliced({ start: 0, deleteCount: beforeSplice, messages: [replacement] }));

    await runWillBeginStepHooks(loop);
    const messagesAfterReset = context.get();
    expect(messagesAfterReset.some((m) => m.origin?.kind === 'injection')).toBe(true);

    await disposables.dispose();
  });

  it('omits recursive watcher on initial overflow and closes active watcher when a refresh overflows', async () => {
    const overflowRoot = await mkdtemp(join(tmpdir(), 'kiki-wpi-overflow-'));
    tempDirs.push(overflowRoot);

    let overflowWatchCalls = 0;
    const overflowCpu: ICpuWorkerService = {
      _serviceBrand: undefined,
      request: async () => ({ overflow: true, entries: [] }) as never,
    };
    const overflowIndex = new WorkspacePathIndex(
      overflowRoot,
      overflowCpu,
      undefined,
      {
        watch: () => {
          overflowWatchCalls += 1;
          return { on: () => {}, unref: () => {}, close: () => {} } as never;
        },
        reconcileDebounceMs: 10,
      },
    );

    await overflowIndex.refresh();
    const initialResult = await overflowIndex.glob(overflowRoot, '*');
    expect(initialResult).toBeUndefined();
    expect(overflowWatchCalls).toBe(0);
    expect(overflowIndex.isWatching).toBe(false);
    expect(overflowIndex.isOverflowed).toBe(true);
    await overflowIndex.dispose();

    const transitionRoot = await mkdtemp(join(tmpdir(), 'kiki-wpi-transition-'));
    tempDirs.push(transitionRoot);

    let phase: 'ok1' | 'overflow' | 'ok2' = 'ok1';
    let watchCalls = 0;
    let closeCalls = 0;
    const transitionCpu: ICpuWorkerService = {
      _serviceBrand: undefined,
      request: async () => {
        if (phase === 'overflow') return { overflow: true, entries: [] } as never;
        return {
          overflow: false,
          entries: [{ path: 'a.txt', name: 'a.txt', kind: 'file', sensitive: false, mtimeMs: 1 }],
        } as never;
      },
    };
    const transitionIndex = new WorkspacePathIndex(
      transitionRoot,
      transitionCpu,
      undefined,
      {
        watch: () => {
          watchCalls += 1;
          return {
            on: () => {},
            unref: () => {},
            close: () => {
              closeCalls += 1;
            },
          } as never;
        },
        reconcileDebounceMs: 10,
      },
    );

    await transitionIndex.refresh();
    const files1 = await transitionIndex.glob(transitionRoot, '*');
    expect(files1).toHaveLength(1);
    expect(watchCalls).toBe(1);
    expect(closeCalls).toBe(0);
    expect(transitionIndex.isWatching).toBe(true);

    phase = 'overflow';
    await transitionIndex.refresh();
    expect(closeCalls).toBe(1);
    expect(transitionIndex.isWatching).toBe(false);
    expect(transitionIndex.isOverflowed).toBe(true);

    phase = 'ok2';
    await transitionIndex.refresh();
    expect(watchCalls).toBe(2);
    expect(transitionIndex.isWatching).toBe(true);
    expect(transitionIndex.isOverflowed).toBe(false);

    await transitionIndex.dispose();
    expect(closeCalls).toBe(2);
  });

  it('attaches zero residual abort listeners in RoomService.waitForQuestionTurn after >100 polls', async () => {
    vi.useFakeTimers();
    let headId = 'other-q';
    const roomService = Object.create(RoomService.prototype) as {
      documents: { get: (scope: string, key: string) => Promise<unknown> };
      runtimes: Map<string, { activeQuestionSessionId?: string }>;
      waitForQuestionTurn(roomId: string, questionId: string, signal: AbortSignal): Promise<void>;
    };
    roomService.runtimes = new Map([['room-1', { activeQuestionSessionId: 'sess-other' }]]);
    roomService.documents = {
      get: async () => ({
        id: 'room-1',
        name: 'Room',
        members: [],
        createdAt: 1,
        updatedAt: 1,
        questionQueue: [
          { id: headId, sessionId: 'sess-other', status: 'active', createdAt: 1 },
          { id: 'my-q', sessionId: 'sess-me', status: 'queued', createdAt: 2 },
        ],
      }),
    };

    const controller = new AbortController();
    const waitPromise = roomService.waitForQuestionTurn('room-1', 'my-q', controller.signal);

    let maxObservedListeners = 0;
    for (let i = 0; i < 120; i += 1) {
      const count = getEventListeners(controller.signal, 'abort').length;
      if (count > maxObservedListeners) maxObservedListeners = count;
      await vi.advanceTimersByTimeAsync(100);
    }

    expect(maxObservedListeners).toBeLessThanOrEqual(1);
    headId = 'my-q';
    await vi.advanceTimersByTimeAsync(100);
    await waitPromise;

    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('detaches abort listener in waitForPersistedAgentProfile when shared flight resolves', async () => {
    let releaseRead!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const bytes = Buffer.from(
      `${JSON.stringify({ type: 'profile.bind', profileName: 'coder', thinkingEffort: 'high', systemPrompt: '', disallowedTools: [], time: 1 })}\n`,
    );
    const host = {
      storage: {
        size: async () => bytes.length,
        mtime: async () => 10,
        pathFor: () => undefined,
        read: async () => undefined,
        readStream: async function* () {
          await gate;
          yield bytes;
        },
      },
      appendLog: { flush: async () => {} },
    };

    const controller = new AbortController();
    const first = readPersistedAgentProfileSnapshot(host as never, 'ws', 'sess-abort-1', 'main', undefined);
    const waiters = Array.from({ length: 20 }, () =>
      readPersistedAgentProfileSnapshot(host as never, 'ws', 'sess-abort-1', 'main', undefined, controller.signal),
    );

    releaseRead();
    const results = await Promise.all([first, ...waiters]);
    expect(results[0]?.profileName).toBe('coder');
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('prunes session-keyed maps on deletion in CapabilitySnapshotService and ColdCompactionService', () => {
    const deleteEmitter = new Emitter<{ sessionId: string; workspaceId: string }>();
    const accessEmitter = new Emitter<string>();
    const fakeSessions = {
      _serviceBrand: undefined,
      onDidDeleteSession: deleteEmitter.event,
      onWillAccessSession: accessEmitter.event,
    } as unknown as ISessionManager;

    const fakeConfig = {
      _serviceBrand: undefined,
      ready: Promise.resolve(),
      get: () => ({}),
    } as unknown as IConfigService;

    const cap = new CapabilitySnapshotService(fakeConfig, {
      current: fakeSessions,
      onDidChange: Event.None as Event<void>,
    });
    cap.memoryAvailable('ws-1', 's-1');
    cap.memoryAvailable('ws-1', 's-2');
    const capMap = (cap as unknown as { bySession: Map<string, unknown> }).bySession;
    expect(capMap.has('s-1')).toBe(true);
    deleteEmitter.fire({ sessionId: 's-1', workspaceId: 'ws-1' });
    expect(capMap.has('s-1')).toBe(false);
    expect(capMap.has('s-2')).toBe(true);
    cap.dispose();
    expect(capMap.size).toBe(0);

    const cold = new ColdCompactionService(
      { _serviceBrand: undefined, ready: Promise.resolve(), scope: (s: string) => s } as unknown as IBootstrapService,
      { _serviceBrand: undefined, pathFor: () => undefined } as unknown as IFileSystemStorageService,
      { _serviceBrand: undefined } as unknown as ISessionIndex,
      fakeSessions,
      fakeConfig,
    );
    const checked = (cold as unknown as { checkedUpdatedAt: Map<string, number> }).checkedUpdatedAt;
    const recent = (cold as unknown as { recentForegroundAccess: Map<string, number> }).recentForegroundAccess;
    checked.set('s-10', 123);
    accessEmitter.fire('s-10');
    expect(checked.has('s-10')).toBe(true);
    expect(recent.has('s-10')).toBe(true);
    deleteEmitter.fire({ sessionId: 's-10', workspaceId: 'ws-1' });
    expect(checked.has('s-10')).toBe(false);
    expect(recent.has('s-10')).toBe(false);
    cold.dispose();
    deleteEmitter.dispose();
    accessEmitter.dispose();
  });
});
