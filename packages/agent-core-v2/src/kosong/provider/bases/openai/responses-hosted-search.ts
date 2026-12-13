import { hostedSearchToolSchema } from '@kiki/protocol';
import { z } from 'zod';

import type { Tool } from '#/kosong/contract/tool';

const xSearchName = z.enum(['x_search', 'x_keyword_search', 'x_semantic_search', 'x_user_search', 'x_thread_fetch']);

const hostedSearchInput = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('web_search_call'),
    id: z.string().min(1),
    status: z.literal('completed'),
    action: z.discriminatedUnion('type', [
      z.object({
        type: z.literal('search'),
        query: z.string().optional(),
        queries: z.array(z.string()).optional(),
        sources: z.array(z.object({ type: z.literal('url'), url: z.string() })).optional(),
      }),
      z.object({ type: z.literal('open_page'), url: z.string().nullish() }),
      z.object({ type: z.literal('find_in_page'), url: z.string(), pattern: z.string() }),
    ]),
  }),
  z.object({
    type: z.literal('custom_tool_call'),
    id: z.string().min(1).optional(),
    call_id: z.string().min(1),
    name: xSearchName,
    input: z.string(),
  }),
]);

export function isHostedSearchCall(item: Record<string, unknown>): boolean {
  return item['type'] === 'web_search_call' ||
    (item['type'] === 'custom_tool_call' && xSearchName.safeParse(item['name']).success);
}

export function projectHostedSearchCall(item: Record<string, unknown>) {
  return hostedSearchInput.safeParse(item).data;
}

export function hostedSearchTools(tools: readonly Tool[], declarations: unknown) {
  if (!Array.isArray(declarations)) return [];
  const names = new Set(tools.map(tool => tool.name));
  const hosted = [];
  for (const entry of declarations) {
    const tool = hostedSearchToolSchema.safeParse(entry).data;
    if (tool === undefined || names.has(tool.type)) continue;
    names.add(tool.type);
    hosted.push(tool);
  }
  return hosted;
}
