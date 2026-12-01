import {
  Error2, ErrorCodes, IAgentRuntimeService, ISessionApprovalService, ISessionContext, ISessionInteractionService, ISessionManager, ISessionMetadata, ISessionStateService, ISshHostService,
  ISshConnectionGateService, sessionSshHostsKey, sshHostFingerprint, type Scope, type SshConnectionGateService,
} from '@kiki/agent-core-v2';
import { parseTransientSshTarget } from '@kiki/agent-core-v2/app/ssh/sshConfig';
import {
  ErrorCode, sshHostInputSchema, sshHostResponseSchema, sshHostsResponseSchema,
  sshHostStatusSchema, sshSessionHostsResponseSchema, sshApprovalSubmitSchema, sshConfigSyncSettingsSchema, sshHostKeysSchema,
  copySharedSshCredentialsRequestSchema, copySharedSshCredentialsResponseSchema,
} from '@kiki/protocol';
import { z } from 'zod';

import { errEnvelope, okEnvelope } from '../envelope';
import { withSessionOperation } from '../lib/sessionOperationLease';
import { readSessionObserver } from '../lib/sessionObserver';
import { defineRoute } from '../middleware/defineRoute';
import { mountRoute, type RouteHost } from '../middleware/routeHost';
import { ensureMainAgent } from '../transport/mainAgent';
import { parseActionSuffix } from './action-suffix';

const hostId = z.string().min(1).regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
const params = z.object({ id: hostId });
const querystring = z.object({ workspace_id: z.string().min(1).optional() });

export function registerSshRoutes(app: RouteHost, core: Scope): void {
  const hosts = () => core.accessor.get(ISshHostService);
  const sessions = core.accessor.get(ISessionManager);
  sessions.onWillCloseSession?.((event) => {
    event.waitUntil(hosts().removeSessionTransients(event.sessionId));
  });
  sessions.onDidCloseSession?.(({ sessionId, reason }) => {
    if (reason === 'evict') void hosts().removeSessionTransients(sessionId).catch(() => undefined);
  });
  sessions.onDidDeleteSession?.(({ sessionId }) => {
    void hosts().removeSessionTransients(sessionId).catch(() => undefined);
  });
  const list = defineRoute({
    method: 'GET', path: '/ssh/hosts', querystring,
    success: { data: sshHostsResponseSchema }, tags: ['ssh'],
  }, async (req, reply) => {
    const entries = await hosts().list(req.query.workspace_id);
    const statuses = Object.fromEntries(entries.map((entry) => [entry.id, hosts().status(entry.id, req.query.workspace_id)]));
    reply.send(okEnvelope({ hosts: entries, statuses }, req.id));
  });
  mountRoute(app, list);

  const discover = defineRoute({
    method: 'GET', path: '/ssh/hosts::discover',
    success: { data: sshHostsResponseSchema }, tags: ['ssh'],
  }, async (req, reply) => {
    reply.send(okEnvelope({ hosts: await hosts().discover() }, req.id));
  });
  mountRoute(app, discover);

  const upsert = defineRoute({
    method: 'PUT', path: '/ssh/hosts/{id}', params, querystring,
    body: sshHostInputSchema,
    success: { data: sshHostResponseSchema }, tags: ['ssh'],
    errors: { [ErrorCode.VALIDATION_FAILED]: {} },
  }, async (req, reply) => {
    try {
      await hosts().upsert({ ...req.body, id: req.params.id }, req.query.workspace_id);
      const record = (await hosts().list(req.query.workspace_id)).find((entry) => entry.id === req.params.id);
      if (record === undefined) throw new Error('Host disappeared after update');
      reply.send(okEnvelope({ host: record }, req.id));
    } catch (error) {
      if (error instanceof Error && /^Invalid SSH|^SSH roots|^SSH host name/.test(error.message)) {
        reply.send(errEnvelope(ErrorCode.VALIDATION_FAILED, error.message, req.id));
        return;
      }
      throw error;
    }
  });
  mountRoute(app, upsert);

  const remove = defineRoute({
    method: 'DELETE', path: '/ssh/hosts/{id}', params, querystring,
    success: { data: z.object({ removed: z.literal(true) }) }, tags: ['ssh'],
  }, async (req, reply) => {
    await hosts().remove(req.params.id, req.query.workspace_id);
    reply.send(okEnvelope({ removed: true }, req.id));
  });
  mountRoute(app, remove);

  const syncStatus = defineRoute({
    method: 'GET', path: '/ssh/config-sync',
    success: { data: sshConfigSyncSettingsSchema }, tags: ['ssh'],
  }, async (req, reply) => {
    reply.send(okEnvelope(await hosts().configSync(), req.id));
  });
  mountRoute(app, syncStatus);

  const sync = defineRoute({
    method: 'PUT', path: '/ssh/config-sync',
    body: z.object({ enabled: z.boolean() }),
    success: { data: sshConfigSyncSettingsSchema }, tags: ['ssh'],
  }, async (req, reply) => {
    await hosts().setSyncSshConfig(req.body.enabled);
    reply.send(okEnvelope(await hosts().configSync(), req.id));
  });
  mountRoute(app, sync);

  const approvalStatus = defineRoute({
    method: 'GET', path: '/ssh/connection-approval',
    success: { data: z.object({ enabled: z.boolean() }) }, tags: ['ssh'],
  }, async (req, reply) => {
    reply.send(okEnvelope({ enabled: await hosts().connectionApprovalEnabled() }, req.id));
  });
  mountRoute(app, approvalStatus);

  const approvalUpdate = defineRoute({
    method: 'PUT', path: '/ssh/connection-approval',
    body: z.object({ enabled: z.boolean() }),
    success: { data: z.object({ enabled: z.boolean() }) }, tags: ['ssh'],
  }, async (req, reply) => {
    await hosts().setConnectionApproval(req.body.enabled);
    reply.send(okEnvelope({ enabled: req.body.enabled }, req.id));
  });
  mountRoute(app, approvalUpdate);

  const copyCredentials = defineRoute({
    method: 'POST', path: '/ssh/credentials:copy-to-isolated',
    body: copySharedSshCredentialsRequestSchema,
    success: { data: copySharedSshCredentialsResponseSchema }, tags: ['ssh'],
    errors: { [ErrorCode.VALIDATION_FAILED]: {} },
  }, async (req, reply) => {
    try {
      reply.send(okEnvelope({ hosts: await hosts().copySharedCredentialsToIsolated(req.body.hosts) }, req.id));
    } catch (error) {
      if (error instanceof Error && (/^SSH credential copying requires|^Unknown Kiki SSH host/.test(error.message))) {
        reply.send(errEnvelope(ErrorCode.VALIDATION_FAILED, error.message, req.id));
        return;
      }
      throw error;
    }
  });
  mountRoute(app, copyCredentials);

  const actionParams = z.object({ tail: z.string().min(1) });
  const status = defineRoute({
    method: 'GET', path: '/ssh/hosts/{tail}', params: actionParams, querystring,
    success: { data: z.union([sshHostStatusSchema, sshHostKeysSchema]) }, tags: ['ssh'],
    errors: { [ErrorCode.SSH_HOST_NOT_FOUND]: {}, [ErrorCode.VALIDATION_FAILED]: {} },
  }, async (req, reply) => {
    const action = parseActionSuffix({ tail: req.params.tail, allowedActions: ['status', 'host-keys'], resourceLabel: 'ssh host' });
    if (action.kind !== 'action' || !hostId.safeParse(action.id).success) {
      reply.send(errEnvelope(ErrorCode.VALIDATION_FAILED, 'Unsupported SSH host action', req.id));
      return;
    }
    if (!(await hosts().list(req.query.workspace_id)).some((entry) => entry.id === action.id)) {
      reply.send(errEnvelope(ErrorCode.SSH_HOST_NOT_FOUND, 'Unknown SSH host', req.id));
      return;
    }
    reply.send(okEnvelope(action.action === 'host-keys'
      ? await hosts().hostKeys(action.id, req.query.workspace_id)
      : hosts().status(action.id, req.query.workspace_id), req.id));
  });
  mountRoute(app, status);

  const action = defineRoute({
    method: 'POST', path: '/ssh/hosts/{tail}', params: actionParams, querystring,
    success: { data: z.union([z.object({ written: z.literal(true) }), z.object({ disconnected: z.literal(true) })]) }, tags: ['ssh'],
    errors: { [ErrorCode.SSH_HOST_NOT_FOUND]: {}, [ErrorCode.VALIDATION_FAILED]: {} },
  }, async (req, reply) => {
    const parsed = parseActionSuffix({ tail: req.params.tail, allowedActions: ['write-back', 'disconnect'], resourceLabel: 'ssh host' });
    if (parsed.kind !== 'action' || !hostId.safeParse(parsed.id).success) {
      reply.send(errEnvelope(ErrorCode.VALIDATION_FAILED, 'Unsupported SSH host action', req.id));
      return;
    }
    const record = (await hosts().list(req.query.workspace_id)).find((entry) => entry.id === parsed.id);
    if (record === undefined) {
      reply.send(errEnvelope(ErrorCode.SSH_HOST_NOT_FOUND, 'Unknown SSH host', req.id));
      return;
    }
    if (parsed.action === 'disconnect') {
      await hosts().disconnect(parsed.id, req.query.workspace_id);
      reply.send(okEnvelope({ disconnected: true }, req.id));
      return;
    }
    if (record.source !== 'kiki' || record.hostname === undefined || record.user === undefined) {
      reply.send(errEnvelope(ErrorCode.VALIDATION_FAILED, 'Only Kiki hosts with explicit hostname and user can be written back', req.id));
      return;
    }
    try {
      await hosts().writeBack(parsed.id, req.query.workspace_id);
      reply.send(okEnvelope({ written: true }, req.id));
    } catch (error) {
      if (error instanceof Error && /already exists/.test(error.message)) {
        reply.send(errEnvelope(ErrorCode.VALIDATION_FAILED, error.message, req.id));
      } else throw error;
    }
  });
  mountRoute(app, action);

  const sessionParams = z.object({ session_id: z.string().min(1) });
  const sessionHostParams = sessionParams.extend({
    host_id: z.string().min(1).refine((value) => hostId.safeParse(value).success || parseTransientSshTarget(value) !== undefined),
  });
  const sessionList = defineRoute({
    method: 'GET', path: '/sessions/{session_id}/ssh/hosts', params: sessionParams,
    success: { data: sshSessionHostsResponseSchema }, tags: ['ssh'],
    errors: { [ErrorCode.SESSION_NOT_FOUND]: {} },
  }, async (req, reply) => {
    const observed = await readSessionObserver(core, req.params.session_id);
    if (observed === undefined) throw new Error2(ErrorCodes.SESSION_NOT_FOUND, `session ${req.params.session_id} does not exist`);
    const session = observed.live;
    const state = session?.accessor.get(ISessionStateService);
    const joined = state?.has(sessionSshHostsKey) ? state.get(sessionSshHostsKey)
      : (session === undefined ? observed.metadata : await session.accessor.get(ISessionMetadata).read())?.sshHosts ?? sessionSshHostsKey.initial();
    const workspaceId = session === undefined ? observed.summary!.workspaceId : session.accessor.get(ISessionContext).workspaceId;
    const configured = await hosts().list(workspaceId, req.params.session_id);
    reply.send(okEnvelope({ hosts: configured.filter((host) => joined[host.id] !== undefined)
      .map((host) => ({ host, status: hosts().status(host.id, workspaceId) })) }, req.id));
  });
  mountRoute(app, sessionList);

  const sessionAdd = defineRoute({
    method: 'PUT', path: '/sessions/{session_id}/ssh/hosts/{host_id}', params: sessionHostParams,
    success: { data: sshHostResponseSchema }, tags: ['ssh'],
    errors: { [ErrorCode.SESSION_NOT_FOUND]: {}, [ErrorCode.SSH_HOST_NOT_FOUND]: {} },
  }, async (req, reply) => {
    await withSessionSsh(core, req.params.session_id, async (_state, workspaceId, gate) => {
      const host = (await hosts().list(workspaceId)).find((entry) => entry.id === req.params.host_id);
      if (host === undefined) {
        reply.send(errEnvelope(ErrorCode.SSH_HOST_NOT_FOUND, 'Unknown SSH host', req.id));
        return;
      }
      const fingerprint = sshHostFingerprint(host, await hosts().resolveTarget(host.id, workspaceId));
      const current = (await hosts().list(workspaceId)).find((entry) => entry.id === host.id);
      if (current === undefined || sshHostFingerprint(current, await hosts().resolveTarget(host.id, workspaceId)) !== fingerprint) {
        reply.send(errEnvelope(ErrorCode.VALIDATION_FAILED, 'SSH host changed while joining session', req.id));
        return;
      }
      await gate.setSessionHosts((joined) => ({ ...joined, [host.id]: fingerprint }));
      reply.send(okEnvelope({ host }, req.id));
    });
  });
  mountRoute(app, sessionAdd);

  const sessionRemove = defineRoute({
    method: 'DELETE', path: '/sessions/{session_id}/ssh/hosts/{host_id}', params: sessionHostParams,
    success: { data: z.object({ removed: z.literal(true) }) }, tags: ['ssh'],
    errors: { [ErrorCode.SESSION_NOT_FOUND]: {} },
  }, async (req, reply) => {
    await withSessionSsh(core, req.params.session_id, async (_state, workspaceId, gate) => {
      await gate.setSessionHosts((current) => {
        const joined = { ...current };
        delete joined[req.params.host_id];
        return joined;
      });
      await hosts().removeTransient(req.params.host_id, workspaceId, req.params.session_id);
      reply.send(okEnvelope({ removed: true }, req.id));
    });
  });
  mountRoute(app, sessionRemove);

  const submitApproval = defineRoute({
    method: 'POST', path: '/sessions/{session_id}/ssh/approvals/{approval_id}',
    params: z.object({ session_id: z.string().min(1), approval_id: z.string().min(1) }),
    body: sshApprovalSubmitSchema,
    success: { data: z.object({ resolved: z.literal(true) }) }, tags: ['ssh'],
    errors: { [ErrorCode.APPROVAL_NOT_FOUND]: {}, [ErrorCode.VALIDATION_FAILED]: {} },
  }, async (req, reply) => {
    await withSessionOperation(core, req.params.session_id, async (session) => {
      if (session === undefined) {
        reply.send(errEnvelope(ErrorCode.APPROVAL_NOT_FOUND, 'SSH approval not found', req.id));
        return;
      }
      const interaction = session.accessor.get(ISessionInteractionService)
        .listPending('approval').find((entry) => entry.id === req.params.approval_id);
      const detail = (interaction?.payload as { ssh?: { kind: string; prompts?: readonly unknown[] } } | undefined)?.ssh;
      if (detail === undefined) {
        reply.send(errEnvelope(ErrorCode.APPROVAL_NOT_FOUND, 'SSH approval not found', req.id));
        return;
      }
      if ((detail.kind === 'host_key' && req.body.credential !== undefined) ||
          (req.body.decision !== 'approved' && req.body.credential !== undefined) ||
          (req.body.credential?.answers !== undefined &&
            req.body.credential.answers.length !== (detail.prompts?.length ?? 0))) {
        reply.send(errEnvelope(ErrorCode.VALIDATION_FAILED, 'Invalid SSH approval submission', req.id));
        return;
      }
      session.accessor.get(ISessionApprovalService).decideSsh(req.params.approval_id, { decision: req.body.decision }, req.body.credential);
      reply.send(okEnvelope({ resolved: true }, req.id));
    });
  });
  mountRoute(app, submitApproval);
}

async function withSessionSsh<T>(
  core: Scope, sessionId: string,
  work: (state: ISessionStateService, workspaceId: string, gate: SshConnectionGateService) => Promise<T>,
): Promise<T> {
  return withSessionOperation(core, sessionId, async (session) => {
    if (session === undefined) throw new Error2(ErrorCodes.SESSION_NOT_FOUND, `session ${sessionId} does not exist`);
    const agent = await ensureMainAgent(session);
    const gate = agent.accessor.get(ISshConnectionGateService);
    await gate.ready;
    const workspaceId = agent.accessor.get(IAgentRuntimeService).inspect().identity.workspaceId;
    return work(session.accessor.get(ISessionStateService), workspaceId, gate);
  });
}
