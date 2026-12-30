import { z } from 'zod';
import { pluginPanelBridgeRequestSchema, pluginPanelDocumentSchema } from './rest/plugin';

export const pluginPanelMountSchema = z.object({ panel_grant: z.uuid() });
export const pluginPanelTicketSchema = z.object({ panel_ticket: z.uuid().optional() });
export const pluginPanelHostDocumentSchema = pluginPanelDocumentSchema.extend(pluginPanelTicketSchema.shape);
export const pluginPanelHostRequestSchema = pluginPanelBridgeRequestSchema.and(z.object({
  panel_grant: pluginPanelMountSchema.shape.panel_grant.optional(),
  session_id: z.string().min(1).optional(),
  workspace_id: z.string().min(1).optional(),
}));
export type PluginPanelHostRequest = z.infer<typeof pluginPanelHostRequestSchema>;

/** Localized display text map keyed by locale tag (`en`, `zh`, etc.). */
export const pluginLocalizedTextSchema = /* @__PURE__ */ z.object({
  default: z.string().min(1).max(240),
  zh: z.string().min(1).max(240).optional(),
  en: z.string().min(1).max(240).optional(),
}).strict();
export type PluginLocalizedText = z.infer<typeof pluginLocalizedTextSchema>;

/** Declarative action executed when a user interacts with a plugin GUI slot item. */
export const pluginSlotActionSchema = /* @__PURE__ */ z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('insert_prompt'),
    text: z.string().min(1).max(16_384),
    submit: z.boolean().optional(),
  }).strict(),
  z.object({
    kind: z.literal('invoke_plugin_route'),
    method: z.enum(['GET', 'POST', 'PUT', 'DELETE']),
    subpath: z.string().regex(/^\/[a-zA-Z0-9/_-]{1,120}$/),
    body: z.record(z.string(), z.unknown()).optional(),
  }).strict(),
  z.object({
    kind: z.literal('open_plugin_panel'),
    panelId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  }).strict(),
  z.object({
    kind: z.literal('open_settings_section'),
    sectionId: z.string().min(1).max(64),
  }).strict(),
]);
export type PluginSlotAction = z.infer<typeof pluginSlotActionSchema>;

/** Slot 1: Composer toolbar badge or compact action button. */
export const pluginComposerToolbarSlotSchema = /* @__PURE__ */ z.object({
  slot: z.literal('composer-toolbar'),
  pluginId: z.string().min(1),
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  icon: z.string().min(1).max(64).optional(),
  label: pluginLocalizedTextSchema,
  tooltip: pluginLocalizedTextSchema.optional(),
  tone: z.enum(['neutral', 'accent', 'warning']).default('neutral'),
  badgeText: z.string().max(24).optional(),
  order: z.number().int().min(-1000).max(1000).default(0),
  action: pluginSlotActionSchema,
}).strict();

/** Slot 2: Status-bar capsule displaying concise live plugin telemetry or mode state. */
export const pluginStatusCapsuleSlotSchema = /* @__PURE__ */ z.object({
  slot: z.literal('status-capsule'),
  pluginId: z.string().min(1),
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  icon: z.string().min(1).max(64).optional(),
  label: pluginLocalizedTextSchema,
  valueText: z.string().max(32).optional(),
  dotTone: z.enum(['idle', 'active', 'ok', 'warn', 'error']).default('idle'),
  order: z.number().int().min(-1000).max(1000).default(0),
  action: pluginSlotActionSchema.optional(),
}).strict();

/** Slot 3: Message hover/context action menu entry. */
export const pluginMessageActionSlotSchema = /* @__PURE__ */ z.object({
  slot: z.literal('message-action'),
  pluginId: z.string().min(1),
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  icon: z.string().min(1).max(64).optional(),
  label: pluginLocalizedTextSchema,
  appliesToRoles: z.array(z.enum(['user', 'assistant'])).min(1),
  order: z.number().int().min(-1000).max(1000).default(0),
  action: pluginSlotActionSchema,
}).strict();

/** Slot 4: Slash command palette declarative item contributed by a plugin. */
export const pluginSlashCommandSlotSchema = /* @__PURE__ */ z.object({
  slot: z.literal('slash-command'),
  pluginId: z.string().min(1),
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  icon: z.string().min(1).max(64).optional(),
  command: z.string().regex(/^[a-z0-9][a-z0-9:-]{0,63}$/),
  description: pluginLocalizedTextSchema,
  argumentHint: pluginLocalizedTextSchema.optional(),
  needsSession: z.boolean().default(false),
  action: pluginSlotActionSchema,
}).strict();

/** Slot 5: Native Settings page declarative section descriptor. */
export const pluginSettingsSectionSlotSchema = /* @__PURE__ */ z.object({
  slot: z.literal('settings-section'),
  pluginId: z.string().min(1),
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  icon: z.string().min(1).max(64).optional(),
  title: pluginLocalizedTextSchema,
  subtitle: pluginLocalizedTextSchema.optional(),
  order: z.number().int().min(-1000).max(1000).default(0),
}).strict();

/** Declarative field mapping for custom tool card semantic rendering (Slot 6). */
export const pluginToolCardFieldSpecSchema = /* @__PURE__ */ z.object({
  label: pluginLocalizedTextSchema,
  sourcePath: z.string().min(1).max(120),
  format: z.enum(['inline-text', 'code', 'file-path', 'badge', 'key-value', 'diff']).default('inline-text'),
}).strict();

/** Slot 6: Declarative custom tool-card renderer avoiding untrusted JSX execution in the main renderer. */
export const pluginToolCardRendererSlotSchema = /* @__PURE__ */ z.object({
  slot: z.literal('tool-card-renderer'),
  pluginId: z.string().min(1),
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  icon: z.string().min(1).max(64).optional(),
  toolNames: z.array(z.string().min(1).max(128)).min(1).max(64),
  actionVerb: pluginLocalizedTextSchema,
  targetFieldPath: z.string().max(120).optional(),
  summaryFields: z.array(pluginToolCardFieldSpecSchema).max(6).default([]),
  detailFields: z.array(pluginToolCardFieldSpecSchema).max(8).default([]),
}).strict();

/** Slot 7 & 8: Declarative sidebar panel or inspector tab mounted over the sandboxed `kiki.panel.v1` bridge. */
export const pluginSandboxedPanelSlotSchema = /* @__PURE__ */ z.object({
  slot: z.enum(['sidebar-panel', 'inspector-tab']),
  pluginId: z.string().min(1),
  id: z.string().regex(/^[a-z0-9][a-z0-9:-]{0,63}$/),
  icon: z.string().min(1).max(64).optional(),
  title: pluginLocalizedTextSchema,
  panelId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  bridge: z.literal('kiki.panel.v1').default('kiki.panel.v1'),
  order: z.number().int().min(-1000).max(1000).default(0),
}).strict();

/** Slot 9: Leftmost AppRail global/infrastructure plugin item with optional live status dot and badge. */
export const pluginRailItemSlotSchema = /* @__PURE__ */ z.object({
  slot: z.literal('rail-item'),
  pluginId: z.string().min(1),
  id: z.string().regex(/^[a-z0-9][a-z0-9:-]{0,63}$/),
  icon: z.string().min(1).max(64).optional(),
  title: pluginLocalizedTextSchema,
  tooltip: pluginLocalizedTextSchema.optional(),
  panelId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional(),
  openMode: z.enum(['page', 'workspace']).default('page'),
  defaultPinned: z.boolean().default(true),
  dotTone: z.enum(['none', 'idle', 'active', 'ok', 'warn', 'error']).default('none'),
  badgeText: z.string().max(12).optional(),
  bridge: z.literal('kiki.panel.v1').default('kiki.panel.v1'),
  order: z.number().int().min(-1000).max(1000).default(100),
  action: pluginSlotActionSchema.optional(),
}).strict();

/** Slot 10: Empty-state hero card/banner rendered on the new-session screen. */
export const pluginEmptyStateHeroSlotSchema = /* @__PURE__ */ z.object({
  slot: z.literal('empty-state-hero'),
  pluginId: z.string().min(1),
  id: z.string().regex(/^[a-z0-9][a-z0-9:-]{0,63}$/),
  icon: z.string().min(1).max(64).optional(),
  title: pluginLocalizedTextSchema,
  subtitle: pluginLocalizedTextSchema.optional(),
  badgeText: z.string().max(32).optional(),
  tone: z.enum(['neutral', 'accent', 'warning']).default('neutral'),
  panelId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional(),
  order: z.number().int().min(-1000).max(1000).default(0),
  action: pluginSlotActionSchema.optional(),
}).strict();

/** Slot 11: Header accessory pill/button rendered in the workspace header bar. */
export const pluginHeaderAccessorySlotSchema = /* @__PURE__ */ z.object({
  slot: z.literal('header-accessory'),
  pluginId: z.string().min(1),
  id: z.string().regex(/^[a-z0-9][a-z0-9:-]{0,63}$/),
  icon: z.string().min(1).max(64).optional(),
  label: pluginLocalizedTextSchema,
  tooltip: pluginLocalizedTextSchema.optional(),
  badgeText: z.string().max(24).optional(),
  tone: z.enum(['neutral', 'accent', 'warning']).default('neutral'),
  panelId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional(),
  defaultDock: z.enum(['left', 'right']).default('right'),
  order: z.number().int().min(-1000).max(1000).default(0),
  action: pluginSlotActionSchema.optional(),
}).strict();

/** Slot 12: Compact widget card rendered in the left sidebar (top or bottom dock). */
export const pluginSidebarWidgetSlotSchema = /* @__PURE__ */ z.object({
  slot: z.literal('sidebar-widget'),
  pluginId: z.string().min(1),
  id: z.string().regex(/^[a-z0-9][a-z0-9:-]{0,63}$/),
  icon: z.string().min(1).max(64).optional(),
  title: pluginLocalizedTextSchema,
  body: pluginLocalizedTextSchema.optional(),
  badgeText: z.string().max(24).optional(),
  tone: z.enum(['neutral', 'accent', 'warning']).default('neutral'),
  panelId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional(),
  defaultDock: z.enum(['top', 'bottom']).default('bottom'),
  order: z.number().int().min(-1000).max(1000).default(0),
  action: pluginSlotActionSchema.optional(),
}).strict();

/** Slot 13: Ambient decoration strip/banner mounted inside the conversation workspace. */
export const pluginConversationDecorationSlotSchema = /* @__PURE__ */ z.object({
  slot: z.literal('conversation-decoration'),
  pluginId: z.string().min(1),
  id: z.string().regex(/^[a-z0-9][a-z0-9:-]{0,63}$/),
  icon: z.string().min(1).max(64).optional(),
  title: pluginLocalizedTextSchema.optional(),
  text: pluginLocalizedTextSchema.optional(),
  badgeText: z.string().max(32).optional(),
  tone: z.enum(['neutral', 'accent', 'warning']).default('neutral'),
  panelId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional(),
  defaultDock: z.enum(['top', 'bottom']).default('top'),
  order: z.number().int().min(-1000).max(1000).default(0),
  action: pluginSlotActionSchema.optional(),
}).strict();

/** Slot 14: Lightweight footer badge/chip rendered beneath individual messages. */
export const pluginMessageFooterSlotSchema = /* @__PURE__ */ z.object({
  slot: z.literal('message-footer'),
  pluginId: z.string().min(1),
  id: z.string().regex(/^[a-z0-9][a-z0-9:-]{0,63}$/),
  icon: z.string().min(1).max(64).optional(),
  label: pluginLocalizedTextSchema,
  badgeText: z.string().max(24).optional(),
  tone: z.enum(['neutral', 'accent', 'warning']).default('neutral'),
  appliesToRoles: z.array(z.enum(['user', 'assistant'])).min(1).default(['assistant']),
  panelId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional(),
  order: z.number().int().min(-1000).max(1000).default(0),
  action: pluginSlotActionSchema.optional(),
}).strict();

/** Discriminated union of all declarative GUI extension slots (E12). */
export const pluginGuiSlotContributionSchema = /* @__PURE__ */ z.discriminatedUnion('slot', [
  pluginComposerToolbarSlotSchema,
  pluginStatusCapsuleSlotSchema,
  pluginMessageActionSlotSchema,
  pluginSlashCommandSlotSchema,
  pluginSettingsSectionSlotSchema,
  pluginToolCardRendererSlotSchema,
  pluginSandboxedPanelSlotSchema,
  pluginRailItemSlotSchema,
  pluginEmptyStateHeroSlotSchema,
  pluginHeaderAccessorySlotSchema,
  pluginSidebarWidgetSlotSchema,
  pluginConversationDecorationSlotSchema,
  pluginMessageFooterSlotSchema,
]);
export type PluginGuiSlotContribution = z.infer<typeof pluginGuiSlotContributionSchema>;

/** Manifest/runtime GUI slot declaration allowing `pluginId` to be omitted and stamped by the host. */
export const pluginGuiSlotDeclarationSchema = /* @__PURE__ */ z.discriminatedUnion('slot', [
  pluginComposerToolbarSlotSchema.extend({ pluginId: z.string().min(1).optional() }).strict(),
  pluginStatusCapsuleSlotSchema.extend({ pluginId: z.string().min(1).optional() }).strict(),
  pluginMessageActionSlotSchema.extend({ pluginId: z.string().min(1).optional() }).strict(),
  pluginSlashCommandSlotSchema.extend({ pluginId: z.string().min(1).optional() }).strict(),
  pluginSettingsSectionSlotSchema.extend({ pluginId: z.string().min(1).optional() }).strict(),
  pluginToolCardRendererSlotSchema.extend({ pluginId: z.string().min(1).optional() }).strict(),
  pluginSandboxedPanelSlotSchema.extend({ pluginId: z.string().min(1).optional() }).strict(),
  pluginRailItemSlotSchema.extend({ pluginId: z.string().min(1).optional() }).strict(),
  pluginEmptyStateHeroSlotSchema.extend({ pluginId: z.string().min(1).optional() }).strict(),
  pluginHeaderAccessorySlotSchema.extend({ pluginId: z.string().min(1).optional() }).strict(),
  pluginSidebarWidgetSlotSchema.extend({ pluginId: z.string().min(1).optional() }).strict(),
  pluginConversationDecorationSlotSchema.extend({ pluginId: z.string().min(1).optional() }).strict(),
  pluginMessageFooterSlotSchema.extend({ pluginId: z.string().min(1).optional() }).strict(),
]);
export type PluginGuiSlotDeclaration = z.infer<typeof pluginGuiSlotDeclarationSchema>;

/** Descriptor for an authenticated `/api/plugins/:pluginId/*` HTTP route (E12). */
export const pluginHttpRouteDescriptorSchema = /* @__PURE__ */ z.object({
  pluginId: z.string().min(1),
  method: z.enum(['GET', 'POST', 'PUT', 'DELETE']),
  subpath: z.string().regex(/^\/[a-zA-Z0-9/_:-]{1,120}$/),
  scopeAcl: z.enum(['global', 'space', 'session']).default('session'),
  maxBodyBytes: z.number().int().min(0).max(4 * 1024 * 1024).default(262_144),
}).strict();
export type PluginHttpRouteDescriptor = z.infer<typeof pluginHttpRouteDescriptorSchema>;

/** Manifest/runtime HTTP route declaration allowing `pluginId` to be omitted and stamped by the host. */
export const pluginHttpRouteDeclarationSchema = /* @__PURE__ */ pluginHttpRouteDescriptorSchema
  .extend({ pluginId: z.string().min(1).optional() })
  .strict();
export type PluginHttpRouteDeclaration = z.infer<typeof pluginHttpRouteDeclarationSchema>;

/** Descriptor for an authenticated WebSocket topic broadcast under `event.plugin.topic` (E12). */
export const pluginWsTopicDescriptorSchema = /* @__PURE__ */ z.object({
  pluginId: z.string().min(1),
  topic: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
  scopeAcl: z.enum(['global', 'space', 'session']).default('session'),
}).strict();
export type PluginWsTopicDescriptor = z.infer<typeof pluginWsTopicDescriptorSchema>;

/** Runtime WebSocket topic declaration allowing `pluginId` to be omitted and stamped by the host. */
export const pluginWsTopicDeclarationSchema = /* @__PURE__ */ pluginWsTopicDescriptorSchema
  .extend({ pluginId: z.string().min(1).optional() })
  .strict();
export type PluginWsTopicDeclaration = z.infer<typeof pluginWsTopicDeclarationSchema>;

/** Wire event pushed over `/api/ws` for subscribed plugin topics. */
export const pluginWsTopicEventSchema = /* @__PURE__ */ z.object({
  type: z.literal('event.plugin.topic'),
  plugin_id: z.string().min(1),
  topic: z.string().min(1),
  session_id: z.string().min(1).optional(),
  space_id: z.string().min(1).optional(),
  payload: z.unknown(),
}).strict();
export type PluginWsTopicEvent = z.infer<typeof pluginWsTopicEventSchema>;

/** REST response schema for `GET /api/plugins/gui-slots`. */
export const listPluginGuiSlotsResponseSchema = /* @__PURE__ */ z.object({
  slots: z.array(pluginGuiSlotContributionSchema),
}).strict();
export type ListPluginGuiSlotsResponse = z.infer<typeof listPluginGuiSlotsResponseSchema>;
