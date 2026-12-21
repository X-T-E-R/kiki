import { createHash } from 'node:crypto';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SyncDescriptor } from '#/_base/di/descriptors';
import { DisposableStore } from '#/_base/di/lifecycle';
import { TestInstantiationService } from '#/_base/di/test';
import { ILogService } from '#/_base/log/log';
import { IAgentBlobService, MISSING_MEDIA_PLACEHOLDER } from '#/agent/blob/agentBlobService';
import { AgentBlobServiceImpl } from '#/agent/blob/agentBlobServiceImpl';
import { ContextAppendLoopEvent, ContextAppendMessage, ContextApplyCompaction, ContextClear, ContextUndo } from '#/agent/contextMemory/contextEvents';
import {
  permissionModeCeilingKey,
  permissionModeKey,
  PermissionSetMode,
  PermissionSetModeCeiling,
} from '#/agent/permissionMode/permissionModeOps';
import { pluginToolContextKey } from '#/agent/plugin/pluginToolContextOps';
import {
  AgentBranchSealed,
  AgentToolLockChanged,
  branchCoverageKey,
  branchSealedKey,
  branchToolLockKey,
} from '#/features/btw/branchOps';
import { StaleGuardCleared, staleGuardKey, StaleGuardRecorded } from '#/features/staleGuard/staleGuardOps';
import { dynamicPromptKey } from '#/agent/profile/dynamicPrompt';
import { taskKey, TaskStarted } from '#/agent/task/taskOps';
import { taskCompactionReminderKey } from '#/agent/task/taskService';
import { IPluginStateRegistryService } from '#/agent/pluginState/pluginState';
import { PluginStateRegistryService } from '#/agent/pluginState/pluginStateService';
import { PluginFactRecorded, pluginConversationStateKey, pluginWorldStateKey } from '#/agent/pluginState/pluginStateKeys';
import { ContextRebuildPreferenceChanged, contextRebuildControlKey } from '#/agent/contextRebuild/contextRebuildOps';
import { z } from 'zod';
import { TurnEnded, TurnPrompt, turnKey } from '#/agent/loop/turnOps';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentTaskService } from '#/agent/task/task';
import { decodeReplayCheckpointGraphAsync, encodeReplayCheckpointGraph } from '#/state/replayCheckpointCodec';
import { appServices, createTestAgent, homeDirServices, taskServices } from '../harness';
import { agentMessageMaterializationsKey } from '#/session/agentCollaboration/messageReceiptState';
import { defineState, type ReplayableStateKey } from '#/state/state';
import { contextMemoryKey, contextRevisionKey } from '#/agent/contextMemory/contextOps';
import type { ContextMessage } from '#/agent/contextMemory/types';
import { promptAdmissionKey } from '#/agent/prompt/promptOps';
import { PromptEnqueued, PromptLaunchCommitted, promptQueueKey } from '#/agent/prompt/promptService';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IAgentStateService } from '#/agent/state/agentState';
import { AgentStateService } from '#/agent/state/agentStateService';
import { usageKey } from '#/agent/usage/usageOps';
import { IEventBus } from '#/app/event/eventBus';
import { EventBusService } from '#/app/event/eventBusService';
import { ITelemetryService, noopTelemetryService } from '#/app/telemetry/telemetry';
import { InMemoryStorageService } from '#/persistence/backends/memory/inMemoryStorageService';
import type { StorageReadRange } from '#/persistence/interface/storage';
import { AppendLogStore } from '#/persistence/backends/node-fs/appendLogStore';
import { JsonAtomicDocumentStore } from '#/persistence/backends/node-fs/atomicDocumentStore';
import { BlobStoreService } from '#/persistence/backends/node-fs/blobStoreService';
import { IAppendLogStore } from '#/persistence/interface/appendLogStore';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { IBlobStore } from '#/persistence/interface/blobStore';
import { IFileSystemStorageService } from '#/persistence/interface/storage';
import {
  COLD_CHECKPOINT_ARCHIVE_GZ_KEY,
  COLD_CHECKPOINT_ARCHIVE_ZST_KEY,
  COLD_CHECKPOINT_PROJECTION_KEY,
} from '#/session/replayCheckpointArchive';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { EventDispatcherService, REPLAY_CHECKPOINT_GROWTH_BYTES } from '#/state/eventDispatcherService';
import { IWireService, type WireJournalReadOptions } from '#/wire/wire';
import { WireService } from '#/wire/wireService';
import { AGENT_WIRE_RECORD_KEY } from '#/wire/record';
import { WIRE_TRANSCRIPT_RECEIPT_KEY } from '#/wire/transcriptReceipt';

const SCOPE = 'sessions/s/agents/main';
const CHECKPOINT_SCOPE = `${SCOPE}/replay-checkpoints`;
const CHECKPOINT_KEY = 'engine-v1';
const retiredDurableKey = defineState('state.test.retired_durable', () => 0)
  .replayable({ schema: z.number() })
  .on(ContextAppendMessage, (state) => state + 1);
const missingDurableKey = defineState('state.test.missing_durable', () => 0)
  .replayable({ schema: z.number() })
  .on(ContextAppendMessage, (state) => state + 1);
const legacyUndoableKey = defineState('state.test.legacy_undoable', (): string[] => [])
  .replayable({ schema: z.array(z.string()) })
  .undoable()
  .on(ContextAppendMessage, (state) => { state.push('append'); });

class CountingStorage extends InMemoryStorageService {
  streamBytes = 0;

  override async *readStream(
    scope: string,
    key: string,
    range?: StorageReadRange,
  ): AsyncIterable<Uint8Array> {
    for await (const chunk of super.readStream(scope, key, range)) {
      this.streamBytes += chunk.byteLength;
      yield chunk;
    }
  }
}

class PinnedMtimeStorage extends InMemoryStorageService {
  override async mtime(): Promise<number | undefined> {
    return 1_700_000_000_000;
  }
}

let disposables = new DisposableStore();
beforeEach(() => {
  disposables = new DisposableStore();
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await disposables.dispose();
});

const noopLogger: ILogService = {
  _serviceBrand: undefined,
  level: 'off',
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
  child: () => noopLogger,
  setLevel: () => {},
  flush: async () => {},
};

const noopBlob: IAgentBlobService = {
  _serviceBrand: undefined,
  offloadParts: async (parts) => parts,
  loadParts: async (parts) => parts,
  isBlobRef: () => false,
};

interface Harness {
  readonly storage: InMemoryStorageService;
  readonly docs: IAtomicDocumentStore;
  readonly wire: IWireService;
  readonly dispatcher: IEventDispatcher;
  readonly state: IAgentStateService;
}

function message(role: 'user' | 'assistant', text: string): ContextMessage {
  return {
    role,
    content: [{ type: 'text', text }],
    toolCalls: [],
    origin: role === 'user' ? { kind: 'user' } : { kind: 'assistant' },
  } as ContextMessage;
}

function prompt(text: string, queueIndex: number) {
  return new PromptEnqueued({
    schemaVersion: 1,
    promptId: 'prompt-1',
    userMessageId: 'prompt-1',
    createdAt: '2026-10-12T00:00:00.000Z',
    message: message('user', text),
    alreadyMaterialized: false,
    appendTiming: 'agent_idle',
    revision: queueIndex,
    queueIndex,
  }).serialize();
}

function harness(
  storage = new InMemoryStorageService(),
  extraKey?: ReplayableStateKey<any> | ReplayableStateKey<any>[],
  pluginRegistry?: IPluginStateRegistryService,
  logger: ILogService = noopLogger,
): Harness {
  const root = disposables.add(new TestInstantiationService());
  root.stub(IFileSystemStorageService, storage);
  root.stub(ILogService, logger);
  root.stub(ITelemetryService, noopTelemetryService);
  root.stub(IAgentScopeContext, {
    _serviceBrand: undefined,
    agentId: 'main',
    scope: (subKey?: string) => (subKey === undefined || subKey === '' ? SCOPE : `${SCOPE}/${subKey}`),
  });
  root.set(IAppendLogStore, new SyncDescriptor(AppendLogStore));
  root.set(IAtomicDocumentStore, new SyncDescriptor(JsonAtomicDocumentStore));
  root.set(IAgentBlobService, noopBlob);
  root.set(IEventBus, new SyncDescriptor(EventBusService));
  root.set(IWireService, new SyncDescriptor(WireService));
  root.set(IAgentStateService, new AgentStateService());
  if (pluginRegistry !== undefined) root.set(IPluginStateRegistryService, pluginRegistry);
  root.set(IEventDispatcher, new SyncDescriptor(EventDispatcherService));
  const state = root.get(IAgentStateService);
  state.contributeState(contextMemoryKey);
  state.contributeState(contextRevisionKey);
  state.contributeState(usageKey);
  state.contributeState(promptQueueKey);
  state.contributeState(promptAdmissionKey);
  if (extraKey !== undefined) {
    if (Array.isArray(extraKey)) {
      for (const key of extraKey) state.contributeState(key);
    } else {
      state.contributeState(extraKey);
    }
  }
  return {
    storage,
    docs: root.get(IAtomicDocumentStore),
    wire: root.get(IWireService),
    dispatcher: root.get(IEventDispatcher),
    state,
  };
}

function watchReads(wire: IWireService): { full: number; tails: number[] } {
  const seen = { full: 0, tails: [] as number[] };
  const original = wire.readJournal.bind(wire);
  wire.readJournal = (options?: WireJournalReadOptions) => {
    if (options?.startByte !== undefined && options.startByte > 0) seen.tails.push(options.startByte);
    else seen.full += 1;
    return original(options);
  };
  return seen;
}

async function seed(wire: IWireService): Promise<void> {
  await wire.seal();
  wire.appendRecord({ type: 'context.append_message', message: message('user', 'prefix-user'), time: 1 });
  wire.appendRecord({ type: 'context.append_message', message: message('assistant', 'prefix-assistant'), time: 2 });
  wire.appendRecord({
    type: 'usage.record',
    time: 3,
    model: 'stub',
    usage: { inputOther: 1, output: 3, inputCacheRead: 0, inputCacheCreation: 0 },
  });
  wire.appendRecord(prompt('queued-first', 0));
  await wire.flush();
}

function texts(state: IAgentStateService): string[] {
  return state.get(contextMemoryKey).map((entry) => {
    const part = entry.content[0];
    return part !== undefined && 'text' in part ? String(part.text) : '';
  });
}

function queueText(state: IAgentStateService): string | undefined {
  const queue = state.get(promptQueueKey);
  const entry = queue.entries.get('prompt-1') as { message?: ContextMessage } | undefined;
  const part = entry?.message?.content[0];
  return part !== undefined && 'text' in part ? String(part.text) : undefined;
}

async function checkpointed(): Promise<Harness> {
  const first = harness();
  await seed(first.wire);
  await first.dispatcher.restore();
  await expect(first.dispatcher.saveReplayCheckpoint?.()).resolves.toBe(true);
  return first;
}

async function largeCheckpoint(storage = new InMemoryStorageService()): Promise<{ readonly storage: InMemoryStorageService; readonly size: number }> {
  const first = harness(storage);
  await seed(first.wire);
  for (let index = 0; index < 32; index += 1) {
    first.wire.appendRecord({ type: 'context.append_message', message: message('user', `bulk-${index}-${'x'.repeat(8192)}`), time: 10 + index });
  }
  await first.wire.flush();
  await first.dispatcher.restore();
  const size = (await bytesOf(storage)).byteLength;
  await expect(first.dispatcher.saveReplayCheckpoint?.()).resolves.toBe(true);
  return { storage, size };
}

async function bytesOf(storage: InMemoryStorageService): Promise<Uint8Array> {
  const bytes = await storage.read(SCOPE, AGENT_WIRE_RECORD_KEY);
  if (bytes === undefined) throw new Error('journal missing');
  return bytes;
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((next) => { resolve = next; });
  return { promise, resolve };
}

async function ticks(): Promise<void> {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

describe('replay checkpoint tail', () => {
  it('saves and reopens sixty-three MiB of state without a long uninterrupted encoding slice', async () => {
    const text = 'x'.repeat(32_256);
    const key = defineState('checkpoint.large', () => Array.from({ length: 2048 }, () => text))
      .replayable({ schema: z.array(z.string()) });
    const first = harness(undefined, key);
    await first.wire.seal();
    let running = true;
    let beats = 0;
    let previous = performance.now();
    let maxStallMs = 0;
    const heartbeat = (): void => {
      const now = performance.now();
      maxStallMs = Math.max(maxStallMs, now - previous);
      previous = now;
      beats += 1;
      if (running) setImmediate(heartbeat);
    };
    setImmediate(heartbeat);
    try {
      await first.dispatcher.restore();
      await expect(first.dispatcher.saveReplayCheckpoint?.()).resolves.toBe(true);
      await new Promise<void>((resolve) => { setImmediate(resolve); });
    } finally {
      running = false;
    }
    expect(beats).toBeGreaterThan(1);
    expect(maxStallMs).toBeLessThan(100);
    process.stdout.write(`checkpoint63MiB maxStallMs=${maxStallMs.toFixed(2)} yields=${beats}\n`);
    const reopened = harness(first.storage, key);
    await reopened.dispatcher.restore();
    expect(reopened.state.get(key)).toEqual(first.state.get(key));
  });

  it('does not read state or write a checkpoint again for an unchanged agent', async () => {
    const first = await checkpointed();
    const reads = vi.spyOn(first.state, 'get');
    const writes = vi.spyOn(first.docs, 'set');
    await expect(first.dispatcher.saveReplayCheckpoint?.()).resolves.toBe(true);
    expect(reads).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
    await first.dispatcher.dispatch(new ContextAppendMessage({ message: message('user', 'changed') }));
    await expect(first.dispatcher.saveReplayCheckpoint?.()).resolves.toBe(true);
    expect(writes).toHaveBeenCalledTimes(1);
    writes.mockClear();
    await expect(first.dispatcher.saveReplayCheckpoint?.()).resolves.toBe(true);
    expect(writes).not.toHaveBeenCalled();
  });

  it('does not rewrite an exactly restored checkpoint until the next change', async () => {
    const first = await checkpointed();
    const reopened = harness(first.storage);
    const writes = vi.spyOn(reopened.docs, 'set');
    await reopened.dispatcher.restore();
    await expect(reopened.dispatcher.saveReplayCheckpoint?.()).resolves.toBe(true);
    expect(writes).not.toHaveBeenCalled();
    await reopened.dispatcher.dispatch(new ContextAppendMessage({ message: message('user', 'after restore') }));
    await expect(reopened.dispatcher.saveReplayCheckpoint?.()).resolves.toBe(true);
    expect(writes).toHaveBeenCalledTimes(1);
  });

  it.each(['default', 'off', 'on'] as const)('migrates legacy rebuild control once and preserves a recorded choice: %s', async (choice) => {
    const legacyKey = defineState('contextRebuild.control', () => ({ enabled: false, rebuilt: [], unsupported: [] }))
      .replayable({ schema: z.object({ enabled: z.boolean(), rebuilt: z.array(z.never()), unsupported: z.array(z.never()) }) })
      .on(ContextRebuildPreferenceChanged, (state, event) => { state.enabled = event.enabled; });
    const first = harness(undefined, legacyKey);
    await seed(first.wire);
    first.wire.appendRecord({ type: 'context.append_message', message: message('user', 'x'.repeat(70 * 1024)), time: 4 });
    await first.wire.flush();
    await first.dispatcher.restore();
    const expectedTexts = texts(first.state);
    await expect(first.dispatcher.saveReplayCheckpoint?.()).resolves.toBe(true);
    if (choice !== 'default') {
      await first.dispatcher.dispatch(new ContextRebuildPreferenceChanged({ enabled: true }));
      if (choice === 'off') await first.dispatcher.dispatch(new ContextRebuildPreferenceChanged({ enabled: false }));
    }
    await expect(first.dispatcher.saveReplayCheckpoint?.()).resolves.toBe(true);
    const journal = await bytesOf(first.storage);

    const upgraded = harness(first.storage, contextRebuildControlKey);
    const upgradedReads = watchReads(upgraded.wire);
    await upgraded.dispatcher.restore();
    expect(upgradedReads.full).toBe(1);
    expect(upgraded.state.get(contextRebuildControlKey).enabled).toBe(choice !== 'off');
    expect(texts(upgraded.state)).toEqual(expectedTexts);
    expect(queueText(upgraded.state)).toBe('queued-first');
    expect(await bytesOf(first.storage)).toEqual(journal);
    await expect(upgraded.dispatcher.saveReplayCheckpoint?.()).resolves.toBe(true);

    const current = harness(first.storage, contextRebuildControlKey);
    const currentReads = watchReads(current.wire);
    await current.dispatcher.restore();
    expect(currentReads).toEqual({ full: 0, tails: [] });
    expect(current.state.get(contextRebuildControlKey)).toEqual(upgraded.state.get(contextRebuildControlKey));
    expect(texts(current.state)).toEqual(expectedTexts);
    expect(queueText(current.state)).toBe('queued-first');
    expect(await bytesOf(first.storage)).toEqual(journal);
  });

  it.each([false, true])('rebuilds mailbox evidence from a legacy checkpoint without losing pending input, consumed=%s', async (consumed) => {
    const legacyKey = defineState('agentCollaboration.materializedMessages', (): Record<string, true> => ({}))
      .replayable({ schema: z.record(z.string(), z.literal(true)) })
      .on(ContextAppendMessage, (state, event) => {
        if (event.message.origin?.kind === 'agent_message') state[event.message.origin.messageId] = true;
      });
    const first = harness(undefined, legacyKey);
    await first.wire.seal();
    const mailboxMessage: ContextMessage = { ...message('user', 'saved mailbox body'), id: 'mailbox-message',
      origin: { kind: 'agent_message', messageId: 'mailbox-message', senderAgentId: 'sender', senderTaskName: 'worker' } };
    await first.dispatcher.dispatch(new PromptEnqueued({ schemaVersion: 1, promptId: 'mailbox-message', userMessageId: 'mailbox-message',
      createdAt: new Date(0).toISOString(), message: mailboxMessage, alreadyMaterialized: true,
      appendTiming: 'agent_idle', revision: 0, queueIndex: 0 }));
    if (consumed) {
      await first.dispatcher.dispatch(new PromptLaunchCommitted({ launchId: 'launch', promptId: 'mailbox-message', revision: 0, committedAt: new Date(0).toISOString() }));
      await first.dispatcher.dispatch(new TurnPrompt({ turnId: 1, promptId: 'mailbox-message',
        input: mailboxMessage.content, origin: mailboxMessage.origin! }));
    }
    await first.wire.flush();
    expect(first.state.get(legacyKey)).toEqual({});
    await expect(first.dispatcher.saveReplayCheckpoint?.()).resolves.toBe(true);

    const upgraded = harness(first.storage, agentMessageMaterializationsKey);
    const upgradedReads = watchReads(upgraded.wire);
    await upgraded.dispatcher.restore();
    expect(upgradedReads.full).toBe(1);
    expect(upgraded.state.get(agentMessageMaterializationsKey)).toEqual(consumed ? { 'mailbox-message': true } : {});
    expect(upgraded.state.get(promptQueueKey).entries.has('mailbox-message')).toBe(!consumed);
    await expect(upgraded.dispatcher.saveReplayCheckpoint?.()).resolves.toBe(true);

    const current = harness(first.storage, agentMessageMaterializationsKey);
    const currentReads = watchReads(current.wire);
    await current.dispatcher.restore();
    expect(currentReads.full).toBe(0);
    expect(current.state.get(agentMessageMaterializationsKey)).toEqual(consumed ? { 'mailbox-message': true } : {});
    expect(current.state.get(promptQueueKey).entries.has('mailbox-message')).toBe(!consumed);
  });

  it('keeps an exact current checkpoint and an old headless envelope on the canonical paths', async () => {
    const first = await checkpointed();
    const saved = await first.docs.get<{ wire: { prefixSha256?: string; headHash?: string } }>(CHECKPOINT_SCOPE, CHECKPOINT_KEY);
    expect(saved?.wire.prefixSha256).toMatch(/^[a-f0-9]{64}$/);

    const exact = harness(first.storage);
    const exactReads = watchReads(exact.wire);
    await exact.dispatcher.restore();
    expect(exactReads.full).toBe(0);
    expect(exactReads.tails).toEqual([]);
    expect(texts(exact.state)).toEqual(['prefix-user', 'prefix-assistant']);
    expect(exact.state.get(usageKey).byModel['stub']?.output).toBe(3);
    expect(queueText(exact.state)).toBe('queued-first');
    expect(exact.state.get(promptAdmissionKey).get('prompt-1')).toBe(true);

    const legacy = structuredClone(saved);
    delete legacy?.wire.headHash;
    delete legacy?.wire.prefixSha256;
    await first.docs.set(CHECKPOINT_SCOPE, CHECKPOINT_KEY, legacy);
    const old = harness(first.storage);
    const oldReads = watchReads(old.wire);
    await old.dispatcher.restore();
    expect(oldReads.full).toBe(1);
    expect(texts(old.state)).toEqual(['prefix-user', 'prefix-assistant']);
    expect(queueText(old.state)).toBe('queued-first');
  });

  it('upgrades a legacy checkpoint with plugin states and keeps conversation undo aligned', async () => {
    const first = harness(undefined, legacyUndoableKey);
    await seed(first.wire);
    await first.dispatcher.restore();
    await expect(first.dispatcher.saveReplayCheckpoint?.()).resolves.toBe(true);

    const saved = await first.docs.get<{ stateNames: string[]; pluginInterpretation?: readonly unknown[] }>(CHECKPOINT_SCOPE, CHECKPOINT_KEY);
    expect(saved?.pluginInterpretation).toEqual([]);
    expect(saved?.stateNames).not.toContain(pluginConversationStateKey.name);
    expect(saved?.stateNames).not.toContain(pluginWorldStateKey.name);
    const legacy = structuredClone(saved!);
    delete legacy.pluginInterpretation;
    expect(Object.hasOwn(legacy, 'pluginInterpretation')).toBe(false);
    await first.docs.set(CHECKPOINT_SCOPE, CHECKPOINT_KEY, legacy);
    const storedLegacy = await first.docs.get(CHECKPOINT_SCOPE, CHECKPOINT_KEY);
    expect(storedLegacy).not.toHaveProperty('pluginInterpretation');

    const upgraded = harness(first.storage, legacyUndoableKey);
    upgraded.state.contributeState(pluginConversationStateKey);
    upgraded.state.contributeState(pluginWorldStateKey);
    const reads = watchReads(upgraded.wire);
    await upgraded.dispatcher.restore();
    expect(reads).toEqual({ full: 0, tails: [] });
    expect(texts(upgraded.state)).toEqual(['prefix-user', 'prefix-assistant']);
    expect(upgraded.state.get(pluginConversationStateKey)).toEqual({});
    expect(upgraded.state.get(pluginWorldStateKey)).toEqual({});
    expect(upgraded.dispatcher.checkpointDepth(pluginConversationStateKey)).toBe(1);
    expect(upgraded.dispatcher.checkpointDepth(pluginConversationStateKey)).toBe(upgraded.dispatcher.checkpointDepth(legacyUndoableKey));

    await expect(upgraded.dispatcher.saveReplayCheckpoint?.()).resolves.toBe(true);
    const refreshed = await upgraded.docs.get<{ stateNames: string[] }>(CHECKPOINT_SCOPE, CHECKPOINT_KEY);
    expect(refreshed?.stateNames).toEqual(expect.arrayContaining([
      pluginConversationStateKey.name,
      pluginWorldStateKey.name,
    ]));

    await upgraded.dispatcher.dispatch(new ContextUndo({ count: 1 }));
    expect(texts(upgraded.state)).toEqual([]);
    expect(upgraded.state.get(legacyUndoableKey)).toEqual([]);
    expect(upgraded.state.get(pluginConversationStateKey)).toEqual({});
    expect(upgraded.state.get(pluginWorldStateKey)).toEqual({});
    expect(upgraded.dispatcher.checkpointDepth(pluginConversationStateKey)).toBe(0);

    await upgraded.dispatcher.dispatch(new ContextAppendMessage({ message: message('user', 'fresh prompt') }));
    await upgraded.dispatcher.dispatch(new PluginFactRecorded({
      pluginId: 'optional-plugin',
      clock: 'conversation',
      factType: 'fact-without-reducer',
      schemaVersion: 1,
      reducerVersion: 1,
      payload: { value: 'saved without a reducer' },
    }));
    expect(upgraded.state.get(pluginConversationStateKey)).toEqual({
      'plugin:optional-plugin': { required: false, unresolved: true },
    });
    await upgraded.dispatcher.dispatch(new ContextUndo({ count: 1 }));
    expect(texts(upgraded.state)).toEqual([]);
    expect(upgraded.state.get(pluginConversationStateKey)).toEqual({});
    expect(upgraded.state.get(pluginWorldStateKey)).toEqual({});
  });

  it('replays plugin facts after a legacy checkpoint watermark with the current reducer', async () => {
    const first = harness(undefined, legacyUndoableKey);
    await seed(first.wire);
    await first.dispatcher.restore();
    await expect(first.dispatcher.saveReplayCheckpoint?.()).resolves.toBe(true);

    const saved = await first.docs.get<{
      stateNames: string[];
      pluginInterpretation?: readonly unknown[];
      wire: { size: number };
    }>(CHECKPOINT_SCOPE, CHECKPOINT_KEY);
    expect(saved?.pluginInterpretation).toEqual([]);
    expect(saved?.stateNames).not.toContain(pluginConversationStateKey.name);
    expect(saved?.stateNames).not.toContain(pluginWorldStateKey.name);
    const legacy = structuredClone(saved!);
    delete legacy.pluginInterpretation;
    await first.docs.set(CHECKPOINT_SCOPE, CHECKPOINT_KEY, legacy);
    const storedLegacy = await first.docs.get(CHECKPOINT_SCOPE, CHECKPOINT_KEY);
    expect(storedLegacy).not.toHaveProperty('pluginInterpretation');

    const registry = new PluginStateRegistryService();
    disposables.add(registry.registerReducer<{ total: number }>({
      pluginId: 'tail-plugin',
      clock: 'conversation',
      schemaVersion: 1,
      reducerVersion: 1,
      initial: () => ({ total: 0 }),
      reduce: (state, _factType, payload) => ({
        total: state.total + z.object({ value: z.number() }).parse(payload).value,
      }),
    }));
    first.wire.appendRecord(new PluginFactRecorded({
      pluginId: 'tail-plugin',
      clock: 'conversation',
      factType: 'add',
      schemaVersion: 1,
      reducerVersion: 1,
      payload: { value: 7 },
    }).serialize());
    await first.wire.flush();

    const restored = harness(first.storage, legacyUndoableKey, registry);
    restored.state.contributeState(pluginConversationStateKey);
    restored.state.contributeState(pluginWorldStateKey);
    const reads = watchReads(restored.wire);
    await restored.dispatcher.restore();
    expect(reads.full).toBe(0);
    expect(reads.tails).toEqual([saved!.wire.size]);
    expect(texts(restored.state)).toEqual(['prefix-user', 'prefix-assistant']);
    expect(restored.state.get(pluginConversationStateKey)).toEqual({
      'plugin:tail-plugin': {
        required: false,
        unresolved: false,
        slice: {
          pluginId: 'tail-plugin',
          schemaVersion: 1,
          reducerVersion: 1,
          updatedAtRevision: 1,
          data: { total: 7 },
        },
      },
    });
    expect(restored.state.get(pluginWorldStateKey)).toEqual({});
    expect(restored.dispatcher.checkpointDepth(pluginConversationStateKey)).toBe(1);
    expect(restored.dispatcher.checkpointDepth(pluginConversationStateKey)).toBe(restored.dispatcher.checkpointDepth(legacyUndoableKey));

    await restored.dispatcher.dispatch(new ContextUndo({ count: 1 }));
    expect(texts(restored.state)).toEqual([]);
    expect(restored.state.get(legacyUndoableKey)).toEqual([]);
    expect(restored.state.get(pluginConversationStateKey)).toEqual({});
    expect(restored.state.get(pluginWorldStateKey)).toEqual({});
  });

  it('ignores a withdrawn old durable key without replaying the journal', async () => {
    const first = harness();
    const contribution = first.state.contributeState(retiredDurableKey);
    await seed(first.wire);
    await first.dispatcher.restore();
    await expect(first.dispatcher.saveReplayCheckpoint?.()).resolves.toBe(true);
    const saved = await first.docs.get<{ stateNames: string[] }>(CHECKPOINT_SCOPE, CHECKPOINT_KEY);
    expect(saved?.stateNames).toContain(retiredDurableKey.name);
    await contribution.dispose();
    expect(first.state.has(retiredDurableKey)).toBe(false);

    const restored = harness(first.storage);
    const reads = watchReads(restored.wire);
    await restored.dispatcher.restore();
    expect(reads).toEqual({ full: 0, tails: [] });
    expect(texts(restored.state)).toEqual(['prefix-user', 'prefix-assistant']);
    expect(restored.state.has(retiredDurableKey)).toBe(false);
    await expect(restored.dispatcher.saveReplayCheckpoint?.()).resolves.toBe(true);
    const refreshed = await restored.docs.get<{ stateNames: string[] }>(CHECKPOINT_SCOPE, CHECKPOINT_KEY);
    expect(refreshed?.stateNames).not.toContain(retiredDurableKey.name);
  });

  it('replays the full journal when an unknown durable key is missing from a legacy checkpoint', async () => {
    const first = await checkpointed();
    const saved = await first.docs.get<{ pluginInterpretation?: readonly unknown[] }>(CHECKPOINT_SCOPE, CHECKPOINT_KEY);
    expect(saved?.pluginInterpretation).toEqual([]);
    const legacy = structuredClone(saved!);
    delete legacy.pluginInterpretation;
    await first.docs.set(CHECKPOINT_SCOPE, CHECKPOINT_KEY, legacy);

    const restored = harness(first.storage, missingDurableKey);
    const reads = watchReads(restored.wire);
    await restored.dispatcher.restore();
    expect(reads.full).toBe(1);
    expect(reads.tails).toEqual([]);
    expect(restored.state.get(missingDurableKey)).toBe(2);
    expect(texts(restored.state)).toEqual(['prefix-user', 'prefix-assistant']);
  });

  it('replays only the verified tail for an append, including duplicate prompts, usage, and undo', async () => {
    const first = await checkpointed();
    const size = (await bytesOf(first.storage)).byteLength;
    first.wire.appendRecord({ type: 'context.append_message', message: message('user', 'tail-user'), time: 4 });
    first.wire.appendRecord({
      type: 'usage.record',
      time: 5,
      model: 'stub',
      usage: { inputOther: 1, output: 4, inputCacheRead: 0, inputCacheCreation: 0 },
    });
    first.wire.appendRecord(prompt('queued-tail', 0));
    await first.wire.flush();

    const tailed = harness(first.storage);
    const reads = watchReads(tailed.wire);
    await tailed.dispatcher.restore();
    expect(reads.full).toBe(0);
    expect(reads.tails).toEqual([size]);
    expect(texts(tailed.state)).toEqual(['prefix-user', 'prefix-assistant', 'tail-user']);
    expect(tailed.state.get(usageKey).byModel['stub']?.output).toBe(7);
    expect(queueText(tailed.state)).toBe('queued-tail');
    expect([...tailed.state.get(promptQueueKey).order]).toEqual(['prompt-1']);
    expect(tailed.state.get(contextRevisionKey)).toBe(3);

    await first.docs.delete(CHECKPOINT_SCOPE, CHECKPOINT_KEY);
    const replayed = harness(first.storage);
    await replayed.dispatcher.restore();
    expect(texts(replayed.state)).toEqual(texts(tailed.state));
    expect(replayed.state.get(usageKey)).toEqual(tailed.state.get(usageKey));
    expect(queueText(replayed.state)).toBe(queueText(tailed.state));
    expect(replayed.state.get(contextRevisionKey)).toBe(tailed.state.get(contextRevisionKey));

    await tailed.dispatcher.dispatch(new ContextUndo({ count: 1 }));
    await replayed.dispatcher.dispatch(new ContextUndo({ count: 1 }));
    expect(texts(tailed.state)).toEqual(['prefix-user', 'prefix-assistant']);
    expect(texts(replayed.state)).toEqual(texts(tailed.state));
  });

  it('accepts an unchanged journal whose mtime moved when the prefix digest matches', async () => {
    const first = await checkpointed();
    const before = await first.storage.mtime(SCOPE, AGENT_WIRE_RECORD_KEY);
    while (Date.now() === before) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await first.storage.write(SCOPE, AGENT_WIRE_RECORD_KEY, await bytesOf(first.storage));
    expect(await first.storage.mtime(SCOPE, AGENT_WIRE_RECORD_KEY)).not.toBe(before);

    const restored = harness(first.storage);
    const reads = watchReads(restored.wire);
    await restored.dispatcher.restore();
    expect(reads.full).toBe(0);
    expect(reads.tails).toEqual([]);
    expect(texts(restored.state)).toEqual(['prefix-user', 'prefix-assistant']);
  });

  it('uses a legacy full-journal sealed digest when an older checkpoint has no prefix hash', async () => {
    const first = await checkpointed();
    const sealedBytes = Buffer.from(await bytesOf(first.storage));
    await first.storage.write(SCOPE, WIRE_TRANSCRIPT_RECEIPT_KEY, Buffer.from(JSON.stringify({
      format: 1, epoch: 'legacy', state: 'sealed', trusted: true,
      wire: { size: sealedBytes.byteLength, sha256: createHash('sha256').update(sealedBytes).digest('hex') },
    })));
    const saved = await first.docs.get<{ wire: { prefixSha256?: string } }>(CHECKPOINT_SCOPE, CHECKPOINT_KEY);
    delete saved?.wire.prefixSha256;
    await first.docs.set(CHECKPOINT_SCOPE, CHECKPOINT_KEY, saved);
    const before = await first.storage.mtime(SCOPE, AGENT_WIRE_RECORD_KEY);
    while (Date.now() === before) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const original = await bytesOf(first.storage);
    await first.storage.write(SCOPE, AGENT_WIRE_RECORD_KEY, original);
    const extra = Buffer.from(`${JSON.stringify({ type: 'context.append_message', message: message('user', 'sealed-tail'), time: 9 })}\n`);
    await first.storage.append(SCOPE, AGENT_WIRE_RECORD_KEY, extra);

    const restored = harness(first.storage);
    await restored.wire.beginTranscriptEpoch!();
    const reads = watchReads(restored.wire);
    await restored.dispatcher.restore();
    expect(reads.full).toBe(0);
    expect(reads.tails).toEqual([original.byteLength]);
    expect(texts(restored.state)).toEqual(['prefix-user', 'prefix-assistant', 'sealed-tail']);
    expect(queueText(restored.state)).toBe('queued-first');
  });

  it('falls back to a full replay after a same-size rewrite, a truncate, or a corrupt tail', async () => {
    const rewritten = await checkpointed();
    const original = Buffer.from(await bytesOf(rewritten.storage));
    const token = Buffer.from('prefix-user');
    const at = original.indexOf(token);
    expect(at).toBeGreaterThan(0);
    original.set(Buffer.from('rewritten!!'), at);
    await rewritten.storage.write(SCOPE, AGENT_WIRE_RECORD_KEY, original);
    const rewriteHost = harness(rewritten.storage);
    const rewriteWatch = watchReads(rewriteHost.wire);
    await rewriteHost.dispatcher.restore();
    expect(rewriteWatch.full).toBe(1);
    expect(texts(rewriteHost.state)).toEqual(['rewritten!!', 'prefix-assistant']);

    const truncated = await checkpointed();
    const whole = Buffer.from(await bytesOf(truncated.storage));
    const cut = whole.subarray(0, whole.indexOf(Buffer.from('prefix-assistant')) - 1);
    const newline = cut.lastIndexOf(0x0a);
    await truncated.storage.write(SCOPE, AGENT_WIRE_RECORD_KEY, cut.subarray(0, newline + 1));
    const truncateHost = harness(truncated.storage);
    const truncateWatch = watchReads(truncateHost.wire);
    await truncateHost.dispatcher.restore();
    expect(truncateWatch.full).toBe(1);
    expect(texts(truncateHost.state)).toEqual(['prefix-user']);

    const corrupt = await checkpointed();
    await corrupt.storage.append(SCOPE, AGENT_WIRE_RECORD_KEY, Buffer.from('{not-json}\n'));
    const corruptHost = harness(corrupt.storage);
    const corruptWatch = watchReads(corruptHost.wire);
    await corruptHost.dispatcher.restore();
    expect(corruptWatch.tails.length).toBe(1);
    expect(corruptWatch.full).toBe(1);
    expect(texts(corruptHost.state)).toEqual(['prefix-user', 'prefix-assistant']);
    const repaired = Buffer.from(await bytesOf(corrupt.storage)).toString('utf8');
    expect(repaired).not.toContain('not-json');
  });

  it('checkpoints a large journal with a boundary digest instead of hashing its whole prefix', async () => {
    const storage = new CountingStorage();
    const first = harness(storage);
    await seed(first.wire);
    for (let index = 0; index < 32; index += 1) {
      first.wire.appendRecord({ type: 'context.append_message', message: message('user', `bulk-${index}-${'x'.repeat(8192)}`), time: 10 + index });
    }
    await first.wire.flush();
    await first.dispatcher.restore();
    const size = (await bytesOf(storage)).byteLength;
    expect(size).toBeGreaterThan(256 * 1024);
    storage.streamBytes = 0;
    await expect(first.dispatcher.saveReplayCheckpoint?.()).resolves.toBe(true);
    expect(storage.streamBytes).toBeLessThan(128 * 1024);
    const saved = await first.docs.get<{ wire: { prefixSha256?: string; boundarySha256?: string } }>(CHECKPOINT_SCOPE, CHECKPOINT_KEY);
    expect(saved?.wire.prefixSha256).toBeUndefined();
    expect(saved?.wire.boundarySha256).toMatch(/^[a-f0-9]{64}$/);

    first.wire.appendRecord({ type: 'context.append_message', message: message('user', 'after-boundary'), time: 99 });
    await first.wire.flush();
    const tailed = harness(storage);
    const reads = watchReads(tailed.wire);
    storage.streamBytes = 0;
    await tailed.dispatcher.restore();
    expect(reads.full).toBe(0);
    expect(reads.tails).toEqual([size]);
    expect(storage.streamBytes).toBeLessThan(128 * 1024);
    expect(texts(tailed.state).at(-1)).toBe('after-boundary');

    const original = Buffer.from(await bytesOf(storage));
    const middle = Buffer.from(original);
    middle.set(Buffer.from('BULK'), middle.indexOf(Buffer.from('bulk-16-')));
    await storage.write(SCOPE, AGENT_WIRE_RECORD_KEY, middle);
    const unobserved = harness(storage);
    const unobservedReads = watchReads(unobserved.wire);
    await unobserved.dispatcher.restore();
    expect(unobservedReads.full).toBe(0);

    const boundary = Buffer.from(original);
    boundary[size - 100] = boundary[size - 100] === 0x78 ? 0x79 : 0x78;
    await storage.write(SCOPE, AGENT_WIRE_RECORD_KEY, boundary);
    const rewritten = harness(storage);
    const rewrittenReads = watchReads(rewritten.wire);
    await rewritten.dispatcher.restore();
    expect(rewrittenReads.full).toBe(1);
  });

  it.each([false, true])('replays a large journal after a same-length store rewrite between its head and boundary, then append=%s', async (appendAfter) => {
    const { storage, size } = await largeCheckpoint();
    const saved = await harness(storage).docs.get<{ wire: { storeGeneration?: string } }>(CHECKPOINT_SCOPE, CHECKPOINT_KEY);
    expect(saved?.wire.storeGeneration).toBe(await new AppendLogStore(storage).generation(SCOPE, AGENT_WIRE_RECORD_KEY));

    const store = new AppendLogStore(storage);
    const records: unknown[] = [];
    for await (const record of store.read(SCOPE, AGENT_WIRE_RECORD_KEY)) records.push(record);
    const edited = JSON.parse(JSON.stringify(records).replace('bulk-16-', 'EDIT-16-')) as unknown[];
    await store.rewrite(SCOPE, AGENT_WIRE_RECORD_KEY, edited);
    const after = await bytesOf(storage);
    expect(after.byteLength).toBe(size);
    const at = Buffer.from(after).indexOf(Buffer.from('EDIT-16-'));
    expect(at).toBeGreaterThan(64 * 1024);
    expect(at).toBeLessThan(size - 4096);
    if (appendAfter) {
      const writer = harness(storage);
      writer.wire.appendRecord({ type: 'context.append_message', message: message('user', 'after-rewrite'), time: 99 });
      await writer.wire.flush();
    }

    const restored = harness(storage);
    const reads = watchReads(restored.wire);
    await restored.dispatcher.restore();
    expect(reads.full).toBe(1);
    expect(reads.tails).toEqual([]);
    expect(texts(restored.state)).toContain(`EDIT-16-${'x'.repeat(8192)}`);
    expect(texts(restored.state)).not.toContain(`bulk-16-${'x'.repeat(8192)}`);
    if (appendAfter) expect(texts(restored.state).at(-1)).toBe('after-rewrite');
  });

  it('keeps reusing a large checkpoint across plain appends in the same store generation', async () => {
    const { storage, size } = await largeCheckpoint();
    const writer = harness(storage);
    writer.wire.appendRecord({ type: 'context.append_message', message: message('user', 'plain-append'), time: 99 });
    await writer.wire.flush();
    const restored = harness(storage);
    const reads = watchReads(restored.wire);
    await restored.dispatcher.restore();
    expect(reads.full).toBe(0);
    expect(reads.tails).toEqual([size]);
    expect(texts(restored.state).at(-1)).toBe('plain-append');
  });

  it('does not hash a large legacy prefix before replaying it once', async () => {
    const { storage, size } = await largeCheckpoint();
    const writer = harness(storage);
    const saved = await writer.docs.get<{ wire: Record<string, unknown> }>(CHECKPOINT_SCOPE, CHECKPOINT_KEY);
    const { boundarySha256: _oldBoundary, ...legacyWire } = saved!.wire;
    await writer.docs.set(CHECKPOINT_SCOPE, CHECKPOINT_KEY, { ...saved, wire: { ...legacyWire, prefixSha256: 'a'.repeat(64) } });
    writer.wire.appendRecord({ type: 'context.append_message', message: message('user', 'legacy-tail'), time: 99 });
    await writer.wire.flush();
    const restored = harness(storage);
    const digest = vi.spyOn(restored.wire, 'journalSha256');
    const reads = watchReads(restored.wire);
    await restored.dispatcher.restore();
    expect(size).toBeGreaterThan(256 * 1024);
    expect(digest).not.toHaveBeenCalled();
    expect(reads.full).toBe(1);
    expect(texts(restored.state).at(-1)).toBe('legacy-tail');
  });

  it('does not trust a boundary-only checkpoint that has no store generation', async () => {
    const { storage, size } = await largeCheckpoint();
    const docs = harness(storage).docs;
    const saved = await docs.get<{ wire: Record<string, unknown> }>(CHECKPOINT_SCOPE, CHECKPOINT_KEY);
    const { storeGeneration: _dropped, ...legacyWire } = saved!.wire;
    await docs.set(CHECKPOINT_SCOPE, CHECKPOINT_KEY, { ...saved, wire: legacyWire });
    const writer = harness(storage);
    writer.wire.appendRecord({ type: 'context.append_message', message: message('user', 'legacy-append'), time: 99 });
    await writer.wire.flush();
    const restored = harness(storage);
    const reads = watchReads(restored.wire);
    await restored.dispatcher.restore();
    expect(reads.full).toBe(1);
    expect(reads.tails).toEqual([]);
    expect(size).toBeGreaterThan(64 * 1024);
    expect(texts(restored.state).at(-1)).toBe('legacy-append');
  });

  it.each([false, true])('replays an unbound boundary-only checkpoint on the exact stat path, then rewrite=%s', async (rewrite) => {
    const { storage } = await largeCheckpoint(new PinnedMtimeStorage());
    const docs = harness(storage).docs;
    const saved = await docs.get<{ wire: Record<string, unknown> }>(CHECKPOINT_SCOPE, CHECKPOINT_KEY);
    expect(saved?.wire['boundarySha256']).toMatch(/^[a-f0-9]{64}$/);
    expect(saved?.wire['prefixSha256']).toBeUndefined();
    const { storeGeneration: _dropped, ...legacyWire } = saved!.wire;
    await docs.set(CHECKPOINT_SCOPE, CHECKPOINT_KEY, { ...saved, wire: legacyWire });
    const store = new AppendLogStore(storage);
    if (rewrite) {
      const records: unknown[] = [];
      for await (const record of store.read(SCOPE, AGENT_WIRE_RECORD_KEY)) records.push(record);
      await store.rewrite(SCOPE, AGENT_WIRE_RECORD_KEY, JSON.parse(JSON.stringify(records).replace('bulk-16-', 'EDIT-16-')) as unknown[]);
    }

    const restored = harness(storage);
    const reads = watchReads(restored.wire);
    await restored.dispatcher.restore();
    expect(reads.full).toBe(1);
    expect(texts(restored.state)).toContain(`${rewrite ? 'EDIT' : 'bulk'}-16-${'x'.repeat(8192)}`);
    expect(texts(restored.state)).not.toContain(`${rewrite ? 'bulk' : 'EDIT'}-16-${'x'.repeat(8192)}`);
    await expect(restored.dispatcher.saveReplayCheckpoint?.()).resolves.toBe(true);
    const upgraded = await docs.get<{ wire: { storeGeneration?: string } }>(CHECKPOINT_SCOPE, CHECKPOINT_KEY);
    expect(upgraded?.wire.storeGeneration).toBe(await store.generation(SCOPE, AGENT_WIRE_RECORD_KEY));
    const again = harness(storage);
    const againReads = watchReads(again.wire);
    await again.dispatcher.restore();
    expect(againReads.full).toBe(0);
  });

  it('hashes only the bytes appended since the previous prefix digest', async () => {
    const storage = new CountingStorage();
    const first = harness(storage);
    await seed(first.wire);
    const size = (await bytesOf(storage)).byteLength;
    storage.streamBytes = 0;
    await expect(first.wire.journalSha256?.(size)).resolves.toMatch(/^[a-f0-9]{64}$/);
    expect(storage.streamBytes).toBe(size);

    first.wire.appendRecord({ type: 'context.append_message', message: message('user', 'delta'), time: 9 });
    await first.wire.flush();
    const grown = (await bytesOf(storage)).byteLength;
    storage.streamBytes = 0;
    const digest = await first.wire.journalSha256?.(grown);
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(storage.streamBytes).toBe(grown - size);
  });

  it('does not commit a streamed digest after the read fails', async () => {
    const storage = new CountingStorage();
    const first = harness(storage);
    await seed(first.wire);
    const bytes = await bytesOf(storage);
    const correct = createHash('sha256').update(bytes).digest('hex');
    const originalRead = storage.readStream.bind(storage);
    let fail = true;
    storage.readStream = async function* (scope, key, range) {
      if (fail && key === AGENT_WIRE_RECORD_KEY) {
        fail = false;
        yield bytes.subarray(0, 4);
        throw new Error('injected stream failure');
      }
      yield* originalRead(scope, key, range);
    };

    await expect(first.wire.journalSha256!(bytes.byteLength)).rejects.toThrow('injected stream failure');
    await expect(first.wire.journalSha256!(bytes.byteLength)).resolves.toBe(correct);
  });

  it('serializes concurrent prefix digest requests without sharing a mutable hash', async () => {
    const storage = new CountingStorage();
    const first = harness(storage);
    await seed(first.wire);
    const bytes = await bytesOf(storage);
    const correct = createHash('sha256').update(bytes).digest('hex');
    const entered = deferred();
    const release = deferred();
    const originalRead = storage.readStream.bind(storage);
    let firstRead = true;
    storage.readStream = async function* (scope, key, range) {
      if (firstRead && key === AGENT_WIRE_RECORD_KEY) {
        firstRead = false;
        yield bytes.subarray(0, 4);
        entered.resolve();
        await release.promise;
        yield bytes.subarray(4);
        return;
      }
      yield* originalRead(scope, key, range);
    };

    const a = first.wire.journalSha256!(bytes.byteLength);
    await entered.promise;
    const b = first.wire.journalSha256!(bytes.byteLength);
    release.resolve();
    await expect(Promise.all([a, b])).resolves.toEqual([correct, correct]);
  });

  it('keeps growth pending when a later append lands during checkpoint I/O', async () => {
    const first = await checkpointed();
    await first.dispatcher.dispatch(new ContextAppendMessage({ message: message('user', 'before save') }));
    vi.useFakeTimers();
    const originalSet = first.docs.set.bind(first.docs);
    const entered = deferred();
    const release = deferred();
    let writes = 0;
    first.docs.set = async (scope, key, value) => {
      if (key === CHECKPOINT_KEY) {
        writes += 1;
        entered.resolve();
        if (writes === 1) await release.promise;
      }
      return originalSet(scope, key, value);
    };

    const saving = first.dispatcher.saveReplayCheckpoint!();
    await entered.promise;
    await first.dispatcher.dispatch(new PromptEnqueued({
      schemaVersion: 1,
      promptId: 'prompt-during-save',
      userMessageId: 'prompt-during-save',
      createdAt: '2026-10-22T00:00:00.000Z',
      message: message('user', 'x'.repeat(REPLAY_CHECKPOINT_GROWTH_BYTES + 1)),
      alreadyMaterialized: false,
      appendTiming: 'agent_idle',
      revision: 2,
      queueIndex: 2,
    }));
    await first.wire.flush();
    await vi.advanceTimersByTimeAsync(1_000);
    release.resolve();
    await expect(saving).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);

    const checkpoint = await first.docs.get<{ wire: { size: number } }>(CHECKPOINT_SCOPE, CHECKPOINT_KEY);
    const size = (await bytesOf(first.storage)).byteLength;
    expect(writes).toBeGreaterThanOrEqual(2);
    expect(checkpoint?.wire.size).toBe(size);
  });

  it('schedules one successor when a revision-cancelled save saw a new append', async () => {
    const first = await checkpointed();
    vi.useFakeTimers();
    const previous = await first.docs.get<{ wire: { size: number } }>(CHECKPOINT_SCOPE, CHECKPOINT_KEY);
    const originalHash = first.wire.journalBoundarySha256!.bind(first.wire);
    const entered = deferred();
    const release = deferred();
    let hashes = 0;
    first.wire.journalBoundarySha256 = async (byteLength: number) => {
      hashes += 1;
      if (hashes === 1) {
        entered.resolve();
        await release.promise;
      }
      return originalHash(byteLength);
    };

    await first.dispatcher.dispatch(new PromptEnqueued({
      schemaVersion: 1,
      promptId: 'prompt-cancelled',
      userMessageId: 'prompt-cancelled',
      createdAt: '2026-10-22T00:00:00.000Z',
      message: message('user', 'x'.repeat(REPLAY_CHECKPOINT_GROWTH_BYTES + 1)),
      alreadyMaterialized: false,
      appendTiming: 'agent_idle',
      revision: 4,
      queueIndex: 4,
    }));
    await first.wire.flush();
    await vi.advanceTimersByTimeAsync(1_000);
    await entered.promise;
    await first.dispatcher.dispatch(new PromptEnqueued({
      schemaVersion: 1,
      promptId: 'prompt-after-cancel',
      userMessageId: 'prompt-after-cancel',
      createdAt: '2026-10-22T00:00:00.000Z',
      message: message('user', 'tail'),
      alreadyMaterialized: false,
      appendTiming: 'agent_idle',
      revision: 5,
      queueIndex: 5,
    }));
    await first.wire.flush();
    await vi.advanceTimersByTimeAsync(1_000);
    release.resolve();
    await ticks();
    await vi.advanceTimersByTimeAsync(10_000);

    const checkpoint = await first.docs.get<{ wire: { size: number } }>(CHECKPOINT_SCOPE, CHECKPOINT_KEY);
    const size = (await bytesOf(first.storage)).byteLength;
    expect(previous?.wire.size).toBeLessThan(size);
    expect(checkpoint?.wire.size).toBe(size);
    expect(hashes).toBeGreaterThanOrEqual(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('backs off repeated growth races and checkpoints the quiet boundary without another append', async () => {
    const first = await checkpointed();
    vi.useFakeTimers();
    const hash = first.wire.journalBoundarySha256!.bind(first.wire);
    let attempts = 0;
    first.wire.journalBoundarySha256 = async size => {
      const digest = await hash(size);
      if (++attempts <= 3) {
        await first.dispatcher.dispatch(new ContextAppendMessage({ message: message('assistant', `racing ${attempts}`) }));
        await first.wire.flush();
      }
      return digest;
    };
    const grow = async () => {
      await first.dispatcher.dispatch(new ContextAppendMessage({ message: message('user', 'x'.repeat(REPLAY_CHECKPOINT_GROWTH_BYTES)) }));
      await first.wire.flush();
      await vi.advanceTimersByTimeAsync(1_000);
    };
    await grow();
    expect(first.dispatcher.replayCheckpointSkipReason?.()).toBe('state_changed');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(attempts).toBe(3);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(attempts).toBe(4);
    expect(vi.getTimerCount()).toBe(0);
    const checkpoint = await first.docs.get<{ wire: { size: number } }>(CHECKPOINT_SCOPE, CHECKPOINT_KEY);
    expect(checkpoint?.wire.size).toBe((await bytesOf(first.storage)).byteLength);
    await grow();
    expect(attempts).toBe(5);
  });

  it('does not rearm a failed growth save after dispatcher disposal', async () => {
    const first = await checkpointed();
    vi.useFakeTimers();
    const entered = deferred();
    const release = deferred();
    let writes = 0;
    first.docs.set = async (_scope, key) => {
      if (key === CHECKPOINT_KEY) {
        writes += 1;
        entered.resolve();
        await release.promise;
        throw new Error('persistent checkpoint failure');
      }
    };

    await first.dispatcher.dispatch(new PromptEnqueued({
      schemaVersion: 1,
      promptId: 'prompt-failure',
      userMessageId: 'prompt-failure',
      createdAt: '2026-10-22T00:00:00.000Z',
      message: message('user', 'x'.repeat(REPLAY_CHECKPOINT_GROWTH_BYTES + 1)),
      alreadyMaterialized: false,
      appendTiming: 'agent_idle',
      revision: 3,
      queueIndex: 3,
    }));
    await first.wire.flush();
    await vi.advanceTimersByTimeAsync(1_000);
    await entered.promise;
    const disposing = (first.dispatcher as unknown as { dispose(): void | Promise<void> }).dispose();
    expect(vi.getTimerCount()).toBe(0);
    release.resolve();
    await disposing;
    await ticks();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(writes).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('runs restore hooks without waiting for the optional checkpoint and joins its write before disposal', async () => {
    const first = harness();
    await first.wire.seal();
    const entered = deferred();
    const release = deferred();
    const originalSet = first.docs.set.bind(first.docs);
    first.docs.set = async (scope, key, value) => {
      if (key === CHECKPOINT_KEY) {
        entered.resolve();
        await release.promise;
      }
      return originalSet(scope, key, value);
    };
    let restoredHook = false;
    let settled = false;
    first.dispatcher.hooks.onDidRestore.register('test', async (_context, next) => {
      restoredHook = true;
      await next();
    });

    const restoring = first.dispatcher.restore().then(() => { settled = true; });
    await entered.promise;
    await ticks();
    expect(first.state.get(promptQueueKey).order).toEqual([]);
    expect(settled).toBe(true);
    expect(restoredHook).toBe(true);
    let disposed = false;
    const disposing = Promise.resolve((first.dispatcher as unknown as { dispose(): void | Promise<void> }).dispose())
      .then(() => { disposed = true; });
    try {
      await ticks();
      expect(disposed).toBe(false);
    } finally {
      release.resolve();
      await restoring;
      await disposing;
    }
    expect(await first.docs.get(CHECKPOINT_SCOPE, CHECKPOINT_KEY)).toBeDefined();
    expect(disposed).toBe(true);
  });

  it('checkpoints a long run once the journal grows, then reopens on that snapshot', async () => {
    const first = await checkpointed();
    const bulky = 'x'.repeat(REPLAY_CHECKPOINT_GROWTH_BYTES);
    await first.dispatcher.dispatch(new PromptEnqueued({
      schemaVersion: 1,
      promptId: 'prompt-growth',
      userMessageId: 'prompt-growth',
      createdAt: '2026-10-22T00:00:00.000Z',
      message: message('user', bulky),
      alreadyMaterialized: false,
      appendTiming: 'agent_idle',
      revision: 1,
      queueIndex: 1,
    }));
    await first.wire.flush();
    const started = Date.now();
    let saved = false;
    while (Date.now() - started < 5_000) {
      const envelope = await first.docs.get<{ wire: { size: number } }>(CHECKPOINT_SCOPE, CHECKPOINT_KEY);
      const size = (await bytesOf(first.storage)).byteLength;
      if (envelope?.wire.size === size) {
        saved = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(saved).toBe(true);

    const reopened = harness(first.storage);
    const reads = watchReads(reopened.wire);
    await reopened.dispatcher.restore();
    expect(reads.full).toBe(0);
    expect(reads.tails).toEqual([]);
    expect(queueText(reopened.state)).toBe('queued-first');
    const grown = reopened.state.get(promptQueueKey).entries.get('prompt-growth') as { message?: ContextMessage } | undefined;
    const part = grown?.message?.content[0];
    expect(part !== undefined && 'text' in part ? String(part.text).length : 0).toBe(REPLAY_CHECKPOINT_GROWTH_BYTES);
  }, 20_000);

  it('keeps the previous checkpoint when a turn event arrives during the save', async () => {
    const first = await checkpointed();
    await first.dispatcher.dispatch(new ContextAppendMessage({ message: message('user', 'before save') }));
    const before = await first.docs.get<{ wire: { size: number } }>(CHECKPOINT_SCOPE, CHECKPOINT_KEY);
    const original = first.wire.journalSha256?.bind(first.wire);
    let nested = false;
    first.wire.journalSha256 = async (byteLength: number) => {
      if (!nested) {
        nested = true;
        await first.dispatcher.dispatch(new PromptEnqueued({
          schemaVersion: 1,
          promptId: 'prompt-1',
          userMessageId: 'prompt-1',
          createdAt: '2026-10-12T00:00:00.000Z',
          message: message('user', 'during-save'),
          alreadyMaterialized: false,
          appendTiming: 'agent_idle',
          revision: 1,
          queueIndex: 1,
        }));
      }
      return original?.(byteLength);
    };
    await expect(first.dispatcher.saveReplayCheckpoint?.()).resolves.toBe(false);
    const during = await first.docs.get<{ wire: { size: number } }>(CHECKPOINT_SCOPE, CHECKPOINT_KEY);
    expect(during?.wire.size).toBe(before?.wire.size);
    first.wire.journalSha256 = original;
    await expect(first.dispatcher.saveReplayCheckpoint?.()).resolves.toBe(true);
    const reopened = harness(first.storage);
    await reopened.dispatcher.restore();
    expect(queueText(reopened.state)).toBe('during-save');
  });

  it('restores a batch of independent journals from exact checkpoints', async () => {
    const batch = 8;
    const storages: CountingStorage[] = [];
    for (let index = 0; index < batch; index += 1) {
      const storage = new CountingStorage();
      const first = harness(storage);
      await seed(first.wire);
      await first.dispatcher.restore();
      await expect(first.dispatcher.saveReplayCheckpoint?.()).resolves.toBe(true);
      storages.push(storage);
    }
    let streamBytes = 0;
    const started = Date.now();
    for (const storage of storages) {
      storage.streamBytes = 0;
      const reopened = harness(storage);
      const reads = watchReads(reopened.wire);
      await reopened.dispatcher.restore();
      expect(reads.full).toBe(0);
      expect(reads.tails).toEqual([]);
      expect(texts(reopened.state)).toEqual(['prefix-user', 'prefix-assistant']);
      streamBytes += storage.streamBytes;
    }
    expect(streamBytes).toBeLessThan(batch * 1024 * 1024);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('dehydrates multi-MB media data URLs to blobrefs in engine-v1 (>85% smaller), matches canonical replay across tail/undo/compaction, supports legacy inline checkpoints, and falls back to wire when a blob is missing', async () => {
    function blobHarness(storage: InMemoryStorageService): Harness & { readonly blobs: IBlobStore } {
      const root = disposables.add(new TestInstantiationService());
      root.stub(IFileSystemStorageService, storage);
      root.stub(ILogService, noopLogger);
      root.stub(ITelemetryService, noopTelemetryService);
      root.stub(IAgentScopeContext, {
        _serviceBrand: undefined,
        agentId: 'main',
        scope: (subKey?: string) => (subKey === undefined || subKey === '' ? SCOPE : `${SCOPE}/${subKey}`),
      });
      root.set(IAppendLogStore, new SyncDescriptor(AppendLogStore));
      root.set(IAtomicDocumentStore, new SyncDescriptor(JsonAtomicDocumentStore));
      root.set(IBlobStore, new SyncDescriptor(BlobStoreService));
      root.set(IAgentBlobService, new SyncDescriptor(AgentBlobServiceImpl));
      root.set(IEventBus, new SyncDescriptor(EventBusService));
      root.set(IWireService, new SyncDescriptor(WireService));
      root.set(IAgentStateService, new AgentStateService());
      root.set(IEventDispatcher, new SyncDescriptor(EventDispatcherService));
      const state = root.get(IAgentStateService);
      state.contributeState(contextMemoryKey);
      state.contributeState(contextRevisionKey);
      state.contributeState(usageKey);
      state.contributeState(promptQueueKey);
      state.contributeState(promptAdmissionKey);
      return {
        storage,
        docs: root.get(IAtomicDocumentStore),
        blobs: root.get(IBlobStore),
        wire: root.get(IWireService),
        dispatcher: root.get(IEventDispatcher),
        state,
      };
    }

    const pngBytes = Buffer.alloc(1_200_000, 0xab);
    const jpegBytes = Buffer.alloc(900_000, 0xcd);
    const pngUri = `data:image/png;base64,${pngBytes.toString('base64')}`;
    const jpegUri = `data:image/jpeg;base64,${jpegBytes.toString('base64')}`;
    const expandedBytes = Buffer.byteLength(pngUri) + Buffer.byteLength(jpegUri);

    const storage = new InMemoryStorageService();
    const first = blobHarness(storage);
    await first.wire.seal();
    await first.dispatcher.restore();
    await first.dispatcher.dispatchDurably(new ContextAppendMessage({
      message: {
        id: 'u1',
        role: 'user',
        content: [
          { type: 'text', text: 'inspect first image' },
          { type: 'image_url', imageUrl: { url: pngUri } },
        ],
        toolCalls: [],
        origin: { kind: 'user', originalInput: [{ type: 'image_url', imageUrl: { url: pngUri } }] },
      },
    }));
    await first.dispatcher.dispatchDurably(new ContextAppendLoopEvent({
      event: {
        type: 'step.begin',
        uuid: 'step-1',
      },
    }));
    await first.dispatcher.dispatchDurably(new ContextAppendLoopEvent({
      event: {
        type: 'tool.call',
        stepUuid: 'step-1',
        toolCallId: 'call-1',
        name: 'ReadMediaFile',
        args: { path: 'sample.jpg' },
      },
    }));
    await first.dispatcher.dispatchDurably(new ContextAppendLoopEvent({
      event: {
        type: 'tool.result',
        toolCallId: 'call-1',
        result: {
          output: [
            { type: 'text', text: 'loaded media' },
            { type: 'image_url', imageUrl: { url: jpegUri } },
          ],
        },
      },
    }));
    await first.dispatcher.dispatchDurably(new ContextAppendLoopEvent({
      event: {
        type: 'step.end',
        uuid: 'step-1',
        finishReason: 'stop',
      },
    }));

    expect(await first.dispatcher.saveReplayCheckpoint?.()).toBe(true);
    const rawCheckpoint = (await storage.read(CHECKPOINT_SCOPE, `${CHECKPOINT_KEY}.json`)) ??
      (await storage.read(CHECKPOINT_SCOPE, CHECKPOINT_KEY));
    expect(rawCheckpoint).toBeDefined();
    expect(rawCheckpoint!.byteLength).toBeLessThan(expandedBytes * 0.15);
    const rawText = new TextDecoder().decode(rawCheckpoint!);
    expect(rawText).toContain('blobref:image/png;');
    expect(rawText).toContain('blobref:image/jpeg;');
    expect(rawText).not.toContain(pngUri.slice(0, 128));

    const exactRestore = blobHarness(storage);
    const exactReads = watchReads(exactRestore.wire);
    await exactRestore.dispatcher.restore();
    expect(exactReads.full).toBe(0);
    expect(exactReads.tails).toEqual([]);
    expect(exactRestore.state.get(contextMemoryKey)).toEqual(first.state.get(contextMemoryKey));

    const tailBytes = Buffer.alloc(64_000, 0xef);
    const tailUri = `data:image/webp;base64,${tailBytes.toString('base64')}`;
    await exactRestore.dispatcher.dispatchDurably(new ContextAppendMessage({
      message: {
        id: 'u2',
        role: 'user',
        content: [{ type: 'text', text: 'temporary prompt' }],
        toolCalls: [],
        origin: { kind: 'user' },
      },
    }));
    await exactRestore.dispatcher.dispatchDurably(new ContextUndo({
      count: 1,
      replacementPrompt: {
        schemaVersion: 1,
        promptId: 'p-edit',
        userMessageId: 'u2',
        createdAt: '2026-11-18T00:00:00.000Z',
        message: {
          id: 'u2',
          role: 'user',
          content: [
            { type: 'text', text: 'edited prompt with media' },
            { type: 'image_url', imageUrl: { url: tailUri } },
          ],
          toolCalls: [],
          origin: { kind: 'user' },
        },
        alreadyMaterialized: true,
        appendTiming: 'agent_idle',
        revision: 1,
        queueIndex: 0,
      },
    }));
    await exactRestore.dispatcher.dispatchDurably(new ContextApplyCompaction({
      summary: 'compacted summary',
      compactedCount: 3,
      tokensBefore: 6000,
    }));

    const tailRestore = blobHarness(storage);
    const tailReads = watchReads(tailRestore.wire);
    await tailRestore.dispatcher.restore();
    expect(tailReads.full).toBe(0);
    expect(tailReads.tails).toHaveLength(1);

    const canonicalStorage = new InMemoryStorageService();
    for (const key of await storage.list(SCOPE)) {
      const data = await storage.read(SCOPE, key);
      if (data !== undefined) await canonicalStorage.write(SCOPE, key, data);
    }
    for (const key of await storage.list(`${SCOPE}/blobs`)) {
      const data = await storage.read(`${SCOPE}/blobs`, key);
      if (data !== undefined) await canonicalStorage.write(`${SCOPE}/blobs`, key, data);
    }
    const canonical = blobHarness(canonicalStorage);
    const canonicalReads = watchReads(canonical.wire);
    await canonical.dispatcher.restore();
    expect(canonicalReads.full).toBe(1);
    expect(tailRestore.state.get(contextMemoryKey)).toEqual(canonical.state.get(contextMemoryKey));

    const legacyInlineStorage = new InMemoryStorageService();
    const legacyNoop = harness(legacyInlineStorage);
    await legacyNoop.wire.seal();
    await legacyNoop.dispatcher.restore();
    await legacyNoop.dispatcher.dispatchDurably(new ContextAppendMessage({
      message: {
        id: 'legacy-1',
        role: 'user',
        content: [{ type: 'image_url', imageUrl: { url: tailUri } }],
        toolCalls: [],
        origin: { kind: 'user' },
      },
    }));
    expect(await legacyNoop.dispatcher.saveReplayCheckpoint?.()).toBe(true);
    const legacyReader = blobHarness(legacyInlineStorage);
    const legacyReads = watchReads(legacyReader.wire);
    await legacyReader.dispatcher.restore();
    expect(legacyReads.full).toBe(0);
    expect(legacyReader.state.get(contextMemoryKey)[0]?.content[0]).toEqual({
      type: 'image_url',
      imageUrl: { url: tailUri },
    });

    const missingBlobStorage = new InMemoryStorageService();
    const seeded = blobHarness(missingBlobStorage);
    await seeded.wire.seal();
    await seeded.dispatcher.restore();
    await seeded.dispatcher.dispatchDurably(new ContextAppendMessage({
      message: {
        id: 'm1',
        role: 'user',
        content: [{ type: 'image_url', imageUrl: { url: pngUri } }],
        toolCalls: [],
        origin: { kind: 'user' },
      },
    }));
    expect(await seeded.dispatcher.saveReplayCheckpoint?.()).toBe(true);
    const blobKeys = await seeded.blobs.list(`${SCOPE}/blobs`);
    expect(blobKeys.length).toBeGreaterThan(0);
    for (const key of blobKeys) {
      await seeded.blobs.delete(`${SCOPE}/blobs`, key);
    }
    const fallback = blobHarness(missingBlobStorage);
    const fallbackReads = watchReads(fallback.wire);
    await fallback.dispatcher.restore();
    expect(fallbackReads.full).toBe(1);
    expect(fallback.state.get(contextMemoryKey)[0]?.content[0]).toEqual({
      type: 'image_url',
      imageUrl: { url: MISSING_MEDIA_PLACEHOLDER },
    });
  });

  it('removes stale cold checkpoint archive artifacts on incremental checkpoint writes', async () => {
    const storage = new InMemoryStorageService();
    const seeded = harness(storage);
    await seeded.wire.seal();
    await seeded.dispatcher.restore();
    for (let i = 0; i < 40; i += 1) {
      await seeded.dispatcher.dispatchDurably(
        new ContextAppendMessage({
          message: message('user', `inc-payload-${i}-${'x'.repeat(4096)}`),
        }),
      );
    }

    await storage.delete(CHECKPOINT_SCOPE, CHECKPOINT_KEY);
    await storage.write(CHECKPOINT_SCOPE, COLD_CHECKPOINT_PROJECTION_KEY, Buffer.from('{"stale":true}'));
    await storage.write(CHECKPOINT_SCOPE, COLD_CHECKPOINT_ARCHIVE_ZST_KEY, Buffer.from('stale-zst'));
    await storage.write(CHECKPOINT_SCOPE, COLD_CHECKPOINT_ARCHIVE_GZ_KEY, Buffer.from('stale-gz'));

    const replay = harness(storage);
    (replay.dispatcher as unknown as EventDispatcherService).incrementalCheckpointBytes = 64 * 1024;

    let incrementalSaved = false;
    let sawArchivesClearedAfterIncremental = false;
    const origSet = replay.docs.set.bind(replay.docs);
    let setCalls = 0;
    replay.docs.set = async (scope, key, value, options) => {
      await origSet(scope, key, value, options);
      if (scope === CHECKPOINT_SCOPE && key === CHECKPOINT_KEY) {
        setCalls += 1;
        if (setCalls === 1) {
          incrementalSaved = true;
          await new Promise((r) => setTimeout(r, 0));
        }
      }
    };

    const origDelete = storage.delete.bind(storage);
    const deletedArchiveKeys: string[] = [];
    storage.delete = async (scope, key) => {
      if (scope === CHECKPOINT_SCOPE) {
        deletedArchiveKeys.push(key);
        if (incrementalSaved && setCalls === 1) {
          sawArchivesClearedAfterIncremental = true;
        }
      }
      return origDelete(scope, key);
    };

    await replay.dispatcher.restore();
    await new Promise((r) => setTimeout(r, 20));

    expect(incrementalSaved).toBe(true);
    expect(sawArchivesClearedAfterIncremental).toBe(true);
    expect(deletedArchiveKeys).toEqual(
      expect.arrayContaining([
        COLD_CHECKPOINT_PROJECTION_KEY,
        COLD_CHECKPOINT_ARCHIVE_ZST_KEY,
        COLD_CHECKPOINT_ARCHIVE_GZ_KEY,
      ]),
    );
    expect(await storage.read(CHECKPOINT_SCOPE, COLD_CHECKPOINT_PROJECTION_KEY)).toBeUndefined();
    expect(await storage.read(CHECKPOINT_SCOPE, COLD_CHECKPOINT_ARCHIVE_ZST_KEY)).toBeUndefined();
    expect(await storage.read(CHECKPOINT_SCOPE, COLD_CHECKPOINT_ARCHIVE_GZ_KEY)).toBeUndefined();
    expect(await storage.read(CHECKPOINT_SCOPE, CHECKPOINT_KEY)).toBeDefined();
  });

  it('emits structured checkpoint_restore reason codes, journal metrics, and per-hook exclusive timings', async () => {
    const records: Array<{ message: string; context?: Record<string, unknown> }> = [];
    const recordingLog: ILogService = {
      ...noopLogger,
      info: (msg: string, context?: Record<string, unknown>) => {
        records.push({ message: msg, context });
      },
      child: () => recordingLog,
    };

    const notFoundStorage = new InMemoryStorageService();
    const notFound = harness(notFoundStorage, undefined, undefined, recordingLog);
    await seed(notFound.wire);
    notFound.dispatcher.hooks.onDidRestore.register('hook-alpha', async (_ctx, next) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      await next();
    });
    await notFound.dispatcher.restore();
    expect(records).toEqual(expect.arrayContaining([
      expect.objectContaining({
        message: 'agent restore phase',
        context: expect.objectContaining({ phase: 'checkpoint_restore', status: 'completed', reason: 'not_found' }),
      }),
      expect.objectContaining({
        message: 'agent restore phase',
        context: expect.objectContaining({
          phase: 'journal_replay',
          status: 'completed',
          offset: 0,
          records: expect.any(Number),
          midSaveMs: expect.any(Number),
        }),
      }),
      expect.objectContaining({
        message: 'agent restore phase',
        context: expect.objectContaining({
          phase: 'restore_hooks',
          status: 'completed',
          hooks: expect.objectContaining({ 'hook-alpha': expect.any(Number) }),
        }),
      }),
    ]));

    expect(await notFound.dispatcher.saveReplayCheckpoint?.()).toBe(true);
    records.length = 0;
    const exact = harness(notFoundStorage, undefined, undefined, recordingLog);
    await exact.dispatcher.restore();
    expect(records).toEqual(expect.arrayContaining([
      expect.objectContaining({
        message: 'agent restore phase',
        context: expect.objectContaining({
          phase: 'checkpoint_restore',
          status: 'completed',
          reason: 'exact_hit',
          tailBytes: 0,
        }),
      }),
    ]));

    exact.wire.appendRecord({ type: 'context.append_message', message: message('user', 'tail-msg'), time: 99 });
    await exact.wire.flush();
    records.length = 0;
    const tail = harness(notFoundStorage, undefined, undefined, recordingLog);
    await tail.dispatcher.restore();
    expect(records).toEqual(expect.arrayContaining([
      expect.objectContaining({
        message: 'agent restore phase',
        context: expect.objectContaining({
          phase: 'checkpoint_restore',
          status: 'completed',
          reason: 'tail_hit',
        }),
      }),
      expect.objectContaining({
        message: 'agent restore phase',
        context: expect.objectContaining({
          phase: 'journal_tail_replay',
          status: 'completed',
          records: 1,
          midSaveMs: expect.any(Number),
        }),
      }),
    ]));

    const rawCkpt = await notFoundStorage.read(CHECKPOINT_SCOPE, CHECKPOINT_KEY);
    const parsedCkpt = JSON.parse(Buffer.from(rawCkpt!).toString('utf8')) as Record<string, unknown>;
    await notFoundStorage.write(
      CHECKPOINT_SCOPE,
      CHECKPOINT_KEY,
      Buffer.from(JSON.stringify({ ...parsedCkpt, replayAbi: 999 })),
    );
    records.length = 0;
    const abiMismatch = harness(notFoundStorage, undefined, undefined, recordingLog);
    await abiMismatch.dispatcher.restore();
    expect(records).toEqual(expect.arrayContaining([
      expect.objectContaining({
        message: 'agent restore phase',
        context: expect.objectContaining({ phase: 'checkpoint_restore', reason: 'abi_mismatch' }),
      }),
    ]));

    await notFoundStorage.write(CHECKPOINT_SCOPE, CHECKPOINT_KEY, rawCkpt!);
    records.length = 0;
    const keyMismatch = harness(notFoundStorage, missingDurableKey, undefined, recordingLog);
    await keyMismatch.dispatcher.restore();
    expect(records).toEqual(expect.arrayContaining([
      expect.objectContaining({
        message: 'agent restore phase',
        context: expect.objectContaining({ phase: 'checkpoint_restore', reason: 'key_mismatch' }),
      }),
    ]));

    const large = await largeCheckpoint();
    const largeRaw = await large.storage.read(CHECKPOINT_SCOPE, CHECKPOINT_KEY);
    const largeParsed = JSON.parse(Buffer.from(largeRaw!).toString('utf8')) as {
      wire: { storeGeneration?: string; boundarySha256?: string };
      [key: string]: unknown;
    };

    await large.storage.write(
      CHECKPOINT_SCOPE,
      CHECKPOINT_KEY,
      Buffer.from(JSON.stringify({
        ...largeParsed,
        wire: { ...largeParsed.wire, storeGeneration: 'stale-generation' },
      })),
    );
    records.length = 0;
    const genMismatch = harness(large.storage, undefined, undefined, recordingLog);
    await genMismatch.dispatcher.restore();
    expect(records).toEqual(expect.arrayContaining([
      expect.objectContaining({
        message: 'agent restore phase',
        context: expect.objectContaining({ phase: 'checkpoint_restore', reason: 'generation_mismatch' }),
      }),
    ]));

    await large.storage.write(
      CHECKPOINT_SCOPE,
      CHECKPOINT_KEY,
      Buffer.from(JSON.stringify({
        ...largeParsed,
        wire: { ...largeParsed.wire, mtimeMs: 1, boundarySha256: '0'.repeat(64) },
      })),
    );
    records.length = 0;
    const boundaryMismatch = harness(large.storage, undefined, undefined, recordingLog);
    const boundaryReads = watchReads(boundaryMismatch.wire);
    await boundaryMismatch.dispatcher.restore();
    expect(boundaryReads.full).toBe(1);
    expect(records).toEqual(expect.arrayContaining([
      expect.objectContaining({
        message: 'agent restore phase',
        context: expect.objectContaining({ phase: 'checkpoint_restore', reason: 'boundary_mismatch' }),
      }),
    ]));

    await large.storage.write(
      CHECKPOINT_SCOPE,
      CHECKPOINT_KEY,
      Buffer.from(JSON.stringify({ ...largeParsed, graph: null })),
    );
    records.length = 0;
    const decodeFailed = harness(large.storage, undefined, undefined, recordingLog);
    await decodeFailed.dispatcher.restore();
    expect(records).toEqual(expect.arrayContaining([
      expect.objectContaining({
        message: 'agent restore phase',
        context: expect.objectContaining({ phase: 'checkpoint_restore', reason: 'decode_failed' }),
      }),
    ]));
  });

  it('tracks historical uncovered tail debt across restore so small subsequent appends auto-save a fresh checkpoint', async () => {
    const storage = new InMemoryStorageService();
    const seeded = harness(storage);
    await seed(seeded.wire);
    await seeded.dispatcher.restore();
    expect(await seeded.dispatcher.saveReplayCheckpoint?.()).toBe(true);
    const baseSize = (await bytesOf(storage)).byteLength;

    const payload = 'z'.repeat(256 * 1024);
    const count = Math.ceil(REPLAY_CHECKPOINT_GROWTH_BYTES / (256 * 1024)) + 2;
    for (let i = 0; i < count; i += 1) {
      seeded.wire.appendRecord({
        type: 'context.append_message',
        message: message('user', `lag-${i}-${payload}`),
        time: 100 + i,
      });
    }
    await seeded.wire.flush();
    const laggedSize = (await bytesOf(storage)).byteLength;
    expect(laggedSize - baseSize).toBeGreaterThanOrEqual(REPLAY_CHECKPOINT_GROWTH_BYTES);

    vi.useFakeTimers();
    try {
      const reopened = harness(storage);
      (reopened.dispatcher as unknown as EventDispatcherService).incrementalCheckpointBytes = 64 * 1024 * 1024;
      const reopenedReads = watchReads(reopened.wire);

      const originalSet = reopened.docs.set.bind(reopened.docs);
      let failFirstCheckpointWrite = true;
      reopened.docs.set = async (scope, key, value, options) => {
        if (scope === CHECKPOINT_SCOPE && key === CHECKPOINT_KEY && failFirstCheckpointWrite) {
          failFirstCheckpointWrite = false;
          throw new Error('simulated transient checkpoint write failure');
        }
        return originalSet(scope, key, value, options);
      };

      await reopened.dispatcher.restore();
      expect(reopenedReads.full).toBe(0);
      expect(reopenedReads.tails).toEqual([baseSize]);

      await vi.advanceTimersByTimeAsync(150);

      await reopened.dispatcher.dispatchDurably(
        new ContextAppendMessage({ message: message('user', 'tiny-follow-up') }),
      );

      await vi.advanceTimersByTimeAsync(1_000);
      await ticks();

      const third = harness(storage);
      const thirdReads = watchReads(third.wire);
      await third.dispatcher.restore();
      expect(thirdReads.full).toBe(0);
      expect(thirdReads.tails).toEqual([]);
      expect(texts(third.state).at(-1)).toBe('tiny-follow-up');

      await third.dispatcher.dispatchDurably(
        new ContextAppendMessage({ message: message('assistant', 'after-cut') }),
      );
      const fourth = harness(storage);
      const fourthReads = watchReads(fourth.wire);
      await fourth.dispatcher.restore();
      expect(fourthReads.full).toBe(0);
      expect(fourthReads.tails).toHaveLength(1);
      expect(fourthReads.tails[0]!).toBeGreaterThan(laggedSize);
      expect(texts(fourth.state).at(-1)).toBe('after-cut');
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips mid-replay incremental checkpoint when remaining tail before EOF is below minCheckpointAdvance', async () => {
    const storage = new InMemoryStorageService();
    const seeded = harness(storage);
    await seeded.wire.seal();
    await seeded.dispatcher.restore();
    for (let i = 0; i < 10; i += 1) {
      await seeded.dispatcher.dispatchDurably(
        new ContextAppendMessage({
          message: message('user', `near-eof-${i}-${'a'.repeat(8192)}`),
        }),
      );
    }
    await storage.delete(CHECKPOINT_SCOPE, CHECKPOINT_KEY);
    const totalSize = (await bytesOf(storage)).byteLength;

    const replay = harness(storage);
    (replay.dispatcher as unknown as EventDispatcherService).incrementalCheckpointBytes = Math.floor(totalSize * 0.7);
    const setSpy = vi.spyOn(replay.docs, 'set');

    await replay.dispatcher.restore();
    await new Promise((resolve) => setTimeout(resolve, 20));

    const ckptWrites = setSpy.mock.calls.filter(([scope, key]) => scope === CHECKPOINT_SCOPE && key === CHECKPOINT_KEY);
    expect(ckptWrites.length).toBe(1);
  });

  it('defers historical uncovered tail growth checkpoint scheduling until after restore_hooks finish', async () => {
    const storage = new InMemoryStorageService();
    const seeded = harness(storage);
    await seed(seeded.wire);
    await seeded.dispatcher.restore();
    expect(await seeded.dispatcher.saveReplayCheckpoint?.()).toBe(true);

    const payload = 'h'.repeat(256 * 1024);
    const count = Math.ceil(REPLAY_CHECKPOINT_GROWTH_BYTES / (256 * 1024)) + 2;
    for (let i = 0; i < count; i += 1) {
      seeded.wire.appendRecord({
        type: 'context.append_message',
        message: message('user', `hist-${i}-${payload}`),
        time: 200 + i,
      });
    }
    await seeded.wire.flush();

    vi.useFakeTimers();
    try {
      const reopened = harness(storage);
      (reopened.dispatcher as unknown as EventDispatcherService).incrementalCheckpointBytes = 64 * 1024 * 1024;
      let hookFinished = false;
      let writesBeforeHookFinish = 0;
      let totalWrites = 0;
      const originalSet = reopened.docs.set.bind(reopened.docs);
      reopened.docs.set = async (scope, key, value, options) => {
        if (scope === CHECKPOINT_SCOPE && key === CHECKPOINT_KEY) {
          totalWrites += 1;
          if (!hookFinished) writesBeforeHookFinish += 1;
        }
        return originalSet(scope, key, value, options);
      };

      let releaseHook!: () => void;
      const hookWait = new Promise<void>((resolve) => {
        releaseHook = resolve;
      });
      reopened.dispatcher.hooks.onDidRestore.register('slow-hook', async (_ctx, next) => {
        await reopened.dispatcher.dispatchDurably(
          new ContextAppendMessage({ message: message('user', 'hook-append-1') }),
        );
        await hookWait;
        await reopened.dispatcher.dispatchDurably(
          new ContextAppendMessage({ message: message('user', 'hook-append-2') }),
        );
        hookFinished = true;
        await next();
      });

      const restorePromise = reopened.dispatcher.restore();
      await vi.advanceTimersByTimeAsync(1_800);
      expect(writesBeforeHookFinish).toBe(0);
      expect(totalWrites).toBe(0);

      releaseHook();
      await restorePromise;
      await vi.advanceTimersByTimeAsync(1_500);
      await ticks();

      expect(writesBeforeHookFinish).toBe(0);
      expect(totalWrites).toBe(1);

      const verified = harness(storage);
      const reads = watchReads(verified.wire);
      await verified.dispatcher.restore();
      expect(reads.full).toBe(0);
      expect(reads.tails).toEqual([]);
      expect(texts(verified.state).slice(-2)).toEqual(['hook-append-1', 'hook-append-2']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('migrates newly added durable keys from an older checkpoint without full replay and folds tail events via directSilentFold', async () => {
    const storage = new InMemoryStorageService();
    const seeded = harness(storage, [taskKey, dynamicPromptKey, turnKey]);
    await seed(seeded.wire);
    await seeded.dispatcher.restore();
    await seeded.dispatcher.dispatchDurably(
      new TaskStarted({
        info: {
          taskId: 'bg-task-1',
          kind: 'process',
          status: 'running',
          command: 'sleep 10',
          pid: 1234,
          exitCode: null,
          description: 'background work',
          startedAt: 1_700_000_000_000,
          endedAt: null,
        },
      }),
    );
    await seeded.dispatcher.dispatchDurably(
      new ContextAppendMessage({
        message: {
          role: 'user',
          id: 'msg-compaction-summary',
          content: [{ type: 'text', text: 'Compaction summary' }],
          toolCalls: [],
          origin: { kind: 'compaction_summary' },
          source: { turnId: 4 },
        },
      }),
    );
    await seeded.dispatcher.dispatchDurably(
      new ContextAppendMessage({
        message: {
          role: 'user',
          id: 'msg-task-status',
          content: [{ type: 'text', text: 'Active tasks status' }],
          toolCalls: [],
          origin: { kind: 'injection', variant: 'background_task_status' },
          source: { turnId: 4 },
        },
      }),
    );
    expect(await seeded.dispatcher.saveReplayCheckpoint?.()).toBe(true);
    const checkpointSize = (await bytesOf(storage)).byteLength;

    seeded.wire.appendRecord({
      type: 'context.append_loop_event',
      event: { type: 'step.begin', uuid: 'step-tail-1', turnId: '5', step: 1 },
      time: 500,
    });
    seeded.wire.appendRecord({
      type: 'profile.dynamic_snapshot',
      enabled: true,
      revision: 2,
      context: { cwd: '/tmp', now: 1_700_000_000_000, skillActive: false },
      content: 'dynamic-tail',
      hash: 'h-tail',
      time: 501,
    });
    await seeded.wire.flush();

    const upgraded = harness(storage, [taskKey, dynamicPromptKey, turnKey, pluginToolContextKey, taskCompactionReminderKey]);
    const reads = watchReads(upgraded.wire);
    await upgraded.dispatcher.restore();
    expect(reads.full).toBe(0);
    expect(reads.tails).toEqual([checkpointSize]);

    expect(upgraded.state.get(taskCompactionReminderKey)).toEqual({
      activeTaskIds: ['bg-task-1'],
      pendingTaskIds: [],
    });
    expect(upgraded.state.get(pluginToolContextKey)).toMatchObject({
      version: 1,
      lineage: 'incomplete',
      touchedOwners: [],
      currentTurnId: 5,
      lastMessageId: 'msg-task-status',
    });
    expect(upgraded.state.get(dynamicPromptKey)).toMatchObject({
      enabled: true,
      revision: 2,
      content: 'dynamic-tail',
      hash: 'h-tail',
    });
    const finalSize = (await bytesOf(storage)).byteLength;
    await vi.waitFor(async () => {
      const saved = await upgraded.docs.get<{ wire: { size: number } }>(CHECKPOINT_SCOPE, CHECKPOINT_KEY);
      expect(saved?.wire.size).toBe(finalSize);
    });

    const reopened = harness(storage, [taskKey, dynamicPromptKey, turnKey, pluginToolContextKey, taskCompactionReminderKey]);
    const reopenedReads = watchReads(reopened.wire);
    await reopened.dispatcher.restore();
    expect(reopenedReads.full).toBe(0);
    expect(reopenedReads.tails).toEqual([]);
    expect(reopened.state.get(pluginToolContextKey).currentTurnId).toBe(5);
    expect(reopened.state.get(taskCompactionReminderKey)).toEqual({
      activeTaskIds: ['bg-task-1'],
      pendingTaskIds: [],
    });
  });

  it('falls back to canonical replay when task.compactionReminder migration sees an unresolved compaction summary with an active post-compaction task', async () => {
    const storage = new InMemoryStorageService();
    const seeded = harness(storage, [taskKey]);
    await seed(seeded.wire);
    await seeded.dispatcher.restore();
    await seeded.dispatcher.dispatchDurably(
      new ContextApplyCompaction({
        summary: 'Old compaction from before task started.',
        compactedCount: 1,
      }),
    );
    await seeded.dispatcher.dispatchDurably(
      new TaskStarted({
        info: {
          taskId: 'media-post0002',
          kind: 'media',
          description: 'started after prior compaction',
          status: 'running',
          startedAt: 2,
          endedAt: null,
          detached: true,
          jobId: 'job-2',
        },
      }),
    );
    expect(await seeded.dispatcher.saveReplayCheckpoint?.()).toBe(true);

    const upgraded = harness(storage, [taskKey, taskCompactionReminderKey]);
    const reads = watchReads(upgraded.wire);
    await upgraded.dispatcher.restore();
    expect(reads.full).toBe(1);
    expect(upgraded.state.get(taskCompactionReminderKey)).toEqual({
      activeTaskIds: ['media-post0002'],
      pendingTaskIds: [],
    });
  });

  it('keeps plugin.toolContext lineage incomplete when context was cleared after a legacy plugin tool call, while certifying fresh empty history complete', async () => {
    const clearedStorage = new InMemoryStorageService();
    const seeded = harness(clearedStorage, [turnKey]);
    await seeded.wire.seal();
    await seeded.dispatcher.restore();
    await seeded.dispatcher.dispatchDurably(
      new TurnPrompt({
        turnId: 0,
        input: [{ type: 'text', text: 'run legacy plugin tool' }],
        origin: { kind: 'user' },
      }),
    );
    await seeded.dispatcher.dispatchDurably(
      new ContextAppendLoopEvent({
        event: {
          type: 'tool.call',
          stepUuid: 'step-legacy-1',
          uuid: 'legacy-call-1',
          turnId: '0',
          step: 1,
          toolCallId: 'tc-legacy-1',
          name: 'plugin__demo__ping',
          args: {},
        },
      }),
    );
    await seeded.dispatcher.dispatchDurably(new ContextClear({}));
    expect(seeded.state.get(contextMemoryKey)).toEqual([]);
    expect(await seeded.dispatcher.saveReplayCheckpoint?.()).toBe(true);

    const upgradedCleared = harness(clearedStorage, [turnKey, pluginToolContextKey]);
    const clearedReads = watchReads(upgradedCleared.wire);
    await upgradedCleared.dispatcher.restore();
    expect(clearedReads.full).toBe(0);
    expect(upgradedCleared.state.get(contextMemoryKey)).toEqual([]);
    expect(upgradedCleared.state.get(pluginToolContextKey)).toMatchObject({
      version: 1,
      lineage: 'incomplete',
      touchedOwners: [],
      currentTurnId: 0,
    });

    const freshStorage = new InMemoryStorageService();
    const freshSeeded = harness(freshStorage, [turnKey]);
    await freshSeeded.wire.seal();
    await freshSeeded.dispatcher.restore();
    expect(await freshSeeded.dispatcher.saveReplayCheckpoint?.()).toBe(true);

    const upgradedFresh = harness(freshStorage, [turnKey, pluginToolContextKey]);
    const freshReads = watchReads(upgradedFresh.wire);
    await upgradedFresh.dispatcher.restore();
    expect(freshReads.full).toBe(0);
    expect(upgradedFresh.state.get(pluginToolContextKey)).toMatchObject({
      version: 1,
      lineage: 'complete',
      touchedOwners: [],
    });
  });

  it('fails fast on unmigratable key_mismatch before reading wire journalIdentity', async () => {
    const storage = new InMemoryStorageService();
    const seeded = harness(storage);
    await seed(seeded.wire);
    await seeded.dispatcher.restore();
    expect(await seeded.dispatcher.saveReplayCheckpoint?.()).toBe(true);

    const reopened = harness(storage, missingDurableKey);
    const identitySpy = vi.spyOn(reopened.wire, 'journalIdentity');
    const originalReadJournal = reopened.wire.readJournal.bind(reopened.wire);
    let identityCallsAtReplayStart = -1;
    vi.spyOn(reopened.wire, 'readJournal').mockImplementation((options) => {
      identityCallsAtReplayStart = identitySpy.mock.calls.length;
      return originalReadJournal(options);
    });
    const reads = watchReads(reopened.wire);
    await reopened.dispatcher.restore();
    expect(reads.full).toBe(1);
    expect(identityCallsAtReplayStart).toBe(1);
  });

  it('migrates legacy checkpoints missing permissionMode.ceiling and branch.* keys on non-branch agents while replaying post-checkpoint tail facts', async () => {
    const storage = new InMemoryStorageService();
    const legacy = harness(storage, [turnKey, permissionModeKey]);
    await legacy.wire.seal();
    await legacy.dispatcher.restore();
    await legacy.dispatcher.dispatchDurably(new PermissionSetMode({ mode: 'auto' }));
    await legacy.dispatcher.dispatchDurably(
      new TurnPrompt({ turnId: 0, input: [{ type: 'text', text: 'hello' }], origin: { kind: 'user' } }),
    );
    expect(await legacy.dispatcher.saveReplayCheckpoint?.()).toBe(true);

    const upgraded = harness(storage, [
      turnKey,
      permissionModeKey,
      permissionModeCeilingKey,
      branchCoverageKey,
      branchToolLockKey,
      branchSealedKey,
    ]);
    const reads = watchReads(upgraded.wire);
    await upgraded.dispatcher.restore();
    expect(reads.full).toBe(0);
    expect(upgraded.state.get(permissionModeKey)).toBe('auto');
    expect(upgraded.state.get(permissionModeCeilingKey)).toBeNull();
    expect(upgraded.state.get(branchToolLockKey)).toBe(false);
    expect(upgraded.state.get(branchSealedKey)).toBe(false);
    expect(upgraded.state.get(branchCoverageKey)).toEqual({ turnId: 0, workSeq: 0 });

    await upgraded.dispatcher.dispatchDurably(new PermissionSetModeCeiling({ ceiling: 'review' }));
    expect(upgraded.state.get(permissionModeCeilingKey)).toBe('review');

    const reopenedTail = harness(storage, [
      turnKey,
      permissionModeKey,
      permissionModeCeilingKey,
      branchCoverageKey,
      branchToolLockKey,
      branchSealedKey,
    ]);
    const tailReads = watchReads(reopenedTail.wire);
    await reopenedTail.dispatcher.restore();
    expect(tailReads.full).toBe(0);
    expect(reopenedTail.state.get(permissionModeCeilingKey)).toBe('review');
  });

  it('falls back to canonical full replay when a branch agent with prior turns lacks branch.* keys in checkpoint', async () => {
    const storage = new InMemoryStorageService();
    const seeded = harness(storage, [turnKey, permissionModeKey]);
    await seeded.wire.seal();
    await seeded.dispatcher.restore();
    await seeded.dispatcher.dispatchDurably(
      new TurnPrompt({ turnId: 0, input: [{ type: 'text', text: 'branch work' }], origin: { kind: 'user' } }),
    );
    expect(await seeded.dispatcher.saveReplayCheckpoint?.()).toBe(true);
    await seeded.dispatcher.dispatchDurably(new AgentToolLockChanged({ locked: true }));
    await seeded.dispatcher.dispatchDurably(new AgentBranchSealed({ sealed: true }));

    const ix = disposables.add(new TestInstantiationService());
    ix.stub(IFileSystemStorageService, storage);
    const log = disposables.add(new AppendLogStore(storage));
    ix.stub(IAppendLogStore, log);
    const docs = new JsonAtomicDocumentStore(storage);
    ix.stub(IAtomicDocumentStore, docs);
    ix.stub(IBlobStore, new BlobStoreService(storage));
    ix.stub(IAgentBlobService, noopBlob);
    ix.stub(ILogService, noopLogger);
    ix.stub(ITelemetryService, noopTelemetryService);
    ix.set(IEventBus, new SyncDescriptor(EventBusService));
    ix.stub(IAgentScopeContext, {
      _serviceBrand: undefined,
      agentId: 'branch_1',
      parentAgentId: 'main',
      isBranch: true,
      scope: (...segments: string[]) => [SCOPE, ...segments].join('/'),
    });
    ix.set(IAgentStateService, new SyncDescriptor(AgentStateService));
    ix.set(IWireService, new SyncDescriptor(WireService));
    ix.set(IEventDispatcher, new SyncDescriptor(EventDispatcherService));
    const state = ix.get(IAgentStateService);
    state.contributeState(contextMemoryKey);
    state.contributeState(contextRevisionKey);
    state.contributeState(turnKey);
    state.contributeState(permissionModeKey);
    state.contributeState(permissionModeCeilingKey);
    state.contributeState(branchCoverageKey);
    state.contributeState(branchToolLockKey);
    state.contributeState(branchSealedKey);
    const wire = ix.get(IWireService);
    const dispatcher = ix.get(IEventDispatcher);
    const reads = watchReads(wire);
    await dispatcher.restore();
    expect(reads.full).toBe(1);
    expect(state.get(branchToolLockKey)).toBe(true);
    expect(state.get(branchSealedKey)).toBe(true);
    expect(state.get(branchCoverageKey).turnId).toBe(0);
    expect(state.get(branchCoverageKey).workSeq).toBeGreaterThanOrEqual(1);
  });

  it('replays staleGuard via directSilentFold without mutating frozen maps and preserves live immutability', async () => {
    const storage = new InMemoryStorageService();
    const seeded = harness(storage, [staleGuardKey]);
    await seeded.wire.seal();
    await seeded.dispatcher.restore();
    for (let i = 0; i < 200; i += 1) {
      await seeded.dispatcher.dispatchDurably(new StaleGuardRecorded({ path: `/tmp/file-${i}.ts`, mtimeMs: 1000 + i, size: i }));
    }
    const afterLive = seeded.state.get(staleGuardKey);
    expect(afterLive.size).toBe(200);
    await seeded.dispatcher.dispatchDurably(new StaleGuardCleared({}));
    expect(afterLive.size).toBe(200);
    expect(seeded.state.get(staleGuardKey).size).toBe(0);
    await seeded.dispatcher.dispatchDurably(new StaleGuardRecorded({ path: '/tmp/final.ts', mtimeMs: 9999, size: 42 }));

    const replayed = harness(storage, [staleGuardKey]);
    await replayed.dispatcher.restore();
    const restoredMap = replayed.state.get(staleGuardKey);
    expect(Object.isFrozen(restoredMap)).toBe(true);
    expect(restoredMap.size).toBe(1);
    expect(restoredMap.get('/tmp/final.ts')).toEqual({ mtimeMs: 9999, size: 42 });

    await replayed.dispatcher.dispatchDurably(new StaleGuardRecorded({ path: '/tmp/live-after-restore.ts', mtimeMs: 12345 }));
    expect(restoredMap.size).toBe(1);
    expect(replayed.state.get(staleGuardKey).size).toBe(2);
    expect(replayed.state.get(staleGuardKey).get('/tmp/live-after-restore.ts')).toEqual({ mtimeMs: 12345 });
  });

  it('upgrades a legacy turn checkpoint after user-cancel + autonomous-complete + compaction identically to canonical replay and holds late task receipts', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'kiki-legacy-turn-hold-'));
    try {
      const realAppendLog = appServices((reg) => {
        reg.define(IAppendLogStore, AppendLogStore);
      });
      let checkpointScope = '';
      const seed = createTestAgent(homeDirServices(home), realAppendLog, taskServices());
      try {
        await seed.get(IWireService).seal();
        await seed.restorePersisted();
        const dispatcher = seed.get(IEventDispatcher);
        await dispatcher.dispatchDurably(
          new TurnPrompt({ turnId: 0, input: [{ type: 'text', text: 'start work' }], origin: { kind: 'user' } }),
        );
        await dispatcher.dispatchDurably(new TurnEnded({ turnId: 0, reason: 'cancelled' }));
        await dispatcher.dispatchDurably(
          new TurnPrompt({
            turnId: 1,
            input: [{ type: 'text', text: 'continue goal' }],
            origin: { kind: 'system_trigger', name: 'goal_continuation' },
          }),
        );
        await dispatcher.dispatchDurably(new TurnEnded({ turnId: 1, reason: 'completed' }));
        await dispatcher.dispatchDurably(new ContextApplyCompaction({ summary: 'compacted', compactedCount: 2 }));
        await vi.waitFor(async () => {
          await seed.get(IWireService).flush();
          expect(await dispatcher.saveReplayCheckpoint?.()).toBe(true);
        });
        checkpointScope = `${seed.get(IAgentScopeContext).scope()}/replay-checkpoints`;
      } finally {
        await seed.dispose();
      }

      const patcher = createTestAgent(homeDirServices(home), realAppendLog, taskServices());
      try {
        const docs = patcher.get(IAtomicDocumentStore);
        const envelope = await docs.get<{ graph: any; stateNames: string[]; [key: string]: unknown }>(checkpointScope, CHECKPOINT_KEY);
        expect(envelope).toBeDefined();
        const decoded = await decodeReplayCheckpointGraphAsync(envelope!.graph) as {
          states: Array<{ name: string; value: Record<string, unknown>; meta: unknown }>;
        };
        const turnEntry = decoded.states.find((entry) => entry.name === 'turn');
        expect(turnEntry).toBeDefined();
        const legacyTurnValue = { ...turnEntry!.value };
        delete legacyTurnValue['heldCancelledTurns'];
        delete legacyTurnValue['openTurnIds'];
        turnEntry!.value = legacyTurnValue;
        await docs.set(checkpointScope, CHECKPOINT_KEY, {
          ...envelope,
          graph: encodeReplayCheckpointGraph(decoded),
        });
      } finally {
        await patcher.dispose();
      }

      const homeUpgraded = `${home}-upgraded`;
      const homeCanonical = `${home}-canonical`;
      await cp(home, homeUpgraded, { recursive: true });
      await cp(home, homeCanonical, { recursive: true });

      const verifyRestoreAndLateReceipt = async (targetHome: string, deleteCheckpointFirst: boolean) => {
        const agent = createTestAgent(homeDirServices(targetHome), realAppendLog, taskServices());
        try {
          if (deleteCheckpointFirst) {
            const docs = agent.get(IAtomicDocumentStore);
            const scope = `${agent.get(IAgentScopeContext).scope()}/replay-checkpoints`;
            await docs.delete(scope, CHECKPOINT_KEY);
          }
          const reads = watchReads(agent.get(IWireService));
          await agent.restorePersisted();
          const turnState = agent.get(IAgentStateService).get(turnKey);
          const loop = agent.get(IAgentLoopService);
          const tasks = agent.get(IAgentTaskService);
          const enqueueSpy = vi.spyOn(loop, 'enqueue');
          await tasks.recordCompletedTask(
            {
              taskId: tasks.allocateTaskId?.('agent') ?? 'agent-1234abcd',
              kind: 'agent',
              description: 'late child receipt from cancelled turn 0',
              status: 'completed',
              detached: true,
              startedAt: 1000,
              endedAt: 2000,
              ownerTurnId: 0,
              agentId: 'child-0',
            },
            'child finished late',
          );
          await vi.waitFor(() =>
            expect(enqueueSpy.mock.calls.some(([request]) => request.kind === 'task_notification')).toBe(true),
          );
          const notificationRequest = enqueueSpy.mock.calls.find(([request]) => request.kind === 'task_notification')![0];
          await loop.settled();
          return {
            fullReads: reads.full,
            turnState,
            admission: notificationRequest.admission,
            llmCalls: agent.llmCalls.length,
          };
        } finally {
          await agent.dispose();
        }
      };

      const upgradedOutcome = await verifyRestoreAndLateReceipt(homeUpgraded, false);
      const canonicalOutcome = await verifyRestoreAndLateReceipt(homeCanonical, true);

      expect(upgradedOutcome.fullReads).toBe(0);
      expect(canonicalOutcome.fullReads).toBe(1);
      expect(upgradedOutcome.turnState.heldCancelledTurns).toEqual({ 0: true });
      expect(upgradedOutcome.turnState.openTurnIds).toEqual([]);
      expect(upgradedOutcome.turnState).toEqual(canonicalOutcome.turnState);
      expect(upgradedOutcome.admission).toBe('activeOrNextTurn');
      expect(canonicalOutcome.admission).toBe('activeOrNextTurn');
      expect(upgradedOutcome.llmCalls).toBe(0);
      expect(canonicalOutcome.llmCalls).toBe(0);
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      await rm(`${home}-upgraded`, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      await rm(`${home}-canonical`, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 30_000);
});
