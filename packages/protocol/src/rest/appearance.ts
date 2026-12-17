/**
 * REST surface for appearance packs, plus a one-shot background importer.
 *
 *   GET    /appearance/packs                           list installed packs
 *   GET    /appearance/packs/{pack_id}                 one manifest
 *   GET    /appearance/packs/{pack_id}/files/{file}    one declared pack file (Range)
 *   POST   /appearance/packs[?replace=true]            install from a zip body
 *   DELETE /appearance/packs/{pack_id}                 remove an installed pack
 *   GET    /appearance/packs/{pack_id}/export          the pack as a zip
 *   POST   /appearance/fetch                           import one background from a URL
 *
 * Packs are directories next to the skin files: `<KIKI_HOME>/themes/<id>/`
 * holding `kiki-pack.json` and its media. Simple-mode backgrounds (a picture
 * the user picks) never touch the server: they are a per-device choice, like
 * the rest of the appearance page, and the GUI keeps their bytes locally.
 */

import { z } from 'zod';

import {
  APPEARANCE_PACK_ID_PATTERN,
  PACK_FILE_PATTERN,
  appearancePackSchema,
  dynamicBackgroundConfigSchema,
  pluginAppearanceBackgroundVariantSchema,
  pluginAppearanceCodeThemeSchema,
  pluginAppearanceSettingSchema,
} from '../appearance';
import { resolvedSkinFileSchema } from '../skin';

export const appearancePackSummarySchema = /* @__PURE__ */ z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  author: z.string().optional(),
  license: z.string().optional(),
  variants: z.array(z.enum(['light', 'dark'])),
  /** Whether the pack also sets colors (a skin), or only media. */
  hasSkin: z.boolean(),
  /** Whether any variant plays a video. */
  hasVideo: z.boolean(),
  /** Sum of the pack's files on disk, in bytes. */
  bytes: z.number().int().nonnegative(),
  /** Content revision digest so same-id pack replacements invalidate client media caches. */
  revision: z.string().optional(),
});
export type AppearancePackSummary = z.infer<typeof appearancePackSummarySchema>;

export const listAppearancePacksResponseSchema = /* @__PURE__ */ z.object({
  items: z.array(appearancePackSummarySchema),
  /** Absolute packs directory on the server host. */
  directory: z.string(),
  skipped: z.array(z.object({ file: z.string(), reason: z.string() })),
});
export type ListAppearancePacksResponse = z.infer<typeof listAppearancePacksResponseSchema>;

export const getAppearancePackResponseSchema = /* @__PURE__ */ z.object({
  pack: appearancePackSchema,
  bytes: z.number().int().nonnegative(),
  revision: z.string().optional(),
});
export type GetAppearancePackResponse = z.infer<typeof getAppearancePackResponseSchema>;

/** Resolved plugin-contributed appearance served by `GET /api/appearance/plugins`. */
export const pluginAppearanceWireFontSchema = /* @__PURE__ */ z.object({
  family: z.string(),
  assetPath: z.string(),
  weight: z.string().optional(),
  style: z.enum(['normal', 'italic', 'oblique']).optional(),
});

export const pluginAppearanceWireItemSchema = /* @__PURE__ */ z.object({
  /** Canonical resource id `<pluginId>:<appearanceId>`. */
  id: z.string(),
  pluginId: z.string(),
  pluginVersion: z.string().optional(),
  appearanceId: z.string(),
  name: z.string(),
  description: z.string().optional(),
  author: z.string().optional(),
  revision: z.string(),
  previewAsset: z.string().optional(),
  skin: resolvedSkinFileSchema.optional(),
  cssAssets: z.array(z.string()),
  fonts: z.array(pluginAppearanceWireFontSchema),
  iconAssets: z.record(z.string(), z.string()),
  codeTheme: pluginAppearanceCodeThemeSchema.optional(),
  background: z
    .object({
      light: pluginAppearanceBackgroundVariantSchema.optional(),
      dark: pluginAppearanceBackgroundVariantSchema.optional(),
    })
    .optional(),
  dynamicBackground: dynamicBackgroundConfigSchema.optional(),
  settings: z.array(pluginAppearanceSettingSchema),
  /** Whether the owning plugin also declares `x-kiki.settings` form fields. */
  hasPluginSettings: z.boolean(),
});
export type PluginAppearanceWireItem = z.infer<typeof pluginAppearanceWireItemSchema>;

export const listPluginAppearancesResponseSchema = /* @__PURE__ */ z.object({
  items: z.array(pluginAppearanceWireItemSchema),
});
export type ListPluginAppearancesResponse = z.infer<typeof listPluginAppearancesResponseSchema>;

export const pluginAppearanceAssetParamSchema = /* @__PURE__ */ z.object({
  plugin_id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
  '*': z.string().min(1).max(400),
});

export const installAppearancePackResponseSchema = /* @__PURE__ */ z.object({
  pack: appearancePackSummarySchema,
  /** True when an installed pack with the same id was replaced. */
  replaced: z.boolean(),
});
export type InstallAppearancePackResponse = z.infer<typeof installAppearancePackResponseSchema>;

export const appearancePackIdParamSchema = /* @__PURE__ */ z.object({
  pack_id: z.string().regex(APPEARANCE_PACK_ID_PATTERN),
});

export const appearancePackFileParamSchema = /* @__PURE__ */ z.object({
  pack_id: z.string().regex(APPEARANCE_PACK_ID_PATTERN),
  file: z.string().regex(PACK_FILE_PATTERN),
});

export const installAppearancePackQuerySchema = /* @__PURE__ */ z.object({
  /** `true` replaces an installed pack with the same id instead of refusing. */
  replace: z.enum(['true', 'false']).optional(),
});

/**
 * Import one background from a URL. The server fetches it (https only, public
 * addresses only, size-capped, type-sniffed) and returns the bytes; the GUI
 * keeps them on the device. A remote picture is copied once, never hot-linked,
 * so it cannot track launches and still shows offline.
 */
export const fetchAppearanceMediaBodySchema = /* @__PURE__ */ z.object({
  url: z.string().url().max(2048),
});
