import { z } from 'zod';
import { decisionSourceSchema, decisionSourceStatusSchema } from '../decision';
import {
  effortMismatchPolicySchema,
  modelSwitchModeSchema,
  modelSwitchOverflowModeSchema,
  type EffortMismatchPolicy,
  type ModelSwitchMode,
  type ModelSwitchOverflowMode,
} from '../modelAlias';

import {
  anthropicMessageThreadsWireSchema,
  requestCompressionWireSchema,
  requestIdentityPolicySchema,
  responsesWebSocketWireSchema,
} from '../modelCatalog';
import { browserControlSettingsPatchSchema, browserControlSettingsSchema } from './browser';
import { interactionConfigSchema, askUserQuestionGuardWireSchema } from '../questionGuard';
import { hooksConfigSchema } from './hooksConfig';
import { nbSearchConfigPatchSchema, nbSearchSourceConfigSchema } from './nbSearch';
import { requestGovernanceConfigPatchSchema } from './requestGovernance';
import { spaceUiConfigSchema, spaceUiConfigPatchSchema } from './space';
import { executorInstancesPatchSchema, executorInstancesResponseSchema } from './executor';

export const computerUsagePreferenceSchema = /* @__PURE__ */ z.enum(['avoid', 'prefer']);
export type ComputerUsagePreference = z.infer<typeof computerUsagePreferenceSchema>;
export const CUA_COMPUTER_CONNECTION = 'kiki-computer';
export const WINDOWS_MCP_COMPUTER_CONNECTION = 'kiki-windows-mcp';
export const computerExecutorKindSchema = /* @__PURE__ */ z.enum(['cua', 'windows-mcp']);
export type ComputerExecutorKind = z.infer<typeof computerExecutorKindSchema>;
export const computerControlConfigResponseSchema = /* @__PURE__ */ z.object({
  enabled: z.boolean().optional(),
  enabledSource: z.enum(['default', 'preset', 'base', 'home', 'local', 'env', 'memory']).optional(),
  usagePreference: computerUsagePreferenceSchema,
  usagePreferenceSource: z.enum(['default', 'preset', 'base', 'home', 'local', 'env', 'memory']),
  appliesOn: z.literal('next-model-request'),
  toolsApplyOn: z.literal('next-step').optional(),
  connection: z.string().trim().min(1).optional(),
  connectionSource: z.enum(['default', 'preset', 'base', 'home', 'local', 'env', 'memory']).optional(),
}).strict();
export const computerControlConfigPatchSchema = /* @__PURE__ */ z.object({
  enabled: z.boolean().nullable().optional(),
  usage_preference: computerUsagePreferenceSchema.nullable().optional(),
  connection: z.string().trim().min(1).nullable().optional(),
}).strict();

export const branchUsagePreferenceSchema = /* @__PURE__ */ z.enum(['conservative', 'balanced', 'proactive']);
export type BranchUsagePreference = z.infer<typeof branchUsagePreferenceSchema>;
export const branchConfigResponseSchema = /* @__PURE__ */ z.object({
  enabled: z.boolean().optional(),
  enabledSource: z.enum(['default', 'preset', 'base', 'home', 'local', 'env', 'memory']).optional(),
  usagePreference: branchUsagePreferenceSchema.optional(),
  usagePreferenceSource: z.enum(['default', 'preset', 'base', 'home', 'local', 'env', 'memory']).optional(),
  appliesOn: z.literal('next-model-request').optional(),
  toolsApplyOn: z.literal('next-step').optional(),
}).strict();
export type BranchConfigResponse = z.infer<typeof branchConfigResponseSchema>;
export const branchConfigPatchSchema = /* @__PURE__ */ z.object({
  enabled: z.boolean().nullable().optional(),
  usage_preference: branchUsagePreferenceSchema.nullable().optional(),
}).strict();
export type BranchConfigPatch = z.infer<typeof branchConfigPatchSchema>;

export {
  effortMismatchPolicySchema,
  modelSwitchModeSchema,
  modelSwitchOverflowModeSchema,
  type EffortMismatchPolicy,
  type ModelSwitchMode,
  type ModelSwitchOverflowMode,
};

const modelSwitchPatternSchema = /* @__PURE__ */ z.string().min(1).refine((value) => value.trim().length > 0, {
  message: 'Model pattern must not be blank',
});

export const modelSwitchRuleSchema = /* @__PURE__ */ z.object({
  id: z.string().min(1).refine((value) => value.trim().length > 0),
  enabled: z.boolean().default(true),
  from_models: z.array(modelSwitchPatternSchema).min(1).optional(),
  to_models: z.array(modelSwitchPatternSchema).min(1).optional(),
  mode: modelSwitchModeSchema,
  confirm: z.boolean().optional(),
}).strict();

export const modelSwitchRulesSchema = /* @__PURE__ */ z.array(modelSwitchRuleSchema).refine(
  (rules) => new Set(rules.map((rule) => rule.id)).size === rules.length,
  { message: 'Model switch rule IDs must be unique' },
);

export const modelSwitchConfigSchema = /* @__PURE__ */ z.object({
  default_mode: modelSwitchModeSchema.default('fresh'),
  confirm: z.boolean().default(true),
  overflow_mode: modelSwitchOverflowModeSchema.default('compact'),
  effort_mismatch: effortMismatchPolicySchema.default('nearest'),
  alias_switch_mode: modelSwitchModeSchema.default('direct'),
  alias_confirm: z.boolean().default(false),
  rules: modelSwitchRulesSchema.default([]),
}).strict();
export type ModelSwitchConfig = z.infer<typeof modelSwitchConfigSchema>;
export type ModelSwitchRule = z.infer<typeof modelSwitchRuleSchema>;

export const modelSwitchConfigPatchSchema = /* @__PURE__ */ z.object({
  default_mode: modelSwitchModeSchema.optional(),
  confirm: z.boolean().optional(),
  overflow_mode: modelSwitchOverflowModeSchema.optional(),
  effort_mismatch: effortMismatchPolicySchema.optional(),
  alias_switch_mode: modelSwitchModeSchema.optional(),
  alias_confirm: z.boolean().optional(),
  rules: modelSwitchRulesSchema.optional(),
}).strict();

export const taskBoardStorageConfigSchema = /* @__PURE__ */ z.object({
  storage: z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('auto') }).strict(),
    z.object({ mode: z.literal('global') }).strict(),
    z.object({ mode: z.literal('fixed'), path: z.string().trim().min(1).max(4096) }).strict(),
  ]),
}).strict();

export const promptConfigSchema = /* @__PURE__ */ z.object({
  shared: z.string().optional(),
  variables: z.record(z.string(), z.string()).optional(),
  tools: z.record(z.string(), z.string()).optional(),
}).strict();
export type PromptConfig = z.infer<typeof promptConfigSchema>;

export const retryPolicySchema = /* @__PURE__ */ z.object({
  match: z.string().min(1),
  models: z.array(z.string().min(1)).min(1).optional(),
  providers: z.array(z.string().min(1)).min(1).optional(),
  max_attempts: z.number().int().min(1).optional(),
  backoff: z.number().int().min(0).optional(),
  max_retry_after_ms: z.number().int().min(1).max(2_147_483_647).optional(),
  retry: z.boolean().optional(),
}).strict();
export type RetryPolicy = z.infer<typeof retryPolicySchema>;

export const retryConfigSchema = /* @__PURE__ */ z.object({
  max_attempts: z.number().int().min(1).optional(),
  max_retry_after_ms: z.number().int().min(1).max(2_147_483_647).optional(),
  retry_partial_responses: z.boolean().optional(),
  policies: z.array(retryPolicySchema).optional(),
}).strict();
export type RetryConfig = z.infer<typeof retryConfigSchema>;

export const retryPolicyResponseSchema = /* @__PURE__ */ z.object({
  match: z.string().min(1),
  models: z.array(z.string().min(1)).min(1).optional(),
  providers: z.array(z.string().min(1)).min(1).optional(),
  maxAttempts: z.number().int().min(1).optional(),
  backoff: z.number().int().min(0).optional(),
  maxRetryAfterMs: z.number().int().min(1).max(2_147_483_647).optional(),
  retry: z.boolean(),
}).strict();
export const retryConfigResponseSchema = /* @__PURE__ */ z.object({
  maxAttempts: z.number().int().min(1).optional(),
  maxRetryAfterMs: z.number().int().min(1).max(2_147_483_647).optional(),
  retryPartialResponses: z.boolean().optional(),
  policies: z.array(retryPolicyResponseSchema).optional(),
}).strict();
export type RetryConfigResponse = z.infer<typeof retryConfigResponseSchema>;

export const providerConfigResponseSchema = /* @__PURE__ */ z.object({
  type: z.string(),
  base_url: z.string().optional(),
  default_model: z.string().optional(),
  api_key: z.string().min(1).optional(),
  api_key_env: z.string().min(1).optional(),
  has_api_key: z.boolean(),
});
export type ProviderConfigResponse = z.infer<typeof providerConfigResponseSchema>;

export const AGENT_LIST_TELEMETRY_FIELDS = [
  'model',
  'thinking_effort',
  'elapsed_ms',
  'idle_ms',
  'tool_call_count',
  'context_tokens',
] as const;

export const DEFAULT_AGENT_LIST_TELEMETRY_FIELDS = [
  'model',
  'elapsed_ms',
  'idle_ms',
  'tool_call_count',
] as const;

export const agentListFieldSchema = /* @__PURE__ */ z.enum(AGENT_LIST_TELEMETRY_FIELDS);
export type AgentListTelemetryField = z.infer<typeof agentListFieldSchema>;

export const subagentConfigResponseSchema = /* @__PURE__ */ z.object({
  timeoutMs: z.number().int().nonnegative().optional(),
  defaultModel: z.string().optional(),
  maxDirectChildren: z.number().int().nonnegative().optional(),
  maxTotalSubagents: z.number().int().nonnegative().optional(),
  defaultProfile: z.string().optional(),
  allowedTools: z.array(z.string()).optional(),
  agentListFields: z.array(agentListFieldSchema).optional(),
});

export const agentsDelegationConfigSchema = /* @__PURE__ */ z.object({
  sub: z.boolean().optional(),
  independent: z.boolean().optional(),
}).strict();

export const agentsConfigResponseSchema = /* @__PURE__ */ z.object({
  enabled: z.boolean().optional(),
  notify_parent: z.boolean().optional(),
  delegation: agentsDelegationConfigSchema.optional(),
});

export const sessionTitleTriggerSchema = /* @__PURE__ */ z.enum([
  'first_user_message', 'first_turn_completed', 'context_compacted',
]);
export type SessionTitleTrigger = z.infer<typeof sessionTitleTriggerSchema>;

export const sessionTitleConfigResponseSchema = /* @__PURE__ */ z.object({
  model: z.string().optional(),
  triggers: z.array(sessionTitleTriggerSchema).optional(),
  prompt: z.string().optional(),
  default_prompt: z.string().optional(),
  prompt_source: z.enum(['default', 'custom']).optional(),
});

export const sessionTitleConfigPatchSchema = /* @__PURE__ */ sessionTitleConfigResponseSchema
  .omit({ default_prompt: true, prompt_source: true })
  .extend({ model: z.string().nullable().optional(), prompt: z.string().nullable().optional() })
  .strict();

export const planConfigResponseSchema = /* @__PURE__ */ z.object({
  gate: z.enum(['free', 'gated']),
  enterApprovalTimeoutMs: z.number().int().min(5000),
});

export const planConfigRequestSchema = /* @__PURE__ */ z
  .object({
    gate: z.enum(['free', 'gated']).optional(),
    enter_approval_timeout_ms: z.number().int().min(5000).optional(),
  })
  .strict();

export const permissionRuleConfigSchema = /* @__PURE__ */ z.object({
  decision: z.enum(['allow', 'deny', 'ask']),
  scope: z.enum(['turn-override', 'session-runtime', 'project', 'user']).default('user'),
  pattern: z.string().min(1).refine((pattern) => {
    const trimmed = pattern.trim();
    if (trimmed.length === 0) return false;
    const open = trimmed.indexOf('(');
    return open === -1 || (open > 0 && trimmed.endsWith(')'));
  }, { message: 'Invalid permission rule pattern' }),
  reason: z.string().optional(),
});

export const dangerousBashGuardSchema = /* @__PURE__ */ z.enum(['on', 'off', 'default']);

export const permissionReviewerResponseSchema = /* @__PURE__ */ z.object({
  source: decisionSourceSchema.optional(),
  source_status: decisionSourceStatusSchema.optional(),
  backend: z.enum(['model', 'jev']),
  model: z.string().optional(),
  timeoutMs: z.number().int().optional(),
  allowThreshold: z.number(),
  denyThreshold: z.number(),
  categories: z.array(z.string()),
  hasApiKey: z.boolean(),
  apiKeySource: z.enum(['kiki', 'environment', 'none']).optional(),
  apiKeyEnv: z.string().optional(),
});

export const permissionConfigResponseSchema = /* @__PURE__ */ z.object({
  rules: z.array(permissionRuleConfigSchema).optional(),
  dangerousBash: dangerousBashGuardSchema.optional(),
  reviewer: permissionReviewerResponseSchema.optional(),
}).passthrough();

export const permissionConfigPatchSchema = /* @__PURE__ */ z.object({
  rules: z.array(permissionRuleConfigSchema).optional(),
  dangerous_bash: dangerousBashGuardSchema.optional(),
  reviewer: z.object({
    source: decisionSourceSchema.nullable().optional(),
    backend: z.enum(['model', 'jev']).optional(),
    model: z.string().min(1).optional(),
    /** Omitted keeps the stored key; `null` removes it. */
    api_key: z.string().min(1).nullable().optional(),
    timeout_ms: z.number().int().min(100).max(30_000).optional(),
    allow_threshold: z.number().min(0.5).max(1).optional(),
    deny_threshold: z.number().min(0.5).max(1).optional(),
    categories: z.array(z.string()).min(1).optional(),
  }).optional(),
}).passthrough();

export const worktreeConfigResponseSchema = /* @__PURE__ */ z.object({
  enabled: z.boolean(),
  root: z.string(),
  branchPrefix: z.string(),
  defaultBase: z.enum(['head', 'fresh']),
  gitTimeoutMs: z.number().int().min(1_000).max(600_000),
  cleanup: z.object({
    auto: z.boolean(),
    afterDays: z.number().int().min(1),
    disposableIgnored: z.array(z.string()),
  }),
});

export const worktreeConfigPatchSchema = /* @__PURE__ */ z.object({
  enabled: z.boolean().optional(),
  root: z.string().optional(),
  branch_prefix: z.string().regex(/^[a-z0-9][a-z0-9/-]*\/$/).optional(),
  default_base: z.enum(['head', 'fresh']).optional(),
  git_timeout_ms: z.number().int().min(1_000).max(600_000).optional(),
  cleanup: z.object({
    auto: z.boolean().optional(),
    after_days: z.number().int().min(1).optional(),
    disposable_ignored: z.array(z.string()).optional(),
  }).strict().optional(),
}).strict();

export const sessionResidencyConfigResponseSchema = /* @__PURE__ */ z.object({
  idleTtlMs: z.number().int().optional(),
  maxLiveSessions: z.number().int().optional(),
  minIdleMs: z.number().int().optional(),
  sweepIntervalMs: z.number().int().optional(),
  maxConcurrentRestores: z.number().int().optional(),
  maxQueuedRestores: z.number().int().optional(),
  maxResidentHeapBytes: z.number().int().optional(),
});

export const sessionResidencyConfigPatchSchema = /* @__PURE__ */ z.object({
  idle_ttl_ms: z.number().int().min(0).max(2_147_483_647).optional(),
  max_live_sessions: z.number().int().min(1).optional(),
  min_idle_ms: z.number().int().min(0).max(2_147_483_647).optional(),
  sweep_interval_ms: z.number().int().min(1_000).max(2_147_483_647).optional(),
  max_concurrent_restores: z.number().int().min(1).optional(),
  max_queued_restores: z.number().int().min(0).optional(),
  max_resident_heap_bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
}).strict();

export const interactionConfigResponseSchema = interactionConfigSchema;

export const interactionConfigPatchSchema = /* @__PURE__ */ z.object({
  ask_user_question: z.enum(['background', 'blocking']).optional(),
  ask_user_question_guard: askUserQuestionGuardWireSchema.optional(),
}).strict();

export const agentExecutorDisplayConfigSchema = /* @__PURE__ */ z.object({
  externalsVisible: z.boolean().optional(),
  discoveryInitialized: z.boolean().optional(),
}).strict();

export const agentExecutorDisplayConfigPatchSchema = /* @__PURE__ */ z.object({
  externals_visible: z.boolean().nullable().optional(),
  discovery_initialized: z.boolean().nullable().optional(),
}).strict();

export const optionalCapabilityStateSchema = /* @__PURE__ */ z.object({
  allowed: z.boolean(),
  host_locked: z.boolean(),
  default_on: z.boolean(),
  origin: z.enum(['default', 'preset', 'base', 'home', 'local', 'env', 'memory', 'unreadable']),
  unresolved: z.boolean(),
}).strict();
export const optionalCapabilitiesResponseSchema = /* @__PURE__ */ z.object({
  browser: optionalCapabilityStateSchema,
  computer: optionalCapabilityStateSchema,
  memory: optionalCapabilityStateSchema,
  thread: optionalCapabilityStateSchema,
  branch: optionalCapabilityStateSchema,
  web: optionalCapabilityStateSchema,
  send_message: optionalCapabilityStateSchema,
}).strict();
export const optionalCapabilitiesPatchSchema = /* @__PURE__ */ z.object({
  defaults: z.object({
    browser: z.boolean().nullable().optional(),
    computer: z.boolean().nullable().optional(),
    memory: z.boolean().nullable().optional(),
    thread: z.boolean().nullable().optional(),
    branch: z.boolean().nullable().optional(),
    web: z.boolean().nullable().optional(),
    send_message: z.boolean().nullable().optional(),
  }).strict().optional(),
  web_allowed: z.boolean().nullable().optional(),
}).strict();
export const optionalCapabilityChoiceSchema = /* @__PURE__ */ z.enum(['on', 'off', 'inherit']);
export const optionalCapabilitySessionRowSchema = /* @__PURE__ */ z.object({
  id: z.enum(['browser', 'computer', 'memory', 'thread', 'branch', 'web', 'send_message']),
  choice: optionalCapabilityChoiceSchema,
  effective: z.boolean(),
  source: z.enum(['session', 'default', 'off']),
  reason: z.string(),
  allowed: z.boolean(),
  host_locked: z.boolean(),
  default_on: z.boolean(),
  unresolved: z.boolean(),
  applies: z.enum(['next-model-request', 'next-step']),
}).strict();
export const optionalCapabilitySessionResponseSchema = /* @__PURE__ */ z.object({
  revision: z.number().int().nonnegative(),
  host_id: z.string().min(1),
  rows: z.array(optionalCapabilitySessionRowSchema),
}).strict();
export type OptionalCapabilitySessionResponse = z.infer<typeof optionalCapabilitySessionResponseSchema>;
export const optionalCapabilitySessionRequestSchema = /* @__PURE__ */ z.object({
  id: z.enum(['browser', 'computer', 'memory', 'thread', 'branch', 'web', 'send_message']),
  choice: optionalCapabilityChoiceSchema,
}).strict();
export type OptionalCapabilitySessionRequest = z.infer<typeof optionalCapabilitySessionRequestSchema>;

export const sendMessageVoiceModeSchema = /* @__PURE__ */ z.enum(['none', 'append', 'only']);
export type SendMessageVoiceMode = z.infer<typeof sendMessageVoiceModeSchema>;

export const sendMessageConfigResponseSchema = /* @__PURE__ */ z.object({
  voiceMode: sendMessageVoiceModeSchema.default('none'),
  ttsProvider: z.string().min(1).optional(),
  ttsModel: z.string().min(1).optional(),
  ttsVoice: z.string().min(1).optional(),
  ttsLanguage: z.string().min(1).optional(),
  ttsFormat: z.string().min(1).optional(),
  ttsSampleRateHz: z.number().int().positive().optional(),
  ttsOptions: z.record(z.string(), z.unknown()).optional(),
  ffmpegPath: z.string().min(1).optional(),
}).strict();
export type SendMessageConfigResponse = z.infer<typeof sendMessageConfigResponseSchema>;

export const sendMessageConfigPatchSchema = /* @__PURE__ */ z.object({
  voice_mode: sendMessageVoiceModeSchema.nullable().optional(),
  tts_provider: z.string().min(1).nullable().optional(),
  tts_model: z.string().min(1).nullable().optional(),
  tts_voice: z.string().min(1).nullable().optional(),
  tts_language: z.string().min(1).nullable().optional(),
  tts_format: z.string().min(1).nullable().optional(),
  tts_sample_rate_hz: z.number().int().positive().nullable().optional(),
  tts_options: z.record(z.string(), z.unknown()).nullable().optional(),
  ffmpeg_path: z.string().min(1).nullable().optional(),
}).strict();
export type SendMessageConfigPatch = z.infer<typeof sendMessageConfigPatchSchema>;

export const configResponseSchema = /* @__PURE__ */ z.object({
  browser_control: browserControlSettingsSchema.optional(),
  optional_capabilities: optionalCapabilitiesResponseSchema.optional(),
  send_message: sendMessageConfigResponseSchema.optional(),
  computer_control: computerControlConfigResponseSchema.optional(),
  branch: branchConfigResponseSchema.optional(),
  thread_communication: z.object({ enabled: z.boolean().optional() }).optional(),
  agent_executor_display: agentExecutorDisplayConfigSchema.optional(),
  agent_executor_instances: executorInstancesResponseSchema.optional(),
  model_switch: modelSwitchConfigSchema.optional(),
  space_ui: spaceUiConfigSchema.optional(),
  providers: z.record(z.string(), providerConfigResponseSchema).default({}),
  default_provider: z.string().optional(),
  default_model: z.string().optional(),
  fast_model: z.string().optional(),
  models: z.record(z.string(), z.unknown()).optional(),
  request_identity: requestIdentityPolicySchema.optional(),
  request_compression: requestCompressionWireSchema.optional(),
  responses_web_socket: responsesWebSocketWireSchema.optional(),
  anthropic_message_threads: anthropicMessageThreadsWireSchema.optional(),
  thinking: z.unknown().optional(),
  plan: planConfigResponseSchema.optional(),
  plan_mode: z.boolean().optional(),
  task_board: taskBoardStorageConfigSchema.optional(),
  yolo: z.boolean().optional(),
  default_permission_mode: z.string().optional(),
  default_plan_mode: z.boolean().optional(),
  permission: permissionConfigResponseSchema.optional(),
  interaction: interactionConfigResponseSchema.optional(),
  hooks: hooksConfigSchema.optional(),
  nb_search: nbSearchConfigPatchSchema.optional(),
  nb_search_source: nbSearchSourceConfigSchema.optional(),
  prompt: promptConfigSchema.optional(),
  merge_all_available_skills: z.boolean().optional(),
  extra_skill_dirs: z.array(z.string()).optional(),
  disabled_skills: z.array(z.string()).optional(),
  loop_control: z.unknown().optional(),
  worktree: worktreeConfigResponseSchema.optional(),
  session_residency: sessionResidencyConfigResponseSchema.optional(),
  background: z.unknown().optional(),
  subagent: subagentConfigResponseSchema.optional(),
  agents: agentsConfigResponseSchema.optional(),
  builtin_product_skills: z.boolean().optional(),
  session_title: sessionTitleConfigResponseSchema.optional(),
  experimental: z.record(z.string(), z.boolean()).optional(),
  skip_builtin_profile_installation: z.array(z.string()).optional(),
  disabled_named_profiles: z.array(z.string()).optional(),
  tools: z.object({
    enabled: z.array(z.string()).optional(),
    disabled: z.array(z.string()).optional(),
    restored: z.array(z.string()).optional(),
  }).optional(),
  retry: retryConfigResponseSchema.optional(),
  plugins: z.object({ marketplaceUrl: z.string().optional() }).passthrough().optional(),
  raw: z.record(z.string(), z.unknown()).optional(),
});
export type ConfigResponse = z.infer<typeof configResponseSchema>;

export const patchConfigRequestSchema = /* @__PURE__ */ z.object({
  browser_control: browserControlSettingsPatchSchema.optional(),
  computer_control: computerControlConfigPatchSchema.optional(),
  branch: branchConfigPatchSchema.optional(),
  thread_communication: z.object({ enabled: z.boolean().nullable().optional() }).strict().optional(),
  agent_executor_display: agentExecutorDisplayConfigPatchSchema.optional(),
  model_switch: modelSwitchConfigPatchSchema.optional(),
  space_ui: spaceUiConfigPatchSchema.optional(),
  providers: z.record(z.string(), z.unknown()).optional(),
  default_provider: z.string().optional(),
  default_model: z.string().optional(),
  fast_model: z.string().nullable().optional(),
  models: z.record(z.string(), z.unknown()).optional(),
  request_identity: requestIdentityPolicySchema.nullable().optional(),
  request_compression: requestCompressionWireSchema.nullable().optional(),
  responses_web_socket: responsesWebSocketWireSchema.nullable().optional(),
  anthropic_message_threads: anthropicMessageThreadsWireSchema.nullable().optional(),
  thinking: z.unknown().optional(),
  plan: planConfigRequestSchema.optional(),
  plan_mode: z.boolean().optional(),
  task_board: taskBoardStorageConfigSchema.optional(),
  yolo: z.boolean().optional(),
  default_permission_mode: z.string().optional(),
  default_plan_mode: z.boolean().optional(),
  permission: permissionConfigPatchSchema.optional(),
  interaction: interactionConfigPatchSchema.optional(),
  hooks: hooksConfigSchema.optional(),
  services: z.never().optional(),
  nb_search: nbSearchConfigPatchSchema.optional(),
  nb_search_source: nbSearchSourceConfigSchema.optional(),
  prompt: promptConfigSchema.optional(),
  merge_all_available_skills: z.boolean().optional(),
  extra_skill_dirs: z.array(z.string()).optional(),
  disabled_skills: z.array(z.string()).optional(),
  loop_control: z.unknown().optional(),
  worktree: worktreeConfigPatchSchema.optional(),
  session_residency: sessionResidencyConfigPatchSchema.optional(),
  background: z.unknown().optional(),
  subagent: z.object({
    timeout_ms: z.number().int().nonnegative().optional(),
    default_model: z.string().nullable().optional(),
    max_direct_children: z.number().int().nonnegative().optional(),
    max_total_subagents: z.number().int().nonnegative().optional(),
    default_profile: z.string().optional(),

    allowed_tools: z.array(z.string()).optional(),
    agent_list_fields: z.array(agentListFieldSchema).nullable().optional(),
  }).optional(),
  agents: z.object({
    enabled: z.boolean().optional(),
    notify_parent: z.boolean().optional(),
    delegation: agentsDelegationConfigSchema.optional(),
  }).optional(),
  builtin_product_skills: z.boolean().optional(),
  session_title: sessionTitleConfigPatchSchema.optional(),
  experimental: z.record(z.string(), z.boolean()).optional(),
  skip_builtin_profile_installation: z.array(z.string()).optional(),
  disabled_named_profiles: z.array(z.string()).optional(),
  tools: z.object({
    enabled: z.array(z.string()).optional(),
    disabled: z.array(z.string()).optional(),
    restored: z.array(z.string()).optional(),
  }).optional(),
  /** Per-engine launch overrides keyed by executor id; a null value removes a field. */
  agent_executor_overrides: z.record(z.string(), z.unknown()).optional(),
  agent_executor_instances: executorInstancesPatchSchema.optional(),
  request_governance: requestGovernanceConfigPatchSchema.optional(),
  retry: retryConfigSchema.optional(),
  plugins: z.object({ marketplace_url: z.string().optional() }).optional(),
  optional_capabilities: optionalCapabilitiesPatchSchema.optional(),
  send_message: sendMessageConfigPatchSchema.optional(),
});
export type PatchConfigRequest = z.infer<typeof patchConfigRequestSchema>;
