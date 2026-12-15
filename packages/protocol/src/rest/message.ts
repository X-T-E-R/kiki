/**
 *   GET /v1/sessions/{session_id}/messages
 *     Query: cursorQuery + role
 *     Default page_size=50; max 100 (per SCHEMAS §1.3).
 *     Response data: Page<Message>
 *
 *   GET /v1/sessions/{session_id}/messages/{message_id}
 *     Response data: Message
 *     Errors: 40401 (session.not_found) + 40403 (message.not_found)
 */

import { z } from 'zod';

import {
  audioContentSchema,
  fileContentSchema,
  imageContentSchema,
  messageRoleSchema,
  messageSchema,
  textContentSchema,
  videoContentSchema,
} from '../message';
import { cursorQuerySchema } from '../pagination';
import { expectedSessionCursorSchema } from '../session';
import { promptExecutionOverridesSchema, promptSubmitResultSchema } from './prompt';

export const listMessagesQuerySchema = /* @__PURE__ */ cursorQuerySchema.and(
  z.object({
    role: messageRoleSchema.optional(),
    order: z.enum(['asc', 'desc']).optional(),
  }),
);
export type ListMessagesQuery = z.infer<typeof listMessagesQuerySchema>;

export const listMessagesResponseSchema = /* @__PURE__ */ z.object({
  items: z.array(messageSchema),
  has_more: z.boolean(),
});
export type ListMessagesResponse = z.infer<typeof listMessagesResponseSchema>;

export const getMessageResponseSchema = messageSchema;
export type GetMessageResponse = z.infer<typeof getMessageResponseSchema>;

export const editableMessageContentSchema = /* @__PURE__ */ z.discriminatedUnion('type', [
  textContentSchema,
  imageContentSchema,
  audioContentSchema,
  videoContentSchema,
  fileContentSchema,
]);

export const agentMessageActionParamsSchema = z.object({
  session_id: z.string().min(1),
  agent_id: z.string().min(1),
  tail: z.string().min(1),
});
export type AgentMessageActionParams = z.infer<typeof agentMessageActionParamsSchema>;

export const editMessageRequestSchema = /* @__PURE__ */ promptExecutionOverridesSchema.extend({
  content: z.array(editableMessageContentSchema).min(1),
  expected_cursor: expectedSessionCursorSchema,
  operation_id: z.string().min(1).optional(),
  stop_active_work: z.boolean().optional(),
}).strict();
export type EditMessageRequest = z.infer<typeof editMessageRequestSchema>;

export const regenerateMessageRequestSchema = /* @__PURE__ */ promptExecutionOverridesSchema.extend({
  expected_cursor: expectedSessionCursorSchema,
  operation_id: z.string().min(1).optional(),
  stop_active_work: z.boolean().optional(),
}).strict();
export type RegenerateMessageRequest = z.infer<typeof regenerateMessageRequestSchema>;

export const messageActionResponseSchema = /* @__PURE__ */ promptSubmitResultSchema.extend({
  goal_paused: z.boolean().optional(),
});
export type MessageActionResponse = z.infer<typeof messageActionResponseSchema>;
