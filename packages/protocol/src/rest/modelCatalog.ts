import { z } from 'zod';

import { modelAliasCatalogItemSchema } from '../modelAlias';
import {
  createModelRequestSchema,
  createProviderRequestSchema,
  discoveredModelSchema,
  discoveredProviderModelsSchema,
  getModelResponseSchema,
  modelCatalogItemSchema,
  modelEntitySchema,
  patchModelRequestSchema,
  patchProviderRequestSchema,
  providerCatalogItemSchema,
  providerRefreshChangeSchema,
  providerRefreshFailureSchema,
  providerWireTypeSchema,
} from '../modelCatalog';

export const listModelsResponseSchema = /* @__PURE__ */ z.object({
  items: z.array(modelCatalogItemSchema),
  aliases: z.array(modelAliasCatalogItemSchema).optional(),
});
export type ListModelsResponse = z.infer<typeof listModelsResponseSchema>;

export const listProvidersResponseSchema = /* @__PURE__ */ z.object({
  items: z.array(providerCatalogItemSchema),
});
export type ListProvidersResponse = z.infer<typeof listProvidersResponseSchema>;

/**
 * One provider entity: the connection projection plus the write token
 * (`revision`) the next PATCH must carry. Locally stored provider API keys
 * are returned for editing; env-backed credentials expose only the variable name.
 */
export const providerEntitySchema = /* @__PURE__ */ providerCatalogItemSchema.extend({
  revision: z.string().min(1),
});
export type ProviderEntity = z.infer<typeof providerEntitySchema>;

export const getProviderResponseSchema = providerEntitySchema;
export type GetProviderResponse = z.infer<typeof getProviderResponseSchema>;

export const patchProviderResponseSchema = /* @__PURE__ */ z.object({
  provider: providerCatalogItemSchema,
  revision: z.string().min(1),
});
export type PatchProviderResponse = z.infer<typeof patchProviderResponseSchema>;

export const createProviderResponseSchema = providerEntitySchema;
export type CreateProviderResponse = z.infer<typeof createProviderResponseSchema>;

export const createModelResponseSchema = modelEntitySchema;
export type CreateModelResponse = z.infer<typeof createModelResponseSchema>;

export const setDefaultModelResponseSchema = /* @__PURE__ */ z.object({
  default_model: z.string().min(1),
  model: modelCatalogItemSchema,
});
export type SetDefaultModelResponse = z.infer<typeof setDefaultModelResponseSchema>;

export const refreshOAuthProviderModelsResponseSchema = /* @__PURE__ */ z.object({
  changed: z.array(providerRefreshChangeSchema),
  unchanged: z.array(z.string().min(1)),
  failed: z.array(providerRefreshFailureSchema),
});
export type RefreshOAuthProviderModelsResponse = z.infer<
  typeof refreshOAuthProviderModelsResponseSchema
>;

export const refreshProviderModelsResponseSchema = /* @__PURE__ */ z.object({
  changed: z.array(providerRefreshChangeSchema),
  unchanged: z.array(z.string().min(1)),
  failed: z.array(providerRefreshFailureSchema),
  discovered: z.array(discoveredProviderModelsSchema).optional(),
});
export type RefreshProviderModelsResponse = z.infer<
  typeof refreshProviderModelsResponseSchema
>;

export const probeProviderRequestSchema = /* @__PURE__ */ z.object({
  type: providerWireTypeSchema,
  base_url: z.string().trim().min(1),
  api_key: z.string(),
}).strict();
export type ProbeProviderRequest = z.infer<typeof probeProviderRequestSchema>;

export const probeProviderResponseSchema = /* @__PURE__ */ z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    models: z.array(z.string().min(1)),
    details: z.array(discoveredModelSchema).optional(),
  }),
  z.object({
    ok: z.literal(false),
    error: z.object({
      kind: z.enum(['network', 'unauthorized', 'endpoint', 'other']),
      message: z.string().min(1),
      status: z.number().int().optional(),
    }),
  }),
]);
export type ProbeProviderResponse = z.infer<typeof probeProviderResponseSchema>;

export const providerConnectionTestResultSchema = /* @__PURE__ */ z.object({
  provider_id: z.string().min(1),
  model_id: z.string().min(1).optional(),
  ok: z.boolean(),
  checked_at: z.number().int().nonnegative(),
  duration_ms: z.number().nonnegative(),
  error_code: z.string().min(1).optional(),
  http_status: z.number().int().optional(),
  error: z.string().optional(),
});
export type ProviderConnectionTestResult = z.infer<typeof providerConnectionTestResultSchema>;

export const listProviderHealthResponseSchema = /* @__PURE__ */ z.object({
  items: z.array(providerConnectionTestResultSchema),
});
export type ListProviderHealthResponse = z.infer<typeof listProviderHealthResponseSchema>;

export {
  createModelRequestSchema,
  createProviderRequestSchema,
  getModelResponseSchema,
  patchModelRequestSchema,
  patchProviderRequestSchema,
};
