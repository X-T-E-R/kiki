import { produce } from 'immer';
import { describe, expect, it } from 'vitest';

import {
  ContextAppendLoopEvent,
  ContextApplyCompaction,
  ContextClear,
  ContextUndo,
} from '#/agent/contextMemory/contextEvents';
import type { Event2, Event2Class } from '#/app/event/event2';
import type { FoldContext } from '#/state/state';
import {
  hasUnfinishedTurn,
  TurnCancel,
  TurnEnded,
  turnKey,
  TurnPrompt,
  TurnSteer,
  upgradeLegacyTurnCheckpoint,
  type TurnModelState,
} from '#/agent/loop/turnOps';

const foldContext: FoldContext = {
  silent: false,
  checkpoint: () => {},
  clearCheckpoints: () => {},
  undoToCheckpoint: () => {},
  emit: () => {},
};

function fold(s: TurnModelState, event: Event2): TurnModelState {
  const entry = turnKey.replayable.folds.get(event.constructor as Event2Class);
  if (entry === undefined) throw new Error(`turn model fold not registered for '${event.type}'`);
  return produce(s, (draft) => entry(draft, event, foldContext) as void);
}

function foldLoopEvent(s: TurnModelState, turnId: string): TurnModelState {
  return fold(s, new ContextAppendLoopEvent({ event: { type: 'step.begin', uuid: 'step-0', turnId } }));
}

describe('turnKey lastEnded', () => {
  it('keeps the stored outcome across prompts and queued cancels', () => {
    let s = turnKey.initial();
    s = fold(s, new TurnPrompt({ input: [], origin: { kind: 'user' } }));
    s = fold(s, new TurnEnded({ turnId: 0, reason: 'failed', durationMs: 10 }));
    expect(s.lastEnded).toMatchObject({ turnId: 0, reason: 'failed' });
    s = fold(s, new TurnPrompt({ input: [], origin: { kind: 'user' } }));
    expect(s.lastEnded?.reason).toBe('failed');
    s = fold(s, new TurnCancel({ turnId: 1, target: 'queued' }));
    expect(s.lastEnded?.reason).toBe('failed');
    s = fold(s, new TurnEnded({ turnId: 1, reason: 'completed' }));
    expect(s.lastEnded).toMatchObject({ turnId: 1, reason: 'completed' });
  });

  it('clears the stored outcome once a newer turn starts producing', () => {
    let s = turnKey.initial();
    s = fold(s, new TurnPrompt({ input: [], origin: { kind: 'user' } }));
    s = fold(s, new TurnEnded({ turnId: 0, reason: 'failed' }));
    s = fold(s, new TurnPrompt({ input: [], origin: { kind: 'user' } }));
    s = foldLoopEvent(s, '1');
    expect(s.lastEnded).toBeUndefined();
  });

  it('keeps the stored outcome on the same turn’s own events', () => {
    let s = turnKey.initial();
    s = fold(s, new TurnPrompt({ input: [], origin: { kind: 'user' } }));
    s = foldLoopEvent(s, '0');
    s = fold(s, new TurnEnded({ turnId: 0, reason: 'completed' }));
    s = foldLoopEvent(s, '0');
    expect(s.lastEnded?.reason).toBe('completed');
  });

  it('clears the stored outcome when an undo rewinds the turn it describes', () => {
    let s = turnKey.initial();
    s = fold(s, new TurnPrompt({ input: [], origin: { kind: 'user' } }));
    s = fold(s, new TurnEnded({ turnId: 0, reason: 'completed', durationMs: 10 }));
    s = fold(s, new TurnPrompt({ input: [], origin: { kind: 'user' } }));
    s = fold(s, new TurnEnded({ turnId: 1, reason: 'cancelled', durationMs: 10 }));
    expect(s.lastEnded?.reason).toBe('cancelled');
    s = fold(s, new ContextUndo({ count: 1 }));
    expect(s.anchorTurnIds).toEqual([0]);
    expect(s.lastEnded).toBeUndefined();
    expect(hasUnfinishedTurn(s)).toBe(false);

    const crashed = fold(s, new TurnPrompt({ input: [], origin: { kind: 'user' } }));
    expect(hasUnfinishedTurn(crashed)).toBe(true);
  });

  it('keeps the stored outcome when an undo rewinds only later turns', () => {
    let s = turnKey.initial();
    s = fold(s, new TurnPrompt({ input: [], origin: { kind: 'user' } }));
    s = fold(s, new TurnEnded({ turnId: 0, reason: 'completed', durationMs: 10 }));
    s = fold(s, new TurnPrompt({ input: [], origin: { kind: 'user' } }));
    s = fold(s, new ContextUndo({ count: 1 }));
    expect(s.lastEnded).toMatchObject({ turnId: 0, reason: 'completed' });
  });

  it('clears the stored outcome when the undo count exceeds the tracked anchors', () => {
    let s = turnKey.initial();
    s = fold(s, new TurnPrompt({ input: [], origin: { kind: 'user' } }));
    s = fold(s, new TurnEnded({ turnId: 0, reason: 'cancelled', durationMs: 10 }));
    s = fold(s, new ContextUndo({ count: 2 }));
    expect(s.anchorTurnIds).toEqual([]);
    expect(s.lastEnded).toBeUndefined();
  });

  it('starts without a stored outcome', () => {
    expect(turnKey.initial().lastEnded).toBeUndefined();
  });
});

describe('turnKey task wake holds', () => {
  it('keeps cancelled owners held through autonomous work and clears them after a successful authorized turn', () => {
    let s = fold(turnKey.initial(), new TurnEnded({ turnId: 2, reason: 'cancelled' }));
    expect(s.nextTurnId).toBe(3);
    s = fold(s, new TurnPrompt({ input: [], origin: { kind: 'user' } }));
    s = fold(s, new TurnEnded({ turnId: 3, reason: 'cancelled' }));
    s = fold(s, new TurnPrompt({ input: [], origin: { kind: 'system_trigger', name: 'goal_continuation' } }));
    s = fold(s, new TurnEnded({ turnId: 4, reason: 'completed' }));
    expect(s.heldCancelledTurns).toEqual({ 2: true, 3: true });
    s = fold(s, new TurnPrompt({ input: [], origin: { kind: 'user' } }));
    s = fold(s, new ContextApplyCompaction({ summary: 'summary', compactedCount: 2 }));
    s = fold(s, new TurnEnded({ turnId: 5, reason: 'completed' }));
    expect(s.heldCancelledTurns).toEqual({});
  });
});

describe('turnKey anchorTurnIds', () => {
  const cronOrigin = {
    kind: 'cron_job',
    jobId: 'j1',
    cron: '0 9 * * *',
    recurring: true,
    coalescedCount: 0,
    stale: false,
  } as const;

  it('records target undo-anchor origins and skips non-anchor turns', () => {
    let s = turnKey.initial();
    s = fold(s, new TurnPrompt({ input: [], origin: { kind: 'user' } }));
    s = fold(s, new TurnPrompt({ input: [], origin: cronOrigin }));
    s = fold(
      s,
      new TurnPrompt({
        input: [],
        origin: {
          kind: 'plugin_command',
          activationId: 'a1',
          pluginId: 'p',
          commandName: 'c',
          trigger: 'user-slash',
        },
      }),
    );
    s = fold(
      s,
      new TurnPrompt({
        input: [],
        origin: {
          kind: 'agent_message',
          messageId: 'm1',
          senderAgentId: 'peer',
          senderTaskName: 'task',
        },
      }),
    );
    expect(s.anchorTurnIds).toEqual([0, 2, 3]);
  });

  it('records the explicit consumed turn id and cancelled-queue holes', () => {
    let s = turnKey.initial();
    s = fold(s, new TurnPrompt({ turnId: 4, input: [], origin: { kind: 'user' } }));
    s = fold(s, new TurnCancel({ turnId: 5, target: 'queued' }));
    s = fold(s, new TurnPrompt({ turnId: 6, input: [], origin: { kind: 'user' } }));
    expect(s.anchorTurnIds).toEqual([4, 6]);
  });

  it('drops trailing anchors on undo and resets on compaction and clear', () => {
    let s = turnKey.initial();
    s = fold(s, new TurnPrompt({ input: [], origin: { kind: 'user' } }));
    s = fold(s, new TurnPrompt({ input: [], origin: { kind: 'user' } }));
    s = fold(s, new ContextUndo({ count: 1 }));
    expect(s.anchorTurnIds).toEqual([0]);

    s = fold(s, new ContextApplyCompaction({ summary: 'summary', compactedCount: 2 }));
    expect(s.anchorTurnIds).toEqual([]);

    s = fold(s, new TurnPrompt({ input: [], origin: { kind: 'user' } }));
    s = fold(s, new ContextClear({}));
    expect(s.anchorTurnIds).toEqual([]);
  });
});

describe('TurnEnded serialization', () => {
  it('emits the op record shape without the bus-only interruptReason', () => {
    const event = new TurnEnded(
      { turnId: 3, reason: 'cancelled', durationMs: 12, interruptReason: 'user_cancelled' },
      42,
    );
    expect(event.serialize()).toEqual({
      type: 'turn.ended',
      turnId: 3,
      reason: 'cancelled',
      durationMs: 12,
      time: 42,
    });
  });

  it('omits absent optional fields from the record', () => {
    const event = new TurnEnded({ turnId: 0, reason: 'completed' }, 7);
    expect(event.serialize()).toEqual({
      type: 'turn.ended',
      turnId: 0,
      reason: 'completed',
      time: 7,
    });
  });

  it('rejects pre-upgrade turn checkpoints lacking openTurnIds so canonical replay rebuilds undo state', () => {
    const legacyCheckpoint = {
      nextTurnId: 2,
      cancelledTurnIds: [],
      heldCancelledTurns: {},
      anchorTurnIds: [0],
      activeTurnIds: [0],
      lastEnded: undefined,
    };
    expect(turnKey.replayable.schema.safeParse(legacyCheckpoint).success).toBe(false);
    expect(turnKey.replayable.schema.safeParse({ ...legacyCheckpoint, openTurnIds: [] }).success).toBe(true);
  });

  it('strictly rejects legacy turn checkpoints lacking heldCancelledTurns or openTurnIds in schema', () => {
    const legacyQuiescent = {
      nextTurnId: 1194,
      cancelledTurnIds: [],
      anchorTurnIds: [],
      lastEnded: { turnId: 1193, reason: 'completed' as const, durationMs: 100 },
    };
    expect(turnKey.replayable.schema.safeParse(legacyQuiescent).success).toBe(false);
    expect(
      turnKey.replayable.schema.safeParse({ ...legacyQuiescent, heldCancelledTurns: {} }).success,
    ).toBe(false);
    expect(
      turnKey.replayable.schema.safeParse({ ...legacyQuiescent, openTurnIds: [] }).success,
    ).toBe(false);
  });

  it('reconstructs exact heldCancelledTurns and openTurnIds from journal history for the cancelled-then-autonomous-compacted counterexample', async () => {
    const records = [
      new TurnPrompt({ turnId: 0, input: [], origin: { kind: 'user' } }).serialize(),
      new TurnEnded({ turnId: 0, reason: 'cancelled' }).serialize(),
      new TurnPrompt({ turnId: 1, input: [], origin: { kind: 'system_trigger', name: 'goal_continuation' } }).serialize(),
      new TurnEnded({ turnId: 1, reason: 'completed' }).serialize(),
      new ContextApplyCompaction({ summary: 'summary', compactedCount: 2 }).serialize(),
    ];
    const journal = Buffer.from(records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    const legacyRaw = {
      nextTurnId: 2,
      cancelledTurnIds: [],
      anchorTurnIds: [],
      lastEnded: { turnId: 1, reason: 'completed' as const },
    };

    const upgraded = await upgradeLegacyTurnCheckpoint(legacyRaw, {
      offset: journal.byteLength,
      readJournalRange: async (start, end) => journal.subarray(start, end),
    });

    expect(upgraded).toBeDefined();
    expect(upgraded?.heldCancelledTurns).toEqual({ 0: true });
    expect(upgraded?.openTurnIds).toEqual([]);
    expect(turnKey.replayable.schema.safeParse(upgraded).success).toBe(true);
  });

  it('proves heldCancelledTurns from a suffix authorized-completion barrier without reading prior bytes and fails closed when no barrier exists', async () => {
    const paddingPrefix = Buffer.from(`${JSON.stringify({ type: 'usage.recorded', pad: 'x'.repeat(1024) })}\n`.repeat(20), 'utf8');
    const suffixRecords = [
      new TurnPrompt({ turnId: 10, input: [], origin: { kind: 'task', taskId: 't10', status: 'completed', notificationId: 'n10' } }).serialize(),
      new TurnSteer({ turnId: 10, input: [], origin: { kind: 'user' } }).serialize(),
      new TurnEnded({ turnId: 10, reason: 'completed' }).serialize(),
      new TurnPrompt({ turnId: 11, input: [], origin: { kind: 'user' } }).serialize(),
      new TurnEnded({ turnId: 11, reason: 'cancelled' }).serialize(),
      new TurnPrompt({ turnId: 12, input: [], origin: { kind: 'system_trigger', name: 'goal_continuation' } }).serialize(),
      new TurnEnded({ turnId: 12, reason: 'completed' }).serialize(),
      new ContextApplyCompaction({ summary: 's', compactedCount: 4 }).serialize(),
    ];
    const suffixBuf = Buffer.from(suffixRecords.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    const fullBuf = Buffer.concat([paddingPrefix, suffixBuf]);
    const legacyRaw = {
      nextTurnId: 13,
      cancelledTurnIds: [],
      anchorTurnIds: [],
      lastEnded: { turnId: 12, reason: 'completed' as const },
    };

    let readStart = fullBuf.byteLength;
    const upgraded = await upgradeLegacyTurnCheckpoint(legacyRaw, {
      offset: fullBuf.byteLength,
      readJournalRange: async (start, end) => {
        readStart = Math.min(readStart, start);
        if (start === 0) return Buffer.concat([Buffer.from('{"type":"noise"}\n'), fullBuf.subarray(17, end)]);
        return fullBuf.subarray(start, end);
      },
    });
    expect(upgraded?.heldCancelledTurns).toEqual({ 11: true });
    expect(upgraded?.openTurnIds).toEqual([]);

    const unprovable = await upgradeLegacyTurnCheckpoint(legacyRaw, {
      offset: 70 * 1024 * 1024,
      readJournalRange: async (start, end) => Buffer.alloc(end - start, 0x0a),
    });
    expect(unprovable).toBeUndefined();
  });

  it.each([0, 5 * 1024 * 1024 + 128])('preserves recoveryTurnId across legacy turn checkpoint upgrade (prefixBytes=%i) so completing recovery clears prior open turns', async (prefixBytes) => {
    const events = [
      new TurnPrompt({ turnId: 0, input: [], origin: { kind: 'user' } }),
      new TurnEnded({ turnId: 0, reason: 'completed' }),
      new ContextApplyCompaction({ summary: 'compacted', compactedCount: 1 }),
      new TurnPrompt({ turnId: 1, input: [], origin: { kind: 'user' } }),
      new TurnPrompt({ turnId: 2, input: [], origin: { kind: 'system_trigger', name: 'interruption_recovery' } }),
    ];
    let canonical = turnKey.initial();
    for (const ev of events) {
      canonical = fold(canonical, ev);
    }
    expect(canonical.openTurnIds).toEqual([1, 2]);
    expect(canonical.recoveryTurnId).toBe(2);

    const legacyRaw = {
      nextTurnId: canonical.nextTurnId,
      cancelledTurnIds: [...canonical.cancelledTurnIds],
      heldCancelledTurns: { ...canonical.heldCancelledTurns },
      authorizedInputTurnId: canonical.authorizedInputTurnId,
      anchorTurnIds: [...canonical.anchorTurnIds],
      activeTurnIds: [...(canonical.activeTurnIds ?? [])],
      lastEnded: canonical.lastEnded,
    };

    const suffixBuf = Buffer.from(events.map((ev) => JSON.stringify(ev.serialize())).join('\n') + '\n', 'utf8');
    const padLine = Buffer.from(`${JSON.stringify({ type: 'usage.recorded', pad: 'x'.repeat(2048) })}\n`, 'utf8');
    const padCount = prefixBytes === 0 ? 0 : Math.ceil(prefixBytes / padLine.byteLength);
    const totalPrefixBytes = padCount * padLine.byteLength;
    const totalOffset = totalPrefixBytes + suffixBuf.byteLength;

    let minReadStart = totalOffset;
    const upgraded = await upgradeLegacyTurnCheckpoint(legacyRaw, {
      offset: totalOffset,
      readJournalRange: async (start, end) => {
        minReadStart = Math.min(minReadStart, start);
        const out = Buffer.alloc(end - start);
        let pos = start;
        let outPos = 0;
        if (pos < totalPrefixBytes) {
          const prefixEnd = Math.min(end, totalPrefixBytes);
          while (pos < prefixEnd) {
            const lineOffset = pos % padLine.byteLength;
            const take = Math.min(prefixEnd - pos, padLine.byteLength - lineOffset);
            padLine.copy(out, outPos, lineOffset, lineOffset + take);
            pos += take;
            outPos += take;
          }
        }
        if (pos < end) {
          const suffixStart = pos - totalPrefixBytes;
          const take = end - pos;
          suffixBuf.copy(out, outPos, suffixStart, suffixStart + take);
        }
        return out;
      },
    });

    expect(upgraded).toBeDefined();
    if (prefixBytes > 0) {
      expect(minReadStart).toBeGreaterThan(0);
    }
    expect(upgraded?.openTurnIds).toEqual([1, 2]);
    expect(upgraded?.recoveryTurnId).toBe(2);

    const canonicalAfterEnd = fold(canonical, new TurnEnded({ turnId: 2, reason: 'completed' }));
    const upgradedAfterEnd = fold(upgraded!, new TurnEnded({ turnId: 2, reason: 'completed' }));
    expect(upgradedAfterEnd.openTurnIds).toEqual([]);
    expect(upgradedAfterEnd.recoveryTurnId).toBeUndefined();
    expect(hasUnfinishedTurn(upgradedAfterEnd)).toBe(false);
    expect(upgradedAfterEnd).toEqual(canonicalAfterEnd);
  });
});
