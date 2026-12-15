import { Error2, ErrorCodes, IWorkAdmissionService, MAIN_AGENT_ID, type ISyncDisposable, type Scope } from '@kiki/agent-core-v2';
import {
  ErrorCode,
  agentMessageActionParamsSchema,
  messageRoleSchema,
  editMessageRequestSchema,
  getMessageResponseSchema,
  listMessagesResponseSchema,
  messageActionResponseSchema,
  regenerateMessageRequestSchema,
} from '@kiki/protocol';
import { z } from 'zod';

import { errEnvelope, okEnvelope } from '../envelope';
import { sendMappedError as dispatchMappedError, type MappedErrorSpec } from './_error';
import type { PromptMediaPreparation } from '../lib/promptMedia';
import { prepareReplacementMedia, retainConversationTarget } from '../services/messages/conversationTarget';
import { acquireSessionOperation, type SessionOperationLease } from '../lib/sessionOperationLease';
import { withReplyCloseSignal } from '../procedures/requestSignal';
import { defineRoute } from '../middleware/defineRoute';
import { mountRoute, type RouteHost } from '../middleware/routeHost';
import { parseActionSuffix } from './action-suffix';
import {
  editAndResendMessage,
  regenerateMessage,
  replayMessageOperation,
  type MessageActionResult,
} from '../services/messages/messageActions';
import type { TranscriptService } from '../services/transcript/transcriptService';
import type { SessionEventBroadcaster } from '../transport/ws/v1/sessionEventBroadcaster';
import { PROMPT_BODY_LIMIT_BYTES, projectPromptHandle } from './prompts';
import {
  getMessage,
  listMessages,
  MessageNotFoundError,
  SessionNotFoundError,
} from '../services/messages/messageHistory';

export interface MessageRouteDeps {
  readonly core: Scope;
  readonly broadcaster: SessionEventBroadcaster;
  readonly transcriptService: TranscriptService;
}

const messagesListQueryCoercion = z
  .object({
    before_id: z.string().min(1).optional(),
    after_id: z.string().min(1).optional(),
    page_size: z.coerce.number().int().min(1).max(100).optional(),
    role: messageRoleSchema.optional(),
    order: z.enum(['asc', 'desc']).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.before_id !== undefined && value.after_id !== undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'before_id and after_id are mutually exclusive',
        path: ['before_id'],
        params: { code: ErrorCode.VALIDATION_FAILED },
      });
    }
  });

const sessionIdParamSchema = z.object({
  session_id: z.string().min(1),
});

const messageIdParamSchema = z.object({
  session_id: z.string().min(1),
  message_id: z.string().min(1),
});

const detailsSchema = z.array(z.object({ path: z.string(), message: z.string() }));

export function registerMessagesRoutes(app: RouteHost, deps: MessageRouteDeps): void {
  const { core } = deps;
  const listRoute = defineRoute(
    {
      method: 'GET',
      path: '/sessions/{session_id}/messages',
      params: sessionIdParamSchema,
      querystring: messagesListQueryCoercion,
      success: { data: listMessagesResponseSchema },
      errors: {
        [ErrorCode.VALIDATION_FAILED]: { detailsSchema },
        [ErrorCode.SESSION_NOT_FOUND]: {},
      },
      description: 'List messages for a session',
      tags: ['messages'],
    },
    async (req, reply) => withReplyCloseSignal(reply, async (signal) => {
      try {
        const { session_id } = req.params;
        const page = await listMessages(core, session_id, req.query, signal);
        if (signal.aborted) return;
        reply.send(okEnvelope(page, req.id));
      } catch (error) {
        if (signal.aborted) return;
        sendMappedError(reply, req, error);
      }
    }, req),
  );
  mountRoute(app, listRoute);

  const getRoute = defineRoute(
    {
      method: 'GET',
      path: '/sessions/{session_id}/messages/{message_id}',
      params: messageIdParamSchema,
      success: { data: getMessageResponseSchema },
      errors: {
        [ErrorCode.VALIDATION_FAILED]: { detailsSchema },
        [ErrorCode.SESSION_NOT_FOUND]: {},
        [ErrorCode.MESSAGE_NOT_FOUND]: {},
      },
      description: 'Get a message by ID',
      tags: ['messages'],
    },
    async (req, reply) => withReplyCloseSignal(reply, async (signal) => {
      try {
        const { session_id, message_id } = req.params;
        const message = await getMessage(core, session_id, message_id, signal);
        if (signal.aborted) return;
        reply.send(okEnvelope(message, req.id));
      } catch (error) {
        if (signal.aborted) return;
        sendMappedError(reply, req, error);
      }
    }, req),
  );
  mountRoute(app, getRoute);

  mountActionRoute(app, deps, false);
  mountActionRoute(app, deps, true);
}

function mountActionRoute(app: RouteHost, deps: MessageRouteDeps, scoped: boolean): void {
  const { core } = deps;
  const actionRoute = defineRoute(
    {
      method: 'POST',
      path: scoped ? '/sessions/{session_id}/agents/{agent_id}/messages/{tail}' : '/sessions/{session_id}/messages/{tail}',
      params: scoped ? agentMessageActionParamsSchema : agentMessageActionParamsSchema.extend({ agent_id: z.literal(MAIN_AGENT_ID).default(MAIN_AGENT_ID) }),
      querystring: z.object({}).strict(),
      body: z.union([editMessageRequestSchema, regenerateMessageRequestSchema]),
      success: { data: messageActionResponseSchema },
      errors: {
        [ErrorCode.VALIDATION_FAILED]: { detailsSchema },
        [ErrorCode.SESSION_NOT_FOUND]: {},
        [ErrorCode.FILE_NOT_FOUND]: {},
        [ErrorCode.AUTH_PROVISIONING_REQUIRED]: {},
        [ErrorCode.AUTH_TOKEN_MISSING]: {},
        [ErrorCode.AUTH_TOKEN_UNAUTHORIZED]: {},
        [ErrorCode.AUTH_MODEL_NOT_RESOLVED]: {},
        [ErrorCode.SESSION_BUSY]: {},
        [ErrorCode.SESSION_UNDO_UNAVAILABLE]: {},
        [ErrorCode.MESSAGE_ACTION_UNAVAILABLE]: {},
        [ErrorCode.SESSION_CURSOR_MISMATCH]: {},
        [ErrorCode.PROMPT_ID_CONFLICT]: {},
        [ErrorCode.WORK_ADMISSION_FENCED]: {},
      },
      description: 'Edit-resend or regenerate a message',
      tags: ['messages'],
      operationId: scoped ? 'agentMessageAction' : 'messageAction',
    },
    async (req, reply) => {
      let preparedMedia: PromptMediaPreparation | undefined;
      let pin: ISyncDisposable | undefined;
      let lease: SessionOperationLease | undefined;
      let enqueued = false;
      try {
        const { session_id, tail, agent_id: agentId } = req.params;
        const parsed = parseActionSuffix({
          tail,
          allowedActions: ['edit', 'regenerate'] as const,
          resourceLabel: 'message',
        });
        if (parsed.kind !== 'action') {
          const message = parsed.kind === 'invalid' ? parsed.reason : `unsupported action: ${tail}`;
          reply.send(errEnvelope(ErrorCode.VALIDATION_FAILED, message, req.id));
          return;
        }
        const body = req.body;
        if ((parsed.action === 'edit') !== ('content' in body)) {
          throw new Error2(ErrorCodes.REQUEST_INVALID, 'Only edits require replacement content.');
        }
        if (agentId !== MAIN_AGENT_ID && (body.execution !== undefined || body.profile !== undefined || body.disabled_tools !== undefined)) {
          throw new Error2(ErrorCodes.REQUEST_INVALID, 'Branch rewrites cannot change profile, executor, or session tool policy.');
        }
        lease = await acquireSessionOperation(core, session_id, 'operation', undefined, { priority: 'interactive' });
        const session = lease.handle;
        if (session === undefined) throw new Error2('session.not_found', `session ${session_id} does not exist`);
        const target = await retainConversationTarget(core, session, agentId);
        pin = target.pin;
        const { agent } = target;

        const replay = await replayMessageOperation(deps, session, agent, parsed.id, body, parsed.action === 'edit' ? 'edit_resend' : 'regenerate');
        if (replay !== undefined) {
          reply.send(okEnvelope(projectMessageActionResult(replay, agent.id), req.id));
          return;
        }
        if ('content' in body) {
          preparedMedia = await withReplyCloseSignal(reply, (signal) => prepareReplacementMedia(
            core, session, agent, deps.transcriptService, body.content, signal, body.model,
          ));
          const result = await core.accessor.get(IWorkAdmissionService).run(
            'http:messages.edit',
            () => editAndResendMessage(
              deps,
              session,
              agent,
              parsed.id,
              body,
              preparedMedia!.content,
            ),
          );
          enqueued = true;
          const staging = preparedMedia;
          void Promise.race([result.handle.launched, result.handle.completion]).then(
            () => staging?.discard(),
            () => staging?.discard(),
          );
          reply.send(okEnvelope(projectMessageActionResult(result, agent.id), req.id));
          return;
        }
        const result = await core.accessor.get(IWorkAdmissionService).run(
          'http:messages.regenerate',
          () => regenerateMessage(deps, session, agent, parsed.id, body),
        );
        reply.send(okEnvelope(projectMessageActionResult(result, agent.id), req.id));
      } catch (error) {
        if (!enqueued) await preparedMedia?.discard();
        sendMappedError(reply, req, error);
      } finally {
        pin?.dispose();
        await lease?.dispose();
      }
    },
  );
  mountRoute(app, actionRoute, { bodyLimit: PROMPT_BODY_LIMIT_BYTES });
}

function projectMessageActionResult(result: MessageActionResult, agentId: string) {
  const projected = projectPromptHandle(result.handle, agentId);
  return result.goalPaused === true ? { ...projected, goal_paused: true } : projected;
}

const MESSAGES_ERROR_SPEC: MappedErrorSpec = {
  includeDetails: true,
  custom: (err, requestId, reply) => {
    if (err instanceof SessionNotFoundError) {
      reply.send(errEnvelope(ErrorCode.SESSION_NOT_FOUND, err.message, requestId, err.stack));
      return true;
    }
    if (err instanceof MessageNotFoundError) {
      reply.send(errEnvelope(ErrorCode.MESSAGE_NOT_FOUND, err.message, requestId, err.stack));
      return true;
    }
    return false;
  },
  codes: {
    'session.not_found': ErrorCode.SESSION_NOT_FOUND,
    'agent.not_found': ErrorCode.SESSION_NOT_FOUND,
    'file.not_found': ErrorCode.FILE_NOT_FOUND,
    'auth.provisioning_required': ErrorCode.AUTH_PROVISIONING_REQUIRED,
    'auth.token_missing': ErrorCode.AUTH_TOKEN_MISSING,
    'auth.token_unauthorized': ErrorCode.AUTH_TOKEN_UNAUTHORIZED,
    'auth.model_not_resolved': ErrorCode.AUTH_MODEL_NOT_RESOLVED,
    'session.busy': ErrorCode.SESSION_BUSY,
    'session.undo_unavailable': ErrorCode.SESSION_UNDO_UNAVAILABLE,
    'message.action_unavailable': ErrorCode.MESSAGE_ACTION_UNAVAILABLE,
    'session.cursor_mismatch': ErrorCode.SESSION_CURSOR_MISMATCH,
    'prompt.id_conflict': ErrorCode.PROMPT_ID_CONFLICT,
    'work.admission_fenced': ErrorCode.WORK_ADMISSION_FENCED,
    'request.invalid': ErrorCode.VALIDATION_FAILED,
    'validation.failed': ErrorCode.VALIDATION_FAILED,
    'config.invalid': ErrorCode.VALIDATION_FAILED,
    'model.not_configured': ErrorCode.VALIDATION_FAILED,
    'model.config_invalid': ErrorCode.VALIDATION_FAILED,
    'thinking.alias_conflict': ErrorCode.VALIDATION_FAILED,
    'profile.thinking_alias_conflict': ErrorCode.VALIDATION_FAILED,
    'profile.constraint_violation': ErrorCode.VALIDATION_FAILED,
    'profile.tool_pattern_inactive': ErrorCode.VALIDATION_FAILED,
    'profile.unknown': ErrorCode.VALIDATION_FAILED,
    'persona.unknown': ErrorCode.VALIDATION_FAILED,
    'route.binding_conflict': ErrorCode.VALIDATION_FAILED,
    'route.model_alias_missing': ErrorCode.VALIDATION_FAILED,
    'route.switch_forbidden': ErrorCode.VALIDATION_FAILED,
  },
  fallback: { logMessage: 'message request failed' },
};

function sendMappedError(
  reply: { send(payload: unknown): unknown },
  req: { id: string },
  err: unknown,
): void {
  dispatchMappedError(reply, req, err, MESSAGES_ERROR_SPEC);
}
