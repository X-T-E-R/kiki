import type { FetchEnvelope, SearchEnvelope, SearchLogicalOutput } from '@nb-corp/nb-search';
import { ToolOutputAccumulator } from '#/tool/output-accumulator';
import type { ExecutableToolResult } from '#/tool/toolContract';

const TYPED_TEXT_FIELDS = ['answer', 'content', 'text'] as const;
const TYPED_LIST_FIELDS = ['sources', 'results'] as const;

function hasUsableTypedSearchData(data: unknown): boolean {
  if (data === undefined || data === null) return false;
  if (typeof data === 'string') return data.trim().length > 0;
  if (Array.isArray(data)) return data.some(hasUsableTypedSearchData);
  if (typeof data !== 'object') return true;
  const record = data as Record<string, unknown>;
  const hasPrimaryField =
    TYPED_TEXT_FIELDS.some((key) => key in record) ||
    TYPED_LIST_FIELDS.some((key) => key in record);
  if (hasPrimaryField) {
    return (
      TYPED_TEXT_FIELDS.some((key) => {
        const value = record[key];
        return typeof value === 'string' && value.trim().length > 0;
      }) ||
      TYPED_LIST_FIELDS.some((key) => {
        const value = record[key];
        return Array.isArray(value) && value.length > 0;
      })
    );
  }
  return Object.values(record).some(hasUsableTypedSearchData);
}

export function hasUsablePartialSearchOutput(output: SearchLogicalOutput | undefined): boolean {
  if (output === undefined) return false;
  if (output.channel === 'results') return output.results.length > 0;
  return hasUsableTypedSearchData(output.data);
}

function isUsablePartialSearchEnvelope(envelope: SearchEnvelope | FetchEnvelope): boolean {
  if ('mode' in envelope) return false;
  if (envelope.action !== 'run' || envelope.execution !== 'sync') return false;
  return envelope.status === 'partial' && hasUsablePartialSearchOutput(envelope.output);
}

export function renderNativeEnvelope(envelope: SearchEnvelope | FetchEnvelope): ExecutableToolResult {
  const builder = new ToolOutputAccumulator();
  builder.write(JSON.stringify(envelope, null, 2));
  const state = 'status' in envelope ? envelope.status : 'state' in envelope ? envelope.state : undefined;
  const result = builder.ok();
  if (isUsablePartialSearchEnvelope(envelope)) return result;
  return ['failed', 'timed_out', 'cancelled', 'partial'].includes(state ?? '') ? { ...result, isError: true } : result;
}
