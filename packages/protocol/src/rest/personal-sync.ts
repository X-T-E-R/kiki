import { z } from 'zod';

export const PERSONAL_SYNC_SCHEMA_VERSION = 1;

export const personalSyncAvailabilityModeSchema = /* @__PURE__ */ z.enum(['default_on', 'on_demand', 'device_only']);
export type PersonalSyncAvailabilityMode = z.infer<typeof personalSyncAvailabilityModeSchema>;

export const personalSyncConflictKindSchema = /* @__PURE__ */ z.enum(['modify_modify', 'delete_modify', 'initial_divergence']);
export type PersonalSyncConflictKind = z.infer<typeof personalSyncConflictKindSchema>;

export const personalSyncDeviceIdSchema = /* @__PURE__ */ z.string().regex(/^[a-f0-9]{16,64}$/);
export const personalSyncVaultIdSchema = /* @__PURE__ */ z.string().regex(/^[a-f0-9]{16,64}$/);
export const personalSyncSpaceIdSchema = /* @__PURE__ */ z.string().min(1).max(128).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);

export const personalSyncDeviceSchema = /* @__PURE__ */ z.object({
  deviceId: personalSyncDeviceIdSchema,
  authPubKeyPem: z.string().min(1),
  x25519Recipient: z.string().regex(/^age1[a-z0-9]+$/),
  label: z.string().max(128).optional(),
  platform: z.string().max(32).optional(),
  joinedAt: z.string(),
}).loose();
export type PersonalSyncDevice = z.infer<typeof personalSyncDeviceSchema>;

export const personalSyncMembershipSchema = /* @__PURE__ */ z.object({
  format: z.literal('kiki.personal-sync-membership.v1'),
  vaultId: personalSyncVaultIdSchema,
  version: z.number().int().min(1),
  keyEpoch: z.number().int().min(1),
  activeDevices: z.array(personalSyncDeviceSchema),
  revokedDeviceIds: z.array(personalSyncDeviceIdSchema),
  spaceKeys: z.record(z.string(), z.object({
    epoch: z.number().int().min(1),
    wrappedKeys: z.array(z.object({
      epoch: z.number().int().min(1),
      ciphertextBase64: z.string().min(1),
    })),
  }).loose()),
  signerDeviceId: personalSyncDeviceIdSchema,
  signatureBase64: z.string().min(1),
  updatedAt: z.string(),
}).loose();
export type PersonalSyncMembership = z.infer<typeof personalSyncMembershipSchema>;

export const personalSyncConflictSchema = /* @__PURE__ */ z.object({
  unitId: z.string().min(1),
  kind: personalSyncConflictKindSchema,
  path: z.string().max(512).optional(),
  domain: z.string().max(64).optional(),
  localSummary: z.string().max(512).optional(),
  remoteSummary: z.string().max(512).optional(),
  localPreview: z.string().max(4096).optional(),
  remotePreview: z.string().max(4096).optional(),
  remoteRevision: z.string().max(128).optional(),
  localWasPresent: z.boolean().optional(),
  detectedAt: z.string(),
  state: z.enum(['open', 'resolved']),
  resolution: z.enum(['keep_local', 'take_remote', 'restored']).optional(),
}).loose();
export type PersonalSyncConflict = z.infer<typeof personalSyncConflictSchema>;

export const personalSyncExternalAssetSchema = /* @__PURE__ */ z.object({
  assetId: z.string().min(1).max(256),
  unitId: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  sizeBytes: z.number().int().min(0),
  sourceHint: z.string().max(1024).optional(),
  platforms: z.array(z.enum(['win32', 'darwin', 'linux'])).optional(),
  availableOnDevice: z.boolean(),
  reason: z.string().max(256).optional(),
}).loose();
export type PersonalSyncExternalAsset = z.infer<typeof personalSyncExternalAssetSchema>;

export const personalSyncSpaceStatusSchema = /* @__PURE__ */ z.object({
  spaceId: personalSyncSpaceIdSchema,
  joined: z.boolean(),
  paused: z.boolean(),
  savedLocally: z.boolean(),
  pendingUploadCount: z.number().int().min(0),
  uploadedSeq: z.number().int().min(0),
  appliedSeq: z.number().int().min(0),
  remoteHeadSeq: z.number().int().min(0),
  lastSyncedAt: z.string().optional(),
  lastError: z.string().max(512).optional(),
  needsNewSession: z.boolean(),
  localExceptionCount: z.number().int().min(0),
  localExceptions: z.array(z.object({
    unitId: z.string().min(1),
    kind: z.enum(['pinned', 'disabled', 'model_override']),
    path: z.string().max(512).optional(),
    at: z.string().optional(),
  }).loose()).optional(),
  onDemandCatalog: z.array(z.object({
    unitId: z.string().min(1),
    path: z.string().max(512),
    domain: z.string().max(64),
    enabled: z.boolean(),
  }).loose()).optional(),
  unresolvedConflicts: z.array(personalSyncConflictSchema),
  missingDependencies: z.array(z.string().max(512)),
  externalAssets: z.array(personalSyncExternalAssetSchema),
  localInvalid: z.array(z.object({ path: z.string(), reason: z.string().max(512) }).loose()),
  includePortableMemories: z.boolean(),
  onDemandCatalogCount: z.number().int().min(0),
}).loose();
export type PersonalSyncSpaceStatus = z.infer<typeof personalSyncSpaceStatusSchema>;

export const personalSyncDeviceSpaceStatusSchema = /* @__PURE__ */ z.object({
  appliedSeq: z.number().int().min(0).optional(),
  remoteHeadSeq: z.number().int().min(0).optional(),
  pendingApplyCount: z.number().int().min(0).optional(),
  lastSyncedAt: z.string().optional(),
  conflicts: z.number().int().min(0).optional(),
  lastError: z.string().max(512).optional(),
}).loose();

export const personalSyncDeviceStatusSchema = /* @__PURE__ */ z.object({
  deviceId: personalSyncDeviceIdSchema,
  label: z.string().max(128).optional(),
  platform: z.string().max(32).optional(),
  self: z.boolean(),
  lastSyncedAt: z.string().optional(),
  online: z.boolean(),
  state: z.enum(['active', 'paused', 'revoked', 'left']),
  spaces: z.record(z.string(), personalSyncDeviceSpaceStatusSchema).optional(),
}).loose();
export type PersonalSyncDeviceStatus = z.infer<typeof personalSyncDeviceStatusSchema>;

export const personalSyncJoinPhaseSchema = /* @__PURE__ */ z.enum(['uninitialized', 'awaiting_approval', 'awaiting_confirm', 'joined']);
export type PersonalSyncJoinPhase = z.infer<typeof personalSyncJoinPhaseSchema>;

export const personalSyncStatusSchema = /* @__PURE__ */ z.object({
  vaultId: personalSyncVaultIdSchema.optional(),
  storeUrl: z.string().optional(),
  deviceId: personalSyncDeviceIdSchema.optional(),
  initialized: z.boolean(),
  joinPhase: personalSyncJoinPhaseSchema.optional(),
  pendingSasCode: z.string().max(16).optional(),
  confirmedSpaces: z.array(personalSyncSpaceIdSchema).optional(),
  running: z.boolean(),
  devices: z.array(personalSyncDeviceStatusSchema),
  spaces: z.array(personalSyncSpaceStatusSchema),
  credentialShares: z.array(z.object({
    credentialId: z.string(),
    authorizedDeviceIds: z.array(personalSyncDeviceIdSchema),
    scopeFingerprint: z.string(),
    currentScopeFingerprint: z.string().optional(),
    granterDeviceId: personalSyncDeviceIdSchema.optional(),
    grantVersion: z.number().int().min(1).optional(),
    revision: z.string().optional(),
  }).loose()),
}).loose();
export type PersonalSyncStatus = z.infer<typeof personalSyncStatusSchema>;

export const personalSyncInitRequestSchema = /* @__PURE__ */ z.object({
  storeUrl: z.string().url().max(1024),
  spaceIds: z.array(personalSyncSpaceIdSchema).min(1).max(64),
  vaultId: personalSyncVaultIdSchema.optional(),
  deviceLabel: z.string().max(128).optional(),
}).strict();
export type PersonalSyncInitRequest = z.infer<typeof personalSyncInitRequestSchema>;

export const personalSyncInviteSchema = /* @__PURE__ */ z.object({
  inviteId: z.string().min(1).max(64),
  vaultId: personalSyncVaultIdSchema,
  sasCode: z.string().min(4).max(16),
  joinUri: z.string().max(2048),
  expiresAt: z.string(),
  createdAt: z.string(),
  status: z.enum(['pending', 'used', 'cancelled', 'expired']),
}).loose();
export type PersonalSyncInvite = z.infer<typeof personalSyncInviteSchema>;

export const personalSyncJoinPreviewSchema = /* @__PURE__ */ z.object({
  toReceive: z.array(z.object({ unitId: z.string(), path: z.string(), domain: z.string() }).loose()),
  toKeepLocal: z.array(z.object({ unitId: z.string(), path: z.string(), domain: z.string() }).loose()),
  conflicts: z.array(personalSyncConflictSchema),
  spaceIds: z.array(personalSyncSpaceIdSchema),
}).loose();
export type PersonalSyncJoinPreview = z.infer<typeof personalSyncJoinPreviewSchema>;

export const personalSyncJoinRequestSchema = /* @__PURE__ */ z.object({
  joinUri: z.string().max(2048),
  deviceLabel: z.string().max(128).optional(),
}).strict();
export type PersonalSyncJoinRequest = z.infer<typeof personalSyncJoinRequestSchema>;

export const personalSyncResolveConflictRequestSchema = /* @__PURE__ */ z.object({
  spaceId: personalSyncSpaceIdSchema,
  unitId: z.string().min(1),
  resolution: z.enum(['keep_local', 'take_remote', 'restore_version']),
  expectedRemoteRevision: z.string().max(128).optional(),
}).strict();

export const personalSyncAvailabilityRequestSchema = /* @__PURE__ */ z.object({
  spaceId: personalSyncSpaceIdSchema,
  unitId: z.string().min(1),
  mode: personalSyncAvailabilityModeSchema,
}).strict();

export const personalSyncLocalExceptionRequestSchema = /* @__PURE__ */ z.object({
  spaceId: personalSyncSpaceIdSchema,
  unitId: z.string().min(1),
}).strict();

export const personalSyncBatchToggleRequestSchema = /* @__PURE__ */ z.object({
  spaceId: personalSyncSpaceIdSchema,
  ops: z.array(z.object({
    unitId: z.string().min(1),
    action: z.enum(['enable', 'disable']),
  }).strict()).min(1).max(128),
  ttlMs: z.number().int().min(1000).max(86400000).optional(),
  targetDeviceIds: z.array(personalSyncDeviceIdSchema).min(1).max(64).optional(),
}).strict();

export const personalSyncBatchToggleResultSchema = /* @__PURE__ */ z.object({
  commandId: z.string(),
  results: z.array(z.object({
    deviceId: personalSyncDeviceIdSchema,
    state: z.enum(['ack', 'pending', 'offline_not_applied']),
  }).loose()),
}).loose();

export const personalSyncCredentialGrantRequestSchema = /* @__PURE__ */ z.object({
  credentialId: z.string().min(1).max(128),
  authorizedDeviceIds: z.array(personalSyncDeviceIdSchema).min(1).max(64),
  scopeFingerprint: z.string().max(128).optional(),
}).strict();

export const personalSyncCredentialRevokeRequestSchema = /* @__PURE__ */ z.object({
  credentialId: z.string().min(1).max(128),
  deviceId: personalSyncDeviceIdSchema,
}).strict();

export const personalSyncCredentialShareStatusSchema = /* @__PURE__ */ z.object({
  credentialId: z.string(),
  authorizedDeviceIds: z.array(personalSyncDeviceIdSchema),
  scopeFingerprint: z.string(),
  currentScopeFingerprint: z.string().optional(),
  granterDeviceId: personalSyncDeviceIdSchema.optional(),
  grantVersion: z.number().int().min(1).optional(),
  revision: z.string().optional(),
  updatedAt: z.string().optional(),
}).loose();
export type PersonalSyncCredentialShareStatus = z.infer<typeof personalSyncCredentialShareStatusSchema>;

export const personalSyncMemoryLaneRequestSchema = /* @__PURE__ */ z.object({
  spaceId: personalSyncSpaceIdSchema,
  enabled: z.boolean(),
  projectId: z.string().max(256).optional(),
}).strict();

export const personalSyncSupplementSchema = /* @__PURE__ */ z.object({
  name: z.string().min(1).max(256).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/),
  content: z.string().max(262144),
}).strict();

export const personalSyncOkSchema = /* @__PURE__ */ z.object({ ok: z.boolean() }).loose();

export const personalSyncStoreServeOptionsSchema = /* @__PURE__ */ z.object({
  host: z.string().max(256),
  port: z.number().int().min(0).max(65535),
  dataDir: z.string().min(1),
}).strict();
