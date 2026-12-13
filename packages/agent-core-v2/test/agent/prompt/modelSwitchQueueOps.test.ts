import { describe, expect, it } from 'vitest';
import { ModelSwitchQueued, ModelSwitchQueueStatus, modelSwitchQueueKey, MODEL_SWITCH_TERMINAL_RETENTION } from '#/agent/prompt/modelSwitchQueueOps';
import type { QueuedModelSwitch } from '#/agent/prompt/modelSwitchQueueOps';

function entry(operationId: string, state: 'pending' | 'completed' | 'failed' | 'cancelled'): QueuedModelSwitch {
  return {
    input: { operationId, model: 'example/new-model', mode: 'direct' },
    receipt: { operationId, agentId: 'main', state, fromModel: 'example/old-model', toModel: 'example/new-model', mode: 'direct' },
    revision: 0,
    originalBinding: { model: 'example/old-model', thinking: 'off' },
  };
}

function queued(operationId: string): ModelSwitchQueued {
  return new ModelSwitchQueued({ entry: entry(operationId, 'pending'), queueIndex: 0 });
}

function status(operationId: string, state: 'completed' | 'failed' | 'cancelled'): ModelSwitchQueueStatus {
  return new ModelSwitchQueueStatus({ operationId, receipt: entry(operationId, state).receipt });
}

function replay(events: readonly (ModelSwitchQueued | ModelSwitchQueueStatus)[]): Map<string, QueuedModelSwitch> {
  const state = { entries: new Map<string, QueuedModelSwitch>(), dependencies: new Map<string, string>() };
  const folds = modelSwitchQueueKey.replayable.folds;
  const ctx = { silent: false, checkpoint: () => {}, clearCheckpoints: () => {}, undoToCheckpoint: () => undefined, emit: () => {} };
  for (const event of events) {
    if (event instanceof ModelSwitchQueued) folds.get(ModelSwitchQueued)!(state, event, ctx);
    else folds.get(ModelSwitchQueueStatus)!(state, event, ctx);
  }
  return state.entries;
}

describe('modelSwitchQueueOps terminal retention', () => {
  it('evicts the oldest failed and cancelled entries beyond the retention cap while never evicting completed', () => {
    const events: (ModelSwitchQueued | ModelSwitchQueueStatus)[] = [];
    for (let i = 0; i < 8; i++) events.push(queued(`done-${i}`), status(`done-${i}`, 'completed'));
    const failures = MODEL_SWITCH_TERMINAL_RETENTION + 2;
    for (let i = 0; i < failures; i++) events.push(queued(`failed-${i}`), status(`failed-${i}`, i % 2 === 0 ? 'failed' : 'cancelled'));
    const state = replay(events);
    expect(state.size).toBe(MODEL_SWITCH_TERMINAL_RETENTION + 8);
    for (let i = 0; i < 8; i++) expect(state.has(`done-${i}`)).toBe(true);
    expect(state.has('failed-0')).toBe(false);
    expect(state.has('failed-1')).toBe(false);
    expect(state.has(`failed-${failures - 1}`)).toBe(true);
    const remaining = [...state.values()].filter((item) => item.receipt.state === 'failed' || item.receipt.state === 'cancelled');
    expect(remaining).toHaveLength(MODEL_SWITCH_TERMINAL_RETENTION);
  });

  it('keeps non-terminal entries out of the eviction budget and survives replay deterministically', () => {
    const events: (ModelSwitchQueued | ModelSwitchQueueStatus)[] = [queued('still-pending')];
    for (let i = 0; i < MODEL_SWITCH_TERMINAL_RETENTION; i++) events.push(queued(`failed-${i}`), status(`failed-${i}`, 'failed'));
    const state = replay(events);
    expect(state.has('still-pending')).toBe(true);
    expect([...state.values()].filter((item) => item.receipt.state === 'failed')).toHaveLength(MODEL_SWITCH_TERMINAL_RETENTION);
  });
});
