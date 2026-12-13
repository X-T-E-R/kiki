import { z } from 'zod';
import { Event2, registerEvent2Class } from '#/app/event/event2';
import { defineState } from '#/state/state';
import type { ModelSwitchInput, ModelSwitchReceipt } from '#/agent/modelSwitch/modelSwitch';

export interface QueuedModelSwitch {
  readonly input: ModelSwitchInput;
  readonly receipt: ModelSwitchReceipt;
  readonly revision: number;
  readonly originalBinding: { readonly model: string; readonly thinking: string };
  readonly placement?: 'setting';
}

export class ModelSwitchQueued extends Event2<{ entry: QueuedModelSwitch; queueIndex: number }> {
  declare readonly entry: QueuedModelSwitch;
  declare readonly queueIndex: number;
  static override readonly type = 'prompt.model_switch_queued';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = z.object({ entry: z.custom<QueuedModelSwitch>(), queueIndex: z.number().int().nonnegative() });
}

export class ModelSwitchQueueStatus extends Event2<{ operationId: string; receipt: ModelSwitchReceipt }> {
  declare readonly operationId: string;
  declare readonly receipt: ModelSwitchReceipt;
  static override readonly type = 'prompt.model_switch_status';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = z.object({ operationId: z.string().min(1), receipt: z.custom<ModelSwitchReceipt>() });
}

export const MODEL_SWITCH_TERMINAL_RETENTION = 64;

interface ModelSwitchQueueState {
  entries: Map<string, QueuedModelSwitch>;
  dependencies: Map<string, string>;
}

function retireModelSwitch(state: ModelSwitchQueueState, operationId: string): void {
  const entry = state.entries.get(operationId);
  if (entry === undefined || (entry.receipt.state !== 'failed' && entry.receipt.state !== 'cancelled')) return;
  const needed = new Set(state.dependencies.values());
  if (needed.has(operationId)) return;
  state.entries.delete(operationId);
  state.entries.set(operationId, entry);
  const retired: string[] = [];
  for (const [id, { receipt }] of state.entries) {
    if ((receipt.state === 'failed' || receipt.state === 'cancelled') && !needed.has(id)) retired.push(id);
  }
  for (let i = 0; i < retired.length - MODEL_SWITCH_TERMINAL_RETENTION; i++) state.entries.delete(retired[i]!);
}

export function setSwitchDependency(state: ModelSwitchQueueState, promptId: string, operationId?: string): void {
  const previous = state.dependencies.get(promptId);
  if (previous === operationId) return;
  if (operationId === undefined) state.dependencies.delete(promptId);
  else state.dependencies.set(promptId, operationId);
  if (previous !== undefined) retireModelSwitch(state, previous);
}

export const modelSwitchQueueKey = defineState('prompt.modelSwitches', (): ModelSwitchQueueState => ({ entries: new Map(), dependencies: new Map() }))
  .replayable({ schema: z.custom<ModelSwitchQueueState>().refine(state => state?.entries instanceof Map && state.dependencies instanceof Map) })
  .on(ModelSwitchQueued, (state, event) => { state.entries.set(event.entry.input.operationId, event.entry); })
  .on(ModelSwitchQueueStatus, (state, event) => {
    const entry = state.entries.get(event.operationId);
    if (entry === undefined) return;
    state.entries.set(event.operationId, { ...entry, receipt: event.receipt });
    retireModelSwitch(state, event.operationId);
  });

registerEvent2Class(ModelSwitchQueued);
registerEvent2Class(ModelSwitchQueueStatus);
