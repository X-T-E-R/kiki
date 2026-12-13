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

function retireModelSwitch(state: Map<string, QueuedModelSwitch>, operationId: string): void {
  const entry = state.get(operationId);
  if (entry === undefined || (entry.receipt.state !== 'failed' && entry.receipt.state !== 'cancelled')) return;
  state.delete(operationId);
  state.set(operationId, entry);
  const retired: string[] = [];
  for (const [id, { receipt }] of state) {
    if (receipt.state === 'failed' || receipt.state === 'cancelled') retired.push(id);
  }
  for (let i = 0; i < retired.length - MODEL_SWITCH_TERMINAL_RETENTION; i++) state.delete(retired[i]!);
}

export const modelSwitchQueueKey = defineState('prompt.modelSwitches', (): Map<string, QueuedModelSwitch> => new Map())
  .replayable({ schema: z.map(z.string(), z.custom<QueuedModelSwitch>()) })
  .on(ModelSwitchQueued, (state, event) => { state.set(event.entry.input.operationId, event.entry); })
  .on(ModelSwitchQueueStatus, (state, event) => {
    const entry = state.get(event.operationId);
    if (entry === undefined) return;
    state.set(event.operationId, { ...entry, receipt: event.receipt });
    retireModelSwitch(state, event.operationId);
  });

registerEvent2Class(ModelSwitchQueued);
registerEvent2Class(ModelSwitchQueueStatus);
