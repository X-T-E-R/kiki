import { z } from 'zod';

import { defineRoute } from '../../middleware/defineRoute';
import { mountRoute, type RouteHost } from '../../middleware/routeHost';
import { errEnvelope, okEnvelope, ErrorCode, type ExternalDelegationState } from '@kiki/protocol';
import type { ExternalDelegationSeatManager } from '../../mcp/externalDelegationSeats';

const modeSchema = z.enum(['manual', 'auto', 'review', 'yolo']);
const seatCreateSchema = z.object({
  workspace: z.string().min(1),
  principal: z.string().min(1),
  mode: modeSchema.optional(),
  profile: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  thinking: z.string().min(1).optional(),
}).strict();
const seatParamsSchema = z.object({ seat_id: z.string().min(1) });
const seatViewSchema = z.object({
  seatId: z.string().min(1),
  sessionId: z.string().min(1),
  principal: z.string().min(1),
  workspace: z.string().min(1),
  mode: modeSchema,
  modeSource: z.enum(['explicit', 'inherited']).optional(),
  profile: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  thinking: z.string().min(1).optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
const seatCreateResponseSchema = seatViewSchema.extend({ delegationToken: z.string().min(1) });

export function registerV2ExternalDelegationSeatRoutes(
  app: RouteHost,
  manager: ExternalDelegationSeatManager,
  state: ExternalDelegationState,
): void {
  const createRoute = defineRoute(
    {
      method: 'POST',
      path: '/external-delegation/seats',
      body: seatCreateSchema,
      success: { data: seatCreateResponseSchema },
      description: 'Create or reuse an external delegation seat',
      tags: ['v2-sessions'],
    },
    async (req, reply) => {
      if (sendDisabled(reply, req.id, state)) return;
      const seat = await manager.create(req.body);
      reply.send(okEnvelope(seat, req.id));
    },
  );
  mountRoute(app, createRoute);

  const resolveRoute = defineRoute(
    {
      method: 'POST',
      path: '/external-delegation/seats::resolve',
      body: seatCreateSchema.pick({ workspace: true, principal: true }),
      success: { data: seatCreateResponseSchema.nullable() },
      description: 'Resolve an existing external delegation seat without creating one',
      tags: ['v2-sessions'],
    },
    async (req, reply) => {
      if (sendDisabled(reply, req.id, state)) return;
      reply.send(okEnvelope(await manager.find(req.body) ?? null, req.id));
    },
  );
  mountRoute(app, resolveRoute);

  const listRoute = defineRoute(
    {
      method: 'GET',
      path: '/external-delegation/seats',
      success: { data: z.array(seatViewSchema) },
      description: 'List external delegation seats',
      tags: ['v2-sessions'],
    },
    async (req, reply) => {
      if (sendDisabled(reply, req.id, state)) return;
      reply.send(okEnvelope(await manager.list(), req.id));
    },
  );
  mountRoute(app, listRoute);

  const revokeRoute = defineRoute(
    {
      method: 'DELETE',
      path: '/external-delegation/seats/{seat_id}',
      params: seatParamsSchema,
      success: { data: seatViewSchema },
      description: 'Revoke an external delegation seat',
      tags: ['v2-sessions'],
    },
    async (req, reply) => {
      if (sendDisabled(reply, req.id, state)) return;
      const seat = await manager.revoke(req.params.seat_id);
      if (seat === undefined) {
        reply.send(errEnvelope(ErrorCode.VALIDATION_FAILED, 'External delegation seat does not exist.', req.id));
        return;
      }
      reply.send(okEnvelope(seat, req.id));
    },
  );
  mountRoute(app, revokeRoute);
}

function sendDisabled(
  reply: { send(payload: unknown): unknown },
  requestId: string,
  state: ExternalDelegationState,
): boolean {
  if (state.state !== 'disabled') return false;
  reply.send(errEnvelope(
    ErrorCode.REQUEST_MALFORMED,
    `External delegation is disabled: ${state.reason}.`,
    requestId,
  ));
  return true;
}
