import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { DEFAULT_TOKEN_COUNTING_CONFIG, TokenCountingConfigSchema } from '#/agent/tokenCounting/configSection';
import { DEFAULT_PLAN_CONFIG, PlanConfigSchema } from '#/features/plan/configSection';
import { buildConfigManifest, MANIFEST_PATH } from '../../../scripts/gen-config-manifest.mts';

describe('config manifest', () => {
  it('docs/config-manifest.toml is up to date', async () => {
    const expected = await buildConfigManifest();
    const actual = readFileSync(MANIFEST_PATH, 'utf-8');
    expect(actual).toBe(expected);
  }, 120_000);

  it('accepts empty TOML tables for plan and tokenCounting with defaults', () => {
    expect(PlanConfigSchema.safeParse({})).toEqual({ success: true, data: DEFAULT_PLAN_CONFIG });
    expect(TokenCountingConfigSchema.parse({})).toEqual(DEFAULT_TOKEN_COUNTING_CONFIG);
  });
});
