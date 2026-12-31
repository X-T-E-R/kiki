import { z } from 'zod';
import { ISessionManager, ISessionActivityView, IAgentLifecycleService, IAgentActivityView, IAgentLoopService, IAgentPromptService, IAgentExecutionService, IAgentTaskService, ISessionExecutionControl, type IWorkAdmissionService, type Scope } from '@kiki/agent-core-v2';
import { desktopLifecycleRequestSchema, desktopLifecycleStateSchema, ErrorCode, type DesktopLifecycleState } from '@kiki/protocol';
import { defineRoute } from '../middleware/defineRoute';
import { mountRoute, type RouteHost } from '../middleware/routeHost';
import { errEnvelope, okEnvelope } from '../envelope';
import { writePrivateFile } from '../services/auth/privateFiles';

const PREPARED_PROMPT_SUBMIT_RE = /^\/api\/sessions\/[^/]+\/prompts$/;
const PREPARED_CONTROL_RE = /^\/api\/sessions\/[^/]+\/(?:approvals\/[^/]+|questions\/[^/]+|prompts\/[^/]+:abort|agents\/[^/]+\/model-switches\/[^/]+)$/;

function isDisposedContainerError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('InstantiationService has been disposed');
}

export function desktopPendingWork(core: Scope): string[] {
  const sessions = core.accessor.get(ISessionManager);
  return [...new Set([...sessions.list(), ...sessions.listEphemeral()])].filter(session => {
    try {
      if (session.accessor.get(ISessionActivityView).state().pendingInteraction !== 'none') return true;
      const control = session.accessor.get(ISessionExecutionControl);
      if (control.isPausing()) return true;
      const paused = control.isDurablyPaused();
      for (const agent of session.accessor.get(IAgentLifecycleService).list()) {
        try {
          const observed = agent.accessor.get(IAgentActivityView)?.state();
          if (observed?.background.some(item => item.kind === 'compaction') === true) return true;
          const loopService = agent.accessor.get(IAgentLoopService);
          const loop = loopService.status();
          const prompt = agent.accessor.get(IAgentPromptService);
          const queue = prompt.list();
          const execution = agent.accessor.get(IAgentExecutionService).status();
          const tasks = agent.accessor.get(IAgentTaskService);
          const parked = paused && loop.executionPaused && control.resumePoint(agent.id)?.turnId === loop.activeTurnId;
          if (loop.finalizing || loop.persistenceFailure || queue.launching !== undefined) return true;
          if (!parked && (observed?.turn !== undefined || loop.state === 'running' || queue.active !== undefined ||
            execution.state === 'starting' || execution.state === 'running' || execution.state === 'cancelling')) return true;
          if (paused ? ((loopService.hasQueuedWorkPreventingPausedExit?.() ?? loop.hasPendingRequests) ||
            (tasks.hasWorkPreventingPausedExit?.() ?? tasks.hasUnfinishedWork()))
            : (prompt.hasReadyPending() || loop.hasPendingRequests || queue.pending.length > 0 || tasks.hasUnfinishedWork())) return true;
        } catch (error) {
          if (isDisposedContainerError(error)) continue;
          throw error;
        }
      }
      return false;
    } catch (error) {
      if (isDisposedContainerError(error)) return false;
      throw error;
    }
  }).map(session => session.id);
}

export function registerDesktopLifecycleRoutes(
  app: RouteHost,
  host: { managed: boolean; homeId: string; pendingWork: () => string[]; admission?: IWorkAdmissionService },
  opts: { serverId: string; onShutdown: (reason?: 'shutdown' | 'desktop-lifecycle') => void; pathPrefix?: string; explicitExitPath: string; pid: number; startedAt: number },
): () => boolean {
  const { admission } = host;
  const prepareOperationId = `desktop-prepare:${opts.serverId}`;
  let draining = false;
  let prepared = false;
  let ownedFence = false;
  const state = (): DesktopLifecycleState => ({
    server_id: opts.serverId, home_id: host.homeId, managed: host.managed,
    draining, hot_switch_prepared: prepared,
    work_pending: host.pendingWork(), impact: 'all-windows-in-this-space',
  });
  app.addHook('preHandler', (req, reply, done) => {
    const body = typeof req.body === 'object' && req.body !== null
      ? (req.body as { procedure?: { scope?: string; service?: string; method?: string } })
      : undefined;
    const procedure = body?.procedure;
    const pathname = req.url.split('?')[0] ?? '';
    if (prepared && req.method !== 'GET' && pathname !== '/api/desktop-lifecycle' && pathname !== '/api/runtime-switch' &&
      !PREPARED_PROMPT_SUBMIT_RE.test(pathname) && !PREPARED_CONTROL_RE.test(pathname) &&
      !(procedure?.scope === 'session' && procedure.service === 'sessionExecutionControl' &&
        ['read', 'pause'].includes(procedure.method ?? ''))) {
      reply.send(errEnvelope(ErrorCode.CAPABILITY_UNSUPPORTED, 'This space is preparing a version switch; finish or cancel it before starting new work', req.id));
      return;
    }
    done();
  });
  app.addHook('onRequest', (req, reply, done) => {
    if (draining && req.method !== 'GET') { reply.send(errEnvelope(ErrorCode.CAPABILITY_UNSUPPORTED, 'This space is draining for a desktop restart, update or quit; wait for cleanup before reconnecting', req.id)); return; }
    done();
  });
  const read = defineRoute({ method: 'GET', path: `${opts.pathPrefix ?? ''}/desktop-lifecycle`, success: { data: desktopLifecycleStateSchema }, description: 'Read desktop service ownership and the scope of an explicit restart, update or quit', tags: ['meta'] }, (req, reply) => { reply.send(okEnvelope(state(), req.id)); });
  mountRoute(app, read);
  const mutate = defineRoute({ method: 'POST', path: `${opts.pathPrefix ?? ''}/desktop-lifecycle`, body: desktopLifecycleRequestSchema, success: { data: z.object({ ok: z.literal(true) }) }, errors: { [ErrorCode.CAPABILITY_UNSUPPORTED]: {}, [ErrorCode.VALIDATION_FAILED]: {} }, description: 'Consent to drain and stop exactly this desktop-managed service', tags: ['meta'] }, async (req, reply) => {
    const current = state();
    if (!current.managed) { reply.send(errEnvelope(ErrorCode.CAPABILITY_UNSUPPORTED, 'This service is externally managed; stop it through its owner', req.id)); return; }
    if (req.body.server_id !== opts.serverId) { reply.send(errEnvelope(ErrorCode.VALIDATION_FAILED, 'The service changed; review the affected space again', req.id)); return; }
    if (admission === undefined && (req.body.action !== 'quit' || current.work_pending.length > 0)) {
      reply.send(errEnvelope(ErrorCode.CAPABILITY_UNSUPPORTED, 'Only quit is available during storage maintenance, after the current operation settles.', req.id));
      return;
    }
    if (admission !== undefined && req.body.action === 'cancel-update') {
      prepared = false;
      if (ownedFence) {
        ownedFence = false;
        if (admission.state().operationId === prepareOperationId) admission.reopen(prepareOperationId);
      }
      reply.send(okEnvelope({ ok: true }, req.id));
      return;
    }
    if (current.work_pending.length > 0 && (prepared || req.body.action === 'prepare-update' || !req.body.interrupt_work)) {
      reply.send(errEnvelope(ErrorCode.CAPABILITY_UNSUPPORTED, 'Some work is still settling; wait for its saved outcome before stopping this service', req.id));
      return;
    }
    if (admission !== undefined && req.body.action === 'prepare-update') {
      prepared = true;
      if (admission.state().operationId === undefined) {
        admission.fence(prepareOperationId);
        ownedFence = true;
      }
      reply.send(okEnvelope({ ok: true }, req.id));
      return;
    }
    draining = true;
    try {
      await writePrivateFile(opts.explicitExitPath, JSON.stringify({
        schemaVersion: 1, serverId: opts.serverId, pid: opts.pid, startedAt: opts.startedAt, action: req.body.action,
      }));
    } catch {
      draining = false;
      reply.send(errEnvelope(ErrorCode.CAPABILITY_UNSUPPORTED, 'The explicit exit record could not be saved, so the service was not stopped', req.id));
      return;
    }
    reply.send(okEnvelope({ ok: true }, req.id));
    setImmediate(() => opts.onShutdown('desktop-lifecycle'));
  });
  mountRoute(app, mutate);
  return () => draining;
}
