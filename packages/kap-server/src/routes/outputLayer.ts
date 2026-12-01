import { Readable } from 'node:stream';
import { z } from 'zod';
import { IOutputLayerService, type Scope } from '@kiki/agent-core-v2';
import { outputLayerConfigurationSchema, outputLayerRequestSchema } from '@kiki/protocol';
import { defineRoute } from '../middleware/defineRoute';
import { mountRoute, type RouteHost } from '../middleware/routeHost';
import { okEnvelope } from '../envelope';

export function registerOutputLayerRoutes(app: RouteHost, core: Scope): void {
  const configuration = defineRoute({
    method: 'GET', path: '/output-layer/configuration', querystring: z.object({ session_id: z.string().min(1).optional() }),
    success: { data: outputLayerConfigurationSchema }, errors: {},
    description: 'Read enabled output-layer plugin presets and display settings', tags: ['plugins'],
  }, async (req, reply) => {
    reply.send(okEnvelope(await core.accessor.get(IOutputLayerService).configuration(req.query.session_id), req.id));
  });
  mountRoute(app, configuration);

  const configure = defineRoute({
    method: 'PUT', path: '/output-layer/configuration',
    body: outputLayerConfigurationSchema.pick({ presets: true, settings: true }),
    success: { data: outputLayerConfigurationSchema }, errors: {},
    description: 'Save output-layer plugin presets and display settings', tags: ['plugins'],
  }, async (req, reply) => {
    reply.send(okEnvelope(await core.accessor.get(IOutputLayerService).configure(req.body), req.id));
  });
  mountRoute(app, configure);

  const stream = defineRoute({
    method: 'POST', path: '/output-layer/stream', body: outputLayerRequestSchema,
    success: { data: z.unknown() }, errors: {},
    description: 'Transform only supplied Assistant-visible text in an independent NDJSON stream', tags: ['plugins'],
  }, async (req, reply) => {
    const controller = new AbortController();
    const onClose = () => controller.abort();
    reply.raw.once('close', onClose);
    const source = core.accessor.get(IOutputLayerService).stream(req.body, controller.signal);
    async function* encode() {
      try { for await (const event of source) yield `${JSON.stringify(event)}\n`; }
      finally { reply.raw.off('close', onClose); }
    }
    reply.header('content-type', 'application/x-ndjson; charset=utf-8');
    reply.header('cache-control', 'no-store');
    reply.send(Readable.from(encode()));
  });
  mountRoute(app, stream);
}
