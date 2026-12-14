import {
  ErrorCodes,
  IAgentFullCompactionService,
  IAgentLifecycleService,
  IAgentProfileService,
  IConfigService,
  ISessionAgentProfileCatalog,
  MAIN_AGENT_ID,
  isError2,
  programForSession,
  type Scope,
} from '@kiki/agent-core-v2';
import { IModelService } from '@kiki/agent-core-v2/kosong/model/model';
import { globalPercentFromTokens } from '@kiki/agent-core-v2/agent/fullCompaction/autoCompact';
import { isExternalExecutorProfile } from '@kiki/agent-core-v2/agent/fullCompaction/proactiveRenewal';
import type { LoopControl } from '@kiki/agent-core-v2/agent/loop/configSection';
import { autoCompactStatusSchema, autoCompactWriteSchema, autoCompactWriteResultSchema, ErrorCode } from '@kiki/protocol';
import { z } from 'zod';

import { errEnvelope, okEnvelope } from '../envelope';
import { withSessionOperation } from '../lib/sessionOperationLease';
import { readAgentObserver } from '../lib/sessionObserver';
import { defineRoute } from '../middleware/defineRoute';
import { mountRoute, type RouteHost } from '../middleware/routeHost';
import { ensureSessionAgent } from '../lib/sessionAgent';
import { readPersistedAutoCompact } from './persistedCompactionSettings';

const params = z.object({ session_id: z.string().min(1), agent_id: z.string().min(1) });
const path = '/sessions/{session_id}/agents/{agent_id}/auto-compact';
const errors = {
  [ErrorCode.VALIDATION_FAILED]: {},
  [ErrorCode.SESSION_NOT_FOUND]: {},
  [ErrorCode.MODEL_NOT_FOUND]: {},
  [ErrorCode.AGENT_PROFILE_READ_ONLY]: {},
};

function missingModelEnvelope(error: unknown, requestId: string): ReturnType<typeof errEnvelope> | undefined {
  if (!isError2(error) || (error.code !== ErrorCodes.MODEL_NOT_CONFIGURED && error.code !== ErrorCodes.REQUEST_INVALID)) return undefined;
  return errEnvelope(ErrorCode.VALIDATION_FAILED, error.message, requestId);
}

function externalExecutorEnvelope(
  profileData: ReturnType<IAgentProfileService['data']>,
  requestId: string,
): ReturnType<typeof errEnvelope> | undefined {
  if (!isExternalExecutorProfile(profileData)) return undefined;
  const executor = profileData.executorId ?? profileData.driver ?? 'external';
  return errEnvelope(
    ErrorCode.VALIDATION_FAILED,
    `Automatic compaction settings are unavailable for external executor "${executor}".`,
    requestId,
  );
}

export function registerAutoCompactRoutes(app: RouteHost, core: Scope): void {
  const read = defineRoute({
    method: 'GET', path, params, querystring: z.object({ observe: z.enum(['true', 'false']).optional() }),
    success: { data: autoCompactStatusSchema }, errors: { ...errors, [ErrorCode.SESSION_BUSY]: {} },
    description: 'Read the effective automatic compaction point; observe reads never restore a cold agent',
    tags: ['sessions'],
  }, async (req, reply) => {
    if (req.query.observe === 'true') {
      const observed = await readAgentObserver(core, req.params.session_id, req.params.agent_id);
      if (observed === undefined) { reply.send(errEnvelope(ErrorCode.SESSION_NOT_FOUND, 'Session not found', req.id)); return; }
      if (observed.agent === undefined) {
        if (observed.metadata?.executor !== undefined && observed.metadata.executor !== 'native') {
          reply.send(errEnvelope(
            ErrorCode.VALIDATION_FAILED,
            `Automatic compaction settings are unavailable for external executor "${observed.metadata.executor}".`,
            req.id,
          ));
          return;
        }
        const bound = observed.metadata?.model !== undefined
          || observed.metadata?.endpoint !== undefined
          || (observed.metadata?.contextTokens ?? 0) > 0;
        if (bound) {
          const persisted = await readPersistedAutoCompact(
            core,
            observed.workspaceId,
            req.params.session_id,
            req.params.agent_id,
            observed.metadata,
            undefined,
            observed.sessionScope,
          );
          if (persisted !== undefined) {
            reply.send(okEnvelope(persisted, req.id));
            return;
          }
        }
        reply.send(errEnvelope(ErrorCode.VALIDATION_FAILED,
          req.params.agent_id === MAIN_AGENT_ID ? 'Model not set' : 'Agent is not active in this session', req.id));
        return;
      }
      const externalObserved = externalExecutorEnvelope(observed.agent.accessor.get(IAgentProfileService).data(), req.id);
      if (externalObserved !== undefined) {
        reply.send(externalObserved);
        return;
      }
      try { reply.send(okEnvelope(observed.agent.accessor.get(IAgentFullCompactionService).getAutoCompact(), req.id)); }
      catch (error) { const missing = missingModelEnvelope(error, req.id); if (missing === undefined) throw error; reply.send(missing); }
      return;
    }
    await withSessionOperation(core, req.params.session_id, async (session) => {
      if (session === undefined) {
        reply.send(errEnvelope(ErrorCode.SESSION_NOT_FOUND, 'Session not found', req.id));
        return;
      }
      const agent = session.accessor.get(IAgentLifecycleService).get(req.params.agent_id);
      if (agent === undefined) {
        reply.send(errEnvelope(ErrorCode.VALIDATION_FAILED,
          req.params.agent_id === MAIN_AGENT_ID ? 'Model not set' : 'Agent is not active in this session', req.id));
        return;
      }
      const externalActive = externalExecutorEnvelope(agent.accessor.get(IAgentProfileService).data(), req.id);
      if (externalActive !== undefined) {
        reply.send(externalActive);
        return;
      }
      const compact = agent.accessor.get(IAgentFullCompactionService);
      try {
        reply.send(okEnvelope(compact.getAutoCompact(), req.id));
      } catch (error) {
        const missing = missingModelEnvelope(error, req.id);
        if (missing === undefined) throw error;
        reply.send(missing);
      }
    }, undefined, { priority: 'background' });
  });
  mountRoute(app, read);

  const write = defineRoute({
    method: 'PATCH', path, params, body: autoCompactWriteSchema,
    success: { data: autoCompactWriteResultSchema }, errors,
    description: 'Change this agent session override, optionally saving the token point as the model, profile or global default',
    tags: ['sessions'],
  }, async (req, reply) => {
    await withSessionOperation(core, req.params.session_id, async (session) => {
      if (session === undefined) {
        reply.send(errEnvelope(ErrorCode.SESSION_NOT_FOUND, 'Session not found', req.id));
        return;
      }
      const agent = await ensureSessionAgent(core, session, req.params.agent_id);
      const compact = agent.accessor.get(IAgentFullCompactionService);
      const profile = agent.accessor.get(IAgentProfileService);
      const externalWrite = externalExecutorEnvelope(profile.data(), req.id);
      if (externalWrite !== undefined) {
        reply.send(externalWrite);
        return;
      }
      if (!profile.hasModel()) {
        try {
          compact.getAutoCompact();
          reply.send(errEnvelope(ErrorCode.VALIDATION_FAILED, 'Model not set', req.id));
        } catch (error) {
          const missing = missingModelEnvelope(error, req.id);
          if (missing === undefined) throw error;
          reply.send(missing);
        }
        return;
      }
      const tokens = req.body.tokens;
      let savedAs: string | number | undefined;
      if (req.body.save === 'model' && tokens !== null) {
        const id = profile.getModel();
        const models = core.accessor.get(IModelService);
        const model = models.get(id);
        if (model === undefined) {
          reply.send(errEnvelope(ErrorCode.MODEL_NOT_FOUND, `Model ${id} not found`, req.id));
          return;
        }
        await models.set(id, { ...model, autoCompact: tokens });
        savedAs = tokens;
      } else if (req.body.save === 'profile' && tokens !== null) {
        const bound = profile.data().boundProfile;
        const source = bound?.fileDefinition?.source;
        const name = profile.data().profileName;
        const program = await programForSession(core.accessor, req.params.session_id);
        if (name === undefined || program === undefined ||
            (source !== 'user' && source !== 'project' && source !== 'extra')) {
          reply.send(errEnvelope(ErrorCode.AGENT_PROFILE_READ_ONLY, 'The active profile is not an editable file-backed profile', req.id));
          return;
        }
        await program.agentProfileWriter.update({
          name, scope: source, sourcePath: bound?.fileDefinition?.path, autoCompact: tokens,
        });
        await session.accessor.get(ISessionAgentProfileCatalog).reload();
        savedAs = tokens;
      } else if (req.body.save === 'global' && tokens !== null) {
        const config = core.accessor.get(IConfigService);
        const percent = globalPercentFromTokens(tokens, compact.getAutoCompact().effectiveMaxContextTokens);
        await config.replace('loopControl', {
          ...config.get<LoopControl>('loopControl'),
          compactionTriggerRatio: undefined,
          compactionSoftContextSize: undefined,
          autoCompact: percent,
        });
        savedAs = percent;
      }
      compact.setAutoCompactOverride(tokens);
      profile.republishStatus();
      const defaultStatus = compact.getDefaultAutoCompact();
      const effectiveBeforeClear = compact.getAutoCompact();
      const overrideCleared = req.body.save !== undefined &&
        effectiveBeforeClear.source === 'session' && effectiveBeforeClear.tokens === defaultStatus.tokens;
      if (overrideCleared) compact.setAutoCompactOverride(null);
      reply.send(okEnvelope({ effective: compact.getAutoCompact(), default: defaultStatus, overrideCleared, savedAs }, req.id));
    });
  });
  mountRoute(app, write);
}
