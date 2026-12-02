import { z } from 'zod';
import { fetchRoutingConfigSchema, fetchRoutingCapabilitySchema } from '@nb-corp/nb-search/contracts';

export {
  fetchRoutingConfigSchema,
  fetchRoutingCapabilitySchema,
  fetchRouteRuleSchema,
  fetchRouteDecisionSchema,
  selectFetchRoute,
  canonicalFetchUrl,
  pathMatchesGlob,
  BUILTIN_FETCH_ROUTE_RULES,
  FETCH_ROUTING_PACKAGE,
  PROVIDER_METADATA_CATALOG,
  listProviderMetadata,
  getProviderMetadata,
  customHttpOptionsSchema,
  getCustomHttpOptionsJsonSchema,
} from '@nb-corp/nb-search/contracts';
export type {
  FetchRoutingConfig,
  FetchRouteRule,
  FetchRouteDecision,
  FetchRoutingCapability,
  ProviderMetadataEntry,
  ProviderMetadataCategory,
  ProviderNativeAuth,
  CustomHttpAuthConfig,
  CustomHttpOptions,
  CustomHttpOptionsInput,
  CustomHttpSearchOperationConfig,
  CustomHttpFetchOperationConfig,
} from '@nb-corp/nb-search/contracts';

export const nbSearchSourceConfigSchema = /* @__PURE__ */ z.object({
  reuse_local_config: z.boolean().default(true),
}).strict();

export type NbSearchSourceConfig = z.infer<typeof nbSearchSourceConfigSchema>;

export const nbSearchConfigWarningSchema = /* @__PURE__ */ z.object({
  code: z.enum(['UNKNOWN_PROVIDER', 'UNKNOWN_LANE', 'UNKNOWN_PIPELINE', 'UNKNOWN_CONFIG_FIELD', 'FALLBACK_SELECTED']),
  path: z.string(),
  target: z.string().optional(),
  fallback: z.string().optional(),
  message: z.string(),
}).strict();

export type NbSearchConfigWarning = z.infer<typeof nbSearchConfigWarningSchema>;

export const nbSearchConfigSourceStatusSchema = /* @__PURE__ */ z.object({
  reuse_local_config: z.boolean(),
  layers: z.array(z.enum(['defaults', 'local', 'environment', 'kiki'])),
  local_config: z.enum(['present', 'missing', 'ignored', 'unreadable', 'invalid']),
  local_credentials: z.enum(['present', 'missing', 'ignored', 'unreadable', 'invalid', 'rejected']).optional(),
  credential_source: z.enum(['environment', 'environment+local', 'environment+managed', 'environment+local+managed']).optional(),
  availability: z.enum(['ready', 'unavailable']),
  issues: z.array(z.string()),
  warnings: z.array(nbSearchConfigWarningSchema).optional(),
}).strict();

export type NbSearchConfigSourceStatus = z.infer<typeof nbSearchConfigSourceStatusSchema>;

/** POST bodies keep identifiers and secrets out of URLs and query strings. */
export const nbSearchManagedCredentialReadSchema = /* @__PURE__ */ z.object({
  instance_id: z.string().min(1).max(256),
  reveal: z.boolean().default(false),
}).strict();
export const nbSearchManagedCredentialWriteSchema = /* @__PURE__ */ z.object({
  instance_id: z.string().min(1).max(256),
  value: z.string().trim().min(1).max(8192).nullable(),
  expected_version: z.union([z.literal('none'), z.string().regex(/^[a-f0-9]{64}$/)]),
  expected_binding: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export const nbSearchManagedCredentialViewSchema = /* @__PURE__ */ z.object({
  instance_id: z.string(),
  slot_id: z.string(),
  stored: z.boolean(),
  active: z.boolean(),
  source: z.enum(['environment', 'local', 'managed', 'none']),
  version: z.string(),
  binding_version: z.string().regex(/^[a-f0-9]{64}$/),
  /** Variable the effective value is read from when `source` is not `managed`. */
  env_name: z.string().optional(),
  value: z.string().optional(),
}).strict();
export type NbSearchManagedCredentialView = z.infer<typeof nbSearchManagedCredentialViewSchema>;

/** Explicit user request only: even refresh=false can query remote balances on a cold/expired cache. */
export const nbSearchKeyUsageRequestSchema = /* @__PURE__ */ z.object({
  instance_id: z.string().min(1).max(256),
  refresh: z.boolean().default(false),
}).strict();
export const nbSearchKeyUsageViewSchema = /* @__PURE__ */ z.object({
  provider_instance_id: z.string(),
  provider_id: z.string(),
  balance_supported: z.boolean(),
  keys: z.array(z.object({
    key_index: z.number().int().min(1).max(32),
    state: z.enum(['unknown', 'ready', 'cooldown', 'invalid', 'exhausted']),
    cooldown_until: z.string().optional(),
    usage: z.object({
      scope: z.enum(['key', 'team']), unit: z.literal('credits'),
      used: z.number().nullable(), limit: z.number().nullable(), remaining: z.number().nullable(),
      checked_at: z.string(),
      meters: z.array(z.object({
        id: z.string(),
        label: z.string().optional(),
        unit: z.enum(['credits', 'requests']),
        used: z.number().nullable(),
        limit: z.number().nullable(),
        remaining: z.number().nullable(),
        reset_at: z.string().optional(),
        reset_timezone: z.string().optional(),
      })).optional(),
    }).optional(),
    usage_error: z.enum(['unavailable', 'invalid_response']).optional(),
  }).strict()),
}).strict();
export type NbSearchKeyUsageView = z.infer<typeof nbSearchKeyUsageViewSchema>;

const fetchInputKindSchema = /* @__PURE__ */ z.enum(['url', 'inline_text', 'inline_bytes', 'file']);
const fetchRepresentationSchema = /* @__PURE__ */ z.enum(['markdown', 'text']);
const executionModeSchema = /* @__PURE__ */ z.enum(['sync', 'async']);
const latencySchema = /* @__PURE__ */ z.enum(['fast', 'medium', 'slow']);
const costSchema = /* @__PURE__ */ z.enum(['free', 'cheap', 'expensive']);

export const nbSearchProviderAuthModeSchema = /* @__PURE__ */ z.enum(['auto', 'x-api-key', 'bearer']);
export type NbSearchProviderAuthMode = z.infer<typeof nbSearchProviderAuthModeSchema>;

export const nbSearchProviderMetadataCategorySchema = /* @__PURE__ */ z.enum([
  'search',
  'fetch',
  'hybrid',
  'synthesis',
  'research',
  'local',
  'custom',
]);
export type NbSearchProviderMetadataCategory = z.infer<typeof nbSearchProviderMetadataCategorySchema>;

export const nbSearchProviderNativeAuthSchema = /* @__PURE__ */ z.enum([
  'none',
  'bearer',
  'x-api-key',
  'x-subscription-token',
  'bot',
  'custom',
]);
export type NbSearchProviderNativeAuth = z.infer<typeof nbSearchProviderNativeAuthSchema>;

export const nbSearchProviderMetadataSchema = /* @__PURE__ */ z.object({
  provider_id: z.string(),
  display_name: z.string(),
  category: nbSearchProviderMetadataCategorySchema,
  supports_split_base_urls: z.boolean(),
  default_search_base_url: z.string().optional(),
  default_fetch_base_url: z.string().optional(),
  native_auth: nbSearchProviderNativeAuthSchema,
  supported_auth_modes: z.array(nbSearchProviderAuthModeSchema),
  default_env_key: z.string().optional(),
  docs_url: z.string().optional(),
  option_json_schema: z.record(z.string(), z.unknown()).optional(),
}).passthrough();
export type NbSearchProviderMetadata = z.infer<typeof nbSearchProviderMetadataSchema>;

const httpUrlSchema = /* @__PURE__ */ z.string().url().max(2048).refine(
  (value) => {
    const protocol = new URL(value).protocol;
    return protocol === 'http:' || protocol === 'https:';
  },
  'URL must use http or https',
);

export const nbSearchProbeRequestSchema = /* @__PURE__ */ z.object({
  instance_id: z.string().trim().min(1).max(256).optional(),
  provider_id: z.string().trim().min(1).max(128).optional(),
  base_url: httpUrlSchema.nullable().optional(),
  search_base_url: httpUrlSchema.nullable().optional(),
  fetch_base_url: httpUrlSchema.nullable().optional(),
  auth_mode: nbSearchProviderAuthModeSchema.nullable().optional(),
  search_auth_mode: nbSearchProviderAuthModeSchema.nullable().optional(),
  fetch_auth_mode: nbSearchProviderAuthModeSchema.nullable().optional(),
  credential_slot_id: z.string().trim().min(1).max(256).optional(),
  inline_api_key: z.string().trim().min(1).max(8192).nullable().optional(),
  options: z.record(z.string(), z.unknown()).nullable().optional(),
  operation: z.enum(['search', 'fetch']).optional(),
  query: z.string().trim().min(1).max(512).optional(),
  url: httpUrlSchema.optional(),
  timeout_ms: z.number().int().min(500).max(30_000).optional(),
}).strict().refine(
  (value) => value.instance_id !== undefined || value.provider_id !== undefined,
  'Either instance_id or provider_id is required.',
);
export type NbSearchProbeRequest = z.infer<typeof nbSearchProbeRequestSchema>;

export const nbSearchProbeResultSchema = /* @__PURE__ */ z.object({
  ok: z.boolean(),
  operation: z.enum(['search', 'fetch']),
  provider_id: z.string(),
  latency_ms: z.number().int().min(0),
  status: z.enum(['succeeded', 'partial', 'failed']),
  result_count: z.number().int().min(0).optional(),
  preview: z.string().max(500).optional(),
  error_code: z.string().optional(),
  message: z.string().max(1000).optional(),
}).strict();
export type NbSearchProbeResult = z.infer<typeof nbSearchProbeResultSchema>;

const providerInstancePatchSchema = /* @__PURE__ */ z
  .object({
    provider_id: z.string().trim().min(1).max(128).optional(),
    enabled: z.boolean().optional(),
    credential_slot_id: z.string().trim().min(1).max(256).nullable().optional(),
    base_url: z.string().url().nullable().optional(),
    search_base_url: z.string().url().nullable().optional(),
    fetch_base_url: z.string().url().nullable().optional(),
    auth_mode: nbSearchProviderAuthModeSchema.nullable().optional(),
    search_auth_mode: nbSearchProviderAuthModeSchema.nullable().optional(),
    fetch_auth_mode: nbSearchProviderAuthModeSchema.nullable().optional(),
    key_strategy: z.enum(['round-robin', 'priority']).nullable().optional(),
    balance_ttl_ms: z.number().int().min(60_000).max(86_400_000).nullable().optional(),
    options: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .strict();

const credentialSlotSchema = /* @__PURE__ */ z
  .object({
    provider_id: z.string().trim().min(1).max(128),
    env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
  })
  .strict();

const laneConfigSchema = /* @__PURE__ */ z
  .object({
    provider_instance_id: z.string().trim().min(1).max(256),
    operation_id: z.string().trim().min(1).max(128),
    latency: latencySchema,
    cost: costSchema,
    evidence_groups: z.array(z.string().trim().min(1).max(128)).min(1).max(32).optional(),
  })
  .strict();

const fetchChainConfigSchema = /* @__PURE__ */ z
  .object({
    input_kind: fetchInputKindSchema,
    representation: fetchRepresentationSchema.optional(),
    pipelines: z.array(z.string().trim().min(1).max(256)).min(1),
  })
  .strict();

const presetConfigSchema = /* @__PURE__ */ z
  .object({ lanes: z.array(z.string().trim().min(1).max(256)).min(1) })
  .strict();

const fileScopeSchema = /* @__PURE__ */ z
  .object({
    id: z.string().trim().min(1).max(256),
    root: z.string().trim().min(1),
    media_types: z.array(z.string().trim().min(1).max(256)).min(1).optional(),
  })
  .strict();

export const nbSearchConfigurationViewSchema = /* @__PURE__ */ z.object({
  lanes: z.record(z.string(), laneConfigSchema),
  presets: z.record(z.string(), presetConfigSchema),
  provider_instance_ids: z.array(z.string()),
  default_search_lane: z.string().optional(),
  default_search_lane_fallbacks: z.array(z.string()).optional(),
  fetch_chains: z.array(fetchChainConfigSchema),
  routing: fetchRoutingConfigSchema.optional(),
  file_scopes: z.array(fileScopeSchema),
});
export type NbSearchConfigurationView = z.infer<typeof nbSearchConfigurationViewSchema>;

const qualityPatchSchema = /* @__PURE__ */ z
  .object({
    min_content_chars: z.number().int().min(0).max(10_000_000).optional(),
    blocked_markers: z.array(z.string().min(1).max(256)).max(64).optional(),
  })
  .strict();

const fetchExecutionPatchSchema = /* @__PURE__ */ z
  .object({
    max_source_bytes: z.number().int().min(1).max(64 * 1024 * 1024).optional(),
    max_response_bytes: z.number().int().min(1024).max(64 * 1024 * 1024).optional(),
    max_content_chars: z.number().int().min(256).max(10_000_000).optional(),
    max_redirects: z.number().int().min(0).max(20).optional(),
    quality: qualityPatchSchema.nullable().optional(),
  })
  .strict();

const executionPatchSchema = /* @__PURE__ */ z
  .object({
    max_provider_calls: z.number().int().min(1).max(1024).optional(),
    max_concurrency: z.number().int().min(1).max(128).optional(),
    retry_count: z.number().int().min(0).max(9).optional(),
    search_timeout_ms: z.number().int().min(100).max(3_600_000).optional(),
    fetch_timeout_ms: z.number().int().min(100).max(120_000).optional(),
    max_inline_bytes: z.number().int().min(1024).max(16 * 1024 * 1024).optional(),
    fetch: fetchExecutionPatchSchema.nullable().optional(),
  })
  .strict();

export const nbSearchConfigPatchSchema = /* @__PURE__ */ z
  .object({
    schema_version: z.literal('4').nullable().optional(),
    home: z.string().trim().min(1).nullable().optional(),
    jobs_root: z.string().trim().min(1).nullable().optional(),
    retention_hours: z.number().positive().max(24 * 3650).nullable().optional(),
    log_level: z.enum(['error', 'warn', 'info', 'debug']).nullable().optional(),
    provider_instances: z
      .record(z.string().min(1), providerInstancePatchSchema.nullable())
      .nullable()
      .optional(),
    credential_slots: z
      .record(z.string().min(1), credentialSlotSchema.nullable())
      .nullable()
      .optional(),
    lanes: z.record(z.string().min(1), laneConfigSchema.nullable()).nullable().optional(),
    defaults: z
      .object({
        search_lane: z.string().min(1).nullable().optional(),
        search_lane_fallbacks: z.array(z.string().trim().min(1).max(256)).min(1).max(32).nullable().optional(),
        fetch_chain: z.array(fetchChainConfigSchema).min(1).nullable().optional(),
      })
      .strict()
      .nullable()
      .optional(),
    presets: z.record(z.string().min(1), presetConfigSchema.nullable()).nullable().optional(),
    fetch: z
      .object({ file_scopes: z.array(fileScopeSchema).max(64).nullable().optional(), routing: fetchRoutingConfigSchema.nullable().optional() })
      .strict()
      .nullable()
      .optional(),
    execution: executionPatchSchema.nullable().optional(),
  })
  .strict();

export type NbSearchConfigPatch = z.infer<typeof nbSearchConfigPatchSchema>;

const capabilityIssueSchema = /* @__PURE__ */ z
  .object({
    code: z.string(),
    execution: executionModeSchema.optional(),
  })
  .passthrough();

const queryOutputSchema = /* @__PURE__ */ z.discriminatedUnion('channel', [
  z.object({ channel: z.literal('results'), schema_id: z.literal('nb-search.results@1') }),
  z.object({ channel: z.literal('typed'), schema_id: z.string().min(1) }),
]);

const providerDescriptorSchema = /* @__PURE__ */ z
  .object({
    provider_id: z.string(),
    adapter_version: z.string(),
    query_operations: z.array(
      z.object({
        operation_id: z.string(),
        output: queryOutputSchema,
        built_in_async: z.boolean(),
      }),
    ),
    fetch_operations: z.array(z.object({ operation_id: z.string() }).passthrough()),
    activation: z.object({
      credential: z.enum(['required', 'none']),
      endpoint: z.enum(['required', 'optional', 'none']),
    }),
    option_keys: z.array(z.string()),
  })
  .passthrough();

const providerInstanceCapabilitySchema = /* @__PURE__ */ z
  .object({
    id: z.string(),
    provider_id: z.string(),
    enabled: z.boolean(),
    availability: z.enum(['ready', 'unavailable']),
    issues: z.array(capabilityIssueSchema),
    credential: z
      .object({
        requirement: z.enum(['required', 'none', 'unknown']),
        configured: z.boolean(),
        slot_id: z.string().optional(),
      })
      .passthrough(),
    endpoint: z
      .object({
        requirement: z.enum(['required', 'optional', 'none', 'unknown']),
        configured: z.boolean(),
      })
      .passthrough(),
  })
  .passthrough();

const searchLaneCapabilitySchema = /* @__PURE__ */ z
  .object({
    id: z.string(),
    output: queryOutputSchema,
    execution_modes: z.array(executionModeSchema),
    availability: z.enum(['ready', 'unavailable']),
    issues: z.array(capabilityIssueSchema),
    latency: latencySchema,
    cost: costSchema,
  })
  .passthrough();

const searchPresetCapabilitySchema = /* @__PURE__ */ z
  .object({
    name: z.string(),
    lanes: z.array(z.string()),
    execution_modes: z.array(executionModeSchema),
    availability: z.enum(['ready', 'unavailable']),
    issues: z.array(capabilityIssueSchema),
  })
  .passthrough();

const fetchPipelineCapabilitySchema = /* @__PURE__ */ z
  .object({
    id: z.string(),
    input_kinds: z.array(fetchInputKindSchema),
    media_types: z.array(z.string()),
    representations: z.array(fetchRepresentationSchema),
    execution_modes: z.array(executionModeSchema),
    egress: z.enum(['none', 'url', 'content']),
    stages: z.array(
      z.object({
        id: z.string(),
        role: z.enum(['acquire', 'extract', 'convert', 'reader']),
      }),
    ),
    availability: z.enum(['ready', 'unavailable']),
    issues: z.array(capabilityIssueSchema),
    latency: latencySchema,
    cost: costSchema,
  })
  .passthrough();

export const nbSearchCapabilitiesSchema = /* @__PURE__ */ z
  .object({
    config_source: nbSearchConfigSourceStatusSchema.optional(),
    configuration: nbSearchConfigurationViewSchema.optional(),
    inherited_configuration: nbSearchConfigurationViewSchema.optional(),
    warnings: z.array(nbSearchConfigWarningSchema).optional(),
    schema_version: z.literal('3.0'),
    revision: z.string(),
    providers: z
      .object({
        descriptors: z.array(providerDescriptorSchema),
        instances: z.array(providerInstanceCapabilitySchema),
        metadata: z.array(nbSearchProviderMetadataSchema).optional(),
      })
      .passthrough(),
    search: z
      .object({
        default_lane: z.string().optional(),
        lanes: z.array(searchLaneCapabilitySchema),
        presets: z.array(searchPresetCapabilitySchema),
        limits: z.object({
          max_queries: z.number().int(),
          max_results: z.number().int(),
          max_timeout_ms: z.number().int(),
          max_inline_bytes: z.number().int(),
        }),
      })
      .passthrough(),
    fetch: z
      .object({
        default_representation: z.literal('markdown'),
        inputs: z.array(z.object({ kind: fetchInputKindSchema, enabled: z.boolean() }).passthrough()),
        chains: z.array(fetchChainConfigSchema),
        pipelines: z.array(fetchPipelineCapabilitySchema),
        routing: fetchRoutingCapabilitySchema.optional(),
        limits: z.object({
          max_source_bytes: z.number().int(),
          max_response_bytes: z.number().int(),
          max_content_chars: z.number().int(),
          max_redirects: z.number().int(),
          max_timeout_ms: z.number().int(),
          max_inline_bytes: z.number().int(),
        }),
      })
      .passthrough(),
    jobs: z
      .object({
        result_ttl_seconds: z.number().int(),
        cancel_supported: z.literal(true),
      })
      .passthrough(),
  })
  .passthrough();

export type NbSearchCapabilities = z.infer<typeof nbSearchCapabilitiesSchema>;

export const nbSearchReadinessSchema = /* @__PURE__ */ z.object({
  configured: z.boolean(),
  available: z.boolean(),
  selection: z.string().optional(),
  issues: z.array(z.string()),
});

export const nbSearchTestStatusSchema = /* @__PURE__ */ z.object({
  revision: z.string(),
  search: nbSearchReadinessSchema,
  fetch: nbSearchReadinessSchema,
});

export type NbSearchTestStatus = z.infer<typeof nbSearchTestStatusSchema>;

export interface NbSearchProviderOptionDescriptor {
  readonly provider_id: string;
  readonly option_keys: readonly string[];
}

export interface UnknownNbSearchProviderOption {
  readonly provider_instance_id: string;
  readonly provider_id?: string;
  readonly option_key?: string;
}

export interface NbSearchProviderOptionsConfig {
  readonly provider_instances?: Readonly<Record<string, {
    readonly provider_id?: string;
    readonly options?: Readonly<Record<string, unknown>> | null;
  } | null>> | null;
}

export function findUnknownNbSearchProviderOptions(
  config: NbSearchProviderOptionsConfig,
  descriptors: readonly NbSearchProviderOptionDescriptor[],
): UnknownNbSearchProviderOption[] {
  const allowedByProvider = new Map(
    descriptors.map((descriptor) => [descriptor.provider_id, new Set(descriptor.option_keys)]),
  );
  const issues: UnknownNbSearchProviderOption[] = [];
  for (const [instanceId, instance] of Object.entries(config.provider_instances ?? {})) {
    if (instance === null) continue;
    const inferredProviderId = instanceId.endsWith('.default')
      ? instanceId.slice(0, -'.default'.length)
      : undefined;
    const providerId = instance.provider_id ?? inferredProviderId;
    const allowed = providerId === undefined ? undefined : allowedByProvider.get(providerId);
    if (allowed === undefined) {
      issues.push({ provider_instance_id: instanceId, provider_id: providerId });
      continue;
    }
    if (instance.options === null || instance.options === undefined) continue;
    for (const optionKey of Object.keys(instance.options)) {
      if (!allowed.has(optionKey)) {
        issues.push({
          provider_instance_id: instanceId,
          provider_id: providerId,
          option_key: optionKey,
        });
      }
    }
  }
  return issues;
}
