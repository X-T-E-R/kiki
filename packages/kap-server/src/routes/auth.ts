import { IAuthLegacyService, type Scope } from '@kiki/agent-core-v2';
import { authSummarySchema } from '@kiki/agent-core-v2/app/authLegacy/authLegacy';

import { okEnvelope } from '../envelope';
import { defineRoute } from '../middleware/defineRoute';
import { mountRoute, type RouteHost } from '../middleware/routeHost';

export function registerAuthRoute(app: RouteHost, core: Scope): void {
  const route = defineRoute(
    {
      method: 'GET',
      path: '/auth',
      success: { data: authSummarySchema },
      description: 'Get server auth readiness snapshot',
      tags: ['auth'],
    },
    async (req, reply) => {
      const summary = await core.accessor.get(IAuthLegacyService).get();
      reply.send(okEnvelope(summary, req.id));
    },
  );
  mountRoute(app, route);
}
