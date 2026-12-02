import { z } from 'zod';

export const browserIdSchema = /* @__PURE__ */ z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
const common = { name: z.string().trim().min(1).max(256), enabled: z.boolean().default(true), driverPath: z.string().min(1).optional() };
const path = /* @__PURE__ */ z.string().min(1);
const endpoint = /* @__PURE__ */ z.string().max(8192).refine((value) => {
  try { return ['http:', 'https:', 'ws:', 'wss:'].includes(new URL(value).protocol) && !/[\r\n\0]/.test(value); }
  catch { return false; }
});
export const browserEndpointEditSchema = /* @__PURE__ */ z.discriminatedUnion('action', [
  z.object({ action: z.literal('keep') }).strict(),
  z.object({ action: z.literal('set'), value: endpoint }).strict(),
]);
export const browserConnectionInputSchema = /* @__PURE__ */ z.discriminatedUnion('type', [
  z.object({ name: common.name, enabled: common.enabled, type: z.literal('codex-extension'), runtimeRoot: path, browserId: z.string().min(1).max(512) }).strict(),
  z.object({ ...common, type: z.literal('agent-browser-profile'), profilePath: path.optional(), executablePath: path.optional(), headed: z.boolean().optional() }).strict(),
  z.object({ ...common, type: z.literal('agent-browser-cdp'), endpoint: browserEndpointEditSchema }).strict(),
  z.object({ ...common, type: z.literal('kimi-webbridge') }).strict(),
  z.object({ name: common.name, enabled: common.enabled, type: z.literal('webbridge-command') }).strict(),
  z.object({
    name: common.name, enabled: common.enabled, type: z.literal('ego-lite'),
    cliPath: path.optional(), profileId: z.string().trim().min(1).max(256).optional(), serverName: z.string().trim().min(1).max(256).optional(),
    sshHost: z.string().trim().min(1).max(128).refine((value) => !/[\r\n\0]/.test(value)).optional(),
  }).strict(),
]);
export type BrowserConnectionInput = z.infer<typeof browserConnectionInputSchema>;
export const browserConnectionSchema = /* @__PURE__ */ z.object({
  id: browserIdSchema, ...common, type: z.enum(['agent-browser-profile', 'agent-browser-cdp', 'kimi-webbridge', 'codex-extension', 'ego-lite', 'webbridge-command']),
  runtimeRoot: path.optional(), browserId: z.string().optional(),
  profilePath: path.optional(), executablePath: path.optional(), headed: z.boolean().optional(),
  endpointDisplay: z.string().optional(), endpointConfigured: z.boolean().optional(),
  cliPath: path.optional(), profileId: z.string().min(1).max(256).optional(), serverName: z.string().min(1).max(256).optional(),
  sshHost: z.string().min(1).max(128).optional(),
}).strict();
export type BrowserConnection = z.infer<typeof browserConnectionSchema>;
export const controlSettingSourceSchema = /* @__PURE__ */ z.enum(['default', 'preset', 'base', 'home', 'local', 'env', 'memory']);
export type ControlSettingSource = z.infer<typeof controlSettingSourceSchema>;
export const browserSourceIdSchema = /* @__PURE__ */ z.enum(['kimi-webbridge', 'independent-browser', 'codex-browser', 'ego-lite']);
export type BrowserSourceId = z.infer<typeof browserSourceIdSchema>;
/**
 * Stable browser-control save/read contract.
 * `enabled` maps the existing `native_browser` flag. `allowedBrowsers` is the
 * multi-select allow set and is never derived from `defaultBrowser`.
 * `allowedBrowsersConfigured: false` means the set was never saved (operations
 * follow each connection's own `enabled`). An explicit empty array allows
 * list/discover only.
 */
export const browserControlSettingsSchema = /* @__PURE__ */ z.object({
  enabled: z.boolean(),
  enabledSource: controlSettingSourceSchema,
  allowedBrowsers: z.array(browserIdSchema),
  allowedBrowsersConfigured: z.boolean(),
  allowedBrowsersSource: controlSettingSourceSchema,
  disabledSources: z.array(browserSourceIdSchema).optional(),
}).strict();
export type BrowserControlSettings = z.infer<typeof browserControlSettingsSchema>;
export const browserControlSettingsPatchSchema = /* @__PURE__ */ z.object({
  enabled: z.boolean().nullable().optional(),
  allowed_browsers: z.array(browserIdSchema).nullable().optional(),
  disabled_sources: z.array(browserSourceIdSchema).nullable().optional(),
}).strict();
export type BrowserControlSettingsPatch = z.infer<typeof browserControlSettingsPatchSchema>;
export const browserConnectionsSchema = /* @__PURE__ */ z.object({ connections: z.array(browserConnectionSchema), defaultBrowser: browserIdSchema.optional() });
export type BrowserConnections = z.infer<typeof browserConnectionsSchema>;
export const browserConnectionResponseSchema = /* @__PURE__ */ z.object({ connection: browserConnectionSchema });
export const browserDefaultInputSchema = /* @__PURE__ */ z.object({ browser: browserIdSchema.optional() }).strict();

export const browserFailureSchema = /* @__PURE__ */ z.object({
  code: z.enum(['browser.invalid', 'browser.not_found', 'browser.disabled', 'browser.disconnected', 'browser.execution_failed', 'browser.busy', 'browser.version', 'browser.target', 'browser.requires_action', 'browser.unsupported']),
  reason: z.enum(['feature_disabled', 'connection_disabled', 'not_allowed', 'outcome_unknown']).optional(),
}).strict();
export type BrowserFailure = z.infer<typeof browserFailureSchema>;
export const browserStatusSchema = /* @__PURE__ */ z.object({
  failure: browserFailureSchema.optional(),
  browser: browserIdSchema,
  state: z.enum(['idle', 'connecting', 'ready', 'running', 'stopping', 'disconnected', 'failed', 'unconfirmed', 'requires_action', 'unsupported']),
  executionHost: z.string(), runtimeSession: z.string().optional(), generation: z.number().int(),
  checkedAt: z.string().optional(), driverVersion: z.string().optional(), error: z.string().optional(),
  currentCall: z.object({ sessionId: z.string(), agentId: z.string(), tool: z.string(), tab: z.string().optional() }).optional(),
  ownership: z.enum(['managed-profile', 'external-browser']).optional(), profilePath: z.string().optional(),
}).strict();
export type BrowserStatus = z.infer<typeof browserStatusSchema>;
export const browserControlListSchema = /* @__PURE__ */ browserControlSettingsSchema.extend({
  connections: z.array(browserConnectionSchema.extend({ status: browserStatusSchema })), defaultBrowser: browserIdSchema.optional(),
});
export type BrowserControlList = z.infer<typeof browserControlListSchema>;

export const browserTabSchema = /* @__PURE__ */ z.object({
  tabId: z.string(), targetId: z.string(), title: z.string().optional(), url: z.string().optional(), active: z.boolean().optional(), label: z.string().optional(),
});
export type BrowserTab = z.infer<typeof browserTabSchema>;
export const browserTabsResponseSchema = /* @__PURE__ */ z.object({ browser: browserIdSchema, status: browserStatusSchema, tabs: z.array(browserTabSchema) });
export type BrowserTabsResponse = z.infer<typeof browserTabsResponseSchema>;
export const browserCatalogQuerySchema = /* @__PURE__ */ z.object({ includeSchema: z.enum(['true', 'false']).optional() }).strict();
export const browserCatalogResponseSchema = /* @__PURE__ */ z.object({
  browser: browserIdSchema, status: browserStatusSchema, backendToolCount: z.number().int(),
  contextIsolation: z.enum(['opaque-context-through-window', 'official-extension-tab-ids', 'main-frame-only', 'extension-command-session']),
  capabilities: z.array(z.object({ name: z.string(), description: z.string(), group: z.string(), surface: z.enum(['operation', 'lifecycle', 'administrative']), inputSchema: z.unknown().optional() })),
});
export type BrowserCatalogResponse = z.infer<typeof browserCatalogResponseSchema>;
