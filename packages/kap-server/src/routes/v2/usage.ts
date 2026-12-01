import { ErrorCodes, IRequestGovernance, ISessionIndex, isError2, type Scope } from '@kiki/agent-core-v2';
import {
  agentActivitySnapshotSchema,
  requestGovernanceSnapshotSchema,
  usageAccountingSnapshotSchema,
  usageQuerySchema,
  usageResponseSchema,
  usagePricingQuerySchema,
  usagePricingResponseSchema,
  usagePricingUpdateSchema,
  usageRescanStatusSchema,
  errEnvelope,
  okEnvelope,
  ErrorCode,
} from '@kiki/protocol';

import { IModelPricingService } from '../../pricing/modelPricingService';
import { z } from 'zod';

import { defineRoute } from '../../middleware/defineRoute';
import { mountRoute, type RouteHost } from '../../middleware/routeHost';
import { UsagePageTokenMismatchError } from '../../usage/usageAggregationService';
import { usageRuntime } from '../../usage/usageRuntime';
import { withReplyCloseSignal } from '../../procedures/requestSignal';

const detailsSchema = z.array(z.object({ path: z.string(), message: z.string() }));

export function registerV2UsageRoutes(app: RouteHost, core: Scope): void {
  const realtime = defineRoute({
    method: 'GET', path: '/usage/realtime', success: { data: requestGovernanceSnapshotSchema },
    operationId: 'getRequestGovernance', tags: ['usage'],
  }, (req, reply) => {
    reply.send(okEnvelope(core.accessor.get(IRequestGovernance).snapshot(), req.id));
  });
  mountRoute(app, realtime);
  const agents = defineRoute({
    method: 'GET', path: '/usage/realtime/agents', success: { data: agentActivitySnapshotSchema },
    operationId: 'getAgentActivity', tags: ['usage'],
  }, (req, reply) => {
    reply.send(okEnvelope(core.accessor.get(IRequestGovernance).agentSnapshot(), req.id));
  });
  mountRoute(app, agents);
  const getService = () => usageRuntime(core).service;
  const accounting = defineRoute({
    method: 'GET', path: '/usage/sessions/:sessionId/accounting',
    params: z.object({ sessionId: z.string().min(1) }), success: { data: usageAccountingSnapshotSchema },
    errors: { [ErrorCode.SESSION_NOT_FOUND]: {}, [ErrorCode.SESSION_INDEX_BUILDING]: {} }, operationId: 'getSessionUsageAccounting', tags: ['usage'],
  }, async (req, reply) => {
    try {
      const summary = await core.accessor.get(ISessionIndex).get(req.params.sessionId);
      if (summary === undefined) {
        reply.send(errEnvelope(ErrorCode.SESSION_NOT_FOUND, 'Session not found', req.id));
        return;
      }
      const result = await withReplyCloseSignal(
        reply,
        (signal) => getService().readSessionAccounting(summary.workspaceId, summary.id, signal), req,
      );
      reply.send(okEnvelope(result, req.id));
    } catch (error) {
      if (isError2(error) && error.code === ErrorCodes.SESSION_INDEX_BUILDING) {
        reply.send(errEnvelope(ErrorCode.SESSION_INDEX_BUILDING, error.message, req.id));
        return;
      }
      throw error;
    }
  });
  mountRoute(app, accounting);
  const rescanStatus = defineRoute({
    method: 'GET', path: '/usage/rescan', success: { data: usageRescanStatusSchema },
    operationId: 'getUsageRescan', tags: ['usage'],
  }, (req, reply) => {
    reply.send(okEnvelope(getService().rescanStatus(), req.id));
  });
  mountRoute(app, rescanStatus);
  const rescanStart = defineRoute({
    method: 'POST', path: '/usage/rescan', success: { data: usageRescanStatusSchema },
    operationId: 'startUsageRescan', tags: ['usage'],
  }, (req, reply) => {
    reply.send(okEnvelope(getService().startFullRescan(), req.id));
  });
  mountRoute(app, rescanStart);
  const route = defineRoute(
    {
      method: 'GET',
      path: '/usage',
      querystring: usageQuerySchema,
      success: { data: usageResponseSchema },
      errors: {
        [ErrorCode.VALIDATION_FAILED]: { detailsSchema },
        [ErrorCode.PAGE_TOKEN_MISMATCH]: {},
        [ErrorCode.SESSION_INDEX_BUILDING]: {},
      },
      operationId: 'getUsage',
      tags: ['usage'],
    },
    async (req, reply) => {
      try {
        const result = await withReplyCloseSignal(
          reply,
          (signal) => getService().query(req.query, signal),
          req,
        );
        reply.send(okEnvelope(result, req.id));
      } catch (error) {
        if (error instanceof UsagePageTokenMismatchError) {
          reply.send(errEnvelope(ErrorCode.PAGE_TOKEN_MISMATCH, error.message, req.id));
          return;
        }
        if (isError2(error) && error.code === ErrorCodes.SESSION_INDEX_BUILDING) {
          reply.send(errEnvelope(ErrorCode.SESSION_INDEX_BUILDING, error.message, req.id));
          return;
        }
        throw error;
      }
    },
  );
  mountRoute(app, route);
  const getPricing = defineRoute({
    method: 'GET', path: '/usage/pricing', querystring: usagePricingQuerySchema,
    success: { data: usagePricingResponseSchema },
    errors: { [ErrorCode.VALIDATION_FAILED]: { detailsSchema } },
    operationId: 'getUsagePricing', tags: ['usage'],
  }, async (req, reply) => {
    const requested = req.query.model;
    const models = typeof requested === 'string' ? [requested] : requested;
    reply.send(okEnvelope(await core.accessor.get(IModelPricingService).getPricing(models), req.id));
  });
  mountRoute(app, getPricing);
  const setPricing = defineRoute({
    method: 'PUT', path: '/usage/pricing', body: usagePricingUpdateSchema,
    success: { data: usagePricingResponseSchema },
    errors: { [ErrorCode.VALIDATION_FAILED]: { detailsSchema } },
    operationId: 'setUsagePricing', tags: ['usage'],
  }, async (req, reply) => {
    reply.send(okEnvelope(await core.accessor.get(IModelPricingService).setPricing(req.body), req.id));
  });
  mountRoute(app, setPricing);
}
