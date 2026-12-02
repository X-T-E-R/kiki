import { INbSearchService, type Scope } from '@kiki/agent-core-v2';
import {
  nbSearchCapabilitiesSchema,
  nbSearchTestStatusSchema,
  nbSearchManagedCredentialReadSchema,
  nbSearchManagedCredentialWriteSchema,
  nbSearchManagedCredentialViewSchema,
  nbSearchKeyUsageRequestSchema,
  nbSearchKeyUsageViewSchema,
  nbSearchProbeRequestSchema,
  nbSearchProbeResultSchema,
  ErrorCode,
} from '@kiki/protocol';
import { ManagedCredentialError } from '@kiki/agent-core-v2/app/nbSearch/managedCredentials';

import { errEnvelope, okEnvelope } from '../envelope';
import { defineRoute } from '../middleware/defineRoute';
import { mountRoute, type RouteHost } from '../middleware/routeHost';
import { withReplyCloseSignal } from '../procedures/requestSignal';

export function registerNbSearchRoutes(app: RouteHost, core: Scope): void {
  const capabilitiesRoute = defineRoute(
    {
      method: 'GET',
      path: '/nb-search/capabilities',
      success: { data: nbSearchCapabilitiesSchema },
      description: 'Get secret-free nb-search runtime capabilities',
      tags: ['nb-search'],
    },
    async (req, reply) => {
      const capabilities = await core.accessor.get(INbSearchService).capabilities();
      reply.send(okEnvelope(capabilities, req.id));
    },
  );
  mountRoute(app, capabilitiesRoute);

  const testRoute = defineRoute(
    {
      method: 'GET',
      path: '/nb-search/test',
      success: { data: nbSearchTestStatusSchema },
      description: 'Get local nb-search default readiness status',
      tags: ['nb-search'],
    },
    async (req, reply) => {
      const status = await core.accessor.get(INbSearchService).test();
      reply.send(okEnvelope(status, req.id));
    },
  );
  mountRoute(app, testRoute);

  const usageRoute = defineRoute({
    method: 'POST', path: '/nb-search/keys/usage', body: nbSearchKeyUsageRequestSchema,
    success: { data: nbSearchKeyUsageViewSchema },
    errors: { [ErrorCode.VALIDATION_FAILED]: {} },
    description: 'On-demand secret-free key health and balances. Cold or expired caches can query provider usage endpoints even without refresh.',
    tags: ['nb-search'],
  }, async (req, reply) => {
    try {
      reply.send(okEnvelope(await core.accessor.get(INbSearchService).keyUsage(req.body.instance_id, req.body.refresh), req.id));
    } catch {
      reply.send(errEnvelope(ErrorCode.VALIDATION_FAILED, 'Key usage is unavailable for the selected instance; check configuration and retry.', req.id));
    }
  });
  mountRoute(app, usageRoute);

  const readRoute = defineRoute({
    method: 'POST', path: '/nb-search/credentials/read', body: nbSearchManagedCredentialReadSchema,
    success: { data: nbSearchManagedCredentialViewSchema },
    errors: { [ErrorCode.VALIDATION_FAILED]: {} },
    description: 'Read Kiki-managed nb-search credential status; reveal returns only a Kiki-managed value on explicit request.',
    tags: ['nb-search'],
  }, async (req, reply) => {
    try {
      reply.send(okEnvelope(await core.accessor.get(INbSearchService).readManagedCredential(req.body.instance_id, req.body.reveal), req.id));
    } catch {
      reply.send(errEnvelope(ErrorCode.VALIDATION_FAILED, 'Managed nb-search credential is unavailable or its binding changed.', req.id));
    }
  });
  mountRoute(app, readRoute);

  const writeRoute = defineRoute({
    method: 'POST', path: '/nb-search/credentials/write', body: nbSearchManagedCredentialWriteSchema,
    success: { data: nbSearchManagedCredentialViewSchema },
    errors: { [ErrorCode.VALIDATION_FAILED]: {}, [ErrorCode.CONFIG_REVISION_CONFLICT]: {} },
    description: 'Store, overwrite or clear a Kiki-managed nb-search credential with optimistic concurrency.',
    tags: ['nb-search'],
  }, async (req, reply) => {
    try {
      reply.send(okEnvelope(await core.accessor.get(INbSearchService).writeManagedCredential(req.body.instance_id, req.body.value, req.body.expected_version, req.body.expected_binding), req.id));
    } catch (error) {
      const changed = error instanceof ManagedCredentialError && error.reason === 'changed';
      reply.send(errEnvelope(changed ? ErrorCode.CONFIG_REVISION_CONFLICT : ErrorCode.VALIDATION_FAILED,
        changed ? 'Managed nb-search credential changed; reload before saving.' : 'Managed nb-search credential could not be saved; check the configured slot and storage.', req.id));
    }
  });
  mountRoute(app, writeRoute);

  const probeRoute = defineRoute({
    method: 'POST', path: '/nb-search/probe', body: nbSearchProbeRequestSchema,
    success: { data: nbSearchProbeResultSchema },
    errors: { [ErrorCode.VALIDATION_FAILED]: {} },
    description: 'Run one bounded secret-free connectivity probe against a saved or draft nb-search provider instance.',
    tags: ['nb-search'],
  }, async (req, reply) => {
    try {
      const result = await withReplyCloseSignal(
        reply,
        (signal) => core.accessor.get(INbSearchService).probe(req.body, { signal }),
        req,
      );
      reply.send(okEnvelope(result, req.id));
    } catch {
      reply.send(errEnvelope(ErrorCode.VALIDATION_FAILED, 'Connectivity probe could not run for the selected provider; check configuration and retry.', req.id));
    }
  });
  mountRoute(app, probeRoute);
}
