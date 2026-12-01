import { z } from 'zod';

import { defineRoute } from '../middleware/defineRoute';
import { mountRoute, type RouteHost } from '../middleware/routeHost';
import { okEnvelope } from '@kiki/protocol';
import type { LeaseRegistry } from '../services/leaseRegistry';

const leaseRequestSchema = z.object({ lease_id: z.string().min(1).optional() }).strict();
const leaseResponseSchema = z.object({
  lease_id: z.string().min(1),
  expires_at: z.number().int().nonnegative(),
});

export function registerLeaseRoutes(app: RouteHost, registry: LeaseRegistry): void {
  const route = defineRoute(
    {
      method: 'POST',
      path: '/leases',
      body: leaseRequestSchema,
      success: { data: leaseResponseSchema },
      description: 'Create or renew a server lease',
      tags: ['meta'],
    },
    async (req, reply) => {
      const lease = registry.renew(req.body.lease_id);
      reply.send(okEnvelope({ lease_id: lease.leaseId, expires_at: lease.expiresAt }, req.id));
    },
  );
  mountRoute(app, route);
}
