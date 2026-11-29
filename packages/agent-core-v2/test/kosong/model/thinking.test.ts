import { describe, expect, it } from 'vitest';

import { ProtocolAdapterRegistry } from '#/kosong/provider/protocolAdapterRegistry';
import '#/kosong/provider/providers/kimi/kimi.contrib';
import '#/kosong/provider/providers/standard.contrib';
import {
  defaultThinkingEffortForModel,
  drivesThinkingThroughTraits,
  modelSupportsThinkingEffort,
  requiresStrictThinkingValidation,
  resolveForcedThinkingEffort,
  resolveThinkingEffortForModel,
  resolveThinkingKeep,
  usesTraitDrivenThinking,
} from '#/kosong/model/thinking';

const registry = new ProtocolAdapterRegistry();

describe('registry-driven vendor verdicts', () => {
  it('drivesThinkingThroughTraits: trait-driven vendors only, no string branches', () => {
    expect(drivesThinkingThroughTraits('kimi')).toBe(true);
    expect(drivesThinkingThroughTraits('openai')).toBe(false);
    expect(drivesThinkingThroughTraits('anthropic')).toBe(false);
    expect(drivesThinkingThroughTraits('never-registered')).toBe(false);
    expect(drivesThinkingThroughTraits(undefined)).toBe(false);
  });

  it('usesTraitDrivenThinking: native traits and the (kimi, anthropic) pair registration', () => {
    expect(usesTraitDrivenThinking(registry, 'openai', 'kimi')).toBe(true);
    expect(usesTraitDrivenThinking(registry, 'anthropic', 'kimi')).toBe(true);
    expect(usesTraitDrivenThinking(registry, 'openai', 'openai')).toBe(false);
    expect(usesTraitDrivenThinking(registry, 'openai', undefined)).toBe(false);
    expect(usesTraitDrivenThinking(registry, 'anthropic', 'anthropic')).toBe(false);
    expect(usesTraitDrivenThinking(registry, 'google-genai', 'kimi')).toBe(false);
  });

  it('requiresStrictThinkingValidation: only the strict-validation thinking driver', () => {
    expect(requiresStrictThinkingValidation(registry, 'openai', 'kimi')).toBe(true);
    expect(requiresStrictThinkingValidation(registry, 'anthropic', 'kimi')).toBe(false);
    expect(requiresStrictThinkingValidation(registry, 'openai', 'openai')).toBe(false);
    expect(requiresStrictThinkingValidation(registry, 'openai', undefined)).toBe(false);
    expect(requiresStrictThinkingValidation(registry, 'anthropic', 'anthropic')).toBe(false);
  });
});

describe('resolveThinkingEffortForModel', () => {
  const thinkingModel = {
    capabilities: ['thinking'],
    supportEfforts: ['low', 'medium', 'high'],
    defaultEffort: 'high',
  };

  it('requires a resolvable model default for new bindings without inventing an effort', () => {
    expect(resolveThinkingEffortForModel(undefined, undefined, thinkingModel, true, true)).toBe('high');
    expect(() => resolveThinkingEffortForModel(undefined, { effort: 'low' }, {
      ...thinkingModel, defaultEffort: undefined,
    }, true, true)).toThrow(/no resolvable default/);
    expect(() => resolveThinkingEffortForModel(undefined, undefined, undefined, true, true)).toThrow(/no resolvable default/);
    expect(() => resolveThinkingEffortForModel(undefined, undefined, { ...thinkingModel, defaultEffort: 'on' }, true, true)).toThrow(/not supported by the selected model \(supported: low, medium, high\)/);
    expect(resolveThinkingEffortForModel(undefined, undefined, { capabilities: ['thinking'], defaultEffort: 'high' }, true, true)).toBe('high');
    expect(resolveThinkingEffortForModel('low', undefined, thinkingModel, true, true)).toBe('low');
    expect(resolveThinkingEffortForModel(undefined, undefined, { capabilities: ['thinking'], supportEfforts: ['on'], defaultEffort: 'on' }, true, true)).toBe('on');
    expect(resolveThinkingEffortForModel('off', undefined, thinkingModel, true, true)).toBe('off');
    expect(() => resolveThinkingEffortForModel('off', undefined, { ...thinkingModel, alwaysThinking: true }, true, true)).toThrow(/not supported by the selected model \(supported: low, medium, high\)/);
  });

  it('uses off without an effort declaration only for known non-thinking models', () => {
    const plain = { capabilities: ['tool_use'], supportEfforts: [] };
    expect(resolveThinkingEffortForModel(undefined, { effort: 'high' }, plain, false, true)).toBe('off');
    expect(resolveThinkingEffortForModel(undefined, undefined, { capabilities: [] }, true, true)).toBe('off');
    expect(() => resolveThinkingEffortForModel('high', undefined, plain, false, true)).toThrow(/not supported/);
    expect(() => resolveThinkingEffortForModel(undefined, undefined, undefined, false, true)).toThrow(/no resolvable default/);
    expect(() => resolveThinkingEffortForModel(undefined, undefined, {}, false, true)).toThrow(/no resolvable default/);
    expect(() => resolveThinkingEffortForModel(undefined, undefined, { ...plain, alwaysThinking: true }, false, true)).toThrow(/no resolvable default/);
    expect(() => resolveThinkingEffortForModel('off', undefined, { ...plain, alwaysThinking: true }, false, true)).toThrow(/not supported/);
    expect(() => resolveThinkingEffortForModel(undefined, undefined, { ...plain, adaptiveThinking: true }, false, true)).toThrow(/no resolvable default/);
    expect(() => resolveThinkingEffortForModel(undefined, undefined, { capabilities: ['thinking'], supportEfforts: ['low', 'high'] }, false, true)).toThrow(/no resolvable default/);
  });

  it('prefers a model default over the global effort when no effort is requested', () => {
    const model = { ...thinkingModel, supportEfforts: ['low', 'max', 'xhigh'], defaultEffort: 'xhigh' };
    expect(resolveThinkingEffortForModel(undefined, { effort: 'max' }, model, true)).toBe('xhigh');
    expect(resolveThinkingEffortForModel(undefined, undefined, model, true)).toBe('xhigh');
    expect(resolveThinkingEffortForModel(undefined, { effort: 'max' }, {
      ...model, defaultEffort: 'max',
    }, true)).toBe('max');
  });

  it('prefers user model overrides over model and global defaults', () => {
    const model = { ...thinkingModel, overrides: { defaultEffort: 'medium' } };
    expect(resolveThinkingEffortForModel(undefined, { effort: 'low' }, model, true)).toBe('medium');
    expect(resolveThinkingEffortForModel('low', { effort: 'high' }, model, true)).toBe('low');
  });

  it('uses the global effort and then the middle effort when the model declares no default', () => {
    const model = { capabilities: ['thinking'], supportEfforts: ['low', 'medium', 'high'] };
    expect(resolveThinkingEffortForModel(undefined, { effort: 'low' }, model, true)).toBe('low');
    expect(resolveThinkingEffortForModel(undefined, undefined, model, true)).toBe('medium');
    expect(defaultThinkingEffortForModel(model)).toBe('medium');
    expect(defaultThinkingEffortForModel({ capabilities: ['thinking'] })).toBe('on');
    expect(defaultThinkingEffortForModel(undefined)).toBe('off');
  });

  it('keeps explicit effort highest and enabled=false disabling unpinned defaults', () => {
    const model = { ...thinkingModel, overrides: { defaultEffort: 'medium' } };
    expect(resolveThinkingEffortForModel('low', { effort: 'medium' }, model, true)).toBe('low');
    expect(resolveThinkingEffortForModel('  HIGH ', { enabled: false }, model, true)).toBe('high');
    expect(resolveThinkingEffortForModel(undefined, { enabled: false }, thinkingModel, true)).toBe('off');
    expect(resolveThinkingEffortForModel(undefined, { enabled: false }, model, true)).toBe('medium');
  });

  it('normalizes unknown efforts back to the model default under kimi semantics', () => {
    expect(resolveThinkingEffortForModel('extreme', undefined, thinkingModel, true)).toBe('high');
    expect(resolveThinkingEffortForModel('extreme', undefined, thinkingModel, false)).toBe('extreme');
    expect(resolveThinkingEffortForModel('on', undefined, thinkingModel, true)).toBe('high');
  });

  it('keeps always-thinking models on under kimi semantics', () => {
    const always = {
      capabilities: ['always_thinking'],
      alwaysThinking: true,
      supportEfforts: ['low', 'high'],
      defaultEffort: 'low',
    };
    expect(resolveThinkingEffortForModel('off', undefined, always, true)).toBe('low');
    expect(resolveThinkingEffortForModel('off', undefined, thinkingModel, true)).toBe('off');
  });

  it('modelSupportsThinkingEffort validates against the declared effort list', () => {
    expect(modelSupportsThinkingEffort('high', thinkingModel, true)).toBe(true);
    expect(modelSupportsThinkingEffort('extreme', thinkingModel, true)).toBe(false);
    expect(modelSupportsThinkingEffort('off', thinkingModel, true)).toBe(true);
    expect(modelSupportsThinkingEffort('extreme', thinkingModel, false)).toBe(true);
  });
});

describe('resolveForcedThinkingEffort', () => {
  it('applies the forced effort only for trait-driven vendors with thinking on', () => {
    expect(resolveForcedThinkingEffort('low', 'high', true)).toBe('low');
    expect(resolveForcedThinkingEffort('low', 'off', true)).toBeUndefined();
    expect(resolveForcedThinkingEffort('low', 'high', false)).toBeUndefined();
    expect(resolveForcedThinkingEffort(undefined, 'high', true)).toBeUndefined();
  });
});

describe('resolveThinkingKeep', () => {
  it('never keeps when thinking is off', () => {
    expect(resolveThinkingKeep('all', 'all', 'off')).toBeUndefined();
  });

  it('honors explicit off-values as a specified disable', () => {
    expect(resolveThinkingKeep('off', undefined, 'on')).toBeUndefined();
    expect(resolveThinkingKeep('0', 'all', 'on')).toBeUndefined();
    expect(resolveThinkingKeep(undefined, 'none', 'on')).toBeUndefined();
  });

  it('env wins over config; the default is all', () => {
    expect(resolveThinkingKeep('summary', 'all', 'on')).toBe('summary');
    expect(resolveThinkingKeep(undefined, 'summary', 'on')).toBe('summary');
    expect(resolveThinkingKeep(undefined, undefined, 'on')).toBe('all');
  });
});
