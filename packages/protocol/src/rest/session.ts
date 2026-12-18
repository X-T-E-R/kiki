/**
 *   POST    /v1/sessions                  body: SessionCreate   data: Session
 *   GET     /v1/sessions                  query: ListSessions   data: Page<Session>
 *   GET     /v1/sessions/{id}             -                     data: Session
 *   GET     /v1/sessions/{id}/profile     -                     data: Session
 *   POST    /v1/sessions/{id}/profile     body: SessionUpdate   data: Session
 *   POST    /v1/sessions/{id}:fork        body: SessionFork     data: Session
 *   POST    /v1/sessions/{id}/agents/{agent_id}:promote  body: SessionAgentPromote  data: Session
 *   POST    /v1/sessions/{id}:btw         -                     data: StartBtwSession
 *   GET     /v1/sessions/{id}/children    query: ListSessions   data: Page<Session>
 *   POST    /v1/sessions/{id}/children    body: SessionChild    data: Session
 *   GET     /v1/sessions/{id}/status      -                     data: SessionStatusResponse
 *   POST    /v1/sessions/{id}:compact     body: CompactSession  data: {}
 *   POST    /v1/sessions/{id}:undo        body: UndoSession     data: UndoSession
 *   POST    /v1/sessions/{id}:archive     -                     data: { archived: true }
 *   POST    /v1/sessions/{id}:restore     -                     data: Session
 */

import { z } from 'zod';

import { restContextBreakdownSchema } from '../context-usage';
import { goalSnapshotSchema } from '../events';
import { messageSchema } from '../message';
import { cursorQuerySchema, pageResponseSchema } from '../pagination';
import { worktreeRemovalOutcomeSchema } from './worktree';
import {
  sessionAgentPromoteSchema,
  sessionBranchCreateSchema,
  sessionBranchDiscardSchema,
  sessionBranchFoldSchema,
  sessionBranchToolsLockSchema,
  sessionChildCreateSchema,
  sessionCreateSchema,
  sessionForkSchema,
  sessionSchema,
  sessionSeedModeSchema,
  sessionUpdateSchema,
} from '../session';

export const createSessionRequestSchema = sessionCreateSchema;
export type CreateSessionRequest = z.infer<typeof createSessionRequestSchema>;

export const createSessionResponseSchema = sessionSchema;
export type CreateSessionResponse = z.infer<typeof createSessionResponseSchema>;

export const sessionCreationStatusSchema = /* @__PURE__ */ z.object({
  creation_id: z.string().uuid(),
  session_id: z.string().min(1),
  status: z.enum(['missing', 'pending', 'completed', 'failed', 'unknown']),
  session: sessionSchema.optional(),
  failure: z.object({ code: z.number().int(), message: z.string(), details: z.unknown().optional() }).optional(),
});
export type SessionCreationStatus = z.infer<typeof sessionCreationStatusSchema>;

export const listSessionsResponseSchema = /* @__PURE__ */ pageResponseSchema(sessionSchema).extend({
  next_cursor: z.string().optional(),
  /** Space-wide live activity count, independent of this list's filters or page. */
  busy_count: z.number().int().nonnegative().optional(),
  ephemeral: z.array(sessionSchema).optional(),
  ephemeral_has_more: z.boolean().optional(),
  ephemeral_next_cursor: z.string().optional(),
});
export type ListSessionsResponse = z.infer<typeof listSessionsResponseSchema>;
export const listEphemeralSessionsResponseSchema = /* @__PURE__ */ pageResponseSchema(sessionSchema).extend({ next_cursor: z.string().optional() });
export type ListEphemeralSessionsResponse = z.infer<typeof listEphemeralSessionsResponseSchema>;
export const endEphemeralSessionResponseSchema = /* @__PURE__ */ z.object({
  ended: z.literal(true),
  worktree: z.object({ id: z.string(), outcome: z.union([z.literal('kept'), worktreeRemovalOutcomeSchema]) }).optional(),
});
export type EndEphemeralSessionResponse = z.infer<typeof endEphemeralSessionResponseSchema>;
export const saveEphemeralSessionResponseSchema = /* @__PURE__ */ sessionSchema.extend({
  save_status: z.enum(['saved', 'queued']).optional(),
});
export type SaveEphemeralSessionResponse = z.infer<typeof saveEphemeralSessionResponseSchema>;

const booleanQueryParam = /* @__PURE__ */ z.preprocess(
  (value) => {
    if (value === 'true' || value === '1' || value === 1 || value === true) return true;
    if (value === 'false' || value === '0' || value === 0 || value === false) return false;
    return value;
  },
  z.boolean().optional(),
);

export const listSessionsQuerySchema = /* @__PURE__ */ cursorQuerySchema.and(
  z.object({
    persona: z.string().min(1).optional(),
    busy: booleanQueryParam,
    include_archive: booleanQueryParam,
    include_ephemeral: booleanQueryParam,
    include_private: booleanQueryParam,
    archived_only: booleanQueryParam,
    private_only: booleanQueryParam,
    q: z.string().max(500).optional(),
    exclude_empty: booleanQueryParam,
    pinned: booleanQueryParam,
  }),
).superRefine((value, ctx) => {
  if (value.private_only === true && value.include_private === false) {
    ctx.addIssue({
      code: 'custom',
      message: 'private_only and include_private are mutually exclusive',
      path: ['private_only'],
    });
  }
});
export type ListSessionsQuery = z.infer<typeof listSessionsQuerySchema>;

export const personaSessionHeadsQuerySchema = /* @__PURE__ */ z.object({
  per_persona_limit: z.coerce.number().int().min(1).max(100).default(10),
  include_private: booleanQueryParam,
  private_only: booleanQueryParam,
}).superRefine((value, ctx) => {
  if (value.private_only === true && value.include_private === false) {
    ctx.addIssue({
      code: 'custom',
      message: 'private_only and include_private are mutually exclusive',
      path: ['private_only'],
    });
  }
});
export interface PersonaSessionHeadsQuery {
  readonly per_persona_limit?: number;
  readonly include_private?: boolean;
  readonly private_only?: boolean;
}

export const personaSessionHeadBucketSchema = /* @__PURE__ */ z.object({
  total: z.number().int().nonnegative(),
  items: z.array(sessionSchema),
});
export type PersonaSessionHeadBucket = z.infer<typeof personaSessionHeadBucketSchema>;

export const personaSessionHeadsResponseSchema = /* @__PURE__ */ z.record(z.string(), personaSessionHeadBucketSchema);
export type PersonaSessionHeadsResponse = z.infer<typeof personaSessionHeadsResponseSchema>;

export const getSessionResponseSchema = sessionSchema;
export type GetSessionResponse = z.infer<typeof getSessionResponseSchema>;

export const getSessionProfileResponseSchema = sessionSchema;
export type GetSessionProfileResponse = z.infer<typeof getSessionProfileResponseSchema>;

export const sessionPersonaSettingsSchema = /* @__PURE__ */ z.object({
  personaId: z.string().min(1).optional(),
  boundRevision: z.string().min(1).optional(),
  latestRevision: z.string().min(1).optional(),
  hasUpdate: z.boolean(),
  overrides: z.object({ profile: z.string().optional(), model: z.string().optional(), thinking: z.string().optional() }).optional(),
  applied: z.boolean().optional(),
  reason: z.enum(['session_cold']).optional(),
}).strict();
export type SessionPersonaSettings = z.infer<typeof sessionPersonaSettingsSchema>;
export const applyPersonaSettingsRequestSchema = /* @__PURE__ */ z.object({
  restoreDefaults: z.boolean().optional(),
  onlyIfLive: z.boolean().optional(),
}).strict();
export type ApplyPersonaSettingsRequest = z.infer<typeof applyPersonaSettingsRequestSchema>;

export const MAX_SESSION_EXPORT_WEB_LOG_BYTES = 256 * 1024;

export const exportSessionParamsSchema = /* @__PURE__ */ z.object({
  session_id: z.string().min(1),
});
export type ExportSessionParams = z.infer<typeof exportSessionParamsSchema>;

export const exportSessionRequestSchema = /* @__PURE__ */ z
  .object({
    web_log: z
      .string()
      .refine((value) => fitsUtf8ByteLimit(value, MAX_SESSION_EXPORT_WEB_LOG_BYTES), {
        message: `web_log must not exceed ${MAX_SESSION_EXPORT_WEB_LOG_BYTES} UTF-8 bytes`,
      })
      .optional(),
    // Desktop hosts set this to bundle the on-disk desktop app log
    // (`<home>/logs/kimi-code-desktop.log`) into the archive; the server reads
    // the file itself, so no log content crosses the request.
    desktop: z.boolean().optional(),
  })
  .strict();
export type ExportSessionRequest = z.infer<typeof exportSessionRequestSchema>;

export const coldSessionMoveBlockerCodeSchema = /* @__PURE__ */ z.enum([
  'session_not_found',
  'session_live',
  'session_locked',
  'session_ephemeral',
  'session_interrupted',
  'session_worktree',
  'session_non_local',
  'session_subagent_workspace_roots',
  'session_linked_children',
  'session_attached_cron',
  'session_pending_interaction',
  'session_queued_prompts',
  'session_unsettled_work',
  'session_unsupported_wire_version',
  'target_workspace_not_found',
  'target_workspace_invalid',
  'target_path_invalid',
  'target_same_workspace',
  'target_collision',
  'move_in_progress',
]);
export type ColdSessionMoveBlockerCode = z.infer<typeof coldSessionMoveBlockerCodeSchema>;

export const coldSessionMoveBlockerSchema = /* @__PURE__ */ z.object({
  code: coldSessionMoveBlockerCodeSchema,
  message: z.string(),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type ColdSessionMoveBlocker = z.infer<typeof coldSessionMoveBlockerSchema>;

export const moveSessionRequestSchema = /* @__PURE__ */ z
  .object({
    target_workspace_id: z.string().min(1).optional(),
    target_cwd: z.string().min(1).optional(),
    dry_run: z.boolean().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.target_workspace_id === undefined && value.target_cwd === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'Provide target_workspace_id or target_cwd',
        path: ['target_workspace_id'],
      });
    }
  });
export type MoveSessionRequest = z.infer<typeof moveSessionRequestSchema>;

export const moveSessionResponseSchema = /* @__PURE__ */ z.object({
  session_id: z.string().min(1),
  moved: z.boolean(),
  dry_run: z.boolean(),
  eligible: z.boolean(),
  source_workspace_id: z.string().min(1).optional(),
  source_cwd: z.string().optional(),
  target_workspace_id: z.string().min(1).optional(),
  target_cwd: z.string().optional(),
  blockers: z.array(coldSessionMoveBlockerSchema),
  session: sessionSchema.optional(),
});
export type MoveSessionResponse = z.infer<typeof moveSessionResponseSchema>;

export const updateSessionProfileRequestSchema = sessionUpdateSchema.extend({
  agent_id: z.literal('main', { error: 'Session profiles apply to main only. Use /sessions/{session_id}/agents/{agent_id}/model-switches to switch another agent’s model.' }).optional(),
});
export type UpdateSessionProfileRequest = z.infer<typeof updateSessionProfileRequestSchema>;

export const updateSessionProfileResponseSchema = sessionSchema;
export type UpdateSessionProfileResponse = z.infer<typeof updateSessionProfileResponseSchema>;

export const updateSessionMetaRequestSchema = updateSessionProfileRequestSchema;
export type UpdateSessionMetaRequest = UpdateSessionProfileRequest;

export const updateSessionMetaResponseSchema = updateSessionProfileResponseSchema;
export type UpdateSessionMetaResponse = UpdateSessionProfileResponse;

export const updateSessionRequestSchema = sessionUpdateSchema;
export type UpdateSessionRequest = z.infer<typeof updateSessionRequestSchema>;

export const updateSessionResponseSchema = sessionSchema;
export type UpdateSessionResponse = z.infer<typeof updateSessionResponseSchema>;

export const forkSessionRequestSchema = sessionForkSchema;
export type ForkSessionRequest = z.infer<typeof forkSessionRequestSchema>;

export const forkSessionResponseSchema = sessionSchema;
export type ForkSessionResponse = z.infer<typeof forkSessionResponseSchema>;

export const promoteAgentRequestSchema = sessionAgentPromoteSchema;
export type PromoteAgentRequest = z.infer<typeof promoteAgentRequestSchema>;

export const promoteAgentResponseSchema = sessionSchema;
export type PromoteAgentResponse = z.infer<typeof promoteAgentResponseSchema>;

export const startBtwSessionResponseSchema = /* @__PURE__ */ z.object({
  agent_id: z.string().min(1),
});
export type StartBtwSessionResponse = z.infer<typeof startBtwSessionResponseSchema>;

export const createSessionBranchRequestSchema = /* @__PURE__ */ z.preprocess(
  (value) => value === undefined ? {} : value,
  sessionBranchCreateSchema,
);
export type CreateSessionBranchRequest = z.infer<typeof createSessionBranchRequestSchema>;

export const createSessionBranchResponseSchema = /* @__PURE__ */ z.object({
  agent_id: z.string().min(1),
  parent_agent_id: z.string().min(1),
  seed: sessionSeedModeSchema,
  tools_locked: z.boolean(),
  title: z.string().optional(),
  started: z.boolean().optional(),
  turn_id: z.number().int().nonnegative().optional(),
});
export type CreateSessionBranchResponse = z.infer<typeof createSessionBranchResponseSchema>;

export const foldSessionBranchRequestSchema = sessionBranchFoldSchema;
export type FoldSessionBranchRequest = z.infer<typeof foldSessionBranchRequestSchema>;

export const foldSessionBranchResponseSchema = /* @__PURE__ */ z.object({
  branch_id: z.string().min(1),
  fold_id: z.string().min(1).optional(),
  status: z.enum(['merged', 'folded', 'prompted']),
  done: z.boolean().optional(),
  sealed: z.boolean(),
  handed_back_prompts: z.number().int().nonnegative(),
  through_turn_id: z.number().int().nonnegative().optional(),
});
export type FoldSessionBranchResponse = z.infer<typeof foldSessionBranchResponseSchema>;

export const discardSessionBranchRequestSchema = sessionBranchDiscardSchema;
export type DiscardSessionBranchRequest = z.infer<typeof discardSessionBranchRequestSchema>;

export const discardSessionBranchResponseSchema = /* @__PURE__ */ z.object({
  branch_id: z.string().min(1),
  discarded: z.boolean(),
});
export type DiscardSessionBranchResponse = z.infer<typeof discardSessionBranchResponseSchema>;

export const setSessionBranchToolsLockRequestSchema = sessionBranchToolsLockSchema;
export type SetSessionBranchToolsLockRequest = z.infer<typeof setSessionBranchToolsLockRequestSchema>;

export const setSessionBranchToolsLockResponseSchema = /* @__PURE__ */ z.object({
  branch_id: z.string().min(1),
  tools_locked: z.boolean(),
});
export type SetSessionBranchToolsLockResponse = z.infer<typeof setSessionBranchToolsLockResponseSchema>;

// Child lists intentionally omit exclude_empty: the /sessions/{id}/children route
// does not filter by it, so advertising it would mislead generated clients.
export const listSessionChildrenQuerySchema = /* @__PURE__ */ cursorQuerySchema.and(
  z.object({
    busy: booleanQueryParam,
    include_archive: booleanQueryParam,
  }),
);
export type ListSessionChildrenQuery = z.infer<typeof listSessionChildrenQuerySchema>;

export const listSessionChildrenResponseSchema = /* @__PURE__ */ pageResponseSchema(sessionSchema);
export type ListSessionChildrenResponse = z.infer<typeof listSessionChildrenResponseSchema>;

export const createSessionChildRequestSchema = sessionChildCreateSchema;
export type CreateSessionChildRequest = z.infer<typeof createSessionChildRequestSchema>;

export const createSessionChildResponseSchema = sessionSchema;
export type CreateSessionChildResponse = z.infer<typeof createSessionChildResponseSchema>;

export const sessionStatusResponseSchema = /* @__PURE__ */ z.object({
  /** Any agent in the session holds an active turn. Replaces the derived
   *  status enum; awaiting states ride the approval/question channels. */
  busy: z.boolean(),
  model: z.string().optional(),
  model_name: z.string().nullable(),
  thinking_level: z.string(),
  permission: z.string(),
  plan_mode: z.boolean(),
  context_tokens: z.number().int().nonnegative(),
  /** Omitted when the context limit is unknown — 0 is the engine's "unknown"
   *  marker, never a real limit. */
  max_context_tokens: z.number().int().nonnegative().optional(),
  context_usage: z.number().min(0).max(1),
  context_breakdown: restContextBreakdownSchema.optional(),
});
export type SessionStatusResponse = z.infer<typeof sessionStatusResponseSchema>;

// GET /sessions/{id}/goal — the session's current goal snapshot (camelCase,
// same shape as the `goal.updated` WS event payload), or null when none is
// active.
export const getSessionGoalResponseSchema = /* @__PURE__ */ goalSnapshotSchema.nullable();
export type GetSessionGoalResponse = z.infer<typeof getSessionGoalResponseSchema>;

export const sessionWarningSchema = /* @__PURE__ */ z.object({
  code: z.string(),
  message: z.string(),
  severity: z.enum(['info', 'warning', 'error']),
});
export type SessionWarning = z.infer<typeof sessionWarningSchema>;

export const sessionWarningsResponseSchema = /* @__PURE__ */ z.object({
  warnings: z.array(sessionWarningSchema),
});
export type SessionWarningsResponse = z.infer<typeof sessionWarningsResponseSchema>;

export const compactSessionRequestSchema = /* @__PURE__ */ z.preprocess(
  (value) => value === undefined ? {} : value,
  z.object({
    agent_id: z.string().min(1).optional(),
    instruction: z.string().optional(),
    strategy: z.enum(['summarize', 'relay']).optional(),
  }),
);
export type CompactSessionRequest = z.infer<typeof compactSessionRequestSchema>;

export const compactSessionResponseSchema = /* @__PURE__ */ z.object({
  accepted: z.boolean().optional(),
  status: z.enum(['queued', 'running']).optional(),
  source: z.literal('manual').optional(),
});
export type CompactSessionResponse = z.infer<typeof compactSessionResponseSchema>;

export const undoSessionRequestSchema = /* @__PURE__ */ z.preprocess(
  (value) => value === undefined ? {} : value,
  z.object({
    agent_id: z.string().min(1).optional(),
    count: z.number().int().positive().default(1),
    page_size: z.number().int().min(1).max(100).optional(),
  }),
);
export type UndoSessionRequest = z.infer<typeof undoSessionRequestSchema>;

export const undoSessionResponseSchema = /* @__PURE__ */ z.object({
  messages: pageResponseSchema(messageSchema),
  status: sessionStatusResponseSchema,
});
export type UndoSessionResponse = z.infer<typeof undoSessionResponseSchema>;

export const archiveSessionRequestSchema = /* @__PURE__ */ z.object({
  include_attached: z.boolean().optional(),
  exclude_session_ids: z.array(z.string().min(1)).max(100_000).optional(),
});
export type ArchiveSessionRequest = z.infer<typeof archiveSessionRequestSchema>;

export const archiveSessionResponseSchema = /* @__PURE__ */ z.object({
  archived: z.boolean(),
  outcomes: z.array(z.discriminatedUnion('ok', [
    z.object({ id: z.string(), ok: z.literal(true) }),
    z.object({ id: z.string(), ok: z.literal(false), reason: z.enum(['not_found', 'error']), message: z.string() }),
  ])).optional(),
});
export type ArchiveSessionResponse = z.infer<typeof archiveSessionResponseSchema>;

export const deleteArchivedSessionRequestSchema = /* @__PURE__ */ z.object({
  exclude_session_ids: z.array(z.string().min(1)).max(100_000).optional(),
}).strict();
export type DeleteArchivedSessionRequest = z.infer<typeof deleteArchivedSessionRequestSchema>;

export const deleteArchivedSessionsResponseSchema = /* @__PURE__ */ z.object({
  deleted_ids: z.array(z.string()),
  failed: z.array(z.object({ id: z.string(), title: z.string().optional(), message: z.string() })),
});
export type DeleteArchivedSessionsResponse = z.infer<typeof deleteArchivedSessionsResponseSchema>;

export const restoreSessionResponseSchema = sessionSchema;
export type RestoreSessionResponse = z.infer<typeof restoreSessionResponseSchema>;

export const sessionAbortResponseSchema = /* @__PURE__ */ z.object({
  aborted: z.boolean(),
});
export type SessionAbortResponse = z.infer<typeof sessionAbortResponseSchema>;

function fitsUtf8ByteLimit(value: string, limit: number): boolean {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const codePoint = value.codePointAt(index)!;
    if (codePoint < 0x80) {
      bytes += 1;
    } else if (codePoint < 0x800) {
      bytes += 2;
    } else if (codePoint > 0xffff) {
      bytes += 4;
      index += 1;
    } else {
      bytes += 3;
    }
    if (bytes > limit) return false;
  }
  return true;
}
