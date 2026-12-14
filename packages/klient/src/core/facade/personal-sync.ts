import type {
  PersonalSyncConflict,
  PersonalSyncCredentialShareStatus,
  PersonalSyncInvite,
  PersonalSyncJoinPreview,
  PersonalSyncSpaceStatus,
  PersonalSyncStatus,
} from '@kiki/protocol';

export interface PersonalSyncFacade {
  status(): Promise<PersonalSyncStatus>;
  devices(): Promise<{ devices: unknown[]; snapshots: unknown[] }>;
  init(input: { storeUrl: string; spaceIds: string[]; vaultId?: string; deviceLabel?: string }): Promise<{ vaultId: string; deviceId: string }>;
  createInvite(): Promise<PersonalSyncInvite>;
  listJoinRequests(): Promise<{ requests: unknown[] }>;
  cancelInvite(inviteId: string): Promise<{ ok: boolean }>;
  join(input: { joinUri: string; deviceLabel?: string }): Promise<{ deviceId: string; vaultId: string; sasConfirmCode?: string }>;
  joinStatus(): Promise<{ approved: boolean }>;
  joinPreview(): Promise<PersonalSyncJoinPreview>;
  joinConfirm(): Promise<{ spaceIds: string[] }>;
  approve(input: { deviceId: string; expectedSasCode?: string; expectedInviteId?: string; spaces?: string[] }): Promise<{ approved: string[]; sasConfirmCode?: string }>;
  removeDevice(deviceId: string): Promise<{ ok: boolean }>;
  syncNow(spaceId?: string): Promise<{ ok: boolean }>;
  pause(spaceId: string): Promise<{ ok: boolean }>;
  resume(spaceId: string): Promise<{ ok: boolean }>;
  leave(spaceId?: string): Promise<{ ok: boolean }>;
  spaceStatus(spaceId: string): Promise<PersonalSyncSpaceStatus>;
  conflicts(spaceId: string): Promise<{ conflicts: PersonalSyncConflict[] }>;
  resolveConflict(input: { spaceId: string; unitId: string; resolution: 'keep_local' | 'take_remote' | 'restore_version'; expectedRemoteRevision?: string }): Promise<{ ok: boolean }>;
  setAvailability(input: { spaceId: string; unitId: string; mode: 'default_on' | 'on_demand' | 'device_only' }): Promise<{ ok: boolean }>;
  enableOnDemand(input: { spaceId: string; unitId: string }): Promise<{ ok: boolean }>;
  setException(input: { spaceId: string; unitId: string; action: 'pin' | 'unpin' | 'disable' | 'enable' | 'model_override' | 'restore_follow'; value?: Record<string, unknown> }): Promise<{ ok: boolean }>;
  batchToggle(input: { spaceId: string; ops: { unitId: string; action: 'enable' | 'disable' }[]; ttlMs?: number; targetDeviceIds?: string[] }): Promise<{ commandId: string; targetDeviceIds?: string[] }>;
  commandStatus(commandId: string): Promise<Record<string, unknown>>;
  grantCredential(input: { credentialId: string; authorizedDeviceIds: string[]; scopeFingerprint?: string }): Promise<{ ok: boolean }>;
  rotateCredential(credentialId: string): Promise<{ ok: boolean }>;
  revokeCredential(input: { credentialId: string; deviceId: string }): Promise<{ ok: boolean }>;
  listCredentialShares(): Promise<{ shares: PersonalSyncCredentialShareStatus[] }>;
  listSupplements(spaceId: string): Promise<{ supplements: { name: string; content: string }[] }>;
  putSupplement(spaceId: string, name: string, content: string): Promise<{ ok: boolean }>;
  deleteSupplement(spaceId: string, name: string): Promise<{ ok: boolean }>;
  setMemoryLane(input: { spaceId: string; enabled: boolean; projectId?: string }): Promise<{ ok: boolean }>;
}
