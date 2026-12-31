import { expect, it } from 'vitest';
import {
  decodeLlmBinding, encodeLlmBinding, inspectLlmBinding, llmProviderContributionDefinitionSchema,
  nativePluginLlmProviderDescriptionSchema, pluginLlmProviderDescriptionSchema,
} from '@kiki/plugin-sdk/llm-provider';
import { modelProtocolSchema } from '../modelCatalog';

it('decodes one indivisible credential and removes only one terminal version segment', () => {
  const value = encodeLlmBinding({ auth: 'key', key: 'fixture-value', baseUrl: 'https://example.test/team/v1/v1/', revision: 'first' });
  expect(decodeLlmBinding(value)).toEqual({ auth: 'key', key: 'fixture-value', baseUrl: 'https://example.test/team/v1', revision: 'first' });
  expect(inspectLlmBinding(value)).toEqual({ configured: true, baseUrl: 'https://example.test/team/v1', auth: 'key' });
  expect(inspectLlmBinding(undefined)).toEqual({ configured: false });
  for (const baseUrl of ['http://localhost.example.test', 'http://127.0.0.1.example.test', 'https://other.test', 'https://user@localhost', 'http://localhost?key=x', 'http://localhost/#x']) {
    expect(() => encodeLlmBinding({ auth: 'anonymous', baseUrl, revision: 'r' })).toThrow();
    expect(() => encodeLlmBinding({ auth: 'attribution', key: 'client', baseUrl, revision: 'r' })).toThrow();
  }
  expect(() => decodeLlmBinding('{"baseUrl":"https://example.test","auth":"key","revision":"r"}')).toThrow();
  expect(() => encodeLlmBinding({ auth: 'key', key: '', baseUrl: 'https://example.test', revision: 'r' })).toThrow();
});

it('separates custom streams and native models at both schema boundaries', () => {
  const definition = { schemaVersion: 2, id: 'relay', bindingSetting: 'connection', label: 'Relay', defaultModels: [] };
  expect(llmProviderContributionDefinitionSchema.parse(definition)).toEqual(definition);
  expect(llmProviderContributionDefinitionSchema.safeParse({ ...definition, schemaVersion: 1 }).success).toBe(false);
  expect(llmProviderContributionDefinitionSchema.safeParse({ ...definition, bindingSetting: undefined }).success).toBe(false);
  const target = { baseUrl: 'https://example.test', revision: 'r', auth: 'key' };
  const describe = { readiness: 'ready', target };
  const item = { id: 'relay/source/id', wireModel: 'group/id', maxContextSize: 1000, capabilities: [] };
  for (const protocol of modelProtocolSchema.options) {
    const models = [{ ...item, protocol }];
    expect(nativePluginLlmProviderDescriptionSchema.parse({ ...describe, models }).models).toEqual(models);
    expect(pluginLlmProviderDescriptionSchema.safeParse({ readiness: 'ready', models }).success).toBe(false);
  }
  for (const protocol of ['openai-responses', undefined, 'plugin']) {
    expect(nativePluginLlmProviderDescriptionSchema.safeParse({ ...describe, models: [{ ...item, protocol }] }).success).toBe(false);
  }
  for (const field of [{ key: 'wrong' }, { sessionHeader: 'x-api-key' }, { sessionHeader: 'Authorization' }, { headers: { 'x-arbitrary': 'secret' } }]) {
    expect(nativePluginLlmProviderDescriptionSchema.safeParse({ ...describe, models: [], target: { ...target, ...field } }).success).toBe(false);
  }
});
