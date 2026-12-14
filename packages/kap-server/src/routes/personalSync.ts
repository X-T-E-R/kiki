import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  personalSyncAvailabilityRequestSchema,
  personalSyncBatchToggleRequestSchema,
  personalSyncCredentialGrantRequestSchema,
  personalSyncCredentialRevokeRequestSchema,
  personalSyncInitRequestSchema,
  personalSyncJoinRequestSchema,
  personalSyncLocalExceptionRequestSchema,
  personalSyncMemoryLaneRequestSchema,
  personalSyncResolveConflictRequestSchema,
  personalSyncSupplementSchema,
} from '@kiki/protocol';
import { errEnvelope, okEnvelope } from '../envelope';
import { authenticatedAuthorization } from '../middleware/auth';
import { matchesLocalOwner } from '../services/auth/localOwner';
import { PersonalSyncError, type PersonalSyncEngine } from '../services/personalSync/engine';

const ROOT = '/api/personal-sync';
const SMALL_BODY_LIMIT = 1024 * 1024;

const idParam = z.object({ id: z.string().min(1).max(256) });

function personalSyncErrorStatus(code: string): { status: number; business: number } {
  if (code.endsWith('_NOT_FOUND') || code === 'CREDENTIAL_NOT_GRANTED') return { status: 404, business: 40401 };
  if (code.endsWith('_REVOKED') || code.endsWith('_NOT_MEMBER') || code === 'CREDENTIAL_KIND_UNSUPPORTED' || code === 'SCOPE_CHANGED' || code === 'SAS_MISMATCH' || code === 'GRANTER_MISMATCH') return { status: 403, business: 40301 };
  if (code === 'CONCURRENT_UPDATE' || code === 'RESOLUTION_NOT_APPLIED' || code === 'ALREADY_INITIALIZED' || code === 'NO_COMMON_BASE' || code === 'NOT_APPROVED' || code === 'NOT_JOINING' || code === 'NOT_PENDING' || code === 'NOT_CONFIRMED') return { status: 409, business: 40901 };
  if (code === 'SYNC_FAILED' || code === 'RELOAD_FAILED' || code === 'RELOAD_ROLLBACK_FAILED' || code === 'GRANT_META_UNREADABLE' || code === 'CREDENTIAL_FILE_UNREADABLE' || code === 'CREDENTIAL_WRITE_FAILED' || code === 'QUARANTINE_FAILED') return { status: 502, business: 50201 };
  return { status: 400, business: 40001 };
}

/** Registers personal multi-device auto-sync operations under the local owner credential. */
export function registerPersonalSyncRoutes(app: FastifyInstance, engine: PersonalSyncEngine, ownerToken: string): void {
  const handle = async <T>(request: FastifyRequest, reply: FastifyReply, run: () => Promise<T>) => {
    const match = /^Bearer (.+)$/.exec(authenticatedAuthorization(request) ?? '');
    reply.header('cache-control', 'no-store');
    if (!match || !matchesLocalOwner(match[1]!, ownerToken)) return reply.code(403).send(errEnvelope(40301, 'Local owner required for personal sync', request.id));
    try {
      const data = await run();
      return await Promise.resolve(reply.send(okEnvelope(data, request.id)));
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.code(400).send(errEnvelope(40001, `Invalid personal sync request: ${error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ').slice(0, 512)}`, request.id));
      }
      if (error instanceof PersonalSyncError) {
        const mapped = personalSyncErrorStatus(error.code);
        return reply.code(mapped.status).send(errEnvelope(mapped.business, `${error.code}: ${error.message.slice(0, 480)}`, request.id));
      }
      const message = error instanceof Error ? error.message : String(error);
      return reply.code(400).send(errEnvelope(40001, message.slice(0, 512), request.id));
    }
  };
  const post = <S extends z.ZodType>(path: string, schema: S, run: (body: z.output<S>, request: FastifyRequest) => Promise<unknown>) =>
    app.post(`${ROOT}/${path}`, { bodyLimit: SMALL_BODY_LIMIT }, (req, reply) => handle(req, reply, () => run(schema.parse(req.body), req)));
  const get = (path: string, run: (request: FastifyRequest) => Promise<unknown>) =>
    app.get(`${ROOT}/${path}`, (req, reply) => handle(req, reply, () => run(req)));

  get('status', () => engine.status());
  get('devices', async () => ({ devices: (await engine.status())['devices'] ?? [], snapshots: await engine.deviceStatuses().catch(() => []) }));

  post('init', personalSyncInitRequestSchema, async (body) => engine.initVault(body));
  post('invites', z.object({}), async () => engine.createInvite());
  get('invites/requests', () => engine.listJoinRequests().then((requests) => ({ requests })));
  post('invites/cancel', z.object({ inviteId: z.string().min(1) }), async (body) => {
    await engine.cancelInvite(body.inviteId);
    return { ok: true };
  });
  post('join', personalSyncJoinRequestSchema, async (body) => engine.submitJoin(body.joinUri, body.deviceLabel));
  post('join/status', z.object({}), async () => ({ approved: await engine.joinApproved() }));
  post('join/preview', z.object({}), async () => engine.joinPreview());
  post('join/confirm', z.object({}), async () => engine.joinConfirm());
  post('approve', z.object({
    deviceId: z.string().min(1),
    expectedSasCode: z.string().max(16).optional(),
    expectedInviteId: z.string().max(64).optional(),
    spaces: z.array(z.string().min(1).max(128)).optional(),
  }), async (body) => engine.approveJoin(body.deviceId, {
    expectedSasCode: body.expectedSasCode,
    expectedInviteId: body.expectedInviteId,
    spaces: body.spaces,
  }));
  post('devices/remove', z.object({ deviceId: z.string().min(1) }), async (body) => {
    await engine.removeDevice(body.deviceId);
    return { ok: true };
  });

  post('syncNow', z.object({ spaceId: z.string().optional() }), async (body) => {
    await engine.syncNow(body.spaceId);
    return { ok: true };
  });
  post('pause', z.object({ spaceId: z.string().min(1) }), async (body) => {
    await engine.pause(body.spaceId);
    return { ok: true };
  });
  post('resume', z.object({ spaceId: z.string().min(1) }), async (body) => {
    await engine.resume(body.spaceId);
    return { ok: true };
  });
  post('leave', z.object({ spaceId: z.string().optional() }), async (body) => {
    await engine.leave(body.spaceId);
    return { ok: true };
  });

  app.get(`${ROOT}/spaces/:id/status`, (req, reply) => handle(req, reply, () => engine.spaceStatus(idParam.parse(req.params).id)));
  app.get(`${ROOT}/spaces/:id/conflicts`, (req, reply) => handle(req, reply, async () => ({ conflicts: await engine.conflictsList(idParam.parse(req.params).id) })));
  post('conflicts/resolve', personalSyncResolveConflictRequestSchema, async (body) => {
    await engine.resolveConflict(body);
    return { ok: true };
  });

  post('availability', personalSyncAvailabilityRequestSchema, async (body) => {
    await engine.setAvailability(body);
    return { ok: true };
  });
  post('on-demand/enable', personalSyncLocalExceptionRequestSchema, async (body) => {
    await engine.enableOnDemand(body.spaceId, body.unitId);
    return { ok: true };
  });
  post('exceptions', personalSyncLocalExceptionRequestSchema.extend({
    action: z.enum(['pin', 'unpin', 'disable', 'enable', 'model_override', 'restore_follow']),
    value: z.record(z.string(), z.unknown()).optional(),
  }), async (body) => {
    await engine.setLocalException(body);
    return { ok: true };
  });
  post('batch-toggle', personalSyncBatchToggleRequestSchema, async (body) => engine.batchToggle(body));
  app.get(`${ROOT}/commands/:id`, (req, reply) => handle(req, reply, () => engine.commandStatus(idParam.parse(req.params).id)));

  post('credentials/grant', personalSyncCredentialGrantRequestSchema, async (body) => {
    await engine.grantCredential(body);
    return { ok: true };
  });
  post('credentials/rotate', z.object({ credentialId: z.string().min(1).max(128) }), async (body) => {
    await engine.rotateCredential(body.credentialId);
    return { ok: true };
  });
  post('credentials/revoke', personalSyncCredentialRevokeRequestSchema, async (body) => {
    await engine.revokeCredential(body);
    return { ok: true };
  });
  get('credentials', async () => ({ shares: await engine.listCredentialShares() }));

  app.get(`${ROOT}/spaces/:id/supplements`, (req, reply) => handle(req, reply, async () => ({ supplements: await engine.supplementsList(idParam.parse(req.params).id) })));
  app.put(`${ROOT}/spaces/:id/supplements/:name`, { bodyLimit: SMALL_BODY_LIMIT }, (req, reply) => handle(req, reply, async () => {
    const spaceId = idParam.parse(req.params).id;
    const name = (req.params as { name?: string }).name ?? '';
    const body = personalSyncSupplementSchema.parse({ name, ...(typeof req.body === 'object' && req.body !== null ? req.body : {}) });
    await engine.supplementPut(spaceId, body.name, body.content);
    return { ok: true };
  }));
  app.delete(`${ROOT}/spaces/:id/supplements/:name`, (req, reply) => handle(req, reply, async () => {
    const spaceId = idParam.parse(req.params).id;
    const name = (req.params as { name?: string }).name ?? '';
    await engine.supplementDelete(spaceId, name);
    return { ok: true };
  }));

  post('memory-lane', personalSyncMemoryLaneRequestSchema, async (body) => {
    await engine.setMemoryLane(body);
    return { ok: true };
  });
}
