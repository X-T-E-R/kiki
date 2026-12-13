/* oxlint-disable typescript-eslint/no-unsafe-declaration-merging, eslint-plugin-import/namespace */
import { z } from 'zod';
import { castDraft } from 'immer';
import { promptDeliveryReasonSchema, promptDeliveryStateSchema } from '@kiki/protocol';

import { Event2 } from '#/app/event/event2';
import { defineState, type PartsTransformer } from '#/state/state';
import { ContextUndo } from '#/agent/contextMemory/contextEvents';
import type { ContextMessage } from '#/agent/contextMemory/types';
import { PromptOutcomeCommitted } from './promptReplay';

const promptAcceptedSchema = z.object({ promptId: z.string().min(1) });

export class PromptAccepted extends Event2<z.infer<typeof promptAcceptedSchema>> {
  static override readonly type = 'prompt.accepted';
  static override readonly durable = true;
  static override readonly schema = promptAcceptedSchema;
}
export interface PromptAccepted extends z.infer<typeof promptAcceptedSchema> {}

export const promptAdmissionKey = defineState('promptAdmission', (): Map<string, true> => new Map())
  .replayable({ schema: z.map(z.string(), z.literal(true)) })
  .on(PromptAccepted, (state, event) => {
    if (state.has(event.promptId)) return state;
    state.set(event.promptId, true);
  })
  .on(ContextUndo, (state, { replacementPrompt }) => {
    if (replacementPrompt !== undefined) state.set(replacementPrompt.promptId, true);
  });

export const promptRetryReceiptSchema = z.object({
  status: z.enum(['running', 'queued', 'blocked']),
  createdAt: z.string(),
  appendTiming: z.enum(['agent_idle', 'subagents_done', 'tasks_done']),
  revision: z.number().int().nonnegative(),
  userMessageId: z.string().optional(),
  message: z.custom<ContextMessage>().optional(),
  origin: z.custom<ContextMessage['origin']>().optional(),
  resolvedParts: z.array(z.object({ index: z.number().int().nonnegative(), content: z.custom<ContextMessage['content']>() })).optional(),
  deliveryState: promptDeliveryStateSchema.optional(),
  deliveryReason: promptDeliveryReasonSchema.optional(),
  execution: z.custom<import('./prompt').PromptExecutionBinding>().optional(),
  deferredDisabledTools: z.array(z.string()).optional(),
  contentRanges: z.array(z.object({ index: z.number().int().nonnegative(), start: z.number().int().nonnegative(), end: z.number().int().nonnegative() })).optional(),
});

export type PromptRetryReceipt = z.infer<typeof promptRetryReceiptSchema>;

const promptRetryCommittedSchema = z.object({
  promptId: z.string().min(1),
  fingerprint: z.string().min(1),
  receipt: promptRetryReceiptSchema,
});

export class PromptRetryCommitted extends Event2<z.infer<typeof promptRetryCommittedSchema>> {
  static override readonly type = 'prompt.retry_committed';
  static override readonly durable = true;
  static override readonly schema = promptRetryCommittedSchema;
}
export interface PromptRetryCommitted extends z.infer<typeof promptRetryCommittedSchema> {}

export const PROMPT_RETRY_TERMINAL_RETENTION = 32;
const PROMPT_RETRY_FULL_TERMINAL_RETENTION = 4;

type PromptRetryEntry = {
  readonly fingerprint: string;
  readonly receipt: PromptRetryReceipt;
  readonly settled?: true;
};

type PromptRetryState = Map<string, PromptRetryEntry>;

function evictSettledRetryReceipts(state: PromptRetryState): void {
  const settled: string[] = [];
  const settledFull: string[] = [];
  for (const [id, entry] of state) {
    if (entry.settled !== true) continue;
    settled.push(id);
    if (entry.receipt.message !== undefined) settledFull.push(id);
  }
  const droppedFull = Math.max(0, settledFull.length - PROMPT_RETRY_FULL_TERMINAL_RETENTION);
  for (let i = 0; i < droppedFull; i++) state.delete(settledFull[i]!);
  let overflow = settled.length - droppedFull - PROMPT_RETRY_TERMINAL_RETENTION;
  for (let i = 0; overflow > 0 && i < settled.length; i++) {
    if (state.delete(settled[i]!)) overflow--;
  }
}

async function transformRetryState(state: PromptRetryState, transform: PartsTransformer): Promise<PromptRetryState> {
  let updated: PromptRetryState | undefined;
  for (const [id, entry] of state) {
    const { message, resolvedParts } = entry.receipt;
    if (message !== undefined) {
      const content = await transform(message.content);
      if (content === message.content) continue;
      updated ??= new Map(state);
      updated.set(id, { ...entry, receipt: { ...entry.receipt, message: { ...message, content: [...content] as ContextMessage['content'] } } });
    } else if (resolvedParts !== undefined) {
      const parts = [];
      for (const part of resolvedParts) {
        const content = await transform(part.content);
        parts.push(content === part.content ? part : { index: part.index, content: [...content] as ContextMessage['content'] });
      }
      if (parts.every((part, index) => part === resolvedParts[index])) continue;
      updated ??= new Map(state);
      updated.set(id, { ...entry, receipt: { ...entry.receipt, resolvedParts: parts } });
    }
  }
  return updated ?? state;
}

export const promptRetryReceiptKey = defineState('promptRetryReceipt', (): PromptRetryState => new Map())
  .replayable({
    schema: z.map(z.string(), z.object({ fingerprint: z.string(), receipt: promptRetryReceiptSchema, settled: z.literal(true).optional() })),
    blobs: {
      dehydrate: async (record, transform) => {
        if (record.type === 'prompt.enqueued') {
          const message = record['message'] as ContextMessage;
          const content = await transform(message.content);
          return content === message.content ? record : { ...record, message: { ...message, content: [...content] } };
        }
        const prompt = record['replacementPrompt'] as import('./promptService').PromptEnqueuedPayload | undefined;
        if (record.type !== ContextUndo.type || prompt === undefined) return record;
        const content = await transform(prompt.message.content);
        return content === prompt.message.content ? record : { ...record,
          replacementPrompt: { ...prompt, message: { ...prompt.message, content: [...content] } } };
      },
      dehydrateState: transformRetryState,
      rehydrate: transformRetryState,
    },
  })
  .on(PromptRetryCommitted, (state, event) => {
    const prior = state.get(event.promptId);
    if (prior === undefined) {
      state.set(event.promptId, { fingerprint: event.fingerprint, receipt: castDraft(event.receipt) });
    } else if (prior.fingerprint === event.fingerprint && (event.receipt.deliveryState || event.receipt.deliveryReason)) {
      prior.receipt.status = event.receipt.status;
      prior.receipt.deliveryState = event.receipt.deliveryState;
      prior.receipt.deliveryReason = event.receipt.deliveryReason;
    }
  })
  .on(PromptOutcomeCommitted, (state, event) => {
    const id = event.terminal.promptId;
    const entry = state.get(id);
    if (entry === undefined) return;
    const receipt = entry.receipt;
    const message = receipt.message;
    const retainFullMessage = message !== undefined && (
      (receipt.userMessageId !== undefined && receipt.userMessageId !== id) ||
      (message.origin?.kind === 'user' && message.origin.agentRefContext !== undefined)
    );
    if (!retainFullMessage) {
      if (message !== undefined) {
        if (message.origin !== undefined) receipt.origin = message.origin;
        const offset = message.origin?.kind === 'user' ? (message.origin.skillActivations?.length ?? 0) : 0;
        receipt.resolvedParts = receipt.contentRanges?.map(({ index, start, end }) => ({
          index, content: message.content.slice(offset + start, offset + end),
        }));
      }
      delete receipt.message;
      delete receipt.execution;
      delete receipt.deferredDisabledTools;
    }
    state.delete(id);
    state.set(id, { fingerprint: entry.fingerprint, receipt, settled: true });
    evictSettledRetryReceipts(state);
  })
  .on(ContextUndo, (state, { replacementPrompt: prompt }) => {
    if (prompt?.retryFingerprint === undefined || state.has(prompt.promptId)) return;
    state.set(prompt.promptId, { fingerprint: prompt.retryFingerprint, receipt: {
      status: 'queued', createdAt: prompt.createdAt, appendTiming: prompt.appendTiming, revision: prompt.revision,
      userMessageId: prompt.userMessageId, message: castDraft(prompt.message),
      execution: castDraft(prompt.execution), deferredDisabledTools: castDraft(prompt.deferredDisabledTools),
      contentRanges: castDraft(prompt.retryContentRanges),
    } });
  });
