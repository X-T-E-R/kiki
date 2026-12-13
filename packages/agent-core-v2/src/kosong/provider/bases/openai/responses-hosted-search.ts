import { createHash } from 'node:crypto';
import { hostedSearchToolSchema } from '@kiki/protocol';
import { z } from 'zod';

import type { Message } from '#/kosong/contract/message';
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
      z.object({ type: z.enum(['find', 'find_in_page']), url: z.string(), pattern: z.string() }),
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
  if (item['status'] !== undefined && item['status'] !== 'completed') return undefined;
  return hostedSearchInput.safeParse(item).data;
}

const HOSTED_SEARCH_ORIGIN_HEADERS = [
  'chatgpt-account-id',
  'openai-organization',
  'openai-project',
  'session-id',
  'thread-id',
  'x-grok-conv-id',
  'x-grok-session-id',
] as const;

export function hostedSearchOrigin(model: string, baseUrl: string, headers: Headers, thread?: string, cacheKey?: string): string {
  const stableHeaders: [string, string][] = [];
  for (const name of HOSTED_SEARCH_ORIGIN_HEADERS) {
    const value = headers.get(name);
    if (value !== null) stableHeaders.push([name, value]);
  }
  return createHash('sha256').update(JSON.stringify([model, baseUrl, stableHeaders, thread, cacheKey])).digest('hex');
}

const persistedSearchEntry = z.object({ origin: z.string(), call: hostedSearchInput });

export function hostedSearchHistory(message: Message, origin: string) {
  if (message.role !== 'assistant' || message.partial || !Array.isArray(message.responsesHostedSearch)) return [];
  const calls: z.infer<typeof hostedSearchInput>[] = [];
  for (const raw of message.responsesHostedSearch) {
    const item = persistedSearchEntry.safeParse(raw).data;
    if (item?.origin === origin) calls.push(item.call);
  }
  return calls;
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
