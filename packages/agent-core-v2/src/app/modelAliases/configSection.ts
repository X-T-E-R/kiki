import {
  effortMismatchPolicySchema,
  modelAliasStrategySchema,
  modelSwitchModeSchema,
  modelSwitchOverflowModeSchema,
} from '@kiki/protocol';
import { z } from 'zod';

import { registerConfigSection } from '#/app/config/configSectionContributions';
import { cloneRecord, isPlainObject } from '#/app/config/toml';

/** Config domain for `[model_aliases.<name>]`. */
export const MODEL_ALIASES_SECTION = 'modelAliases';

/** Config domain for `[model_routing_scripts.<id>]`. */
export const MODEL_ROUTING_SCRIPTS_SECTION = 'modelRoutingScripts';

export const DEFAULT_MODEL_ROUTING_SCRIPT_TIMEOUT_MS = 5_000;

export const ModelAliasTargetConfigSchema = z
  .object({
    model: z.string().trim().min(1),
    thinkingEffort: z.string().trim().min(1).optional(),
  })
  .strict();

export type ModelAliasTargetConfig = z.infer<typeof ModelAliasTargetConfigSchema>;

export const ModelAliasConfigSchema = z
  .object({
    strategy: modelAliasStrategySchema.default('off'),
    script: z.string().trim().min(1).optional(),
    switchMode: modelSwitchModeSchema.optional(),
    overflowMode: modelSwitchOverflowModeSchema.optional(),
    effortMismatch: effortMismatchPolicySchema.optional(),
    targets: z.array(ModelAliasTargetConfigSchema).min(1, 'Model alias must declare at least one target'),
  })
  .strict()
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    for (let index = 0; index < value.targets.length; index += 1) {
      const target = value.targets[index]!;
      if (seen.has(target.model)) {
        ctx.addIssue({
          code: 'custom',
          path: ['targets', index, 'model'],
          message: `Duplicate target model "${target.model}" in model alias`,
        });
      }
      seen.add(target.model);
    }
  });

export type ModelAliasConfig = z.infer<typeof ModelAliasConfigSchema>;

export const ModelAliasesSectionSchema = z
  .record(z.string().trim().min(1), ModelAliasConfigSchema)
  .superRefine((aliases, ctx) => {
    for (const [aliasName, entry] of Object.entries(aliases)) {
      for (let index = 0; index < entry.targets.length; index += 1) {
        const target = entry.targets[index]!;
        if (Object.hasOwn(aliases, target.model)) {
          ctx.addIssue({
            code: 'custom',
            path: [aliasName, 'targets', index, 'model'],
            message: `Model alias "${aliasName}" cannot target another model alias "${target.model}"`,
          });
        }
      }
    }
  });

export type ModelAliasesSection = z.infer<typeof ModelAliasesSectionSchema>;

export const ModelRoutingScriptConfigSchema = z
  .object({
    command: z.string().trim().min(1),
    args: z.array(z.string()).optional(),
    cwd: z.string().trim().min(1).optional(),
    timeoutMs: z.number().int().min(100).max(60_000).optional(),
    env: z.record(z.string(), z.string()).optional(),
  })
  .strict();

export type ModelRoutingScriptConfig = z.infer<typeof ModelRoutingScriptConfigSchema>;

export const ModelRoutingScriptsSectionSchema = z.record(
  z.string().trim().min(1),
  ModelRoutingScriptConfigSchema,
);

export type ModelRoutingScriptsSection = z.infer<typeof ModelRoutingScriptsSectionSchema>;

export function modelAliasesFromToml(rawSnake: unknown): unknown {
  if (!isPlainObject(rawSnake)) return rawSnake;
  const out: Record<string, unknown> = {};
  for (const [aliasName, rawEntry] of Object.entries(rawSnake)) {
    if (!isPlainObject(rawEntry)) {
      out[aliasName] = rawEntry;
      continue;
    }
    const entry: Record<string, unknown> = {};
    if (rawEntry['strategy'] !== undefined) entry['strategy'] = rawEntry['strategy'];
    if (rawEntry['script'] !== undefined) entry['script'] = rawEntry['script'];
    const switchMode = rawEntry['switch_mode'] ?? rawEntry['switchMode'];
    if (switchMode !== undefined) entry['switchMode'] = switchMode;
    const overflowMode = rawEntry['overflow_mode'] ?? rawEntry['overflowMode'];
    if (overflowMode !== undefined) entry['overflowMode'] = overflowMode;
    const effortMismatch = rawEntry['effort_mismatch'] ?? rawEntry['effortMismatch'];
    if (effortMismatch !== undefined) entry['effortMismatch'] = effortMismatch;
    if (Array.isArray(rawEntry['targets'])) {
      entry['targets'] = rawEntry['targets'].map((rawTarget) => {
        if (!isPlainObject(rawTarget)) return rawTarget;
        const target: Record<string, unknown> = {};
        if (rawTarget['model'] !== undefined) target['model'] = rawTarget['model'];
        const effort = rawTarget['thinking_effort'] ?? rawTarget['thinkingEffort'];
        if (effort !== undefined) target['thinkingEffort'] = effort;
        return target;
      });
    } else if (rawEntry['targets'] !== undefined) {
      entry['targets'] = rawEntry['targets'];
    }
    out[aliasName] = entry;
  }
  return out;
}

export function modelAliasesToToml(value: unknown, rawSnake: unknown): unknown {
  if (!isPlainObject(value)) return value;
  const rawSub = cloneRecord(rawSnake);
  const out: Record<string, unknown> = {};
  for (const [aliasName, rawEntry] of Object.entries(value)) {
    if (!isPlainObject(rawEntry)) {
      out[aliasName] = rawEntry;
      continue;
    }
    const entry = cloneRecord(rawSub[aliasName]);
    if (rawEntry['strategy'] !== undefined) entry['strategy'] = rawEntry['strategy'];
    else delete entry['strategy'];
    if (rawEntry['script'] !== undefined) entry['script'] = rawEntry['script'];
    else delete entry['script'];
    if (rawEntry['switchMode'] !== undefined) entry['switch_mode'] = rawEntry['switchMode'];
    else delete entry['switch_mode'];
    if (rawEntry['overflowMode'] !== undefined) entry['overflow_mode'] = rawEntry['overflowMode'];
    else delete entry['overflow_mode'];
    if (rawEntry['effortMismatch'] !== undefined) entry['effort_mismatch'] = rawEntry['effortMismatch'];
    else delete entry['effort_mismatch'];
    if (Array.isArray(rawEntry['targets'])) {
      entry['targets'] = rawEntry['targets'].map((rawTarget) => {
        if (!isPlainObject(rawTarget)) return rawTarget;
        const target: Record<string, unknown> = {};
        if (rawTarget['model'] !== undefined) target['model'] = rawTarget['model'];
        if (rawTarget['thinkingEffort'] !== undefined) target['thinking_effort'] = rawTarget['thinkingEffort'];
        return target;
      });
    }
    out[aliasName] = entry;
  }
  return out;
}

export function modelRoutingScriptsFromToml(rawSnake: unknown): unknown {
  if (!isPlainObject(rawSnake)) return rawSnake;
  const out: Record<string, unknown> = {};
  for (const [scriptId, rawEntry] of Object.entries(rawSnake)) {
    if (!isPlainObject(rawEntry)) {
      out[scriptId] = rawEntry;
      continue;
    }
    const entry: Record<string, unknown> = {};
    if (rawEntry['command'] !== undefined) entry['command'] = rawEntry['command'];
    if (rawEntry['args'] !== undefined) entry['args'] = rawEntry['args'];
    if (rawEntry['cwd'] !== undefined) entry['cwd'] = rawEntry['cwd'];
    const timeoutMs = rawEntry['timeout_ms'] ?? rawEntry['timeoutMs'];
    if (timeoutMs !== undefined) entry['timeoutMs'] = timeoutMs;
    if (isPlainObject(rawEntry['env'])) entry['env'] = { ...rawEntry['env'] };
    else if (rawEntry['env'] !== undefined) entry['env'] = rawEntry['env'];
    out[scriptId] = entry;
  }
  return out;
}

export function modelRoutingScriptsToToml(value: unknown, rawSnake: unknown): unknown {
  if (!isPlainObject(value)) return value;
  const rawSub = cloneRecord(rawSnake);
  const out: Record<string, unknown> = {};
  for (const [scriptId, rawEntry] of Object.entries(value)) {
    if (!isPlainObject(rawEntry)) {
      out[scriptId] = rawEntry;
      continue;
    }
    const entry = cloneRecord(rawSub[scriptId]);
    if (rawEntry['command'] !== undefined) entry['command'] = rawEntry['command'];
    else delete entry['command'];
    if (rawEntry['args'] !== undefined) entry['args'] = [...(rawEntry['args'] as readonly string[])];
    else delete entry['args'];
    if (rawEntry['cwd'] !== undefined) entry['cwd'] = rawEntry['cwd'];
    else delete entry['cwd'];
    if (rawEntry['timeoutMs'] !== undefined) entry['timeout_ms'] = rawEntry['timeoutMs'];
    else delete entry['timeout_ms'];
    if (isPlainObject(rawEntry['env'])) entry['env'] = { ...rawEntry['env'] };
    else delete entry['env'];
    out[scriptId] = entry;
  }
  return out;
}

registerConfigSection(MODEL_ALIASES_SECTION, ModelAliasesSectionSchema, {
  defaultValue: {},
  syncScope: 'portable',
  fromToml: modelAliasesFromToml,
  toToml: modelAliasesToToml,
  entryKeyed: ModelAliasConfigSchema,
});

registerConfigSection(MODEL_ROUTING_SCRIPTS_SECTION, ModelRoutingScriptsSectionSchema, {
  defaultValue: {},
  syncScope: 'machine',
  fromToml: modelRoutingScriptsFromToml,
  toToml: modelRoutingScriptsToToml,
  entryKeyed: ModelRoutingScriptConfigSchema,
});
