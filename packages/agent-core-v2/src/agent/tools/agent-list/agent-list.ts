import { z } from 'zod';

import { createDecorator } from '#/_base/di/instantiation';
import { DEFAULT_AGENT_LIST_LIMIT } from '#/session/subagent/configSection';
import { type AgentTool } from '#/tool/toolContract';

export const MAX_AGENT_LIST_ENTRIES = DEFAULT_AGENT_LIST_LIMIT;

export const AgentListInputSchema = z.object({
  view: z
    .enum(['children', 'dispatch'])
    .optional()
    .describe('View to inspect: "children" (default) lists direct child agents; "dispatch" queries caller-scoped AgentRun dispatch targets, default bindings, model menus, and availability.'),
  raw: z.boolean().optional().describe('Return all original receipt metadata instead of the compact model view (children view only).'),
  include_finished: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      'When true, also include finished or errored children (children view only). Open branches that are running or idle appear by default.',
    ),
  query: z
    .string()
    .optional()
    .describe('Optional case-insensitive substring filter matching child name, agent_id, or profile (children view), or profile/route/description/model alias (dispatch view).'),
  profile: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Optional exact profile name filter (dispatch view only).'),
  route: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Optional exact route id filter (dispatch view only).'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .describe('Optional maximum number of entries to return (1-200). Defaults to [subagent].agent_list_limit in children view or 20 in dispatch view.'),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('Optional zero-based offset for pagination (dispatch view only).'),
});

export type AgentListInput = z.infer<typeof AgentListInputSchema>;

export type AgentListStatus =
  | 'persistence_failed'
  | 'running'
  | 'idle'
  | 'completed'
  | 'interrupted'
  | 'errored'
  | 'unknown'
  | 'untracked';

export interface AgentListEntry {
  readonly agent_id: string;
  readonly name?: string;
  readonly profile?: string;
  readonly status: AgentListStatus;
  readonly model?: string;
  readonly thinking_effort?: string;
  readonly elapsed_ms?: number;
  readonly idle_ms?: number;
  readonly tool_call_count?: number;
  readonly context_tokens?: number;
  readonly persistence_failure?: {
    readonly turn_id?: number;
    readonly execution_outcome: 'completed' | 'failed' | 'cancelled';
    readonly message: string;
  };
}

export interface AgentListOutput {
  readonly agents: readonly AgentListEntry[];
  readonly omitted?: number;
  readonly note?: string;
}

export interface IAgentListTool extends AgentTool<AgentListInput> {
  readonly _serviceBrand: undefined;
}
export const IAgentListTool = createDecorator<IAgentListTool>('agentListTool');
