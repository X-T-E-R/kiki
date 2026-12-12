import { AGENT_NAME_PATTERN } from '../agentName';
import { z } from 'zod';
import { contextStrategySchema } from '../contextStrategy';
import { executorPromptSchema } from '../executorPrompt';
import { modelPromptOverridesSchema } from '../modelCatalog';
import { recipeModelBindingSchema, recipeOptionValuesSchema } from '../recipe';
import { executorAuthObservationSchema } from '../executor-auth';

const modelAliasSchema = /* @__PURE__ */ z.string().min(1).regex(/^\S+$/, 'model alias must not contain whitespace');
const optionalProfileStringSchema = /* @__PURE__ */ z.string().trim().min(1).nullable().optional();
const profileStringListSchema = /* @__PURE__ */ z.array(z.string().trim().min(1)).nullable().optional();
const serviceTierSchema = /* @__PURE__ */ z.enum(['auto', 'default', 'flex', 'priority']);
const promptModeSchema = /* @__PURE__ */ z.enum(['prepend', 'append', 'wrap']);
const requestParamsSchema = /* @__PURE__ */ z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]));
const namedExecutorInstanceSchema = /* @__PURE__ */ z.union([
  z.enum(['main', 'auto']),
  z.string().regex(/^instance-[a-z0-9][a-z0-9-]{0,79}$/),
  z.strictObject({ account_id: z.string().min(1).max(1024).regex(/^[^\s\u0000]+$/) }),
]);
const namedExecutorLaunchSchema = /* @__PURE__ */ z.strictObject({
  bin_path: z.string().trim().min(1).nullable().optional(),
  home_dir: z.string().trim().min(1).nullable().optional(),
  env: z.record(z.string(), z.string().nullable()).nullable().optional(),
  args: z.array(z.string()).nullable().optional(),
});

export const agentModelPromptContentSchema = /* @__PURE__ */ z.object({
  prompt_mode: promptModeSchema,
  prompt: z.string().trim().min(1),
}).strict().superRefine((value, ctx) => {
  const slots = value.prompt.split('${parent_prompt}').length - 1 + value.prompt.split('${base_prompt}').length - 1;
  if (value.prompt_mode === 'wrap' ? slots !== 1 : slots !== 0) ctx.addIssue({ code: 'custom', path: ['prompt'], message: value.prompt_mode === 'wrap' ? 'wrap requires parent_prompt or base_prompt exactly once' : 'append/prepend cannot reference parent_prompt or base_prompt' });
});
export const agentModelPromptBranchSchema = /* @__PURE__ */ z.union([z.enum(['same', 'off']), agentModelPromptContentSchema]);

export const namedAgentModelProfileSchema = /* @__PURE__ */ z.object({
  alias: z.string(),
  when: z.string().optional(),
  context_budget: z.number().int().min(1).optional(),
  auto_compact: z.number().int().positive().safe().optional(),
  context_strategy: contextStrategySchema.optional(),
  max_completion_tokens: z.number().int().min(1).optional(),
  service_tier: serviceTierSchema.optional(),
  request_params: requestParamsSchema.optional(),
  thinking_effort: z.string().optional(),
  allowed_models: z.array(z.string()).optional(),
  deny_models: z.array(z.string()).optional(),
  allowed_efforts: z.array(z.string()).optional(),
  preferred_models: z.array(z.string()).optional(),
  discouraged_models: z.array(z.string()).optional(),
  preferred_efforts: z.array(z.string()).optional(),
  prompt_mode: promptModeSchema.optional(),
  prompt: z.string().optional(),
  main: agentModelPromptBranchSchema.optional(),
  independent: agentModelPromptBranchSchema.optional(),
  prompt_overrides: modelPromptOverridesSchema.optional(),
  recipe_options: recipeOptionValuesSchema.optional(),
});
export type NamedAgentModelProfile = z.infer<typeof namedAgentModelProfileSchema>;

export const namedAgentSpawnConstraintsSchema = /* @__PURE__ */ z.object({
  allowed_models: z.array(z.string()).optional(),
  deny_models: z.array(z.string()).optional(),
  allowed_efforts: z.array(z.string()).optional(),
  preferred_models: z.array(z.string()).optional(),
  discouraged_models: z.array(z.string()).optional(),
  preferred_efforts: z.array(z.string()).optional(),
  disallowed_tools: z.array(z.string()).optional(),
});
export type NamedAgentSpawnConstraints = z.infer<typeof namedAgentSpawnConstraintsSchema>;

export const agentProfileSourceDiagnosticCodeSchema = /* @__PURE__ */ z.enum([
  'agent_profile_source.invalid_path',
  'agent_profile_source.path_escape',
  'agent_profile_source.symlink_escape',
  'agent_profile_source.not_private',
  'agent_profile_source.unavailable',
  'agent_profile_source.invalid_profile',
  'agent_profile_source.cycle',
  'agent_profile_source.depth_exceeded',
]);
export type AgentProfileSourceDiagnosticCode = z.infer<typeof agentProfileSourceDiagnosticCodeSchema>;

export const namedAgentSubagentLeaseSchema = /* @__PURE__ */ z.object({
  name: z.string(),
  source: z.string().optional(),
  scope: z.literal('private').optional(),
  status: z.enum(['ready', 'unavailable']).optional(),
  diagnostic: z.string().optional(),
  diagnostic_code: agentProfileSourceDiagnosticCodeSchema.optional(),
  description: z.string().optional(),
  when_to_use: z.string().optional(),
  model_alias: z.string().optional(),
  thinking_effort: z.string().optional(),
  allowed_models: z.array(z.string()).optional(),
  deny_models: z.array(z.string()).optional(),
  allowed_efforts: z.array(z.string()).optional(),
  preferred_models: z.array(z.string()).optional(),
  discouraged_models: z.array(z.string()).optional(),
  preferred_efforts: z.array(z.string()).optional(),
  tools: z.array(z.string()).nullable().optional(),
  disallowed_tools: z.array(z.string()).optional(),
  can_spawn_subagents: z.boolean().nullable().optional(),
  allowed_subagents: profileStringListSchema,
  preferred_subagents: profileStringListSchema,
  deny_subagents: profileStringListSchema,
  prompt_mode: promptModeSchema.optional(),
  prompt: z.string().optional(),
  delegation_notice: z.enum(['auto', 'off']).optional(),
  service_tier: serviceTierSchema.nullable().optional(),
  request_params: requestParamsSchema.nullable().optional(),
  model_profiles: z.array(namedAgentModelProfileSchema).optional(),
  model_prompts: z.enum(['preserve', 'replace']).optional(),
});
export type NamedAgentSubagentLease = z.infer<typeof namedAgentSubagentLeaseSchema>;

export const namedAgentRouteSchema = /* @__PURE__ */ z.object({
  id: z.string(),
  description: z.string().optional(),
  model_alias: z.string().optional(),
  source_file: z.string(),
});
export type NamedAgentRoute = z.infer<typeof namedAgentRouteSchema>;

export const namedAgentExecutorFieldStateSchema = /* @__PURE__ */ z.enum(['applied', 'mapped', 'ignored']);
export type NamedAgentExecutorFieldState = z.infer<typeof namedAgentExecutorFieldStateSchema>;
export const namedAgentExecutorFieldSchema = /* @__PURE__ */ z.object({
  state: namedAgentExecutorFieldStateSchema,
  reason: z.string().optional(),
});
export type NamedAgentExecutorField = z.infer<typeof namedAgentExecutorFieldSchema>;

export const declaredAgentModelMenuSchema = /* @__PURE__ */ z.object({
  aliases: z.array(z.string()),
  default_alias: z.string().optional(),
  identities: z.array(z.string()),
});
export type DeclaredAgentModelMenu = z.infer<typeof declaredAgentModelMenuSchema>;

export const executorCapabilityStateSchema = /* @__PURE__ */ z.enum(['unknown', 'loading', 'ready', 'partial', 'unavailable']);
export const executorCapabilityDimensionSchema = /* @__PURE__ */ z.object({
  state: executorCapabilityStateSchema,
  values: z.array(z.string()).optional(),
  diagnostic: z.string().optional(),
});
export const executorCapabilityProjectionSchema = /* @__PURE__ */ z.object({
  source: z.enum(['negotiated', 'cli_probe']),
  version: z.string().optional(),
  observed_at: z.number().int().nonnegative(),
  models: executorCapabilityDimensionSchema,
  thinking_levels: executorCapabilityDimensionSchema,
});
export type ExecutorCapabilityProjection = z.infer<typeof executorCapabilityProjectionSchema>;

export const agentModelMenuProjectionSchema = /* @__PURE__ */ z.object({
  restrict_models_to_menu: z.boolean(),
  declared_model_menu: declaredAgentModelMenuSchema,
  effective_model_aliases: z.array(z.string()),
  model_constraints_active: z.boolean().optional(),
  executor_capabilities: executorCapabilityProjectionSchema.optional(),
});
export type AgentModelMenuProjection = z.infer<typeof agentModelMenuProjectionSchema>;

export const namedAgentProfileSchema = /* @__PURE__ */ z.object({
  name: z.string(),
  description: z.string().optional(),
  when_to_use: z.string().optional(),
  source: z.string(),
  workspace_id: z.string().optional(),
  workspace_ids: z.array(z.string()).optional(),
  source_file: z.string().optional(),
  prompt: z.string().optional(),
  main: z.boolean(),
  override: z.boolean().optional(),
  executor: z.string().optional(),
  executor_instance: namedExecutorInstanceSchema.optional(),
  executor_launch: namedExecutorLaunchSchema.optional(),
  executor_protocol: z.string().optional(),
  executor_options: requestParamsSchema.optional(),
  executor_prompt: executorPromptSchema.optional(),
  allow_kiki_subagents: z.boolean().optional(),
  kiki_context: z.array(z.enum(['memory', 'board', 'cron', 'threads', 'history', 'hooks'])).optional(),
  pinned_model_alias: z.string().optional(),
  recipe: z.string().min(1).optional(),
  recipe_options: recipeOptionValuesSchema.optional(),
  restrict_models_to_menu: z.boolean().optional(),
  declared_model_menu: declaredAgentModelMenuSchema.optional(),
  effective_model_aliases: z.array(z.string()).optional(),
  model_constraints_active: z.boolean().optional(),
  thinking_effort: z.string().optional(),
  /** Hard role model allowlist (`["*"]` normalizes to absent; `[]` permits none). */
  allowed_models: z.array(z.string()).optional(),
  deny_models: z.array(z.string()).optional(),
  allowed_efforts: z.array(z.string()).optional(),
  preferred_models: z.array(z.string()).optional(),
  discouraged_models: z.array(z.string()).optional(),
  preferred_efforts: z.array(z.string()).optional(),
  service_tier: serviceTierSchema.optional(),
  request_params: requestParamsSchema.optional(),
  context_budget: z.number().int().min(1).optional(),
  auto_compact: z.number().int().positive().safe().optional(),
  context_strategy: contextStrategySchema.optional(),
  max_completion_tokens: z.number().int().min(1).optional(),
  tools: z.array(z.string()).optional(),
  disallowed_tools: z.array(z.string()).optional(),
  model_profiles: z.array(namedAgentModelProfileSchema).optional(),
  prompt_overrides: modelPromptOverridesSchema.optional(),
  spawn_constraints: namedAgentSpawnConstraintsSchema.optional(),
  can_spawn_subagents: z.boolean().optional(),
  allowed_subagents: z.array(z.union([z.string(), namedAgentSubagentLeaseSchema])).optional(),
  preferred_subagents: z.array(z.string()).optional(),
  deny_subagents: z.array(z.string()).optional(),
  /** Same-source files that lost name discovery to this profile. */
  shadowed_files: z.array(z.string()).optional(),
  /** External executor field applicability, keyed by wire field name; absent for native execution. */
  executor_fields: z.record(z.string(), namedAgentExecutorFieldSchema).optional(),
  disabled: z.boolean(),
  routes: z.array(namedAgentRouteSchema),
});
export type NamedAgentProfile = z.infer<typeof namedAgentProfileSchema>;

const booleanQueryParam = /* @__PURE__ */ z.preprocess(
  (value) => {
    if (value === 'true' || value === '1' || value === 1 || value === true) return true;
    if (value === 'false' || value === '0' || value === 0 || value === false) return false;
    return value;
  },
  z.boolean().optional(),
);

const absoluteCwdSchema = /* @__PURE__ */ z.string().trim().min(1).refine(
  (value) => /^(?:\/|[a-zA-Z]:[\\/]|\\\\)/.test(value),
  'cwd must be an absolute path',
);

export const listNamedAgentProfilesQuerySchema = /* @__PURE__ */ z.object({
  expand: booleanQueryParam,
  effective: booleanQueryParam,
  unscoped: booleanQueryParam,
  workspace_id: z.string().trim().min(1).optional(),
  cwd: absoluteCwdSchema.optional(),
}).strict().superRefine((value, context) => {
  if (value.workspace_id !== undefined && value.cwd !== undefined) {
    context.addIssue({ code: 'custom', message: 'workspace_id and cwd are mutually exclusive' });
  }
  if (value.unscoped === true && (value.workspace_id !== undefined || value.cwd !== undefined || value.expand === true || value.effective === true)) {
    context.addIssue({ code: 'custom', message: 'unscoped cannot be combined with workspace_id, cwd, expand or effective' });
  }
  if (value.effective === true && value.workspace_id === undefined && value.cwd === undefined) {
    context.addIssue({ code: 'custom', message: 'effective requires workspace_id or cwd' });
  }
  if (value.effective === true && value.expand === true) {
    context.addIssue({ code: 'custom', message: 'effective and expand are mutually exclusive' });
  }
});

export const previewAgentProfileFileRequestSchema = /* @__PURE__ */ z.strictObject({
  path: z.string().trim().min(1),
  workspace_id: z.string().trim().min(1).optional(),
  cwd: absoluteCwdSchema.optional(),
}).superRefine((value, context) => {
  if (value.workspace_id !== undefined && value.cwd !== undefined) {
    context.addIssue({ code: 'custom', message: 'workspace_id and cwd are mutually exclusive' });
  }
  if (value.workspace_id === undefined && value.cwd === undefined && !/^(?:\/|[a-zA-Z]:[\\/]|\\\\|~[\\/])/.test(value.path)) {
    context.addIssue({ code: 'custom', message: 'A relative profile path requires cwd or workspace_id' });
  }
});
export const previewAgentProfileFileResponseSchema = /* @__PURE__ */ z.object({ profile: namedAgentProfileSchema });
export type PreviewAgentProfileFileRequest = z.infer<typeof previewAgentProfileFileRequestSchema>;
export type PreviewAgentProfileFileResponse = z.infer<typeof previewAgentProfileFileResponseSchema>;

export const agentCapabilitiesQuerySchema = /* @__PURE__ */ z.union([
  z.object({
    session_id: z.string().trim().min(1),
    agent_id: z.string().trim().min(1),
    check_all_prompt_files: z.union([z.boolean(), z.enum(['true', 'false']).transform((value) => value === 'true')]).optional(),
    metrics_settle: z.union([z.boolean(), z.enum(['true', 'false']).transform((value) => value === 'true')]).optional(),
    metrics_only: z.union([z.boolean(), z.enum(['true', 'false']).transform((value) => value === 'true')]).optional(),
    metrics_agent_ids: z.union([
      z.array(z.string().trim().min(1)).min(1),
      z.string().trim().min(1).transform((value) => value.split(',').map((item) => item.trim()).filter((item) => item.length > 0)).pipe(z.array(z.string().min(1)).min(1)),
    ]).optional(),
  }).strict(),
  z.object({
    workspace_id: z.string().trim().min(1),
    profile: z.string().trim().min(1),
    caller_profile: z.string().trim().min(1).optional(),
  }).strict(),
  z.object({
    cwd: absoluteCwdSchema,
    profile: z.string().trim().min(1),
    caller_profile: z.string().trim().min(1).optional(),
  }).strict(),
]);
export type AgentCapabilitiesQuery = z.infer<typeof agentCapabilitiesQuerySchema>;

export const agentCapabilityReasonCodeSchema = /* @__PURE__ */ z.enum([
  'skill_tool_inactive',
  'skill_model_invocation_disabled',
  'snapshot_inventory_only',
  'tool_policy_disabled',
  'runtime_not_connected',
  'activation_condition_unmet',
  'approval_pending',
  'session_or_agent_not_live',
  'persisted_metadata_unavailable',
  'persisted_profile_unavailable',
  'snapshot_launch_unavailable',
  'tool_not_registered',
  'plugin_catalog_failed',
  'plugin_usage_disabled',
  'plugin_usage_unavailable',
  'agent_run_inactive',
  'agent_run_draft_disabled',
  'draft_inventory_only',
  'draft_policy_disabled',
  'strict_subagent_policy_blocked',
  'executor_binding_unavailable',
  'executor_route_binding_unavailable',
  'model_not_configured',
  'scoped_profile_unavailable',
  'binding_constraints_unsatisfied',
  'default_binding_unavailable',
  'research_readonly_dispatch_forbidden',
  'plan_resume_forbidden',
  'native_executor_required',
]);
export type AgentCapabilityReasonCode = z.infer<typeof agentCapabilityReasonCodeSchema>;
export const agentCapabilityReasonCodeWireSchema = /* @__PURE__ */ z.string().min(1);

export const agentCapabilityModelSourceSchema = /* @__PURE__ */ z.enum(['caller-lease', 'route', 'profile']);
export const agentCapabilityEffortSourceSchema = /* @__PURE__ */ z.enum([
  'caller-lease', 'route', 'profile', 'model-profile', 'model', 'config', 'executor',
]);

export const agentBindingAdvisorySchema = /* @__PURE__ */ z.object({
  version: z.literal(1),
  code: z.enum([
    'model_not_preferred',
    'model_discouraged',
    'effort_not_preferred',
    'model_not_allowed',
    'model_denied',
    'effort_not_allowed',
    'model_pin_overridden',
    'effort_pin_overridden',
  ]),
  dimension: z.enum(['model', 'thinking_effort']),
  rule_source: z.string(),
  rule_value: z.string().optional(),
  rule_values: z.array(z.string()).optional(),
  requested_value: z.string().optional(),
  effective_value: z.string(),
  value_source: z.enum([
    'dispatch-explicit',
    'runtime-explicit',
    'resume-existing',
    'route-default',
    'caller-lease-default',
    'profile-default',
    'model-profile-default',
    'model-default',
    'config-default',
    'executor-normalized',
    'environment-forced',
  ]),
  model: z.string().optional(),
  message: z.string(),
});
export type AgentBindingAdvisory = z.infer<typeof agentBindingAdvisorySchema>;

export const agentCapabilityTargetSchema = /* @__PURE__ */ z.object({
  profile: z.string(),
  caller_profile: z.string().optional(),
  source: z.string().optional(),
  source_root: z.string().optional(),
  source_file: z.string().optional(),
  route: z.string().optional(),
  description: z.string().optional(),
  executor: z.string(),
  model_alias: z.string().optional(),
  model_source: agentCapabilityModelSourceSchema.optional(),
  thinking_effort: z.string().optional(),
  effort_source: agentCapabilityEffortSourceSchema.optional(),
  dispatch_policy: z.literal('fixed').optional(),
  recommendation_status: z.enum(['preferred', 'allowed_nonpreferred', 'blocked', 'unconfigured']).optional(),
  advisory_deviation: z.boolean().optional(),
  defaults_available: z.boolean(),
  binding_advisories: z.array(agentBindingAdvisorySchema).optional(),
  unavailable_reason: z.string().optional(),
  unavailable_reason_code: agentCapabilityReasonCodeWireSchema.optional(),
  launch_allowed: z.boolean().optional(),
  launch_unavailable_reason: z.string().optional(),
  launch_unavailable_reason_code: agentCapabilityReasonCodeWireSchema.optional(),
  execution_restriction: z.literal('research-readonly').optional(),
});
export type AgentCapabilityTarget = z.infer<typeof agentCapabilityTargetSchema>;

export const agentPanelCapabilityStateSchema = /* @__PURE__ */ z.enum([
  'enabled', 'disabled', 'approval-required', 'disconnected', 'unknown',
]);

export const agentPanelToolSchema = /* @__PURE__ */ z.object({
  name: z.string(),
  description: z.string().optional(),
  source: z.string(),
  category: z.string(),
  group: z.string().optional(),
  state: agentPanelCapabilityStateSchema,
  policy_allowed: z.boolean().optional(),
  request_state: z.enum(['available', 'loadable', 'unavailable']).optional(),
  unavailable_reason: z.string().optional(),
  unavailable_reason_code: agentCapabilityReasonCodeWireSchema.optional(),
  parameters: z.record(z.string(), z.unknown()).optional(),
  read_only: z.boolean().optional(),
});

export const agentPanelSkillSchema = /* @__PURE__ */ z.object({
  name: z.string(),
  description: z.string(),
  source: z.string(),
  source_kind: z.string().optional(),
  source_root: z.string().optional(),
  scope: z.enum(['workspace', 'global']),
  path: z.string(),
  state: agentPanelCapabilityStateSchema,
  unavailable_reason: z.string().optional(),
  unavailable_reason_code: agentCapabilityReasonCodeWireSchema.optional(),
  type: z.string().optional(),
  disable_model_invocation: z.boolean().optional(),
  prompt_command: z.boolean().optional(),
  argument_hint: z.string().optional(),
});

export const agentPanelProfileSchema = /* @__PURE__ */ z.object({
  name: z.string(),
  description: z.string().optional(),
  source: z.string().optional(),
  source_file: z.string().optional(),
  definition_id: z.string().optional(),
  route: z.string().optional(),
  model: z.string().optional(),
  restrict_models_to_menu: z.boolean().optional(),
  declared_model_menu: declaredAgentModelMenuSchema.optional(),
  effective_model_aliases: z.array(z.string()).optional(),
  model_constraints_active: z.boolean().optional(),
  model_source: agentCapabilityModelSourceSchema.optional(),
  thinking_effort: z.string().optional(),
  thinking_effort_explicit: z.boolean().optional(),
  effort_source: agentCapabilityEffortSourceSchema.optional(),
  thinking_effort_source: z.enum(['forced', 'adjusted']).optional(),
  route_detached: z.boolean().optional(),
  profile_source: z.enum(['registered', 'profile-file']).optional(),
  binding_advisories: z.array(agentBindingAdvisorySchema).optional(),
  executor: z.string().optional(),
  service_tier: z.string().optional(),
  tools: z.array(z.string()).optional(),
  disallowed_tools: z.array(z.string()).optional(),
  disabled_tool_groups: z.array(z.string()).optional(),
  can_spawn_subagents: z.boolean().optional(),
  allowed_subagents: z.array(z.string()).optional(),
  preferred_subagents: z.array(z.string()).optional(),
  deny_subagents: z.array(z.string()).optional(),
  execution_restriction: z.string().optional(),
  locked_model: z.string().optional(),
  locked_effort: z.string().optional(),
  tool_allow_policies: z.array(z.array(z.string())).optional(),
  spawn_constraints: namedAgentSpawnConstraintsSchema.optional(),
});
export type AgentPanelProfile = z.infer<typeof agentPanelProfileSchema>;

export const agentPanelMetricsSchema = /* @__PURE__ */ z.object({
  inputTokens: z.number().nonnegative().nullable(),
  outputTokens: z.number().nonnegative().nullable(),
  cacheReadTokens: z.number().nonnegative().nullable(),
  cacheWriteTokens: z.number().nonnegative().nullable(),
  totalTokens: z.number().nonnegative().nullable(),
  totalCostUsd: z.number().nonnegative().nullable(),
  contextTokens: z.number().nonnegative().nullable(),
  contextLimit: z.number().nonnegative().nullable(),
  compactionCount: z.number().int().nonnegative().nullable(),
  usagePartial: z.boolean().optional(),
  usageComplete: z.boolean().optional(),
  costPartial: z.boolean().optional(),
  usageSource: z.enum(['live', 'persisted']).optional(),
});
export type AgentPanelMetrics = z.infer<typeof agentPanelMetricsSchema>;

export const agentPromptSourceSchema = /* @__PURE__ */ z.object({
  surface: z.string(),
  kind: z.enum(['file', 'inline']),
  path: z.string().optional(),
  line: z.number().int().optional(),
  order: z.number().int().optional(),
});
export const agentPromptChannelSchema = /* @__PURE__ */ z.object({
  id: z.string(),
  channel: z.enum(['system', 'tool', 'delegation', 'model_profile', 'cognition_overlay', 'cognition_steering', 'cognition_parent_steering', 'cognition_anchor']),
  state: z.enum(['effective', 'inactive', 'shadowed', 'unsupported']),
  selection: z.enum(['common', 'main', 'independent', 'off']).optional(),
  reason: z.string().optional(),
  reason_code: z.string().optional(),
  recipe: z.object({ installation_id: z.string(), revision: z.string(), name: z.string().optional(), slot: z.string(), content: z.string().optional(), origins: z.array(z.object({ source: z.string(), manifest_id: z.string(), version: z.string(), file: z.string().optional() })).readonly() }).optional(),
  sources: z.array(agentPromptSourceSchema).readonly(),
  anchor_steps: z.number().int().positive().optional(),
  anchor_scope: z.enum(['session', 'turn']).optional(),
  anchor_delivery: z.enum(['replace', 'reminder']).optional(),
});
export const agentPromptRequestSchema = /* @__PURE__ */ z.object({
  system_prompt_hash: z.string(),
  tools_hash: z.string(),
  model_alias: z.string().optional(),
  turn_step: z.string().optional(),
  attempt: z.string().optional(),
  anchor_applied: z.boolean().optional(),
  at: z.number(),
  cognition_revision: z.number().int().optional(),
  binding_revision: z.string().optional(),
  anchor_steps: z.number().int().positive().optional(),
  anchor_scope: z.enum(['session', 'turn']).optional(),
});
export const agentPromptDiagnosticsSchema = /* @__PURE__ */ z.object({
  identity: z.object({
    delegation_position: z.enum(['main', 'sub', 'independent']),
    profile: z.string().optional(),
    model_alias: z.string().optional(),
    executor: z.string(),
  }),
  binding_revision: z.string().optional(),
  disk_revision: z.string().optional(),
  disk_changed: z.boolean().optional(),
  disk_error: z.string().optional(),
  apply_on: z.literal('next-binding-or-context-rebuild'),
  lease_model_prompts: z.enum(['preserve', 'replace']).optional(),
  recipe_model_binding: recipeModelBindingSchema.optional(),
  channels: z.array(agentPromptChannelSchema).readonly(),
  request: agentPromptRequestSchema.optional(),
  file_checks: z.array(z.object({
    surface: z.string(),
    branch: z.enum(['common', 'main', 'independent']),
    channel: z.enum(['prompt_overrides', 'cognition_overlay', 'cognition_steering', 'cognition_anchor']),
    path: z.string(),
    status: z.enum(['ok', 'error']),
    reason: z.string().optional(),
    model_alias: z.string().optional(),
  })).readonly().optional(),
});
export type AgentPromptDiagnostics = z.infer<typeof agentPromptDiagnosticsSchema>;
export type AgentPromptChannel = z.infer<typeof agentPromptChannelSchema>;
export type AgentPromptRequest = z.infer<typeof agentPromptRequestSchema>;

export const agentCapabilitiesResponseSchema = /* @__PURE__ */ z.object({
  context: z.enum(['live', 'draft']),
  live: z.boolean().optional(),
  owner: z.object({
    profile: z.string().optional(),
    agent_id: z.string().optional(),
    parent_agent_id: z.string().optional(),
    is_branch: z.boolean().optional(),
    branch_sealed: z.boolean().optional(),
    tools_locked: z.boolean().optional(),
    branch_seed: z.enum(['fresh', 'compact', 'verbatim']).optional(),
    branch_title: z.string().optional(),
  }),
  available: z.boolean(),
  unavailable_reason: z.string().optional(),
  unavailable_reason_code: agentCapabilityReasonCodeWireSchema.optional(),
  targets: z.array(agentCapabilityTargetSchema),
  profile: agentPanelProfileSchema.optional(),
  executor_auth: executorAuthObservationSchema.optional(),
  tools: z.array(agentPanelToolSchema).optional(),
  skills: z.array(agentPanelSkillSchema).optional(),
  metrics: z.record(z.string(), agentPanelMetricsSchema).optional(),
  prompt: agentPromptDiagnosticsSchema.optional(),
});
export type AgentCapabilitiesResponse = z.infer<typeof agentCapabilitiesResponseSchema>;

export const agentCapabilityTargetProducerSchema = /* @__PURE__ */ agentCapabilityTargetSchema.extend({
  unavailable_reason_code: agentCapabilityReasonCodeSchema.optional(),
  launch_unavailable_reason_code: agentCapabilityReasonCodeSchema.optional(),
});
export const agentPanelToolProducerSchema = /* @__PURE__ */ agentPanelToolSchema.extend({
  unavailable_reason_code: agentCapabilityReasonCodeSchema.optional(),
});
export const agentPanelSkillProducerSchema = /* @__PURE__ */ agentPanelSkillSchema.extend({
  unavailable_reason_code: agentCapabilityReasonCodeSchema.optional(),
});
export const agentCapabilitiesProducerResponseSchema = /* @__PURE__ */ agentCapabilitiesResponseSchema.extend({
  unavailable_reason_code: agentCapabilityReasonCodeSchema.optional(),
  targets: z.array(agentCapabilityTargetProducerSchema),
  tools: z.array(agentPanelToolProducerSchema).optional(),
  skills: z.array(agentPanelSkillProducerSchema).optional(),
});
export type AgentCapabilitiesProducerResponse = z.infer<typeof agentCapabilitiesProducerResponseSchema>;

export type ListNamedAgentProfilesQuery = z.infer<
  typeof listNamedAgentProfilesQuerySchema
>;

export const listNamedAgentProfilesResponseSchema = /* @__PURE__ */ z.object({
  items: z.array(namedAgentProfileSchema),
  complete: z.boolean(),
});
export type ListNamedAgentProfilesResponse = z.infer<
  typeof listNamedAgentProfilesResponseSchema
>;

export const namedAgentProfileNameParamsSchema = /* @__PURE__ */ z.object({
  name: z.string().min(1),
});

export const updateNamedAgentRouteSchema = /* @__PURE__ */ z.object({
  id: z.string().min(1),
  description: z.string().trim().min(1).optional(),
  model_alias: modelAliasSchema.nullable().optional(),
}).strict().refine(
  (value) => value.description !== undefined || value.model_alias !== undefined,
  { message: 'route update must include description or model_alias' },
);

export const createNamedAgentProfileRequestSchema = /* @__PURE__ */ z.object({
  workspace_id: z.string().min(1),
  name: z.string().regex(AGENT_NAME_PATTERN, 'name must use lowercase letters and digits separated by hyphens or underscores'),
  scope: z.enum(['user', 'project']),
  template: z.union([
    z.enum(['blank', 'implementer', 'reviewer']),
    z.string().refine(
      (value) => value.startsWith('duplicate:') && AGENT_NAME_PATTERN.test(value.slice('duplicate:'.length)),
      'template must duplicate a valid profile name',
    ),
  ]).optional(),
  main: z.boolean().optional(),
  description: z.string().trim().min(1).optional(),
  when_to_use: z.string().trim().min(1).optional(),
  pinned_model_alias: modelAliasSchema.optional(),
  recipe: z.string().min(1).optional(),
  recipe_options: recipeOptionValuesSchema.optional(),
  restrict_models_to_menu: z.boolean().optional(),
  thinking_effort: z.string().trim().min(1).optional(),
  tools: z.array(z.string().trim().min(1)).optional(),
  prompt: z.string().optional(),
}).strict().superRefine((value, context) => {
  if (value.template === undefined || value.template === 'blank') {
    if (value.description === undefined) context.addIssue({ code: 'custom', path: ['description'], message: 'description is required for blank profiles' });
    if (value.prompt?.trim() === '' || value.prompt === undefined) context.addIssue({ code: 'custom', path: ['prompt'], message: 'prompt is required for blank profiles' });
  }
});
export type CreateNamedAgentProfileRequest = z.infer<typeof createNamedAgentProfileRequestSchema>;

export const updateNamedAgentSubagentEntrySchema = /* @__PURE__ */ z.union([
  z.string().trim().min(1),
  namedAgentSubagentLeaseSchema.omit({ scope: true, status: true, diagnostic: true, diagnostic_code: true }).extend({
    name: z.string().trim().min(1),
    model_alias: modelAliasSchema.nullable().optional(),
    thinking_effort: optionalProfileStringSchema,
    allowed_models: profileStringListSchema,
    model_profiles: z.lazy(() => z.array(updateNamedAgentModelProfileEntrySchema)).optional(),
  }).strict().superRefine((value, ctx) => {
    for (const [index, entry] of (value.model_profiles ?? []).entries()) {
      if ((entry.main !== undefined && entry.main !== null) || (entry.independent !== undefined && entry.independent !== null) || entry.prompt_overrides?.main !== undefined || entry.prompt_overrides?.independent !== undefined) ctx.addIssue({ code: 'custom', path: ['model_profiles', index], message: 'Caller lease model prompts only apply to children; main and independent branches are not allowed' });
    }
  }),
]);
export type UpdateNamedAgentSubagentEntry = z.infer<typeof updateNamedAgentSubagentEntrySchema>;

export const updateNamedAgentModelProfileEntrySchema = /* @__PURE__ */ namedAgentModelProfileSchema.extend({
  alias: modelAliasSchema,
  when: optionalProfileStringSchema,
  thinking_effort: optionalProfileStringSchema,
  context_strategy: contextStrategySchema.nullable().optional(),
  prompt_mode: promptModeSchema.nullable().optional(),
  prompt: z.string().nullable().optional(),
  main: agentModelPromptBranchSchema.nullable().optional(),
  independent: agentModelPromptBranchSchema.nullable().optional(),
  prompt_overrides: modelPromptOverridesSchema.nullable().optional(),
  recipe_options: recipeOptionValuesSchema.nullable().optional(),
}).strict().superRefine((value, ctx) => {
  if ((value.prompt === undefined) !== (value.prompt_mode === undefined) || (value.prompt === null) !== (value.prompt_mode === null)) ctx.addIssue({ code: 'custom', path: ['prompt'], message: 'Set prompt and prompt_mode together, or set both to null to remove the common prompt' });
  if (value.prompt !== undefined && value.prompt !== null && value.prompt_mode !== undefined && value.prompt_mode !== null) {
    const parsed = agentModelPromptContentSchema.safeParse({ prompt: value.prompt, prompt_mode: value.prompt_mode });
    if (!parsed.success) for (const issue of parsed.error.issues) ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message });
  }
});
export type UpdateNamedAgentModelProfileEntry = z.infer<typeof updateNamedAgentModelProfileEntrySchema>;

export const agentModelMenuDraftSchema = /* @__PURE__ */ z.object({
  pinned_model_alias: modelAliasSchema.nullable().optional(),
  restrict_models_to_menu: z.boolean().optional(),
  model_profiles: z.array(updateNamedAgentModelProfileEntrySchema).nullable().optional(),
  allowed_models: profileStringListSchema,
  deny_models: profileStringListSchema,
  executor: optionalProfileStringSchema,
  main: z.boolean().nullable().optional(),
}).strict().superRefine((value, context) => {
  const aliases = value.model_profiles?.map((entry) => entry.alias) ?? [];
  if (new Set(aliases).size !== aliases.length) {
    context.addIssue({ code: 'custom', path: ['model_profiles'], message: 'duplicate model profile alias' });
  }
});
export type AgentModelMenuDraft = z.infer<typeof agentModelMenuDraftSchema>;

export const agentModelMenuPreviewRequestSchema = /* @__PURE__ */ z.object({
  workspace_id: z.string().trim().min(1),
  source_file: z.string().trim().min(1).optional(),
  draft: agentModelMenuDraftSchema,
}).strict();
export type AgentModelMenuPreviewRequest = z.infer<typeof agentModelMenuPreviewRequestSchema>;

export const agentModelMenuPreviewResponseSchema = /* @__PURE__ */ agentModelMenuProjectionSchema.extend({
  added_model_identities: z.array(z.string()),
  removed_model_identities: z.array(z.string()),
});
export type AgentModelMenuPreviewResponse = z.infer<typeof agentModelMenuPreviewResponseSchema>;

export const updateNamedAgentProfileRequestSchema = /* @__PURE__ */ z.object({
  scope: z.enum(['user', 'project', 'extra']),
  workspace_id: z.string().min(1),
  source_file: z.string().min(1).optional(),
  description: z.string().trim().min(1).optional(),
  when_to_use: optionalProfileStringSchema,
  main: z.boolean().nullable().optional(),
  executor: z.string().trim().min(1).nullable().optional(),
  executor_instance: namedExecutorInstanceSchema.nullable().optional(),
  executor_launch: namedExecutorLaunchSchema.nullable().optional(),
  executor_prompt: executorPromptSchema.nullable().optional(),
  allow_kiki_subagents: z.boolean().nullable().optional(),
  kiki_context: z.array(z.enum(['memory', 'board', 'cron', 'threads', 'history', 'hooks'])).nullable().optional(),
  pinned_model_alias: modelAliasSchema.nullable().optional(),
  recipe: z.string().min(1).nullable().optional(),
  recipe_options: recipeOptionValuesSchema.nullable().optional(),
  restrict_models_to_menu: z.boolean().optional(),
  thinking_effort: optionalProfileStringSchema,
  allowed_models: profileStringListSchema,
  deny_models: profileStringListSchema,
  allowed_efforts: profileStringListSchema,
  preferred_models: profileStringListSchema,
  discouraged_models: profileStringListSchema,
  preferred_efforts: profileStringListSchema,
  /**
   * Whole ordered list. A bare name keeps that entry's existing lease mapping
   * untouched; a mapping merges the given keys onto it (`null` deletes a key).
   */
  allowed_subagents: z.array(updateNamedAgentSubagentEntrySchema).nullable().optional(),
  can_spawn_subagents: z.boolean().nullable().optional(),
  preferred_subagents: profileStringListSchema,
  deny_subagents: profileStringListSchema,
  spawn_constraints: namedAgentSpawnConstraintsSchema.nullable().optional(),
  /** Whole ordered list keyed by alias; unlisted per-model keys are preserved. */
  model_profiles: z.array(updateNamedAgentModelProfileEntrySchema).nullable().optional(),
  prompt_overrides: modelPromptOverridesSchema.nullable().optional(),
  service_tier: serviceTierSchema.nullable().optional(),
  auto_compact: z.number().int().positive().safe().nullable().optional(),
  context_strategy: contextStrategySchema.nullable().optional(),
  tools: profileStringListSchema,
  disallowed_tools: profileStringListSchema,
  routes: z.array(updateNamedAgentRouteSchema).optional(),
  prompt: z.string().optional(),
  raw_text: z.string().optional(),
}).strict().superRefine((value, context) => {
  const hasStructuredUpdate =
    value.description !== undefined ||
    value.when_to_use !== undefined ||
    value.main !== undefined ||
    value.executor !== undefined ||
    value.executor_instance !== undefined ||
    value.executor_launch !== undefined ||
    value.executor_prompt !== undefined ||
    value.allow_kiki_subagents !== undefined ||
    value.kiki_context !== undefined ||
    value.pinned_model_alias !== undefined ||
    value.recipe !== undefined ||
    value.recipe_options !== undefined ||
    value.restrict_models_to_menu !== undefined ||
    value.thinking_effort !== undefined ||
    value.allowed_models !== undefined ||
    value.deny_models !== undefined ||
    value.allowed_efforts !== undefined ||
    value.preferred_models !== undefined ||
    value.discouraged_models !== undefined ||
    value.preferred_efforts !== undefined ||
    value.allowed_subagents !== undefined ||
    value.can_spawn_subagents !== undefined ||
    value.preferred_subagents !== undefined ||
    value.deny_subagents !== undefined ||
    value.spawn_constraints !== undefined ||
    value.model_profiles !== undefined ||
    value.prompt_overrides !== undefined ||
    value.service_tier !== undefined ||
    value.auto_compact !== undefined ||
    value.context_strategy !== undefined ||
    value.tools !== undefined ||
    value.disallowed_tools !== undefined ||
    value.prompt !== undefined ||
    (value.routes !== undefined && value.routes.length > 0);
  if (value.raw_text !== undefined && hasStructuredUpdate) {
    context.addIssue({
      code: 'custom',
      path: ['raw_text'],
      message: 'raw_text cannot be combined with field or route updates',
    });
  }
  if (value.raw_text === undefined && !hasStructuredUpdate) {
    context.addIssue({
      code: 'custom',
      message: 'at least one editable field or raw_text is required',
    });
  }
});
export type UpdateNamedAgentProfileRequest = z.infer<
  typeof updateNamedAgentProfileRequestSchema
>;

export const shippedAgentProfileStatusSchema = /* @__PURE__ */ z.enum([
  'clean',
  'custom',
  'update-available',
  'removed',
  'adopted',
  'unmanaged',
  'disabled',
  'retired',
]);
export type ShippedAgentProfileStatus = z.infer<typeof shippedAgentProfileStatusSchema>;

export const shippedAgentProfileSchema = /* @__PURE__ */ z.object({
  template_id: z.string(),
  status: shippedAgentProfileStatusSchema,
  managed: z.boolean(),
  main: z.boolean(),
  description: z.string().optional(),
  active_path: z.string().optional(),
  baseline_hash: z.string().optional(),
  active_hash: z.string().optional(),
  offered_hash: z.string().optional(),
});
export type ShippedAgentProfile = z.infer<typeof shippedAgentProfileSchema>;

export const listShippedAgentProfilesResponseSchema = /* @__PURE__ */ z.object({
  items: z.array(shippedAgentProfileSchema),
});
export type ListShippedAgentProfilesResponse = z.infer<
  typeof listShippedAgentProfilesResponseSchema
>;
