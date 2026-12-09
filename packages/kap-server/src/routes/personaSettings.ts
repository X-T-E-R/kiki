import { IAgentLifecycleService, IAgentProfileService, IAgentTaskService, IEventService, ISessionIndex, ISessionManager, MAIN_AGENT_ID, getLiveSessionById, type ISessionScopeHandle, type Scope } from '@kiki/agent-core-v2';
import { IPersonaStore } from '@kiki/agent-core-v2/app/persona/personaStore';
import { SessionMetaUpdated } from '@kiki/agent-core-v2/session/sessionMetadata/sessionMetaEvents';
import { PERSISTED_AGENT_PROFILE_INLINE_BYTE_BUDGET, readPersistedAgentProfileSnapshot } from './agentProfileSnapshot';
import { applyPersonaSettingsRequestSchema, sessionPersonaSettingsSchema, ErrorCode } from '@kiki/protocol';
import { z } from 'zod';
import { errEnvelope, okEnvelope } from '../envelope';
import { withSessionOperation } from '../lib/sessionOperationLease';
import { defineRoute } from '../middleware/defineRoute';
import { mountRoute, type RouteHost } from '../middleware/routeHost';
import { readColdSessionMeta } from '../services/snapshot/coldSessionMeta';
import { ensureMainAgent } from '../transport/mainAgent';
import { mapError } from '../transport/errors';

export function registerPersonaSettingsRoutes(app: RouteHost, core: Scope): void {
  const params = z.object({ session_id: z.string().min(1) });
  const read = async (sessionId: string) => {
    const live = getLiveSessionById(core.accessor, sessionId);
    const summary = live === undefined ? await core.accessor.get(ISessionIndex).get(sessionId) : undefined;
    if (live === undefined && summary === undefined) return undefined;
    const coldMain = summary === undefined ? undefined : (await readColdSessionMeta(core, summary.workspaceId, sessionId))?.agents?.[MAIN_AGENT_ID];
    const profile = live?.accessor.get(IAgentLifecycleService).get(MAIN_AGENT_ID)?.accessor.get(IAgentProfileService).data()
      ?? (summary === undefined ? undefined : await readPersistedAgentProfileSnapshot(
        core, summary.workspaceId, sessionId, MAIN_AGENT_ID, coldMain, undefined,
        { inlineByteBudget: PERSISTED_AGENT_PROFILE_INLINE_BYTE_BUDGET },
      ));
    const personaId = profile?.personaId ?? summary?.personaId;
    const latest = personaId === undefined ? undefined : await core.accessor.get(IPersonaStore).get(personaId);
    return {
      personaId, boundRevision: profile?.personaRevision, latestRevision: latest?.revision,
      hasUpdate: latest !== undefined && latest.revision !== profile?.personaRevision,
      overrides: profile?.personaOverrides,
    };
  };
  const get = defineRoute({
    method: 'GET', path: '/sessions/{session_id}/persona-settings', params,
    success: { data: sessionPersonaSettingsSchema }, errors: { [ErrorCode.SESSION_NOT_FOUND]: {} },
    description: 'Read frozen and current persona settings without resuming a conversation', tags: ['sessions'],
  }, async (req, reply) => {
    const data = await read(req.params.session_id);
    reply.send(data === undefined ? errEnvelope(ErrorCode.SESSION_NOT_FOUND, 'Session not found', req.id) : okEnvelope(data, req.id));
  });
  mountRoute(app, get);
  const apply = defineRoute({
    method: 'POST', path: '/sessions/{session_id}/persona-settings', params, body: applyPersonaSettingsRequestSchema,
    success: { data: sessionPersonaSettingsSchema }, errors: { [ErrorCode.SESSION_NOT_FOUND]: {}, [ErrorCode.VALIDATION_FAILED]: {} },
    description: 'Explicitly apply current persona settings at an idle boundary', tags: ['sessions'],
  }, async (req, reply) => {
    const applyToSession = async (session: ISessionScopeHandle, includeReceipt: boolean): Promise<void> => {
      const agent = await ensureMainAgent(session);
      await Promise.all(session.accessor.get(IAgentLifecycleService).list().map(async (handle) => handle.accessor.get(IAgentTaskService).resumeRestoration?.()));
      await agent.accessor.get(IAgentProfileService).applyPersonaSettings(req.body.restoreDefaults);
      core.accessor.get(IEventService).publish(
        new SessionMetaUpdated({
          payload: {
            agentId: MAIN_AGENT_ID,
            sessionId: req.params.session_id,
            patch: {},
          },
        }),
      );
      const current = await read(req.params.session_id);
      reply.send(okEnvelope(includeReceipt && current !== undefined ? { ...current, applied: true } : current, req.id));
    };
    try {
      if (req.body.onlyIfLive === true) {
        const manager = core.accessor.get(ISessionManager);
        if (manager.acquireLive === undefined) throw new Error('live session leases are unavailable');
        const lease = await manager.acquireLive(req.params.session_id, 'persona-settings');
        if (lease === undefined) {
          const data = await read(req.params.session_id);
          reply.send(
            data === undefined
              ? errEnvelope(ErrorCode.SESSION_NOT_FOUND, 'Session not found', req.id)
              : okEnvelope({ ...data, applied: false, reason: 'session_cold' as const }, req.id),
          );
          return;
        }
        try {
          await applyToSession(lease.handle, true);
        } finally {
          await lease.dispose();
        }
        return;
      }
      await withSessionOperation(core, req.params.session_id, async (session) => {
        if (session === undefined) { reply.send(errEnvelope(ErrorCode.SESSION_NOT_FOUND, 'Session not found', req.id)); return; }
        await applyToSession(session, false);
      });
    } catch (error) {
      reply.send(mapError(error, req.id));
    }
  });
  mountRoute(app, apply);
}
