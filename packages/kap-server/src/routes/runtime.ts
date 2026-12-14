import {
  Error2,
  ErrorCodes,
  IAgentRuntimeBindingService,
  IAgentLifecycleService,
  ISessionContext,
  type Scope,
} from '@kiki/agent-core-v2';
import { RuntimeError } from '@kiki/agent-core-v2/runtime/runtimeRegistry';

import { errEnvelope, okEnvelope } from '../envelope';
import { withSessionOperation } from '../lib/sessionOperationLease';
import { defineRoute } from '../middleware/defineRoute';
import { mountRoute, type RouteHost } from '../middleware/routeHost';
import {
  ErrorCode,
  runtimeBindingResponseSchema,
  sessionRuntimeParamsSchema,
  switchRuntimeRequestSchema,
  type RuntimeBindingResponse,
} from '@kiki/protocol';
import { readPersistedAgentRuntimeFacts } from '@kiki/agent-core-v2/session/agentRuntimeFacts';
import { readSessionObserver } from '../lib/sessionObserver';
import { ensureMainAgent } from '../transport/mainAgent';

export function registerRuntimeRoutes(app: RouteHost, core: Scope): void {
  const getRoute = defineRoute(
    {
      method: 'GET',
      path: '/sessions/{session_id}/runtime',
      params: sessionRuntimeParamsSchema,
      success: { data: runtimeBindingResponseSchema },
      errors: { [ErrorCode.SESSION_NOT_FOUND]: {} },
      description: 'Get the main agent runtime binding',
      tags: ['sessions'],
    },
    async (req, reply) => {
      const sessionId = req.params.session_id;
      const observer = await readSessionObserver(core, sessionId);
      if (observer === undefined) throw new Error2(ErrorCodes.SESSION_NOT_FOUND, `session ${sessionId} does not exist`);
      const main = observer.live?.accessor.get(IAgentLifecycleService).get('main');
      const sessionContext = observer.live?.accessor.get(ISessionContext);
      const workspaceId = sessionContext?.workspaceId ?? observer.summary!.workspaceId;
      const binding = main === undefined
        ? (await readPersistedAgentRuntimeFacts(
            core,
            workspaceId,
            sessionId,
            'main',
            undefined,
            undefined,
            { includeControls: true, sessionScope: sessionContext?.scope() },
          )).controls?.runtimeBinding ?? { workspaceId, runtimeId: 'local' }
        : main.accessor.get(IAgentRuntimeBindingService).get();
      reply.send(okEnvelope(toResponse(binding), req.id));
    },
  );
  mountRoute(app, getRoute);

  const switchRoute = defineRoute(
    {
      method: 'POST',
      path: '/sessions/{session_id}/runtime',
      params: sessionRuntimeParamsSchema,
      body: switchRuntimeRequestSchema,
      success: { data: runtimeBindingResponseSchema },
      errors: {
        [ErrorCode.VALIDATION_FAILED]: {},
        [ErrorCode.SESSION_NOT_FOUND]: {},
        [ErrorCode.RUNTIME_NOT_FOUND]: {},
        [ErrorCode.RUNTIME_UNAVAILABLE]: {},
      },
      description: 'Switch the main agent runtime binding',
      tags: ['sessions'],
    },
    async (req, reply) => {
      try {
        await withRuntime(core, req.params.session_id, async (service) => {
          reply.send(okEnvelope(toResponse(service.switch(req.body.runtime_id)), req.id));
        });
      } catch (error) {
        if (error instanceof RuntimeError) {
          const code = error.code === 'runtime.not_found'
            ? ErrorCode.RUNTIME_NOT_FOUND
            : ErrorCode.RUNTIME_UNAVAILABLE;
          reply.send(errEnvelope(code, error.message, req.id));
          return;
        }
        throw error;
      }
    },
  );
  mountRoute(app, switchRoute);
}

async function withRuntime<T>(core: Scope, sessionId: string, work: (service: IAgentRuntimeBindingService) => Promise<T>): Promise<T> {
  return withSessionOperation(core, sessionId, async (session) => {
    if (session === undefined) throw new Error2(ErrorCodes.SESSION_NOT_FOUND, `session ${sessionId} does not exist`);
    const agent = await ensureMainAgent(session);
    return work(agent.accessor.get(IAgentRuntimeBindingService));
  });
}

function toResponse(binding: { workspaceId: string; runtimeId: string }): RuntimeBindingResponse {
  return { workspace_id: binding.workspaceId, runtime_id: binding.runtimeId };
}
