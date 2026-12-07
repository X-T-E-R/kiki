import { describe, expect, it } from 'vitest';

import {
  MODEL_SWITCH_QUEUE_ID_PREFIX,
  isModelSwitchQueueId,
  isTimingReadyForTasks,
  mergeSessionQueueRows,
  modelSwitchOperationIdFromQueueId,
  pendingModelSwitchChange,
  projectSessionQueue,
  resolveCanonicalMoveTargetIndex,
} from './modelSwitchQueue';

describe('model switch queue ids', () => {
  it('recognises the engine reserved prefix and recovers the operation id', () => {
    const id = `${MODEL_SWITCH_QUEUE_ID_PREFIX}op-42`;
    expect(isModelSwitchQueueId(id)).toBe(true);
    expect(modelSwitchOperationIdFromQueueId(id)).toBe('op-42');
    expect(isModelSwitchQueueId('prompt-1')).toBe(false);
    expect(isModelSwitchQueueId('')).toBe(false);
  });
});

describe('mergeSessionQueueRows', () => {
  it('interleaves a switch at its shared slot between messages', () => {
    const rows = mergeSessionQueueRows(
      [
        { promptId: 'a', queuePosition: 0 },
        { promptId: 'b', queuePosition: 2 },
      ],
      [{ operationId: 'op', queueIndex: 1 }],
    );
    expect(rows).toEqual([
      { kind: 'message', promptId: 'a' },
      { kind: 'modelSwitch', operationId: 'op' },
      { kind: 'message', promptId: 'b' },
    ]);
  });

  it('keeps messages without a known position after every indexed item', () => {
    const rows = mergeSessionQueueRows(
      [
        { promptId: 'posed', queuePosition: 0 },
        { promptId: 'echoed' },
      ],
      [{ operationId: 'op', queueIndex: 1 }],
    );
    expect(rows.map((row) => (row.kind === 'message' ? row.promptId : row.operationId)))
      .toEqual(['posed', 'op', 'echoed']);
  });

  it('keeps a switch queued after a locally echoed message behind it', () => {
    const rows = mergeSessionQueueRows(
      [{ promptId: 'echoed' }],
      [{ operationId: 'op', queueIndex: 1 }],
    );
    expect(rows.map((row) => (row.kind === 'message' ? row.promptId : row.operationId)))
      .toEqual(['echoed', 'op']);
  });

  it('keeps several switches in queue order and messages in state order', () => {
    const rows = mergeSessionQueueRows(
      [
        { promptId: 'a', queuePosition: 0 },
        { promptId: 'b', queuePosition: 3 },
      ],
      [
        { operationId: 'op-2', queueIndex: 4 },
        { operationId: 'op-1', queueIndex: 2 },
      ],
    );
    expect(rows.map((row) => (row.kind === 'message' ? row.promptId : row.operationId)))
      .toEqual(['a', 'op-1', 'b', 'op-2']);
  });

  it('returns messages unchanged when nothing is queued', () => {
    const rows = mergeSessionQueueRows([{ promptId: 'a' }, { promptId: 'b', queuePosition: 5 }], []);
    expect(rows).toEqual([
      { kind: 'message', promptId: 'a' },
      { kind: 'message', promptId: 'b' },
    ]);
  });
});

describe('pendingModelSwitchChange', () => {
  it.each(['high', undefined])('treats clearing %s to the default as an effort change', originalThinking => {
    expect(pendingModelSwitchChange({ from: 'example/model', to: 'example/model', mode: 'direct', originalThinking, targetThinking: null })).toBe('effort');
  });
  it('names only a real same-model effort difference as reasoning', () => {
    expect(pendingModelSwitchChange({ from: 'example/model', to: 'example/model', mode: 'direct', originalThinking: 'high', targetThinking: 'max' })).toBe('effort');
    expect(pendingModelSwitchChange({ from: 'example/old', to: 'example/new', mode: 'direct', originalThinking: 'high', targetThinking: 'max' })).toBe('model');
    expect(pendingModelSwitchChange({ from: 'example/model', to: 'example/model', mode: 'direct', targetThinking: 'max' })).toBe('binding');
    expect(pendingModelSwitchChange({ from: 'example/model', to: 'example/model', mode: 'direct', originalThinking: 'max', targetThinking: 'max' })).toBe('binding');
  });
  it.each(['fresh', 'compact'] as const)('keeps unchanged-effort %s as a context change', mode => {
    expect(pendingModelSwitchChange({ from: 'example/model', to: 'example/model', mode, originalThinking: 'high', targetThinking: 'high' })).toBe(mode);
  });
});

describe('projectSessionQueue & resolveCanonicalMoveTargetIndex', () => {
  it('classifies Ready, Waiting, and Needs-Review bands with engine-parity task rules and narrow edit hold', () => {
    const tasks = [
      { status: 'running', kind: 'subagent' },
      { status: 'running', kind: 'bash', lifetime: 'service' },
      { status: 'running', kind: 'question' },
    ];
    expect(isTimingReadyForTasks('agent_idle', tasks)).toBe(true);
    expect(isTimingReadyForTasks('subagents_done', tasks)).toBe(false);
    expect(isTimingReadyForTasks('tasks_done', tasks)).toBe(false);
    expect(isTimingReadyForTasks('tasks_done', [
      { status: 'running', kind: 'bash', lifetime: 'service' },
      { status: 'running', kind: 'question' },
    ])).toBe(true);
    expect(isTimingReadyForTasks('tasks_done', [
      { status: 'running', kind: 'media', lifetime: 'finite' },
    ])).toBe(false);

    const projection = projectSessionQueue({
      messages: [
        { promptId: 'wait-sub', queuePosition: 0, appendTiming: 'subagents_done' },
        { promptId: 'ready-idle', queuePosition: 1, appendTiming: 'agent_idle' },
        { promptId: 'review-ext', queuePosition: 2, appendTiming: 'agent_idle', deliveryReason: 'external_retry' },
        { promptId: 'review-int', queuePosition: 3, appendTiming: 'agent_idle', deliveryReason: 'interrupted_turn' },
      ],
      tasks,
      editingItemId: 'wait-sub',
    });

    expect(projection.ready.map((row) => row.itemId)).toEqual(['ready-idle']);
    expect(projection.waiting.map((row) => row.itemId)).toEqual(['wait-sub']);
    expect(projection.review.map((row) => row.itemId)).toEqual(['review-ext', 'review-int']);
    expect(projection.nextToRunId).toBe('ready-idle');
    expect(projection.editHoldBlocksTail).toBe(false);
    expect(projection.rows.find((row) => row.itemId === 'ready-idle')?.editHeld).toBe(false);

    const onlyWaiting = projectSessionQueue({
      messages: [{ promptId: 'sole-wait', queuePosition: 0, appendTiming: 'subagents_done' }],
      tasks,
    });
    expect(onlyWaiting.ready).toEqual([]);
    expect(onlyWaiting.nextToRunId).toBeUndefined();

    expect(resolveCanonicalMoveTargetIndex(projection.rows, 'ready-idle', 'wait-sub', 'before')).toBe(0);
    expect(resolveCanonicalMoveTargetIndex(projection.rows, 'wait-sub', 'ready-idle', 'after')).toBe(1);
  });
});
