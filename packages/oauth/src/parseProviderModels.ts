import type { DiscoveredModel } from './refreshProviderModels';
import { isRecord } from './utils';

function stringField(row: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return undefined;
}

function tokenField(row: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
  }
  return undefined;
}

const KNOWN_CAPABILITIES: ReadonlySet<string> = new Set([
  'thinking',
  'always_thinking',
  'tool_use',
  'image_in',
  'video_in',
  'audio_in',
  'dynamically_loaded_tools',
]);
const KNOWN_EFFORTS: ReadonlySet<string> = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

function stringsField(
  row: Record<string, unknown>,
  keys: readonly string[],
  allowed: ReadonlySet<string>,
  normalize: (value: string) => string,
): string[] | undefined {
  for (const key of keys) {
    const value = row[key];
    if (Array.isArray(value) && value.every((item: unknown) => typeof item === 'string' && item.trim() !== '')) {
      const known = [...new Set((value as string[]).map((item) => normalize(item.trim())))].filter((item) => allowed.has(item));
      return known.length > 0 ? known : undefined;
    }
  }
  return undefined;
}

function lowerCase(value: string): string {
  return value.toLowerCase();
}

function identity(value: string): string {
  return value;
}

function stripModelsPrefixOf(id: string | undefined, strip: boolean): string | undefined {
  return strip ? id?.replace(/^models\//, '') : id;
}

export function parseProviderModels(payload: unknown): DiscoveredModel[] {
  const data = isRecord(payload) ? payload['data'] : undefined;
  const stripModelsPrefix = isRecord(payload) && Array.isArray(payload['models']);
  const namedModels = isRecord(payload) && !Array.isArray(data) && Array.isArray(payload['models']);
  const entries: unknown = Array.isArray(payload) ? payload : namedModels ? payload['models'] : data;
  if (!Array.isArray(entries)) throw new TypeError('Invalid models list.');
  const models = new Map<string, DiscoveredModel>();
  for (const entry of entries as unknown[]) {
    const row = typeof entry === 'string' ? { id: entry } : isRecord(entry) ? entry : undefined;
    if (row === undefined) continue;
    const rawId = stringField(row, ['id']) ?? stringField(row, ['name']);
    const remoteId = stripModelsPrefixOf(rawId, stripModelsPrefix);
    if (!remoteId) continue;
    const prior = models.get(remoteId);
    const displayName = prior?.displayName ?? stringField(row, ['display_name', 'displayName']);
    const limits = isRecord(row['limit']) ? row['limit'] : {};
    const maxContextSize = prior?.maxContextSize ?? tokenField(row, ['max_context_size', 'context_window', 'context_length', 'inputTokenLimit', 'contextWindow']) ?? tokenField(limits, ['context']);
    const maxOutputSize = prior?.maxOutputSize ?? tokenField(row, ['max_output_size', 'max_output_tokens', 'max_tokens', 'outputTokenLimit', 'maxTokens']) ?? tokenField(limits, ['output']);
    const capabilities = prior?.capabilities ?? stringsField(row, ['capabilities'], KNOWN_CAPABILITIES, identity);
    const supportEfforts = prior?.supportEfforts ?? stringsField(row, ['support_efforts', 'supportEfforts'], KNOWN_EFFORTS, lowerCase);
    const reportedDefault = stringField(row, ['default_effort', 'defaultEffort'])?.toLowerCase();
    const defaultEffort = prior?.defaultEffort ?? (reportedDefault !== undefined && supportEfforts?.includes(reportedDefault) ? reportedDefault : undefined);
    models.set(remoteId, {
      remoteId,
      ...(displayName === undefined ? {} : { displayName }),
      ...(maxContextSize === undefined ? {} : { maxContextSize }),
      ...(maxOutputSize === undefined ? {} : { maxOutputSize }),
      ...(capabilities === undefined ? {} : { capabilities }),
      ...(supportEfforts === undefined ? {} : { supportEfforts }),
      ...(defaultEffort === undefined ? {} : { defaultEffort }),
    });
  }
  return [...models.values()];
}
