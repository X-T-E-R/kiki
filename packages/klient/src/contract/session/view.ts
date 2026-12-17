import {
  sessionCursorSchema,
  sessionSnapshotResponseSchema,
  resyncRequiredReasonSchema,
  type ResyncRequiredReason,
  type SessionCursor,
  type SessionSnapshotResponse,
} from '@kiki/protocol';
import {
  isPlainAgentId,
  contentRefSchema,
  contentSegmentSchema,
  transcriptCursorSchema,
  transcriptDetailResponseSchema,
  transcriptEventSchema,
  transcriptGradeSpecSchema,
  transcriptOpsCatchupResponseSchema,
  transcriptResponseSchema,
  type TranscriptCursor,
  type TranscriptEvent,
  type TranscriptGradeSpec,
} from '@kiki/transcript';
import { z } from 'zod';

export const sessionViewSnapshotInputSchema = /* @__PURE__ */ z.object({});

export const sessionViewTranscriptPageInputSchema = /* @__PURE__ */ z
  .object({
    agentId: z.string().min(1),
    beforeTurn: z.string().min(1).optional(),
    beforeItem: z.string().min(1).max(512).optional(),
    afterTurn: z.string().min(1).optional(),
    afterItem: z.string().min(1).optional(),
    pageSize: z.number().int().min(1).max(100).optional(),
  })
  .refine((value) => [value.beforeTurn, value.beforeItem, value.afterTurn, value.afterItem].filter((entry) => entry !== undefined).length <= 1, {
    message: 'beforeTurn, beforeItem, afterTurn and afterItem are mutually exclusive',
  })
  .refine((value) => isPlainAgentId(value.agentId), {
    message: 'agentId must be a plain agent id',
    path: ['agentId'],
  });

export const sessionViewTranscriptCatchUpInputSchema = /* @__PURE__ */ z
  .object({
    agentId: z.string().min(1),
    since: transcriptCursorSchema,
    grade: z.enum(['turn', 'block', 'delta']).optional(),
  })
  .refine((value) => isPlainAgentId(value.agentId), {
    message: 'agentId must be a plain agent id',
    path: ['agentId'],
  });

export const sessionViewTranscriptDetailInputSchema = /* @__PURE__ */ z
  .object({
    agentId: z.string().min(1),
    kind: z.enum(['task', 'attachment', 'prompt', 'tool']),
    id: z.string().min(1),
    turnId: z.string().min(1).optional(),
  })
  .refine((value) => isPlainAgentId(value.agentId), {
    message: 'agentId must be a plain agent id',
    path: ['agentId'],
  });

export interface SessionViewTranscriptEntitiesInput {
  readonly agentId: string;
  readonly kind: import('@kiki/transcript').TranscriptDetailListResponse['kind'];
  readonly cursor?: string;
  readonly limit?: number;
}

export const sessionViewTranscriptContentInputSchema = /* @__PURE__ */ z.object({
  agentId: z.string().min(1),
  ref: contentRefSchema,
  range: z.boolean().optional(),
}).refine((value) => isPlainAgentId(value.agentId), { message: 'agentId must be a plain agent id', path: ['agentId'] });
export const sessionViewTranscriptContentOutputSchema = contentSegmentSchema;
export type SessionViewTranscriptContentInput = z.infer<typeof sessionViewTranscriptContentInputSchema>;

export const sessionViewSubscribeInputSchema = /* @__PURE__ */ z.object({
  sessionCursor: sessionCursorSchema,
  transcriptGrades: transcriptGradeSpecSchema,
  transcriptSince: z.record(z.string(), transcriptCursorSchema).optional(),
  bootstrap: z.boolean().optional(),
});

const sessionViewGenerationSchema = /* @__PURE__ */ z.number().int().nonnegative();

export const sessionViewStatusSignalSchema = /* @__PURE__ */ z.object({
  type: z.literal('status'),
  status: z.enum(['connecting', 'open', 'closed']),
  generation: sessionViewGenerationSchema,
  detail: z.string().optional(),
});

export const sessionViewReadySignalSchema = /* @__PURE__ */ z.object({
  type: z.literal('ready'),
  currentSessionCursor: sessionCursorSchema,
  reconnected: z.boolean(),
  generation: sessionViewGenerationSchema,
});

export const sessionViewSnapshotSignalSchema = /* @__PURE__ */ z.object({
  type: z.literal('snapshot'),
  snapshot: sessionSnapshotResponseSchema,
  generation: sessionViewGenerationSchema,
});

export const sessionViewCursorAdvancedSignalSchema = /* @__PURE__ */ z.object({
  type: z.literal('sessionCursorAdvanced'),
  cursor: sessionCursorSchema,
  generation: sessionViewGenerationSchema,
  rosterAgentId: z.string().min(1).optional(),
  title: z.string().optional(),
  ephemeral: z.boolean().optional(),
  ephemeralSavePending: z.boolean().optional(),
  ephemeralSaveError: z.string().nullable().optional(),
});

export const sessionViewHistoryRewrittenSignalSchema = /* @__PURE__ */ z.object({
  type: z.literal('historyRewritten'),
  agentId: z.string().min(1).default('main'),
  reason: z.enum(['edit_resend', 'regenerate']),
  targetMessageId: z.string().min(1),
  cursor: sessionCursorSchema,
  generation: sessionViewGenerationSchema,
});

export const sessionViewTranscriptSignalSchema = /* @__PURE__ */ z.object({
  type: z.literal('transcript'),
  event: transcriptEventSchema,
  generation: sessionViewGenerationSchema,
});

export const sessionViewResyncRequiredSignalSchema = /* @__PURE__ */ z.object({
  type: z.literal('resyncRequired'),
  reason: resyncRequiredReasonSchema,
  currentSessionCursor: sessionCursorSchema,
  generation: sessionViewGenerationSchema,
});

export const sessionViewProtocolErrorSchema = /* @__PURE__ */ z.object({
  type: z.literal('protocolError'),
  detail: z.string(),
  recoverable: z.boolean(),
  generation: sessionViewGenerationSchema,
});

export const sessionViewSignalSchema = /* @__PURE__ */ z.discriminatedUnion('type', [
  sessionViewProtocolErrorSchema,
  sessionViewStatusSignalSchema,
  sessionViewReadySignalSchema,
  sessionViewSnapshotSignalSchema,
  sessionViewCursorAdvancedSignalSchema,
  sessionViewHistoryRewrittenSignalSchema,
  sessionViewTranscriptSignalSchema,
  sessionViewResyncRequiredSignalSchema,
]);

export const sessionViewSnapshotOutputSchema = sessionSnapshotResponseSchema;
export const sessionViewTranscriptPageOutputSchema = transcriptResponseSchema;
export const sessionViewTranscriptCatchUpOutputSchema = transcriptOpsCatchupResponseSchema;
export const sessionViewTranscriptDetailOutputSchema = transcriptDetailResponseSchema;

export interface SessionViewSubscribeInput {
  readonly sessionCursor: SessionCursor;
  readonly transcriptGrades: TranscriptGradeSpec;
  readonly transcriptSince?: Readonly<Record<string, TranscriptCursor>>;
  readonly bootstrap?: boolean;
}

interface SessionViewSignalBase {
  readonly generation: number;
}

export type SessionViewSignal =
  | (SessionViewSignalBase & {
      readonly type: 'protocolError';
      readonly detail: string;
      readonly recoverable: boolean;
    })
  | (SessionViewSignalBase & {
      readonly type: 'status';
      readonly status: 'connecting' | 'open' | 'closed';
      readonly detail?: string;
    })
  | (SessionViewSignalBase & {
      readonly type: 'ready';
      readonly currentSessionCursor: SessionCursor;
      readonly reconnected: boolean;
    })
  | (SessionViewSignalBase & {
      readonly type: 'snapshot';
      readonly snapshot: SessionSnapshotResponse;
    })
  | (SessionViewSignalBase & {
      readonly type: 'sessionCursorAdvanced';
      readonly cursor: SessionCursor;
      readonly rosterAgentId?: string;
      readonly title?: string;
      readonly ephemeral?: boolean;
      readonly ephemeralSavePending?: boolean;
      readonly ephemeralSaveError?: string | null;
    })
  | (SessionViewSignalBase & {
      readonly type: 'historyRewritten';
      readonly agentId: string;
      readonly reason: 'edit_resend' | 'regenerate';
      readonly targetMessageId: string;
      readonly cursor: SessionCursor;
    })
  | (SessionViewSignalBase & {
      readonly type: 'transcript';
      readonly event: TranscriptEvent;
    })
  | (SessionViewSignalBase & {
      readonly type: 'resyncRequired';
      readonly reason: ResyncRequiredReason;
      readonly currentSessionCursor: SessionCursor;
    });

export type SessionViewTranscriptPageInput = z.infer<typeof sessionViewTranscriptPageInputSchema>;
export type SessionViewTranscriptCatchUpInput = z.infer<typeof sessionViewTranscriptCatchUpInputSchema>;
export type SessionViewTranscriptDetailInput = z.infer<typeof sessionViewTranscriptDetailInputSchema>;
/** One canonical global entity read by reference (task, attachment, or prompt). */
export type SessionViewTranscriptDetail = z.infer<typeof sessionViewTranscriptDetailOutputSchema>;
