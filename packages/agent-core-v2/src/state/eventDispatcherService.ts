import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { applyPatches, produce, produceWithPatches } from 'immer';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';

import { BugIndicatingError } from '#/_base/errors/errors';
import { ref, type LiveRef } from '#/_base/di/instantiation';
import { onUnexpectedError } from '#/_base/errors/unexpectedError';
import { Service } from '#/_base/di/service';
import { ILogService } from '#/_base/log/log';
import { restoreSignal, throwIfRestoreAborted, timeRestorePhase } from '#/session/agentLifecycle/restoreTiming';
import { type CollectionView } from '#/_base/di/collection';
import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { CheckpointBlobMissingError, IAgentBlobService } from '#/agent/blob/agentBlobService';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IAgentStateService } from '#/agent/state/agentState';
import { IPluginStateRegistryService, type PluginCheckpointInterpretationEntry } from '#/agent/pluginState/pluginState';
import { PluginStateError } from '#/agent/pluginState/pluginStateErrors';
import { pluginStateKeys, pluginEntryIsCurrent } from '#/agent/pluginState/pluginStateKeys';
import { event2FromRecord, type Event2, type Event2Class } from '#/app/event/event2';
import { IEventBus } from '#/app/event/eventBus';
import type { ContentPart } from '#/kosong/contract/message';
import { OrderedHookSlot } from '#/hooks';
import { readLogicalBytes } from '#/persistence/coldSegmentLog';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { IFileSystemStorageService } from '#/persistence/interface/storage';
import {
  cleanupColdCheckpointArchives,
  readArchivedReplayCheckpointEnvelope,
} from '#/session/replayCheckpointArchive';
import {
  IWireService,
  JOURNAL_BOUNDARY_HASH_BYTES,
  JOURNAL_HEAD_HASH_BYTES,
  JournalTailUnreadableError,
  type WireJournalIdentity,
  type WireJournalProgress,
} from '#/wire/wire';
import { WireError, WireErrors } from '#/wire/errors';
import { AGENT_WIRE_RECORD_KEY, type PartsTransformer } from '#/wire/record';

import { IEventDispatcher } from './eventDispatcher';
import { StateError, StateErrors } from './errors';
import {
  REPLAY_ABI_VERSION,
  decodeReplayCheckpointGraphAsync,
  encodeReplayCheckpointGraphAsync,
  matchesPluginCheckpointInterpretation,
  type ReplayCheckpointGraph,
  type ReplayCheckpointWire,
} from './replayCheckpointCodec';
import {
  conversationAppendIsAnchor,
  conversationUndoDepth,
  keepsUndoCheckpoints,
  type FoldContext,
  type PatchEntry,
  type ReplayCheckpointMigrationContext,
  type ReplayCheckpointUpgradeContext,
  type ReplayableStateKey,
} from './state';
import {
  EventStateContribution,
  foldEventStateContributions,
  type EventStateContributionRecord,
  type FoldedEventStateRegistry,
} from './stateContribution';

const MAX_DRAIN = 100;
const HISTORY_TAIL = 500;
const REPLAY_CHECKPOINT_SCOPE = 'replay-checkpoints';
const REPLAY_CHECKPOINT_KEY = 'engine-v1';
export const REPLAY_CHECKPOINT_GROWTH_BYTES = 8 * 1024 * 1024;
export const REPLAY_INCREMENTAL_CHECKPOINT_BYTES = 256 * 1024 * 1024;
export const REPLAY_INCREMENTAL_CHECKPOINT_INTERVAL_MS = 8_000;
const REPLAY_CHECKPOINT_GROWTH_DELAY_MS = 1_000;
const REPLAY_YIELD_MIN_MS = 8;
const REPLAY_YIELD_MAX_MS = 24;
export { REPLAY_ABI_VERSION, type ReplayCheckpointWire };

/** Source-session hint allowing a forked agent's dispatcher to seed from its parent's verified checkpoint and replay only the post-checkpoint tail. */
export interface ForkCheckpointSource {
  readonly sourceSessionId: string;
  readonly sourceAgentWire?: (agentId: string) => IWireService | undefined;
}

const ownFoldTypesCache = new WeakMap<ReplayableStateKey<any>, ReadonlySet<string>>();

function hasDomainFoldForEventType(key: ReplayableStateKey<any>, eventType: string): boolean {
  let types = ownFoldTypesCache.get(key);
  if (types === undefined) {
    const set = new Set<string>();
    for (const cls of key.replayable.folds.keys()) {
      set.add(cls.type);
    }
    types = set;
    ownFoldTypesCache.set(key, types);
  }
  return types.has(eventType);
}

const forkCheckpointSourceStorage = new AsyncLocalStorage<ForkCheckpointSource>();

/** Runs `fn` with a fork checkpoint source hint visible to `EventDispatcherService.restore`. */
export function withForkCheckpointSource<T>(
  source: ForkCheckpointSource,
  fn: () => T,
): T {
  return forkCheckpointSourceStorage.run(source, fn);
}

/** Finite diagnostic reason reported on `checkpoint_restore` phase logs. */
export type ReplayCheckpointRestoreReason =
  | 'unavailable'
  | 'not_found'
  | 'abi_mismatch'
  | 'plugin_mismatch'
  | 'key_mismatch'
  | 'generation_mismatch'
  | 'boundary_mismatch'
  | 'decode_failed'
  | 'tail_failed'
  | 'exact_hit'
  | 'tail_hit';

type ReplayCheckpointRestoreOutcome =
  | {
      readonly hit: true;
      readonly reason: 'exact_hit' | 'tail_hit';
      readonly offset: number;
      readonly tailBytes: number;
      readonly tailByte?: number;
      readonly upgraded: boolean;
      readonly wire: WireJournalIdentity;
    }
  | {
      readonly hit: false;
      readonly reason: Exclude<ReplayCheckpointRestoreReason, 'exact_hit' | 'tail_hit' | 'tail_failed'>;
      readonly offset: number;
      readonly tailBytes?: number;
    };

interface ReplayJournalStats {
  readonly records: number;
  readonly midSaveMs: number;
  readonly lastCheckpointedByte: number;
  readonly logicalSize?: number;
}

export interface ReplayCheckpointEnvelope {
  readonly format: 1;
  readonly replayAbi: number;
  readonly wire: ReplayCheckpointWire;
  readonly stateNames: readonly string[];
  readonly pluginInterpretation?: readonly PluginCheckpointInterpretationEntry[];
  readonly graph: ReplayCheckpointGraph;
}

interface ReplayCheckpointPayload {
  readonly states: readonly {
    readonly name: string;
    readonly value: unknown;
    readonly meta: StateMeta;
  }[];
}

export class CycleError extends StateError {
  constructor(readonly depth: number, readonly eventTypes: readonly string[]) {
    super(
      StateErrors.codes.STATE_CYCLE,
      `Event dispatch cascade exceeded MAX_DRAIN (${depth}); possible event cycle`,
      { details: { depth, eventTypes: eventTypes.slice(0, 20) } },
    );
    this.name = 'CycleError';
  }
}

interface StateMeta {
  history: PatchEntry[];
  checkpoints: number[];
  nextPatchId: number;
}

interface QueuedEvent {
  readonly event: Event2<any>;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
}

interface PreparedFold {
  readonly key: ReplayableStateKey<any>;
  readonly meta: StateMeta;
  readonly ctx: FoldContextImpl;
  readonly next: any;
  readonly patches: PatchEntry['patches'];
  readonly inversePatches: PatchEntry['inversePatches'];
}

type RestorePhase = 'new' | 'restoring' | 'ready' | 'failed';

class FoldContextImpl implements FoldContext {
  pendingCheckpoint = false;
  pendingClear = false;
  pendingUndo: number | undefined;

  constructor(
    private readonly owner: EventDispatcherService,
    readonly silent: boolean,
    readonly pluginStateRegistry?: IPluginStateRegistryService,
    readonly conversationAppendAnchor?: boolean,
  ) {}

  checkpoint(): void {
    this.pendingCheckpoint = true;
  }

  clearCheckpoints(): void {
    this.pendingClear = true;
  }

  afterUndo: ((state: any) => any) | undefined;

  undoToCheckpoint(count: number, afterUndo?: (state: any) => any): void {
    this.pendingUndo = count;
    this.afterUndo = afterUndo;
  }

  emit(event: Event2<any>): void {
    if (this.silent) return;
    this.owner.enqueue(event);
  }
}

export class EventDispatcherService extends Service implements IEventDispatcher {
  declare readonly _serviceBrand: undefined;

  readonly hooks: IEventDispatcher['hooks'] = {
    onDidRestore: new OrderedHookSlot(),
  };

  private readonly metas = new Map<ReplayableStateKey<any>, StateMeta>();
  private folded: FoldedEventStateRegistry;

  private restorePhase: RestorePhase = 'new';
  private runningRestoreHooks = false;
  private checkpointSave: Promise<boolean> | undefined;
  incrementalCheckpointBytes = REPLAY_INCREMENTAL_CHECKPOINT_BYTES;
  private savedCheckpoint: { readonly revision: number; readonly wire: ReplayCheckpointEnvelope['wire'] } | undefined;
  private growthCheckpointTimer: ReturnType<typeof setTimeout> | undefined;
  private growthCheckpointBaseline = 0;
  private uncoveredTailBaselineBytes = 0;
  private lastCheckpointedLogicalOffset = 0;
  private growthCheckpointDelay = REPLAY_CHECKPOINT_GROWTH_DELAY_MS;
  private checkpointGeneration = 0;
  private disposed = false;
  private dispatching = false;
  private queue: QueuedEvent[] = [];
  private drainDepth = 0;
  private liveRevision = 0;
  private readonly deferredObservable = new Set<Event2<any>>();
  private readonly durableInFlight = new Map<Event2<any>, Promise<void>>();
  private readonly durableDispatchFailures = new WeakMap<Event2<any>, { readonly error: unknown }>();

  constructor(
    @IWireService private readonly wire: IWireService,
    @IEventBus private readonly eventBus: IEventBus,
    @IAgentBlobService private readonly blobService: IAgentBlobService,
    @IAgentStateService private readonly agentState: IAgentStateService,
    @EventStateContribution view: CollectionView<EventStateContributionRecord>,
    @ref(IAtomicDocumentStore) private readonly docs: LiveRef<IAtomicDocumentStore>,
    @ref(IAgentScopeContext) private readonly scope: LiveRef<IAgentScopeContext>,
    @ref(ILogService) private readonly log: LiveRef<ILogService>,
    @ref(IPluginStateRegistryService) private readonly pluginStates: LiveRef<IPluginStateRegistryService>,
    @ref(IFileSystemStorageService) private readonly storage?: LiveRef<IFileSystemStorageService>,
  ) {
    super();
    this.folded = this.foldContributions(view);
    this._register(
      view.onDidChange(() => {
        this.folded = this.foldContributions(view);
      }),
    );
    this._register(
      this.agentState.onDidContributeReplayable((key) => {
        if (this.restorePhase !== 'new') {
          throw new BugIndicatingError(
            `Replayable state '${key.name}' contributed while the event dispatcher is in phase '${this.restorePhase}'; replayable state owners must contribute before restore`,
          );
        }
        this.folded = this.foldContributions(view);
      }),
    );
    this._register(
      this.agentState.onDidWithdrawReplayable((key) => {
        this.metas.delete(key);
        this.liveRevision += 1;
        this.folded = this.foldContributions(view);
      }),
    );
    this._register(this.wire.onDidAppendBytes?.((appendedBytes) => {
      this.noteJournalGrowth(appendedBytes);
    }) ?? { dispose: () => {} });
    this._register({
      dispose: async () => {
        this.disposed = true;
        this.checkpointGeneration += 1;
        if (this.growthCheckpointTimer !== undefined) clearTimeout(this.growthCheckpointTimer);
        this.growthCheckpointTimer = undefined;
        await Promise.allSettled([this.checkpointSave]);
      },
    });
  }

  private foldContributions(
    view: CollectionView<EventStateContributionRecord>,
  ): FoldedEventStateRegistry {
    return foldEventStateContributions(view.items, this.agentState.replayableKeys());
  }

  history<S>(key: ReplayableStateKey<S>): readonly PatchEntry[] {
    return this.ensureMeta(key).history;
  }

  checkpointDepth(key: ReplayableStateKey<any>): number {
    const meta = this.metas.get(key);
    return meta?.checkpoints.length ?? 0;
  }

  undo<S>(key: ReplayableStateKey<S>, patchId: number): void {
    const meta = this.ensureMeta(key);
    const head = meta.history.at(-1);
    if (head === undefined || patchId > head.id || patchId <= 0) {
      throw new BugIndicatingError(
        `undo patch id ${patchId} is outside the retained history of state '${key.name}'`,
      );
    }
    const firstRetained = meta.history[0]!.id;
    if (patchId < firstRetained) {
      throw new BugIndicatingError(
        `undo patch id ${patchId} has been trimmed from the history of state '${key.name}'`,
      );
    }
    this.rollback(key, meta, patchId - 1);
    meta.checkpoints = meta.checkpoints.filter((id) => id < patchId);
    this.liveRevision += 1;
  }

  dispatchDurably(event: Event2<any>): Promise<void> {
    const current = this.durableInFlight.get(event);
    if (current !== undefined) return current;
    const pending = this.commitDurably(event).finally(() => { this.durableInFlight.delete(event); });
    this.durableInFlight.set(event, pending);
    return pending;
  }

  private async commitDurably(event: Event2<any>): Promise<void> {
    const failure = this.durableDispatchFailures.get(event);
    if (failure !== undefined) throw failure.error;
    if (!this.deferredObservable.has(event)) {
      this.deferredObservable.add(event);
      try { await this.dispatchInternal(event, true); }
      catch (error) {
        this.deferredObservable.delete(event);
        this.durableDispatchFailures.set(event, { error });
        throw error;
      }
    }
    try {
      await this.flush();
    } catch {
      await this.flush();
    }
    this.deferredObservable.delete(event);
    if ((event.constructor as Event2Class).observable) this.eventBus.publish(event);
  }

  dispatch(event: Event2<any>): Promise<void> {
    return this.dispatchInternal(event, false);
  }

  private attachUnhandledGuard(promise: Promise<void>, callerHandlesRejection: boolean): Promise<void> {
    if (!callerHandlesRejection) {
      promise.catch((error: unknown) => {
        if (!this.disposed) onUnexpectedError(error);
      });
    }
    return promise;
  }

  private dispatchInternal(event: Event2<any>, callerHandlesRejection: boolean): Promise<void> {
    if (this.dispatching) {
      return this.attachUnhandledGuard(
        new Promise<void>((resolve, reject) => {
          this.queue.push({ event, resolve, reject });
        }),
        callerHandlesRejection,
      );
    }
    this.dispatching = true;
    try {
      this.runDispatch(event);
      while (this.queue.length > 0) {
        if (++this.drainDepth > MAX_DRAIN) {
          throw new CycleError(
            this.drainDepth,
            this.queue.map((entry) => entry.event.type),
          );
        }
        const entry = this.queue.shift()!;
        try {
          this.runDispatch(entry.event);
          entry.resolve();
        } catch (error) {
          entry.reject(error);
          throw error;
        }
      }
      return Promise.resolve();
    } catch (error) {
      for (const entry of this.queue.splice(0)) {
        entry.reject(error);
      }
      return this.attachUnhandledGuard(Promise.reject(error), callerHandlesRejection);
    } finally {
      this.queue.length = 0;
      this.dispatching = false;
      this.drainDepth = 0;
    }
  }

  enqueue(event: Event2<any>): void {
    this.queue.push({
      event,
      resolve: () => {},
      reject: () => {},
    });
  }

  private runDispatch(event: Event2<any>): void {
    this.executeEvent(event, false);
  }

  private executeEvent(event: Event2<any>, silent: boolean): void {
    const folds = this.folded.folds.get(event.type);
    const prepared: PreparedFold[] = [];
    if (folds !== undefined) {
      const anchor = conversationAppendIsAnchor(event, this.folded.states, this.agentState);
      const pluginRegistry = this.pluginStates.current;
      for (const { key, fold } of folds) {
        const meta = this.ensureMeta(key);
        const ctx = new FoldContextImpl(this, silent, pluginRegistry, anchor);
        let previous = this.agentState.get(key);
        const tracksPatches = keepsUndoCheckpoints(key) || meta.checkpoints.length > 0;
        const protocolWrapperOnly =
          !hasDomainFoldForEventType(key, event.type) &&
          event.type !== 'context.undo';
        let next: any;
        let patches: readonly import('immer').Patch[] = [];
        let inversePatches: readonly import('immer').Patch[] = [];
        if (protocolWrapperOnly) {
          fold(previous, event, ctx);
          next = previous;
        } else if (silent && !tracksPatches && key.replayable.directSilentFold === true) {
          const direct = fold(previous, event, ctx);
          next = direct === undefined ? previous : direct;
        } else {
          const recipe = (draft: any) => fold(draft, event, ctx) as any;
          [next, patches, inversePatches] = tracksPatches
            ? produceWithPatches<any>(previous, recipe)
            : [produce<any>(previous, recipe), [], []];
        }
        if (!tracksPatches && ctx.pendingCheckpoint && next !== previous) {
          patches = [{ op: 'replace', path: [], value: next }];
          inversePatches = [{ op: 'replace', path: [], value: previous }];
        }
        if (ctx.pendingUndo !== undefined && next !== previous) {
          throw new BugIndicatingError(
            `Fold of event '${event.type}' on state '${key.name}' both mutates and undoes to a checkpoint`,
          );
        }
        if (
          ctx.pendingUndo !== undefined &&
          (!Number.isSafeInteger(ctx.pendingUndo) ||
            ctx.pendingUndo <= 0 ||
            meta.checkpoints.length < ctx.pendingUndo)
        ) {
          ctx.pendingUndo = undefined;
        }
        if (ctx.pendingUndo !== undefined && ctx.afterUndo !== undefined) {
          const targetId = meta.checkpoints[meta.checkpoints.length - ctx.pendingUndo]!;
          let restored = this.agentState.get(key);
          for (let index = meta.history.length - 1; index >= 0 && meta.history[index]!.id > targetId; index--) {
            restored = applyPatches(restored, [...meta.history[index]!.inversePatches]);
          }
          previous = restored;
          [next, patches, inversePatches] = produceWithPatches<any>(restored, ctx.afterUndo);
        }
        const compacted = patches.length === 0 && inversePatches.length === 0
          ? { patches, inversePatches }
          : compactArrayReplacement(previous, next, patches, inversePatches);
        prepared.push({ key, meta, ctx, next, ...compacted });
      }
    }
    for (const p of prepared) {
      this.commit(p.key, p.meta, p.ctx, event, p.next, p.patches, p.inversePatches);
    }
    if (silent) return;
    const cls = event.constructor as Event2Class;
    if (cls.durable) {
      const dehydrator = folds?.find(({ key }) => key.replayable.blobs !== undefined)?.key
        .replayable.blobs?.dehydrate;
      this.wire.appendRecord(event.serialize(), dehydrator);
    }
    this.liveRevision += 1;
    if (cls.observable && !this.deferredObservable.has(event)) {
      this.eventBus.publish(event);
    }
  }

  private commit(
    key: ReplayableStateKey<any>,
    meta: StateMeta,
    ctx: FoldContextImpl,
    event: Event2<any>,
    next: any,
    patches: PatchEntry['patches'],
    inversePatches: PatchEntry['inversePatches'],
  ): void {
    if (ctx.pendingUndo !== undefined) {
      const targetIndex = meta.checkpoints.length - ctx.pendingUndo;
      const targetId = meta.checkpoints[targetIndex]!;
      this.rollback(key, meta, targetId);
      meta.checkpoints = meta.checkpoints.slice(0, targetIndex);
      if (ctx.afterUndo === undefined) return;
    }
    this.agentState.set(key, next);
    if (ctx.pendingClear) {
      meta.history = [];
      meta.checkpoints = [];
    }
    const markerId = meta.history.at(-1)?.id ?? 0;
    if (patches.length > 0 || inversePatches.length > 0) {
      const entry: PatchEntry = {
        id: meta.nextPatchId++,
        eventType: event.type,
        patches,
        inversePatches,
      };
      meta.history.push(entry);
    }
    if (ctx.pendingCheckpoint) {
      meta.checkpoints.push(markerId);
    }
    this.trimHistory(key, meta);
  }

  private rollback(key: ReplayableStateKey<any>, meta: StateMeta, targetEntryId: number): void {
    let i = meta.history.length - 1;
    let current = this.agentState.get(key);
    while (i >= 0 && meta.history[i]!.id > targetEntryId) {
      current = applyPatches(current, [...meta.history[i]!.inversePatches]);
      i--;
    }
    this.agentState.set(key, current);
    meta.history = meta.history.slice(0, i + 1);
  }

  private trimHistory(key: ReplayableStateKey<any>, meta: StateMeta): void {
    const oldest = meta.checkpoints[0];
    if (oldest !== undefined) {
      const firstRetained = meta.history.findIndex((entry) => entry.id >= oldest);
      if (firstRetained > 0) {
        meta.history.splice(0, firstRetained);
      }
      return;
    }
    if (!keepsUndoCheckpoints(key)) {
      meta.history.length = 0;
      return;
    }
    if (meta.history.length > HISTORY_TAIL) {
      meta.history.splice(0, meta.history.length - HISTORY_TAIL);
    }
  }

  private ensureMeta(key: ReplayableStateKey<any>): StateMeta {
    let meta = this.metas.get(key);
    if (meta === undefined) {
      meta = { history: [], checkpoints: [], nextPatchId: 1 };
      this.metas.set(key, meta);
    }
    return meta;
  }

  private uncoveredJournalBytes(appendedBytes: number): number {
    return this.uncoveredTailBaselineBytes + Math.max(0, appendedBytes - this.growthCheckpointBaseline);
  }

  private noteJournalGrowth(appendedBytes: number): void {
    if (this.disposed) return;
    if (appendedBytes < this.growthCheckpointBaseline) this.growthCheckpointBaseline = appendedBytes;
    if (
      this.restorePhase !== 'ready' ||
      this.runningRestoreHooks ||
      this.checkpointSave !== undefined ||
      this.growthCheckpointTimer !== undefined
    ) return;
    if (this.uncoveredJournalBytes(appendedBytes) < REPLAY_CHECKPOINT_GROWTH_BYTES) return;
    const generation = this.checkpointGeneration;
    const timer = setTimeout(() => {
      if (this.growthCheckpointTimer === timer) this.growthCheckpointTimer = undefined;
      if (!this.isCheckpointGenerationCurrent(generation)) return;
      void this.saveReplayCheckpoint().catch((error: unknown) => {
        if (this.isCheckpointGenerationCurrent(generation)) onUnexpectedError(error);
      });
    }, this.growthCheckpointDelay);
    timer.unref?.();
    this.growthCheckpointTimer = timer;
  }

  private checkpointScope(): string | undefined {
    return this.scope.current?.scope(REPLAY_CHECKPOINT_SCOPE);
  }

  private isCheckpointGenerationCurrent(generation: number): boolean {
    return !this.disposed && generation === this.checkpointGeneration;
  }

  async saveReplayCheckpoint(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return this.skipReplayCheckpoint('aborted');
    const ongoing = this.checkpointSave;
    if (ongoing !== undefined) {
      if (signal === undefined) return ongoing;
      return new Promise<boolean>((resolve, reject) => {
        const onAbort = () => resolve(false);
        signal.addEventListener('abort', onAbort, { once: true });
        ongoing.then(
          (value) => {
            signal.removeEventListener('abort', onAbort);
            resolve(value);
          },
          (error) => {
            signal.removeEventListener('abort', onAbort);
            reject(error);
          },
        );
      });
    }
    const generation = this.checkpointGeneration;
    const startedAppendedBytes = this.wire.appendedByteCount?.();
    const save = this.writeReplayCheckpoint(generation, signal);
    this.checkpointSave = save;
    let saved = false;
    try {
      saved = await save;
      return saved;
    } finally {
      if (this.checkpointSave === save) this.checkpointSave = undefined;
      if (this.isCheckpointGenerationCurrent(generation)) {
        const unstable =
          this.checkpointSkipReason === 'state_changed' ||
          this.checkpointSkipReason === 'pending_events' ||
          this.checkpointSkipReason === 'journal_changed';
        const appendedBytes = this.wire.appendedByteCount?.() ?? this.growthCheckpointBaseline;
        if (saved || unstable) {
          clearTimeout(this.growthCheckpointTimer);
          this.growthCheckpointTimer = undefined;
          this.growthCheckpointDelay = saved ? REPLAY_CHECKPOINT_GROWTH_DELAY_MS
            : Math.min(30_000, Math.max(4_000, this.growthCheckpointDelay * 2));
        }
        if (saved || unstable || (startedAppendedBytes !== undefined && appendedBytes > startedAppendedBytes)) {
          this.noteJournalGrowth(appendedBytes);
        }
      }
    }
  }

  private checkpointSkipReason: string | undefined;

  replayCheckpointSkipReason(): string | undefined {
    return this.checkpointSkipReason;
  }

  private skipReplayCheckpoint(reason: string): false {
    this.checkpointSkipReason = reason;
    return false;
  }

  private checkpointStable(generation: number, revision = this.liveRevision, signal?: AbortSignal): boolean {
    if (signal?.aborted) return this.skipReplayCheckpoint('aborted');
    if (!this.isCheckpointGenerationCurrent(generation)) return this.skipReplayCheckpoint('disposed');
    if (this.deferredObservable.size > 0) return this.skipReplayCheckpoint('pending_events');
    if (revision !== this.liveRevision) return this.skipReplayCheckpoint('state_changed');
    return true;
  }

  private checkpointPluginInterpretation(): readonly PluginCheckpointInterpretationEntry[] {
    const active = this.pluginStates.current?.interpretationManifest() ?? [];
    return (['conversation', 'world'] as const).flatMap((clock) => {
      const entries = new Map(active.filter((entry) => entry.clock === clock).map((entry) => [entry.pluginId, entry]));
      const key = pluginStateKeys[clock];
      if (this.agentState.has(key)) {
        for (const [name, { slice }] of Object.entries(this.agentState.get(key))) {
          if (slice === undefined) entries.delete(name.slice('plugin:'.length));
          else {
            const { pluginId, schemaVersion, reducerVersion } = slice;
            entries.set(pluginId, { pluginId, clock, schemaVersion, reducerVersion });
          }
        }
      }
      return [...entries.values()].toSorted((a, b) => a.pluginId < b.pluginId ? -1 : a.pluginId > b.pluginId ? 1 : 0);
    });
  }

  private async writeReplayCheckpoint(generation: number, signal?: AbortSignal): Promise<boolean> {
    this.checkpointSkipReason = undefined;
    const checkpointScope = this.checkpointScope();
    const docs = this.docs.current;
    if (!this.checkpointStable(generation, this.liveRevision, signal)) return false;
    if (docs === undefined || checkpointScope === undefined || this.wire.journalIdentity === undefined) {
      return this.skipReplayCheckpoint('unavailable');
    }
    let phase = 'flush';
    try {
      const keys = this.agentState.replayableKeys()
        .filter((key) => key.replayable.durable)
        .toSorted((left, right) => left.name.localeCompare(right.name));
      await this.wire.flush();
      if (!this.checkpointStable(generation, this.liveRevision, signal)) return false;
      const revision = this.liveRevision;
      phase = 'journal_identity';
      const wire = await this.wire.journalIdentity();
      if (!this.checkpointStable(generation, revision, signal)) return false;
      const saved = this.savedCheckpoint;
      if (saved?.revision === revision && saved.wire.size === wire.size &&
        saved.wire.mtimeMs === wire.mtimeMs && saved.wire.headHash === wire.headHash &&
        saved.wire.storeGeneration === wire.storeGeneration) {
        this.lastCheckpointedLogicalOffset = wire.size;
        this.uncoveredTailBaselineBytes = 0;
        return true;
      }
      phase = 'journal_digest';
      const small = wire.size < JOURNAL_HEAD_HASH_BYTES;
      const digest = small
        ? await this.wire.journalSha256?.(wire.size)
        : await this.wire.journalBoundarySha256?.(wire.size);
      const digestAvailable = small ? this.wire.journalSha256 !== undefined : this.wire.journalBoundarySha256 !== undefined;
      if (digestAvailable && digest === undefined) {
        return this.skipReplayCheckpoint('journal_changed');
      }
      if (!this.checkpointStable(generation, revision, signal)) return false;
      phase = 'encode';
      const offloadTransform: PartsTransformer = (parts) =>
        this.blobService.offloadParts(parts as readonly ContentPart[]) as Promise<readonly unknown[]>;
      const serializedStates: ReplayCheckpointPayload['states'][number][] = [];
      for (const key of keys) {
        const meta = this.ensureMeta(key);
        const rawValue = this.agentState.get(key);
        const blobs = key.replayable.blobs;
        const value = blobs?.dehydrateState === undefined
          ? rawValue
          : await blobs.dehydrateState(rawValue, offloadTransform);
        if (!this.checkpointStable(generation, revision, signal)) return false;
        serializedStates.push({
          name: key.name,
          value,
          meta: keepsUndoCheckpoints(key) || meta.checkpoints.length > 0
            ? meta
            : { history: [], checkpoints: [], nextPatchId: meta.nextPatchId },
        });
      }
      const payload: ReplayCheckpointPayload = { states: serializedStates };
      const pluginInterpretation = this.checkpointPluginInterpretation();
      const stable = () => this.checkpointStable(generation, revision, signal);
      const graph = await encodeReplayCheckpointGraphAsync(payload, stable);
      if (graph === undefined || !stable()) return false;
      const coveredAppendedBytes = this.wire.appendedByteCount?.() ?? this.growthCheckpointBaseline;
      const envelope: ReplayCheckpointEnvelope = {
        format: 1,
        replayAbi: REPLAY_ABI_VERSION,
        wire: digest === undefined ? wire : small ? { ...wire, prefixSha256: digest } : { ...wire, boundarySha256: digest },
        stateNames: keys.map((key) => key.name),
        pluginInterpretation,
        graph,
      };
      phase = 'write';
      await docs.set(checkpointScope, REPLAY_CHECKPOINT_KEY, envelope, { cooperative: true });
      if (this.storage?.current !== undefined) {
        await cleanupColdCheckpointArchives(this.storage.current, checkpointScope).catch(() => undefined);
      }
      if (!this.isCheckpointGenerationCurrent(generation)) return this.skipReplayCheckpoint('disposed');
      this.savedCheckpoint = { revision, wire };
      this.lastCheckpointedLogicalOffset = wire.size;
      this.uncoveredTailBaselineBytes = 0;
      this.growthCheckpointBaseline = coveredAppendedBytes;
      return true;
    } catch (error) {
      throw new Error(`replay checkpoint ${phase} failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }

  private async restoreReplayCheckpoint(): Promise<ReplayCheckpointRestoreOutcome> {
    const checkpointScope = this.checkpointScope();
    const docs = this.docs.current;
    if (docs === undefined || checkpointScope === undefined || this.wire.journalIdentity === undefined) {
      return { hit: false, reason: 'unavailable', offset: 0 };
    }
    let candidateOffset = 0;
    let candidateTailBytes: number | undefined;
    try {
      let envelope = await docs.get<ReplayCheckpointEnvelope>(
        checkpointScope,
        REPLAY_CHECKPOINT_KEY,
      );
      if (envelope === undefined && this.storage?.current !== undefined) {
        envelope = await readArchivedReplayCheckpointEnvelope(
          this.storage.current,
          checkpointScope,
          REPLAY_ABI_VERSION,
        );
      }
      let fromForkSource: { readonly sourceAgentScope: string; readonly sourceWire?: IWireService } | undefined;
      if (envelope === undefined) {
        const forkCandidate = await this.loadForkSourceCheckpointEnvelope(docs);
        if (forkCandidate !== undefined) {
          envelope = forkCandidate.envelope;
          fromForkSource = {
            sourceAgentScope: forkCandidate.sourceAgentScope,
            sourceWire: forkCandidate.sourceWire,
          };
        }
      }
      if (envelope === undefined) return { hit: false, reason: 'not_found', offset: 0 };
      if (Number.isSafeInteger(envelope.wire?.size) && envelope.wire.size >= 0) {
        candidateOffset = envelope.wire.size;
      }
      if (envelope.format !== 1 || envelope.replayAbi !== REPLAY_ABI_VERSION) {
        return { hit: false, reason: 'abi_mismatch', offset: candidateOffset };
      }
      const names = new Set(envelope.stateNames);
      if (names.size !== envelope.stateNames.length) {
        return { hit: false, reason: 'key_mismatch', offset: candidateOffset };
      }
      const legacyPlugins = envelope.pluginInterpretation === undefined &&
        !names.has(pluginStateKeys.conversation.name) && !names.has(pluginStateKeys.world.name);
      if (!legacyPlugins && !matchesPluginCheckpointInterpretation(envelope.pluginInterpretation, this.pluginStates.current?.interpretationManifest() ?? [])) {
        return { hit: false, reason: 'plugin_mismatch', offset: candidateOffset };
      }
      const keys = this.agentState.replayableKeys()
        .filter((key) => key.replayable.durable)
        .toSorted((left, right) => left.name.localeCompare(right.name));
      const missing = keys.filter((key) => !names.has(key.name));
      if (missing.some((key) =>
        key.replayable.migrateMissingFromCheckpoint === undefined &&
        (envelope.pluginInterpretation !== undefined ||
          (key !== pluginStateKeys.conversation && key !== pluginStateKeys.world))
      )) {
        return { hit: false, reason: 'key_mismatch', offset: candidateOffset };
      }
      const wire = await this.wire.journalIdentity();
      candidateTailBytes = Math.max(0, wire.size - candidateOffset);
      let upgraded = fromForkSource !== undefined || missing.length > 0 || keys.length !== names.size;
      const verification: VerifyReplayCheckpointWireResult = fromForkSource !== undefined
        ? await this.verifyForkSourceCheckpointWire(envelope.wire, wire, fromForkSource)
        : await verifyReplayCheckpointWireDetailed(envelope.wire, {
            size: wire.size,
            mtimeMs: wire.mtimeMs,
            headHash: () => Promise.resolve(wire.headHash),
            storeGeneration: () => Promise.resolve(wire.storeGeneration),
            boundarySha256: (byteLength) => this.wire.journalBoundarySha256?.(byteLength) ?? Promise.resolve(undefined),
            prefixSha256: (byteLength) => this.wire.journalSha256?.(byteLength) ?? Promise.resolve(undefined),
            sealedDigest: this.wire.sealedJournalDigest === undefined ? undefined : () => this.wire.sealedJournalDigest!(),
          });
      if (verification.verified === undefined) {
        return { hit: false, reason: verification.reason, offset: candidateOffset, tailBytes: candidateTailBytes };
      }
      const { offset, tailByte } = verification.verified;
      const tailBytes = Math.max(0, wire.size - offset);
      candidateOffset = offset;
      candidateTailBytes = tailBytes;
      const payload = await decodeReplayCheckpointGraphAsync(envelope.graph) as ReplayCheckpointPayload;
      if (!Array.isArray(payload.states) || payload.states.length !== envelope.stateNames.length ||
        payload.states.some((state, index) => state.name !== envelope.stateNames[index])) {
        return { hit: false, reason: 'decode_failed', offset, tailBytes };
      }
      const savedStates = new Map(payload.states.map((state) => [state.name, state]));
      const storage = this.storage?.current;
      const journalScope = fromForkSource?.sourceAgentScope ?? this.scope.current?.scope();
      const upgradeContext: ReplayCheckpointUpgradeContext = {
        offset,
        readJournalRange: (start, end) =>
          storage === undefined || journalScope === undefined
            ? Promise.resolve(undefined)
            : readLogicalRangeBuffer(storage, journalScope, start, end),
      };
      const restored: { readonly key: ReplayableStateKey<any>; readonly value: unknown; readonly meta: StateMeta }[] = [];
      for (const key of keys) {
        const saved = savedStates.get(key.name);
        if (saved === undefined) continue;
        if (!isStateMeta(saved.meta)) return { hit: false, reason: 'decode_failed', offset, tailBytes };
        let parsed = key.replayable.schema.safeParse(saved.value);
        if (!parsed.success) {
          const upgrader = key.replayable.upgradeLegacyCheckpoint;
          if (upgrader === undefined) return { hit: false, reason: 'decode_failed', offset, tailBytes };
          const upgradedValue = await upgrader(saved.value, upgradeContext);
          if (upgradedValue === undefined) return { hit: false, reason: 'decode_failed', offset, tailBytes };
          parsed = key.replayable.schema.safeParse(upgradedValue);
          if (!parsed.success) return { hit: false, reason: 'decode_failed', offset, tailBytes };
          upgraded = true;
        }
        for (const clock of ['conversation', 'world'] as const) {
          if (key !== pluginStateKeys[clock]) continue;
          for (const [name, entry] of Object.entries(pluginStateKeys[clock].replayable.schema.parse(parsed.data))) {
            if (!pluginEntryIsCurrent(name.slice('plugin:'.length), clock, entry, this.pluginStates.current)) {
              return { hit: false, reason: 'plugin_mismatch', offset, tailBytes };
            }
          }
        }
        const meta: StateMeta = saved.meta;
        meta.history = meta.history.map((entry) => ({
          ...entry,
          ...compactArrayReplacement(entry.inversePatches[0]?.value, entry.patches[0]?.value, entry.patches, entry.inversePatches),
        }));
        restored.push({ key, value: parsed.data, meta });
      }
      for (const entry of restored) {
        this.agentState.set(entry.key, Object.freeze(entry.value));
        this.metas.set(entry.key, entry.meta);
      }
      const readRestoredState = <T>(target: ReplayableStateKey<T>) =>
        this.agentState.has(target) ? this.agentState.get(target) : undefined;
      const migrationContext: ReplayCheckpointMigrationContext = {
        isBranch: this.scope.current?.isBranch === true,
        savedStateNames: names,
      };
      const migratedEntries: { readonly key: ReplayableStateKey<any>; readonly value: unknown; readonly checkpoints: number[] }[] = [];
      for (const key of missing) {
        const checkpoints: number[] = [];
        if (keepsUndoCheckpoints(key)) {
          const depths = restored.filter((entry) => keepsUndoCheckpoints(entry.key)).map((entry) => entry.meta.checkpoints.length);
          const depth = depths.length > 0 ? Math.min(...depths) : conversationUndoDepth(keys, this.agentState);
          for (let index = 0; index < depth; index++) checkpoints.push(0);
        }
        if (key.replayable.migrateMissingFromCheckpoint !== undefined) {
          const migrated = key.replayable.migrateMissingFromCheckpoint(readRestoredState, migrationContext);
          if (migrated === undefined) {
            this.resetReplayableState();
            return { hit: false, reason: 'key_mismatch', offset, tailBytes };
          }
          migratedEntries.push({ key, value: Object.freeze(migrated), checkpoints });
        } else {
          migratedEntries.push({ key, value: key.initial(), checkpoints });
        }
      }
      for (const entry of migratedEntries) {
        this.agentState.set(entry.key, entry.value);
        this.metas.set(entry.key, { history: [], checkpoints: entry.checkpoints, nextPatchId: 1 });
      }
      return {
        hit: true,
        reason: tailByte === undefined ? 'exact_hit' : 'tail_hit',
        offset,
        tailBytes,
        tailByte,
        upgraded,
        wire,
      };
    } catch {
      this.resetReplayableState();
      return {
        hit: false,
        reason: 'decode_failed',
        offset: candidateOffset,
        ...(candidateTailBytes === undefined ? {} : { tailBytes: candidateTailBytes }),
      };
    }
  }

  private async loadForkSourceCheckpointEnvelope(
    docs: IAtomicDocumentStore,
  ): Promise<{
    readonly envelope: ReplayCheckpointEnvelope;
    readonly sourceAgentScope: string;
    readonly sourceWire?: IWireService;
  } | undefined> {
    const forkSource = forkCheckpointSourceStorage.getStore();
    const scope = this.scope.current;
    if (forkSource === undefined || scope === undefined) return undefined;
    const targetAgentScope = scope.scope();
    const agentSuffix = `/agents/${scope.agentId}`;
    if (!targetAgentScope.endsWith(agentSuffix)) return undefined;
    const targetSessionScope = targetAgentScope.slice(0, -agentSuffix.length);
    const lastSlash = targetSessionScope.lastIndexOf('/');
    const targetSessionId = lastSlash === -1 ? targetSessionScope : targetSessionScope.slice(lastSlash + 1);
    if (targetSessionId === forkSource.sourceSessionId) return undefined;
    const sourceSessionScope = lastSlash === -1
      ? forkSource.sourceSessionId
      : `${targetSessionScope.slice(0, lastSlash + 1)}${forkSource.sourceSessionId}`;
    const sourceAgentScope = `${sourceSessionScope}${agentSuffix}`;
    const sourceCheckpointScope = `${sourceAgentScope}/${REPLAY_CHECKPOINT_SCOPE}`;
    let envelope = await docs.get<ReplayCheckpointEnvelope>(sourceCheckpointScope, REPLAY_CHECKPOINT_KEY);
    if (envelope === undefined && this.storage?.current !== undefined) {
      envelope = await readArchivedReplayCheckpointEnvelope(
        this.storage.current,
        sourceCheckpointScope,
        REPLAY_ABI_VERSION,
      );
    }
    if (envelope === undefined) return undefined;
    return {
      envelope,
      sourceAgentScope,
      sourceWire: forkSource.sourceAgentWire?.(scope.agentId),
    };
  }

  private async verifyForkSourceCheckpointWire(
    checkpointWire: ReplayCheckpointWire | undefined,
    targetWire: WireJournalIdentity,
    source: { readonly sourceAgentScope: string; readonly sourceWire?: IWireService },
  ): Promise<VerifyReplayCheckpointWireResult> {
    if (
      checkpointWire === undefined ||
      checkpointWire.headHash === undefined ||
      !Number.isSafeInteger(checkpointWire.size) ||
      checkpointWire.size < 0 ||
      !Number.isSafeInteger(targetWire.size) ||
      targetWire.size < checkpointWire.size
    ) {
      return { verified: undefined, reason: 'boundary_mismatch' };
    }
    if (checkpointWire.size >= JOURNAL_HEAD_HASH_BYTES && targetWire.headHash !== checkpointWire.headHash) {
      return { verified: undefined, reason: 'boundary_mismatch' };
    }
    if (isSha256(checkpointWire.boundarySha256)) {
      const targetBoundary = await this.wire.journalBoundarySha256?.(checkpointWire.size);
      if (targetBoundary !== checkpointWire.boundarySha256) {
        return { verified: undefined, reason: 'boundary_mismatch' };
      }
    }
    const sourceWire = source.sourceWire;
    const storage = this.storage?.current;
    let sourceResult: VerifyReplayCheckpointWireResult | undefined;
    if (sourceWire?.journalIdentity !== undefined) {
      const identity = await sourceWire.journalIdentity().catch(() => undefined);
      if (identity !== undefined) {
        sourceResult = await verifyReplayCheckpointWireDetailed(checkpointWire, {
          size: identity.size,
          mtimeMs: identity.mtimeMs,
          headHash: () => Promise.resolve(identity.headHash),
          storeGeneration: () => Promise.resolve(identity.storeGeneration),
          boundarySha256: (byteLength) => sourceWire.journalBoundarySha256?.(byteLength) ?? Promise.resolve(undefined),
          prefixSha256: (byteLength) => sourceWire.journalSha256?.(byteLength) ?? Promise.resolve(undefined),
          sealedDigest: sourceWire.sealedJournalDigest === undefined ? undefined : () => sourceWire.sealedJournalDigest!(),
        });
      }
    } else if (storage !== undefined) {
      const [sourceSize, sourceMtime] = await Promise.all([
        storage.size(source.sourceAgentScope, AGENT_WIRE_RECORD_KEY).catch(() => undefined),
        storage.mtime(source.sourceAgentScope, AGENT_WIRE_RECORD_KEY).catch(() => undefined),
      ]);
      if (sourceSize !== undefined && sourceMtime !== undefined) {
        const digestSource = (start: number, end: number) =>
          digestLogicalWireRange(storage, source.sourceAgentScope, start, end);
        sourceResult = await verifyReplayCheckpointWireDetailed(checkpointWire, {
          size: sourceSize,
          mtimeMs: sourceMtime,
          headHash: async () => (await digestSource(0, Math.min(sourceSize, JOURNAL_HEAD_HASH_BYTES)))?.slice(0, 32),
          storeGeneration: async () => {
            const bytes = await storage.read(source.sourceAgentScope, `${AGENT_WIRE_RECORD_KEY}.generation`);
            return bytes === undefined ? 'legacy' : new TextDecoder().decode(bytes);
          },
          boundarySha256: (end) => digestSource(Math.max(0, end - JOURNAL_BOUNDARY_HASH_BYTES), end),
          prefixSha256: (end) => end < JOURNAL_HEAD_HASH_BYTES ? digestSource(0, end) : Promise.resolve(undefined),
        });
      }
    }
    if (sourceResult?.verified === undefined) {
      return { verified: undefined, reason: sourceResult?.reason ?? 'boundary_mismatch' };
    }
    if (checkpointWire.size > 0) {
      if (this.wire.journalSha256 === undefined) return { verified: undefined, reason: 'boundary_mismatch' };
      const targetPrefixPromise = this.wire.journalSha256(checkpointWire.size);
      const sourcePrefixPromise = isSha256(checkpointWire.prefixSha256)
        ? Promise.resolve(checkpointWire.prefixSha256)
        : sourceWire?.journalSha256 !== undefined
          ? sourceWire.journalSha256(checkpointWire.size)
          : storage !== undefined
            ? digestLogicalWireRange(storage, source.sourceAgentScope, 0, checkpointWire.size)
            : Promise.resolve(undefined);
      const [targetPrefixSha256, sourcePrefixSha256] = await Promise.all([targetPrefixPromise, sourcePrefixPromise]);
      if (!isSha256(targetPrefixSha256) || targetPrefixSha256 !== sourcePrefixSha256) {
        return { verified: undefined, reason: 'boundary_mismatch' };
      }
    }
    return {
      verified: {
        offset: checkpointWire.size,
        tailByte: targetWire.size > checkpointWire.size ? checkpointWire.size : undefined,
      },
    };
  }

  private resetReplayableState(): void {
    this.metas.clear();
    for (const key of this.agentState.replayableKeys()) {
      this.agentState.set(key, key.initial());
    }
  }

  async restore(): Promise<void> {
    if (this.restorePhase !== 'new') {
      throw new BugIndicatingError(
        `Agent state restore called while phase is ${this.restorePhase}`,
      );
    }
    this.restorePhase = 'restoring';
    const context = { agentId: this.scope.current?.agentId };
    const phase = <T>(
      name: string,
      action: () => Promise<T>,
      extra?: (result: T) => Record<string, unknown> | undefined,
    ) => timeRestorePhase(this.log.current, context, name, action, extra);
    try {
      throwIfRestoreAborted();
      const verify = this.wire.verifyFreshJournal?.();
      const stillEmpty = verify === undefined ? undefined : await verify;
      throwIfRestoreAborted();
      const emptyJournal = stillEmpty?.() === true;
      const checkpointOutcome = emptyJournal
        ? undefined
        : await phase(
            'checkpoint_restore',
            () => this.restoreReplayCheckpoint(),
            (outcome) => ({
              reason: outcome.reason,
              offset: outcome.offset,
              ...(outcome.tailBytes === undefined ? {} : { tailBytes: outcome.tailBytes }),
            }),
          );
      let checkpointRestored = checkpointOutcome?.hit ? checkpointOutcome : undefined;
      let replayStats: ReplayJournalStats | undefined;
      if (checkpointRestored === undefined) {
        if (emptyJournal) {
          this.log.current?.info('agent restore phase', {
            ...context,
            phase: 'checkpoint_restore',
            status: 'skipped',
            reason: 'not_found',
            offset: 0,
            tailBytes: 0,
            elapsedMs: 0,
          });
          this.log.current?.info('agent restore phase', {
            ...context,
            phase: 'journal_replay',
            status: 'skipped',
            offset: 0,
            tailBytes: 0,
            records: 0,
            midSaveMs: 0,
            elapsedMs: 0,
          });
          this.freezeDirectFoldState();
        } else {
          replayStats = await phase(
            'journal_replay',
            () => this.replayJournal(),
            (stats) => ({
              offset: 0,
              ...(stats.logicalSize === undefined ? {} : { tailBytes: stats.logicalSize }),
              records: stats.records,
              midSaveMs: stats.midSaveMs,
            }),
          );
        }
        await phase('state_rehydrate', () => this.rehydrateStates(false));
      } else {
        try {
          if (checkpointRestored.tailByte !== undefined) {
            const acceptedOffset = checkpointRestored.offset;
            const acceptedTailBytes = checkpointRestored.tailBytes;
            replayStats = await phase(
              'journal_tail_replay',
              () => this.replayJournal(checkpointRestored!.tailByte, true, checkpointRestored!.wire),
              (stats) => ({
                offset: acceptedOffset,
                tailBytes: acceptedTailBytes,
                records: stats.records,
                midSaveMs: stats.midSaveMs,
              }),
            );
          }
          await phase('state_rehydrate', () => this.rehydrateStates(true));
        } catch (error) {
          if (!(error instanceof JournalTailUnreadableError) && !(error instanceof CheckpointBlobMissingError)) {
            throw error;
          }
          this.log.current?.info('agent restore phase', {
            ...context,
            phase: 'checkpoint_restore',
            status: 'fallback',
            reason: 'tail_failed',
            offset: checkpointRestored.offset,
            tailBytes: checkpointRestored.tailBytes,
            elapsedMs: 0,
          });
          checkpointRestored = undefined;
          this.resetReplayableState();
          replayStats = await phase(
            'journal_replay',
            () => this.replayJournal(undefined, false),
            (stats) => ({
              offset: 0,
              ...(stats.logicalSize === undefined ? {} : { tailBytes: stats.logicalSize }),
              records: stats.records,
              midSaveMs: stats.midSaveMs,
            }),
          );
          await phase('state_rehydrate', () => this.rehydrateStates(false));
        }
      }
      const unresolved = new Set<string>();
      for (const clock of ['conversation', 'world'] as const) {
        const key = pluginStateKeys[clock];
        if (!this.agentState.has(key)) continue;
        for (const [name, entry] of Object.entries(this.agentState.get(key))) {
          const pluginId = name.slice('plugin:'.length);
          if (entry.required && (entry.unresolved || !pluginEntryIsCurrent(pluginId, clock, entry, this.pluginStates.current))) unresolved.add(pluginId);
        }
      }
      if (unresolved.size > 0) {
        const pluginIds = [...unresolved].toSorted();
        throw new PluginStateError('plugin_state.required_unresolved',
          `Restore requires compatible state reducers for: ${pluginIds.join(', ')}. Enable the plugins and reopen the agent.`,
          { details: { pluginIds } });
      }
      const exact = checkpointRestored?.tailByte === undefined && !checkpointRestored?.upgraded ? checkpointRestored : undefined;
      const acceptedCheckpointOffset = Math.max(
        checkpointRestored?.offset ?? 0,
        replayStats?.lastCheckpointedByte ?? 0,
      );
      const logicalEof =
        checkpointRestored?.wire.size ??
        replayStats?.logicalSize ??
        (emptyJournal || this.wire.journalIdentity === undefined
          ? 0
          : (await this.wire.journalIdentity().catch(() => undefined))?.size);
      this.lastCheckpointedLogicalOffset = acceptedCheckpointOffset;
      this.uncoveredTailBaselineBytes =
        exact !== undefined || logicalEof === undefined
          ? 0
          : Math.max(0, logicalEof - acceptedCheckpointOffset);
      this.growthCheckpointBaseline = this.wire.appendedByteCount?.() ?? 0;
      if (exact !== undefined) {
        this.savedCheckpoint = { revision: this.liveRevision, wire: exact.wire };
      }
      this.restorePhase = 'ready';
      this.runningRestoreHooks = true;
      const hookTimings: Record<string, number> = {};
      try {
        await phase(
          'restore_hooks',
          () => this.hooks.onDidRestore.run({}, undefined, (id, durationMs) => {
            hookTimings[id] = durationMs;
          }),
          () => ({ hooks: hookTimings }),
        );
      } finally {
        this.runningRestoreHooks = false;
      }
      const skipRedundantPostMidSave =
        replayStats !== undefined &&
        replayStats.lastCheckpointedByte > (checkpointRestored?.offset ?? 0) &&
        logicalEof !== undefined &&
        logicalEof - replayStats.lastCheckpointedByte < JOURNAL_HEAD_HASH_BYTES;
      if (exact === undefined && !skipRedundantPostMidSave) {
        void this.saveReplayCheckpoint().catch(onUnexpectedError);
      } else {
        this.noteJournalGrowth(this.wire.appendedByteCount?.() ?? this.growthCheckpointBaseline);
      }
    } catch (error) {
      this.restorePhase = 'failed';
      throw error;
    }
  }

  private async saveIncrementalReplayCheckpoint(
    byteOffset: number,
    initialWire: WireJournalIdentity,
  ): Promise<boolean> {
    if (this.checkpointSave !== undefined) return false;
    const generation = this.checkpointGeneration;
    const checkpointScope = this.checkpointScope();
    const docs = this.docs.current;
    if (
      !this.isCheckpointGenerationCurrent(generation) ||
      this.restorePhase !== 'restoring' ||
      docs === undefined ||
      checkpointScope === undefined ||
      this.wire.journalIdentity === undefined ||
      this.wire.journalBoundarySha256 === undefined ||
      byteOffset < JOURNAL_HEAD_HASH_BYTES ||
      byteOffset >= initialWire.size
    ) {
      return false;
    }
    const save = (async (): Promise<boolean> => {
      try {
        const currentWire = await this.wire.journalIdentity!();
        if (
          !this.isCheckpointGenerationCurrent(generation) ||
          this.restorePhase !== 'restoring' ||
          currentWire.headHash !== initialWire.headHash ||
          currentWire.storeGeneration !== initialWire.storeGeneration ||
          currentWire.size < byteOffset
        ) {
          return false;
        }
        const boundarySha256 = await this.wire.journalBoundarySha256!(byteOffset);
        if (
          !isSha256(boundarySha256) ||
          !this.isCheckpointGenerationCurrent(generation) ||
          this.restorePhase !== 'restoring'
        ) {
          return false;
        }
        const keys = this.agentState.replayableKeys()
          .filter((key) => key.replayable.durable)
          .toSorted((left, right) => left.name.localeCompare(right.name));
        const offloadTransform: PartsTransformer = (parts) =>
          this.blobService.offloadParts(parts as readonly ContentPart[]) as Promise<readonly unknown[]>;
        const serializedStates: ReplayCheckpointPayload['states'][number][] = [];
        for (const key of keys) {
          const meta = this.ensureMeta(key);
          const rawValue = this.agentState.get(key);
          const blobs = key.replayable.blobs;
          const value = blobs?.dehydrateState === undefined
            ? rawValue
            : await blobs.dehydrateState(rawValue, offloadTransform);
          if (!this.isCheckpointGenerationCurrent(generation) || this.restorePhase !== 'restoring') {
            return false;
          }
          serializedStates.push({
            name: key.name,
            value,
            meta: keepsUndoCheckpoints(key) || meta.checkpoints.length > 0
              ? meta
              : { history: [], checkpoints: [], nextPatchId: meta.nextPatchId },
          });
        }
        const graph = await encodeReplayCheckpointGraphAsync({ states: serializedStates });
        if (!this.isCheckpointGenerationCurrent(generation) || this.restorePhase !== 'restoring') {
          return false;
        }
        const checkpointWire: ReplayCheckpointWire = {
          size: byteOffset,
          mtimeMs: currentWire.mtimeMs,
          headHash: currentWire.headHash,
          storeGeneration: currentWire.storeGeneration,
          boundarySha256,
        };
        const envelope: ReplayCheckpointEnvelope = {
          format: 1,
          replayAbi: REPLAY_ABI_VERSION,
          wire: checkpointWire,
          stateNames: keys.map((key) => key.name),
          pluginInterpretation: this.checkpointPluginInterpretation(),
          graph,
        };
        await docs.set(checkpointScope, REPLAY_CHECKPOINT_KEY, envelope, { cooperative: true });
        if (this.storage?.current !== undefined) {
          await cleanupColdCheckpointArchives(this.storage.current, checkpointScope).catch(() => undefined);
        }
        return true;
      } catch (error) {
        this.log.current?.warn('incremental replay checkpoint failed; continuing replay', {
          agentId: this.scope.current?.agentId,
          byteOffset,
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
    })();
    this.checkpointSave = save;
    try {
      return await save;
    } finally {
      if (this.checkpointSave === save) this.checkpointSave = undefined;
    }
  }

  private async replayJournal(
    startByte?: number,
    allowIncrementalCheckpoint = true,
    knownWire?: WireJournalIdentity,
  ): Promise<ReplayJournalStats> {
    let recordIndex = 0;
    let midSaveMs = 0;
    const signal = restoreSignal();
    const minCheckpointAdvance = Math.max(
      JOURNAL_HEAD_HASH_BYTES,
      Math.min(REPLAY_CHECKPOINT_GROWTH_BYTES, this.incrementalCheckpointBytes),
    );
    const initialWire =
      allowIncrementalCheckpoint &&
      this.docs.current !== undefined &&
      this.checkpointScope() !== undefined &&
      this.wire.journalIdentity !== undefined &&
      this.wire.journalBoundarySha256 !== undefined
        ? knownWire ?? (await this.wire.journalIdentity().catch(() => undefined))
        : undefined;
    const incrementalEligible =
      initialWire !== undefined &&
      initialWire.size - (startByte ?? 0) >= minCheckpointAdvance;
    let pendingProgress: WireJournalProgress | undefined;
    let lastCheckpointedByte = startByte ?? 0;
    let lastCheckpointTime = performance.now();
    const source = this.wire.readJournal({
      startByte,
      signal,
      onProgress: incrementalEligible
        ? (progress) => {
            pendingProgress = progress;
          }
        : undefined,
    });
    let sliceBudgetMs = REPLAY_YIELD_MIN_MS;
    let deadline = performance.now() + sliceBudgetMs;
    let recordsSinceClock = 0;
    for await (const record of source) {
      signal?.throwIfAborted();
      recordsSinceClock += 1;
      if (recordsSinceClock >= 16) {
        recordsSinceClock = 0;
        const now = performance.now();
        if (now >= deadline) {
          const yieldStarted = now;
          await yieldToEventLoop(undefined, { signal });
          const resumedAt = performance.now();
          const yieldDelayMs = resumedAt - yieldStarted;
          sliceBudgetMs = Math.min(REPLAY_YIELD_MAX_MS, Math.max(REPLAY_YIELD_MIN_MS, Math.round(yieldDelayMs / 4)));
          deadline = resumedAt + sliceBudgetMs;
        }
      }
      if (record.type !== 'metadata') {
        const cls = this.folded.events.get(record.type);
        if (cls === undefined) {
          this.reportSkippedRecord(record.type, recordIndex, false);
          recordIndex++;
        } else {
          const event = event2FromRecord(cls, record);
          if (event === undefined) {
            this.reportSkippedRecord(record.type, recordIndex, true);
            recordIndex++;
          } else {
            this.executeEvent(event, true);
            recordIndex++;
          }
        }
      }
      if (
        incrementalEligible &&
        pendingProgress !== undefined &&
        pendingProgress.canCheckpoint &&
        pendingProgress.byteOffset >= JOURNAL_HEAD_HASH_BYTES &&
        initialWire.size - pendingProgress.byteOffset >= minCheckpointAdvance
      ) {
        const bytesAdvanced = pendingProgress.byteOffset - lastCheckpointedByte;
        const now = performance.now();
        if (
          bytesAdvanced >= this.incrementalCheckpointBytes ||
          (bytesAdvanced >= minCheckpointAdvance &&
            now - lastCheckpointTime >= REPLAY_INCREMENTAL_CHECKPOINT_INTERVAL_MS)
        ) {
          signal?.throwIfAborted();
          const midSaveStarted = performance.now();
          const saved = await this.saveIncrementalReplayCheckpoint(
            pendingProgress.byteOffset,
            initialWire,
          );
          midSaveMs += Math.round(performance.now() - midSaveStarted);
          lastCheckpointTime = performance.now();
          if (saved) {
            lastCheckpointedByte = pendingProgress.byteOffset;
          }
          signal?.throwIfAborted();
          deadline = performance.now() + 4;
        }
      }
    }
    this.freezeDirectFoldState();
    return {
      records: recordIndex,
      midSaveMs,
      lastCheckpointedByte,
      logicalSize: initialWire?.size,
    };
  }

  private freezeDirectFoldState(): void {
    for (const key of this.folded.states) {
      if (key.replayable.directSilentFold === true) {
        const value = this.agentState.get(key);
        freezeDirectSilentValue(value);
      }
    }
  }

  private reportSkippedRecord(type: string, index: number, malformed: boolean): void {
    onUnexpectedError(
      new WireError(
        WireErrors.codes.WIRE_UNKNOWN_RECORD,
        malformed
          ? `Malformed wire record type '${type}' skipped during restore`
          : `Unknown wire record type '${type}' skipped during restore`,
        { details: { type, index } },
      ),
    );
  }

  private async rehydrateStates(strict = false): Promise<void> {
    const transform: PartsTransformer = strict && this.blobService.loadPartsStrict !== undefined
      ? (parts) => this.blobService.loadPartsStrict!(parts as readonly ContentPart[]) as Promise<readonly unknown[]>
      : (parts) => this.blobService.loadParts(parts as readonly ContentPart[]) as Promise<readonly unknown[]>;
    for (const key of this.folded.states) {
      const codec = key.replayable.blobs;
      if (codec?.rehydrate === undefined) continue;
      this.agentState.set(key, Object.freeze(await codec.rehydrate(this.agentState.get(key), transform)));
    }
  }

  async flush(): Promise<void> {
    await this.wire.flush();
  }
}

export interface ReplayCheckpointWireAccess {
  readonly size: number;
  readonly mtimeMs: number;
  readonly headHash: () => Promise<string | undefined>;
  readonly storeGeneration: () => Promise<string | undefined>;
  readonly boundarySha256: (byteLength: number) => Promise<string | undefined>;
  readonly prefixSha256: (byteLength: number) => Promise<string | undefined>;
  readonly sealedDigest?: () => { readonly size: number; readonly sha256: string } | undefined;
}

type VerifyReplayCheckpointWireResult =
  | { readonly verified: { readonly offset: number; readonly tailByte?: number } }
  | { readonly verified: undefined; readonly reason: 'generation_mismatch' | 'boundary_mismatch' };

async function verifyReplayCheckpointWireDetailed(
  checkpointWire: ReplayCheckpointWire | undefined,
  access: ReplayCheckpointWireAccess,
): Promise<VerifyReplayCheckpointWireResult> {
  if (
    checkpointWire === undefined ||
    checkpointWire.headHash === undefined ||
    !Number.isSafeInteger(checkpointWire.size) ||
    checkpointWire.size < 0 ||
    !Number.isSafeInteger(access.size) ||
    access.size < checkpointWire.size
  ) {
    return { verified: undefined, reason: 'boundary_mismatch' };
  }
  const headHash = await access.headHash();
  const headMatches = checkpointWire.headHash === headHash;
  let sameGeneration = false;
  let generationChanged = false;
  if (checkpointWire.storeGeneration !== undefined) {
    const currentGeneration = await access.storeGeneration();
    sameGeneration = checkpointWire.storeGeneration === currentGeneration;
    generationChanged = !sameGeneration;
  }
  const unboundBoundaryOnly = checkpointWire.storeGeneration === undefined &&
    checkpointWire.boundarySha256 !== undefined && !isSha256(checkpointWire.prefixSha256);
  const exact = headMatches && !generationChanged && !unboundBoundaryOnly &&
    access.size === checkpointWire.size && access.mtimeMs === checkpointWire.mtimeMs;
  let tailByte: number | undefined;
  if (!exact) {
    if (!headMatches && checkpointWire.size >= JOURNAL_HEAD_HASH_BYTES) {
      return { verified: undefined, reason: generationChanged ? 'generation_mismatch' : 'boundary_mismatch' };
    }
    const boundary = isSha256(checkpointWire.boundarySha256) && headMatches && sameGeneration
      ? await access.boundarySha256(checkpointWire.size)
      : undefined;
    if (boundary !== undefined && boundary !== checkpointWire.boundarySha256) {
      return { verified: undefined, reason: 'boundary_mismatch' };
    }
    const sealed = access.sealedDigest?.();
    const prefixSha256 = boundary !== undefined ? undefined : isSha256(checkpointWire.prefixSha256)
      ? checkpointWire.prefixSha256
      : sealed !== undefined && sealed.size === checkpointWire.size && isSha256(sealed.sha256)
        ? sealed.sha256
        : undefined;
    if (boundary === undefined) {
      if (checkpointWire.size >= JOURNAL_HEAD_HASH_BYTES || prefixSha256 === undefined) {
        return {
          verified: undefined,
          reason: generationChanged || unboundBoundaryOnly ? 'generation_mismatch' : 'boundary_mismatch',
        };
      }
      if (await access.prefixSha256(checkpointWire.size) !== prefixSha256) {
        return { verified: undefined, reason: 'boundary_mismatch' };
      }
    }
    if (access.size > checkpointWire.size) tailByte = checkpointWire.size;
  }
  return { verified: { offset: checkpointWire.size, tailByte } };
}

export async function verifyReplayCheckpointWire(
  checkpointWire: ReplayCheckpointWire | undefined,
  access: ReplayCheckpointWireAccess,
): Promise<{ readonly offset: number; readonly tailByte?: number } | undefined> {
  return (await verifyReplayCheckpointWireDetailed(checkpointWire, access)).verified;
}

function compactArrayReplacement(
  previous: unknown,
  next: unknown,
  patches: PatchEntry['patches'],
  inversePatches: PatchEntry['inversePatches'],
): Pick<PreparedFold, 'patches' | 'inversePatches'> {
  if (patches.length !== 1 || inversePatches.length !== 1 ||
      patches[0]?.op !== 'replace' || patches[0].path.length > 0 ||
      inversePatches[0]?.op !== 'replace' || inversePatches[0].path.length > 0 ||
      !isDenseArray(previous) || !isDenseArray(next)) return { patches, inversePatches };
  const forward: import('immer').Patch[] = [];
  const backward: import('immer').Patch[] = [];
  const shared = Math.min(previous.length, next.length);
  for (let index = 0; index < shared; index++) {
    if (Object.is(previous[index], next[index])) continue;
    forward.push({ op: 'replace', path: [index], value: next[index] });
    backward.push({ op: 'replace', path: [index], value: previous[index] });
  }
  for (let index = previous.length - 1; index >= next.length; index--) {
    forward.push({ op: 'remove', path: [index] });
  }
  for (let index = shared; index < next.length; index++) {
    forward.push({ op: 'add', path: [index], value: next[index] });
  }
  for (let index = next.length - 1; index >= previous.length; index--) {
    backward.push({ op: 'remove', path: [index] });
  }
  for (let index = shared; index < previous.length; index++) {
    backward.push({ op: 'add', path: [index], value: previous[index] });
  }
  return { patches: forward, inversePatches: backward };
}

function isDenseArray(value: unknown): value is readonly unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype ||
      Reflect.ownKeys(value).length !== value.length + 1) return false;
  for (let index = 0; index < value.length; index++) {
    if (!Object.hasOwn(value, index)) return false;
  }
  return true;
}

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

async function digestLogicalWireRange(
  storage: IFileSystemStorageService,
  scope: string,
  start: number,
  end: number,
): Promise<string | undefined> {
  if (end <= start) return createHash('sha256').digest('hex');
  const hash = createHash('sha256');
  let read = 0;
  for await (const bytes of readLogicalBytes(storage, scope, AGENT_WIRE_RECORD_KEY, { start, end: end - 1 }, { chunkBytes: 64 * 1024 })) {
    hash.update(bytes);
    read += bytes.byteLength;
  }
  return read === end - start ? hash.digest('hex') : undefined;
}

async function readLogicalRangeBuffer(
  storage: IFileSystemStorageService,
  scope: string,
  start: number,
  end: number,
): Promise<Buffer | undefined> {
  if (end < start || start < 0) return undefined;
  if (end === start) return Buffer.alloc(0);
  const expected = end - start;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const bytes of readLogicalBytes(storage, scope, AGENT_WIRE_RECORD_KEY, { start, end: end - 1 }, { chunkBytes: 256 * 1024 })) {
    chunks.push(bytes);
    total += bytes.byteLength;
  }
  return total === expected ? Buffer.concat(chunks, total) : undefined;
}

function freezeDirectSilentValue(value: unknown): void {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    if (!Object.isFrozen(value)) Object.freeze(value);
    return;
  }
  if (value instanceof Map || value instanceof Set) {
    if (!Object.isFrozen(value)) Object.freeze(value);
    return;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return;
  for (const field of Object.values(value as Record<string, unknown>)) {
    if (field !== null && typeof field === 'object' && !Object.isFrozen(field)) {
      Object.freeze(field);
    }
  }
  if (!Object.isFrozen(value)) Object.freeze(value);
}

function isStateMeta(value: unknown): value is StateMeta {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Partial<StateMeta>;
  return (
    Array.isArray(candidate.history) &&
    Array.isArray(candidate.checkpoints) &&
    Number.isSafeInteger(candidate.nextPatchId) &&
    (candidate.nextPatchId ?? 0) > 0
  );
}

registerScopedService(
  LifecycleScope.Agent,
  IEventDispatcher,
  EventDispatcherService,
  ScopeActivation.OnScopeCreated,
  'state',
);
