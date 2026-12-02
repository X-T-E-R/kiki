import { z } from 'zod';
import { MAX_CONNECTION_ENDPOINTS, bridgeOperationsSchema, connectionIdentitySchema } from './connections';
import { contentRefSchema, contentSegmentSchema, transcriptResponseSchema } from '@kiki/transcript';

export const bridgeThreadRefSchema = /* @__PURE__ */ z.object({ hostId: z.string().min(1).max(256), workspaceId: z.string().min(1).max(512), sessionId: z.string().min(1).max(256) }).strict();
export const bridgeThreadRefInputSchema = /* @__PURE__ */ z.object({ hostId: z.string().min(1).max(256).optional(), workspaceId: z.string().min(1).max(512).optional(), sessionId: z.string().min(1).max(256) }).strict();
export const bridgeScopeSchema = /* @__PURE__ */ z.object({ workspaceId: z.string().min(1).max(512), sessionId: z.string().min(1).max(256).optional() }).strict();
export const bridgePermissionCeilingSchema = /* @__PURE__ */ z.enum(['manual', 'auto', 'review', 'yolo']);
export type BridgePermissionCeiling = z.infer<typeof bridgePermissionCeilingSchema>;
export const bridgePolicySchema = /* @__PURE__ */ z.object({
  source: connectionIdentitySchema, target: connectionIdentitySchema,
  sourceScope: bridgeScopeSchema, targetScope: bridgeScopeSchema,
  operations: bridgeOperationsSchema,
  permissionCeiling: bridgePermissionCeilingSchema.optional(),
  expiresAt: z.number().int().positive(), pendingLimit: z.number().int().min(1).max(100).default(20),
  messagesPerMinute: z.number().int().min(1).max(600).default(10),
  location: z.enum(['local', 'network']), label: z.string().min(1).max(128),
}).strict();
export const bridgeGrantSchema = /* @__PURE__ */ bridgePolicySchema.extend({ id: z.string().uuid(), revision: z.number().int().positive(), enabled: z.boolean(), revoked: z.boolean(), createdAt: z.number().int().positive() });
export const bridgeInstallSchema = /* @__PURE__ */ z.object({ connectionId: z.string().uuid(), grant: bridgeGrantSchema, credential: z.string().min(32).max(128) }).strict();
export const bridgeRequestSchema = /* @__PURE__ */ z.object({ bridgeId: z.string().uuid(), revision: z.number().int().positive(), source: bridgeThreadRefSchema }).strict();
export const bridgeListSchema = /* @__PURE__ */ bridgeRequestSchema.extend({ workspaceId: z.string().min(1).max(512).optional(), cursor: z.string().max(4096).optional(), limit: z.number().int().min(1).max(100).optional() }).strict();
export const bridgeReadSchema = /* @__PURE__ */ bridgeRequestSchema.extend({ target: bridgeThreadRefInputSchema, cursor: z.string().max(4096).optional(), limit: z.number().int().min(1).max(100).optional(), contentRef: contentRefSchema.optional() }).strict();
export const bridgeSendSchema = /* @__PURE__ */ bridgeRequestSchema.extend({
  target: bridgeThreadRefInputSchema, content: z.string().min(1).max(100000), idempotencyKey: z.string().min(1).max(256),
  sourceHomeId: z.string().uuid(), targetHomeId: z.string().uuid(),
  createdAt: z.number().int().positive(), expiresAt: z.number().int().positive(), sourceSeq: z.number().int().positive(),
  causeId: z.string().min(1).max(128), hop: z.number().int().min(0).max(4),
}).strict();
export const bridgeWaitSchema = /* @__PURE__ */ bridgeRequestSchema.extend({ target: bridgeThreadRefInputSchema, cursor: z.string().max(4096).optional(), timeoutMs: z.number().int().min(0).max(60000).optional() }).strict();
export type BridgePolicy = z.infer<typeof bridgePolicySchema>;
export type BridgeGrant = z.infer<typeof bridgeGrantSchema>;
export type BridgeInstall = z.infer<typeof bridgeInstallSchema>;
export type BridgeRequest = z.infer<typeof bridgeRequestSchema>;
export type BridgeSend = z.infer<typeof bridgeSendSchema>;
export type BridgeOperation = 'read' | 'send' | 'wait' | 'wake' | 'create' | 'tools';
export const bridgeGroupOriginSchema = /* @__PURE__ */ z.object({
  homeId: z.string().uuid(),
  hostId: z.string().min(1).max(256),
  bridgeId: z.string().uuid().optional(),
}).strict();
export type BridgeGroupOrigin = z.infer<typeof bridgeGroupOriginSchema>;
export const bridgeCreateSchema = /* @__PURE__ */ bridgeRequestSchema.extend({
  workspaceId: z.string().min(1).max(512).optional(),
  idempotencyKey: z.string().min(1).max(256),
  title: z.string().min(1).max(256).optional(),
  profile: z.string().min(1).max(128).optional(),
  persona: z.string().min(1).max(128).optional(),
  modelAlias: z.string().min(1).max(256).optional(),
  effort: z.string().min(1).max(64).optional(),
  permissionMode: z.enum(['manual', 'auto', 'review', 'yolo']).optional(),
  planMode: z.boolean().optional(),
  prompt: z.string().min(1).max(100000).optional(),
  notifyOnTerminal: z.boolean().optional(),
  groupId: z.string().min(1).max(128).optional(),
  groupOrigin: bridgeGroupOriginSchema.optional(),
}).strict();
export type BridgeCreate = z.infer<typeof bridgeCreateSchema>;
export interface BridgeCreateResult {
  ref: z.infer<typeof bridgeThreadRefSchema>;
  title: string;
  profile: string;
  promptStarted: boolean;
  activityCursor?: string;
}
export const remoteExportedToolSchema = /* @__PURE__ */ z.object({
  remoteName: z.string().min(1).max(256),
  kind: z.enum(['plugin', 'mcp', 'browser']),
  pluginId: z.string().min(1).max(128).optional(),
  serverName: z.string().min(1).max(128).optional(),
  browserId: z.string().min(1).max(128).optional(),
  toolName: z.string().min(1).max(128),
  description: z.string().max(16384),
  parameters: z.record(z.string(), z.unknown()).optional(),
  concurrencySafe: z.boolean().optional(),
}).strict();
export type RemoteExportedTool = z.infer<typeof remoteExportedToolSchema>;
export const remoteToolMediaAttachmentSchema = /* @__PURE__ */ z.object({
  id: z.string().min(1).max(128),
  mimeType: z.string().min(1).max(128),
  filename: z.string().min(1).max(256).optional(),
  dataBase64: z.string().min(1),
}).strict();
export type RemoteToolMediaAttachment = z.infer<typeof remoteToolMediaAttachmentSchema>;
export const bridgeToolsListSchema = /* @__PURE__ */ bridgeRequestSchema.extend({
  workspaceId: z.string().min(1).max(512).optional(),
}).strict();
export type BridgeToolsList = z.infer<typeof bridgeToolsListSchema>;
export const bridgeToolsListResultSchema = /* @__PURE__ */ z.object({
  spaceLabel: z.string().min(1).max(128),
  platform: z.enum(['win32', 'linux', 'darwin']).optional(),
  tools: z.array(remoteExportedToolSchema).max(512),
}).strict();
export type BridgeToolsListResult = z.infer<typeof bridgeToolsListResultSchema>;
export const bridgeToolsCallSchema = /* @__PURE__ */ bridgeRequestSchema.extend({
  workspaceId: z.string().min(1).max(512).optional(),
  remoteName: z.string().min(1).max(256),
  arguments: z.record(z.string(), z.unknown()),
  callId: z.string().min(1).max(256),
}).strict();
export type BridgeToolsCall = z.infer<typeof bridgeToolsCallSchema>;
export const bridgeToolsCallResultSchema = /* @__PURE__ */ z.object({
  isError: z.boolean().optional(),
  output: z.unknown(),
  media: z.array(remoteToolMediaAttachmentSchema).max(32).optional(),
}).strict();
export type BridgeToolsCallResult = z.infer<typeof bridgeToolsCallResultSchema>;
export interface BridgeLink { connectionId: string; grant: BridgeGrant; enabled: boolean; borrowTools?: boolean }
export interface BridgeReceipt { id: string; bridgeId: string; connectionId: string; source: z.infer<typeof bridgeThreadRefSchema>; target: z.infer<typeof bridgeThreadRefSchema>; sourceSeq: number; createdAt: number; expiresAt: number; delivery: 'accepted' | 'delivered' | 'pending' | 'rejected' | 'undeliverable'; messageId?: string; targetSeq?: number; acceptedAt?: number; reason?: string }
export interface BridgeStatus { identity: z.infer<typeof connectionIdentitySchema>; inboundEnabled: boolean; inbound: BridgeGrant[]; outbound: BridgeLink[] }
export type BridgeContentRef = import('@kiki/transcript').ContentRef;
export interface BridgeReadView { transcript?: import('@kiki/transcript').TranscriptResponse; segment?: import('@kiki/transcript').ContentSegment }
export const bridgeReadViewSchema = /* @__PURE__ */ z.object({ transcript: transcriptResponseSchema.optional(), segment: contentSegmentSchema.optional() });
export const localBridgePolicySchema = /* @__PURE__ */ bridgePolicySchema.omit({ source: true, target: true, location: true }).extend({ spaceId: z.string().min(1).max(128) }).strict();
export type LocalBridgePolicy = z.infer<typeof localBridgePolicySchema>;
export const bridgeTargetInputSchema = /* @__PURE__ */ z.object({ label: z.string().min(1).max(128), endpoint: z.string().url().max(2048), target: connectionIdentitySchema }).strict();
export type BridgeTargetInput = z.infer<typeof bridgeTargetInputSchema>;
export const peerBridgeInstallSchema = /* @__PURE__ */ z.object({
  grant: bridgeGrantSchema,
  credential: z.string().min(32).max(128),
  endpoint: z.string().url().max(2048).optional(),
}).strict();
export type PeerBridgeInstall = z.infer<typeof peerBridgeInstallSchema>;
export const PEER_BRIDGE_CAPABILITY_CHUNKED_V1 = 'chunked_v1';
export const PEER_BRIDGE_CAPABILITY_GROUP_IDENTITY_V1 = 'group_identity_v1';
export const PEER_BRIDGE_CAPABILITY_GUI_FORWARD_V1 = 'gui_forward_v1';
export const peerBridgeAttachPayloadSchema = /* @__PURE__ */ z.object({
  operations: z.array(z.enum(['list', 'read', 'send', 'wait', 'create', 'tools_list', 'tools_call', 'gui_forward'])).min(1).max(8).optional(),
  capabilities: z.array(z.string().min(1).max(64)).max(32).optional(),
  directEndpoints: z.array(z.string().min(1).max(2048)).max(MAX_CONNECTION_ENDPOINTS).optional(),
  relayEndpoints: z.array(z.string().min(1).max(2048)).max(MAX_CONNECTION_ENDPOINTS).optional(),
  bootEpoch: z.string().min(1).max(128).optional(),
}).strict();
export type PeerBridgeAttachPayload = z.infer<typeof peerBridgeAttachPayloadSchema>;
export const peerBridgeResponsePayloadSchema = /* @__PURE__ */ z.object({
  status: z.number().int().min(200).max(599),
  envelope: z.object({ code: z.number().int(), msg: z.string(), data: z.unknown().optional() }).passthrough(),
}).strict();
export type PeerBridgeResponsePayload = z.infer<typeof peerBridgeResponsePayloadSchema>;
export const peerBridgeResponseChunkPayloadSchema = /* @__PURE__ */ z.object({
  seq: z.number().int().min(0),
  total: z.number().int().min(1),
  status: z.number().int().min(200).max(599).optional(),
  chunk: z.string(),
}).strict();
export type PeerBridgeResponseChunkPayload = z.infer<typeof peerBridgeResponseChunkPayloadSchema>;
