/**
 * Shared agent-scope wire schemas — the payload/result vocabulary reused by
 * the per-domain contracts in `agent/services.ts` and pinned against the
 * engine types by `test/contract-parity.ts`. `PromptPayload.input` mirrors the
 * `PromptPart` subset of `ContentPart` (text / image_url / video_url) from
 * `agent-core-v2/kosong/contract/message.ts`. Task wire shapes mirror the
 * `TaskInfo` union in `protocol/src/events.ts`.
 */

import { z } from 'zod';
import { taskReceiptSchema } from '@kiki/protocol';
import { executionSelectionWireSchema as executionSelectionSchema } from '../execution.js';

// ── prompt parts ────────────────────────────────────────────────────────────

const textPartSchema = /* @__PURE__ */ z.object({
  type: z.literal('text'),
  text: z.string(),
});

const imageUrlPartSchema = /* @__PURE__ */ z.object({
  type: z.literal('image_url'),
  imageUrl: z.object({ url: z.string(), id: z.string().optional() }),
});

const videoUrlPartSchema = /* @__PURE__ */ z.object({
  type: z.literal('video_url'),
  videoUrl: z.object({ url: z.string(), id: z.string().optional() }),
});

/** `PromptPart = Extract<ContentPart, { type: 'text' | 'image_url' | 'video_url' }>`. */
export const promptPartSchema = /* @__PURE__ */ z.discriminatedUnion('type', [
  textPartSchema,
  imageUrlPartSchema,
  videoUrlPartSchema,
]);

// ── payloads / results ──────────────────────────────────────────────────────

export const emptyPayloadSchema = /* @__PURE__ */ z.object({});

export const promptExecutionBindingSchema = /* @__PURE__ */ z.object({
  execution: executionSelectionSchema.optional(),
  afterModelSwitch: z.string().min(1).optional(),
  modelSwitchMode: z.enum(['direct', 'compact', 'fresh']).optional(),
  personaGreetingReply: z.boolean().optional(),
  profile: z.string().optional(),
  model: z.string().optional(),
  thinking: z.string().min(1).nullable().optional(),
  planMode: z.boolean().optional(),
  goalObjective: z.string().optional(),
  goalFollowUpTiming: z.enum(['subagents_done', 'tasks_done']).optional(),
  goalInitialStatus: z.enum(['active', 'paused']).optional(),
  goalControl: z.enum(['pause', 'resume', 'complete', 'cancel']).optional(),
});

export const promptPayloadSchema = /* @__PURE__ */ z.object({
  input: z.array(promptPartSchema),
  execution: promptExecutionBindingSchema.optional(),
  appendTiming: z.enum(['agent_idle', 'subagents_done', 'tasks_done']).optional(),
  // Mirrors `PromptPayload.disabledTools` in the engine (client-managed
  // session denylist, full-replace).
  disabledTools: z.array(z.string()).optional(),
  // Mirrors `PromptPayload.promptId` in the engine (client-chosen prompt
  // record id, echoed on the consuming turn's `turn.started`).
  promptId: z.string().min(1).optional(),
});

/** Same shape as `PromptSkillActivation` in the engine. */
export const promptSkillActivationSchema = /* @__PURE__ */ z.object({
  name: z.string(),
  args: z.string().optional(),
});

/** Same shape as `PromptWithSkillsInput` in the engine. */
export const promptWithSkillsPayloadSchema = /* @__PURE__ */ promptPayloadSchema.extend({
  skills: z.array(promptSkillActivationSchema).min(1),
});

/** Same shape as `PromptWithSkillsResult` in the engine. */
export const promptWithSkillsResultSchema = /* @__PURE__ */ z.object({
  turn_id: z.number().optional(),
  prompt_id: z.string(),
  created_at: z.string(),
  state: z.enum(['running', 'queued', 'blocked']),
  append_timing: z.enum(['agent_idle', 'subagents_done', 'tasks_done']),
  revision: z.number().int().nonnegative(),
});

/** Same shape as `SteerPayload` in the engine. */
export const steerPayloadSchema = /* @__PURE__ */ z.object({
  input: z.array(promptPartSchema),
});

/** Same shape as `SkillActivationInput`'s wire subset in the engine. */
export const activateSkillPayloadSchema = /* @__PURE__ */ z.object({
  name: z.string(),
  args: z.string().optional(),
  afterModelSwitch: z.string().min(1).optional(),
});

export const promptLaunchResultSchema = /* @__PURE__ */ z.object({
  turn_id: z.number(),
});

const promptErrorSchema = /* @__PURE__ */ z.object({
  code: z.string(),
  message: z.string(),
  name: z.string().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
  retryable: z.boolean(),
  get cause(): z.ZodOptional<typeof promptErrorSchema> {
    return promptErrorSchema.optional();
  },
});

export const promptTerminalResultSchema = /* @__PURE__ */ z.object({
  promptId: z.string(),
  turnId: z.number().optional(),
  state: z.enum(['completed', 'failed', 'cancelled', 'blocked']),
  result: z.discriminatedUnion('type', [
    z.object({ type: z.literal('completed'), steps: z.number(), truncated: z.boolean() }),
    z.object({ type: z.literal('failed'), steps: z.number(), error: promptErrorSchema }),
    z.object({ type: z.literal('cancelled'), steps: z.number(), reason: promptErrorSchema }),
  ]).optional(),
});

export const cancelPayloadSchema = /* @__PURE__ */ z.object({
  turnId: z.number().optional(),
});

export const runShellCommandPayloadSchema = /* @__PURE__ */ z.object({
  command: z.string(),
  commandId: z.string().optional(),
});

export const shellCommandResultSchema = /* @__PURE__ */ z.object({
  stdout: z.string(),
  stderr: z.string(),
  isError: z.boolean().optional(),
  backgrounded: z.boolean().optional(),
});

export const cancelShellCommandPayloadSchema = /* @__PURE__ */ z.object({
  commandId: z.string(),
});

export const setModelPayloadSchema = /* @__PURE__ */ z.object({
  model: z.string(),
});

export const setModelResultSchema = /* @__PURE__ */ z.object({
  model: z.string(),
  providerName: z.string().optional(),
  notice: z.string().optional(),
});

export const setEffortPayloadSchema = /* @__PURE__ */ z.object({
  effort: z.string().min(1),
});

export const setEffortResultSchema = /* @__PURE__ */ z.object({
  effort: z.string(),
});

const contextRebuildSurfaceSchema = /* @__PURE__ */ z.enum(['profile', 'prompt_fields', 'skills', 'instructions', 'plugins', 'mcp', 'injections']);

const contextRebuildChangesSchema = /* @__PURE__ */ z.object({
  profile: z.boolean(),
  promptFields: z.boolean(),
  skills: z.boolean(),
  instructions: z.boolean(),
  plugins: z.boolean(),
  mcp: z.boolean(),
  injections: z.boolean(),
});

const contextRebuildUnsupportedSchema = /* @__PURE__ */ z.object({
  surface: z.union([contextRebuildSurfaceSchema, z.literal('executor_session')]),
  reason: z.string(),
});

export const contextRebuildResultSchema = /* @__PURE__ */ z.object({
  rebuilt: z.array(contextRebuildSurfaceSchema),
  changed: z.boolean(),
  changes: contextRebuildChangesSchema.optional(),
  outcome: z.enum(['applied', 'partial', 'failed']),
  queued: z.boolean().optional(),
  unsupported: z.array(contextRebuildUnsupportedSchema),
  appliesOn: z.literal('next_request'),
  readiness: z.object({
    mcp: z.array(z.object({
      runtimeName: z.string(),
      connection: z.enum(['enabled', 'disabled', 'connecting', 'connected', 'failed', 'unavailable']),
      error: z.string().optional(),
    })),
    plugins: z.object({
      state: z.enum(['ready', 'pending', 'failed', 'unavailable']),
      errors: z.array(z.string()),
    }),
  }),
});

export const contextRebuildControlSchema = /* @__PURE__ */ z.object({
  enabled: z.boolean(),
  outcome: z.enum(['applied', 'partial', 'failed']).optional(),
  trigger: z.enum([
    'manual',
    'compaction',
    'fresh_start',
    'summary',
    'restore',
    'model_switch_fresh',
    'model_switch_compact',
    'context_clear',
  ]).optional(),
  at: z.string().optional(),
  error: z.string().optional(),
  changes: contextRebuildChangesSchema.optional(),
  rebuilt: z.array(contextRebuildSurfaceSchema),
  unsupported: z.array(contextRebuildUnsupportedSchema),
});

export const contextStrategySchema = /* @__PURE__ */ z.enum(['summarize', 'auto', 'fresh']);

export const contextStrategyStatusSchema = /* @__PURE__ */ z.object({
  strategy: contextStrategySchema,
  source: z.enum(['session', 'profile', 'model', 'global', 'default', 'subagent', 'executor']),
  shadow: z.boolean(),
});

export const runtimeBindingSchema = /* @__PURE__ */ z.object({
  workspaceId: z.string(),
  runtimeId: z.string(),
});

export const modelCapabilitySchema = /* @__PURE__ */ z.object({
  image_in: z.boolean(),
  video_in: z.boolean(),
  audio_in: z.boolean(),
  thinking: z.boolean(),
  tool_use: z.boolean(),
  max_context_tokens: z.number(),
  max_input_tokens: z.number().optional(),
  dynamically_loaded_tools: z.boolean().optional(),
});

export const permissionModeSchema = /* @__PURE__ */ z.enum(['manual', 'auto', 'review', 'yolo']);

export const setPermissionPayloadSchema = /* @__PURE__ */ z.object({
  mode: permissionModeSchema,
});

export const agentLoopStatusSchema = /* @__PURE__ */ z.object({
  state: z.enum(['idle', 'running']),
  activeTurnId: z.number().optional(),
  lastTurnResult: z.enum(['completed', 'failed', 'cancelled']).optional(),
  finalizing: z.boolean().optional(),
  executionPaused: z.boolean().optional(),
  persistenceFailure: z.object({
    executionOutcome: z.enum(['completed', 'failed', 'cancelled']),
    message: z.string(),
  }).optional(),
  pendingTurnIds: z.array(z.number()),
  hasPendingRequests: z.boolean(),
  pendingRequestKinds: z.array(z.string()).optional(),
  activeTraceId: z.string().optional(),
});

export const tokenUsageSchema = /* @__PURE__ */ z.object({
  inputOther: z.number(),
  output: z.number(),
  inputCacheRead: z.number(),
  inputCacheCreation: z.number(),
});

export const usageStatusSchema = /* @__PURE__ */ z.object({
  byModel: z.record(z.string(), tokenUsageSchema).optional(),
  currentTurn: tokenUsageSchema.optional(),
  total: tokenUsageSchema.optional(),
});

/**
 * `AgentContextData` — `history` items are full `ContextMessage`s (deep
 * `Message` / `Tool` / `PromptOrigin` unions); mirrored as `unknown` entries.
 */
export const agentContextDataSchema = /* @__PURE__ */ z.object({
  history: z.array(z.unknown()),
  tokenCount: z.number(),
});

/** `AgentCommandInfo` (`agent-core-v2/agent/command/agentCommand.ts`). */
export const agentCommandInfoSchema = /* @__PURE__ */ z.object({
  name: z.string(),
  description: z.string().optional(),
  source: z.string(),
});

/** The facade's `runCommand` input shape. */
export const runCommandPayloadSchema = /* @__PURE__ */ z.object({
  name: z.string(),
  args: z.string().optional(),
});

/** `PlanData = null | { id, content, path }` — null is JSON-representable. */
export const planDataSchema = /* @__PURE__ */ z.union([
  z.null(),
  z.object({
    id: z.string(),
    content: z.string(),
    path: z.string(),
  }),
]);

export const cancelPlanPayloadSchema = /* @__PURE__ */ z.object({
  id: z.string().optional(),
});

export const getTasksPayloadSchema = /* @__PURE__ */ z.object({
  activeOnly: z.boolean().optional(),
  limit: z.number().optional(),
});

const taskLifecycleStatusSchema = /* @__PURE__ */ z.enum([
  'running',
  'completed',
  'failed',
  'timed_out',
  'killed',
  'lost',
]);

const taskInfoBaseFields = {
  taskId: z.string(),
  description: z.string(),
  status: taskLifecycleStatusSchema,
  detached: z.boolean().optional(),
  startedAt: z.number(),
  endedAt: z.union([z.number(), z.null()]),
  stopReason: z.string().optional(),
  cleanupPending: z.boolean().optional(),
  terminalNotificationSuppressed: z.boolean().optional(),
  timeoutMs: z.number().optional(),
  receipt: taskReceiptSchema.optional(),
  receiptVerification: z.enum(['verified', 'legacy_unverified', 'invalid']).optional(),
} as const;

/** Protocol `TaskInfo` union (`protocol/src/events.ts`). */
export const agentTaskInfoSchema = /* @__PURE__ */ z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('process'),
    command: z.string(),
    pid: z.number(),
    exitCode: z.union([z.number(), z.null()]),
    ...taskInfoBaseFields,
  }),
  z.object({
    kind: z.literal('agent'),
    agentId: z.string().optional(),
    profile: z.string().optional(),
    model: z.string().optional(),
    thinkingEffort: z.string().optional(),
    ...taskInfoBaseFields,
  }),
  z.object({
    kind: z.literal('question'),
    questionCount: z.number(),
    toolCallId: z.string().optional(),
    ...taskInfoBaseFields,
  }),
  z.object({ kind: z.literal('media'), jobId: z.string(), ...taskInfoBaseFields }),
]);

export type AgentTaskInfo = z.infer<typeof agentTaskInfoSchema>;

export const stopTaskPayloadSchema = /* @__PURE__ */ z.object({
  taskId: z.string(),
  reason: z.string().optional(),
});

export const getTaskOutputPayloadSchema = /* @__PURE__ */ z.object({
  taskId: z.string(),
  tail: z.number().optional(),
});
