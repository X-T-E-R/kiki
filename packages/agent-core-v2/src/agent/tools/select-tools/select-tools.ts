import { z } from 'zod';

import { createDecorator } from '#/_base/di/instantiation';
import { type AgentTool } from '#/tool/toolContract';

export const SelectToolsInputSchema = z
  .object({
    names: z
      .array(z.string())
      .min(1)
      .optional()
      .describe('Exact tool names to load, taken from announcements, search results, or namespace browsing.'),
    query: z
      .string()
      .min(1)
      .max(500)
      .optional()
      .describe('Free-text keywords to search across loadable tool names, namespaces, and descriptions. The top matches are loaded in one step. Combine with namespace to scope the search.'),
    namespace: z
      .string()
      .min(1)
      .optional()
      .describe('A collapsed namespace id such as mcp:github or plugin:kiki_phone to browse tool by tool, or to scope a query search.'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe('Maximum rows: search loads at most 30 (default 10), browsing pages at most 100 (default 30).'),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Row offset for paging through a namespace or the namespace directory.'),
  })
  .strict();

export type SelectToolsInput = z.infer<typeof SelectToolsInputSchema>;

export interface ISelectToolsTool extends AgentTool<SelectToolsInput> { readonly _serviceBrand: undefined }
export const ISelectToolsTool = createDecorator<ISelectToolsTool>('selectToolsTool');
