import { createHash } from 'node:crypto';
import { produce } from 'immer';
import type { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import type { IFileSystemStorageService } from '#/persistence/interface/storage';
import type { IHostFileSystem } from '#/os/interface/hostFileSystem';
import type { ICpuWorkerService } from '#/app/cpuWorker/cpuWorkerService';
import { readPersistedAgentCheckpoint } from '#/session/persistedAgentCheckpoint';
import { event2FromRecord } from '#/app/event/event2';
import { promptQueueKey } from './promptService';
import { modelSwitchQueueKey, type QueuedModelSwitch } from './modelSwitchQueueOps';
import { expandedStateFolds } from '#/state/state';
import { logicalByteSize, openPinnedLogicalRead, scanColdWireMarkers, type PinnedLogicalRead } from '#/persistence/coldSegmentLog';
import { isWireRecord, AGENT_WIRE_RECORD_KEY } from '#/wire/record';

const PREFIX = '\u0000model-switch:';
const READ_BYTES = 8 * 1024 * 1024;
const SCAN_CHUNK_BYTES = 4 * 1024 * 1024;
const PROOF_BYTES = 64 * 1024;
const PROMPT_DOT_NEEDLE = Buffer.from('prompt.');
const CONTEXT_UNDO_NEEDLE = Buffer.from('context.undo');
const MODEL_SWITCH_NEEDLE = Buffer.from('prompt.model_switch', 'utf8');
const CHECKPOINT_STATE_NAMES = new Set([modelSwitchQueueKey.name, promptQueueKey.name]);

function isModelSwitchQueueRecordType(type: string): boolean {
  return type.startsWith('prompt.') || type === 'executor.prompt.delivery' || type === 'context.undo';
}

function bufferContainsQueueNeedle(buf: Buffer, start = 0): boolean {
  return buf.indexOf(PROMPT_DOT_NEEDLE, start) !== -1 || buf.indexOf(CONTEXT_UNDO_NEEDLE, start) !== -1;
}
type SwitchState = ReturnType<typeof modelSwitchQueueKey.initial>;
type QueueState = ReturnType<typeof promptQueueKey.initial>;
interface ReaderHost {
  readonly docs: IAtomicDocumentStore;
  readonly storage: IFileSystemStorageService;
  readonly files?: Pick<IHostFileSystem, 'stat'>;
  readonly workers?: ICpuWorkerService;
}
interface Source {
  readonly size: number;
  readonly mtimeMs: number;
  readonly identity?: number;
}
interface ReadState {
  source: Source;
  watermark: number;
  proof: string;
  switches: SwitchState;
  queue: QueueState;
  offset: number;
  pending: Buffer;
  skip: boolean;
  complete: boolean;
}

/** A bounded cold read has made progress but cannot yet claim an authoritative queue. */
export class ModelSwitchQueuePreparingError extends Error {
  constructor() { super('model_switch_queue_preparing'); }
}

/**
 * Reads a fixed durable watermark without materializing a session or draining operations;
 * subsequent reads fold the appended suffix. Append validation samples the prefix's first
 * and last 64 KiB; in-place rewrites of an unsampled middle followed by growth are outside
 * the append-only writer contract, rather than rehashing the entire prefix per slice.
 */
export class PersistedModelSwitchReader {
  private readonly states = new Map<string, ReadState>();
  private readonly flights = new Map<string, Promise<readonly (QueuedModelSwitch & { readonly queueIndex: number })[]>>();
  private readonly switchFolds = new Map([...expandedStateFolds(modelSwitchQueueKey)].map(([event, fold]) => [event.type, { event, fold }]));
  private readonly queueFolds = new Map([...expandedStateFolds(promptQueueKey)].map(([event, fold]) => [event.type, { event, fold }]));
  constructor(private readonly host: ReaderHost) {}

  read(scope: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const flight = this.flights.get(scope);
    if (flight !== undefined) return flight.then((list) => { signal?.throwIfAborted(); return list; });
    const promise = this.readPage(scope).catch((error: unknown) => {
      if (!(error instanceof ModelSwitchQueuePreparingError)) this.states.delete(scope);
      throw error;
    }).finally(() => { this.flights.delete(scope); });
    this.flights.set(scope, promise);
    return promise.then((list) => { signal?.throwIfAborted(); return list; });
  }

  async readReady(scope: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const flight = this.flights.get(scope);
    if (flight !== undefined) {
      await flight.catch((error: unknown) => {
        if (!(error instanceof ModelSwitchQueuePreparingError)) throw error;
      });
    }
    const pinned = await openPinnedLogicalRead(this.host.storage, scope, AGENT_WIRE_RECORD_KEY, signal);
    try {
      const fast = await this.tryFastCachedOrEmpty(scope, pinned, signal);
      if (fast !== undefined) return fast;
      for (;;) {
        signal?.throwIfAborted();
        try { return await this.readWithPinned(scope, signal, pinned, true); }
        catch (error) {
          if (!(error instanceof ModelSwitchQueuePreparingError)) throw error;
        }
        await new Promise<void>((resolve) => { setImmediate(resolve); });
      }
    } finally {
      pinned.close();
    }
  }

  private readWithPinned(scope: string, signal: AbortSignal | undefined, pinned: PinnedLogicalRead, drainAllSlices: boolean) {
    signal?.throwIfAborted();
    const flight = this.flights.get(scope);
    if (flight !== undefined) return flight.then((list) => { signal?.throwIfAborted(); return list; });
    const promise = this.readPage(scope, pinned, drainAllSlices, signal).catch((error: unknown) => {
      if (!(error instanceof ModelSwitchQueuePreparingError) && !(signal?.aborted === true && error === signal.reason)) {
        this.states.delete(scope);
      }
      throw error;
    }).finally(() => { this.flights.delete(scope); });
    this.flights.set(scope, promise);
    return promise.then((list) => { signal?.throwIfAborted(); return list; });
  }

  private projectSwitches(state: ReadState) {
    return [...state.switches.entries.values()].map((entry) => ({
      ...entry,
      queueIndex: state.queue.order.indexOf(`${PREFIX}${entry.input.operationId}`),
    }));
  }

  private async tryFastCachedOrEmpty(
    scope: string,
    pinned: PinnedLogicalRead,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    const current = await this.source(scope, pinned);
    signal?.throwIfAborted();
    const cached = this.states.get(scope);
    if (cached !== undefined && cached.complete && this.canAppend(cached.source, current)) {
      if (current.size === cached.source.size) return this.projectSwitches(cached);
      return undefined;
    }
    if (current.size <= READ_BYTES * 2) return undefined;
    const wirePath = this.host.storage.pathFor?.(scope, AGENT_WIRE_RECORD_KEY);
    if (!pinned.sealed && wirePath !== undefined) {
      const scanned = await scanColdWireMarkers(wirePath, ['prompt.model_switch'], signal, READ_BYTES * 2);
      if (scanned !== undefined) {
        if (scanned.matches.get('prompt.model_switch') === true) return undefined;
        const after = await this.source(scope, pinned);
        if (!this.canAppend(current, after) || after.size !== current.size) return undefined;
        const proof = await this.prefixProof(scope, current.size, pinned);
        this.states.delete(scope);
        this.states.set(scope, {
          source: after,
          watermark: current.size,
          proof,
          switches: modelSwitchQueueKey.initial(),
          queue: promptQueueKey.initial(),
          offset: current.size,
          pending: Buffer.alloc(0),
          skip: false,
          complete: true,
        });
        while (this.states.size > 16) this.states.delete(this.states.keys().next().value!);
        return [];
      }
    }
    const overlap = MODEL_SWITCH_NEEDLE.length - 1;
    let carry = Buffer.alloc(0);
    for await (const raw of pinned.read({ start: 0, end: current.size - 1 }, { chunkBytes: SCAN_CHUNK_BYTES })) {
      signal?.throwIfAborted();
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
      if (carry.length > 0 && overlap > 0) {
        const boundary = Buffer.concat([carry, chunk.subarray(0, Math.min(chunk.length, overlap))]);
        if (boundary.indexOf(MODEL_SWITCH_NEEDLE) !== -1) {
          return undefined;
        }
      }
      if (chunk.indexOf(MODEL_SWITCH_NEEDLE) !== -1) {
        return undefined;
      }
      if (overlap > 0) {
        if (chunk.length >= overlap) {
          carry = Buffer.from(chunk.subarray(chunk.length - overlap));
        } else {
          const joined = Buffer.concat([carry, chunk]);
          carry = Buffer.from(joined.subarray(Math.max(0, joined.length - overlap)));
        }
      }
    }
    const after = await this.source(scope, pinned);
    if (!this.canAppend(current, after) || after.size !== current.size) {
      return undefined;
    }
    const proof = await this.prefixProof(scope, current.size, pinned);
    this.states.delete(scope);
    this.states.set(scope, {
      source: after,
      watermark: current.size,
      proof,
      switches: modelSwitchQueueKey.initial(),
      queue: promptQueueKey.initial(),
      offset: current.size,
      pending: Buffer.alloc(0),
      skip: false,
      complete: true,
    });
    while (this.states.size > 16) this.states.delete(this.states.keys().next().value!);
    return [];
  }

  private async checkpoint(scope: string, size: number, mtimeMs: number, signal?: AbortSignal) {
    const decoded = await readPersistedAgentCheckpoint(
      this.host.docs,
      this.host.storage,
      scope,
      size,
      mtimeMs,
      CHECKPOINT_STATE_NAMES,
      this.host.workers,
      signal,
    );
    if (decoded === undefined) return undefined;
    const switches = modelSwitchQueueKey.replayable.schema.safeParse(decoded.states.get(modelSwitchQueueKey.name));
    const queue = decoded.states.get(promptQueueKey.name);
    if (!switches.success || typeof queue !== 'object' || queue === null || !('order' in queue) || !Array.isArray(queue.order)) return undefined;
    return { switches: switches.data, queue: queue as QueueState, offset: decoded.offset };
  }

  private fold(state: ReadState, bytes: Buffer) {
    if (bytes.length === 0) return;
    const record: unknown = JSON.parse(bytes.toString('utf8'));
    if (!isWireRecord(record)) throw new Error('Malformed model switch queue history');
    const context = { silent: true, emit: () => {}, checkpoint: () => {}, clearCheckpoints: () => {}, undoToCheckpoint: () => {} };
    const switchFold = this.switchFolds.get(record.type);
    if (switchFold !== undefined) {
      const event = event2FromRecord(switchFold.event, record);
      if (event === undefined) throw new Error('Malformed model switch queue event');
      state.switches = produce(state.switches, (draft) => switchFold.fold(draft, event as never, context));
    }
    const queueFold = this.queueFolds.get(record.type);
    if (queueFold !== undefined) {
      const event = event2FromRecord(queueFold.event, record);
      if (event === undefined) throw new Error('Malformed prompt queue event');
      state.queue = produce(state.queue, (draft) => queueFold.fold(draft, event as never, context));
    }
  }

  private async source(scope: string, pinned?: PinnedLogicalRead): Promise<Source> {
    if (pinned !== undefined && pinned.size === undefined) return { size: 0, mtimeMs: 0 };
    const path = this.host.storage.pathFor?.(scope, AGENT_WIRE_RECORD_KEY);
    if (pinned !== undefined && !pinned.sealed && path !== undefined && this.host.files !== undefined) {
      const stat = await this.host.files.stat(path);
      return { size: stat.size, mtimeMs: stat.mtimeMs ?? 0, identity: stat.ino };
    }
    const size = await logicalByteSize(this.host.storage, scope, AGENT_WIRE_RECORD_KEY);
    if (size !== undefined && path !== undefined && this.host.files !== undefined) {
      const stat = await this.host.files.stat(path);
      return { size: stat.size, mtimeMs: stat.mtimeMs ?? 0, identity: stat.ino };
    }
    return { size: size ?? 0, mtimeMs: await this.host.storage.mtime(scope, AGENT_WIRE_RECORD_KEY) ?? 0 };
  }

  private canAppend(previous: Source, current: Source) {
    return previous.identity === current.identity && current.size >= previous.size &&
      (current.size > previous.size || current.mtimeMs === previous.mtimeMs);
  }

  private invalidate(scope: string): never {
    this.states.delete(scope);
    throw new ModelSwitchQueuePreparingError();
  }

  private async prefixProof(scope: string, through: number, pinned: PinnedLogicalRead) {
    const hash = createHash('sha256');
    const bytes = Math.min(through, PROOF_BYTES);
    for (const start of [0, Math.max(0, through - PROOF_BYTES)]) {
      let read = 0;
      if (bytes > 0) {
        for await (const chunk of pinned.read({ start, end: start + bytes - 1 }, { chunkBytes: PROOF_BYTES })) {
          hash.update(chunk); read += chunk.length;
        }
      }
      if (read !== bytes) this.invalidate(scope);
    }
    return hash.digest('hex');
  }

  private async readPage(scope: string, sharedPinned?: PinnedLogicalRead, drainAllSlices = false, signal?: AbortSignal) {
    const ownedPinned = sharedPinned === undefined
      ? await openPinnedLogicalRead(this.host.storage, scope, AGENT_WIRE_RECORD_KEY, signal)
      : undefined;
    const pinned = sharedPinned ?? ownedPinned!;
    try {
      const source = await this.source(scope, pinned);
      let state = this.states.get(scope);
      const changed = state !== undefined && (!this.canAppend(state.source, source) || source.size < state.watermark ||
        await this.prefixProof(scope, state.watermark, pinned) !== state.proof);
      if (changed) state = undefined;
      if (state === undefined) {
        if (!pinned.sealed && source.size > READ_BYTES * 2) {
          const wirePath = this.host.storage.pathFor?.(scope, AGENT_WIRE_RECORD_KEY);
          if (wirePath !== undefined) {
            const scanned = await scanColdWireMarkers(wirePath, ['prompt.model_switch'], signal, READ_BYTES * 2);
            if (scanned !== undefined && scanned.matches.get('prompt.model_switch') !== true) {
              const after = await this.source(scope, pinned);
              if (this.canAppend(source, after) && after.size === source.size) {
                const fastProof = await this.prefixProof(scope, source.size, pinned);
                this.states.delete(scope);
                this.states.set(scope, {
                  source: after,
                  watermark: source.size,
                  proof: fastProof,
                  switches: modelSwitchQueueKey.initial(),
                  queue: promptQueueKey.initial(),
                  offset: source.size,
                  pending: Buffer.alloc(0),
                  skip: false,
                  complete: true,
                });
                while (this.states.size > 16) this.states.delete(this.states.keys().next().value!);
                return [];
              }
            }
          }
        }
        const proof = await this.prefixProof(scope, source.size, pinned);
        const checkpoint = changed ? undefined : await this.checkpoint(scope, source.size, source.mtimeMs, signal);
        const offset = checkpoint?.offset ?? 0;
        state = { source, watermark: source.size, proof, switches: checkpoint?.switches ?? modelSwitchQueueKey.initial(),
          queue: checkpoint?.queue ?? promptQueueKey.initial(), offset,
          pending: Buffer.alloc(0), skip: false, complete: checkpoint !== undefined && offset >= source.size };
      } else if (state.complete && source.size > state.watermark) {
        state.watermark = source.size;
        state.proof = await this.prefixProof(scope, state.watermark, pinned);
        state.complete = false;
      }
      this.states.delete(scope); this.states.set(scope, state);
      while (this.states.size > 16) this.states.delete(this.states.keys().next().value!);
      let yieldedAt = performance.now();
      while (!state.complete && state.offset < state.watermark) {
        signal?.throwIfAborted();
        const end = Math.min(state.watermark, state.offset + READ_BYTES) - 1;
        const streamOptions = end - state.offset + 1 > 256 * 1024 ? { chunkBytes: SCAN_CHUNK_BYTES } : undefined;
        for await (const raw of pinned.read({ start: state.offset, end }, streamOptions)) {
          const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
          state.offset += chunk.length;
          let start = 0;
          if (state.skip) {
            const skipEnd = chunk.indexOf(10);
            if (skipEnd < 0) continue;
            state.skip = false;
            start = skipEnd + 1;
            if (start >= chunk.length) continue;
          }
          if (state.pending.length === 0 && !bufferContainsQueueNeedle(chunk, start)) {
            if (chunk.at(-1) !== 10) {
              const lastNewline = chunk.lastIndexOf(10);
              const tailStart = lastNewline < start ? start : lastNewline + 1;
              const tail = chunk.subarray(tailStart);
              if (tail.length >= 256) {
                state.skip = true;
              } else if (tail.length > 0) {
                state.pending = Buffer.from(tail);
              }
            }
            if (performance.now() - yieldedAt >= 4) {
              await new Promise<void>((resolve) => { setImmediate(resolve); });
              signal?.throwIfAborted();
              yieldedAt = performance.now();
            }
            continue;
          }
          for (;;) {
            const newline = chunk.indexOf(10, start);
            const index = newline < 0 ? chunk.length : newline;
            const fragment = chunk.subarray(start, index);
            if (state.pending.length === 0 && !state.skip && index !== chunk.length) {
              if (fragment.length > 0 && bufferContainsQueueNeedle(fragment)) {
                const type = /^\s*\{\s*"type"\s*:\s*"([^"]+)"/.exec(fragment.toString('utf8', 0, Math.min(256, fragment.length)))?.[1];
                if (type === undefined || isModelSwitchQueueRecordType(type)) {
                  this.fold(state, fragment);
                }
              }
              start = index + 1;
              continue;
            }
            if (!state.skip) state.pending = state.pending.length === 0 ? Buffer.from(fragment) : Buffer.concat([state.pending, fragment]);
            if (!state.skip && state.pending.length >= 256) {
              const type = /^\s*\{\s*"type"\s*:\s*"([^"]+)"/.exec(state.pending.toString('utf8', 0, 256))?.[1];
              if (type !== undefined && !isModelSwitchQueueRecordType(type)) {
                state.skip = true;
                state.pending = Buffer.alloc(0);
              }
            }
            if (index !== chunk.length) {
              if (!state.skip && state.pending.length > 0) {
                const type = /^\s*\{\s*"type"\s*:\s*"([^"]+)"/.exec(state.pending.toString('utf8', 0, Math.min(256, state.pending.length)))?.[1];
                if (type === undefined || isModelSwitchQueueRecordType(type)) {
                  this.fold(state, state.pending);
                }
              }
              state.pending = Buffer.alloc(0);
              state.skip = false;
            }
            if (index === chunk.length) break;
            start = index + 1;
          }
          if (performance.now() - yieldedAt >= 4) {
            await new Promise<void>((resolve) => { setImmediate(resolve); });
            signal?.throwIfAborted();
            yieldedAt = performance.now();
          }
        }
        if (state.offset !== end + 1) throw new Error('Incomplete model switch queue source read');
        if (!drainAllSlices) break;
        if (signal?.aborted === true) throw signal.reason;
      }
      const after = await this.source(scope, pinned);
      if (!this.canAppend(source, after) || after.size < state.watermark ||
        await this.prefixProof(scope, state.watermark, pinned) !== state.proof) this.invalidate(scope);
      const verified = await this.source(scope, pinned);
      if (!this.canAppend(after, verified)) this.invalidate(scope);
      state.source = verified;
      if (state.offset >= state.watermark) {
        state.complete = true;
        if (!state.skip && state.pending.length > 0) {
          try { this.fold(state, state.pending); }
          catch (error) {
            if (error instanceof SyntaxError && verified.size > state.watermark) throw new ModelSwitchQueuePreparingError();
            throw error;
          }
          state.pending = Buffer.alloc(0);
        }
      }
      if (!state.complete) throw new ModelSwitchQueuePreparingError();
      return this.projectSwitches(state);
    } finally {
      ownedPinned?.close();
    }
  }
}
