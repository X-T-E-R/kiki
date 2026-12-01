import type { Scope } from '@kiki/agent-core-v2';
import { IRecipeService } from '@kiki/agent-core-v2/app/recipes/recipes';
import { z } from 'zod';
import { recipeOptionValuesSchema, recipeExportSchema, recipeSummarySchema, recipeDetailSchema, recipePreviewSchema, recipeMarketSchema, recipePreviewInputSchema, recipeInstallInputSchema, recipeUpdateInputSchema, recipeForkInputSchema, recipeSaveLocalInputSchema, recipeRemoveInputSchema, recipeMarketInputSchema } from '@kiki/protocol';
import { okEnvelope, errEnvelope } from '../envelope';
import { defineRoute } from '../middleware/defineRoute';
import { mountRoute, type RouteHost } from '../middleware/routeHost';

export function registerRecipesRoutes(app: RouteHost, core: Scope): void {
  const service = () => core.accessor.get(IRecipeService);
  const run = async (id: string, reply: { send(payload: unknown): unknown }, action: () => Promise<unknown>) => {
    try { reply.send(okEnvelope(await action() ?? null, id)); }
    catch (error) {
      const failure = error as { code?: string; message?: string; details?: unknown };
      reply.send({ ...errEnvelope(failure.code === 'validation.failed' || failure.code === 'request.invalid' || failure.code === 'config.invalid' || failure.code === 'config.revision_conflict' ? 40001 : 50001, failure.message ?? 'Recipe operation failed', id), details: failure.details });
    }
  };
  mountRoute(app, defineRoute({ method: 'GET', path: '/recipes', success: { data: z.array(recipeSummarySchema) }, tags: ['recipes'] }, (req, reply) => run(req.id, reply, () => service().list())));
  const selection = z.string().transform((value, ctx) => {
    try { return JSON.parse(value) as unknown; }
    catch { ctx.addIssue({ code: 'custom', message: 'recipe_options must be a JSON boolean map' }); return z.NEVER; }
  }).pipe(recipeOptionValuesSchema).optional();
  mountRoute(app, defineRoute({ method: 'GET', path: '/recipes/{id}', params: z.object({ id: z.string() }), querystring: z.object({ recipe_options: selection }), success: { data: recipeDetailSchema.nullable() }, tags: ['recipes'] }, (req, reply) => run(req.id, reply, () => service().get(req.params.id, req.query.recipe_options))));
  mountRoute(app, defineRoute({ method: 'GET', path: '/recipes/{id}/export', params: z.object({ id: z.string() }), success: { data: recipeExportSchema }, tags: ['recipes'] }, (req, reply) => run(req.id, reply, () => service().export(req.params.id))));
  mountRoute(app, defineRoute({ method: 'POST', path: '/recipes::preview', body: recipePreviewInputSchema, success: { data: recipePreviewSchema }, tags: ['recipes'] }, (req, reply) => run(req.id, reply, () => service().preview(req.body))));
  mountRoute(app, defineRoute({ method: 'POST', path: '/recipes::install', body: recipeInstallInputSchema, success: { data: recipeSummarySchema }, tags: ['recipes'] }, (req, reply) => run(req.id, reply, () => service().install(req.body))));
  mountRoute(app, defineRoute({ method: 'POST', path: '/recipes::check-updates', success: { data: z.array(recipeSummarySchema) }, tags: ['recipes'] }, (req, reply) => run(req.id, reply, () => service().checkUpdates())));
  mountRoute(app, defineRoute({ method: 'POST', path: '/recipes::update', body: recipeUpdateInputSchema, success: { data: recipeSummarySchema }, tags: ['recipes'] }, (req, reply) => run(req.id, reply, () => service().update(req.body))));
  mountRoute(app, defineRoute({ method: 'POST', path: '/recipes::fork', body: recipeForkInputSchema, success: { data: recipeDetailSchema }, tags: ['recipes'] }, (req, reply) => run(req.id, reply, () => service().fork(req.body))));
  mountRoute(app, defineRoute({ method: 'POST', path: '/recipes::save-local', body: recipeSaveLocalInputSchema, success: { data: recipeDetailSchema }, tags: ['recipes'] }, (req, reply) => run(req.id, reply, () => service().saveLocal(req.body))));
  mountRoute(app, defineRoute({ method: 'DELETE', path: '/recipes/{id}', params: z.object({ id: z.string() }), querystring: recipeRemoveInputSchema.omit({ installation_id: true }).extend({ disable_models: z.stringbool().optional() }), success: { data: z.null() }, tags: ['recipes'] }, (req, reply) => run(req.id, reply, () => service().remove({ installation_id: req.params.id, ...req.query }))));
  mountRoute(app, defineRoute({ method: 'GET', path: '/recipe-markets', success: { data: z.array(recipeMarketSchema) }, tags: ['recipes'] }, (req, reply) => run(req.id, reply, () => service().listMarkets())));
  mountRoute(app, defineRoute({ method: 'POST', path: '/recipe-markets', body: recipeMarketInputSchema, success: { data: recipeMarketSchema }, tags: ['recipes'] }, (req, reply) => run(req.id, reply, () => service().addMarket(req.body))));
  mountRoute(app, defineRoute({ method: 'PUT', path: '/recipe-markets/{id}', params: z.object({ id: z.string() }), body: recipeMarketInputSchema.omit({ id: true }), success: { data: recipeMarketSchema }, tags: ['recipes'] }, (req, reply) => run(req.id, reply, () => service().updateMarket({ ...req.body, id: req.params.id }))));
  mountRoute(app, defineRoute({ method: 'DELETE', path: '/recipe-markets/{id}', params: z.object({ id: z.string() }), success: { data: z.null() }, tags: ['recipes'] }, (req, reply) => run(req.id, reply, () => service().removeMarket(req.params.id))));
}
