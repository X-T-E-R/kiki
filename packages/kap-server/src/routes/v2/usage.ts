import { ErrorCodes, IRequestGovernance, ISessionIndex, IRetainedUsageService, isError2, type ImportedUsageSourceSummary, type Scope } from '@kiki/agent-core-v2';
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
  usageImportSourceIdSchema,
  usageImportSourceSummarySchema,
  usageImportListResponseSchema,
  usageImportExportQuerySchema,
  usageImportBundleSchema,
  usageImportPeerTransferSchema,
  errEnvelope,
  okEnvelope,
  ErrorCode,
  type UsageImportSourceSummary,
} from '@kiki/protocol';

import { IModelPricingService } from '../../pricing/modelPricingService';
import { z } from 'zod';

import { defineRoute } from '../../middleware/defineRoute';
import { mountRoute, type RouteHost } from '../../middleware/routeHost';
import { UsagePageTokenMismatchError } from '../../usage/usageAggregationService';
import { usageRuntime } from '../../usage/usageRuntime';
import { withReplyCloseSignal } from '../../procedures/requestSignal';

const detailsSchema = z.array(z.object({ path: z.string(), message: z.string() }));

function wireSummary(summary: ImportedUsageSourceSummary): UsageImportSourceSummary {
  return {
    source_id: summary.sourceId,
    label: summary.label,
    ...(summary.hostId !== undefined ? { host_id: summary.hostId } : {}),
    exported_at: summary.exportedAt,
    imported_at: summary.importedAt,
    session_count: summary.sessionCount,
    record_count: summary.recordCount,
    total_tokens: summary.totalTokens,
    earliest_at: summary.earliestAt,
    latest_at: summary.latestAt,
    ledger_bytes: summary.ledgerBytes,
  };
}

const sourceIdParamsSchema = z.object({ sourceId: usageImportSourceIdSchema });
const peerIdParamsSchema = z.object({ peerId: z.string().trim().min(1).max(512) });
const removedResponseSchema = z.object({ removed: z.boolean() }).strict();

export interface UsageImportPeerTransferOptions {
  readonly usagePeerTransfer?: (
    peerId: string,
    operation: 'usageImportExport' | 'usageImportPut' | 'usageImportDelete',
    body?: unknown,
    params?: Record<string, string>,
  ) => Promise<{ readonly status: number; readonly envelope: { readonly code?: number; readonly msg?: string; readonly data?: unknown } }>;
}

export function registerV2UsageRoutes(app: RouteHost, core: Scope, transfer: UsageImportPeerTransferOptions = {}): void {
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

  const sendUsageImportError = (error: unknown, req: { id: string }, reply: { send(value: unknown): unknown }): boolean => {
    if (isError2(error) && error.code === ErrorCodes.SESSION_BUSY) {
      reply.send(errEnvelope(ErrorCode.SESSION_BUSY, error.message, req.id));
      return true;
    }
    if (isError2(error) && error.code === ErrorCodes.REQUEST_INVALID) {
      reply.send(errEnvelope(ErrorCode.VALIDATION_FAILED, error.message, req.id));
      return true;
    }
    return false;
  };
  const listImports = defineRoute({
    method: 'GET', path: '/usage/imports', success: { data: usageImportListResponseSchema },
    operationId: 'usageImportList', tags: ['usage'],
  }, async (req, reply) => {
    const retained = core.accessor.get(IRetainedUsageService);
    const sources = await retained.listImportedUsageSources();
    reply.send(okEnvelope({ sources: sources.map(wireSummary) }, req.id));
  });
  mountRoute(app, listImports);
  const exportImport = defineRoute({
    method: 'POST', path: '/usage/imports:export', body: usageImportExportQuerySchema,
    success: { data: usageImportBundleSchema },
    errors: { [ErrorCode.VALIDATION_FAILED]: {}, [ErrorCode.SESSION_BUSY]: {} },
    operationId: 'usageImportExport', tags: ['usage'],
  }, async (req, reply) => {
    try {
      const bundle = await withReplyCloseSignal(reply, (signal) => getService().exportImportedUsage(req.body, signal), req);
      reply.send(okEnvelope(bundle, req.id));
    } catch (error) {
      if (sendUsageImportError(error, req, reply)) return;
      throw error;
    }
  });
  mountRoute(app, exportImport);
  const putImport = defineRoute({
    method: 'PUT', path: '/usage/imports/:sourceId', body: usageImportBundleSchema, params: sourceIdParamsSchema,
    success: { data: usageImportSourceSummarySchema },
    errors: { [ErrorCode.VALIDATION_FAILED]: {} },
    operationId: 'usageImportPut', tags: ['usage'],
  }, async (req, reply) => {
    try {
      if (req.params.sourceId !== req.body.source_id) {
        reply.send(errEnvelope(ErrorCode.VALIDATION_FAILED, `Import source id mismatch: path '${req.params.sourceId}' does not match bundle '${req.body.source_id}'`, req.id));
        return;
      }
      const summary = await withReplyCloseSignal(reply, (signal) => getService().importImportedUsage(req.body, signal), req);
      reply.send(okEnvelope(wireSummary(summary), req.id));
    } catch (error) {
      if (sendUsageImportError(error, req, reply)) return;
      throw error;
    }
  });
  mountRoute(app, putImport, { bodyLimit: 64 * 1024 * 1024 });
  const deleteImport = defineRoute({
    method: 'DELETE', path: '/usage/imports/:sourceId', params: sourceIdParamsSchema,
    success: { data: removedResponseSchema },
    operationId: 'usageImportDelete', tags: ['usage'],
  }, async (req, reply) => {
    const removed = await core.accessor.get(IRetainedUsageService).removeImportedUsageLedger(req.params.sourceId);
    reply.send(okEnvelope({ removed }, req.id));
  });
  mountRoute(app, deleteImport);
  const peerTransfer = (direction: 'push' | 'pull') => defineRoute({
    method: 'POST', path: `/usage/imports/peers/:peerId/${direction}`, body: usageImportPeerTransferSchema, params: peerIdParamsSchema,
    success: { data: usageImportSourceSummarySchema },
    errors: { [ErrorCode.VALIDATION_FAILED]: {}, [ErrorCode.SESSION_NOT_FOUND]: {}, [ErrorCode.SESSION_BUSY]: {} },
    operationId: direction === 'push' ? 'usageImportPeerPush' : 'usageImportPeerPull', tags: ['usage'],
  }, async (req, reply) => {
    const forward = transfer.usagePeerTransfer;
    if (forward === undefined) {
      reply.send(errEnvelope(ErrorCode.SESSION_NOT_FOUND, 'Peer forwarding is not available on this server', req.id));
      return;
    }
    try {
      if (direction === 'push') {
        const bundle = await withReplyCloseSignal(reply, (signal) => getService().exportImportedUsage(req.body, signal), req);
        const outcome = await forward(req.params.peerId, 'usageImportPut', bundle, { sourceId: bundle.source_id });
        const parsed = usageImportSourceSummarySchema.safeParse(outcome.envelope.data);
        if (outcome.status < 200 || outcome.status >= 300 || outcome.envelope.code !== 0 || !parsed.success) {
          reply.send(errEnvelope(ErrorCode.VALIDATION_FAILED, outcome.envelope.msg ?? `Peer import failed with status ${outcome.status}`, req.id));
          return;
        }
        reply.send(okEnvelope(parsed.data, req.id));
        return;
      }
      const outcome = await forward(req.params.peerId, 'usageImportExport', req.body);
      if (outcome.envelope.code === ErrorCode.SESSION_BUSY) {
        reply.send(errEnvelope(ErrorCode.SESSION_BUSY, outcome.envelope.msg ?? 'Peer usage export incomplete; retry later', req.id));
        return;
      }
      const bundle = usageImportBundleSchema.safeParse(outcome.envelope.data);
      if (outcome.status < 200 || outcome.status >= 300 || outcome.envelope.code !== 0 || !bundle.success) {
        reply.send(errEnvelope(ErrorCode.VALIDATION_FAILED, outcome.envelope.msg ?? `Peer export failed with status ${outcome.status}`, req.id));
        return;
      }
      if (req.body.source_id !== undefined && req.body.source_id !== bundle.data.source_id) {
        reply.send(errEnvelope(ErrorCode.VALIDATION_FAILED, 'Peer returned a different usage source', req.id));
        return;
      }
      const summary = await withReplyCloseSignal(reply, (signal) => getService().importImportedUsage(bundle.data, signal), req);
      reply.send(okEnvelope(wireSummary(summary), req.id));
    } catch (error) {
      if (sendUsageImportError(error, req, reply)) return;
      throw error;
    }
  });
  mountRoute(app, peerTransfer('push'));
  mountRoute(app, peerTransfer('pull'));
}
