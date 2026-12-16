import { z } from 'zod';
import {
  PAIRING_CODE_ALPHABET,
  PAIRING_URI_PREFIX,
  extractRelayTargetFingerprint,
  formatPairingUri,
  isDirectConnectionHost,
  normalizePairingCode,
  normalizeRelayEndpoint,
  parsePairingUri,
} from '../pairing';
import { meshCapabilitySchema, peerTrustTierSchema } from './mesh';
import {
  CONNECTION_PROTOCOL,
  connectionIdentitySchema,
  type ConnectionIdentity,
} from '../connection-identity';

export {
  CONNECTION_PROTOCOL,
  connectionIdentitySchema,
  type ConnectionIdentity,
};

export {
  PAIRING_CODE_ALPHABET,
  PAIRING_URI_PREFIX,
  extractRelayTargetFingerprint,
  formatPairingUri,
  isDirectConnectionHost,
  normalizePairingCode,
  normalizeRelayEndpoint,
  parsePairingUri,
};

const fingerprintSchema = /* @__PURE__ */ z.string().regex(/^[a-f0-9]{64}$/);
export const MAX_CONNECTION_ENDPOINTS = 32;
const safeText = (max: number) => z.string().min(1).max(max).regex(/^[^\u0000-\u001F\u007F]+$/);
export const sshRemoteProfileSchema = /* @__PURE__ */ z.object({
  id: safeText(80).regex(/^[a-zA-Z0-9_-]+$/), label: safeText(100),
  target: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('alias'), alias: safeText(255).regex(/^[^-\s][^\s]*$/) }).strict(),
    z.object({ kind: z.literal('host'), hostname: safeText(255).regex(/^[a-zA-Z0-9.:_][a-zA-Z0-9.\-:_]*$/), username: safeText(64).regex(/^[a-zA-Z0-9_.][a-zA-Z0-9._-]*$/).optional(), port: z.number().int().min(1).max(65535).optional() }).strict(),
  ]),
  identityFile: safeText(4096).optional(), releaseChannel: z.enum(['stable', 'beta']).optional(),
  remoteHome: safeText(4096), remoteExecutable: safeText(4096).default('kiki'),
  remoteShell: z.enum(['posix', 'powershell']).default('posix'),
}).strict();
export type SshRemoteProfile = z.infer<typeof sshRemoteProfileSchema>;
export const spacePlatformSchema = /* @__PURE__ */ z.enum(['win32', 'linux', 'darwin']);
export type SpacePlatform = z.infer<typeof spacePlatformSchema>;
export const bridgeOperationSchema = /* @__PURE__ */ z.enum(['read', 'send', 'wait', 'wake', 'create', 'tools']);
export const bridgeOperationsSchema = /* @__PURE__ */ z.array(bridgeOperationSchema).min(1).max(6);
export const sshRemoteTransportSchema = /* @__PURE__ */ z.object({ kind: z.literal('ssh'), profile: sshRemoteProfileSchema }).strict();
export type SshRemoteTransport = z.infer<typeof sshRemoteTransportSchema>;
export const localSpaceTransportSchema = /* @__PURE__ */ z.object({ kind: z.literal('local_space'), localSpaceId: z.string().min(1).max(128) }).strict();
export const peerSocketTransportSchema = /* @__PURE__ */ z.object({ kind: z.literal('peer_socket'), grantId: z.string().uuid() }).strict();
export const ccpTunnelTransportSchema = /* @__PURE__ */ z.object({
  kind: z.literal('ccp_tunnel'),
  runtimeId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
  remoteTlsPort: z.number().int().min(1).max(65535),
}).strict();
export type CcpTunnelTransport = z.infer<typeof ccpTunnelTransportSchema>;
export const connectionTransportSchema = /* @__PURE__ */ z.discriminatedUnion('kind', [sshRemoteTransportSchema, localSpaceTransportSchema, peerSocketTransportSchema, ccpTunnelTransportSchema]);
export type ConnectionTransportDescriptor = z.infer<typeof connectionTransportSchema>;
export const connectionGrantSchema = /* @__PURE__ */ z.object({
  id: z.string().uuid(), source: connectionIdentitySchema, target: connectionIdentitySchema,
  purpose: z.literal('gui'), revision: z.number().int().positive(),
  status: z.enum(['invited', 'approved', 'revoked']), label: z.string().max(128),
  createdAt: z.number(), expiresAt: z.number().optional(), lastConnectedAt: z.number().optional(),
  activeLeases: z.number().int().nonnegative(),
  trustTier: peerTrustTierSchema.optional(),
  meshCapabilities: z.array(meshCapabilitySchema).optional(),
});
export type ConnectionGrant = z.infer<typeof connectionGrantSchema>;
export const inboundStatusSchema = /* @__PURE__ */ z.object({ enabled: z.boolean(), configuredEnabled: z.boolean(), unavailableReason: z.literal('dangerous_auth_bypass').optional(), identity: connectionIdentitySchema, grants: z.array(connectionGrantSchema), loopbackEndpoint: z.string().optional() });
export type InboundStatus = z.infer<typeof inboundStatusSchema>;
export const connectionInviteInputSchema = /* @__PURE__ */ z.object({ source: connectionIdentitySchema, label: z.string().max(128), expiresInMs: z.number().int().min(1000).max(3600000).optional() }).strict();
export const connectionClaimInputSchema = /* @__PURE__ */ z.object({ invitation: z.string().min(32).max(128), source: connectionIdentitySchema }).strict();
export const connectionAddInputSchema = /* @__PURE__ */ z.object({
  label: z.string().min(1).max(128), endpoint: z.string().url().max(2048),
  target: connectionIdentitySchema, ownerToken: z.string().min(1).max(4096),
  invitation: z.string().min(32).max(128), backgroundSummary: z.boolean().default(false),
}).strict();
export type ConnectionAddInput = z.infer<typeof connectionAddInputSchema>;
export const pairCodeCreateInputSchema = /* @__PURE__ */ z.object({
  label: z.string().max(128).optional(),
  expiresInMs: z.number().int().min(60_000).max(3_600_000).default(600_000),
  allowBridge: z.boolean().default(true),
  bridgeOperations: bridgeOperationsSchema.optional(),
  trustTier: peerTrustTierSchema.optional(),
  meshCapabilities: z.array(meshCapabilitySchema).optional(),
}).strict();
export type PairCodeCreateInput = z.infer<typeof pairCodeCreateInputSchema>;
export const pairCodeCreateOutputSchema = /* @__PURE__ */ z.object({
  code: z.string().regex(/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/),
  expiresAt: z.number().int().positive(),
  target: connectionIdentitySchema,
  suggestedEndpoints: z.array(z.string()),
  relayEndpoints: z.array(z.string().min(1).max(2048)).max(MAX_CONNECTION_ENDPOINTS).optional(),
  loopbackEndpoint: z.string().optional(),
  tlsFingerprint: fingerprintSchema.optional(),
  bridgeOperations: bridgeOperationsSchema.optional(),
  trustTier: peerTrustTierSchema.optional(),
  meshCapabilities: z.array(meshCapabilitySchema).optional(),
}).strict();
export type PairCodeCreateOutput = z.infer<typeof pairCodeCreateOutputSchema>;
export const connectionPairInputSchema = /* @__PURE__ */ z.object({
  endpoint: z.string().min(1).max(2048),
  endpoints: z.array(z.string().min(1).max(2048)).max(MAX_CONNECTION_ENDPOINTS).optional(),
  relayEndpoints: z.array(z.string().min(1).max(2048)).max(MAX_CONNECTION_ENDPOINTS).optional(),
  code: z.string().min(8).max(16).optional(),
  label: z.string().max(128).optional(),
  backgroundSummary: z.boolean().optional(),
  includeGui: z.boolean().optional(),
  requestBridge: z.boolean().optional(),
  bridgeOperations: bridgeOperationsSchema.optional(),
  borrowTools: z.boolean().optional(),
  fingerprint: fingerprintSchema.optional(),
  trusted: z.boolean().optional(),
}).strict().refine(
  (value) => value.code !== undefined || value.endpoint.startsWith('ccp:') || parsePairingUri(value.endpoint) !== undefined,
  { message: 'code is required unless pairing with a kiki:// URI or ccp:<runtimeId>' },
).transform((value) => ({
  ...value,
  backgroundSummary: value.includeGui === false ? false : (value.backgroundSummary ?? true),
}));
export type ConnectionPairInput = z.infer<typeof connectionPairInputSchema>;
export type ConnectionPairRequest = z.input<typeof connectionPairInputSchema>;
export const pairClaimInputSchema = /* @__PURE__ */ z.object({
  code: z.string().min(8).max(16),
  source: connectionIdentitySchema,
  sourceLabel: z.string().min(1).max(128),
  requestBridge: z.boolean().optional(),
  bridgeOperations: bridgeOperationsSchema.optional(),
  sourceWorkspaces: z.array(z.string().min(1).max(512)).optional(),
  x25519Recipient: z.string().regex(/^age1[a-z0-9]+$/).optional(),
  includeTrustMetadata: z.boolean().optional(),
}).strict();
export type PairClaimInput = z.infer<typeof pairClaimInputSchema>;

export const connectionTrustUpdateInputSchema = /* @__PURE__ */ z.object({
  trustTier: peerTrustTierSchema,
  meshCapabilities: z.array(meshCapabilitySchema).optional(),
}).strict();
export type ConnectionTrustUpdateInput = z.infer<typeof connectionTrustUpdateInputSchema>;
export const sshConnectionConnectInputSchema = /* @__PURE__ */ z.object({
  profile: sshRemoteProfileSchema,
  label: z.string().max(128).optional(),
  backgroundSummary: z.boolean().default(true),
  bridgeOperations: bridgeOperationsSchema.optional(),
  borrowTools: z.boolean().optional(),
}).strict();
export type SshConnectionConnectInput = z.infer<typeof sshConnectionConnectInputSchema>;
export const connectionProvisionInputSchema = /* @__PURE__ */ z.object({ source: connectionIdentitySchema, target: connectionIdentitySchema, label: z.string().min(1).max(128), enableInbound: z.boolean() }).strict();
export const connectionProvisionResultSchema = /* @__PURE__ */ z.object({ ownerToken: z.string().min(1).max(4096), grant: z.string().min(32).max(128), grantId: z.string().uuid(), revision: z.number().int().positive(), target: connectionIdentitySchema }).strict();
export const sshConnectionRegisterInputSchema = /* @__PURE__ */ z.discriminatedUnion('purpose', [
  z.object({
    purpose: z.literal('gui'),
    planId: z.string().uuid(),
    label: z.string().min(1).max(128),
    enableInbound: z.boolean(),
    backgroundSummary: z.boolean().default(false),
    requestBridge: z.boolean().optional(),
    bridgeOperations: bridgeOperationsSchema.optional(),
    borrowTools: z.boolean().optional(),
  }).strict(),
  z.object({ purpose: z.literal('bridge'), planId: z.string().uuid(), label: z.string().min(1).max(128) }).strict(),
]);
export type SshConnectionRegisterInput = z.infer<typeof sshConnectionRegisterInputSchema>;
export const activeTransportSchema = /* @__PURE__ */ z.enum([
  'lan',
  'tailscale',
  'https',
  'p2p_ice',
  'relay',
  'relay_transit',
  'peer_socket',
  'ssh',
  'ccp_tunnel',
]);
export type ActiveTransport = z.infer<typeof activeTransportSchema>;
export const connectionPathCarrierSchema = activeTransportSchema;
export type ConnectionPathCarrier = z.infer<typeof connectionPathCarrierSchema>;
export const connectionPathSnapshotSchema = /* @__PURE__ */ z.object({
  revision: z.number().int().nonnegative(),
  carrier: connectionPathCarrierSchema,
  pinVerified: z.boolean(),
  hops: z.array(z.string().min(1).max(256)).max(16),
  localCandidate: z.string().max(256).optional(),
  remoteCandidate: z.string().max(256).optional(),
  rttMs: z.number().int().nonnegative().optional(),
  rttMeasuredAt: z.number().int().nonnegative().optional(),
  bytesSent: z.number().int().nonnegative().optional(),
  bytesReceived: z.number().int().nonnegative().optional(),
  drainingCarrier: z.string().max(64).optional(),
}).strict();
export type ConnectionPathSnapshot = z.infer<typeof connectionPathSnapshotSchema>;
export const connectionPolicyPatchInputSchema = /* @__PURE__ */ z.object({
  forceRelay: z.boolean(),
}).strict();
export type ConnectionPolicyPatchInput = z.infer<typeof connectionPolicyPatchInputSchema>;
export const p2pSignalInputSchema = /* @__PURE__ */ z.object({
  attemptId: z.string().min(8).max(128).regex(/^[A-Za-z0-9_-]+$/),
  generation: z.number().int().positive().max(1_000_000),
  kind: z.enum(['offer', 'answer', 'candidates', 'close']),
  sdp: z.string().max(12_288).optional(),
  candidates: z.array(z.string().max(512)).max(64).optional(),
  stunUrls: z.array(z.string().max(256)).max(8).optional(),
  allowLoopback: z.boolean().optional(),
}).strict();
export type P2pSignalInput = z.infer<typeof p2pSignalInputSchema>;
export const p2pSignalResponseSchema = /* @__PURE__ */ z.object({
  attemptId: z.string().min(8).max(128),
  generation: z.number().int().positive(),
  accepted: z.boolean(),
  sdp: z.string().max(12_288).optional(),
  candidates: z.array(z.string().max(512)).max(64).optional(),
  gatheringComplete: z.boolean().optional(),
  closed: z.boolean().optional(),
}).strict();
export type P2pSignalResponse = z.infer<typeof p2pSignalResponseSchema>;
export const spaceSummarySchema = /* @__PURE__ */ z.object({
  online: z.literal(true),
  busy_sessions: z.number().int().nonnegative(),
  needs_you_sessions: z.number().int().nonnegative(),
  revision: z.string(),
  as_of: z.number(),
  platform: spacePlatformSchema.optional(),
  arch: z.string().min(1).max(32).optional(),
  hostname: z.string().min(1).max(128).optional(),
  workspace_count: z.number().int().nonnegative().optional(),
  borrowable_tool_count: z.number().int().nonnegative().optional(),
  directEndpoints: z.array(z.string().min(1).max(2048)).max(MAX_CONNECTION_ENDPOINTS).optional(),
  relayEndpoints: z.array(z.string().min(1).max(2048)).max(MAX_CONNECTION_ENDPOINTS).optional(),
  bootEpoch: z.string().min(1).max(128).optional(),
});
export type SpaceSummary = z.infer<typeof spaceSummarySchema>;
export const remoteConnectionSchema = /* @__PURE__ */ z.object({
  id: z.string().uuid(), label: z.string(), endpoint: z.string(),
  endpoints: z.array(z.string().min(1).max(2048)).max(MAX_CONNECTION_ENDPOINTS).optional(),
  relayEndpoints: z.array(z.string().min(1).max(2048)).max(MAX_CONNECTION_ENDPOINTS).optional(),
  target: connectionIdentitySchema,
  credentialRef: z.string(), enabled: z.boolean(), backgroundSummary: z.boolean(),
  purposes: z.array(z.enum(['gui', 'bridge'])), transport: connectionTransportSchema.optional(),
  state: z.enum(['online', 'degraded', 'reconnecting', 'offline', 'authentication_required', 'identity_changed', 'disabled']),
  pinnedFingerprint: fingerprintSchema.optional(), fingerprintToVerify: fingerprintSchema.optional(),
  lastError: z.string().optional(), lastConnectedAt: z.number().optional(), activeLeases: z.number().int().nonnegative(),
  rttMs: z.number().int().nonnegative().optional(),
  activeTransport: activeTransportSchema.optional(),
  activeEndpoint: z.string().min(1).max(2048).optional(),
  reversePeerGrantId: z.string().uuid().optional(),
  failureSinceAt: z.number().optional(),
  nextRetryAt: z.number().optional(),
  retryAttempt: z.number().int().nonnegative().optional(),
  summary: z.object({ value: spaceSummarySchema, lastSeen: z.number(), stale: z.boolean() }).optional(),
  trustTier: peerTrustTierSchema.optional(),
  localTrusted: z.boolean().optional(),
  meshCapabilities: z.array(meshCapabilitySchema).optional(),
  x25519Recipient: z.string().regex(/^age1[a-z0-9]+$/).optional(),
  forceRelay: z.boolean().optional(),
  pathSnapshot: connectionPathSnapshotSchema.optional(),
});
export type RemoteConnection = z.infer<typeof remoteConnectionSchema>;
export const connectionBrokerInputSchema = /* @__PURE__ */ z.object({ operation: z.string().min(1).max(128), params: z.record(z.string(), z.string()).optional(), query: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])).optional(), headers: z.object({ ifNoneMatch: z.string().max(1024).regex(/^[^\r\n]*$/).optional(), range: z.string().max(128).regex(/^bytes=\d*-\d*$/).optional() }).strict().optional(), body: z.unknown().optional() }).strict();
export type ConnectionBrokerInput = z.infer<typeof connectionBrokerInputSchema>;
export const connectionHandshakeSchema = /* @__PURE__ */ z.object({
  identity: connectionIdentitySchema,
  targetLabel: z.string().max(128).optional(),
  serverId: z.string(),
  inboundEnabled: z.boolean(),
  tlsFingerprint: fingerprintSchema.optional(),
  platform: spacePlatformSchema.optional(),
  capabilities: z.array(z.string().min(1).max(64)).max(64).optional(),
  x25519Recipient: z.string().regex(/^age1[a-z0-9]+$/).optional(),
  directEndpoints: z.array(z.string().min(1).max(2048)).max(MAX_CONNECTION_ENDPOINTS).optional(),
  relayEndpoints: z.array(z.string().min(1).max(2048)).max(MAX_CONNECTION_ENDPOINTS).optional(),
  bootEpoch: z.string().min(1).max(128).optional(),
});
export type ConnectionHandshake = z.infer<typeof connectionHandshakeSchema>;
