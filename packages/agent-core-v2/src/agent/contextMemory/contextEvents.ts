/* oxlint-disable typescript-eslint/no-unsafe-declaration-merging, eslint-plugin-import/namespace -- Event2 class+payload-interface declaration merging is the sanctioned event-declaration idiom. */
import { z } from 'zod';

import { Event2 } from '#/app/event/event2';

import type { LoopRecordedEvent } from './loopEventFold';
import type { ContextMessage } from './types';
import { fileReadLedgerSchema } from './fileReadLedger';

const contextMessageSchema = z.custom<ContextMessage>();
const loopRecordedEventSchema = z.custom<LoopRecordedEvent>();

const messageDeliverySchema = z.object({
  deliveryId: z.string().min(1),
  messageId: z.string().min(1),
  turnId: z.number().int().nonnegative().optional(),
  stepId: z.string().min(1).optional(),
  step: z.number().int().nonnegative().optional(),
  deliveredAt: z.string().min(1),
  origin: z.enum(['user', 'queue', 'mailbox', 'recovery', 'injection']),
  placement: z.enum(['safety_boundary']).optional(),
});

const contextAppendMessageSchema = z.object({
  message: contextMessageSchema,
  delivery: messageDeliverySchema.optional(),
});

export class ContextAppendMessage extends Event2<z.infer<typeof contextAppendMessageSchema>> {
  static override readonly type = 'context.append_message';
  static override readonly durable = true;
  static override readonly schema = contextAppendMessageSchema;
}
export interface ContextAppendMessage extends z.infer<typeof contextAppendMessageSchema> {}

export class ContextAppendObservableMessage extends ContextAppendMessage {
  static override readonly observable = true;
}

export interface MessageDelivery extends z.infer<typeof messageDeliverySchema> {}
export { messageDeliverySchema };

const contextAppendLoopEventSchema = z.object({ event: loopRecordedEventSchema });

export class ContextAppendLoopEvent extends Event2<
  z.infer<typeof contextAppendLoopEventSchema>
> {
  static override readonly type = 'context.append_loop_event';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = contextAppendLoopEventSchema;
}
export interface ContextAppendLoopEvent
  extends z.infer<typeof contextAppendLoopEventSchema> {}

const contextClearSchema = z.object({});

export class ContextClear extends Event2<z.infer<typeof contextClearSchema>> {
  static override readonly type = 'context.clear';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = contextClearSchema;
}
export interface ContextClear extends z.infer<typeof contextClearSchema> {}

const contextCompactionBaseShape = {
  fileReads: fileReadLedgerSchema.optional(),
  tokensBefore: z.number().optional(),
  tokensAfter: z.number().optional(),
  summaryOutputTokens: z.number().optional(),
  keptUserMessageCount: z.number().optional(),
  userMessageLimit: z.number().int().positive().optional(),
  keptHeadUserMessageCount: z.number().optional(),
  appendedInjectionCount: z.number().optional(),
  droppedCount: z.number().optional(),
  legacyTail: z.boolean().optional(),
  strategy: z.enum(['summarize', 'relay']).optional(),
  shapeVersion: z.number().int().positive().optional(),
  reasonCodes: z.array(z.string()).optional(),
  fallbackFrom: z.enum(['relay', 'summarize']).optional(),
  userBudget: z.object({ max: z.number().int().nonnegative(), head: z.number().int().nonnegative() }).optional(),
};

const contextApplyCompactionSchema = z.union([
  z.object({
    ...contextCompactionBaseShape,
    summary: z.string(),
    compactedCount: z.number(),
    contextSummary: z.string().optional(),
  }),
  z.object({
    ...contextCompactionBaseShape,
    contextSummary: z.string(),
    compactedCount: z.number(),
    summary: z.string().optional(),
  }),
  z.object({
    ...contextCompactionBaseShape,
    summary: contextMessageSchema,
    count: z.number(),
    compactedCount: z.number().optional(),
  }),
]);

export type ContextApplyCompactionPayload = z.infer<typeof contextApplyCompactionSchema>;

export class ContextApplyCompaction extends Event2<ContextApplyCompactionPayload> {
  static override readonly type = 'context.apply_compaction';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = contextApplyCompactionSchema;
}

const contextUndoSchema = z.object({
  count: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  replacementPrompt: z.custom<import('#/agent/prompt/promptService').PromptEnqueuedPayload>().optional(),
});

export class ContextUndo extends Event2<z.infer<typeof contextUndoSchema>> {
  static override readonly type = 'context.undo';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = contextUndoSchema;
}
export interface ContextUndo extends z.infer<typeof contextUndoSchema> {}

const branchBaseAnchorSchema = z.object({
  turnId: z.number().int().nonnegative().optional(),
  messageId: z.string().min(1).optional(),
}).strict();

const branchBaseSchema = z.object({
  version: z.literal(1),
  parentAgentId: z.string().min(1),
  seed: z.enum(['fresh', 'compact', 'verbatim']),
  inheritedCount: z.number().int().nonnegative(),
  baseAnchor: branchBaseAnchorSchema.optional(),
}).strict();

export class BranchBase extends Event2<z.infer<typeof branchBaseSchema>> {
  static override readonly type = 'branch.base';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = branchBaseSchema;
}
export interface BranchBase extends z.infer<typeof branchBaseSchema> {}

export interface ContextSplicedPayload {
  start: number;
  deleteCount: number;
  messages: readonly ContextMessage[];
  tokens?: number;
}

export class ContextSpliced extends Event2<ContextSplicedPayload> {
  static override readonly type = 'context.spliced';
  static override readonly observable = true;
}
export interface ContextSpliced extends ContextSplicedPayload {}
