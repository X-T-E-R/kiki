import type { FastifyReply } from 'fastify';
import { Error2, ErrorCodes, type Scope } from '@kiki/agent-core-v2';
import { IBotService } from '@kiki/agent-core-v2/app/bot/bot';
import { IRoomService, type RoomLogResult } from '@kiki/agent-core-v2/app/room/room';
import { z } from 'zod';
import {
  botIdParamsSchema, botSummarySchema, botStateSchema, botUpdateInputSchema,
  roomIdParamsSchema, roomDocumentSchema, roomListItemSchema, createRoomInputSchema, updateRoomInputSchema,
  postRoomMessageInputSchema, roomMessageSchema, roomLogOptionsSchema, roomLogResultSchema,
  roomUsageSchema, deleteRoomResponseSchema, createThreadRoomInputSchema, roomMemberInputSchema,
  roomMemberParamsSchema, searchRoomThreadsInputSchema, searchRoomThreadsResultSchema,
  type RoomLogOptions,
} from '@kiki/protocol';
import { AdmissionError } from '../services/connections/admission';
import { peerAudience } from '../services/connections/audience';
import { assertPeerPersonaHomeWorkspaceRegistered } from '../services/connections/peerWorkspace';
import { errEnvelope, okEnvelope } from '../envelope';
import { defineRoute } from '../middleware/defineRoute';
import { mountRoute, type RouteHost } from '../middleware/routeHost';
import { mapError } from '../transport/errors';

async function readRoomLog(service: IRoomService, roomId: string, query: RoomLogOptions): Promise<RoomLogResult> {
  return service.log(roomId, {
    afterId: query.afterId,
    limit: query.limit,
    tail: query.afterId === undefined ? query.tail : undefined,
  });
}

export function registerBotRoomRoutes(app: RouteHost, core: Scope): void {
  const bots = () => core.accessor.get(IBotService);
  const rooms = () => core.accessor.get(IRoomService);
  const handle = async (
    id: string,
    reply: FastifyReply,
    run: () => Promise<unknown>,
  ) => {
    try { reply.send(okEnvelope(await run(), id)); }
    catch (error) {
      if (error instanceof AdmissionError) {
        reply.code(error.status).send(errEnvelope(40301, error.reason, id));
        return;
      }
      reply.send(mapError(error, id));
    }
  };
  mountRoute(app, defineRoute({ method: 'GET', path: '/bots', success: { data: z.array(botSummarySchema) }, tags: ['bots'] },
    (req, reply) => handle(req.id, reply, () => bots().list())));
  for (const action of ['enable', 'home'] as const) {
    mountRoute(app, defineRoute({ method: 'POST', path: `/bots/{id}/${action}`, params: botIdParamsSchema, success: { data: botSummarySchema }, tags: ['bots'] },
      (req, reply) => handle(req.id, reply, async () => {
        if (peerAudience(req) !== undefined) {
          await assertPeerPersonaHomeWorkspaceRegistered(core, req.params.id);
        }
        return action === 'enable' ? bots().enable(req.params.id) : bots().ensureHomeSession(req.params.id);
      })));
  }
  mountRoute(app, defineRoute({ method: 'PATCH', path: '/bots/{id}', params: botIdParamsSchema, body: botUpdateInputSchema, success: { data: botStateSchema }, tags: ['bots'] },
    (req, reply) => handle(req.id, reply, () => bots().update(req.params.id, req.body))));
  mountRoute(app, defineRoute({ method: 'GET', path: '/rooms', success: { data: z.array(roomDocumentSchema) }, tags: ['rooms'] },
    (req, reply) => handle(req.id, reply, () => rooms().list())));
  mountRoute(app, defineRoute({ method: 'GET', path: '/rooms/items', success: { data: z.array(roomListItemSchema) }, tags: ['rooms'] },
    (req, reply) => handle(req.id, reply, () => rooms().listItems())));
  mountRoute(app, defineRoute({ method: 'POST', path: '/rooms', body: createRoomInputSchema, success: { data: roomDocumentSchema }, tags: ['rooms'] },
    (req, reply) => handle(req.id, reply, () => rooms().create(req.body))));
  mountRoute(app, defineRoute({ method: 'POST', path: '/rooms/from-threads', body: createThreadRoomInputSchema, success: { data: roomDocumentSchema }, tags: ['rooms'] },
    (req, reply) => handle(req.id, reply, () => rooms().createFromThreads(req.body))));
  mountRoute(app, defineRoute({ method: 'GET', path: '/rooms/threads', querystring: searchRoomThreadsInputSchema, success: { data: searchRoomThreadsResultSchema }, tags: ['rooms'] },
    (req, reply) => handle(req.id, reply, () => rooms().searchThreads(req.query))));
  mountRoute(app, defineRoute({ method: 'POST', path: '/rooms/{id}/members', params: roomIdParamsSchema, body: roomMemberInputSchema, success: { data: roomDocumentSchema }, tags: ['rooms'] },
    (req, reply) => handle(req.id, reply, () => rooms().addMember(req.params.id, req.body))));
  mountRoute(app, defineRoute({ method: 'DELETE', path: '/rooms/{id}/members/{memberId}', params: roomMemberParamsSchema, success: { data: roomDocumentSchema }, tags: ['rooms'] },
    (req, reply) => handle(req.id, reply, () => rooms().removeMember(req.params.id, req.params.memberId))));
  mountRoute(app, defineRoute({ method: 'GET', path: '/rooms/{id}', params: roomIdParamsSchema, success: { data: roomDocumentSchema }, tags: ['rooms'] },
    (req, reply) => handle(req.id, reply, async () => {
      const room = await rooms().get(req.params.id);
      if (room === undefined) throw new Error2(ErrorCodes.REQUEST_INVALID, `Room '${req.params.id}' does not exist.`);
      return room;
    })));
  mountRoute(app, defineRoute({ method: 'PATCH', path: '/rooms/{id}', params: roomIdParamsSchema, body: updateRoomInputSchema, success: { data: roomDocumentSchema }, tags: ['rooms'] },
    (req, reply) => handle(req.id, reply, () => rooms().update(req.params.id, req.body))));
  mountRoute(app, defineRoute({ method: 'DELETE', path: '/rooms/{id}', params: roomIdParamsSchema, success: { data: deleteRoomResponseSchema }, tags: ['rooms'] },
    (req, reply) => handle(req.id, reply, async () => { await rooms().delete(req.params.id); return { deleted: true }; })));
  mountRoute(app, defineRoute({ method: 'POST', path: '/rooms/{id}/messages', params: roomIdParamsSchema, body: postRoomMessageInputSchema, success: { data: roomMessageSchema }, tags: ['rooms'] },
    (req, reply) => handle(req.id, reply, () => rooms().postUserMessage(req.params.id, req.body))));
  for (const action of ['pause', 'continue', 'stop'] as const) {
    mountRoute(app, defineRoute({ method: 'POST', path: `/rooms/{id}/${action}`, params: roomIdParamsSchema, success: { data: roomDocumentSchema }, tags: ['rooms'] },
      (req, reply) => handle(req.id, reply, () => rooms()[action](req.params.id))));
  }
  mountRoute(app, defineRoute({ method: 'GET', path: '/rooms/{id}/log', params: roomIdParamsSchema, querystring: roomLogOptionsSchema, success: { data: roomLogResultSchema }, tags: ['rooms'] },
    (req, reply) => handle(req.id, reply, () => readRoomLog(rooms(), req.params.id, req.query))));
  mountRoute(app, defineRoute({ method: 'GET', path: '/rooms/{id}/usage', params: roomIdParamsSchema, success: { data: roomUsageSchema }, tags: ['rooms'] },
    (req, reply) => handle(req.id, reply, () => rooms().usage(req.params.id))));
}
