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

function stringsField(row: Record<string, unknown>, keys: readonly string[]): string[] | undefined {
  for (const key of keys) {
    const value = row[key];
    if (Array.isArray(value) && value.every((item: unknown) => typeof item === 'string' && item.trim() !== '')) {
      return [...new Set((value as string[]).map((item) => item.trim()))];
    }
  }
  return undefined;
}

export function parseProviderModels(payload: unknown): DiscoveredModel[] {
  const data = isRecord(payload) ? payload['data'] : undefined;
  const namedModels = isRecord(payload) && !Array.isArray(data) && Array.isArray(payload['models']);
  const entries: unknown = Array.isArray(payload) ? payload : namedModels ? payload['models'] : data;
  if (!Array.isArray(entries)) throw new TypeError('Invalid models list.');
  const models = new Map<string, DiscoveredModel>();
  for (const entry of entries as unknown[]) {
    const row = typeof entry === 'string' ? { id: entry } : isRecord(entry) ? entry : undefined;
    if (row === undefined) continue;
    const id = stringField(row, ['id']);
    const name = stringField(row, ['name']);
    const remoteId = id ?? (namedModels ? name?.replace(/^models\//, '') : name);
    if (!remoteId) continue;
    const prior = models.get(remoteId);
    const displayName = prior?.displayName ?? stringField(row, ['display_name', 'displayName']);
    const limits = isRecord(row['limit']) ? row['limit'] : {};
    const maxContextSize = prior?.maxContextSize ?? tokenField(row, ['max_context_size', 'context_window', 'context_length', 'inputTokenLimit', 'contextWindow']) ?? tokenField(limits, ['context']);
    const maxOutputSize = prior?.maxOutputSize ?? tokenField(row, ['max_output_size', 'max_output_tokens', 'max_tokens', 'outputTokenLimit', 'maxTokens']) ?? tokenField(limits, ['output']);
    const capabilities = prior?.capabilities ?? stringsField(row, ['capabilities']);
    const supportEfforts = prior?.supportEfforts ?? stringsField(row, ['support_efforts', 'supportEfforts']);
    const defaultEffort = prior?.defaultEffort ?? stringField(row, ['default_effort', 'defaultEffort']);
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
