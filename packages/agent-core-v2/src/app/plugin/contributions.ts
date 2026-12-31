import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

import {
  asrProviderDefinitionSchema,
  harnessAccountSourceDefinitionSchema,
  harnessQuotaSourceDefinitionSchema,
  llmProviderContributionDefinitionSchema,
  managedProcessDefinitionSchema,
  type ManagedProcessDefinition,
  mediaProviderDefinitionSchema,
  pluginAppearanceContributionSchema,
  pluginGuiSlotDeclarationSchema,
  pluginHttpRouteDeclarationSchema,
  pluginImAdapterDefinitionSchema,
  providerQuotaSourceDefinitionSchema,
  sessionSourceDefinitionSchema,
  skinFileSchema,
  type AsrProviderDefinition,
  type DynamicBackgroundConfig,
  type HarnessAccountSourceDefinition,
  type HarnessQuotaSourceDefinition,
  type LlmProviderContributionDefinition,
  type MediaProviderDefinition,
  type PluginAppearanceBackgroundVariant,
  type PluginAppearanceCodeTheme,
  type PluginAppearanceContribution,
  type PluginAppearanceSetting,
  type PluginGuiSlotContribution,
  type PluginHttpRouteDescriptor,
  type PluginImAdapterDefinition,
  type ProviderQuotaSourceDefinition,
  type SessionSourceDefinition,
  type SkinFile,
} from '@kiki/protocol';
import { satisfies, validRange } from 'semver';
import { z } from 'zod';

import { ProtocolSchema } from '#/kosong/protocol/protocol';

import type { PluginExecutionTier } from '#/app/cordisRuntime/cordisRuntime';
import type { ExtensionSlotId } from '#/app/plugin/extensionSlots';

import type { PluginDiagnostic } from './types';
import { KIKI_PLUGIN_ENGINE_VERSION } from './pluginEngine';

export { KIKI_PLUGIN_ENGINE_VERSION };
export const PLUGIN_EXTENSION_VERSION = 1;

function checkAborted(signal?: AbortSignal): void {
  signal?.throwIfAborted();
}

const schemaVersion = z.literal(PLUGIN_EXTENSION_VERSION);
const executionTierSchema = z.enum(['in-process', 'worker-isolate', 'process-isolated']);
const extensionSlotIds = {
  'E1:llm-adapter': true,
  'E2:llm-request': true,
  'E3:llm-stream': true,
  'E4:llm-error-recovery': true,
  'E5:prompt-context': true,
  'E6:context-compaction': true,
  'E7:agent-loop': true,
  'E8:tool-pipeline': true,
  'E9:subagent-dispatch': true,
  'E10:executor-registry': true,
  'E11:session-state': true,
  'E12:server-gui-slots': true,
} satisfies Record<ExtensionSlotId, true>;
const extensionSlotSchema = z.enum(Object.keys(extensionSlotIds) as [ExtensionSlotId, ...ExtensionSlotId[]]);
const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const permissionSchema = z.object({
  fs: z.enum(['workspace', 'outside']).optional(),
  net: z.array(z.string().min(1)).optional(),
  exec: z.array(z.string().min(1)).optional(),
  secrets: z.boolean().optional(),
  uiPanel: z.boolean().optional(),
}).strict();

export const themeContributionSchema = z.object({
  schemaVersion,
  id: slug,
  label: z.string().min(1).max(64),
  base: z.enum(['light', 'dark']),
  path: z.string().startsWith('./'),
}).strict();

export const providerPresetSchema = z.object({
  schemaVersion,
  id: slug,
  label: z.string().min(1),
  protocol: ProtocolSchema,
  baseUrl: z.url(),
  models: z.array(z.string().min(1)).min(1),
}).strict();

const accessSchema = z.union([
  z.object({ kind: z.literal('all') }).strict(),
  z.object({
    kind: z.literal('file'),
    operation: z.enum(['read', 'write', 'readwrite', 'search']),
    path: z.string().min(1),
    recursive: z.boolean().optional(),
    implicitExternal: z.boolean().optional(),
  }).strict(),
]);

export const toolContributionSchema = z.object({
  schemaVersion,
  name: z.string().regex(/^[a-zA-Z][\w-]{0,63}$/),
  description: z.string().min(1),
  parameters: z.record(z.string(), z.unknown()).optional(),
  accesses: z.array(accessSchema).default([{ kind: 'all' }]),
  concurrencySafe: z.boolean().optional(),
  display: z.record(z.string(), z.unknown()).optional(),
  approvalRule: z.string().min(1).optional(),
  disclosure: z.enum(['inline', 'deferred']).default('deferred'),
  mediaInputs: z.boolean().optional(),
}).strict();

export const panelRailPlacementSchema = z.object({
  defaultPinned: z.boolean().default(true),
  order: z.number().int().min(-1000).max(1000).default(100),
  icon: z.string().min(1).max(64).optional(),
  openMode: z.enum(['page', 'workspace']).default('page'),
}).strict();

export const panelContributionSchema = z.object({
  schemaVersion,
  id: slug,
  label: z.string().min(1).max(64),
  slot: z.enum(['sidebar', 'workspace', 'settings', 'rail']),
  path: z.string().startsWith('./').endsWith('.html'),
  assets: z.array(z.string().startsWith('./')).max(30).optional(),
  rail: panelRailPlacementSchema.optional(),
}).strict();

export const commandContributionSchema = z.object({
  schemaVersion,
  name: slug,
  description: z.string().min(1).max(240),
  prompt: z.string().min(1).max(16_384),
}).strict();

export const requestProjectionStrategySchema = z.enum(['passthrough', 'tool_result_appendix', 'tool_result_trailing_text']);
export type PluginRequestProjectionStrategy = z.infer<typeof requestProjectionStrategySchema>;

export const requestProjectionContributionSchema = z.object({
  schemaVersion,
  strategySetting: z.string().min(1).default('strategy'),
  modelsSetting: z.string().min(1).default('targetModels'),
  defaultStrategy: requestProjectionStrategySchema.default('tool_result_appendix'),
  defaultModels: z.array(z.string().min(1)).max(200).default([]),
}).strict();
export type PluginRequestProjection = z.infer<typeof requestProjectionContributionSchema>;

export interface PluginSettingsProperty {
  readonly type: 'string' | 'boolean' | 'number';
  readonly integer?: boolean;
  readonly title?: string;
  readonly description?: string;
  readonly placeholder?: string;
  readonly secret?: boolean;
  readonly default?: string | number | boolean;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly step?: number;
  readonly unit?: string;
  readonly cssVar?: string;
  readonly hidden?: boolean;
  readonly group?: string;
  readonly groupTitle?: string;
  readonly localizations?: Record<string, {
    readonly title?: string;
    readonly description?: string;
    readonly placeholder?: string;
    readonly groupTitle?: string;
  }>;
  readonly enum?: string[];
  readonly multiline?: boolean;
  readonly advanced?: boolean;
  readonly format?: 'kiki-model' | 'kiki-connection' | 'color' | 'range';
  readonly requiredUnless?: string;
}

const settingsPropertySchema = z.object({
  type: z.enum(['string', 'boolean', 'number', 'integer']),
  title: z.string().optional(),
  description: z.string().optional(),
  placeholder: z.string().max(240).optional(),
  secret: z.boolean().optional(),
  default: z.union([z.string(), z.number(), z.boolean()]).optional(),
  minimum: z.number().finite().optional(),
  maximum: z.number().finite().optional(),
  step: z.number().positive().finite().optional(),
  unit: z.string().max(16).optional(),
  cssVar: z.string().regex(/^--[a-zA-Z0-9_-]{1,80}$/).optional(),
  hidden: z.boolean().optional(),
  group: z.string().min(1).max(80).optional(),
  groupTitle: z.string().min(1).max(80).optional(),
  localizations: z.record(z.string().min(2).max(35), z.object({
    title: z.string().optional(),
    description: z.string().optional(),
    placeholder: z.string().max(240).optional(),
    groupTitle: z.string().min(1).max(80).optional(),
  }).strict()).optional(),
  enum: z.array(z.string().min(1)).max(2000).optional(),
  multiline: z.boolean().optional(),
  advanced: z.boolean().optional(),
  format: z.enum(['kiki-model', 'kiki-connection', 'color', 'range']).optional(),
  requiredUnless: z.string().min(1).optional(),
}).strict().superRefine((property, ctx) => {
  const isNumeric = property.type === 'number' || property.type === 'integer';
  if (property.format === 'range' && !isNumeric) {
    ctx.addIssue({ code: 'custom', path: ['format'], message: 'range format requires a number or integer setting' });
  }
  if (property.format !== undefined && property.format !== 'range' && property.type !== 'string') {
    ctx.addIssue({ code: 'custom', path: ['format'], message: 'format requires a string setting' });
  }
  if (property.format !== undefined && property.secret === true) {
    ctx.addIssue({ code: 'custom', path: ['format'], message: 'secret settings cannot declare format' });
  }
  if ((property.minimum !== undefined || property.maximum !== undefined || property.step !== undefined) && !isNumeric) {
    ctx.addIssue({ code: 'custom', path: ['minimum'], message: 'minimum, maximum and step require a number or integer setting' });
  }
  if (property.minimum !== undefined && property.maximum !== undefined && property.minimum > property.maximum) {
    ctx.addIssue({ code: 'custom', path: ['minimum'], message: 'minimum cannot exceed maximum' });
  }
  if (property.default !== undefined) {
    if (property.type === 'integer') {
      if (typeof property.default !== 'number' || !Number.isInteger(property.default)) {
        ctx.addIssue({ code: 'custom', path: ['default'], message: 'integer setting default must be an integer' });
      }
    } else if (typeof property.default !== property.type) {
      ctx.addIssue({ code: 'custom', path: ['default'], message: `default must match setting type ${property.type}` });
    }
    if (isNumeric && typeof property.default === 'number') {
      if (property.minimum !== undefined && property.default < property.minimum) {
        ctx.addIssue({ code: 'custom', path: ['default'], message: 'default cannot be less than minimum' });
      }
      if (property.maximum !== undefined && property.default > property.maximum) {
        ctx.addIssue({ code: 'custom', path: ['default'], message: 'default cannot exceed maximum' });
      }
    }
  }
}).transform((property): PluginSettingsProperty => {
  if (property.type === 'integer') {
    return { ...property, type: 'number', integer: true };
  }
  return { ...property, type: property.type };
});

type SettingsProperty = PluginSettingsProperty;

export const settingsContributionSchema = z.object({
  schemaVersion,
  schema: z.object({
    type: z.literal('object'),
    properties: z.record(z.string(), settingsPropertySchema),
    required: z.array(z.string()).optional(),
  }).strict().superRefine((schema, ctx) => {
    for (const [key, property] of Object.entries(schema.properties) as [string, SettingsProperty][]) {
      const reference = property.requiredUnless;
      if (reference === undefined) continue;
      if (property.type !== 'string') {
        ctx.addIssue({ code: 'custom', path: ['properties', key, 'requiredUnless'], message: 'requiredUnless requires a string setting' });
      }
      if (schema.required?.includes(key) !== true) {
        ctx.addIssue({ code: 'custom', path: ['properties', key, 'requiredUnless'], message: 'requiredUnless requires the setting to be listed in required' });
      }
      if (reference === key) {
        ctx.addIssue({ code: 'custom', path: ['properties', key, 'requiredUnless'], message: 'requiredUnless cannot reference the same setting' });
        continue;
      }
      const target = schema.properties[reference];
      if (target === undefined) {
        ctx.addIssue({ code: 'custom', path: ['properties', key, 'requiredUnless'], message: `requiredUnless references unknown setting ${reference}` });
      } else {
        if (target.type !== 'string') {
          ctx.addIssue({ code: 'custom', path: ['properties', key, 'requiredUnless'], message: 'requiredUnless must reference a string setting' });
        }
        if (target.secret === true) {
          ctx.addIssue({ code: 'custom', path: ['properties', key, 'requiredUnless'], message: 'requiredUnless cannot reference a secret setting' });
        }
      }
    }
  }),
}).strict();

export type PluginPermissions = z.infer<typeof permissionSchema>;
export type PluginTheme = z.infer<typeof themeContributionSchema> & { readonly file: SkinFile };
export interface PluginAppearanceFontResolved {
  readonly family: string;
  readonly assetPath: string;
  readonly weight?: string;
  readonly style?: 'normal' | 'italic' | 'oblique';
}
export interface PluginAppearance {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly author?: string;
  readonly revision: string;
  readonly previewAsset?: string;
  readonly skin?: SkinFile;
  readonly cssAssets: readonly string[];
  readonly fonts: readonly PluginAppearanceFontResolved[];
  readonly iconAssets: Readonly<Record<string, string>>;
  readonly codeTheme?: PluginAppearanceCodeTheme;
  readonly background?: {
    readonly light?: PluginAppearanceBackgroundVariant;
    readonly dark?: PluginAppearanceBackgroundVariant;
  };
  readonly dynamicBackground?: DynamicBackgroundConfig;
  readonly settings: readonly PluginAppearanceSetting[];
  readonly assetFiles: Readonly<Record<string, string>>;
}
export type PluginProviderPreset = z.infer<typeof providerPresetSchema>;
export type PluginTool = z.infer<typeof toolContributionSchema>;
export type PluginPanel = z.infer<typeof panelContributionSchema> & { readonly file: string; readonly assetFiles: Readonly<Record<string, string>> };
export type PluginDeclarativeCommand = z.infer<typeof commandContributionSchema>;
export type PluginSettings = z.infer<typeof settingsContributionSchema>;

export const mediaSourceGroupSchema = z.object({ id: slug, label: z.string().min(1), providerIds: z.array(slug).min(1), settingsPrefix: z.string().regex(/^[a-z0-9]+__$/), legacyPluginId: z.string().optional(), required: z.array(z.string()).default([]) }).strict();
export type PluginMediaSourceGroup = z.infer<typeof mediaSourceGroupSchema>;

const RESERVED_ROUTE_SEGMENTS: ReadonlySet<string> = new Set([
  'settings',
  'panels',
  'commands',
  'navigation',
  'marketplace',
  'models',
  'usage',
  'gui-slots',
  'routes',
]);

export function normalizePluginRouteSubpath(subpath: string): string | undefined {
  if (subpath.includes('\\') || subpath.includes('\0') || /%(?:2f|5c|00)/i.test(subpath)) return undefined;
  const trimmed = subpath.replace(/^\/+/, '');
  if (trimmed.length === 0) return undefined;
  const segments = trimmed.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return undefined;
  if (RESERVED_ROUTE_SEGMENTS.has(segments[0]!.toLowerCase())) return undefined;
  return `/${segments.join('/')}`;
}

export interface PluginExtension {
  readonly engines?: { readonly kiki: string };
  readonly tier?: PluginExecutionTier;
  readonly slots?: readonly ExtensionSlotId[];
  readonly permissions?: PluginPermissions;
  readonly themes?: readonly PluginTheme[];
  readonly appearances?: readonly PluginAppearance[];
  readonly providerPresets?: readonly PluginProviderPreset[];
  readonly tools?: readonly PluginTool[];
  readonly sessionSources?: readonly SessionSourceDefinition[];
  readonly mediaProviders?: readonly MediaProviderDefinition[];
  readonly asrProviders?: readonly AsrProviderDefinition[];
  readonly harnessAccountSources?: readonly HarnessAccountSourceDefinition[];
  readonly harnessQuotaSources?: readonly HarnessQuotaSourceDefinition[];
  readonly imAdapters?: readonly PluginImAdapterDefinition[];
  readonly llmProviders?: readonly LlmProviderContributionDefinition[];
  readonly managedProcesses?: readonly ManagedProcessDefinition[];
  readonly providerQuotaSources?: readonly ProviderQuotaSourceDefinition[];
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly mediaSources?: readonly PluginMediaSourceGroup[];
  readonly mediaScriptProvider?: string;
  readonly panels?: readonly PluginPanel[];
  readonly guiSlots?: readonly PluginGuiSlotContribution[];
  readonly routes?: readonly PluginHttpRouteDescriptor[];
  readonly dynamicE12?: boolean;
  readonly promptContext?: boolean;
  readonly commands?: readonly PluginDeclarativeCommand[];
  readonly entry?: string;
  readonly activation?: 'app';
  readonly settings?: PluginSettings;
  readonly requestProjection?: PluginRequestProjection;
  /**
   * An extra management surface this package owns. The host offers it on the
   * plugin's own page, so a package with a surface is reached by installing
   * that package rather than through a global control.
   */
  readonly mediaSurface?: { readonly view: 'media' };
}

export async function parsePluginExtension(
  root: string,
  raw: unknown,
  diagnostics: PluginDiagnostic[],
  signal?: AbortSignal,
  pluginId?: string,
  hasOtherManifestContributions = false,
): Promise<PluginExtension | undefined> {
  checkAborted(signal);
  if (raw === undefined) return undefined;
  const envelope = z.object({
    engines: z.object({ kiki: z.string().min(1) }).strict().optional(),
    tier: executionTierSchema.optional(),
    slots: z.array(extensionSlotSchema).optional(),
    permissions: permissionSchema.optional(),
    themes: z.array(themeContributionSchema).optional(),
    appearances: z.array(pluginAppearanceContributionSchema).max(32).optional(),
    providerPresets: z.array(providerPresetSchema).optional(),
    tools: z.array(toolContributionSchema).optional(),
    sessionSources: z.array(sessionSourceDefinitionSchema).max(20).optional(),
    mediaProviders: z.array(mediaProviderDefinitionSchema).max(1000).optional(),
    asrProviders: z.array(asrProviderDefinitionSchema).max(1000).optional(),
    harnessAccountSources: z.array(harnessAccountSourceDefinitionSchema).max(20).optional(),
    harnessQuotaSources: z.array(harnessQuotaSourceDefinitionSchema).max(20).optional(),
    imAdapters: z.array(pluginImAdapterDefinitionSchema).max(20).optional(),
    llmProviders: z.array(llmProviderContributionDefinitionSchema).max(20).optional(),
    managedProcesses: z.array(managedProcessDefinitionSchema).optional(),
    providerQuotaSources: z.array(providerQuotaSourceDefinitionSchema).max(20).optional(),
    dependencies: z.record(z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/), z.string().refine((range) => validRange(range) !== null)).optional(),
    mediaSources: z.array(mediaSourceGroupSchema).max(1000).optional(),
    mediaScriptProvider: slug.optional(),
    panels: z.array(panelContributionSchema).optional(),
    guiSlots: z.array(pluginGuiSlotDeclarationSchema).max(64).optional(),
    routes: z.array(pluginHttpRouteDeclarationSchema).max(64).optional(),
    promptContext: z.boolean().optional(),
    commands: z.array(commandContributionSchema).optional(),
    entry: z.string().startsWith('./').optional(),
    activation: z.literal('app').optional(),
    settings: z.unknown().optional(),
    requestProjection: requestProjectionContributionSchema.optional(),
    prerequisites: z.unknown().optional(),
    mediaSurface: z.object({ view: z.literal('media') }).strict().optional(),
  }).strict().safeParse(raw);
  if (!envelope.success) {
    diagnostics.push({ severity: 'error', message: `Invalid x-kiki extension: ${envelope.error.message}` });
    return undefined;
  }
  const value = envelope.data;
  const hasOtherKikiContributions = value.themes !== undefined || value.appearances !== undefined || value.providerPresets !== undefined ||
    value.tools !== undefined || value.sessionSources !== undefined || value.mediaProviders !== undefined || value.asrProviders !== undefined || value.harnessAccountSources !== undefined || value.harnessQuotaSources !== undefined || value.imAdapters !== undefined || value.llmProviders !== undefined || value.providerQuotaSources !== undefined || value.dependencies !== undefined || value.panels !== undefined || value.guiSlots !== undefined || value.routes !== undefined || value.promptContext !== undefined || value.commands !== undefined ||
    value.slots !== undefined || value.entry !== undefined || value.requestProjection !== undefined || value.mediaSurface !== undefined;
  const hasContributions = hasOtherKikiContributions || value.settings !== undefined;
  if (hasContributions && value.engines === undefined) {
    diagnostics.push({ severity: 'error', message: 'x-kiki.engines.kiki is required for Kiki contributions' });
  }
  let parsedSettings: PluginSettings | undefined;
  if (value.settings !== undefined) {
    const settingsResult = settingsContributionSchema.safeParse(value.settings);
    if (settingsResult.success) {
      parsedSettings = settingsResult.data;
    } else if (hasOtherKikiContributions || hasOtherManifestContributions) {
      diagnostics.push({
        severity: 'warn',
        message: `Invalid x-kiki.settings (settings form disabled): ${settingsResult.error.message}`,
      });
    } else {
      diagnostics.push({
        severity: 'error',
        message: `Invalid x-kiki extension: ${settingsResult.error.message}`,
      });
    }
  }
  if (value.engines !== undefined && (validRange(value.engines.kiki) === null ||
    !satisfies(KIKI_PLUGIN_ENGINE_VERSION, value.engines.kiki))) {
    diagnostics.push({ severity: 'error', message: `Plugin requires Kiki ${value.engines.kiki}; engine is ${KIKI_PLUGIN_ENGINE_VERSION}` });
  }
  const hasManifestRoutes = (value.routes?.length ?? 0) > 0;
  const hasPromptContext = value.promptContext === true;
  if ((value.tools !== undefined || value.sessionSources !== undefined || value.mediaProviders !== undefined || value.asrProviders !== undefined || value.harnessAccountSources !== undefined || value.harnessQuotaSources !== undefined || value.imAdapters !== undefined || (value.llmProviders?.length ?? 0) > 0 || (value.providerQuotaSources?.length ?? 0) > 0 || value.slots !== undefined || value.activation !== undefined || hasManifestRoutes || hasPromptContext) && value.entry === undefined) {
    diagnostics.push({ severity: 'error', message: 'x-kiki.entry is required for executable contributions' });
  }
  for (const definitions of [value.sessionSources, value.mediaProviders, value.asrProviders, value.harnessAccountSources, value.harnessQuotaSources, value.imAdapters, value.llmProviders, value.providerQuotaSources, value.managedProcesses]) {
    if (new Set(definitions?.map((item) => item.id)).size !== (definitions?.length ?? 0)) {
      diagnostics.push({ severity: 'error', message: 'Duplicate executable contribution id' });
    }
  }
  for (const provider of value.mediaProviders ?? []) {
    const group = value.mediaSources?.find((item) => item.providerIds.includes(provider.id));
    const setting = provider.connectionSetting === undefined
      ? undefined
      : group === undefined || provider.connectionSetting.startsWith(group.settingsPrefix)
        ? provider.connectionSetting
        : group.settingsPrefix + provider.connectionSetting;
    if (setting !== undefined && parsedSettings?.schema.properties[setting]?.type !== 'string') {
      diagnostics.push({ severity: 'error', message: `Media provider ${provider.id} connectionSetting must name a declared string setting` });
    }
  }
  for (const provider of value.asrProviders ?? []) {
    if (provider.connectionSetting !== undefined && parsedSettings?.schema.properties[provider.connectionSetting]?.type !== 'string') {
      diagnostics.push({ severity: 'error', message: `ASR provider ${provider.id} connectionSetting must name a declared string setting` });
    }
  }
  const groups = value.mediaSources ?? [];
  const groupedIds = groups.flatMap((group) => group.providerIds);
  if (new Set(groups.map((group) => group.id)).size !== groups.length || new Set(groups.map((group) => group.settingsPrefix)).size !== groups.length || new Set(groupedIds).size !== groupedIds.length || groupedIds.some((id) => !value.mediaProviders?.some((provider) => provider.id === id))) diagnostics.push({ severity: 'error', message: 'Media source groups require unique ids, prefixes and declared providers' });
  for (const group of groups) {
    if (group.required.some((key) => parsedSettings?.schema.properties[group.settingsPrefix + key] === undefined)) diagnostics.push({ severity: 'error', message: `Media source ${group.id} required settings must be declared` });
  }
  if (value.mediaScriptProvider !== undefined && (!value.mediaProviders?.some((provider) => provider.id === value.mediaScriptProvider) || parsedSettings?.schema.properties['scriptSources']?.type !== 'string')) diagnostics.push({ severity: 'error', message: 'Media scripts require a declared provider and scriptSources string setting' });
  const resolvedEntry = value.entry === undefined ? undefined : await safePluginFile(root, value.entry, signal);
  checkAborted(signal);
  if (value.entry !== undefined && resolvedEntry === undefined) {
    diagnostics.push({ severity: 'error', message: 'x-kiki.entry must be an existing file inside the plugin' });
  }
  const themes: PluginTheme[] = [];
  for (const theme of value.themes ?? []) {
    checkAborted(signal);
    const file = await safePluginFile(root, theme.path, signal);
    checkAborted(signal);
    if (file === undefined) {
      diagnostics.push({ severity: 'error', message: `Theme ${theme.id} must reference a file inside the plugin` });
      continue;
    }
    try {
      checkAborted(signal);
      const bytes = await readFile(file, { signal });
      checkAborted(signal);
      if (bytes.byteLength > 64 * 1024) throw new Error('theme file exceeds 64 KiB');
      const skin = skinFileSchema.parse(JSON.parse(bytes.toString('utf8')));
      if (skin.id !== undefined && skin.id !== theme.id) throw new Error('theme id mismatch');
      if (skin.variants[theme.base] === undefined) throw new Error(`missing ${theme.base} variant`);
      themes.push({ ...theme, file: { ...skin, id: theme.id } });
    } catch (error) {
      checkAborted(signal);
      diagnostics.push({ severity: 'error', message: `Invalid theme ${theme.id}: ${(error as Error).message}` });
    }
  }
  const appearances = await resolvePluginAppearances(root, value.appearances ?? [], diagnostics, signal);
  checkAborted(signal);
  const panels: PluginPanel[] = [];
  if (value.panels?.length && value.permissions?.uiPanel !== true) {
    diagnostics.push({ severity: 'error', message: 'x-kiki.permissions.uiPanel is required for panel contributions' });
  }
  for (const panel of value.panels ?? []) {
    checkAborted(signal);
    const file = await safePluginFile(root, panel.path, signal);
    checkAborted(signal);
    let panelStat: Awaited<ReturnType<typeof stat>> | undefined;
    if (file !== undefined) {
      checkAborted(signal);
      panelStat = await stat(file);
      checkAborted(signal);
    }
    if (file === undefined || panelStat === undefined || panelStat.size > 256 * 1024) {
      diagnostics.push({ severity: 'error', message: `Panel ${panel.id} must reference an HTML file under 256 KiB inside the plugin` });
      continue;
    }
    const assetFiles: Record<string, string> = {};
    for (const asset of panel.assets ?? []) {
      checkAborted(signal);
      const resolved = await safePluginFile(root, asset, signal);
      checkAborted(signal);
      let assetStat: Awaited<ReturnType<typeof stat>> | undefined;
      if (resolved !== undefined) {
        checkAborted(signal);
        assetStat = await stat(resolved);
        checkAborted(signal);
      }
      if (resolved === undefined || assetStat === undefined || assetStat.size > 512 * 1024 ||
        !/\.(?:js|css|svg|png|webp)$/i.test(resolved)) {
        diagnostics.push({ severity: 'error', message: `Panel ${panel.id} asset ${asset} is invalid or exceeds 512 KiB` });
      } else assetFiles[asset.slice(2)] = resolved;
    }
    checkAborted(signal);
    panels.push({ ...panel, file, assetFiles });
  }
  for (const process of value.managedProcesses ?? []) {
    if (!value.permissions?.exec?.includes(process.command) || panels.length === 0 || !value.entry) {
      diagnostics.push({ severity: 'error', message: `Managed process ${process.id} requires an executable panel and exact permissions.exec grant` });
    }
  }
  for (const provider of value.llmProviders ?? []) {
    if (provider.schemaVersion === 2) {
      const binding = parsedSettings?.schema.properties[provider.bindingSetting];
      const alias = parsedSettings?.schema.properties[`plugin_${provider.bindingSetting}_secret`];
      if (value.permissions?.secrets !== true || binding?.type !== 'string' || !binding.secret || (alias && !alias.secret)) {
        diagnostics.push({ severity: 'error', message: `LLM provider ${provider.id} requires a declared secret bindingSetting and permissions.secrets` });
      }
    }
    if (provider.panelId !== undefined && !panels.some((panel) => panel.id === provider.panelId)) {
      diagnostics.push({ severity: 'error', message: `LLM provider ${provider.id} references unknown panel ${provider.panelId}` });
    }
  }
  for (const quotaSource of value.providerQuotaSources ?? []) {
    if (quotaSource.panelId !== undefined && !panels.some((panel) => panel.id === quotaSource.panelId)) {
      diagnostics.push({ severity: 'error', message: `Provider quota source ${quotaSource.id} references unknown panel ${quotaSource.panelId}` });
    }
  }
  const ownerId = pluginId?.trim() || path.basename(root).toLowerCase();
  const guiSlots: PluginGuiSlotContribution[] = [];
  const seenGuiSlotKeys = new Set<string>();
  for (const rawSlot of value.guiSlots ?? []) {
    if (rawSlot.pluginId !== undefined && rawSlot.pluginId !== ownerId) {
      diagnostics.push({ severity: 'error', message: `GUI slot ${rawSlot.id} pluginId must match ${ownerId}` });
      continue;
    }
    const slotKey = `${rawSlot.slot}:${rawSlot.id}`;
    if (seenGuiSlotKeys.has(slotKey)) {
      diagnostics.push({ severity: 'error', message: `Duplicate GUI slot ${slotKey}` });
      continue;
    }
    if (
      (rawSlot.slot === 'sidebar-panel' || rawSlot.slot === 'inspector-tab')
      && !panels.some((panel) => panel.id === rawSlot.panelId)
    ) {
      diagnostics.push({ severity: 'error', message: `GUI slot ${rawSlot.id} references unknown panel ${rawSlot.panelId}` });
      continue;
    }
    if (
      (
        rawSlot.slot === 'rail-item'
        || rawSlot.slot === 'empty-state-hero'
        || rawSlot.slot === 'header-accessory'
        || rawSlot.slot === 'sidebar-widget'
        || rawSlot.slot === 'conversation-decoration'
        || rawSlot.slot === 'message-footer'
      )
      && rawSlot.panelId !== undefined
      && !panels.some((panel) => panel.id === rawSlot.panelId)
    ) {
      diagnostics.push({ severity: 'error', message: `GUI slot ${rawSlot.id} references unknown panel ${rawSlot.panelId}` });
      continue;
    }
    seenGuiSlotKeys.add(slotKey);
    guiSlots.push({ ...rawSlot, pluginId: ownerId } as PluginGuiSlotContribution);
  }
  for (const panel of panels) {
    if (panel.slot === 'sidebar') {
      if (guiSlots.some((slot) => slot.slot === 'sidebar-panel' && slot.panelId === panel.id)) continue;
      const synthesizedId = `panel:${panel.id}`;
      const slotKey = `sidebar-panel:${synthesizedId}`;
      if (seenGuiSlotKeys.has(slotKey)) continue;
      seenGuiSlotKeys.add(slotKey);
      guiSlots.push({
        slot: 'sidebar-panel',
        pluginId: ownerId,
        id: synthesizedId,
        title: { default: panel.label },
        panelId: panel.id,
        bridge: 'kiki.panel.v1',
        order: 100,
      });
      continue;
    }
    if (panel.slot === 'rail') {
      if (guiSlots.some((slot) => slot.slot === 'rail-item' && slot.panelId === panel.id)) continue;
      const synthesizedId = `panel:${panel.id}`;
      const slotKey = `rail-item:${synthesizedId}`;
      if (seenGuiSlotKeys.has(slotKey)) continue;
      seenGuiSlotKeys.add(slotKey);
      guiSlots.push({
        slot: 'rail-item',
        pluginId: ownerId,
        id: synthesizedId,
        ...(panel.rail?.icon !== undefined ? { icon: panel.rail.icon } : {}),
        title: { default: panel.label },
        panelId: panel.id,
        openMode: panel.rail?.openMode ?? 'page',
        defaultPinned: panel.rail?.defaultPinned ?? true,
        dotTone: 'none',
        bridge: 'kiki.panel.v1',
        order: panel.rail?.order ?? 100,
      });
    }
  }
  const routes: PluginHttpRouteDescriptor[] = [];
  const seenRoutes = new Set<string>();
  for (const rawRoute of value.routes ?? []) {
    if (rawRoute.pluginId !== undefined && rawRoute.pluginId !== ownerId) {
      diagnostics.push({ severity: 'error', message: `Route ${rawRoute.method} ${rawRoute.subpath} pluginId must match ${ownerId}` });
      continue;
    }
    const normalizedSubpath = normalizePluginRouteSubpath(rawRoute.subpath);
    if (normalizedSubpath === undefined) {
      diagnostics.push({ severity: 'error', message: `Route ${rawRoute.method} ${rawRoute.subpath} has an invalid or reserved subpath` });
      continue;
    }
    const routeKey = `${rawRoute.method} ${normalizedSubpath}`;
    if (seenRoutes.has(routeKey)) {
      diagnostics.push({ severity: 'error', message: `Duplicate plugin route ${routeKey}` });
      continue;
    }
    seenRoutes.add(routeKey);
    routes.push({ ...rawRoute, pluginId: ownerId, subpath: normalizedSubpath });
  }
  const hasExplicitE12Slot = value.slots?.includes('E12:server-gui-slots') === true;
  let normalizedSlots = value.slots === undefined ? undefined : [...value.slots];
  if (hasManifestRoutes || hasPromptContext) {
    const slotSet = new Set<ExtensionSlotId>(normalizedSlots ?? []);
    if (hasManifestRoutes) slotSet.add('E12:server-gui-slots');
    if (hasPromptContext) slotSet.add('E5:prompt-context');
    normalizedSlots = [...slotSet];
  }
  const dynamicE12 = hasExplicitE12Slot ? true : hasManifestRoutes ? false : undefined;
  checkAborted(signal);
  return {
    engines: value.engines,
    tier: value.tier,
    slots: normalizedSlots,
    permissions: value.permissions,
    themes,
    appearances: appearances.length > 0 ? appearances : undefined,
    providerPresets: value.providerPresets,
    tools: value.tools,
    sessionSources: value.sessionSources,
    mediaProviders: value.mediaProviders,
    asrProviders: value.asrProviders,
    harnessAccountSources: value.harnessAccountSources,
    harnessQuotaSources: value.harnessQuotaSources,
    imAdapters: value.imAdapters,
    llmProviders: value.llmProviders,
    managedProcesses: value.managedProcesses,
    providerQuotaSources: value.providerQuotaSources,
    dependencies: value.dependencies,
    mediaSources: value.mediaSources,
    mediaScriptProvider: value.mediaScriptProvider,
    panels,
    guiSlots: guiSlots.length > 0 ? guiSlots : value.guiSlots !== undefined ? [] : undefined,
    routes: routes.length > 0 ? routes : value.routes !== undefined ? [] : undefined,
    dynamicE12,
    promptContext: value.promptContext,
    commands: value.commands,
    entry: resolvedEntry,
    activation: value.activation,
    settings: parsedSettings,
    requestProjection: value.requestProjection,
    mediaSurface: value.mediaSurface,
  };
}

async function safePluginFile(root: string, relative: string, signal?: AbortSignal): Promise<string | undefined> {
  checkAborted(signal);
  const base = await realpath(root);
  checkAborted(signal);
  const candidate = path.resolve(base, relative);
  let file: string | undefined;
  try {
    checkAborted(signal);
    file = await realpath(candidate);
    checkAborted(signal);
  } catch {
    checkAborted(signal);
    file = undefined;
  }
  if (file === undefined) return undefined;
  const within = path.relative(base, file);
  if (within.startsWith('..') || path.isAbsolute(within)) return undefined;
  checkAborted(signal);
  const fileStat = await stat(file);
  checkAborted(signal);
  return fileStat.isFile() ? file : undefined;
}

const APPEARANCE_CSS_EXT = /\.css$/i;
const APPEARANCE_FONT_EXT = /\.(?:woff2|woff|ttf|otf)$/i;
const APPEARANCE_ICON_EXT = /\.(?:svg|png|webp|ico)$/i;
const APPEARANCE_MEDIA_EXT = /\.(?:png|jpe?g|webp|avif|gif|mp4|webm)$/i;
const APPEARANCE_HTML_EXT = /\.html?$/i;

function normalizeAppearanceAssetPath(rel: string): string {
  return rel.replace(/^\.\//, '').replaceAll('\\', '/');
}

async function resolvePluginAppearances(
  root: string,
  declared: readonly PluginAppearanceContribution[],
  diagnostics: PluginDiagnostic[],
  signal?: AbortSignal,
): Promise<readonly PluginAppearance[]> {
  const out: PluginAppearance[] = [];
  const seen = new Set<string>();
  for (const item of declared) {
    checkAborted(signal);
    if (seen.has(item.id)) {
      diagnostics.push({ severity: 'error', message: `Duplicate appearance ${item.id}` });
      continue;
    }
    seen.add(item.id);
    const assetFiles: Record<string, string> = {};
    const revHash = createHash('sha256');
    revHash.update(JSON.stringify(item));
    let failed = false;

    const registerAsset = async (
      relPath: string,
      extPattern: RegExp,
      maxBytes: number,
      label: string,
    ): Promise<string | undefined> => {
      checkAborted(signal);
      const resolved = await safePluginFile(root, relPath, signal);
      checkAborted(signal);
      if (resolved === undefined || !extPattern.test(resolved)) {
        diagnostics.push({ severity: 'error', message: `Appearance ${item.id} ${label} is invalid (${relPath})` });
        failed = true;
        return undefined;
      }
      const info = await stat(resolved);
      checkAborted(signal);
      if (info.size > maxBytes) {
        diagnostics.push({ severity: 'error', message: `Appearance ${item.id} ${label} exceeds size limit (${relPath})` });
        failed = true;
        return undefined;
      }
      const assetKey = normalizeAppearanceAssetPath(relPath);
      assetFiles[assetKey] = resolved;
      revHash.update(`${assetKey}:${info.size}:${Math.floor(info.mtimeMs)}`);
      return assetKey;
    };

    let skin: SkinFile | undefined;
    if (item.theme !== undefined) {
      const themePath = await safePluginFile(root, item.theme, signal);
      checkAborted(signal);
      if (themePath === undefined) {
        diagnostics.push({ severity: 'error', message: `Appearance ${item.id} theme must reference a file inside the plugin` });
        failed = true;
      } else {
        try {
          const bytes = await readFile(themePath, { signal });
          checkAborted(signal);
          if (bytes.byteLength > 64 * 1024) throw new Error('theme file exceeds 64 KiB');
          skin = skinFileSchema.parse(JSON.parse(bytes.toString('utf8')));
          revHash.update(bytes);
        } catch (error) {
          checkAborted(signal);
          diagnostics.push({ severity: 'error', message: `Appearance ${item.id} theme is invalid: ${(error as Error).message}` });
          failed = true;
        }
      }
    }

    let previewAsset: string | undefined;
    if (item.preview !== undefined) {
      previewAsset = await registerAsset(item.preview, APPEARANCE_MEDIA_EXT, 25 * 1024 * 1024, 'preview');
    }

    const cssList = item.css === undefined ? [] : Array.isArray(item.css) ? item.css : [item.css];
    const cssAssets: string[] = [];
    for (const cssPath of cssList) {
      const key = await registerAsset(cssPath, APPEARANCE_CSS_EXT, 512 * 1024, 'css');
      if (key !== undefined) cssAssets.push(key);
    }

    const fonts: PluginAppearanceFontResolved[] = [];
    for (const font of item.fonts ?? []) {
      const key = await registerAsset(font.src, APPEARANCE_FONT_EXT, 10 * 1024 * 1024, `font ${font.family}`);
      if (key !== undefined) {
        fonts.push({
          family: font.family,
          assetPath: key,
          weight: font.weight,
          style: font.style,
        });
      }
    }

    const iconAssets: Record<string, string> = {};
    for (const [iconKey, iconPath] of Object.entries(item.icons ?? {})) {
      const key = await registerAsset(iconPath, APPEARANCE_ICON_EXT, 512 * 1024, `icon ${iconKey}`);
      if (key !== undefined) iconAssets[iconKey] = key;
    }

    const resolveBgVariant = async (
      variant: PluginAppearanceBackgroundVariant | undefined,
      label: string,
    ): Promise<PluginAppearanceBackgroundVariant | undefined> => {
      if (variant === undefined) return undefined;
      const media: string[] = [];
      for (const mediaPath of variant.media ?? []) {
        const key = await registerAsset(mediaPath, APPEARANCE_MEDIA_EXT, 100 * 1024 * 1024, `${label} media`);
        if (key !== undefined) media.push(`./${key}`);
      }
      let poster: string | undefined;
      if (variant.poster !== undefined) {
        const key = await registerAsset(variant.poster, APPEARANCE_MEDIA_EXT, 25 * 1024 * 1024, `${label} poster`);
        if (key !== undefined) poster = `./${key}`;
      }
      let dynamic = variant.dynamic;
      if (dynamic?.entry !== undefined) {
        const key = await registerAsset(dynamic.entry, APPEARANCE_HTML_EXT, 512 * 1024, `${label} dynamic entry`);
        if (key !== undefined) dynamic = { ...dynamic, entry: `./${key}` };
      }
      return {
        ...variant,
        ...(variant.media !== undefined ? { media } : {}),
        ...(poster !== undefined ? { poster } : {}),
        ...(dynamic !== undefined ? { dynamic } : {}),
      };
    };

    let background: PluginAppearance['background'];
    if (item.background !== undefined) {
      const light = await resolveBgVariant(item.background.light, 'background.light');
      const dark = await resolveBgVariant(item.background.dark, 'background.dark');
      background = { ...(light !== undefined ? { light } : {}), ...(dark !== undefined ? { dark } : {}) };
    }

    let dynamicBackground = item.dynamicBackground;
    if (dynamicBackground?.entry !== undefined) {
      const key = await registerAsset(dynamicBackground.entry, APPEARANCE_HTML_EXT, 512 * 1024, 'dynamicBackground.entry');
      if (key !== undefined) dynamicBackground = { ...dynamicBackground, entry: `./${key}` };
    }

    if (failed) continue;
    out.push({
      id: item.id,
      name: item.name,
      description: item.description,
      author: item.author,
      revision: revHash.digest('hex').slice(0, 16),
      previewAsset,
      skin,
      cssAssets,
      fonts,
      iconAssets,
      codeTheme: item.codeTheme ?? skin?.codeTheme,
      background,
      dynamicBackground,
      settings: item.settings ?? [],
      assetFiles,
    });
  }
  return out;
}
