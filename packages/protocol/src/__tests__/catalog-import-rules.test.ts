import { describe, expect, it } from 'vitest';
import { adaptBaseUrlForWire, inferOverrideWire, isUsableChatModel } from '@kiki/protocol/catalogImportRules';

describe('models.dev import rules', () => {
  it('keeps chat models unless the catalog marks them as non-chat or unavailable', () => {
    expect(isUsableChatModel({})).toBe(true);
    expect(isUsableChatModel({ id: 'embedded-chat', status: 'beta', modalities: { output: ['image', 'text'] } })).toBe(true);
    for (const model of [
      { modalities: { output: ['image'] } }, { modalities: { output: [] } },
      { status: 'alpha' }, { status: 'deprecated' },
      { family: 'TextEmbeddings' }, { id: 'vendor/embed-v2' }, { name: 'TEXT_EMBED' },
    ]) expect(isUsableChatModel(model)).toBe(false);
  });

  it('strips only a trailing /v1 or /v1/ on Anthropic endpoints', () => {
    const base = 'https://gateway.example.test/anthropic';
    expect(adaptBaseUrlForWire(base + '/v1', 'anthropic')).toBe(base);
    expect(adaptBaseUrlForWire(base + '/v1/', 'anthropic')).toBe(base);
    expect(adaptBaseUrlForWire(base + '/v1/messages', 'anthropic')).toBe(base + '/v1/messages');
    expect(adaptBaseUrlForWire(base + '/v1/', 'openai')).toBe(base + '/v1/');
  });

  it.each([
    ['@sdk/vertex-anthropic', 'anthropic'],
    ['@sdk/google-vertex', 'vertexai'],
    ['@sdk/google', 'google-genai'],
    ['@sdk/OpenAI-compatible', 'openai'],
    ['@sdk/custom', undefined],
  ] as const)('infers the override wire for %s', (npm, expected) => {
    expect(inferOverrideWire(npm)).toBe(expected);
  });
});
