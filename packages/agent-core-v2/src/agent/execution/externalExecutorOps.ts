/* oxlint-disable typescript-eslint/no-unsafe-declaration-merging, eslint-plugin-import/namespace -- Event2 class+payload-interface declaration merging is the sanctioned event-declaration idiom. */
import { z } from 'zod';
import { executorAuthObservationSchema, type ExecutorAuthObservation } from '@kiki/protocol';

import { Event2 } from '#/app/event/event2';
import { defineState } from '#/state/state';
import { ContextUndo } from '#/agent/contextMemory/contextEvents';

export const EXECUTOR_LOSS_CODES = [
  'acp_no_step_boundaries',
  'codex_no_step_boundaries',
  'profile_as_user_preamble',
  'prompt_delivery_downgraded',
  'tool_input_partial',
  'tool_output_summary_only',
  'message_id_missing',
  'user_message_attribution_missing',
  'usage_context_only',
  'unknown_update_dropped',
  'resume_new_session_handoff',
  'handoff_truncated',
  'unstable_acp_plan',
  'permission_mode_unverified',
  'additional_directories_dropped',
  'thought_level_unconfigured',
] as const;

export type ExecutorLossCode = (typeof EXECUTOR_LOSS_CODES)[number];
export type ExecutorResumeMode = 'live' | 'resume' | 'load' | 'new' | 'handoff';
export const EXECUTOR_PROFILE_DELIVERIES = [
  'native',
  'first_prompt_preamble',
  'system_prompt_override',
  'developer_instructions',
  'base_instructions',
] as const;
export type ExecutorProfileDelivery = (typeof EXECUTOR_PROFILE_DELIVERIES)[number];

/**
 * ACP reports usage as session-cumulative counters, not per-turn deltas.
 * Persist the last observed cumulative snapshot so later turns of the same
 * remote session can be attributed as deltas.
 */
export const executorCumulativeUsageSchema = z.object({
  inputTokens: z.number().nonnegative(),
  outputTokens: z.number().nonnegative(),
  totalTokens: z.number().nonnegative(),
  thoughtTokens: z.number().nonnegative().optional(),
  cachedReadTokens: z.number().nonnegative().optional(),
  cachedWriteTokens: z.number().nonnegative().optional(),
});

export type ExecutorCumulativeUsage = z.infer<typeof executorCumulativeUsageSchema>;

const executorPromptDeliverySchema = z.object({
  executorId: z.string().min(1).optional(),
  turnId: z.number().int().nonnegative().optional(),
  promptId: z.string().optional(),
  origin: z.string(),
  method: z.enum(['native_steer', 'next_turn_preamble', 'undelivered']),
  status: z.enum(['delivered', 'queued', 'undelivered']),
});

export class ExecutorHintDelivery extends Event2<z.infer<typeof executorPromptDeliverySchema>> {
  static override readonly type = 'executor.prompt.delivery';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = executorPromptDeliverySchema;
}
export interface ExecutorHintDelivery extends z.infer<typeof executorPromptDeliverySchema> {}

export interface ExecutorTurnMetadataPayload {
  readonly turnId: number;
  readonly executorId: string;
  readonly protocol: string;
  readonly resumeMode: ExecutorResumeMode;
  readonly profileDelivery: ExecutorProfileDelivery;
  readonly fidelity: 'full' | 'degraded';
  readonly losses: readonly ExecutorLossCode[];
}

const executorTurnMetadataSchema = z.object({
  turnId: z.number().int().nonnegative(),
  executorId: z.string().min(1),
  protocol: z.string().min(1),
  resumeMode: z.enum(['live', 'resume', 'load', 'new', 'handoff']),
  profileDelivery: z.enum(EXECUTOR_PROFILE_DELIVERIES),
  fidelity: z.enum(['full', 'degraded']),
  losses: z.array(z.enum(EXECUTOR_LOSS_CODES)).readonly(),
});

export class ExecutorTurnMetadata extends Event2<ExecutorTurnMetadataPayload> {
  static override readonly type = 'executor.turn.metadata';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = executorTurnMetadataSchema;
}
export interface ExecutorTurnMetadata extends ExecutorTurnMetadataPayload {}

const executorSessionUpdatedSchema = z.object({
  executionGeneration: z.number().int().positive().optional(),
  executorId: z.string().min(1),
  descriptorRevision: z.string().min(1),
  bindingFingerprint: z.string().length(64).optional(),
  sessionRef: z.object({
    executorId: z.string().min(1),
    version: z.number().int().positive(),
    ref: z.record(z.string(), z.unknown()),
  }),
  sessionEpoch: z.number().int().positive(),
  profileDeliveredSessionId: z.string().optional(),
  profileDelivery: z.enum(EXECUTOR_PROFILE_DELIVERIES).optional(),
  lastCumulativeUsage: executorCumulativeUsageSchema.optional(),
});

export class ExecutorSessionUpdated extends Event2<z.infer<typeof executorSessionUpdatedSchema>> {
  static override readonly type = 'executor.session.updated';
  static override readonly durable = true;
  static override readonly schema = executorSessionUpdatedSchema;
}
export interface ExecutorSessionUpdated extends z.infer<typeof executorSessionUpdatedSchema> {}

const executorPlanUpdateSchema = z.object({
  turnId: z.number().int().nonnegative(),
  plan: z.unknown(),
  unstable: z.boolean(),
});

export class ExecutorPlanUpdate extends Event2<z.infer<typeof executorPlanUpdateSchema>> {
  static override readonly type = 'executor.plan.update';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = executorPlanUpdateSchema;
}
export interface ExecutorPlanUpdate extends z.infer<typeof executorPlanUpdateSchema> {}

const executorPlanRemoveSchema = z.object({
  turnId: z.number().int().nonnegative(),
  planId: z.string().optional(),
  unstable: z.boolean(),
});

export class ExecutorPlanRemove extends Event2<z.infer<typeof executorPlanRemoveSchema>> {
  static override readonly type = 'executor.plan.remove';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = executorPlanRemoveSchema;
}
export interface ExecutorPlanRemove extends z.infer<typeof executorPlanRemoveSchema> {}

const executorRuntimeUpdateSchema = z.object({
  id: z.string().optional(),
  turnId: z.number().int().nonnegative(),
  executorId: z.string().min(1).optional(),
  kind: z.enum(['commands', 'mode', 'config', 'session', 'usage', 'diff', 'compaction', 'tool_input', 'tool_progress', 'unknown']),
  value: z.unknown(),
});

export class ExecutorRuntimeUpdate extends Event2<z.infer<typeof executorRuntimeUpdateSchema>> {
  static override readonly type = 'executor.runtime.update';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = executorRuntimeUpdateSchema;
}
export interface ExecutorRuntimeUpdate extends z.infer<typeof executorRuntimeUpdateSchema> {}

const executorToolDisplaySchema = z.object({
  turnId: z.number().int().nonnegative(),
  stepId: z.string(),
  toolCallId: z.string(),
  name: z.string(),
  input: z.unknown().optional(),
  display: z.unknown(),
  output: z.unknown(),
  state: z.enum(['running', 'done', 'error', 'interrupted']),
  synthetic: z.boolean().optional(),
});

export class ExecutorToolDisplay extends Event2<z.infer<typeof executorToolDisplaySchema>> {
  static override readonly type = 'executor.tool.display';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = executorToolDisplaySchema;
}
export interface ExecutorToolDisplay extends z.infer<typeof executorToolDisplaySchema> {}

export class ExecutorAuthObserved extends Event2<ExecutorAuthObservation> {
  static override readonly type = 'executor.auth.observed';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = executorAuthObservationSchema;
}
export interface ExecutorAuthObserved extends ExecutorAuthObservation {}

export interface ExternalExecutorState {
  readonly auth?: ExecutorAuthObservation;
  readonly executionGeneration?: number;
  readonly executorId?: string;
  readonly descriptorRevision?: string;
  readonly bindingFingerprint?: string;
  readonly sessionRef?: {
    readonly executorId: string;
    readonly version: number;
    readonly ref: Readonly<Record<string, unknown>>;
  };
  readonly sessionEpoch?: number;
  readonly profileDeliveredSessionId?: string;
  readonly profileDelivery?: ExecutorProfileDelivery;
  readonly lastCumulativeUsage?: ExecutorCumulativeUsage;
}

export function externalStateForGeneration(state: ExternalExecutorState, generation: number | undefined): ExternalExecutorState {
  return state.executionGeneration === generation ? state : { sessionEpoch: state.sessionEpoch };
}

export const externalExecutorKey = defineState(
  'externalExecutor',
  (): ExternalExecutorState => ({}),
).replayable({ schema: z.custom<ExternalExecutorState>() })
  .on(ExecutorSessionUpdated, (state, event) => ({
    executionGeneration: event.executionGeneration,
    executorId: event.executorId,
    descriptorRevision: event.descriptorRevision,
    bindingFingerprint: event.bindingFingerprint,
    sessionRef: event.sessionRef,
    sessionEpoch: event.sessionEpoch,
    profileDeliveredSessionId: event.profileDeliveredSessionId,
    profileDelivery: event.profileDelivery,
    lastCumulativeUsage: event.lastCumulativeUsage ?? (event.sessionEpoch === state.sessionEpoch ? state.lastCumulativeUsage : undefined),
    auth: state.auth?.executor_id === event.executorId && state.auth.descriptor_revision === event.descriptorRevision &&
      state.auth.binding_fingerprint === event.bindingFingerprint && state.auth.execution_generation === event.executionGeneration
      ? state.auth : undefined,
  }))
  .on(ContextUndo, (state, event) => {
    const sessionRef = state.sessionRef;
    if (typeof sessionRef?.ref['threadId'] === 'string') {
      const pending = sessionRef.ref['kikiPendingUndoCount'];
      return { ...state, sessionRef: { ...sessionRef, ref: { ...sessionRef.ref,
        kikiPendingUndoCount: (typeof pending === 'number' ? pending : 0) + event.count,
      } } };
    }
    if (typeof sessionRef?.ref['sessionId'] === 'string') {
      const pending = sessionRef.ref['kikiPendingUndoCount'];
      return { ...state, sessionRef: { ...sessionRef, ref: { ...sessionRef.ref,
        kikiPendingUndoCount: (typeof pending === 'number' ? pending : 0) + event.count,
        kikiUndoInvalidatedSessionId: sessionRef.ref['sessionId'],
      } } };
    }
    return;
  })
  .on(ExecutorAuthObserved, (state, event) => ({ ...state, auth: executorAuthObservationSchema.parse(event) }))
  .on(ExecutorTurnMetadata, () => {})
  .on(ExecutorHintDelivery, () => {})
  .on(ExecutorPlanUpdate, () => {})
  .on(ExecutorPlanRemove, () => {})
  .on(ExecutorRuntimeUpdate, () => {})
  .on(ExecutorToolDisplay, () => {});
