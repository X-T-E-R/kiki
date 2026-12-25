import { z } from 'zod';
import { contentWindowSchema } from './content';
import { textPresentationSchema } from './presentation';
import { transcriptReadSchema } from './read';
import { agentRunSourceSchema } from './agentReference';
import { transcriptUserOriginViaSchema } from './origin';
import { NATIVE_TOOL_CATEGORIES, NATIVE_TOOL_PROTOCOLS } from '../model/native';

export const turnIdSchema = z.string().min(1);
export const stepIdSchema = z.string().min(1);
export const frameIdSchema = z.string().min(1);
export const taskIdSchema = z.string().min(1);
export const agentIdSchema = z.string().min(1);

export const transcriptProvenanceSchema = z.object({
  source: z.enum(['engine', 'legacy-wire']),
  recordOrdinal: z.number().int().nonnegative().optional(),
  recordSpan: z.object({
    startByteOffset: z.number().int().nonnegative(),
    endByteOffset: z.number().int().nonnegative(),
  }).refine(span => span.endByteOffset > span.startByteOffset).optional(),
  partOrdinal: z.number().int().nonnegative().optional(),
});

export const transcriptLineageSchema = z.object({
  replacesMessageId: z.string().optional(),
  parentMessageId: z.string().optional(),
  rewriteId: z.string().optional(),
});

export const transcriptMessageIdentitySchema = z.object({
  messageId: z.string().min(1),
  role: z.enum(['user', 'assistant', 'tool', 'system']),
  revision: z.number().int().nonnegative(),
  provenance: transcriptProvenanceSchema,
  lineage: transcriptLineageSchema.optional(),
});

export const transcriptPartIdentitySchema = z.object({
  partId: z.string().min(1),
  messageId: z.string().optional(),
  revision: z.number().int().nonnegative(),
  provenance: transcriptProvenanceSchema,
});

export const transcriptAnchorSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('turn'), turnId: turnIdSchema }),
  z.object({ kind: z.literal('step'), turnId: turnIdSchema, stepId: stepIdSchema }),
  z.object({
    kind: z.literal('frame'),
    turnId: turnIdSchema,
    stepId: stepIdSchema,
    frameId: frameIdSchema,
  }),
  z.object({ kind: z.literal('tool_call'), toolCallId: z.string().min(1) }),
]);

const AGENT_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * Whether an agent id is a single plain name. Ids are joined into filesystem
 * paths server-side (`<sessionDir>/agents/<agentId>/`), so anything
 * path-hostile must be rejected before it can escape the agents directory
 * or crash the read.
 */
export function isPlainAgentId(agentId: string): boolean {
  return AGENT_ID_PATTERN.test(agentId) && agentId !== '.' && agentId !== '..';
}

export const turnOriginSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('user'), via: transcriptUserOriginViaSchema.optional(), payload: z.unknown().optional() }),
  z.object({
    kind: z.literal('cron'),
    taskId: taskIdSchema.optional(),
    payload: z.unknown().optional(),
  }),
  z.object({ kind: z.literal('task'), taskId: taskIdSchema, payload: z.unknown().optional() }),
  z.object({ kind: z.literal('external'), payload: z.unknown().optional() }),
  z.object({ kind: z.literal('hook'), payload: z.unknown().optional() }),
  z.object({ kind: z.literal('compaction'), payload: z.unknown().optional() }),
  z.object({ kind: z.literal('side'), payload: z.unknown().optional() }),
  z.object({ kind: z.literal('other'), payload: z.unknown().optional() }),
]);

export const transcriptUsageSchema = z.object({
  inputTokens: z.number().optional(),
  outputTokens: z.number().optional(),
  cachedTokens: z.number().optional(),
  cost: z.number().optional(),
});

export const transcriptTurnExecutionSchema = z.object({
  executorId: z.string(),
  protocol: z.string(),
  resumeMode: z.enum(['live', 'resume', 'load', 'new', 'handoff']),
  profileDelivery: z.enum(['native', 'first_prompt_preamble', 'system_prompt_override', 'developer_instructions', 'base_instructions']),
  fidelity: z.enum(['full', 'degraded']),
  losses: z.array(z.string()).readonly(),
});

/** Step token usage — the engine's `TokenUsage` wire shape, verbatim. */
export const stepUsageSchema = z.object({
  inputOther: z.number(),
  output: z.number(),
  inputCacheRead: z.number(),
  inputCacheCreation: z.number(),
});

export const stepTimingSchema = z.object({
  llmFirstTokenLatencyMs: z.number().optional(),
  llmStreamDurationMs: z.number().optional(),
  llmRequestBuildMs: z.number().optional(),
  llmServerFirstTokenMs: z.number().optional(),
  llmServerDecodeMs: z.number().optional(),
  llmClientConsumeMs: z.number().optional(),
});

export const stepRetrySchema = z.object({
  failedAttempt: z.number(),
  nextAttempt: z.number(),
  maxAttempts: z.number(),
  delayMs: z.number(),
  errorName: z.string(),
  errorMessage: z.string(),
  statusCode: z.number().optional(),
});

export const turnStateSchema = z.enum(['queued', 'running', 'completed', 'failed', 'cancelled']);
export const stepStateSchema = z.enum(['running', 'completed', 'interrupted', 'failed']);

export const messageDeliverySchema = z.object({
  deliveryId: z.string(),
  messageId: z.string(),
  turnId: turnIdSchema.optional(),
  stepId: stepIdSchema.optional(),
  step: z.number().int().nonnegative().optional(),
  deliveredAt: z.string().optional(),
  origin: z.enum(['user', 'queue', 'mailbox', 'recovery', 'injection']),
});

export const textFrameSchema = z.object({
  ...contentWindowSchema.shape,
  kind: z.literal('text'),
  delivery: messageDeliverySchema.optional(),
  frameId: frameIdSchema,
  part: transcriptPartIdentitySchema.optional(),
  role: z.enum(['assistant', 'user']),
  text: z.string(),
  presentation: textPresentationSchema.optional(),
  attachmentIds: z.array(z.string()).readonly().optional(),
  resourceLink: z.object({
    uri: z.string(), name: z.string().optional(), mimeType: z.string().optional(), size: z.number().optional(),
    title: z.string().optional(), description: z.string().optional(),
  }).optional(),
  taskId: taskIdSchema.optional(),
  origin: z.unknown().optional(),
});

export const thinkingFrameSchema = z.object({
  responseInstanceId: z.string().optional(),
  recordedStepId: z.string().optional(),
  kind: z.literal('thinking'),
  frameId: frameIdSchema,
  contentRefs: contentWindowSchema.shape.contentRefs,
  part: transcriptPartIdentitySchema.optional(),
  text: z.string(),
});

export const agentRefSchema = z.object({
  agentId: agentIdSchema,
  role: z.enum(['child']).optional(),
});

export const toolFrameProgressSchema = z.object({
  kind: z.enum(['stdout', 'stderr', 'progress', 'status', 'custom']),
  text: z.string().optional(),
  percent: z.number().optional(),
  customKind: z.string().optional(),
  customData: z.unknown().optional(),
});

export const toolCallFrameSchema = z.object({
  kind: z.literal('tool'),
  frameId: frameIdSchema,
  contentRefs: contentWindowSchema.shape.contentRefs,
  part: transcriptPartIdentitySchema.optional(),
  toolCallId: z.string(),
  name: z.string(),
  view: z.string().optional(),
  state: z.enum(['running', 'done', 'error', 'interrupted']),
  input: z.unknown().optional(),
  output: z.unknown().optional(),
  attachmentIds: z.array(z.string()).optional(),
  display: z.unknown().optional(),
  error: z.string().optional(),
  note: z.string().optional(),
  errorCode: z.string().optional(),
  inputText: z.string().optional(),
  progress: toolFrameProgressSchema.optional(),
  startedAt: z.string().optional(),
  endedAt: z.string().optional(),
  taskId: taskIdSchema.optional(),
  approvalId: z.string().optional(),
  todoId: z.string().optional(),
  agentRefs: z.array(agentRefSchema).readonly().optional(),
});

export const interactionSchema = z.object({
  ...contentWindowSchema.shape,
  interactionId: z.string(),
  interactionKind: z.enum(['approval', 'question']),
  toolCallId: z.string().optional(),
  origin: z.unknown().optional(),
  anchor: transcriptAnchorSchema.optional(),
  state: z.enum(['pending', 'approved', 'rejected', 'cancelled', 'answered', 'dismissed']),
  request: z.unknown().optional(),
  response: z.unknown().optional(),
  reviewer: z.object({
    backend: z.enum(['model', 'jev']),
    reason: z.string(),
    confidence: z.number().min(0).max(1),
  }).optional(),
});

export const noticeFrameSchema = z.object({
  kind: z.literal('notice'),
  frameId: frameIdSchema,
  contentRefs: contentWindowSchema.shape.contentRefs,
  part: transcriptPartIdentitySchema.optional(),
  level: z.enum(['error', 'warning', 'info']),
  source: z.string().optional(),
  message: z.string(),
  detail: z.unknown().optional(),
});

export const transcriptFrameSchema = z.discriminatedUnion('kind', [
  textFrameSchema,
  thinkingFrameSchema,
  toolCallFrameSchema,
  noticeFrameSchema,
]);

export const nativeToolProtocolSchema = z.enum(NATIVE_TOOL_PROTOCOLS);

export const nativeToolCategorySchema = z.enum(NATIVE_TOOL_CATEGORIES);

export const nativeFactCategorySchema = z.enum([...NATIVE_TOOL_CATEGORIES, 'custom']);

export const nativeFactStatusSchema = z.enum(['completed', 'in_progress', 'failed', 'incomplete']);

export const nativeSourceCitationSchema = z.object({
  url: z.string().min(1).optional(),
  title: z.string().optional(),
  snippet: z.string().optional(),
  startIndex: z.number().int().nonnegative().optional(),
  endIndex: z.number().int().nonnegative().optional(),
});

export const nativeCodeExecutionFactSchema = z.object({
  language: z.string().optional(),
  code: z.string().optional(),
  stdout: z.string().optional(),
  stderr: z.string().optional(),
  outcome: z.string().optional(),
});

export const nativeFactSchema = z.object({
  id: z.string().min(1).optional(),
  protocol: nativeToolProtocolSchema,
  category: nativeFactCategorySchema,
  toolName: z.string().min(1),
  status: nativeFactStatusSchema,
  query: z.string().optional(),
  queries: z.array(z.string()).readonly().optional(),
  sources: z.array(nativeSourceCitationSchema).readonly().optional(),
  fileIds: z.array(z.string().min(1)).readonly().optional(),
  codeExecution: nativeCodeExecutionFactSchema.optional(),
  summary: z.string().optional(),
});

export const nativeServerToolUsageSchema = z.object({
  webSearchCalls: z.number().int().nonnegative().optional(),
  webFetchCalls: z.number().int().nonnegative().optional(),
  imageGenerationCalls: z.number().int().nonnegative().optional(),
  codeExecutionCalls: z.number().int().nonnegative().optional(),
  fileSearchCalls: z.number().int().nonnegative().optional(),
  mcpCalls: z.number().int().nonnegative().optional(),
  otherCalls: z.number().int().nonnegative().optional(),
});

export const transcriptStepSchema = z.object({
  kind: z.literal('step'),
  stepId: stepIdSchema,
  turnId: turnIdSchema,
  ordinal: z.number().int(),
  state: stepStateSchema,
  frames: z.array(transcriptFrameSchema),
  startedAt: z.string().optional(),
  endedAt: z.string().optional(),
  usage: stepUsageSchema.optional(),
  finishReason: z.string().optional(),
  providerResponseId: z.string().optional(),
  timing: stepTimingSchema.optional(),
  retry: stepRetrySchema.optional(),
  endReason: z.string().optional(),
  endMessage: z.string().optional(),
  nativeFacts: z.array(nativeFactSchema).readonly().optional(),
  serverToolUsage: nativeServerToolUsageSchema.optional(),
});

export const transcriptTurnSchema = z.object({
  kind: z.literal('turn'),
  turnId: turnIdSchema,
  contentRefs: contentWindowSchema.shape.contentRefs,
  ordinal: z.number().int(),
  state: turnStateSchema,
  origin: turnOriginSchema,
  promptId: z.string().min(1).optional(),
  message: transcriptMessageIdentitySchema.optional(),
  delivery: messageDeliverySchema.optional(),
  prompt: z.string().optional(),
  presentation: textPresentationSchema.optional(),
  attachmentIds: z.array(z.string()).readonly().optional(),
  steps: z.array(transcriptStepSchema),
  stepsPartial: z.boolean().optional(),
  startedAt: z.string().optional(),
  endedAt: z.string().optional(),
  usage: transcriptUsageSchema.optional(),
  execution: transcriptTurnExecutionSchema.optional(),
  durationMs: z.number().optional(),
  cancellation: z.enum(['user', 'aborted', 'recovery', 'unknown']).optional(),
  error: z.string().optional(),
  errorDetails: z.string().optional(),
});

export const transcriptMarkerSchema = z.object({
  ...contentWindowSchema.shape,
  kind: z.literal('marker'),
  markerId: z.string(),
  marker: z.string(),
  payload: z.unknown().optional(),
  at: z.string().optional(),
});

export const transcriptTaskRefSchema = z.object({
  kind: z.literal('taskref'),
  refId: z.string(),
  taskId: taskIdSchema,
  at: z.string().optional(),
});

export const transcriptItemSchema = z.discriminatedUnion('kind', [
  transcriptTurnSchema,
  transcriptMarkerSchema,
  transcriptTaskRefSchema,
]);

export const transcriptTaskSchema = z.object({
  ...contentWindowSchema.shape,
  taskId: taskIdSchema,
  kind: z.enum(['shell', 'subagent', 'tool', 'other']),
  state: z.enum(['running', 'completed', 'failed', 'timed_out', 'killed', 'lost']),
  detached: z.boolean(),
  lifetime: z.enum(['finite', 'service']).optional(),
  ownerAgentId: agentIdSchema.optional(),
  ownerTurnId: z.number().int().nonnegative().optional(),
  goalId: z.string().optional(),
  receipt: z.object({
    schemaVersion: z.literal(1),
    path: z.string(),
    mediaType: z.string(),
    bytes: z.number().int().nonnegative(),
    sha256: z.string(),
    contentState: z.enum(['final', 'unavailable']),
    committedAt: z.string(),
    sourceTurnId: z.number().int().nonnegative().optional(),
  }).optional(),
  receiptVerification: z.enum(['verified', 'legacy_unverified', 'invalid']).optional(),
  name: z.string().optional(),
  subagentName: z.string().optional(),
  model: z.string().optional(),
  thinkingEffort: z.string().optional(),
  thinkingEffortExplicit: z.boolean().optional(),
  executorId: z.string().optional(),
  executorProtocol: z.string().optional(),
  sourceRef: agentRunSourceSchema.optional(),
  parentToolCallId: z.string().optional(),
  toolCallId: z.string().optional(),
  questionCount: z.number().int().nonnegative().optional(),
  exitCode: z.number().int().nullable().optional(),
  taskKind: z.string().optional(),
  description: z.string().optional(),
  command: z.string().optional(),
  agentId: agentIdSchema.optional(),
  outputTail: z.string(),
  startedAt: z.string().optional(),
  endedAt: z.string().optional(),
  resultSummary: z.string().optional(),
  error: z.string().optional(),
  stateReason: z.string().optional(),
  usage: stepUsageSchema.optional(),
});

export const goalMetaSchema = z.object({
  goalId: z.string().optional(),
  turnsUsed: z.number().optional(),
  wallClockMs: z.number().optional(),
  turnBudget: z.number().optional(),
  wallClockBudgetMs: z.number().optional(),
  terminalReason: z.string().optional(),
  objective: z.string(),
  status: z.enum(['active', 'paused', 'blocked', 'complete']),
  completionCriterion: z.string().optional(),
  followUpTiming: z.enum(['subagents_done', 'tasks_done']).optional(),
  controlRevision: z.number().int().nonnegative().optional(),
  budgetUsed: z.number().optional(),
  budgetLimit: z.number().optional(),
});

export const modesMetaSchema = z.object({
  plan: z.object({ reviewPath: z.string().optional(), version: z.number().optional() }).optional(),
});

/** `meta.merge` contract shape: a mode key set to `null` clears that badge. */
export const modesMetaMergeSchema = z.object({
  plan: z
    .object({ reviewPath: z.string().optional(), version: z.number().optional() })
    .nullable()
    .optional(),
});

/** Same shape as the wire `agentPhaseSchema`, re-declared (this package must not import the server). */
export const agentPhaseMetaSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('idle') }),
  z.object({
    kind: z.literal('running'),
    turnId: z.number(),
    step: z.number(),
    stepId: z.string(),
    since: z.number(),
  }),
  z.object({
    kind: z.literal('streaming'),
    turnId: z.number(),
    step: z.number(),
    stepId: z.string(),
    stream: z.enum(['assistant', 'thinking', 'tool_call']),
    toolCallId: z.string().optional(),
    toolName: z.string().optional(),
    since: z.number(),
  }),
  z.object({
    kind: z.literal('tool_call'),
    turnId: z.number(),
    step: z.number(),
    toolCallId: z.string(),
    name: z.string(),
    since: z.number(),
  }),
  z.object({
    kind: z.literal('retrying'),
    turnId: z.number(),
    step: z.number(),
    stepId: z.string(),
    failedAttempt: z.number(),
    nextAttempt: z.number(),
    maxAttempts: z.number(),
    delayMs: z.number(),
    errorName: z.string().optional(),
    statusCode: z.number().optional(),
    since: z.number(),
  }),
  z.object({
    kind: z.literal('awaiting_approval'),
    turnId: z.number(),
    step: z.number().optional(),
    approval: z.unknown().optional(),
    since: z.number(),
  }),
  z.object({
    kind: z.literal('interrupted'),
    turnId: z.number(),
    step: z.number().optional(),
    reason: z.enum(['aborted', 'max_steps', 'error']),
    message: z.string().optional(),
    at: z.number(),
  }),
  z.object({
    kind: z.literal('ended'),
    turnId: z.number(),
    reason: z.enum(['completed', 'cancelled', 'failed', 'blocked']),
    durationMs: z.number().optional(),
    at: z.number(),
  }),
]);

export const agentUsageMetaSchema = z.object({
  byModel: z.record(z.string(), stepUsageSchema).optional(),
  currentTurn: stepUsageSchema.optional(),
  total: stepUsageSchema.optional(),
});

export const agentStatusMetaSchema = z.object({
  model: z.string().optional(),
  thinkingEffort: z.string().optional(),
  usage: agentUsageMetaSchema.optional(),
  contextTokens: z.number().optional(),
  maxContextTokens: z.number().optional(),
  contextUsage: z.number().optional(),
  permission: z.enum(['manual', 'auto', 'review', 'yolo']).optional(),
  phase: agentPhaseMetaSchema.optional(),
});

export const promptQueueHoldMetaSchema = z.object({
  reason: z.literal('recovery'),
  count: z.number().int().nonnegative(),
});

export const modelSwitchQueuePositionsMetaSchema = z.record(z.string(), z.number().int().nonnegative());

export const transcriptMetaSchema = z.object({
  ...contentWindowSchema.shape,
  branchStartOrdinal: z.number().int().optional(),
  goal: goalMetaSchema.optional(),
  modes: modesMetaSchema.optional(),
  activity: z.enum(['idle', 'turn', 'disposing', 'unknown']).optional(),
  agent: agentStatusMetaSchema.optional(),
  promptQueueHold: promptQueueHoldMetaSchema.optional(),
  modelSwitchQueuePositions: modelSwitchQueuePositionsMetaSchema.optional(),
});

/** Clearable fields set to `null` in a merge are removed from the materialized meta. */
export const transcriptMetaMergeSchema = transcriptMetaSchema.extend({
  goal: goalMetaSchema.nullable().optional(),
  modes: modesMetaMergeSchema.optional(),
  promptQueueHold: promptQueueHoldMetaSchema.nullable().optional(),
  modelSwitchQueuePositions: modelSwitchQueuePositionsMetaSchema.nullable().optional(),
});

export const attachmentSchema = z.object({
  ...contentWindowSchema.shape,
  attachmentId: z.string(),
  mediaType: z.string(),
  name: z.string().optional(),
  size: z.number().optional(),
  source: z
    .discriminatedUnion('kind', [
      z.object({ kind: z.literal('url'), url: z.string() }),
      z.object({ kind: z.literal('file'), fileId: z.string() }),
      z.object({ kind: z.literal('session_media'), fileId: z.string() }),
    ])
    .optional(),
  originalFileId: z.string().optional(),
  owner: transcriptAnchorSchema.optional(),
  placeholder: z.string().optional(),
});

export const todoItemSchema = z.object({
  title: z.string(),
  status: z.enum(['pending', 'in_progress', 'done']),
});

export const todoNotesSchema = z.object({
  goal: z.string().optional(),
  directives: z.string().optional(),
  decided: z.string().optional(),
  rejected: z.string().optional(),
  evidence: z.string().optional(),
  files: z.string().optional(),
  next: z.string().optional(),
  open: z.string().optional(),
}).catchall(z.string());

export const todoNotesMetaSchema = z.object({
  rev: z.number().int().nonnegative(),
  hash: z.string(),
  writtenTurn: z.number().int().nonnegative(),
  writtenStep: z.string(),
  coveredMessageId: z.string(),
  windowEpoch: z.number().int().nonnegative(),
  reviewedMessageId: z.string().optional(),
  reviewedWindowEpoch: z.number().int().nonnegative().optional(),
});

export const todoNotesStatusSchema = z.object({
  state: z.literal('incompatible'),
  wireOrdinal: z.number().int().nonnegative(),
  schemaVersion: z.number().int().nonnegative(),
  fields: z.array(z.string()),
});

export const todoNotesUpdateSchema = z.object({
  notes: todoNotesSchema.optional(),
  notesMeta: todoNotesMetaSchema.optional(),
  writer: z.string().optional(),
}).strict();

export const todoSchema = z.object({
  ...contentWindowSchema.shape,
  todoId: z.string(),
  items: z.array(todoItemSchema),
  notes: todoNotesSchema.optional(),
  notesMeta: todoNotesMetaSchema.optional(),
  notesStatus: todoNotesStatusSchema.optional(),
  updatedAt: z.string().optional(),
});

export const transcriptTaskDetailRefSchema = z.object({
  kind: z.literal('task'),
  taskId: taskIdSchema,
});

export const transcriptAttachmentDetailRefSchema = z.object({
  kind: z.literal('attachment'),
  attachmentId: z.string().min(1),
});

export const transcriptPromptDetailRefSchema = z.object({
  kind: z.literal('prompt'),
  promptId: z.string().min(1),
});

export const transcriptDetailRefSchema = z.discriminatedUnion('kind', [
  transcriptTaskDetailRefSchema,
  transcriptAttachmentDetailRefSchema,
  transcriptPromptDetailRefSchema,
]);

export const transcriptGlobalEntityCoverageSchema = z.object({
  returned: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  hasMore: z.boolean(),
});

export const transcriptGlobalCoverageSchema = z.object({
  version: z.literal(1),
  tasks: transcriptGlobalEntityCoverageSchema,
  attachments: transcriptGlobalEntityCoverageSchema,
  prompts: transcriptGlobalEntityCoverageSchema,
  interactions: transcriptGlobalEntityCoverageSchema.optional(),
  todos: transcriptGlobalEntityCoverageSchema.optional(),
});

export const transcriptPromptRuntimeControlsSchema = z.object({
  execution: z.object({
    executor: z.string().min(1),
    profile: z.string().min(1).optional(),
    profile_file: z.string().min(1).optional(),
    overrides: z.object({
      model: z.string().min(1).nullable().optional(),
      thinking: z.string().min(1).nullable().optional(),
      permission_mode: z.enum(['manual', 'auto', 'review', 'yolo']).nullable().optional(),
      kiki_context: z.array(z.enum(['memory', 'board', 'cron', 'threads', 'history', 'hooks'])).nullable().optional(),
      allow_kiki_subagents: z.boolean().nullable().optional(),
    }).optional(),
  }).optional(),
  profile: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  modelSwitchMode: z.enum(['direct', 'compact', 'fresh']).optional(),
  thinking: z.string().min(1).nullable().optional(),
  permissionMode: z.enum(['manual', 'auto', 'review', 'yolo']).optional(),
  planGate: z.enum(['free', 'gated']).optional(),
  planMode: z.boolean().optional(),
});

export const transcriptPromptSchema = z.object({
  ...contentWindowSchema.shape,
  runtimeControls: transcriptPromptRuntimeControlsSchema.optional(),
  promptId: z.string(),
  status: z.enum(['running', 'queued', 'blocked', 'completed', 'failed', 'aborted']),
  userMessageId: z.string().optional(),
  content: z.unknown().optional(),
  originKind: z.literal('cron_job').optional(),
  originDeliveryMode: z.enum(['queue', 'steer', 'idle']).optional(),
  createdAt: z.string(),
  finishedAt: z.string().optional(),
  queuePosition: z.number().int().nonnegative().optional(),
  abortedBeforeStart: z.boolean().optional(),
  steerAccepted: z.literal(true).optional(),
  deliveryReason: z.enum([
    'model_switch_boundary',
    'no_active_turn',
    'executor_deferred',
    'external_retry',
    'interrupted_turn',
  ]).optional(),
  steeredAt: z.string().optional(),
  appendTiming: z.enum(['agent_idle', 'subagents_done', 'tasks_done']).optional(),
  revision: z.number().int().nonnegative().optional(),
  error: z.string().optional(),
  errorDetails: z.string().optional(),
  detailRef: transcriptPromptDetailRefSchema.optional(),
});

export const transcriptTaskWithDetailSchema = transcriptTaskSchema.extend({
  detailRef: transcriptTaskDetailRefSchema.optional(),
});

export const transcriptAttachmentWithDetailSchema = attachmentSchema.extend({
  detailRef: transcriptAttachmentDetailRefSchema.optional(),
});

export const agentTranscriptSnapshotSchema = z.object({
  items: z.array(transcriptItemSchema),
  tasks: z.array(transcriptTaskWithDetailSchema),
  interactions: z.array(interactionSchema).default([]),
  attachments: z.array(transcriptAttachmentWithDetailSchema).default([]),
  todos: z.array(todoSchema).default([]),
  prompts: z.array(transcriptPromptSchema).default([]),
  taskRefs: z.array(transcriptDetailRefSchema).optional(),
  attachmentRefs: z.array(transcriptDetailRefSchema).optional(),
  promptRefs: z.array(transcriptDetailRefSchema).optional(),
  globalCoverage: transcriptGlobalCoverageSchema.optional(),
  toolCallCount: z.number().int().nonnegative().optional(),
  toolCallCountKnown: z.boolean().optional(),
  meta: transcriptMetaSchema,
  hasMoreOlder: z.boolean().optional(),
  olderCursor: z.string().optional(),
});

export const turnHeaderSchema = transcriptTurnSchema.omit({ steps: true });
export const stepHeaderSchema = transcriptStepSchema.omit({ frames: true });

export const appendTargetSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('frame'),
    turnId: turnIdSchema,
    stepId: stepIdSchema,
    frameId: frameIdSchema,
  }),
  z.object({ type: z.literal('task'), taskId: taskIdSchema }),
]);

export const transcriptOperationSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('reset'),
    agentId: agentIdSchema,
    snapshot: agentTranscriptSnapshotSchema,
    grade: z.enum(['turn', 'block', 'delta']).optional(),
    coverage: z
      .discriminatedUnion('kind', [
        z.object({ kind: z.literal('full'), hasMoreOlder: z.literal(false) }),
        z.object({ kind: z.literal('unknown'), hasMoreOlder: z.literal(true) }),
        z.object({
          kind: z.literal('tail'),
          fromTurnId: turnIdSchema.optional(),
          throughTurnId: turnIdSchema.optional(),
          hasMoreOlder: z.boolean(),
        }),
      ])
      .optional(),
  }),
  z.object({ op: z.literal('turn.upsert'), turn: turnHeaderSchema }),
  z.object({ op: z.literal('step.upsert'), turnId: turnIdSchema, step: stepHeaderSchema }),
  z.object({
    op: z.literal('frame.upsert'),
    turnId: turnIdSchema,
    stepId: stepIdSchema,
    stepIndex: z.number().int().nonnegative().optional(),
    frameIndex: z.number().int().nonnegative().optional(),
    place: z.enum(['safety_boundary']).optional(),
    frame: transcriptFrameSchema,
  }),
  z.object({
    op: z.literal('frame.remove'),
    turnId: turnIdSchema,
    stepId: stepIdSchema,
    frameId: frameIdSchema,
  }),
  z.object({
    op: z.literal('tool.count.set'),
    count: z.number().int().nonnegative().optional(),
  }),
  z.object({
    op: z.literal('append'),
    target: appendTargetSchema,
    stepIndex: z.number().int().nonnegative().optional(),
    frameIndex: z.number().int().nonnegative().optional(),
    offset: z.number().int().nonnegative(),
    text: z.string(),
  }),
  z.object({
    op: z.literal('marker.upsert'),
    item: transcriptMarkerSchema,
    beforeTurn: z.number().int().optional(),
  }),
  z.object({
    op: z.literal('taskref.upsert'),
    item: transcriptTaskRefSchema,
    beforeTurn: z.number().int().optional(),
  }),
  z.object({ op: z.literal('task.upsert'), task: transcriptTaskSchema }),
  z.object({ op: z.literal('interaction.upsert'), interaction: interactionSchema }),
  z.object({ op: z.literal('attachment.upsert'), attachment: attachmentSchema }),
  z.object({ op: z.literal('todo.upsert'), todo: todoSchema }),
  z.object({ op: z.literal('prompt.upsert'), prompt: transcriptPromptSchema }),
  z.object({ op: z.literal('meta.merge'), meta: transcriptMetaMergeSchema }),
  z.object({ op: z.literal('items.remove'), ids: z.array(z.string()) }),
]);

export const transcriptOpBatchSchema = z.object({
  agentId: agentIdSchema,
  ops: z.array(transcriptOperationSchema),
});

export const transcriptGradeSchema = z.enum(['off', 'turn', 'block', 'delta']);

export const transcriptSeqSchema = z.number().int().nonnegative();

export const transcriptCursorSchema = z.object({
  epoch: z.string().min(1).optional(),
  seq: transcriptSeqSchema,
});

export const transcriptCoverageSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('full'), hasMoreOlder: z.literal(false) }),
  z.object({ kind: z.literal('unknown'), hasMoreOlder: z.literal(true) }),
  z.object({
    kind: z.literal('tail'),
    fromTurnId: turnIdSchema.optional(),
    throughTurnId: turnIdSchema.optional(),
    hasMoreOlder: z.boolean(),
  }),
]);

const transcriptCursorInputSchema = z.preprocess(
  (value) => (typeof value === 'number' ? { epoch: undefined, seq: value } : value),
  transcriptCursorSchema,
);

export const transcriptGradeSpecSchema = z.record(z.string(), transcriptGradeSchema);

export const transcriptSubscribeV2PayloadSchema = z.object({
  session_id: z.string().min(1),
  transcript: transcriptGradeSpecSchema,
  transcript_since: z.record(z.string(), transcriptCursorInputSchema).optional(),
  transcript_coverage_version: z.unknown().optional(),
});

export type TranscriptSubscribeV2Payload = z.infer<typeof transcriptSubscribeV2PayloadSchema>;

export const transcriptOpsQuerySchema = z
  .object({
    agent_id: agentIdSchema,
    epoch: z.string().min(1).optional(),
    since_seq: z.coerce.number().int().min(0),
    grade: z.enum(['turn', 'block', 'delta']).default('delta'),
    transcript_coverage_version: z.string().optional(),
  })
  .superRefine((value, ctx) => {
    if (!isPlainAgentId(value.agent_id)) {
      ctx.addIssue({
        code: 'custom',
        message: 'agent_id must be a plain agent id (no path separators)',
        path: ['agent_id'],
      });
    }
  });

/**
 * `GET /v1/sessions/{session_id}/transcript` contract shape, owned by this
 * package: `agent_id` (required) + turn cursor (`before_turn` / `after_turn`,
 * mutually exclusive) + `page_size` (default 20, max 100). The page unit is
 * the turn (contiguous turn slice plus segment markers/taskrefs); `tasks`,
 * `interactions`, `meta`, `agents` and `pending_interactions` are global
 * state and ship unpaginated with every response.
 */
export const transcriptQuerySchema = z
  .object({
    agent_id: agentIdSchema,
    before_turn: z.string().min(1).optional(),
    before_item: z.string().min(1).max(512).optional(),
    after_turn: z.string().min(1).optional(),
    after_item: z.string().min(1).optional(),
    page_size: z.number().int().min(1).max(100).optional(),
  })
  .superRefine((value, ctx) => {
    if ([value.before_turn, value.before_item, value.after_turn, value.after_item].filter((entry) => entry !== undefined).length > 1) {
      ctx.addIssue({
        code: 'custom',
        message: 'before_turn, before_item, after_turn and after_item are mutually exclusive',
        path: ['before_turn'],
      });
    }
    if (!isPlainAgentId(value.agent_id)) {
      ctx.addIssue({
        code: 'custom',
        message: 'agent_id must be a plain agent id (no path separators)',
        path: ['agent_id'],
      });
    }
  });

export const agentDescriptorSchema = z.object({
  agentId: agentIdSchema,
  type: z.enum(['main', 'sub', 'independent']).optional(),
  parentAgentId: agentIdSchema.optional(),
  delegator: z
    .discriminatedUnion('kind', [
      z.object({ kind: z.literal('agent'), agentId: agentIdSchema }),
      z.object({ kind: z.literal('external'), delegationId: z.string().min(1) }),
    ])
    .optional(),
  label: z.string().optional(),
  name: z.string().optional(),
  branchTitle: z.string().optional(),
  isBranch: z.boolean().optional(),
  branchSeed: z.enum(['fresh', 'compact', 'verbatim']).optional(),
  branchInitiator: z.enum(['user', 'agent']).optional(),
  toolsLocked: z.boolean().optional(),
  branchSealed: z.boolean().optional(),
  branchBaseTurnId: z.number().int().nonnegative().optional(),
  branchBaseMessageId: z.string().min(1).optional(),
  createdAt: z.string().optional(),
  disposedAt: z.string().optional(),
});

export const transcriptResponseSchema = z.object({
  session_id: z.string().min(1),
  agent_id: agentIdSchema,
  items: z.array(transcriptItemSchema),
  has_more: z.boolean(),
  next_cursor: z.string().optional(),
  globalCoverage: transcriptGlobalCoverageSchema.optional(),
  tool_call_count: z.number().int().nonnegative().optional(),
  tasks: z.array(transcriptTaskSchema),
  interactions: z.array(interactionSchema).default([]),
  attachments: z.array(attachmentSchema).default([]),
  todos: z.array(todoSchema).default([]),
  prompts: z.array(transcriptPromptSchema).default([]),
  meta: transcriptMetaSchema,
  agents: z.array(agentDescriptorSchema),
  pending_interactions: z.array(z.string()),
  cursor: transcriptCursorSchema.optional(),
  coverage: transcriptCoverageSchema,
  read: transcriptReadSchema.optional(),
});
export type TranscriptResponse = z.infer<typeof transcriptResponseSchema>;

export const transcriptOpsCatchupResponseSchema = z.object({
  session_id: z.string().min(1),
  agent_id: agentIdSchema,
  epoch: z.string().min(1),
  batches: z.array(
    z.object({
      seq: transcriptSeqSchema,
      ops: z.array(transcriptOperationSchema),
    }),
  ),
  through_seq: transcriptSeqSchema,
  complete: z.boolean(),
  has_more: z.boolean().optional(),
  read: transcriptReadSchema.optional(),
});
export type TranscriptOpsCatchupResponse = z.infer<typeof transcriptOpsCatchupResponseSchema>;

/**
 * One turn-opening input, projected out of a transcript for the
 * user-messages read: every turn whose `prompt` is defined (real user text,
 * user-slash skill/plugin commands, cron prompts, …). `origin` stays on the
 * entry so the caller can tell those kinds apart.
 */
export const transcriptUserMessageSchema = z.object({
  turn_id: turnIdSchema,
  ordinal: z.number().int(),
  state: turnStateSchema,
  origin: turnOriginSchema,
  prompt: z.string(),
  attachment_ids: z.array(z.string()).optional(),
  started_at: z.string().optional(),
  contentRefs: contentWindowSchema.shape.contentRefs,
});

/**
 * `GET /v1/sessions/{session_id}/transcript/user-messages` contract shape:
 * per-agent user messages (agents are separate transcripts — user input is
 * each agent's own). `agent_id` optional on the query: present reads one
 * agent, absent reads every rostered agent. `attachments` carries the
 * entities referenced by the listed messages (metadata only, never bytes).
 */
export const transcriptUserMessagesResponseSchema = z.object({
  agents: z.array(
    z.object({
      agent_id: agentIdSchema,
      messages: z.array(transcriptUserMessageSchema),
      attachments: z.array(attachmentSchema).default([]),
      has_more: z.boolean().optional(),
      next_cursor: z.string().min(1).optional(),
    }),
  ),
  has_more: z.boolean().optional(),
  next_cursor: z.string().min(1).optional(),
});
export type TranscriptUserMessagesResponse = z.infer<typeof transcriptUserMessagesResponseSchema>;

/**
 * The review round-trip of one ExitPlanMode call, projected from the linked
 * approval interaction. Absent when the call never went through an
 * interactive review (auto permission mode, or a configured allow rule).
 */
export const transcriptPlanReviewSchema = z.object({
  state: z.enum(['pending', 'approved', 'rejected', 'cancelled']),
  selected_option: z.string().optional(),
  feedback: z.string().optional(),
});

/**
 * One ExitPlanMode call's plan information. `source` records which fact the
 * content was projected from — the linked approval interaction's `request`
 * display (interactive review), the live tool frame's display (auto mode),
 * or the tool result output text (cold rebuilds without an interaction).
 */
export const transcriptPlanEntrySchema = z.object({
  tool_call_id: z.string(),
  turn_id: turnIdSchema,
  source: z.enum(['interaction', 'display', 'output']),
  plan: z.string(),
  path: z.string().optional(),
  options: z
    .array(z.object({ label: z.string(), description: z.string().optional() }))
    .optional(),
  review: transcriptPlanReviewSchema.optional(),
  contentRefs: contentWindowSchema.shape.contentRefs,
});

/**
 * `GET /v1/sessions/{session_id}/transcript/plan` contract shape: the plans
 * of one agent's ExitPlanMode calls, in timeline order. `tool_call_id`
 * optional on the query: present narrows the read to that one call (unknown
 * id → 40416), absent lists every call with recoverable plan content.
 */
export const transcriptPlanResponseSchema = z.object({
  agent_id: agentIdSchema,
  plans: z.array(transcriptPlanEntrySchema),
  has_more: z.boolean().optional(),
  next_cursor: z.string().min(1).optional(),
});
export type TranscriptPlanResponse = z.infer<typeof transcriptPlanResponseSchema>;

export const transcriptDetailQuerySchema = z
  .object({
    agent_id: agentIdSchema,
    kind: z.enum(['task', 'attachment', 'prompt', 'tool']),
    id: z.string().min(1),
    turn_id: z.string().min(1).optional(),
  })
  .superRefine((value, ctx) => {
    if (!isPlainAgentId(value.agent_id)) {
      ctx.addIssue({
        code: 'custom',
        message: 'agent_id must be a plain agent id (no path separators)',
        path: ['agent_id'],
      });
    }
  });

export const transcriptDetailResponseSchema = z.discriminatedUnion('kind', [
  z.object({
    session_id: z.string().min(1),
    agent_id: agentIdSchema,
    kind: z.literal('task'),
    task: transcriptTaskSchema,
    read: transcriptReadSchema.optional(),
  }),
  z.object({
    session_id: z.string().min(1),
    agent_id: agentIdSchema,
    kind: z.literal('attachment'),
    attachment: attachmentSchema,
    read: transcriptReadSchema.optional(),
  }),
  z.object({
    session_id: z.string().min(1),
    agent_id: agentIdSchema,
    kind: z.literal('prompt'),
    prompt: transcriptPromptSchema,
    read: transcriptReadSchema.optional(),
  }),
  z.object({
    session_id: z.string().min(1),
    agent_id: agentIdSchema,
    kind: z.literal('tool'),
    lookup: z.discriminatedUnion('status', [
      z.object({ status: z.literal('found'), turnId: z.string(), stepId: z.string(), frame: toolCallFrameSchema.extend({ agentRefs: z.array(agentRefSchema).readonly().optional() }) }),
      z.object({ status: z.literal('preparing') }),
      z.object({ status: z.literal('not_found') }),
    ]),
    read: transcriptReadSchema.optional(),
  }),
]);

export const transcriptDetailListQuerySchema = z
  .object({
    agent_id: agentIdSchema,
    kind: z.enum(['task', 'attachment', 'prompt', 'interaction', 'todo']),
    cursor: z.string().min(1).max(4096).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .superRefine((value, ctx) => {
    if (!isPlainAgentId(value.agent_id)) {
      ctx.addIssue({
        code: 'custom',
        message: 'agent_id must be a plain agent id (no path separators)',
        path: ['agent_id'],
      });
    }
  });

const transcriptDetailListBaseSchema = z.object({
  session_id: z.string().min(1),
  agent_id: agentIdSchema,
  has_more: z.boolean(),
  next_cursor: z.string().min(1).optional(),
  total: z.number().int().nonnegative().optional(),
  read: transcriptReadSchema.optional(),
});

export const transcriptDetailListResponseSchema = z.discriminatedUnion('kind', [
  transcriptDetailListBaseSchema.extend({ kind: z.literal('task'), items: z.array(transcriptTaskSchema) }),
  transcriptDetailListBaseSchema.extend({ kind: z.literal('attachment'), items: z.array(attachmentSchema) }),
  transcriptDetailListBaseSchema.extend({ kind: z.literal('prompt'), items: z.array(transcriptPromptSchema) }),
  transcriptDetailListBaseSchema.extend({ kind: z.literal('interaction'), items: z.array(interactionSchema) }),
  transcriptDetailListBaseSchema.extend({ kind: z.literal('todo'), items: z.array(todoSchema) }),
]);

export type TranscriptDetailListQuery = z.infer<typeof transcriptDetailListQuerySchema>;
export type TranscriptDetailListResponse = z.infer<typeof transcriptDetailListResponseSchema>;

export const transcriptResetPayloadSchema = z.object({
  session_id: z.string().min(1),
  agent_id: agentIdSchema,
  snapshot: agentTranscriptSnapshotSchema,
  grade: z.enum(['turn', 'block', 'delta']),
  coverage: transcriptCoverageSchema,
  read: transcriptReadSchema.optional(),
  cursor: transcriptCursorSchema,
});

export const transcriptOpsPayloadSchema = z.object({
  session_id: z.string().min(1),
  agent_id: agentIdSchema,
  ops: z.array(transcriptOperationSchema),
  cursor: transcriptCursorSchema,
  through_seq: transcriptSeqSchema,
});
