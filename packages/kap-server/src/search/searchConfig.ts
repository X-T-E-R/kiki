import { z } from 'zod';
import { registerConfigSection } from '@kiki/agent-core-v2/app/config/configSectionContributions';

export const SearchConfigSchema = z.object({
  enabled: z.boolean().optional(),
  index_subagents: z.boolean().optional(),
  writer_heap_mb: z.number().nonnegative().optional(),
  writer_threads: z.number().int().nonnegative().optional(),
  merge_threads: z.number().int().nonnegative().optional(),
  query_deadline_ms: z.number().int().nonnegative().optional(),
  max_candidates: z.number().int().nonnegative().optional(),
}).passthrough();
export type SearchConfig = z.infer<typeof SearchConfigSchema>;
export const SEARCH_BACKEND_SECTION = 'search_backend';
registerConfigSection('search', SearchConfigSchema);
registerConfigSection(SEARCH_BACKEND_SECTION, z.enum(['tantivy', 'sqlite', 'minidb']));
