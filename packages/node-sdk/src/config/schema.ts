import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parsePattern } from '@kiki/agent-core-v2';
import { OAuthRefSchema } from '@kiki/agent-core-v2/kosong/provider/oauthRef';
import { CognitionConfigSchema } from '@kiki/agent-core-v2/app/kosongConfig/configSection';
import { RetryConfigSchema } from '@kiki/agent-core-v2/agent/stepRetry/configSection';
import { interactionConfigSchema, interactionConfigCamelPatchSchema, modelBehaviorConfigSchema, modelProtocolSchema } from '@kiki/protocol';
import { HookDefSchema, type HookDefConfig } from '@kiki/agent-core-v2/features/externalHooks/configSection';
import {
  builtInProviderRegistrations,
  createNbSearchRuntime,
  parseConfigPatch,
  type CanonicalConfigPatch,
} from '@nb-corp/nb-search';
import { findUnknownNbSearchProviderOptions, nbSearchSourceConfigSchema } from '@kiki/protocol';

import { ErrorCodes, KimiError } from '../errors';
import { z } from 'zod';

export const ProviderTypeSchema = z.enum([
  'anthropic',
  'openai',
  'kimi',
  'google-genai',
  'openai_responses',
  'vertexai',
]);

export type ProviderType = z.infer<typeof ProviderTypeSchema>;

export { OAuthRefSchema };

export type OAuthRef = z.infer<typeof OAuthRefSchema>;

const StringRecordSchema = z.record(z.string(), z.string());

export const ProviderConfigSchema = z.object({
  type: ProviderTypeSchema,
  enabled: z.boolean().optional(),
  trustTier: z.enum(['trusted_paid', 'shared_lab', 'untrusted_ephemeral']).optional(),
  apiKey: z.string().optional(),
  apiKeyEnv: z.string().trim().min(1).optional(),
  baseUrl: z.string().optional(),
  defaultModel: z.string().optional(),
  oauth: OAuthRefSchema.optional(),
  env: StringRecordSchema.optional(),
  customHeaders: StringRecordSchema.optional(),
  source: z.record(z.string(), z.unknown()).optional(),
});

export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;

const ModelAliasBaseSchema = z.object({
  provider: z.string(),
  model: z.string(),
  maxContextSize: z.number().int().min(1),
  // Declared prompt/input cap when below the total window (e.g. gpt-5: 400k
  // window, 272k input). Compaction and other prompt-budget checks prefer it
  // over max_context_size; completion budgeting keeps the total window.
  maxInputSize: z.number().int().min(1).optional(),
  maxOutputSize: z.number().int().min(1).optional(),
  capabilities: z.array(z.string()).optional(),
  displayName: z.string().optional(),
  reasoningKey: z.string().optional(),
  protocol: modelProtocolSchema.optional(),
  // Explicitly declare adaptive-thinking support, overriding the kosong
  // model-name version inference. Needed for custom-named Anthropic endpoints
  // whose model name does not encode a parseable Claude version.
  adaptiveThinking: z.boolean().optional(),
  // Efforts (e.g. ["low", "high", "max"]) the model supports for
  // extended thinking, plus the catalog default. Generic to any provider:
  // managed models fill these from the catalog, others can be set by hand in
  // config.toml. The user's chosen effort is stored globally in thinking.effort.
  supportEfforts: z.array(z.string()).optional(),
  defaultEffort: z.string().optional(),
  contextBudget: z.number().int().min(1).optional(),
  maxCompletionTokens: z.number().int().min(1).optional(),
  serviceTier: z.enum(['auto', 'default', 'flex', 'priority']).optional(),
  requestParams: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  // The effort value that encodes "thinking off" on the wire for this model
  // (models.dev declares it as the "none" entry, e.g. xai grok). When set,
  // turning thinking off sends this value instead of omitting the effort
  // field — required by models whose default is to reason.
  offEffort: z.string().optional(),
  // Route the Anthropic transport through the beta Messages API
  // (`POST /v1/messages?beta=true`) instead of the standard endpoint. Used by
  // managed Kimi Code models that declare `protocol: 'anthropic'`.
  betaApi: z.boolean().optional(),
  // Per-model endpoint override, paired with `protocol`. Catalog imports set
  // it when a gateway provider serves this model over a different endpoint
  // than the provider default.
  baseUrl: z.string().optional(),
});

export const ModelAliasOverrideSchema = ModelAliasBaseSchema.omit({
  provider: true,
  model: true,
  protocol: true,
  betaApi: true,
  baseUrl: true,
}).partial();

export type ModelAliasOverrides = z.infer<typeof ModelAliasOverrideSchema>;

export const ModelAliasSchema = ModelAliasBaseSchema.extend({
  // User overrides for a model alias. These win over the top-level fields at
  // runtime and are preserved by provider-model refreshes.
  overrides: ModelAliasOverrideSchema.optional(),
  cognition: CognitionConfigSchema.optional(),
  behavior: modelBehaviorConfigSchema.optional(),
});

export type ModelAlias = z.infer<typeof ModelAliasSchema>;

export const ThinkingConfigSchema = z.object({
  enabled: z.boolean().optional(),
  effort: z.string().optional(),
  // Moonshot Preserved Thinking passthrough (`thinking.keep`). The value is
  // forwarded verbatim to the wire; "all" enables it, an off-value
  // (false/0/no/off/none/null) disables it. Defaults to "all" when unset.
  keep: z.string().optional(),
});

export type ThinkingConfig = z.infer<typeof ThinkingConfigSchema>;

export const PermissionModeSchema = z.enum(['manual', 'auto', 'review', 'yolo']);

export const PermissionRuleDecisionSchema = z.enum(['allow', 'deny', 'ask']);
export const PermissionRuleScopeSchema = z.enum([
  'turn-override',
  'session-runtime',
  'project',
  'user',
]);

export const PermissionRuleSchema = z.object({
  decision: PermissionRuleDecisionSchema,
  scope: PermissionRuleScopeSchema.default('user'),
  pattern: z.string().min(1).refine(isValidPermissionPattern, {
    message: 'Invalid permission rule pattern',
  }),
  reason: z.string().optional(),
});

export const DangerousBashGuardSchema = z.enum(['on', 'off', 'default']);

export const PermissionConfigSchema = z.object({
  rules: z.array(PermissionRuleSchema).optional(),
  dangerousBash: DangerousBashGuardSchema.optional(),
});

export type PermissionConfig = z.infer<typeof PermissionConfigSchema>;

export const LoopControlSchema = z.object({
  maxStepsPerTurn: z.number().int().min(0).optional(),
  maxAttemptsPerStep: z.number().int().min(0).optional(),
  maxRalphIterations: z.number().int().min(-1).optional(),
  reservedContextSize: z.number().int().min(0).optional(),
  compactionTriggerRatio: z.number().min(0.5).max(0.99).optional(),
  compactionMaxAttempts: z.number().int().min(1).optional(),
  compactionSoftContextSize: z.number().int().min(0).optional(),
  zeroOutputContinuation: z.boolean().optional(),
  skipUnstartedToolsOnInput: z.boolean().optional(),
});

export type LoopControl = z.infer<typeof LoopControlSchema>;

export const BackgroundConfigSchema = z.object({
  maxRunningTasks: z.number().int().min(1).optional(),
  keepAliveOnExit: z.boolean().optional(),
  /**
   * When a foreground Bash command times out, move it to the background
   * instead of killing it. Defaults to true when unset.
   */
  bashAutoBackgroundOnTimeout: z.boolean().optional(),
  /**
   * Default timeout (seconds) for background Bash tasks when the call omits
   * `timeout`, also used to re-arm foreground commands moved to the
   * background. `0` means no timeout. Explicit per-call `timeout` values are
   * unaffected. Defaults to the Bash tool's built-in 600s when unset.
   */
  bashTaskTimeoutS: z.number().int().min(0).optional(),
  killGracePeriodMs: z.number().int().min(0).optional(),
  printWaitCeilingS: z.number().int().min(1).optional(),
  printBackgroundMode: z.enum(['exit', 'drain', 'steer']).optional(),
  printMaxTurns: z.number().int().min(1).optional(),
});

export type BackgroundConfig = z.infer<typeof BackgroundConfigSchema>;

export const SubagentConfigSchema = z.object({
  /**
   * Per-subagent (`AgentRun`, foreground and background) timeout
   * in milliseconds. `0` means no timeout. Defaults to 2 hours when unset.
   */
  timeoutMs: z.number().int().min(0).optional(),
  denyModels: z.array(z.string()).optional(),
  maxDirectChildren: z.number().int().nonnegative().optional(),
  maxTotalSubagents: z.number().int().nonnegative().optional(),
  defaultProfile: z.string().optional(),
  allowedTools: z.array(z.string()).optional(),
  agentListFields: z.array(z.enum(['model', 'thinking_effort', 'elapsed_ms', 'idle_ms', 'tool_call_count', 'context_tokens'])).optional(),
});

export type SubagentConfig = z.infer<typeof SubagentConfigSchema>;

/** Configuration for the opt-in Codex-style named-agent adapter. */
export const AgentsConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
  })
  .strict();

export type AgentsConfig = z.infer<typeof AgentsConfigSchema>;

export const MAX_MCP_TIMEOUT_MS = 2_147_483_647;
const McpTimeoutMsSchema = z.number().int().min(1).max(MAX_MCP_TIMEOUT_MS);

export const McpConfigSchema = z.object({
  /**
   * Global default MCP server startup (connect + tool discovery) timeout in
   * milliseconds. A per-server `startupTimeoutMs` in `mcp.json` and the
   * KIKI_MCP_STARTUP_TIMEOUT_MS env var both win over this value. Defaults
   * to 30s when unset.
   */
  startupTimeoutMs: McpTimeoutMsSchema.optional(),
  /**
   * Global default single MCP tool-call timeout in milliseconds. A
   * per-server `toolTimeoutMs` in `mcp.json` and the
   * KIKI_MCP_TOOL_TIMEOUT_MS env var both win over this value. Falls back to
   * the client built-in default when unset.
   */
  toolTimeoutMs: McpTimeoutMsSchema.optional(),
});

export type McpConfig = z.infer<typeof McpConfigSchema>;

export const ImageConfigSchema = z.object({
  /**
   * Longest-edge ceiling (px) applied when compressing images for the model.
   * Overrides the built-in default; the KIKI_IMAGE_MAX_EDGE_PX env var wins
   * over this value.
   */
  maxEdgePx: z.number().int().min(1).optional(),
  /**
   * Raw-byte budget for images the model reads for itself (ReadMediaFile's
   * default path). Overrides the built-in default; the
   * KIKI_IMAGE_READ_BYTE_BUDGET env var wins over this value. Explicit
   * region / full_resolution reads use the provider-scale per-image limit
   * instead.
   */
  readByteBudget: z.number().int().min(1).optional(),
});

export type ImageConfig = z.infer<typeof ImageConfigSchema>;

export const ExperimentalConfigSchema = z.record(z.string(), z.boolean());

export type ExperimentalConfig = z.infer<typeof ExperimentalConfigSchema>;

export { HookDefSchema, type HookDefConfig };

const nbSearchProviderOptionDescriptors = builtInProviderRegistrations().map(
  (registration) => registration.descriptor,
);
const nbSearchValidationEnv: NodeJS.ProcessEnv = {
  NB_SEARCH_HOME: join(tmpdir(), 'kimi-code-sdk-nb-search-validation'),
};

export const NbSearchConfigPatchSchema = z.custom<CanonicalConfigPatch>(
  (value) => {
    try {
      parseConfigPatch(value, 'Kiki nb_search configuration patch');
      return true;
    } catch {
      return false;
    }
  },
  { error: 'Invalid nb_search configuration patch.' },
).transform((value) => parseConfigPatch(value, 'Kiki nb_search configuration patch'));

export const NbSearchConfigSchema = z.custom<CanonicalConfigPatch>(
  (value) => {
    try {
      const config = parseConfigPatch(value, 'Kiki nb_search configuration');
      const issues = findUnknownNbSearchProviderOptions(
        config,
        nbSearchProviderOptionDescriptors,
      );
      if (issues.length > 0) throw new Error('Invalid nb_search provider configuration.');
      createNbSearchRuntime({ env: nbSearchValidationEnv, config });
      return true;
    } catch {
      return false;
    }
  },
  { error: 'Invalid nb_search configuration.' },
).transform((value) => parseConfigPatch(value, 'Kiki nb_search configuration'));

export type NbSearchConfig = CanonicalConfigPatch;

const McpServerCommonFields = {
  enabled: z.boolean().optional(),
  startupTimeoutMs: McpTimeoutMsSchema.optional(),
  toolTimeoutMs: McpTimeoutMsSchema.optional(),
  enabledTools: z.array(z.string()).optional(),
  disabledTools: z.array(z.string()).optional(),
} as const;

export const McpServerStdioConfigSchema = z.object({
  transport: z.literal('stdio'),
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
  env: StringRecordSchema.optional(),
  cwd: z.string().optional(),
  // Reserved for future kaos-backed stdio launchers. `undefined` and `'local'`
  // both mean direct child_process spawn for now.
  executor: z.enum(['local', 'kaos']).optional(),
  ...McpServerCommonFields,
});

export type McpServerStdioConfig = z.infer<typeof McpServerStdioConfigSchema>;

const McpHttpUrlSchema = z
  .string()
  .url()
  .refine(
    (raw) => {
      try {
        const parsed = new URL(raw);
        return parsed.protocol === 'https:' || parsed.protocol === 'http:';
      } catch {
        return false;
      }
    },
    { message: 'URL must use http:// or https://' },
  );

export const McpServerHttpConfigSchema = z.object({
  transport: z.literal('http'),
  url: z.string().url(),
  filesUrl: McpHttpUrlSchema.optional(),
  affinityScope: z.enum(['agent', 'session']).optional(),
  headers: StringRecordSchema.optional(),
  // Backward-compatible UI marker. OAuth is still discovered from a remote
  // server's 401 response; this flag only records that the user explicitly
  // chose OAuth and lets hosts expose login/reset controls before connecting.
  auth: z.literal('oauth').optional(),
  // Indirect secret reference: the bearer token is looked up from
  // `process.env[bearerTokenEnvVar]` at connection time, never committed.
  bearerTokenEnvVar: z.string().min(1).optional(),
  ...McpServerCommonFields,
});

export type McpServerHttpConfig = z.infer<typeof McpServerHttpConfigSchema>;

export const McpServerSseConfigSchema = z.object({
  transport: z.literal('sse'),
  url: z.string().url(),
  headers: StringRecordSchema.optional(),
  auth: z.literal('oauth').optional(),
  // Indirect secret reference: the bearer token is looked up from
  // `process.env[bearerTokenEnvVar]` at connection time, never committed.
  bearerTokenEnvVar: z.string().min(1).optional(),
  ...McpServerCommonFields,
});

export type McpServerSseConfig = z.infer<typeof McpServerSseConfigSchema>;

export type McpRemoteServerConfig = McpServerHttpConfig | McpServerSseConfig;

const McpServerConfigDiscriminatedSchema = z.discriminatedUnion('transport', [
  McpServerStdioConfigSchema,
  McpServerHttpConfigSchema,
  McpServerSseConfigSchema,
]);

const MCP_TYPE_TRANSPORT_MAP: Readonly<Record<string, 'stdio' | 'http' | 'sse'>> = {
  stdio: 'stdio',
  http: 'http',
  'streamable-http': 'http',
  streamablehttp: 'http',
  streamable_http: 'http',
  sse: 'sse',
};

// Normalizes cross-harness MCP entry spellings before validation: a string
// `type` is lowercased and mapped onto `transport` (unknown values pass
// through verbatim so the union rejects them explicitly instead of guessing),
// and a boolean `disabled` fills a missing `enabled`. Existing `transport`
// always wins over `type`; unknown harness keys are left in place and stripped
// by the object schemas rather than rejected.
export function normalizeMcpServerEntry(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return raw;
  const obj = raw as Record<string, unknown>;
  let out = obj;
  if (!('transport' in out) && typeof out['type'] === 'string') {
    const mapped = MCP_TYPE_TRANSPORT_MAP[out['type'].toLowerCase()];
    out = { ...out, transport: mapped ?? out['type'] };
  }
  if (!('transport' in out) && typeof out['command'] === 'string') {
    out = { ...out, transport: 'stdio' };
  } else if (!('transport' in out) && typeof out['url'] === 'string') {
    out = { ...out, transport: 'http' };
  }
  if (out['enabled'] === undefined && typeof out['disabled'] === 'boolean') {
    out = { ...out, enabled: !out['disabled'] };
  }
  if (typeof out['filesUrl'] === 'string' && out['filesUrl'].trim().length === 0) {
    const { filesUrl: _empty, ...rest } = out;
    out = rest;
  }
  if (typeof out['affinityScope'] === 'string' && out['affinityScope'].trim().length === 0) {
    const { affinityScope: _emptyAffinityScope, ...rest } = out;
    out = rest;
  }
  return out;
}

export const McpServerConfigSchema = z.preprocess(
  (raw) => normalizeMcpServerEntry(raw),
  McpServerConfigDiscriminatedSchema,
);

export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;

/** An MCP server entry carrying the name it is keyed by in `mcp.json`. */
export type GlobalMcpServerConfig = McpServerConfig & { readonly name: string };

export const KimiConfigSchema = z.object({
  providers: z.record(z.string(), ProviderConfigSchema).default({}),
  defaultProvider: z.string().optional(),
  defaultModel: z.string().optional(),
  models: z.record(z.string(), ModelAliasSchema).optional(),
  thinking: ThinkingConfigSchema.optional(),
  interaction: interactionConfigSchema.optional(),
  planMode: z.boolean().optional(),
  yolo: z.boolean().optional(),
  defaultPermissionMode: PermissionModeSchema.optional(),
  defaultPlanMode: z.boolean().optional(),
  permission: PermissionConfigSchema.optional(),
  hooks: z.array(HookDefSchema).optional(),
  nbSearch: NbSearchConfigSchema.optional(),
  nbSearchSource: nbSearchSourceConfigSchema.optional(),
  mergeAllAvailableSkills: z.boolean().optional(),
  extraSkillDirs: z.array(z.string()).optional(),
  extraAgentDirs: z.array(z.string()).optional(),
  loopControl: LoopControlSchema.optional(),
  retry: RetryConfigSchema.optional(),
  background: BackgroundConfigSchema.optional(),
  subagent: SubagentConfigSchema.optional(),
  agents: AgentsConfigSchema.optional(),
  mcp: McpConfigSchema.optional(),
  image: ImageConfigSchema.optional(),
  experimental: ExperimentalConfigSchema.optional(),
  raw: z.record(z.string(), z.unknown()).optional(),
});

export type KimiConfig = z.infer<typeof KimiConfigSchema>;

const ProviderConfigPatchSchema = ProviderConfigSchema.partial();
const ModelAliasPatchSchema = ModelAliasSchema.partial();
const ThinkingConfigPatchSchema = ThinkingConfigSchema.partial();
const PermissionConfigPatchSchema = PermissionConfigSchema.partial();
const LoopControlPatchSchema = LoopControlSchema.partial();
const RetryConfigPatchSchema = RetryConfigSchema.partial();
const BackgroundConfigPatchSchema = BackgroundConfigSchema.partial();
const SubagentConfigPatchSchema = SubagentConfigSchema.partial();
const AgentsConfigPatchSchema = AgentsConfigSchema.partial();
const McpConfigPatchSchema = McpConfigSchema.partial();
const ImageConfigPatchSchema = ImageConfigSchema.partial();
const ExperimentalConfigPatchSchema = ExperimentalConfigSchema;

export const KimiConfigPatchSchema = z
  .object({
    providers: z.record(z.string(), ProviderConfigPatchSchema).optional(),
    defaultProvider: z.string().optional(),
    defaultModel: z.string().optional(),
    models: z.record(z.string(), ModelAliasPatchSchema).optional(),
    thinking: ThinkingConfigPatchSchema.optional(),
    interaction: interactionConfigCamelPatchSchema.optional(),
    planMode: z.boolean().optional(),
    yolo: z.boolean().optional(),
    defaultPermissionMode: PermissionModeSchema.optional(),
    defaultPlanMode: z.boolean().optional(),
    permission: PermissionConfigPatchSchema.optional(),
    hooks: z.array(HookDefSchema).optional(),
    nbSearch: NbSearchConfigPatchSchema.optional(),
    nbSearchSource: nbSearchSourceConfigSchema.optional(),
    mergeAllAvailableSkills: z.boolean().optional(),
    extraSkillDirs: z.array(z.string()).optional(),
    extraAgentDirs: z.array(z.string()).optional(),
    loopControl: LoopControlPatchSchema.optional(),
    retry: RetryConfigPatchSchema.optional(),
    background: BackgroundConfigPatchSchema.optional(),
    subagent: SubagentConfigPatchSchema.optional(),
    agents: AgentsConfigPatchSchema.optional(),
    mcp: McpConfigPatchSchema.optional(),
    image: ImageConfigPatchSchema.optional(),
    experimental: ExperimentalConfigPatchSchema.optional(),
  })
  .strict();

export type KimiConfigPatch = z.infer<typeof KimiConfigPatchSchema>;

export function getDefaultConfig(): KimiConfig {
  return {
    providers: {},
  };
}

export function validateConfig(config: unknown): KimiConfig {
  try {
    return KimiConfigSchema.parse(config);
  } catch (error) {
    throw new KimiError(ErrorCodes.CONFIG_INVALID, `Invalid configuration: ${formatConfigValidationError(error)}`, {
      cause: error,
    });
  }
}

/**
 * Gate a `setConfig` patch before anything reaches disk. The engine validates
 * per registered domain and tolerates values its own sections do not model, so
 * a patch that violates the SDK's config contract (an unknown provider `type`,
 * a mistyped alias field) would otherwise be persisted and only fail later, at
 * model resolution. Callers get `config.invalid` and an untouched file.
 */
export function validateConfigPatch(patch: unknown): KimiConfigPatch {
  try {
    return KimiConfigPatchSchema.parse(patch);
  } catch (error) {
    throw new KimiError(
      ErrorCodes.CONFIG_INVALID,
      `Invalid configuration patch: ${formatConfigValidationError(error)}`,
      { cause: error },
    );
  }
}

export function formatConfigValidationError(error: unknown): string {
  const missingModelContextSize = missingModelContextSizeMessage(error);
  if (missingModelContextSize !== undefined) return missingModelContextSize;
  return error instanceof Error ? error.message : String(error);
}

function missingModelContextSizeMessage(error: unknown): string | undefined {
  if (!(error instanceof z.ZodError)) return undefined;
  for (const issue of error.issues) {
    const [section, modelName, field] = issue.path;
    if (section === 'models' && typeof modelName === 'string' && field === 'maxContextSize') {
      return `Model "${modelName}" must define a positive max_context_size in config.toml.`;
    }
  }
  return undefined;
}

function isValidPermissionPattern(pattern: string): boolean {
  try {
    parsePattern(pattern);
    return true;
  } catch {
    return false;
  }
}
