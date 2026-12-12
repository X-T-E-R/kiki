import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CODEX_MODELS_CACHE_MAX_BYTES, readCodexModelsCache } from '../src/codex-models-cache';

describe('readCodexModelsCache', () => {
  let home: string;
  beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'codex-cache-')); });
  afterEach(async () => { await rm(home, { recursive: true, force: true }); });
  const write = (value: unknown) => writeFile(join(home, 'models_cache.json'), typeof value === 'string' ? value : JSON.stringify(value));

  it('lists only visible models and keeps catalog fields', async () => {
    await write({
      fetched_at: '2026-11-19T01:40:40.628028Z',
      identity: { ignored: true },
      models: [
        {
          slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', visibility: 'list', context_window: 500000,
          default_reasoning_level: 'Medium', input_modalities: ['text', 'image', 'audio'],
          supported_reasoning_levels: [{ effort: 'low' }, { effort: 'MEDIUM' }, { effort: 'ultra' }, { effort: 'PERSISTENT' }, { effort: 'bogus' }],
        },
        { slug: 'hidden-one', visibility: 'hide' },
        { slug: 'gpt-6-luna', visibility: 'list', context_window: -1, default_reasoning_level: 'ultra', supported_reasoning_levels: [{ effort: 'low' }], input_modalities: ['text'] },
        { slug: 'gpt-6-luna', visibility: 'list' },
        { visibility: 'list' },
      ],
    });
    const cache = await readCodexModelsCache(home);
    expect(cache?.fetchedAt).toBe(Date.parse('2026-11-19T01:40:40.628028Z'));
    expect(cache?.models).toEqual([
      {
        remoteId: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', maxContextSize: 500000, defaultEffort: 'medium',
        capabilities: ['thinking', 'tool_use', 'image_in', 'audio_in'], supportEfforts: ['low', 'medium', 'ultra', 'persistent'],
      },
      {
        remoteId: 'gpt-6-luna', displayName: undefined, maxContextSize: undefined, defaultEffort: undefined,
        capabilities: ['thinking', 'tool_use'], supportEfforts: ['low'],
      },
    ]);
  });

  it('returns undefined without a cache and rejects oversized or malformed files', async () => {
    expect(await readCodexModelsCache(home)).toBeUndefined();
    await write('{ nope');
    await expect(readCodexModelsCache(home)).rejects.toThrow('not valid JSON');
    await write({ models: 'x' });
    await expect(readCodexModelsCache(home)).rejects.toThrow('no models list');
    await write(`{"models":[],"pad":"${'x'.repeat(CODEX_MODELS_CACHE_MAX_BYTES)}"}`);
    await expect(readCodexModelsCache(home)).rejects.toThrow('larger than 4 MiB');
    await write({ fetched_at: 'bad', models: [{ slug: 'a', visibility: 'list' }] });
    expect((await readCodexModelsCache(home))?.fetchedAt).toBeNull();
    await write({ fetched_at: '1969-12-31T23:59:59Z', models: [{ slug: 'a', visibility: 'list' }] });
    expect((await readCodexModelsCache(home))?.fetchedAt).toBeNull();
  });
});
