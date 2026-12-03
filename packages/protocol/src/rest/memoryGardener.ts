import { z } from 'zod';

const memoryOwnerScopeRefSchema = /* @__PURE__ */ z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('global') }),
  z.object({ kind: z.literal('workspace'), workspaceId: z.string().min(1) }),
  z.object({ kind: z.literal('persona'), personaId: z.string().min(1) }),
  z.object({ kind: z.literal('persona_workspace'), workspaceId: z.string().min(1), personaId: z.string().min(1) }),
]);

const memoryGardenerBasisSchema = /* @__PURE__ */ z
  .object({
    kind: z.enum(['human', 'observed', 'derived', 'unknown']),
    note: z.string().min(1).max(500),
    refs: z.array(z.string().min(1).max(500)).max(8).optional(),
  })
  .strict();

const memoryGardenerValiditySchema = /* @__PURE__ */ z
  .object({
    check: z.string().min(1).max(300),
    until: z.string().datetime({ offset: true }).optional(),
  })
  .strict();

const memoryEntryIdSchema = /* @__PURE__ */ z.string().regex(/^m_[a-zA-Z0-9_]+$/);

const memoryGardenerExcludePathsSchema = /* @__PURE__ */ z
  .array(z.string().trim().min(1).max(1000))
  .max(64);

export const memoryGardenerConfigSchema = /* @__PURE__ */ z
  .object({
    enabled: z.boolean().default(false),
    interval_hours: z.number().int().min(1).max(720).default(168),
    exclude_paths: memoryGardenerExcludePathsSchema.optional(),
  })
  .strict();

export const memoryGardenerPatchSchema = /* @__PURE__ */ z
  .object({
    enabled: z.boolean().optional(),
    interval_hours: z.number().int().min(1).max(720).optional(),
    exclude_paths: memoryGardenerExcludePathsSchema.nullable().optional(),
  })
  .strict();

export const memoryGardenerFindingKindSchema = /* @__PURE__ */ z.enum([
  'expired_until',
  'broken_local_ref',
  'agents_md_echo',
  'lexical_cluster',
  'suspicious_host_binding',
  'scope_soft_cap',
  'cross_scope_duplicate_title',
]);

export const memoryGardenerProposalActionSchema = /* @__PURE__ */ z.enum([
  'prune',
  'dedup-merge',
  'metadata-fix',
]);

export const memoryGardenerEvidenceSchema = /* @__PURE__ */ z
  .object({
    kind: z.enum([
      'timestamp',
      'path',
      'agents_md',
      'lexical',
      'host_signal',
      'scope_count',
      'duplicate_title',
      'unverified',
    ]),
    summary: z.string().min(1).max(500),
    locator: z.string().min(1).max(1000).optional(),
    score: z.number().min(0).max(1).optional(),
  })
  .strict();

export const memoryGardenerMetadataFixSchema = /* @__PURE__ */ z
  .object({
    applicability: z.enum(['portable', 'machine-local']).optional(),
    validity: memoryGardenerValiditySchema.nullable().optional(),
    basis: memoryGardenerBasisSchema.optional(),
  })
  .strict();

export const memoryGardenerSuggestedProposalSchema = /* @__PURE__ */ z
  .object({
    action: memoryGardenerProposalActionSchema,
    survivor_id: memoryEntryIdSchema.optional(),
    survivor_revision: z.string().min(1).optional(),
    metadata_patch: memoryGardenerMetadataFixSchema.optional(),
    reason: z.string().min(1).max(500),
  })
  .strict();

export const memoryGardenerFindingSchema = /* @__PURE__ */ z
  .object({
    id: z.string().min(1),
    kind: memoryGardenerFindingKindSchema,
    severity: z.enum(['info', 'warning', 'high']),
    scope: memoryOwnerScopeRefSchema,
    target_id: memoryEntryIdSchema.optional(),
    target_title: z.string().optional(),
    target_revision: z.string().optional(),
    target_basis_kind: z.enum(['human', 'observed', 'derived', 'unknown']).optional(),
    related_ids: z.array(memoryEntryIdSchema).default([]),
    summary: z.string().min(1).max(500),
    evidence: z.array(memoryGardenerEvidenceSchema),
    evidence_hash: z.string().min(1),
    frozen: z.boolean().default(false),
    frozen_reason: z.enum(['pinned', 'user_written', 'dismissed']).optional(),
    suggested_proposal: memoryGardenerSuggestedProposalSchema.optional(),
  })
  .strict();

export const memoryGardenerScanRequestSchema = /* @__PURE__ */ z
  .object({
    scopes: z.array(memoryOwnerScopeRefSchema).min(1).max(32).optional(),
    workspace_id: z.string().min(1).optional(),
    persona_id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).optional(),
    soft_caps: z
      .object({
        global: z.number().int().min(1).max(300).optional(),
        workspace: z.number().int().min(1).max(300).optional(),
        persona: z.number().int().min(1).max(300).optional(),
        persona_workspace: z.number().int().min(1).max(300).optional(),
      })
      .strict()
      .optional(),
    exclude_paths: memoryGardenerExcludePathsSchema.optional(),
  })
  .strict();

export const memoryGardenerScopeSummarySchema = /* @__PURE__ */ z
  .object({
    scope: memoryOwnerScopeRefSchema,
    active_count: z.number().int().nonnegative(),
    soft_cap: z.number().int().positive(),
    over_soft_cap: z.boolean(),
    frozen_count: z.number().int().nonnegative(),
  })
  .strict();

export const memoryGardenerScanResponseSchema = /* @__PURE__ */ z
  .object({
    generation: z.string(),
    scanned_at: z.string(),
    host_id: z.string(),
    scopes: z.array(memoryGardenerScopeSummarySchema),
    findings: z.array(memoryGardenerFindingSchema),
    unverified_refs: z.array(
      z
        .object({
          scope: memoryOwnerScopeRefSchema,
          entry_id: z.string(),
          ref: z.string(),
          reason: z.string(),
        })
        .strict(),
    ),
    summary: z
      .object({
        total_active: z.number().int().nonnegative(),
        total_findings: z.number().int().nonnegative(),
        proposable_findings: z.number().int().nonnegative(),
        by_kind: z.record(z.string(), z.number().int().nonnegative()),
      })
      .strict(),
  })
  .strict();

export const memoryGardenerProposalItemSchema = /* @__PURE__ */ z
  .object({
    finding_id: z.string().min(1).optional(),
    action: memoryGardenerProposalActionSchema,
    scope: memoryOwnerScopeRefSchema,
    target_id: memoryEntryIdSchema,
    expected_revision: z.string().min(1),
    evidence_hash: z.string().min(1).optional(),
    survivor_id: memoryEntryIdSchema.optional(),
    survivor_revision: z.string().min(1).optional(),
    metadata_patch: memoryGardenerMetadataFixSchema.optional(),
    reason: z.string().trim().min(1).max(500),
  })
  .strict();

export const memoryGardenerProposeRequestSchema = /* @__PURE__ */ z
  .object({
    proposals: z.array(memoryGardenerProposalItemSchema).min(1).max(50),
    protect_human_basis: z.boolean().optional(),
    protect_persona_scope: z.boolean().optional(),
  })
  .strict();

export const memoryGardenerProposalOutcomeSchema = /* @__PURE__ */ z
  .object({
    finding_id: z.string().optional(),
    action: memoryGardenerProposalActionSchema,
    scope: memoryOwnerScopeRefSchema,
    target_id: z.string(),
    status: z.enum(['proposed', 'skipped', 'rejected']),
    proposal_id: z.string().optional(),
    proposal_revision: z.string().optional(),
    operation_id: z.string().nullable().optional(),
    reason: z.string().optional(),
    code: z.string().optional(),
  })
  .strict();

export const memoryGardenerProposeResponseSchema = /* @__PURE__ */ z
  .object({
    submitted_at: z.string(),
    proposed: z.number().int().nonnegative(),
    skipped: z.number().int().nonnegative(),
    rejected: z.number().int().nonnegative(),
    results: z.array(memoryGardenerProposalOutcomeSchema),
  })
  .strict();

export type MemoryGardenerConfig = z.infer<typeof memoryGardenerConfigSchema>;
export type MemoryGardenerPatch = z.infer<typeof memoryGardenerPatchSchema>;
export type MemoryGardenerFindingKind = z.infer<typeof memoryGardenerFindingKindSchema>;
export type MemoryGardenerProposalAction = z.infer<typeof memoryGardenerProposalActionSchema>;
export type MemoryGardenerEvidence = z.infer<typeof memoryGardenerEvidenceSchema>;
export type MemoryGardenerMetadataFix = z.infer<typeof memoryGardenerMetadataFixSchema>;
export type MemoryGardenerSuggestedProposal = z.infer<typeof memoryGardenerSuggestedProposalSchema>;
export type MemoryGardenerFinding = z.infer<typeof memoryGardenerFindingSchema>;
export type MemoryGardenerScanRequest = z.infer<typeof memoryGardenerScanRequestSchema>;
export type MemoryGardenerScopeSummary = z.infer<typeof memoryGardenerScopeSummarySchema>;
export type MemoryGardenerScanResponse = z.infer<typeof memoryGardenerScanResponseSchema>;
export type MemoryGardenerProposalItem = z.infer<typeof memoryGardenerProposalItemSchema>;
export type MemoryGardenerProposeRequest = z.infer<typeof memoryGardenerProposeRequestSchema>;
export type MemoryGardenerProposalOutcome = z.infer<typeof memoryGardenerProposalOutcomeSchema>;
export type MemoryGardenerProposeResponse = z.infer<typeof memoryGardenerProposeResponseSchema>;
