/**
 *   POST /v1/sessions/{sid}/prompts
 *     Body:  PromptSubmission {
 *              content: MessageContent[],
 *              metadata?: ...,
 *              profile?: string,
 *              model?: string,
 *              thinking?: 'off'|'low'|'medium'|'high'|'xhigh'|'max' | null,
 *              permission_mode?: 'manual'|'auto'|'review'|'yolo',
 *              plan_mode?: boolean,
 *              disabled_tools?: string[],
 *            }
 *     Reply: PromptSubmitResult { prompt_id, user_message_id, status, content, created_at }
 *            status='running' when sent immediately, status='queued' when
 *            another prompt is already active, status='blocked' when rejected
 *            before a turn is launched.
 *
 *   GET /v1/sessions/{sid}/prompts
 *     Reply: { active: PromptItem | null, queued: PromptItem[] }
 *
 *   POST /v1/sessions/{sid}/prompts/{pid}:steer
 *   POST /v1/sessions/{sid}/prompts:steer
 *     Body:  { prompt_ids: string[] } for the collection route
 *     Reply: { steered: true, prompt_ids: string[] }
 *
 *   POST /v1/sessions/{sid}/prompts/{pid}:timing
 *     Body:  { append_timing, expected_revision? }
 *     Reply: PromptItem (authoritative post-change entry)
 *
 *   POST /v1/sessions/{sid}/prompts/{pid}:abort
 *     Body:  empty
 *     Reply: { aborted: true, at_seq: number }   (envelope code 0)
 *            { aborted: false, at_seq: number }  (envelope code 40903, idempotent)
 */

import { z } from 'zod';
import { transcriptPromptRuntimeControlsSchema } from '@kiki/transcript';

import { messageContentSchema, type ImageContent } from '../message';
import { executionSelectionSchema } from '../execution';
import { isoDateTimeSchema } from '../time';

// Accept any non-empty, model-declared effort string. Providers normalize
// unrecognized efforts on the wire, so the REST layer must not reject a value
// the catalog advertises via `support_efforts`.
export const promptThinkingSchema = /* @__PURE__ */ z.string().min(1).nullable();
export type PromptThinking = z.infer<typeof promptThinkingSchema>;

export const promptPermissionModeSchema = /* @__PURE__ */ z.enum(['manual', 'auto', 'review', 'yolo']);
export type PromptPermissionMode = z.infer<typeof promptPermissionModeSchema>;

export const promptPlanGateSchema = /* @__PURE__ */ z.enum(['free', 'gated']);
export type PromptPlanGate = z.infer<typeof promptPlanGateSchema>;

// Closed set of deferred-append timings a queued prompt can wait on. A newer
// server always reports the effective `append_timing` on every `PromptItem`;
// older responses omit it and callers fall back to `agent_idle`.
export const promptSkillActivationSchema = /* @__PURE__ */ z.object({
  name: z.string().min(1),
  args: z.string().optional(),
});
export type PromptSkillActivation = z.infer<typeof promptSkillActivationSchema>;

export const deferredAppendTimingSchema = /* @__PURE__ */ z.enum(['agent_idle', 'subagents_done', 'tasks_done']);
export type DeferredAppendTiming = z.infer<typeof deferredAppendTimingSchema>;

// A goal's automatic continuation is at least as strict as `subagents_done`;
// `agent_idle` and immediate appends are user-message concepts only.
export const goalFollowUpTimingSchema = /* @__PURE__ */ z.enum(['subagents_done', 'tasks_done']);
export type GoalFollowUpTiming = z.infer<typeof goalFollowUpTimingSchema>;

export const goalInitialStatusSchema = /* @__PURE__ */ z.enum(['active', 'paused']);
export type GoalInitialStatus = z.infer<typeof goalInitialStatusSchema>;

export const inlineImagePromptContentSchema = /* @__PURE__ */ z.object({
  type: z.literal('image_url'),
  image_url: z.object({
    url: z.string().regex(/^data:image\/[a-zA-Z0-9.+-]+;base64,(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/).refine(url => !url.endsWith(',')),
  }),
}).transform(({ image_url: { url } }): ImageContent => {
  const separator = url.indexOf(';base64,');
  return { type: 'image' as const, source: { kind: 'base64' as const, media_type: url.slice(5, separator), data: url.slice(separator + 8) } };
});

const promptSubmissionFields = /* @__PURE__ */ z.object({
  admission: z.literal('durable').optional(),
  // `steer` injects into the active turn at its next safe boundary; `queue` is
  // the explicit form of the omitted default and never steers.
  delivery_mode: z.enum(['steer', 'queue']).optional(),
  preempt_foreground: z.boolean().optional(),
  content: z.array(z.union([messageContentSchema, inlineImagePromptContentSchema])).min(1),
  metadata: z.record(z.string(), z.unknown()).optional(),
  agent_id: z.string().min(1).optional(),
  execution: executionSelectionSchema.optional(),
  // Agent profile captured with this prompt and applied when the prompt starts.
  // A different name replaces the target agent's current base-profile binding.
  profile: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  after_model_switch: z.string().min(1).optional(),
  model_switch_mode: z.enum(['direct', 'compact', 'fresh']).optional(),
  confirm_alias_repoint: z.boolean().optional(),
  thinking: promptThinkingSchema.optional(),
  permission_mode: promptPermissionModeSchema.optional(),
  plan_gate: promptPlanGateSchema.optional(),
  plan_mode: z.boolean().optional(),
  goal_objective: z.string().optional(),
  goal_replace: z.boolean().optional(),
  goal_control: z.enum(['pause', 'resume', 'complete', 'cancel']).optional(),
  goal_follow_up_timing: goalFollowUpTimingSchema.optional(),
  goal_initial_status: goalInitialStatusSchema.optional(),
  // Deferred-append timing for this submission; omitted means `agent_idle`.
  // Consumed when the prompt is dequeued, never while it is queued.
  append_timing: deferredAppendTimingSchema.optional(),
  // Client-managed session tool denylist: full-replace on every submit; the
  // bound profile's own deny always survives. Omit to keep the persisted
  // value, send `[]` to clear the client portion.
  disabled_tools: z.array(z.string()).optional(),
  // Client-chosen prompt record id; the engine echoes it on the consuming
  // turn's `turn.started` (`promptId`) so the submitter can bind its own
  // bookkeeping to that turn exactly. Omit to let the engine assign one.
  prompt_id: z.string().min(1).optional(),
  persona_greeting_reply: z.boolean().optional(),
  skills: z.array(promptSkillActivationSchema).min(1).optional(),
  wait: z.boolean().optional(),
  output_schema: z.record(z.string(), z.unknown()).optional(),
  include_thinking: z.boolean().optional(),
});
export const promptSubmissionSchema = promptSubmissionFields.superRefine((body, ctx) => {
  if (body.delivery_mode === 'queue' && body.preempt_foreground === true) {
    ctx.addIssue({ code: 'custom', path: ['preempt_foreground'], message: 'Queued delivery cannot preempt foreground work.' });
  }
  if (body.after_model_switch !== undefined && (body.model !== undefined || body.thinking !== undefined ||
      body.profile !== undefined || body.execution !== undefined || body.model_switch_mode !== undefined)) {
    ctx.addIssue({ code: 'custom', path: ['after_model_switch'], message: 'A queued model switch dependency cannot be combined with another execution selection.' });
  }
  if (body.model_switch_mode !== undefined && (body.model === undefined || body.profile !== undefined || body.execution !== undefined)) {
    ctx.addIssue({ code: 'custom', path: ['model_switch_mode'], message: 'A prompt-bound switch requires a model and cannot change the profile or executor.' });
  }
});
export type PromptSubmission = z.infer<typeof promptSubmissionSchema>;
export type PromptSubmissionInput = z.input<typeof promptSubmissionSchema>;

export const promptSteerSubmissionRequestSchema = promptSubmissionSchema.strict().refine(
  (body) => body.delivery_mode !== 'queue', { path: ['delivery_mode'], message: 'Queued delivery cannot be steered.' },
);
export type PromptSteerSubmissionRequest = z.input<typeof promptSteerSubmissionRequestSchema>;

export const promptExecutionOverridesSchema = /* @__PURE__ */ promptSubmissionFields.pick({
  execution: true,
  profile: true,
  model: true,
  thinking: true,
  permission_mode: true,
  plan_gate: true,
  plan_mode: true,
  persona_greeting_reply: true,
  disabled_tools: true,
});
export type PromptExecutionOverrides = z.infer<typeof promptExecutionOverridesSchema>;

export const promptStatusSchema = /* @__PURE__ */ z.enum(['running', 'queued', 'blocked']);
export type PromptStatus = z.infer<typeof promptStatusSchema>;

export const promptAdmissionStateSchema = /* @__PURE__ */ z.enum(['restoring', 'waiting_switch', 'admitted', 'failed', 'cancelled', 'held']);
export type PromptAdmissionState = z.infer<typeof promptAdmissionStateSchema>;

export const promptDeliveryReasonSchema = /* @__PURE__ */ z.enum([
  'target_changed', 'prompt_no_longer_pending', 'steer_rejected', 'external_retry',
  'model_switch_boundary', 'no_active_turn', 'executor_deferred', 'interrupted_turn',
]);
export type PromptDeliveryReason = z.infer<typeof promptDeliveryReasonSchema>;

export const promptDeliveryStateSchema = /* @__PURE__ */ z.enum(['queued', 'accepted', 'steered', 'started', 'failed', 'cancelled']);

export const promptTurnUsageSchema = /* @__PURE__ */ z.object({
  input_tokens: z.number().int().nonnegative(),
  output_tokens: z.number().int().nonnegative(),
  cache_read_tokens: z.number().int().nonnegative(),
  cache_creation_tokens: z.number().int().nonnegative(),
});
export type PromptTurnUsage = z.infer<typeof promptTurnUsageSchema>;

export const promptTurnResultSchema = /* @__PURE__ */ z.object({
  turn_id: z.number().int().nonnegative().optional(),
  status: z.enum(['completed', 'failed', 'cancelled', 'blocked']),
  text: z.string(),
  structured_output: z.unknown().optional(),
  thinking: z.string().optional(),
  usage: promptTurnUsageSchema.optional(),
  stop_reason: z.string().optional(),
  error: z.string().optional(),
});
export type PromptTurnResult = z.infer<typeof promptTurnResultSchema>;

export const promptAdmissionErrorSchema = /* @__PURE__ */ z.object({
  code: z.number().int(),
  message: z.string(),
  details: z.record(z.string(), z.unknown()).optional(),
  cause: z.string().optional(),
});
export type PromptAdmissionError = z.infer<typeof promptAdmissionErrorSchema>;

export const promptItemSchema = /* @__PURE__ */ z.object({
  admission: promptAdmissionStateSchema.optional(),
  delivery_state: promptDeliveryStateSchema.optional(),
  delivery_reason: promptDeliveryReasonSchema.optional(),
  admission_error: promptAdmissionErrorSchema.optional(),
  admission_content_truncated: z.boolean().optional(),
  admission_duplicate_of: z.string().optional(),
  restore_progress: z.object({ phase: z.string(), started_at: isoDateTimeSchema, elapsed_ms: z.number().int().nonnegative(), queue_position: z.number().int().positive().optional() }).optional(),
  runtime_controls: transcriptPromptRuntimeControlsSchema.optional(),
  agent_id: z.string().min(1).optional(),
  prompt_id: z.string().min(1),
  user_message_id: z.string().min(1),
  status: promptStatusSchema,
  origin: z.unknown().optional(),
  content: z.array(messageContentSchema).min(1),
  created_at: isoDateTimeSchema,
  // Always populated by a server that supports deferred-append timing; absent
  // on older responses, where callers should assume `agent_idle`.
  append_timing: deferredAppendTimingSchema.optional(),
  revision: z.number().int().nonnegative().optional(),
  model: z.string().optional(),
  thinking: z.string().optional(),
  after_model_switch: z.string().optional(),
  queue_index: z.number().int().optional(),
  turn_result: promptTurnResultSchema.optional(),
});
export type PromptItem = z.infer<typeof promptItemSchema>;

export const promptQueueHoldSchema = /* @__PURE__ */ z.object({
  reason: z.literal('recovery'),
  count: z.number().int().nonnegative(),
});
export type PromptQueueHold = z.infer<typeof promptQueueHoldSchema>;

export const promptListResponseSchema = /* @__PURE__ */ z.object({
  active: promptItemSchema.nullable(),
  queued: z.array(promptItemSchema),
  ingress: z.array(promptItemSchema).optional(),
  ingress_next_cursor: z.string().optional(),
  recovery_hold: promptQueueHoldSchema.optional(),
});
export type PromptListResponse = z.infer<typeof promptListResponseSchema>;

export const promptSubmitResultSchema = promptItemSchema;
export type PromptSubmitResult = z.infer<typeof promptSubmitResultSchema>;

export const promptSubmitReceiptSchema = /* @__PURE__ */ promptItemSchema.omit({ content: true }).extend({
  resolved_media: z.array(z.object({ index: z.number().int().nonnegative(), content: messageContentSchema })).optional(),
  resolved_parts: z.array(z.object({ index: z.number().int().nonnegative(), content: z.array(messageContentSchema) })).optional(),
});
export type PromptSubmitReceipt = z.infer<typeof promptSubmitReceiptSchema>;

export const promptReplaceRequestSchema = /* @__PURE__ */ z.object({
  content: z.array(messageContentSchema).min(1),
  replace_attachments: z.boolean().optional(),
  expected_revision: z.number().int().nonnegative().optional(),
}).strict();
export type PromptReplaceRequest = z.infer<typeof promptReplaceRequestSchema>;

export const promptReplaceResultSchema = promptItemSchema;
export type PromptReplaceResult = z.infer<typeof promptReplaceResultSchema>;

export const promptTimingRequestSchema = /* @__PURE__ */ z.object({
  append_timing: deferredAppendTimingSchema,
  expected_revision: z.number().int().nonnegative().optional(),
}).strict();
export type PromptTimingRequest = z.infer<typeof promptTimingRequestSchema>;

export const promptTimingResultSchema = promptItemSchema;
export type PromptTimingResult = z.infer<typeof promptTimingResultSchema>;

// Edit hold (`POST …/prompts/{pid}:hold`): `held: true` parks the prompt and
// everything queued after it while a client edits it (renew to keep it; it
// lapses after a few minutes on its own); `held: false` releases it.
export const promptHoldRequestSchema = /* @__PURE__ */ z.object({
  held: z.boolean(),
  owner_id: z.string().min(1).max(128).optional(),
}).strict();
export type PromptHoldRequest = z.infer<typeof promptHoldRequestSchema>;

export const promptHoldResultSchema = /* @__PURE__ */ z.object({
  prompt_id: z.string().min(1),
  held: z.boolean(),
});
export type PromptHoldResult = z.infer<typeof promptHoldResultSchema>;

export const promptMoveRequestSchema = /* @__PURE__ */ z.object({
  target_index: z.number().int().nonnegative(),
}).strict();
export type PromptMoveRequest = z.infer<typeof promptMoveRequestSchema>;

export const promptMoveResultSchema = /* @__PURE__ */ z.object({
  moved: z.literal(true),
  prompt_id: z.string().min(1),
  target_index: z.number().int().nonnegative(),
  queued_prompt_ids: z.array(z.string().min(1)),
});
export type PromptMoveResult = z.infer<typeof promptMoveResultSchema>;

export const promptSteerRequestSchema = /* @__PURE__ */ z.object({
  prompt_ids: z.array(z.string().min(1)).min(1),
  agent_id: z.string().min(1).optional(),
  accelerate: z.boolean().optional(),
  expected_turn_id: z.number().int().nonnegative().optional(),
}).strict();
export type PromptSteerRequest = z.infer<typeof promptSteerRequestSchema>;

export const promptSteerResultSchema = /* @__PURE__ */ z.object({
  steered: z.boolean(),
  prompt_ids: z.array(z.string().min(1)).min(1),
  delivery_state: promptDeliveryStateSchema.optional(),
  delivery_reason: promptDeliveryReasonSchema.optional(),
});
export type PromptSteerResult = z.infer<typeof promptSteerResultSchema>;

export const promptAbortResponseSchema = /* @__PURE__ */ z.object({
  aborted: z.boolean(),
  at_seq: z.number().int().nonnegative().optional(),
});
export type PromptAbortResponse = z.infer<typeof promptAbortResponseSchema>;

export const turnAbortResponseSchema = /* @__PURE__ */ z.object({ aborted: z.boolean() });
export type TurnAbortResponse = z.infer<typeof turnAbortResponseSchema>;

export interface PromptCompletedEventPayload {
  readonly type: 'prompt.completed';
  readonly agentId: string;
  readonly sessionId: string;
  readonly promptId: string;
  readonly finishedAt: string;
  readonly reason?: 'completed' | 'failed' | 'blocked';
}

export interface PromptAbortedEventPayload {
  readonly type: 'prompt.aborted';
  readonly agentId: string;
  readonly sessionId: string;
  readonly promptId: string;
  readonly abortedAt: string;
  readonly beforeStart?: boolean;
}

export interface PromptMovedEventPayload {
  readonly type: 'prompt.moved';
  readonly agentId: string;
  readonly sessionId: string;
  readonly promptId: string;
  readonly targetIndex: number;
  readonly queuedPromptIds: readonly string[];
  readonly movedAt: string;
}

export interface PromptSteeredEventPayload {
  readonly type: 'prompt.steered';
  readonly agentId: string;
  readonly sessionId: string;
  readonly activePromptId: string;
  readonly promptIds: readonly string[];
  readonly content: PromptSubmission['content'];
  readonly steeredAt: string;
}
