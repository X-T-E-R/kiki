import { z } from 'zod';

export const usageGranularitySchema = /* @__PURE__ */ z.enum(['hour', 'day', 'week', 'month', 'session', 'five_hour']);
export const usageSortBySchema = /* @__PURE__ */ z.enum(['tokens', 'cost']);
export const usageRangePresetSchema = /* @__PURE__ */ z.enum([
  'today',
  'last_7_days',
  'this_week',
  'this_month',
  'all',
  'custom',
]);
export const usageDimensionSchema = /* @__PURE__ */ z.enum(['agent', 'model', 'project', 'session', 'provider', 'profile']);

const repeatedStringSchema = /* @__PURE__ */ z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional();

export const usageQuerySchema = /* @__PURE__ */ z
  .object({
    granularity: usageGranularitySchema.optional(),
    sort_by: usageSortBySchema.optional(),
    range: usageRangePresetSchema.optional(),
    dimension: usageDimensionSchema.optional(),
    model: repeatedStringSchema,
    provider: repeatedStringSchema,
    profile: repeatedStringSchema,
    'agent.id': repeatedStringSchema,
    'workspace.id': repeatedStringSchema,
    include_archived: z.enum(['true', 'false']).optional(),
    start_at: z.coerce.number().int().nonnegative().optional(),
    end_at: z.coerce.number().int().nonnegative().optional(),
    timezone_offset_minutes: z.coerce.number().int().min(-840).max(840).optional(),
    page_size: z.coerce.number().int().min(1).max(100).optional(),
    page_token: z.string().min(1).optional(),
  })
  .superRefine((value, ctx) => {
    const range = value.range ?? 'all';
    if (range === 'custom') {
      if (value.start_at === undefined) {
        ctx.addIssue({ code: 'custom', path: ['start_at'], message: 'start_at is required for custom range' });
      }
      if (value.end_at === undefined) {
        ctx.addIssue({ code: 'custom', path: ['end_at'], message: 'end_at is required for custom range' });
      }
      if (
        value.start_at !== undefined &&
        value.end_at !== undefined &&
        value.start_at >= value.end_at
      ) {
        ctx.addIssue({ code: 'custom', path: ['end_at'], message: 'end_at must be greater than start_at' });
      }
    } else if (value.start_at !== undefined || value.end_at !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['range'],
        message: 'start_at and end_at are only available with range=custom',
      });
    }
  });

export const usageTokensSchema = /* @__PURE__ */ z.object({
  input_other: z.number().nonnegative(),
  output: z.number().nonnegative(),
  input_cache_read: z.number().nonnegative(),
  input_cache_creation: z.number().nonnegative(),
});

export const usageAggregateSchema = /* @__PURE__ */ z.object({
  tokens: usageTokensSchema,
  tokens_unknown: z.boolean().optional().describe('Some records lack token accounting or zero-record provenance; numeric tokens remain the recorded subtotal, not an inferred total.'),
  cost_usd_estimated: z.number().nonnegative(),
  cost_unknown: z.boolean(),
});

export const usageAccountingSnapshotSchema = /* @__PURE__ */ usageAggregateSchema.extend({
  version: z.literal(2),
  subject: z.object({ session_id: z.string(), agent_id: z.string().optional(), scope: z.enum(['self', 'descendants', 'session']) }),
  source_revision: z.string().optional(),
  covered_at: z.number().nonnegative(),
  complete: z.boolean(),
  freshness: z.enum(['current', 'stale', 'unverified']).optional(),
});

export type UsageAccountingSnapshot = z.infer<typeof usageAccountingSnapshotSchema>;

export const usageGroupSchema = /* @__PURE__ */ usageAggregateSchema.extend({
  key: z.string(),
  provider: z.string().nullable(),
  model_alias: z.string().nullable(),
  agent_id: z.string().nullable(),
  parent_agent_id: z.string().nullable(),
  profile_name: z.string().nullable(),
});

export const usageTrendBucketSchema = /* @__PURE__ */ z.object({
  key: z.string(),
  start_at: z.number().int().nonnegative(),
  end_at: z.number().int().nonnegative(),
  turn_count: z.number().int().nonnegative().optional(),
  request_count: z.number().int().nonnegative().optional(),
  groups: z.array(usageGroupSchema),
  drilldown: z.object({
    sessions: z.array(
      z.object({
        session_id: z.string(),
        turn_ids: z.array(z.number().int().nonnegative()),
        turn_count: z.number().int().nonnegative(),
        unknown_turn_records: z.number().int().nonnegative(),
        turn_ids_truncated: z.boolean(),
      }),
    ),
    sessions_truncated: z.boolean(),
  }),
});

export const usageSessionItemSchema = /* @__PURE__ */ z.object({
  id: z.string(),
  workspace_id: z.string(),
  title: z.string().nullable(),
  created_at: z.number().int().nonnegative(),
  updated_at: z.number().int().nonnegative(),
  archived: z.boolean(),
  deleted: z.boolean(),
  usage: usageAggregateSchema,
  primary_model: z.string().nullable().optional(),
  profile_names: z.array(z.string()).optional(),
  unknown_price_models: z.array(z.string()),
});

export const usageResponseSchema = /* @__PURE__ */ z.object({
  query: z.object({
    granularity: usageGranularitySchema,
    sort_by: usageSortBySchema.optional(),
    range: z.object({
      preset: usageRangePresetSchema,
      start_at: z.number().int().nonnegative().nullable(),
      end_at: z.number().int().nonnegative().nullable(),
      defaulted_to_all_history: z.boolean(),
    }),
    dimension: usageDimensionSchema,
    models: z.array(z.string()),
    providers: z.array(z.string()),
    profiles: z.array(z.string()).optional(),
    agent_ids: z.array(z.string()),
    workspace_ids: z.array(z.string()),
    include_archived: z.boolean(),
    timezone_offset_minutes: z.number().int(),
  }),
  summary: usageAggregateSchema.extend({
    session_count: z.number().int().nonnegative(),
    turn_count: z.number().int().nonnegative().optional(),
    request_count: z.number().int().nonnegative().optional(),
  }),
  trend: z.array(usageTrendBucketSchema),
  sessions: z.object({
    items: z.array(usageSessionItemSchema),
    total: z.number().int().nonnegative(),
    has_more: z.boolean(),
    next_page_token: z.string().nullable(),
  }),
  reliability: z.object({
    complete: z.boolean(),
    usage_coverage: z.object({
      known_records: z.number().int().nonnegative(),
      missing_records: z.number().int().nonnegative(),
      legacy_zero_records: z.number().int().nonnegative().describe('Unmarked historical zero records whose provenance is unknown; not classified as confirmed missing usage.'),
    }).optional(),
    coverage: z.object({
      earliest_at: z.number().int().nonnegative().nullable(),
      latest_at: z.number().int().nonnegative().nullable(),
    }),
    import_progress: z.object({
      verified_sources: z.number().int().nonnegative(),
      total_sources: z.number().int().nonnegative(),
      read_bytes: z.number().int().nonnegative(),
      total_bytes: z.number().int().nonnegative(),
    }).optional(),
    scanned_sessions: z.number().int().nonnegative(),
    incomplete_sessions: z.number().int().nonnegative(),
    unknown_price_models: z.array(z.string()),
    includes_deleted_sessions: z.boolean(),
    incomplete_reason: z.enum(['session_cap', 'record_budget', 'deadline']).nullable(),
  }),
});

export type UsageSortBy = z.infer<typeof usageSortBySchema>;
export type UsageQuery = z.infer<typeof usageQuerySchema>;
export type UsageResponse = z.infer<typeof usageResponseSchema>;
export type UsageAggregateWire = z.infer<typeof usageAggregateSchema>;

export const modelPriceOverrideSchema = /* @__PURE__ */ z.object({
  input_cost_per_token: z.number().finite().nonnegative(),
  output_cost_per_token: z.number().finite().nonnegative(),
  cache_read_input_token_cost: z.number().finite().nonnegative().optional(),
  cache_creation_input_token_cost: z.number().finite().nonnegative().optional(),
  currency: z.string().regex(/^[A-Z]{3}$/),
}).strict();

export const usagePricingQuerySchema = /* @__PURE__ */ z.object({
  model: z.union([z.string().trim().min(1), z.array(z.string().trim().min(1)).max(500)]).optional(),
});

export const usagePricingUpdateSchema = /* @__PURE__ */ z.object({
  overrides: z.record(z.string().trim().min(1).max(512), modelPriceOverrideSchema.nullable()),
}).strict();

export const usagePricingResponseSchema = /* @__PURE__ */ z.object({
  items: z.array(z.object({
    model: z.string(),
    pricing_model: z.string().nullable(),
    matched_key: z.string().nullable(),
    source: z.enum(['override', 'litellm-cache', 'vendored', 'unknown']),
    prices: modelPriceOverrideSchema.nullable(),
  })),
  overrides: z.record(z.string(), modelPriceOverrideSchema),
});

export type ModelPriceOverride = z.infer<typeof modelPriceOverrideSchema>;
export type UsagePricingQuery = z.infer<typeof usagePricingQuerySchema>;
export type UsagePricingUpdate = z.infer<typeof usagePricingUpdateSchema>;
export type UsagePricingResponse = z.infer<typeof usagePricingResponseSchema>;

export const usageRescanStatusSchema = /* @__PURE__ */ z.object({
  state: z.enum(['idle', 'running', 'completed', 'failed']),
  scanned_sessions: z.number().int().nonnegative(),
  total_sessions: z.number().int().nonnegative(),
  scanned_records: z.number().int().nonnegative(),
  started_at: z.number().nonnegative().nullable(),
  finished_at: z.number().nonnegative().nullable(),
  error: z.string().nullable(),
});

export type UsageRescanStatus = z.infer<typeof usageRescanStatusSchema>;

export const usageImportSourceIdSchema = /* @__PURE__ */ z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,62}$/)
  .refine((value) => value !== 'peers', { message: 'peers is a reserved usage import source id' });

export const usageImportSourceSummarySchema = /* @__PURE__ */ z.object({
  source_id: usageImportSourceIdSchema,
  label: z.string(),
  host_id: z.string().optional(),
  exported_at: z.number().int().nonnegative(),
  imported_at: z.number().int().nonnegative().nullable(),
  session_count: z.number().int().nonnegative(),
  record_count: z.number().int().nonnegative(),
  total_tokens: z.number().int().nonnegative(),
  earliest_at: z.number().int().nonnegative().nullable(),
  latest_at: z.number().int().nonnegative().nullable(),
  ledger_bytes: z.number().int().nonnegative(),
}).strict();

export const usageImportListResponseSchema = /* @__PURE__ */ z.object({
  sources: z.array(usageImportSourceSummarySchema),
}).strict();

const usageImportBooleanQuerySchema = /* @__PURE__ */ z.preprocess(
  (value) => (typeof value === 'string' ? value !== 'false' : value),
  z.boolean(),
);

export const usageImportExportQuerySchema = /* @__PURE__ */ z.object({
  source_id: usageImportSourceIdSchema.optional(),
  label: z.string().trim().min(1).max(80).optional(),
  start_at: z.coerce.number().int().nonnegative().optional(),
  end_at: z.coerce.number().int().nonnegative().optional(),
  workspace_ids: z.array(z.string().trim().min(1).max(512)).min(1).max(1000).optional(),
  session_ids: z.array(z.string().trim().min(1).max(512)).min(1).max(1000).optional(),
  target_workspace_label: z.string().trim().min(1).max(200).optional(),
  anonymize_workspaces: usageImportBooleanQuerySchema.optional(),
}).strict().superRefine((value, ctx) => {
  if (value.start_at !== undefined && value.end_at !== undefined && value.start_at >= value.end_at) {
    ctx.addIssue({ code: 'custom', path: ['end_at'], message: 'end_at must be greater than start_at' });
  }
});

export const usageImportBundleSchema = /* @__PURE__ */ z.object({
  version: z.literal(1),
  source_id: usageImportSourceIdSchema,
  label: z.string().trim().min(1).max(80),
  host_id: z.string().min(1).max(255).optional(),
  exported_at: z.number().int().nonnegative(),
  session_count: z.number().int().nonnegative(),
  record_count: z.number().int().nonnegative(),
  total_tokens: z.number().int().nonnegative(),
  earliest_at: z.number().int().nonnegative().nullable(),
  latest_at: z.number().int().nonnegative().nullable(),
  pricing_overrides: z.record(z.string().trim().min(1).max(512), modelPriceOverrideSchema),
  ledger_gzip_base64: z.string().min(1),
}).strict();

export const usageImportPeerTransferSchema = usageImportExportQuerySchema;

export type UsageImportSourceSummary = z.infer<typeof usageImportSourceSummarySchema>;
export type UsageImportExportQuery = z.infer<typeof usageImportExportQuerySchema>;
export type UsageImportBundle = z.infer<typeof usageImportBundleSchema>;
export type UsageImportPeerTransfer = z.infer<typeof usageImportPeerTransferSchema>;
