import { z } from 'zod';

export const HTML_PREVIEW_SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox';

export const htmlPreviewNetworkModeSchema = /* @__PURE__ */ z.enum([
  'local-tree',
  'standalone-web',
  'trusted-hybrid',
]);
export type HtmlPreviewNetworkMode = z.infer<typeof htmlPreviewNetworkModeSchema>;

export const htmlPreviewRequestSchema = /* @__PURE__ */ z.object({
  path: z.string().min(1).optional(),
  root: z.string().min(1).optional(),
  workspace_root: z.string().min(1).optional(),
  session_id: z.string().min(1).optional(),
  file_id: z.string().min(1).optional(),
  source_id: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
  allow_external_resources: z.boolean().optional(),
}).strict();
export type HtmlPreviewRequest = z.infer<typeof htmlPreviewRequestSchema>;

export const htmlPreviewResponseSchema = /* @__PURE__ */ z.object({
  preview_id: z.string(),
  url: z.string(),
  expires_at: z.number(),
  sandbox: z.literal(HTML_PREVIEW_SANDBOX),
  network_mode: htmlPreviewNetworkModeSchema.optional(),
});
export type HtmlPreviewResponse = z.infer<typeof htmlPreviewResponseSchema>;
