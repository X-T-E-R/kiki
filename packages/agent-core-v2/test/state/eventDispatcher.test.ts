/* oxlint-disable typescript-eslint/no-unsafe-declaration-merging, eslint-plugin-import/namespace -- Event2 class+payload-interface declaration merging is the sanctioned event-declaration idiom. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { SyncDescriptor } from '#/_base/di/descriptors';
import { DisposableStore } from '#/_base/di/lifecycle';
import { TestInstantiationService } from '#/_base/di/test';
import {
  resetUnexpectedErrorHandler,
  setUnexpectedErrorHandler,
} from '#/_base/errors/unexpectedError';
import { BugIndicatingError } from '#/_base/errors/errors';
import { IAgentBlobService } from '#/agent/blob/agentBlobService';
import { ContextAppendMessage, ContextAppendLoopEvent, ContextApplyCompaction, ContextUndo, ContextClear } from '#/agent/contextMemory/contextEvents';
import { contextMemoryKey } from '#/agent/contextMemory/contextOps';
import type { ContextMessage } from '#/agent/contextMemory/types';
import { withRestoreLifetime } from '#/session/agentLifecycle/restoreTiming';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IAgentStateService } from '#/agent/state/agentState';
import { AgentStateService } from '#/agent/state/agentStateService';
import { IEventBus } from '#/app/event/eventBus';
import { EventBusService } from '#/app/event/eventBusService';
import { Event2, event2FromRecord } from '#/app/event/event2';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { CycleError, EventDispatcherService, REPLAY_INCREMENTAL_CHECKPOINT_BYTES } from '#/state/eventDispatcherService';
import { defineState, type PatchEntry } from '#/state/state';
import { decodeReplayCheckpointGraph, encodeReplayCheckpointGraph, encodeReplayCheckpointGraphAsync, type ReplayCheckpointGraph } from '#/state/replayCheckpointCodec';
import { IWireService, type WireJournalReadOptions } from '#/wire/wire';
import type { WireRecord } from '#/wire/record';

const noopBlob: IAgentBlobService = {
  _serviceBrand: undefined,
  offloadParts: async (parts) => parts,
  loadParts: async (parts) => parts,
  isBlobRef: () => false,
};

function stubWireJournal(journal: WireRecord[]): IWireService {
  return {
    _serviceBrand: undefined,
    seal: async () => {},
    appendRecord: (record) => {
      journal.push(record as WireRecord);
    },
    readJournal: async function* () {
      for (const record of journal) yield record;
    },
    flush: async () => {},
  };
}

interface CounterState {
  value: number;
}

class CounterAdd extends Event2<{ by: number }> {
  static override readonly type = 'state.test.counter.add';
  static override readonly durable = true;
  static override readonly schema = z.object({ by: z.number() });
}
interface CounterAdd extends z.infer<typeof CounterAdd.schema> {}

class CounterChanged extends Event2<{ value: number }> {
  static override readonly type = 'state.test.counter.changed';
  static override readonly observable = true;
}
interface CounterChanged {
  value: number;
}

class CounterSet extends Event2<{ value: number }> {
  static override readonly type = 'state.test.counter.set';
  static override readonly durable = true;
  static override readonly schema = z.object({ value: z.number() });
}
interface CounterSet extends z.infer<typeof CounterSet.schema> {}

class FailingEvent extends Event2<Record<string, never>> {
  static override readonly type = 'state.test.failing';
}

class PingEvent extends Event2<Record<string, never>> {
  static override readonly type = 'state.test.ping';
}

const counterKey = defineState('state.test.counter', () => ({ value: 0 })).replayable({
  schema: z.object({ value: z.number() }),
})
  .on(CounterAdd, (s, e, ctx) => {
    s.value += e.by;
    ctx.emit(new CounterChanged({ value: s.value }));
  })
  .on(CounterSet, (s, e) => {
    s.value = e.value;
  })
  .on(FailingEvent, (s) => {
    s.value = 999;
  });

const otherKey = defineState('state.test.other', () => ({ seen: [] as string[] })).replayable({
  schema: z.object({ seen: z.array(z.string()) }),
})
  .on(CounterAdd, (s) => {
    s.seen.push('add');
  })
  .on(FailingEvent, () => {
    throw new Error('fold failure');
  });

interface CheckpointedState {
  items: string[];
}

class ItemAdd extends Event2<{ item: string }> {
  static override readonly type = 'state.test.item.add';
  static override readonly durable = true;
  static override readonly schema = z.object({ item: z.string() });
}
interface ItemAdd extends z.infer<typeof ItemAdd.schema> {}

class AnchorEvent extends Event2<Record<string, never>> {
  static override readonly type = 'state.test.anchor';
  static override readonly durable = true;
  static override readonly schema = z.object({});
}
interface AnchorEvent extends z.infer<typeof AnchorEvent.schema> {}

class UndoEvent extends Event2<{ count: number }> {
  static override readonly type = 'state.test.undo';
  static override readonly durable = true;
  static override readonly schema = z.object({ count: z.number() });
}
interface UndoEvent extends z.infer<typeof UndoEvent.schema> {}

class UndoAppendEvent extends Event2<{ count: number; item: string; anchor?: boolean; fail?: boolean }> {
  static override readonly type = 'state.test.undo_append';
  static override readonly durable = true;
  static override readonly schema = z.object({ count: z.number(), item: z.string(), anchor: z.boolean().optional(), fail: z.boolean().optional() });
}
interface UndoAppendEvent extends z.infer<typeof UndoAppendEvent.schema> {}

const checkpointedKey = defineState(
  'state.test.checkpointed',
  (): CheckpointedState => ({ items: [] }),
).replayable({ schema: z.object({ items: z.array(z.string()) }) })
  .on(ItemAdd, (s, e) => {
    s.items.push(e.item);
  })
  .on(AnchorEvent, (s, e, ctx) => {
    ctx.checkpoint();
  })
  .on(UndoEvent, (s, e, ctx) => {
    ctx.undoToCheckpoint(e.count);
  })
  .on(UndoAppendEvent, (s, e, ctx) => {
    if (e.anchor === true) ctx.checkpoint();
    ctx.undoToCheckpoint(e.count, (state) => {
      if (e.fail === true) throw new Error('after undo failed');
      state.items.push(e.item);
    });
  });

const replayCustomUndoKey = defineState('state.test.replay_custom_undo', () => ({ value: 0 }))
  .replayable({ schema: z.object({ value: z.number() }) })
  .undoable({ onUndo: (state) => { state.value = 0; } })
  .on(CounterAdd, (state, event) => { state.value += event.by; });

const replayNonUndoKey = defineState('state.test.replay_non_undo', () => ({ value: 0 }))
  .replayable({ schema: z.object({ value: z.number() }) })
  .on(CounterAdd, (state, event) => { state.value += event.by; });

const replayInverseUndoKey = defineState('state.test.replay_inverse_undo', (): string[] => [])
  .replayable({ schema: z.array(z.string()) })
  .undoable()
  .on(ContextAppendMessage, (state, event) => {
    const part = event.message.content[0];
    state.push(part !== undefined && 'text' in part ? part.text : '');
  })
  .on(ContextClear, () => [])
  .on(ContextApplyCompaction, () => []);

let disposables: DisposableStore;
let ix: TestInstantiationService;
let dispatcher: IEventDispatcher;
let agentState: IAgentStateService;
let bus: IEventBus;
let journal: WireRecord[];

beforeEach(() => {
  disposables = new DisposableStore();
  ix = disposables.add(new TestInstantiationService());
  ix.set(IEventBus, new SyncDescriptor(EventBusService));
  ix.set(IAgentBlobService, noopBlob);
  bus = ix.get(IEventBus);
  journal = [];
  ix.set(IWireService, stubWireJournal(journal));
  ix.set(IAgentStateService, new AgentStateService());
  ix.set(IEventDispatcher, new SyncDescriptor(EventDispatcherService));
  dispatcher = ix.get(IEventDispatcher);
  agentState = ix.get(IAgentStateService);
  agentState.contributeState(counterKey);
  agentState.contributeState(otherKey);
  agentState.contributeState(checkpointedKey);
});

afterEach(() => disposables.dispose());

describe('EventDispatcherService', () => {
  it('keeps graph identity, undo payload types and cycles in cooperative checkpoint encoding', async () => {
    const shared = { text: 'saved value', optional: undefined, counter: 42n };
    const payload = { shared, aliases: [shared, shared], map: new Map<unknown, unknown>([[shared, new Set([shared])]]),
      bytes: new Uint8Array(100_000).fill(251), date: new Date('2026-01-01T00:00:00Z'), self: undefined as unknown };
    payload.self = payload;
    const graph = await encodeReplayCheckpointGraphAsync(payload);
    expect(graph).toEqual(encodeReplayCheckpointGraph(payload));
    const restored = decodeReplayCheckpointGraph(graph) as typeof payload;
    expect(restored.self).toBe(restored);
    expect(restored.aliases[0]).toBe(restored.shared);
    expect(restored.map.has(restored.shared)).toBe(true);
    expect(restored.shared.counter).toBe(42n);
    expect(restored.bytes).toEqual(payload.bytes);
    expect(restored.date).toEqual(payload.date);
    expect(Object.hasOwn(restored.shared, 'optional')).toBe(true);
  });

  it('folds a durable event into state and appends the serialized record', async () => {
    await dispatcher.dispatch(new CounterAdd({ by: 3 }));

    expect(agentState.get(counterKey)).toEqual({ value: 3 });
    expect(agentState.get(otherKey)).toEqual({ seen: ['add'] });
    expect(journal).toEqual([{ type: 'state.test.counter.add', by: 3, time: expect.any(Number) }]);
  });

  it('publishes observable events after commit; fold-emitted events follow', async () => {
    const order: string[] = [];
    disposables.add(
      bus.subscribe(CounterChanged, (event) => {
        expect(agentState.get(counterKey).value).toBe(event.value);
        order.push(`changed:${event.value}`);
      }),
    );

    await dispatcher.dispatch(new CounterAdd({ by: 5 }));

    expect(order).toEqual(['changed:5']);
  });

  it('does not publish or persist non-observable transient events', async () => {
    const seen: string[] = [];
    disposables.add(bus.subscribe((event) => seen.push(event.type)));

    await dispatcher.dispatch(new PingEvent({}));

    expect(seen).toEqual([]);
    expect(journal).toEqual([]);
  });

  it('commits all-or-nothing: a throwing fold leaves every state untouched', async () => {
    await dispatcher.dispatch(new CounterAdd({ by: 2 }));
    journal.length = 0;

    await expect(dispatcher.dispatch(new FailingEvent({}))).rejects.toThrow('fold failure');

    expect(agentState.get(counterKey).value).toBe(2);
    expect(agentState.get(otherKey).seen).toEqual(['add']);
    expect(journal).toEqual([]);
  });

  it('never treats a failed durable dispatch as a successful flush-only recovery', async () => {
    const event = new FailingEvent({});
    await expect(dispatcher.dispatchDurably(event)).rejects.toThrow('fold failure');
    await expect(dispatcher.dispatchDurably(event)).rejects.toThrow('fold failure');
    expect(agentState.get(counterKey).value).toBe(0);
    expect(journal).toEqual([]);
  });

  it('returns the same reference from getState when a fold is a no-op', async () => {
    const before = agentState.get(counterKey);
    await dispatcher.dispatch(new CounterSet({ value: 0 }));
    expect(agentState.get(counterKey)).toBe(before);
    expect(journal).toHaveLength(1);
  });

  it('queues reentrant dispatch from subscribers behind the current event', async () => {
    const order: string[] = [];
    let chained = false;
    disposables.add(
      bus.subscribe(CounterChanged, () => {
        order.push('changed');
        if (!chained) {
          chained = true;
          void dispatcher.dispatch(new CounterSet({ value: 100 }));
        }
      }),
    );

    await dispatcher.dispatch(new CounterAdd({ by: 1 }));

    expect(order).toEqual(['changed']);
    expect(agentState.get(counterKey).value).toBe(100);
    expect(journal.map((r) => r.type)).toEqual([
      'state.test.counter.add',
      'state.test.counter.set',
    ]);
  });

  it('rejects the failed and unexecuted reentrant dispatches without leaving promises pending', async () => {
    const queued: Promise<void>[] = [];
    disposables.add(
      bus.subscribe(CounterChanged, () => {
        queued.push(dispatcher.dispatch(new FailingEvent({})));
        queued.push(dispatcher.dispatch(new CounterSet({ value: 100 })));
      }),
    );

    await expect(dispatcher.dispatch(new CounterAdd({ by: 1 }))).rejects.toThrow('fold failure');
    const settled = await Promise.allSettled(queued);

    expect(settled).toHaveLength(2);
    expect(settled[0]).toMatchObject({ status: 'rejected', reason: expect.any(Error) });
    expect(settled[1]).toMatchObject({ status: 'rejected', reason: expect.any(Error) });
    expect(agentState.get(counterKey).value).toBe(1);
    expect(journal.map((record) => record.type)).toEqual(['state.test.counter.add']);
  });

  it('rejects only the unexecuted queued promise with CycleError past MAX_DRAIN', async () => {
    class LoopBack extends Event2<Record<string, never>> {
      static override readonly type = 'state.test.loopback';
      static override readonly observable = true;
    }
    const queued: Promise<void>[] = [];
    disposables.add(
      bus.subscribe(LoopBack, () => {
        queued.push(dispatcher.dispatch(new LoopBack({})));
      }),
    );

    await expect(dispatcher.dispatch(new LoopBack({}))).rejects.toBeInstanceOf(CycleError);
    const settled = await Promise.allSettled(queued);

    expect(settled).toHaveLength(101);
    expect(settled.slice(0, 100).every((result) => result.status === 'fulfilled')).toBe(true);
    expect(settled[100]).toMatchObject({
      status: 'rejected',
      reason: expect.any(CycleError),
    });
  });

  it('omits patch history for custom-onUndo contextMemory while preserving conversation undo and compacting undoable array deltas', async () => {
    agentState.contributeState(contextMemoryKey);
    const seed: ContextMessage[] = Array.from({ length: 1000 }, (_, index) => ({
      role: 'user', content: [{ type: 'text', text: `Earlier message ${index}` }], toolCalls: [], origin: { kind: 'user' },
    }));
    agentState.set(contextMemoryKey, seed);
    for (let index = 0; index < 501; index++) {
      await dispatcher.dispatch(new ContextAppendMessage({ message: {
        role: 'user', content: [{ type: 'text', text: `New message ${index}` }], toolCalls: [], origin: { kind: 'user' },
      } }));
    }
    expect(dispatcher.history(contextMemoryKey)).toHaveLength(0);
    expect(agentState.get(contextMemoryKey)).toHaveLength(1501);
    await dispatcher.dispatch(new ContextUndo({ count: 1 }));
    expect(agentState.get(contextMemoryKey)).toHaveLength(1500);

    const undoableArrayKey = defineState('state.test.undoable_array_deltas', (): string[] => [])
      .replayable({ schema: z.array(z.string()) })
      .undoable()
      .on(ItemAdd, (s, e) => [...s, e.item]);
    agentState.contributeState(undoableArrayKey);
    for (let index = 0; index < 501; index++) {
      await dispatcher.dispatch(new ItemAdd({ item: `item-${index}` }));
    }
    const history = dispatcher.history(undoableArrayKey);
    expect(history).toHaveLength(500);
    const patches = history.flatMap((entry) => [...entry.patches, ...entry.inversePatches]);
    expect(patches.filter((patch) => patch.path.length === 0)).toHaveLength(0);
    dispatcher.undo(undoableArrayKey, history.at(-1)!.id);
    expect(agentState.get(undoableArrayKey)).toHaveLength(500);
  });

  it('drops old large context and non-undoable snapshots immediately without retaining patch history', async () => {
    agentState.contributeState(contextMemoryKey);
    const snapshotKey = defineState('state.test.dynamic_snapshot', (): { readonly payload: string } => ({ payload: 'initial' }))
      .replayable({ schema: z.object({ payload: z.string() }) })
      .on(CounterSet, (_prev, event) => ({ payload: `rev-${event.value}:${'x'.repeat(4096)}` }));
    agentState.contributeState(snapshotKey);

    await dispatcher.dispatch(new ContextAppendMessage({ message: {
      role: 'user', content: [{ type: 'text', text: 'Prompt' }], toolCalls: [], origin: { kind: 'user' },
    } }));
    await dispatcher.dispatch(new ContextAppendLoopEvent({ event: { type: 'step.begin', uuid: 'step-a' } }));
    await dispatcher.dispatch(new ContextAppendLoopEvent({ event: { type: 'content.part', stepUuid: 'step-a', part: { type: 'text', text: 'First' } } }));
    await dispatcher.dispatch(new ContextAppendLoopEvent({ event: { type: 'content.part', stepUuid: 'step-a', part: { type: 'text', text: 'Second' } } }));
    const preCompaction = agentState.get(contextMemoryKey);
    const preCompactionRef = new WeakRef(preCompaction);
    expect(dispatcher.history(contextMemoryKey)).toHaveLength(0);

    await dispatcher.dispatch(new ContextApplyCompaction({
      summary: 'Compacted summary',
      compactedCount: 2,
    }));
    const compacted = agentState.get(contextMemoryKey);
    expect(compacted.length).toBeGreaterThanOrEqual(1);
    expect(compacted.some((message) =>
      message.content.some((part) => part.type === 'text' && part.text.includes('Compacted summary')))).toBe(true);
    expect(dispatcher.history(contextMemoryKey)).toHaveLength(0);

    await dispatcher.dispatch(new ContextClear({}));
    expect(agentState.get(contextMemoryKey)).toEqual([]);
    expect(dispatcher.history(contextMemoryKey)).toHaveLength(0);

    await dispatcher.dispatch(new CounterSet({ value: 1 }));
    const firstSnapshot = agentState.get(snapshotKey);
    const firstSnapshotRef = new WeakRef(firstSnapshot);
    await dispatcher.dispatch(new CounterSet({ value: 2 }));
    expect(dispatcher.history(snapshotKey)).toHaveLength(0);
    expect(agentState.get(snapshotKey).payload.startsWith('rev-2:')).toBe(true);
    expect(preCompactionRef.deref()).not.toBe(agentState.get(contextMemoryKey));
    expect(firstSnapshotRef.deref()).not.toBe(agentState.get(snapshotKey));
  });

  it('preserves mixed array replacements and leaves sparse arrays as exact root patches on undoable keys', async () => {
    let next = [1, 2, 3];
    const key = defineState('state.test.array', (): number[] => []).replayable({ schema: z.custom<number[]>() })
      .undoable()
      .on(CounterSet, () => next);
    agentState.contributeState(key);
    await dispatcher.dispatch(new CounterSet({ value: 0 }));
    next = [7, 8];
    await dispatcher.dispatch(new CounterSet({ value: 0 }));
    const replacement = dispatcher.history(key).at(-1)!;
    expect(replacement.patches.every((patch) => patch.path.length > 0)).toBe(true);
    dispatcher.undo(key, replacement.id);
    expect(agentState.get(key)).toEqual([1, 2, 3]);
    next = Array.from({ length: 3 }, () => 0);
    Reflect.deleteProperty(next, 1);
    await dispatcher.dispatch(new CounterSet({ value: 0 }));
    const sparse = dispatcher.history(key).at(-1)!;
    expect(sparse.patches).toHaveLength(1);
    expect(sparse.patches[0]!.path).toEqual([]);
    expect(Object.hasOwn(agentState.get(key), 1)).toBe(false);
    dispatcher.undo(key, sparse.id);
    expect(agentState.get(key)).toEqual([1, 2, 3]);
  });

  it('records patch history and rolls back with undo(patchId) for undoable states while skipping history for non-undoable states', async () => {
    const undoableCounterKey = defineState<CounterState>('state.test.undoable_counter', () => ({ value: 0 }))
      .replayable({ schema: z.object({ value: z.number() }) })
      .undoable()
      .on(CounterAdd, (s, e) => { s.value += e.by; });
    agentState.contributeState(undoableCounterKey);

    await dispatcher.dispatch(new CounterAdd({ by: 1 }));
    await dispatcher.dispatch(new CounterAdd({ by: 2 }));
    await dispatcher.dispatch(new CounterAdd({ by: 4 }));

    expect(dispatcher.history(counterKey)).toEqual([]);
    const history = dispatcher.history(undoableCounterKey);
    expect(history).toHaveLength(3);
    expect(history.map((entry) => entry.eventType)).toEqual([
      'state.test.counter.add',
      'state.test.counter.add',
      'state.test.counter.add',
    ]);
    expect(history[1]!.patches).toEqual([{ op: 'replace', path: ['value'], value: 3 }]);

    dispatcher.undo(undoableCounterKey, history[1]!.id);
    expect(agentState.get(undoableCounterKey).value).toBe(1);
    expect(dispatcher.history(undoableCounterKey)).toHaveLength(1);
  });

  it('drives the checkpoint protocol: checkpoint markers, depth, undoToCheckpoint', async () => {
    await dispatcher.dispatch(new ItemAdd({ item: 'a' }));
    await dispatcher.dispatch(new AnchorEvent({}));
    await dispatcher.dispatch(new ItemAdd({ item: 'b' }));
    await dispatcher.dispatch(new AnchorEvent({}));
    await dispatcher.dispatch(new ItemAdd({ item: 'c' }));

    expect(agentState.get(checkpointedKey).items).toEqual(['a', 'b', 'c']);
    expect(dispatcher.checkpointDepth(checkpointedKey)).toBe(2);

    await dispatcher.dispatch(new UndoEvent({ count: 1 }));
    expect(agentState.get(checkpointedKey).items).toEqual(['a', 'b']);
    expect(dispatcher.checkpointDepth(checkpointedKey)).toBe(1);

    await dispatcher.dispatch(new UndoEvent({ count: 1 }));
    expect(agentState.get(checkpointedKey).items).toEqual(['a']);
    expect(dispatcher.checkpointDepth(checkpointedKey)).toBe(0);

    await dispatcher.dispatch(new UndoEvent({ count: 1 }));
    expect(agentState.get(checkpointedKey).items).toEqual(['a']);
  });

  it('leaves every state, checkpoint, history, and wire record unchanged when afterUndo throws', async () => {
    await dispatcher.dispatch(new CounterAdd({ by: 2 }));
    await dispatcher.dispatch(new ItemAdd({ item: 'before' }));
    await dispatcher.dispatch(new AnchorEvent({}));
    await dispatcher.dispatch(new ItemAdd({ item: 'removed' }));
    const beforeCounter = structuredClone(agentState.get(counterKey));
    const beforeOther = structuredClone(agentState.get(otherKey));
    const beforeCheckpointed = structuredClone(agentState.get(checkpointedKey));
    const beforeCounterHistory = structuredClone(dispatcher.history(counterKey));
    const beforeCheckpointHistory = structuredClone(dispatcher.history(checkpointedKey));
    const beforeDepth = dispatcher.checkpointDepth(checkpointedKey);
    const beforeJournal = structuredClone(journal);

    await expect(dispatcher.dispatch(new UndoAppendEvent({ count: 1, item: 'replacement', fail: true }))).rejects.toThrow('after undo failed');

    expect(agentState.get(counterKey)).toEqual(beforeCounter);
    expect(agentState.get(otherKey)).toEqual(beforeOther);
    expect(agentState.get(checkpointedKey)).toEqual(beforeCheckpointed);
    expect(dispatcher.history(counterKey)).toEqual(beforeCounterHistory);
    expect(dispatcher.history(checkpointedKey)).toEqual(beforeCheckpointHistory);
    expect(dispatcher.checkpointDepth(checkpointedKey)).toBe(beforeDepth);
    expect(journal).toEqual(beforeJournal);
  });

  it('cuts to a checkpoint, appends replacement state, and supports a later ordinary undo', async () => {
    await dispatcher.dispatch(new ItemAdd({ item: 'before' }));
    await dispatcher.dispatch(new AnchorEvent({}));
    await dispatcher.dispatch(new ItemAdd({ item: 'removed' }));

    await dispatcher.dispatch(new UndoAppendEvent({ count: 1, item: 'replacement', anchor: true }));
    expect(agentState.get(checkpointedKey).items).toEqual(['before', 'replacement']);
    expect(dispatcher.checkpointDepth(checkpointedKey)).toBe(1);
    expect(journal.at(-1)).toMatchObject({ type: 'state.test.undo_append', item: 'replacement' });

    await dispatcher.dispatch(new UndoEvent({ count: 1 }));
    expect(agentState.get(checkpointedKey).items).toEqual(['before']);
    expect(dispatcher.checkpointDepth(checkpointedKey)).toBe(0);
  });

  it('cancels checkpointless replay at an event-loop yield and preserves caller cancellation', async () => {
    const records: WireRecord[] = Array.from({ length: 20_000 }, (_, time) => ({
      type: 'state.test.counter.add',
      by: 1,
      time,
    }));
    let recordsRead = 0;
    let cancellationDelivered = false;
    const controller = new AbortController();
    const cancellation = new Error('caller cancelled replay');
    const deliverCancellation = () => {
      cancellationDelivered = true;
      controller.abort(cancellation);
    };
    const wire = stubWireJournal(records);
    wire.readJournal = async function* (_options?: WireJournalReadOptions) {
      for (const record of records) {
        recordsRead++;
        if (recordsRead === 1) setImmediate(deliverCancellation);
        yield record;
      }
    };

    const replayHost = disposables.add(new TestInstantiationService());
    replayHost.set(IEventBus, new SyncDescriptor(EventBusService));
    replayHost.set(IAgentBlobService, noopBlob);
    replayHost.set(IWireService, wire);
    replayHost.set(IAgentStateService, new AgentStateService());
    replayHost.set(IEventDispatcher, new SyncDescriptor(EventDispatcherService));
    const replayed = replayHost.get(IEventDispatcher);
    const replayedState = replayHost.get(IAgentStateService);
    replayedState.contributeState(counterKey);

    await expect(withRestoreLifetime(
      { ownerManaged: true, signal: controller.signal },
      () => replayed.restore(),
    )).rejects.toBe(cancellation);
    expect(cancellationDelivered).toBe(true);
    expect(recordsRead).toBeGreaterThan(1);
    expect(recordsRead).toBeLessThan(records.length);
    expect(replayedState.get(counterKey).value).toBeGreaterThan(0);
  });

  it('yields during large silent replay while preserving compaction and undo behavior', async () => {
    agentState.contributeState(contextMemoryKey);
    agentState.contributeState(replayCustomUndoKey);
    agentState.contributeState(replayNonUndoKey);
    agentState.contributeState(replayInverseUndoKey);

    for (let index = 0; index < 4_000; index++) {
      await dispatcher.dispatch(new CounterAdd({ by: 1 }));
    }
    const contextMessage = (role: 'user' | 'assistant', text: string): ContextMessage => ({
      role,
      content: [{ type: 'text', text }],
      toolCalls: [],
      origin: { kind: role },
    } as ContextMessage);
    await dispatcher.dispatch(new ContextAppendMessage({ message: contextMessage('user', 'before clear') }));
    await dispatcher.dispatch(new ContextClear({}));
    await dispatcher.dispatch(new ContextAppendMessage({ message: contextMessage('user', 'before compaction') }));
    await dispatcher.dispatch(new ContextApplyCompaction({ summary: 'compacted summary', compactedCount: 1 }));
    await dispatcher.dispatch(new ContextAppendMessage({ message: contextMessage('user', 'after compaction') }));
    await dispatcher.dispatch(new ContextAppendMessage({ message: contextMessage('assistant', 'assistant continuation') }));
    expect(agentState.get(replayInverseUndoKey)).toEqual(['after compaction', 'assistant continuation']);
    await dispatcher.dispatch(new ContextUndo({ count: 1 }));
    expect(agentState.get(replayInverseUndoKey)).toEqual([]);

    const expected = {
      counter: structuredClone(agentState.get(counterKey)),
      other: structuredClone(agentState.get(otherKey)),
      context: structuredClone(agentState.get(contextMemoryKey)),
      customUndo: structuredClone(agentState.get(replayCustomUndoKey)),
      nonUndo: structuredClone(agentState.get(replayNonUndoKey)),
      inverseUndo: structuredClone(agentState.get(replayInverseUndoKey)),
    };
    const records = [...journal];
    const replayHost = disposables.add(new TestInstantiationService());
    replayHost.set(IEventBus, new SyncDescriptor(EventBusService));
    replayHost.set(IAgentBlobService, noopBlob);
    replayHost.set(IWireService, stubWireJournal(records));
    replayHost.set(IAgentStateService, new AgentStateService());
    replayHost.set(IEventDispatcher, new SyncDescriptor(EventDispatcherService));
    const replayed = replayHost.get(IEventDispatcher);
    const replayedState = replayHost.get(IAgentStateService);
    replayedState.contributeState(counterKey);
    replayedState.contributeState(otherKey);
    replayedState.contributeState(checkpointedKey);
    replayedState.contributeState(contextMemoryKey);
    replayedState.contributeState(replayCustomUndoKey);
    replayedState.contributeState(replayNonUndoKey);
    replayedState.contributeState(replayInverseUndoKey);

    let restoreFinished = false;
    let heartbeatDuringRestore = 0;
    let heartbeatActive = true;
    const heartbeat = (): void => {
      if (!restoreFinished) heartbeatDuringRestore++;
      if (heartbeatActive) setImmediate(heartbeat);
    };
    setImmediate(heartbeat);
    try {
      await replayed.restore();
      restoreFinished = true;
    } finally {
      heartbeatActive = false;
    }

    expect(heartbeatDuringRestore).toBeGreaterThan(0);
    expect({
      counter: replayedState.get(counterKey),
      other: replayedState.get(otherKey),
      context: replayedState.get(contextMemoryKey),
      customUndo: replayedState.get(replayCustomUndoKey),
      nonUndo: replayedState.get(replayNonUndoKey),
      inverseUndo: replayedState.get(replayInverseUndoKey),
    }).toEqual(expected);
    expect(replayed.history(replayCustomUndoKey)).toEqual([]);
    expect(replayed.history(replayNonUndoKey)).toEqual([]);
    expect(replayed.history(replayInverseUndoKey).length).toBeGreaterThan(0);
  });

  it('restores silently from the journal: folds run, nothing published or appended', async () => {
    await dispatcher.dispatch(new ItemAdd({ item: 'x' }));
    await dispatcher.dispatch(new AnchorEvent({}));
    await dispatcher.dispatch(new ItemAdd({ item: 'y' }));
    const records = [...journal];

    const seen: string[] = [];
    disposables.add(bus.subscribe((event) => seen.push(event.type)));

    const ix2 = disposables.add(new TestInstantiationService());
    ix2.set(IEventBus, new SyncDescriptor(EventBusService));
    ix2.set(IAgentBlobService, noopBlob);
    const replayJournal = [...records];
    ix2.set(IWireService, stubWireJournal(replayJournal));
    ix2.set(IAgentStateService, new AgentStateService());
    ix2.set(IEventDispatcher, new SyncDescriptor(EventDispatcherService));
    const replayed = ix2.get(IEventDispatcher);
    const replayedState = ix2.get(IAgentStateService);
    replayedState.contributeState(checkpointedKey);

    await replayed.restore();

    expect(replayedState.get(checkpointedKey).items).toEqual(['x', 'y']);
    expect(replayed.checkpointDepth(checkpointedKey)).toBe(1);
    expect(seen).toEqual([]);
    expect(replayJournal).toEqual(records);

    await replayed.dispatch(new UndoEvent({ count: 1 }));
    expect(replayedState.get(checkpointedKey).items).toEqual(['x']);
  });

  it('restores an exact durable checkpoint and falls back when the wire identity changes', async () => {
    const records: WireRecord[] = [
      { type: 'state.test.item.add', item: 'x', time: 1 },
      { type: 'state.test.anchor', time: 2 },
      { type: 'state.test.item.add', item: 'y', time: 3 },
      { type: 'context.append_message', message: { role: 'user', content: [{ type: 'text', text: 'Saved prompt' }], toolCalls: [], origin: { kind: 'user' } }, time: 4 },
    ];
    let identity = { size: 123, mtimeMs: 456, headHash: 'head-a' };
    let reads = 0;
    const wire: IWireService = {
      ...stubWireJournal(records),
      readJournal: async function* () {
        reads += 1;
        for (const record of records) yield record;
      },
      journalIdentity: async () => identity,
    };
    const documents = new Map<string, unknown>();
    let failSet = false;
    const docs = {
      _serviceBrand: undefined,
      get: async <T>(scope: string, key: string) => documents.get(`${scope}/${key}`) as T | undefined,
      set: async <T>(scope: string, key: string, value: T) => {
        if (failSet) throw new Error('checkpoint write interrupted');
        documents.set(`${scope}/${key}`, structuredClone(value));
      },
      update: async () => undefined,
      delete: async (scope: string, key: string) => { documents.delete(`${scope}/${key}`); },
      list: async () => [],
      watch: () => () => ({ dispose: () => {} }),
      acquire: () => ({ dispose: () => {} }),
    } as unknown as IAtomicDocumentStore;
    const scope = {
      _serviceBrand: undefined,
      agentId: 'main',
      agentScope: 'sessions/ws/s1/agents/main',
      parentAgentId: undefined,
      scope: (subKey?: string) =>
        subKey === undefined
          ? 'sessions/ws/s1/agents/main'
          : `sessions/ws/s1/agents/main/${subKey}`,
    } as unknown as IAgentScopeContext;
    const create = (): { dispatcher: IEventDispatcher; state: IAgentStateService } => {
      const host = disposables.add(new TestInstantiationService());
      host.set(IEventBus, new SyncDescriptor(EventBusService));
      host.set(IAgentBlobService, noopBlob);
      host.set(IWireService, wire);
      host.set(IAtomicDocumentStore, docs);
      host.set(IAgentScopeContext, scope);
      host.set(IAgentStateService, new AgentStateService());
      host.set(IEventDispatcher, new SyncDescriptor(EventDispatcherService));
      const restoredDispatcher = host.get(IEventDispatcher);
      const restoredState = host.get(IAgentStateService);
      restoredState.contributeState(checkpointedKey);
      restoredState.contributeState(contextMemoryKey);
      return { dispatcher: restoredDispatcher, state: restoredState };
    };

    const first = create();
    await first.dispatcher.restore();
    expect(reads).toBe(1);
    await expect(first.dispatcher.saveReplayCheckpoint?.()).resolves.toBe(true);
    const persisted = structuredClone(documents.get('sessions/ws/s1/agents/main/replay-checkpoints/engine-v1')) as { graph: ReplayCheckpointGraph };
    const payload = decodeReplayCheckpointGraph(persisted.graph) as { states: { name: string; value: unknown; meta: { history: PatchEntry[] } }[] };
    const savedContext = payload.states.find((state) => state.name === contextMemoryKey.name)!;
    savedContext.meta.history = [{ id: 1, eventType: 'context.append_message', patches: [{ op: 'replace', path: [], value: savedContext.value }], inversePatches: [{ op: 'replace', path: [], value: [] }] }];
    persisted.graph = encodeReplayCheckpointGraph(payload);
    documents.set('sessions/ws/s1/agents/main/replay-checkpoints/engine-v1', persisted);
    failSet = true;
    await first.dispatcher.dispatch(new PingEvent({}));
    await expect(first.dispatcher.saveReplayCheckpoint?.()).rejects.toThrow('replay checkpoint write failed: checkpoint write interrupted');
    expect(documents.get('sessions/ws/s1/agents/main/replay-checkpoints/engine-v1')).toEqual(persisted);
    failSet = false;

    const second = create();
    await second.dispatcher.restore();
    expect(reads).toBe(1);
    expect(second.state.get(checkpointedKey).items).toEqual(['x', 'y']);
    expect(second.dispatcher.checkpointDepth(checkpointedKey)).toBe(1);
    expect(second.state.get(contextMemoryKey)).toEqual(first.state.get(contextMemoryKey));
    expect(second.dispatcher.history(contextMemoryKey)[0]!.patches).toEqual([{ op: 'add', path: [0], value: second.state.get(contextMemoryKey)[0] }]);
    second.dispatcher.undo(contextMemoryKey, 1);
    expect(second.state.get(contextMemoryKey)).toEqual([]);

    identity = { size: 124, mtimeMs: 457, headHash: 'head-b' };
    const third = create();
    await third.dispatcher.restore();
    expect(reads).toBe(2);
    expect(third.state.get(checkpointedKey).items).toEqual(['x', 'y']);

    identity = { size: 123, mtimeMs: 456, headHash: 'head-a' };
    documents.set('sessions/ws/s1/agents/main/replay-checkpoints/engine-v1', { ...persisted as object, replayAbi: 0 });
    const upgraded = create();
    await upgraded.dispatcher.restore();
    expect(reads).toBe(3);
    expect(upgraded.state.get(checkpointedKey)).toEqual(second.state.get(checkpointedKey));
    expect(upgraded.dispatcher.checkpointDepth(checkpointedKey)).toBe(second.dispatcher.checkpointDepth(checkpointedKey));

    const stableIdentity = wire.journalIdentity!;
    wire.journalIdentity = async () => {
      await first.dispatcher.dispatch(new ItemAdd({ item: 'concurrent' }));
      return stableIdentity();
    };
    await expect(first.dispatcher.saveReplayCheckpoint?.()).resolves.toBe(false);
    expect(first.dispatcher.replayCheckpointSkipReason?.()).toBe('state_changed');
    wire.journalIdentity = stableIdentity;
    await expect(first.dispatcher.saveReplayCheckpoint?.()).resolves.toBe(true);
    expect(first.dispatcher.replayCheckpointSkipReason?.()).toBeUndefined();
  });

  it('binds checkpoints to the journal head hash across same-size rewrites and legacy envelopes', async () => {
    const records: WireRecord[] = [
      { type: 'state.test.item.add', item: 'x', time: 1 },
      { type: 'state.test.anchor', time: 2 },
      { type: 'state.test.item.add', item: 'y', time: 3 },
    ];
    let identity = { size: 500, mtimeMs: 800, headHash: 'head-a' };
    let reads = 0;
    const wire: IWireService = {
      ...stubWireJournal(records),
      readJournal: async function* () {
        reads += 1;
        for (const record of records) yield record;
      },
      journalIdentity: async () => identity,
    };
    const documents = new Map<string, unknown>();
    const docs = {
      _serviceBrand: undefined,
      get: async <T>(scope: string, key: string) => documents.get(`${scope}/${key}`) as T | undefined,
      set: async <T>(scope: string, key: string, value: T) => {
        documents.set(`${scope}/${key}`, structuredClone(value));
      },
      update: async () => undefined,
      delete: async (scope: string, key: string) => { documents.delete(`${scope}/${key}`); },
      list: async () => [],
      watch: () => () => ({ dispose: () => {} }),
      acquire: () => ({ dispose: () => {} }),
    } as unknown as IAtomicDocumentStore;
    const scope = {
      _serviceBrand: undefined,
      agentId: 'main',
      agentScope: 'sessions/ws/s1/agents/main',
      parentAgentId: undefined,
      scope: (subKey?: string) =>
        subKey === undefined
          ? 'sessions/ws/s1/agents/main'
          : `sessions/ws/s1/agents/main/${subKey}`,
    } as unknown as IAgentScopeContext;
    const create = (): { dispatcher: IEventDispatcher; state: IAgentStateService } => {
      const host = disposables.add(new TestInstantiationService());
      host.set(IEventBus, new SyncDescriptor(EventBusService));
      host.set(IAgentBlobService, noopBlob);
      host.set(IWireService, wire);
      host.set(IAtomicDocumentStore, docs);
      host.set(IAgentScopeContext, scope);
      host.set(IAgentStateService, new AgentStateService());
      host.set(IEventDispatcher, new SyncDescriptor(EventDispatcherService));
      const restoredDispatcher = host.get(IEventDispatcher);
      const restoredState = host.get(IAgentStateService);
      restoredState.contributeState(checkpointedKey);
      return { dispatcher: restoredDispatcher, state: restoredState };
    };

    const first = create();
    await first.dispatcher.restore();
    expect(reads).toBe(1);
    await expect(first.dispatcher.saveReplayCheckpoint?.()).resolves.toBe(true);

    const second = create();
    await second.dispatcher.restore();
    expect(reads).toBe(1);
    expect(second.state.get(checkpointedKey).items).toEqual(['x', 'y']);
    expect(second.dispatcher.checkpointDepth(checkpointedKey)).toBe(1);

    identity = { size: 500, mtimeMs: 800, headHash: 'head-b' };
    const third = create();
    await third.dispatcher.restore();
    expect(reads).toBe(2);
    expect(third.state.get(checkpointedKey).items).toEqual(['x', 'y']);
    expect(third.dispatcher.checkpointDepth(checkpointedKey)).toBe(1);

    const legacy = structuredClone(
      documents.get('sessions/ws/s1/agents/main/replay-checkpoints/engine-v1'),
    ) as { wire: { headHash?: string } };
    delete legacy.wire.headHash;
    documents.set('sessions/ws/s1/agents/main/replay-checkpoints/engine-v1', legacy);
    const fourth = create();
    await fourth.dispatcher.restore();
    expect(reads).toBe(3);
    expect(fourth.state.get(checkpointedKey).items).toEqual(['x', 'y']);
    expect(fourth.dispatcher.checkpointDepth(checkpointedKey)).toBe(1);
  });

  it('skips unknown and malformed records during restore and reports them', async () => {
    const errors: unknown[] = [];
    setUnexpectedErrorHandler((error) => errors.push(error));
    try {
      const ix2 = disposables.add(new TestInstantiationService());
      ix2.set(IEventBus, new SyncDescriptor(EventBusService));
      ix2.set(IAgentBlobService, noopBlob);
      ix2.set(
        IWireService,
        stubWireJournal([
          { type: 'state.test.unknown', value: 1, time: 1 },
          { type: 'state.test.item.add', item: 42, time: 2 },
          { type: 'state.test.item.add', item: 'ok', time: 3 },
        ]),
      );
      ix2.set(IAgentStateService, new AgentStateService());
      ix2.set(IEventDispatcher, new SyncDescriptor(EventDispatcherService));
      const replayed = ix2.get(IEventDispatcher);
      const replayedState = ix2.get(IAgentStateService);
      replayedState.contributeState(checkpointedKey);

      await replayed.restore();

      expect(replayedState.get(checkpointedKey).items).toEqual(['ok']);
      expect(errors).toHaveLength(2);
    } finally {
      resetUnexpectedErrorHandler();
    }
  });

  it('serializes durable events to the flat record shape and parses them back with record time', async () => {
    const event = new CounterAdd({ by: 7 });
    expect(event.serialize()).toEqual({
      type: 'state.test.counter.add',
      by: 7,
      time: event.time,
    });

    const parsed = event2FromRecord(CounterAdd, {
      type: 'state.test.counter.add',
      by: 9,
      extra: 'stripped',
      time: 1234,
    });
    expect(parsed).toBeInstanceOf(CounterAdd);
    expect(parsed!.time).toBe(1234);
    expect((parsed as CounterAdd).by).toBe(9);
    expect(event2FromRecord(CounterAdd, { type: 'state.test.counter.add', by: 'nan' })).toBeUndefined();
  });

  it('freezes committed state against mutation', async () => {
    await dispatcher.dispatch(new CounterAdd({ by: 1 }));
    const state = agentState.get(counterKey);
    expect(Object.isFrozen(state)).toBe(true);
    expect(() => {
      (state as { value: number }).value = 5;
    }).toThrow();
  });

  it('rolls back every registry and fold index change when a late contribution fails', async () => {
    await dispatcher.restore();
    const lateKey = defineState('state.test.late', () => 0)
      .replayable({ schema: z.number() })
      .on(CounterAdd, (state, event) => state + event.by);

    expect(() => agentState.contributeState(lateKey)).toThrow(BugIndicatingError);
    expect(agentState.has(lateKey)).toBe(false);
    expect(agentState.replayableKeys()).not.toContain(lateKey);
    await expect(dispatcher.dispatch(new CounterAdd({ by: 2 }))).resolves.toBeUndefined();
    expect(agentState.get(counterKey).value).toBe(2);
  });

  it('rolls back a replayable contribution while restore is running', async () => {
    const restore = dispatcher.restore();
    const lateKey = defineState('state.test.late.mid', () => 0)
      .replayable({ schema: z.number() })
      .on(CounterAdd, (state, event) => state + event.by);

    expect(() => agentState.contributeState(lateKey)).toThrow(BugIndicatingError);
    expect(agentState.has(lateKey)).toBe(false);
    expect(agentState.replayableKeys()).not.toContain(lateKey);
    await restore;
    await expect(dispatcher.dispatch(new CounterAdd({ by: 2 }))).resolves.toBeUndefined();
  });

  it('withdraws a disposed replayable contribution from dispatcher folds and history', async () => {
    const removableKey = defineState('state.test.removable', () => 0)
      .replayable({ schema: z.number() })
      .undoable()
      .on(CounterAdd, (state, event) => state + event.by);
    const contribution = agentState.contributeState(removableKey);
    await dispatcher.restore();

    await dispatcher.dispatch(new CounterAdd({ by: 2 }));
    expect(agentState.get(removableKey)).toBe(2);
    expect(dispatcher.history(removableKey)).toHaveLength(1);

    await contribution.dispose();

    expect(agentState.has(removableKey)).toBe(false);
    expect(agentState.replayableKeys()).not.toContain(removableKey);
    expect(dispatcher.history(removableKey)).toEqual([]);
    await expect(dispatcher.dispatch(new CounterAdd({ by: 3 }))).resolves.toBeUndefined();
    expect(agentState.get(counterKey).value).toBe(5);
  });

  it('omits non-undoable histories from persisted checkpoints while preserving conversation undo across restore', async () => {
    const sharedBlob = 's'.repeat(4096);
    interface SnapshotState {
      readonly revision: number;
      readonly shared: string;
      readonly constructor?: string;
    }
    const snapshotKey = defineState('state.test.snapshot', (): SnapshotState => ({
      revision: 0,
      shared: sharedBlob,
      constructor: 'initial',
    }))
      .replayable({ schema: z.custom<SnapshotState>() })
      .on(CounterAdd, (prev, event) => ({
        revision: prev.revision + event.by,
        shared: prev.shared,
        constructor: `rev-${prev.revision + event.by}`,
      }));
    const undoableTodoKey = defineState('state.test.undoable_todo', (): { readonly items: string[] } => ({ items: [] }))
      .replayable({ schema: z.custom<{ readonly items: string[] }>() })
      .undoable()
      .on(ItemAdd, (draft, event) => {
        draft.items.push(event.item);
      });

    const documents = new Map<string, unknown>();
    const docs = {
      _serviceBrand: undefined,
      get: async <T>(scope: string, key: string) => documents.get(`${scope}/${key}`) as T | undefined,
      set: async <T>(scope: string, key: string, value: T) => {
        documents.set(`${scope}/${key}`, structuredClone(value));
      },
      update: async () => undefined,
      delete: async () => {},
      list: async () => [],
      watch: () => () => ({ dispose: () => {} }),
      acquire: () => ({ dispose: () => {} }),
    } as unknown as IAtomicDocumentStore;
    const scope = {
      _serviceBrand: undefined,
      agentId: 'main',
      agentScope: 'sessions/ws/s1/agents/main',
      parentAgentId: undefined,
      scope: (subKey?: string) =>
        subKey === undefined ? 'sessions/ws/s1/agents/main' : `sessions/ws/s1/agents/main/${subKey}`,
    } as unknown as IAgentScopeContext;
    const wire: IWireService = {
      ...stubWireJournal([]),
      journalIdentity: async () => ({ size: 64, mtimeMs: 100, headHash: 'head-snap', storeGeneration: 'gen-1' }),
      journalSha256: async () => 'a'.repeat(64),
    };
    const createHost = () => {
      const host = disposables.add(new TestInstantiationService());
      host.set(IEventBus, new SyncDescriptor(EventBusService));
      host.set(IAgentBlobService, noopBlob);
      host.set(IWireService, wire);
      host.set(IAtomicDocumentStore, docs);
      host.set(IAgentScopeContext, scope);
      host.set(IAgentStateService, new AgentStateService());
      host.set(IEventDispatcher, new SyncDescriptor(EventDispatcherService));
      const d = host.get(IEventDispatcher);
      const s = host.get(IAgentStateService);
      s.contributeState(snapshotKey);
      s.contributeState(undoableTodoKey);
      s.contributeState(contextMemoryKey);
      return { dispatcher: d, state: s };
    };

    const first = createHost();
    await first.dispatcher.restore();
    await first.dispatcher.dispatch(new CounterAdd({ by: 5 }));
    expect(first.dispatcher.history(snapshotKey)).toEqual([]);
    expect(first.state.get(snapshotKey).constructor).toBe('rev-5');
    await first.dispatcher.dispatch(new ItemAdd({ item: 'before-anchor' }));
    await first.dispatcher.dispatch(new ContextAppendMessage({
      message: { role: 'user', content: [{ type: 'text', text: 'User turn 1' }], toolCalls: [], origin: { kind: 'user' } },
    }));
    await first.dispatcher.dispatch(new ItemAdd({ item: 'after-anchor' }));
    await expect(first.dispatcher.saveReplayCheckpoint?.()).resolves.toBe(true);

    const saved = documents.get('sessions/ws/s1/agents/main/replay-checkpoints/engine-v1') as { graph: ReplayCheckpointGraph };
    const decoded = decodeReplayCheckpointGraph(saved.graph) as { states: { name: string; meta: { history: PatchEntry[]; nextPatchId: number } }[] };
    expect(decoded.states.find((entry) => entry.name === snapshotKey.name)?.meta).toEqual({
      history: [],
      checkpoints: [],
      nextPatchId: 1,
    });
    expect(decoded.states.find((entry) => entry.name === undoableTodoKey.name)?.meta.history.length).toBeGreaterThan(0);

    const second = createHost();
    await second.dispatcher.restore();
    expect(second.state.get(snapshotKey).revision).toBe(5);
    expect(second.state.get(undoableTodoKey).items).toEqual(['before-anchor', 'after-anchor']);
    expect(second.dispatcher.checkpointDepth(undoableTodoKey)).toBe(1);
    await second.dispatcher.dispatch(new ContextUndo({ count: 1 }));
    expect(second.state.get(undoableTodoKey).items).toEqual(['before-anchor']);
    expect(second.dispatcher.checkpointDepth(undoableTodoKey)).toBe(0);
    expect(second.state.get(contextMemoryKey)).toEqual([]);
  });

  it('persists incremental replay checkpoints during large journal replay so an aborted restore resumes from the checkpoint offset', async () => {
    const counterKey = defineState<CounterState>('state.test.incremental_counter', () => ({ value: 0 }))
      .replayable({ schema: z.custom<CounterState>() })
      .on(CounterAdd, (draft, event) => {
        draft.value += event.by;
      });
    const documents = new Map<string, unknown>();
    const docs = {
      _serviceBrand: undefined,
      get: async <T>(scopeKey: string, key: string) => documents.get(`${scopeKey}/${key}`) as T | undefined,
      set: async <T>(scopeKey: string, key: string, value: T) => {
        documents.set(`${scopeKey}/${key}`, structuredClone(value));
      },
      update: async () => undefined,
      delete: async () => {},
      list: async () => [],
      watch: () => () => ({ dispose: () => {} }),
      acquire: () => ({ dispose: () => {} }),
    } as unknown as IAtomicDocumentStore;
    const scope = {
      _serviceBrand: undefined,
      agentId: 'main',
      agentScope: 'sessions/ws/s-inc/agents/main',
      parentAgentId: undefined,
      scope: (subKey?: string) =>
        subKey === undefined ? 'sessions/ws/s-inc/agents/main' : `sessions/ws/s-inc/agents/main/${subKey}`,
    } as unknown as IAgentScopeContext;

    const stepSize = Math.ceil(REPLAY_INCREMENTAL_CHECKPOINT_BYTES / 2) + 1024;
    const totalRecords = 6;
    const totalBytes = totalRecords * stepSize;
    const readStarts: Array<number | undefined> = [];
    const shaOf = (tag: number): string => tag.toString(16).padStart(64, '0');

    const createRig = (abortController?: AbortController, abortAtIndex?: number) => {
      const wire: IWireService = {
        _serviceBrand: undefined,
        seal: async () => {},
        appendRecord: () => {},
        flush: async () => {},
        journalIdentity: async () => ({
          size: totalBytes,
          mtimeMs: 500,
          headHash: shaOf(1),
          storeGeneration: 'gen-inc-1',
        }),
        journalSha256: async (maxBytes?: number) => shaOf(maxBytes ?? totalBytes),
        journalBoundarySha256: async (byteOffset: number) => shaOf(byteOffset),
        readJournal: async function* (options?: WireJournalReadOptions) {
          readStarts.push(options?.startByte);
          const startIdx =
            options?.startByte === undefined ? 0 : Math.floor(options.startByte / stepSize);
          for (let idx = startIdx; idx < totalRecords; idx++) {
            const endOffset = (idx + 1) * stepSize;
            options?.onProgress?.({ byteOffset: endOffset, canCheckpoint: true });
            yield { type: CounterAdd.type, by: idx + 1, time: idx + 1 };
            if (abortAtIndex !== undefined && idx === abortAtIndex) {
              await new Promise((resolve) => setTimeout(resolve, 40));
              abortController?.abort(new DOMException('restore deadline', 'TimeoutError'));
              options?.signal?.throwIfAborted();
            }
          }
        },
      };
      const host = disposables.add(new TestInstantiationService());
      host.set(IEventBus, new SyncDescriptor(EventBusService));
      host.set(IAgentBlobService, noopBlob);
      host.set(IWireService, wire);
      host.set(IAtomicDocumentStore, docs);
      host.set(IAgentScopeContext, scope);
      host.set(IAgentStateService, new AgentStateService());
      host.set(IEventDispatcher, new SyncDescriptor(EventDispatcherService));
      const dispatcher = host.get(IEventDispatcher);
      const state = host.get(IAgentStateService);
      state.contributeState(counterKey);
      return { host, dispatcher, state };
    };

    const firstAbort = new AbortController();
    const first = createRig(firstAbort, 2);
    await expect(
      withRestoreLifetime({ ownerManaged: false, signal: firstAbort.signal }, () => first.dispatcher.restore()),
    ).rejects.toThrow();
    await first.host.dispose();

    const savedAfterAbort = documents.get('sessions/ws/s-inc/agents/main/replay-checkpoints/engine-v1') as
      | { wire: { size: number; boundarySha256?: string } }
      | undefined;
    expect(savedAfterAbort).toBeDefined();
    expect(savedAfterAbort!.wire.size).toBeGreaterThanOrEqual(REPLAY_INCREMENTAL_CHECKPOINT_BYTES);
    expect(savedAfterAbort!.wire.size).toBeLessThan(totalBytes);
    expect(savedAfterAbort!.wire.boundarySha256).toBe(shaOf(savedAfterAbort!.wire.size));

    const second = createRig();
    await second.dispatcher.restore();
    expect(readStarts).toEqual([undefined, savedAfterAbort!.wire.size]);
    expect(second.state.get(counterKey).value).toBe(21);
  });

  it('guards fire-and-forget dispatch against unhandledRejection when transcript epoch is sealed while preserving awaited rejections', async () => {
    const unexpected: unknown[] = [];
    setUnexpectedErrorHandler((err) => {
      unexpected.push(err);
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const sealedWire: IWireService = {
        _serviceBrand: undefined,
        seal: async () => {},
        appendRecord: () => {
          throw new Error('Transcript epoch has been sealed');
        },
        flush: async () => {},
        readJournal: async function* () {},
      };
      const host = disposables.add(new TestInstantiationService());
      host.set(IEventBus, new SyncDescriptor(EventBusService));
      host.set(IAgentBlobService, noopBlob);
      host.set(IWireService, sealedWire);
      host.set(IAgentStateService, new AgentStateService());
      host.set(IEventDispatcher, new SyncDescriptor(EventDispatcherService));
      const dispatcher = host.get(IEventDispatcher);
      const state = host.get(IAgentStateService);
      state.contributeState(counterKey);

      void dispatcher.dispatch(new CounterAdd({ by: 1 }));
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
      expect(unexpected).toHaveLength(1);
      expect((unexpected[0] as Error).message).toBe('Transcript epoch has been sealed');

      await expect(dispatcher.dispatch(new CounterAdd({ by: 2 }))).rejects.toThrow(
        'Transcript epoch has been sealed',
      );
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      resetUnexpectedErrorHandler();
    }
  });

  it('skips checkpoint and journal replay when verifyFreshJournal proves an empty new wire and still runs restore hooks', async () => {
    let readJournalCalls = 0;
    let docReadCalls = 0;
    const freshWire: IWireService = {
      _serviceBrand: undefined,
      seal: async () => {},
      verifyFreshJournal: async () => () => true,
      appendRecord: () => {},
      flush: async () => {},
      readJournal: async function* () {
        readJournalCalls += 1;
        yield* [];
      },
    };
    const docs = {
      _serviceBrand: undefined,
      get: async () => {
        docReadCalls += 1;
        return undefined;
      },
      set: async () => {},
      update: async () => undefined,
      delete: async () => {},
      list: async () => [],
      watch: () => () => ({ dispose: () => {} }),
      acquire: () => ({ dispose: () => {} }),
    } as unknown as IAtomicDocumentStore;
    const scope = {
      _serviceBrand: undefined,
      agentId: 'main',
      agentScope: 'sessions/ws/s-fresh/agents/main',
      parentAgentId: undefined,
      scope: (subKey?: string) => (subKey ? `sessions/ws/s-fresh/agents/main/${subKey}` : 'sessions/ws/s-fresh/agents/main'),
    } as unknown as IAgentScopeContext;
    const host = disposables.add(new TestInstantiationService());
    host.set(IEventBus, new SyncDescriptor(EventBusService));
    host.set(IAgentBlobService, noopBlob);
    host.set(IWireService, freshWire);
    host.set(IAtomicDocumentStore, docs);
    host.set(IAgentScopeContext, scope);
    host.set(IAgentStateService, new AgentStateService());
    host.set(IEventDispatcher, new SyncDescriptor(EventDispatcherService));
    const dispatcher = host.get(IEventDispatcher);
    const state = host.get(IAgentStateService);
    state.contributeState(counterKey);

    let restored = 0;
    dispatcher.hooks.onDidRestore.register('test', async (_context, next) => {
      restored += 1;
      await next();
    });

    await dispatcher.restore();
    expect(readJournalCalls).toBe(0);
    expect(docReadCalls).toBe(0);
    expect(restored).toBe(1);
    expect(state.get(counterKey).value).toBe(0);
  });

  it('falls back to journal replay when verifyFreshJournal invalidates before replay starts', async () => {
    let readJournalCalls = 0;
    const invalidatedWire: IWireService = {
      _serviceBrand: undefined,
      seal: async () => {},
      verifyFreshJournal: async () => () => false,
      appendRecord: () => {},
      flush: async () => {},
      readJournal: async function* () {
        readJournalCalls += 1;
        yield { type: 'state.test.counter.add', by: 5 } as never;
      },
    };
    const host = disposables.add(new TestInstantiationService());
    host.set(IEventBus, new SyncDescriptor(EventBusService));
    host.set(IAgentBlobService, noopBlob);
    host.set(IWireService, invalidatedWire);
    host.set(IAgentStateService, new AgentStateService());
    host.set(IEventDispatcher, new SyncDescriptor(EventDispatcherService));
    const dispatcher = host.get(IEventDispatcher);
    const state = host.get(IAgentStateService);
    state.contributeState(counterKey);

    await dispatcher.restore();
    expect(readJournalCalls).toBe(1);
    expect(state.get(counterKey).value).toBe(5);
  });
});
