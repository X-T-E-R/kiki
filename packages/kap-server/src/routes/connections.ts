import { okEnvelope } from '../envelope';
import { defineRoute } from '../middleware/defineRoute';
import { mountRoute, type RouteHost } from '../middleware/routeHost';
import { type IConnectionRegistry } from '../transport/ws/connectionRegistry';
import { connectionsListResponseSchema } from '@kiki/protocol';

export function registerConnectionsRoutes(
  app: RouteHost,
  registry: IConnectionRegistry,
): void {
  const listRoute = defineRoute(
    {
      method: 'GET',
      path: '/connections',
      success: { data: connectionsListResponseSchema },
      description: 'List active WebSocket clients connected to the server',
      tags: ['connections'],
    },
    (req, reply) => {
      const connections = Array.from(registry.values())
        .map((conn) => ({
          id: conn.id,
          connected_at: conn.connectedAt,
          remote_address: conn.remoteAddress,
          user_agent: conn.userAgent,
          has_client_hello: conn.hasClientHello,
          subscriptions: [...conn.subscriptionSessionIds],
        }))
        .toSorted((a, b) => a.connected_at.localeCompare(b.connected_at));
      reply.send(okEnvelope({ connections }, req.id));
    },
  );
  mountRoute(app, listRoute);
}
