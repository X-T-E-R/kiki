import { z } from 'zod';

import { errEnvelope, okEnvelope } from '../envelope';
import { requestLog } from '../lib/requestLog';
import { defineRoute } from '../middleware/defineRoute';
import { mountRoute, type RouteHost } from '../middleware/routeHost';

export interface ShutdownRouteOptions {
  readonly onShutdown: () => void;
  readonly beginShutdown?: () => boolean;
}

export function registerShutdownRoutes(
  app: RouteHost,
  opts: ShutdownRouteOptions,
): void {
  const route = defineRoute(
    {
      method: 'POST',
      path: '/shutdown',
      success: { data: z.object({ ok: z.literal(true) }) },
      description: 'Gracefully shut down the server',
      tags: ['meta'],
    },
    (req, reply) => {
      if (opts.beginShutdown && !opts.beginShutdown()) {
        reply.code(409).send(errEnvelope(40901, 'Wait for the active storage operation to finish before stopping this server.', req.id));
        return;
      }
      requestLog(req)?.info(
        { remoteAddress: req.ip },
        'shutdown requested',
      );
      reply.send(okEnvelope({ ok: true }, req.id));
      setImmediate(() => opts.onShutdown());
    },
  );
  mountRoute(app, route);
}
