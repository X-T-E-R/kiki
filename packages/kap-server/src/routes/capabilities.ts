import { CapabilityErrors, ICapabilityService, isError2, type Scope } from '@kiki/agent-core-v2';
import { z } from 'zod';

import { errEnvelope, okEnvelope } from '../envelope';
import { defineRoute } from '../middleware/defineRoute';
import { mountRoute, type RouteHost } from '../middleware/routeHost';
import { ErrorCode, capabilityIdParamSchema, capabilityStatusSchema, listCapabilitiesResponseSchema } from '@kiki/protocol';
import { parseActionSuffix } from './action-suffix';

const capabilityTailParamsSchema = z.object({
  tail: z.string().min(1),
});

export function registerCapabilitiesRoutes(app: RouteHost, core: Scope): void {
  const listRoute = defineRoute(
    {
      method: 'GET',
      path: '/capabilities',
      success: { data: listCapabilitiesResponseSchema },
      errors: {},
      description: 'List built-in capabilities with layered readiness status',
      tags: ['capabilities'],
      operationId: 'listCapabilities',
    },
    async (req, reply) => {
      const capabilities = await core.accessor.get(ICapabilityService).listCapabilities();
      reply.send(okEnvelope({ capabilities }, req.id));
    },
  );
  mountRoute(app, listRoute);

  const getRoute = defineRoute(
    {
      method: 'GET',
      path: '/capabilities/{capability_id}',
      params: capabilityIdParamSchema,
      success: { data: capabilityStatusSchema },
      errors: {
        [ErrorCode.CAPABILITY_NOT_FOUND]: {},
      },
      description: 'Get one capability readiness status',
      tags: ['capabilities'],
      operationId: 'getCapability',
    },
    async (req, reply) => {
      try {
        const capability = await core.accessor
          .get(ICapabilityService)
          .getCapability(req.params.capability_id);
        reply.send(okEnvelope(capability, req.id));
      } catch (error) {
        reply.send(mapCapabilityError(error, req.id));
      }
    },
  );
  mountRoute(app, getRoute);

  const installRoute = defineRoute(
    {
      method: 'POST',
      path: '/capabilities/{tail}',
      params: capabilityTailParamsSchema,
      body: z.object({ expectedSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(), browserMode: z.enum(['driver-only', 'managed-browser']).optional() }).optional(),
      success: { data: capabilityStatusSchema },
      errors: {
        [ErrorCode.VALIDATION_FAILED]: {},
        [ErrorCode.CAPABILITY_NOT_FOUND]: {},
        [ErrorCode.CAPABILITY_UNSUPPORTED]: {},
        [ErrorCode.CAPABILITY_INSTALL_IN_PROGRESS]: {},
      },
      description: 'Start an idempotent capability install (poll GET for progress)',
      tags: ['capabilities'],
      operationId: 'installCapability',
    },
    async (req, reply) => {
      const parsed = parseActionSuffix({
        tail: req.params.tail,
        allowedActions: ['install', 'cancel'],
        resourceLabel: 'capability',
      });
      if (parsed.kind !== 'action') {
        const message = parsed.kind === 'invalid' ? parsed.reason : `unsupported action: ${req.params.tail}`;
        reply.send(errEnvelope(ErrorCode.VALIDATION_FAILED, message, req.id));
        return;
      }
      try {
        const service = core.accessor.get(ICapabilityService);
        const capability = parsed.action === 'cancel' ? await service.cancelCapability(parsed.id) : await service.installCapability(parsed.id, req.body?.expectedSha256, req.body?.browserMode);
        reply.send(okEnvelope(capability, req.id));
      } catch (error) {
        reply.send(mapCapabilityError(error, req.id));
      }
    },
  );
  mountRoute(app, installRoute);
}

const CAPABILITY_ERROR_MAP: Readonly<Record<string, ErrorCode>> = {
  [CapabilityErrors.codes.CAPABILITY_NOT_FOUND]: ErrorCode.CAPABILITY_NOT_FOUND,
  [CapabilityErrors.codes.CAPABILITY_UNSUPPORTED]: ErrorCode.CAPABILITY_UNSUPPORTED,
  [CapabilityErrors.codes.CAPABILITY_INSTALL_IN_PROGRESS]: ErrorCode.CAPABILITY_INSTALL_IN_PROGRESS,
};

function mapCapabilityError(error: unknown, requestId: string) {
  const mapped = isError2(error) ? CAPABILITY_ERROR_MAP[error.code] : undefined;
  if (mapped !== undefined && isError2(error)) {
    return errEnvelope(mapped, error.message, requestId, error.stack);
  }
  return errEnvelope(
    ErrorCode.INTERNAL_ERROR,
    error instanceof Error ? error.message : String(error),
    requestId,
    error instanceof Error ? error.stack : undefined,
  );
}
