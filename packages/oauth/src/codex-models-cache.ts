import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import type { DiscoveredModel } from './refreshProviderModels';

/** Largest `models_cache.json` this reader accepts. */
export const CODEX_MODELS_CACHE_MAX_BYTES = 4 * 1024 * 1024;

const KNOWN_EFFORTS: ReadonlySet<string> = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);

/** Models Codex lists in its own picker, read from a local Codex home. */
export interface CodexModelsCache {
  /** Epoch milliseconds Codex reported for the cache, or null when absent or malformed. */
  readonly fetchedAt: number | null;
  readonly models: readonly DiscoveredModel[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function toModel(row: Record<string, unknown>): DiscoveredModel | undefined {
  const slug = row['slug'];
  if (row['visibility'] !== 'list' || typeof slug !== 'string' || slug.trim() === '') return undefined;
  const levels = Array.isArray(row['supported_reasoning_levels']) ? row['supported_reasoning_levels'] : [];
  const efforts = [...new Set(levels.flatMap((level) => {
    const effort = isRecord(level) ? level['effort'] : undefined;
    return typeof effort === 'string' && KNOWN_EFFORTS.has(effort.toLowerCase()) ? [effort.toLowerCase()] : [];
  }))];
  const defaultLevel = typeof row['default_reasoning_level'] === 'string' ? row['default_reasoning_level'].toLowerCase() : undefined;
  const modalities = Array.isArray(row['input_modalities']) ? row['input_modalities'] : [];
  const capabilities = ['thinking', 'tool_use'];
  if (modalities.includes('image')) capabilities.push('image_in');
  if (modalities.includes('audio')) capabilities.push('audio_in');
  const displayName = row['display_name'];
  return {
    remoteId: slug.trim(),
    displayName: typeof displayName === 'string' && displayName.trim() !== '' ? displayName.trim() : undefined,
    maxContextSize: positiveInt(row['context_window']),
    defaultEffort: defaultLevel !== undefined && efforts.includes(defaultLevel) ? defaultLevel : undefined,
    capabilities,
    supportEfforts: efforts.length > 0 ? efforts : undefined,
  };
}

/**
 * Reads the models Codex shows to the user from `<homeDir>/models_cache.json`.
 * Returns undefined when the file is missing; throws when it is oversized or
 * is not a Codex model cache. Hidden models and every non-catalog field are dropped.
 */
export async function readCodexModelsCache(homeDir: string): Promise<CodexModelsCache | undefined> {
  const path = join(homeDir, 'models_cache.json');
  let size: number;
  try {
    size = (await stat(path)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (size > CODEX_MODELS_CACHE_MAX_BYTES) throw new Error('Codex models_cache.json is larger than 4 MiB.');
  let payload: unknown;
  try {
    payload = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error('Codex models_cache.json is not valid JSON.', { cause: error });
  }
  if (!isRecord(payload) || !Array.isArray(payload['models'])) throw new Error('Codex models_cache.json has no models list.');
  const fetched = typeof payload['fetched_at'] === 'string' ? Date.parse(payload['fetched_at']) : Number.NaN;
  const seen = new Set<string>();
  const models: DiscoveredModel[] = [];
  for (const row of payload['models']) {
    const model = isRecord(row) ? toModel(row) : undefined;
    if (model === undefined || seen.has(model.remoteId)) continue;
    seen.add(model.remoteId);
    models.push(model);
  }
  return { fetchedAt: Number.isFinite(fetched) && fetched >= 0 ? fetched : null, models };
}
