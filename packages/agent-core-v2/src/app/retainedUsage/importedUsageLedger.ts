import { usageImportSourceIdSchema } from '@kiki/protocol';
import { z } from 'zod';

import { Error2, ErrorCodes } from '#/errors';
import { StorageError, StorageErrors } from '#/persistence/interface/storage';
import { IMPORTED_USAGE_SESSION_ID_PREFIX, RETAINED_USAGE_VERSION, type ImportedUsageLedgerWrite } from './retainedUsage';

const count = z.int().nonnegative();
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

const agentId = z.string().regex(/^(?:main|sub_[0-9a-f]{10})$/);
const headerSchema = z.strictObject({
  kind: z.literal('session'), version: z.literal(RETAINED_USAGE_VERSION),
  id: z.string(), workspaceId: z.string().min(1).regex(/^[^\0]+$/), recordCount: z.int().positive(),
});
const metaSchema = z.strictObject({
  kind: z.literal('meta'), title: z.string().optional(), createdAt: count, updatedAt: count,
  archived: z.boolean(), archivedAt: count.optional(), deleted: z.literal(true), deletedAt: count,
  ephemeral: z.literal(false).optional(), complete: z.literal(true),
});
const recordSchema = z.strictObject({
  kind: z.literal('record'),
  record: z.strictObject({
    time: count, model: z.string(),
    usage: z.strictObject({ inputOther: count, output: count, inputCacheRead: count, inputCacheCreation: count }),
    usageScope: z.enum(['session', 'turn']).optional(), turnId: count.optional(), usageKnown: z.boolean().optional(),
    agentId: agentId.optional(), parentAgentId: agentId.optional(), provider: z.string().optional(),
    modelAlias: z.string().optional(), profileName: z.string().optional(),
  }),
});
const commitSchema = z.strictObject({ kind: z.literal('commit') });
const summarySchema = entrySchema.omit({ importedAt: true, ledgerBytes: true });

function invalid(reason: string): Error2 {
  return new Error2(ErrorCodes.REQUEST_INVALID, `Invalid imported usage ledger: ${reason}`);
}

export function parseImportedUsageLedger({ lines, ...summary }: ImportedUsageLedgerWrite) {
  const parsed = summarySchema.safeParse(summary);
  if (!parsed.success) throw invalid('invalid source summary');
  const expected = parsed.data;
  const prefix = `${IMPORTED_USAGE_SESSION_ID_PREFIX}:${expected.sourceId}:`;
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
    const { id, workspaceId, recordCount } = next(headerSchema);
    const hash = id.slice(prefix.length);
    if (!id.startsWith(prefix) || !/^[0-9a-f]{16}$/.test(hash) || ids.has(id)) throw invalid('invalid or duplicate session id');
    ids.add(id);
    const { title } = next(metaSchema);
    if (title !== undefined && title !== `${workspaceId} · #${hash.slice(0, 8)}` && title !== `${workspaceId} · Ephemeral/Operations`) throw invalid('unexpected session title');
    for (let i = 0; i < recordCount; i++) {
      const { record: { time, usage } } = next(recordSchema);
      records++;
      tokens += usage.inputOther + usage.output + usage.inputCacheRead + usage.inputCacheCreation;
      earliest = Math.min(earliest, time);
      latest = Math.max(latest, time);
    }
    next(commitSchema);
  }
  if (records === 0 || expected.sessionCount !== ids.size || expected.recordCount !== records || expected.totalTokens !== tokens ||
    expected.earliestAt !== earliest || expected.latestAt !== latest) throw invalid('source summary mismatch');
  return { summary: expected, rows };
}
