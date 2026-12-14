import type { PersonalSyncFacade } from '../../core/facade/personal-sync.js';
import type { HttpRestTransport } from './rest.js';

export function createPersonalSyncFacade(transport: HttpRestTransport): PersonalSyncFacade {
  const id = encodeURIComponent;
  const post = <T>(path: string, body: unknown) => transport.json<T>(`/personal-sync/${path}`, { method: 'POST', body });
  return {
    status: () => transport.json('/personal-sync/status'),
    devices: () => transport.json('/personal-sync/devices'),
    init: (input) => post('init', input),
    createInvite: () => post('invites', {}),
    listJoinRequests: () => transport.json('/personal-sync/invites/requests'),
    cancelInvite: (inviteId) => post('invites/cancel', { inviteId }),
    join: (input) => post('join', input),
    joinStatus: () => post('join/status', {}),
    joinPreview: () => post('join/preview', {}),
    joinConfirm: () => post('join/confirm', {}),
    approve: (input) => post('approve', input ?? {}),
    removeDevice: (deviceId) => post('devices/remove', { deviceId }),
    syncNow: (spaceId) => post('syncNow', spaceId === undefined ? {} : { spaceId }),
    pause: (spaceId) => post('pause', { spaceId }),
    resume: (spaceId) => post('resume', { spaceId }),
    leave: (spaceId) => post('leave', spaceId === undefined ? {} : { spaceId }),
    spaceStatus: (spaceId) => transport.json(`/personal-sync/spaces/${id(spaceId)}/status`),
    conflicts: (spaceId) => transport.json(`/personal-sync/spaces/${id(spaceId)}/conflicts`),
    resolveConflict: (input) => post('conflicts/resolve', input),
    setAvailability: (input) => post('availability', input),
    enableOnDemand: (input) => post('on-demand/enable', input),
    setException: (input) => post('exceptions', input),
    batchToggle: (input) => post('batch-toggle', input),
    commandStatus: (commandId) => transport.json(`/personal-sync/commands/${id(commandId)}`),
    grantCredential: (input) => post('credentials/grant', input),
    rotateCredential: (credentialId) => post('credentials/rotate', { credentialId }),
    revokeCredential: (input) => post('credentials/revoke', input),
    listCredentialShares: () => transport.json('/personal-sync/credentials'),
    listSupplements: (spaceId) => transport.json(`/personal-sync/spaces/${id(spaceId)}/supplements`),
    putSupplement: (spaceId, name, content) => transport.json(`/personal-sync/spaces/${id(spaceId)}/supplements/${id(name)}`, { method: 'PUT', body: { name, content } }),
    deleteSupplement: (spaceId, name) => transport.json(`/personal-sync/spaces/${id(spaceId)}/supplements/${id(name)}`, { method: 'DELETE' }),
    setMemoryLane: (input) => post('memory-lane', input),
  };
}
