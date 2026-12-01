import { z } from 'zod';

import { okEnvelope } from '../envelope';
import { requestLog } from '../lib/requestLog';
import { defineRoute } from '../middleware/defineRoute';
import { mountRoute, type RouteHost } from '../middleware/routeHost';

export interface ShutdownRouteOptions {
  readonly onShutdown: () => void;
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
