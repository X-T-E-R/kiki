import { usageImportSourceIdSchema } from '@kiki/protocol';
import { z } from 'zod';

import { usageFactTotalsSchema } from '#/agent/usage/usageFact';
import { Error2, ErrorCodes } from '#/errors';
import { StorageError, StorageErrors } from '#/persistence/interface/storage';
import { IMPORTED_USAGE_SESSION_ID_PREFIX, RETAINED_USAGE_VERSION, type ImportedUsageLedgerWrite } from './retainedUsage';

const count = z.int().nonnegative();
const safeId = z.string().min(1).regex(/^[^\0]+$/);

export const tokenUsageSchema = z.object({
  inputOther: z.number().finite().nonnegative(),
  output: z.number().finite().nonnegative(),
  inputCacheRead: z.number().finite().nonnegative(),
  inputCacheCreation: z.number().finite().nonnegative(),
});

export const sessionUsageSummarySchema = z.object({
  total: tokenUsageSchema,
  byModel: z.record(z.string(), tokenUsageSchema).optional(),
  wireComplete: z.literal(true).optional(),
  accounting: usageFactTotalsSchema.optional(),
});

export const retainedUsageRecordSchema = z.object({
  time: z.number().finite().nonnegative(),
  model: z.string(),
  usage: tokenUsageSchema,
  usageScope: z.enum(['session', 'turn']).optional(),
  turnId: z.number().int().nonnegative().optional(),
  agentId: z.string().optional(),
  parentAgentId: z.string().optional(),
  provider: z.string().optional(),
  modelAlias: z.string().optional(),
  profileName: z.string().optional(),
  executorId: z.string().optional(),
  usageKnown: z.boolean().optional(),
});

export const retainedDeletedSessionUsageHeaderSchema = z.object({
  version: z.literal(RETAINED_USAGE_VERSION),
  id: z.string(),
  workspaceId: z.string(),
});

export const retainedDeletedSessionUsageMetaSchema = z.object({
  cwd: z.string().optional(),
  title: z.string().optional(),
  lastPrompt: z.string().optional(),
  createdAt: z.number().finite().nonnegative(),
  updatedAt: z.number().finite().nonnegative(),
  archived: z.boolean(),
  archivedAt: z.number().finite().nonnegative().optional(),
  custom: z.record(z.string(), z.unknown()).optional(),
  lastTurnReason: z.enum(['completed', 'cancelled', 'failed']).optional(),
  usage: sessionUsageSummarySchema.optional(),
  deleted: z.literal(true),
  deletedAt: z.number().finite().nonnegative(),
  complete: z.boolean(),
});

export const retainedUsageLedgerStartSchema = retainedDeletedSessionUsageHeaderSchema.extend({
  kind: z.literal('session'),
  recordCount: z.number().int().nonnegative(),
});

export const retainedUsageLedgerMetaSchema = retainedDeletedSessionUsageMetaSchema.extend({
  kind: z.literal('meta'),
});

export const retainedUsageLedgerRecordSchema = z.object({
  kind: z.literal('record'),
  record: retainedUsageRecordSchema,
});

export const retainedUsageLedgerCommitSchema = z.object({
  kind: z.literal('commit'),
});

const entrySchema = z.strictObject({
  sourceId: usageImportSourceIdSchema,
  label: z.string().trim().min(1).max(80),
  hostId: z.string().min(1).max(255).optional(),
  exportedAt: count,
  importedAt: count,
  sessionCount: count,
  recordCount: count,
  totalTokens: count,
  earliestAt: count.nullable(),
  latestAt: count.nullable(),
  ledgerBytes: count,
});
const indexSchema = z.strictObject({
  version: z.literal(1),
  sources: z.record(usageImportSourceIdSchema, entrySchema),
}).refine(({ sources }) => Object.entries(sources).every(([key, entry]) => key === entry.sourceId));

export function parseImportedUsageIndex(raw: unknown): z.infer<typeof indexSchema> {
  if (raw === undefined) return { version: 1, sources: {} };
  const parsed = indexSchema.safeParse(raw);
  if (!parsed.success) throw new StorageError(StorageErrors.codes.STORAGE_CORRUPTED, 'Invalid imported usage index', { cause: parsed.error });
  return parsed.data;
}

const importedHeaderSchema = retainedUsageLedgerStartSchema.extend({
  workspaceId: safeId,
  recordCount: z.int().positive(),
}).strict();
const importedMetaSchema = retainedUsageLedgerMetaSchema.pick({
  kind: true, title: true, createdAt: true, updatedAt: true,
  archived: true, archivedAt: true, deleted: true, deletedAt: true, complete: true,
}).extend({
  title: z.string().max(256).optional(),
  createdAt: count,
  updatedAt: count,
  archivedAt: count.optional(),
  deletedAt: count,
  ephemeral: z.literal(false).optional(),
  complete: z.literal(true),
}).strict();
const importedRecordSchema = z.strictObject({
  kind: z.literal('record'),
  record: retainedUsageRecordSchema.omit({ executorId: true }).extend({
    time: count,
    usage: z.strictObject({ inputOther: count, output: count, inputCacheRead: count, inputCacheCreation: count }),
    agentId: safeId.optional(),
    parentAgentId: safeId.optional(),
  }).strict(),
});
const importedCommitSchema = retainedUsageLedgerCommitSchema.strict();
const metadataSchema = entrySchema.pick({ sourceId: true, label: true, hostId: true, exportedAt: true });

function invalid(reason: string): Error2 {
  return new Error2(ErrorCodes.REQUEST_INVALID, `Invalid imported usage ledger: ${reason}`);
}

export function parseImportedUsageLedger({ sourceId, label, hostId, exportedAt, sessionCount, recordCount: claimedRecords, totalTokens, earliestAt, latestAt, lines }: ImportedUsageLedgerWrite) {
  const parsed = metadataSchema.safeParse({ sourceId, label, hostId, exportedAt });
  if (!parsed.success) throw invalid('invalid source summary');
  const metadata = parsed.data;
  const prefix = `${IMPORTED_USAGE_SESSION_ID_PREFIX}:${metadata.sourceId}:`;
  const ids = new Set<string>();
  const rows: unknown[] = [];
  const next = <T>(schema: z.ZodType<T>): T => {
    const result = schema.safeParse(lines[rows.length]);
    if (!result.success) throw invalid(`invalid or missing entry at line ${rows.length + 1}`);
    rows.push(result.data);
    return result.data;
  };
  let records = 0;
  let tokens = 0;
  let earliest = Infinity;
  let latest = 0;
  while (rows.length < lines.length) {
    const { id, recordCount } = next(importedHeaderSchema);
    const hash = id.slice(prefix.length);
    if (!id.startsWith(prefix) || !/^[0-9a-f]{16}$/.test(hash) || ids.has(id)) throw invalid('invalid or duplicate session id');
    ids.add(id);
    next(importedMetaSchema);
    for (let i = 0; i < recordCount; i++) {
      const { record: { time, usage } } = next(importedRecordSchema);
      records++;
      const delta = usage.inputOther + usage.output + usage.inputCacheRead + usage.inputCacheCreation;
      tokens += delta;
      if (!Number.isSafeInteger(delta) || !Number.isSafeInteger(tokens)) throw invalid('token total overflow');
      earliest = Math.min(earliest, time);
      latest = Math.max(latest, time);
    }
    next(importedCommitSchema);
  }
  if (records === 0) throw invalid('empty ledger');
  if (
    (sessionCount !== undefined && sessionCount !== ids.size) ||
    (claimedRecords !== undefined && claimedRecords !== records) ||
    (totalTokens !== undefined && totalTokens !== tokens) ||
    (earliestAt !== undefined && earliestAt !== earliest) ||
    (latestAt !== undefined && latestAt !== latest)
  ) {
    throw invalid('source summary mismatch');
  }
  return {
    summary: {
      ...metadata,
      sessionCount: ids.size,
      recordCount: records,
      totalTokens: tokens,
      earliestAt: earliest,
      latestAt: latest,
    },
    rows,
  };
}
