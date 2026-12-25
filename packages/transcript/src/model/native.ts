export const NATIVE_TOOL_PROTOCOLS = ['openai_responses', 'anthropic', 'google-genai'] as const;

export type NativeToolProtocol = (typeof NATIVE_TOOL_PROTOCOLS)[number];

export const NATIVE_TOOL_CATEGORIES = ['web', 'media', 'code', 'files', 'mcp'] as const;

export type NativeToolCategory = (typeof NATIVE_TOOL_CATEGORIES)[number];

export type NativeFactCategory = NativeToolCategory | 'custom';

export type NativeFactStatus = 'completed' | 'in_progress' | 'failed' | 'incomplete';

/** One source link or citation produced by a provider-native tool call. */
export interface NativeSourceCitation {
  readonly url?: string;
  readonly title?: string;
  readonly snippet?: string;
  readonly startIndex?: number;
  readonly endIndex?: number;
}

/** Structured code execution summary produced by a provider-native sandbox tool. */
export interface NativeCodeExecutionFact {
  readonly language?: string;
  readonly code?: string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly outcome?: string;
}

/**
 * Provider-agnostic structured fact recorded for one server-side native tool
 * execution, projected into transcripts and cross-model evidence context.
 */
export interface NativeFact {
  readonly id?: string;
  readonly protocol: NativeToolProtocol;
  readonly category: NativeFactCategory;
  readonly toolName: string;
  readonly status: NativeFactStatus;
  readonly query?: string;
  readonly queries?: readonly string[];
  readonly sources?: readonly NativeSourceCitation[];
  readonly fileIds?: readonly string[];
  readonly codeExecution?: NativeCodeExecutionFact;
  readonly summary?: string;
}

/**
 * Deduplicated server-side native tool execution counts tracked independently
 * from the four token usage fields.
 */
export interface NativeServerToolUsage {
  readonly webSearchCalls?: number;
  readonly webFetchCalls?: number;
  readonly imageGenerationCalls?: number;
  readonly codeExecutionCalls?: number;
  readonly fileSearchCalls?: number;
  readonly mcpCalls?: number;
  readonly otherCalls?: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Sums two optional NativeServerToolUsage records without mutating inputs. */
export function addServerToolUsage(
  a: NativeServerToolUsage | undefined,
  b: NativeServerToolUsage | undefined,
): NativeServerToolUsage | undefined {
  if (a === undefined && b === undefined) return undefined;
  const sum = (x?: number, y?: number): number | undefined => {
    const total = (x ?? 0) + (y ?? 0);
    return total > 0 ? total : undefined;
  };
  const webSearchCalls = sum(a?.webSearchCalls, b?.webSearchCalls);
  const webFetchCalls = sum(a?.webFetchCalls, b?.webFetchCalls);
  const imageGenerationCalls = sum(a?.imageGenerationCalls, b?.imageGenerationCalls);
  const codeExecutionCalls = sum(a?.codeExecutionCalls, b?.codeExecutionCalls);
  const fileSearchCalls = sum(a?.fileSearchCalls, b?.fileSearchCalls);
  const mcpCalls = sum(a?.mcpCalls, b?.mcpCalls);
  const otherCalls = sum(a?.otherCalls, b?.otherCalls);
  const merged: NativeServerToolUsage = {
    ...(webSearchCalls !== undefined ? { webSearchCalls } : {}),
    ...(webFetchCalls !== undefined ? { webFetchCalls } : {}),
    ...(imageGenerationCalls !== undefined ? { imageGenerationCalls } : {}),
    ...(codeExecutionCalls !== undefined ? { codeExecutionCalls } : {}),
    ...(fileSearchCalls !== undefined ? { fileSearchCalls } : {}),
    ...(mcpCalls !== undefined ? { mcpCalls } : {}),
    ...(otherCalls !== undefined ? { otherCalls } : {}),
  };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/** Returns true when any server-side native tool counter is non-zero. */
export function hasServerToolUsage(usage: NativeServerToolUsage | undefined): boolean {
  if (usage === undefined) return false;
  return (
    (usage.webSearchCalls ?? 0) > 0 ||
    (usage.webFetchCalls ?? 0) > 0 ||
    (usage.imageGenerationCalls ?? 0) > 0 ||
    (usage.codeExecutionCalls ?? 0) > 0 ||
    (usage.fileSearchCalls ?? 0) > 0 ||
    (usage.mcpCalls ?? 0) > 0 ||
    (usage.otherCalls ?? 0) > 0
  );
}

/** Derives deduplicated NativeServerToolUsage counts from structured NativeFact entries. */
export function serverToolUsageFromFacts(facts: readonly NativeFact[]): NativeServerToolUsage | undefined {
  if (facts.length === 0) return undefined;
  const seen = new Set<string>();
  let webSearchCalls = 0;
  let webFetchCalls = 0;
  let imageGenerationCalls = 0;
  let codeExecutionCalls = 0;
  let fileSearchCalls = 0;
  let mcpCalls = 0;
  let otherCalls = 0;
  for (let index = 0; index < facts.length; index += 1) {
    const fact = facts[index]!;
    const key = fact.id !== undefined ? `${fact.protocol}:${fact.toolName}:${fact.id}` : `idx:${index}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (fact.category === 'web') {
      if (fact.toolName.includes('fetch') || fact.toolName.includes('url')) webFetchCalls += 1;
      else webSearchCalls += 1;
    } else if (fact.category === 'media') {
      imageGenerationCalls += 1;
    } else if (fact.category === 'code') {
      codeExecutionCalls += 1;
    } else if (fact.category === 'files') {
      fileSearchCalls += 1;
    } else if (fact.category === 'mcp') {
      mcpCalls += 1;
    } else {
      otherCalls += 1;
    }
  }
  return addServerToolUsage(undefined, {
    ...(webSearchCalls > 0 ? { webSearchCalls } : {}),
    ...(webFetchCalls > 0 ? { webFetchCalls } : {}),
    ...(imageGenerationCalls > 0 ? { imageGenerationCalls } : {}),
    ...(codeExecutionCalls > 0 ? { codeExecutionCalls } : {}),
    ...(fileSearchCalls > 0 ? { fileSearchCalls } : {}),
    ...(mcpCalls > 0 ? { mcpCalls } : {}),
    ...(otherCalls > 0 ? { otherCalls } : {}),
  });
}

/** Projects legacy OpenAI Responses responsesHostedSearch records into portable NativeFact entries. */
export function extractLegacyHostedSearchFacts(entries: unknown): NativeFact[] {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const facts: NativeFact[] = [];
  for (const entry of entries) {
    const call = isPlainRecord(entry) && isPlainRecord(entry['call']) ? entry['call'] : undefined;
    if (call === undefined) continue;
    if (call['type'] === 'web_search_call') {
      const action = isPlainRecord(call['action']) ? call['action'] : undefined;
      const query = typeof action?.['query'] === 'string' && action['query'].length > 0 ? action['query'] : undefined;
      const rawQueries = action?.['queries'];
      const queries = Array.isArray(rawQueries)
        ? rawQueries.filter((item): item is string => typeof item === 'string')
        : undefined;
      const rawSources = Array.isArray(action?.['sources']) ? action['sources'] : [];
      const sources: NativeSourceCitation[] = [];
      for (const source of rawSources) {
        if (isPlainRecord(source) && typeof source['url'] === 'string' && source['url'].length > 0) {
          sources.push({ url: source['url'] });
        }
      }
      if (action?.['type'] === 'open_page' && typeof action['url'] === 'string' && action['url'].length > 0) {
        sources.push({ url: action['url'] });
      }
      facts.push({
        ...(typeof call['id'] === 'string' && call['id'].length > 0 ? { id: call['id'] } : {}),
        protocol: 'openai_responses',
        category: 'web',
        toolName: 'web_search',
        status: call['status'] === 'completed' ? 'completed' : 'incomplete',
        ...(query !== undefined ? { query } : {}),
        ...(queries !== undefined && queries.length > 0 ? { queries } : {}),
        ...(sources.length > 0 ? { sources } : {}),
      });
    } else if (call['type'] === 'custom_tool_call' && typeof call['name'] === 'string') {
      const id =
        typeof call['call_id'] === 'string' && call['call_id'].length > 0
          ? call['call_id']
          : typeof call['id'] === 'string' && call['id'].length > 0
            ? call['id']
            : undefined;
      facts.push({
        ...(id !== undefined ? { id } : {}),
        protocol: 'openai_responses',
        category: 'web',
        toolName: call['name'],
        status: 'completed',
        ...(typeof call['input'] === 'string' ? { query: call['input'] } : {}),
      });
    }
  }
  return facts;
}
