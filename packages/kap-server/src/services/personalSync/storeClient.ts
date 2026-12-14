import { randomBytes } from 'node:crypto';
import { authCanonicalString, sha256Hex, signPayload } from './crypto';

export class StoreRequestError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

export interface StoreClientOptions {
  readonly baseUrl: string;
  readonly deviceId: string;
  readonly privateKeyPem: string;
  readonly timeoutMs?: number;
}

async function parseError(response: Response): Promise<StoreRequestError> {
  let code = 'STORE_ERROR';
  let message = `store request failed with status ${response.status}`;
  try {
    const payload = await response.json() as { error?: { code?: string; message?: string } };
    if (payload.error?.code) code = payload.error.code;
    if (payload.error?.message) message = payload.error.message;
  } catch {
  }
  return new StoreRequestError(response.status, code, message);
}

export function createPersonalStoreClient(options: StoreClientOptions) {
  const baseUrl = options.baseUrl.replace(/\/+$/, '');

  const request = async <T>(method: string, path: string, body?: unknown, timeoutMs?: number, outerSignal?: AbortSignal): Promise<T> => {
    const bodyText = body === undefined ? '' : JSON.stringify(body);
    const bodyBuffer = Buffer.from(bodyText, 'utf8');
    const timestamp = new Date().toISOString();
    const nonce = randomBytes(12).toString('hex');
    const canonical = authCanonicalString({
      deviceId: options.deviceId,
      timestamp,
      nonce,
      method,
      path,
      bodySha256: sha256Hex(bodyBuffer),
    });
    const signature = signPayload(options.privateKeyPem, canonical);
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-device-id': options.deviceId,
        'x-timestamp': timestamp,
        'x-nonce': nonce,
        'x-signature': signature,
      },
      body: method === 'GET' ? undefined : bodyBuffer,
      signal: outerSignal === undefined
        ? AbortSignal.timeout(timeoutMs ?? options.timeoutMs ?? 30_000)
        : AbortSignal.any([outerSignal, AbortSignal.timeout(timeoutMs ?? options.timeoutMs ?? 30_000)]),
    });
    if (!response.ok) throw await parseError(response);
    return await response.json() as T;
  };

  const unsignedPost = async <T>(path: string, body: unknown): Promise<T> => {
    const response = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
    });
    if (!response.ok) throw await parseError(response);
    return await response.json() as T;
  };

  return {
    createVault: (vaultId: string, membership: unknown) =>
      unsignedPost<{ ok: boolean }>(`/v1/vaults/${encodeURIComponent(vaultId)}`, { membership }),
    getVault: (vaultId: string, signal?: AbortSignal) =>
      request<{ membership: Record<string, unknown> }>('GET', `/v1/vaults/${encodeURIComponent(vaultId)}`, undefined, undefined, signal),
    getMembershipChain: (vaultId: string, sinceVersion: number, signal?: AbortSignal) =>
      request<{ chain: Record<string, unknown>[] }>('GET', `/v1/vaults/${encodeURIComponent(vaultId)}/membership-chain?sinceVersion=${sinceVersion}`, undefined, undefined, signal),
    putMembership: (vaultId: string, membership: unknown) =>
      request<{ ok: boolean; version: number }>('PUT', `/v1/vaults/${encodeURIComponent(vaultId)}/membership`, { membership }),
    createInvite: (vaultId: string, inviteId: string, sasCode: string, expiresAt?: string) =>
      request<{ invite: Record<string, unknown> }>('POST', `/v1/vaults/${encodeURIComponent(vaultId)}/invites`, { inviteId, sasCode, ...(expiresAt === undefined ? {} : { expiresAt }) }),
    getInvite: (vaultId: string, inviteId: string) =>
      request<{ invite: Record<string, unknown> }>('GET', `/v1/vaults/${encodeURIComponent(vaultId)}/invites/${encodeURIComponent(inviteId)}`),
    cancelInvite: (vaultId: string, inviteId: string) =>
      request<{ ok: boolean }>('POST', `/v1/vaults/${encodeURIComponent(vaultId)}/invites/${encodeURIComponent(inviteId)}/cancel`, {}),
    submitJoinRequest: (vaultId: string, inviteId: string, device: unknown, sasCode: string) =>
      unsignedPost<{ ok: boolean }>(`/v1/vaults/${encodeURIComponent(vaultId)}/invites/${encodeURIComponent(inviteId)}/join-requests`, { device, sasCode }),
    consumeJoinRequest: (vaultId: string, deviceId: string, expectedInviteId?: string) =>
      request<{ request: Record<string, unknown>; alreadyConsumed: boolean }>(
        'POST',
        `/v1/vaults/${encodeURIComponent(vaultId)}/join-requests/${encodeURIComponent(deviceId)}/consume`,
        expectedInviteId === undefined ? {} : { expectedInviteId },
      ),
    releaseJoinRequest: (vaultId: string, deviceId: string) =>
      request<{ ok: boolean }>('POST', `/v1/vaults/${encodeURIComponent(vaultId)}/join-requests/${encodeURIComponent(deviceId)}/release`, {}),
    withdrawJoinRequest: (vaultId: string, deviceId: string) =>
      request<{ ok: boolean }>('POST', `/v1/vaults/${encodeURIComponent(vaultId)}/join-requests/${encodeURIComponent(deviceId)}/withdraw`, {}),
    listJoinRequests: (vaultId: string) =>
      request<{ requests: Record<string, unknown>[] }>('GET', `/v1/vaults/${encodeURIComponent(vaultId)}/join-requests`),
    postCommit: (vaultId: string, spaceId: string, input: { expectedHeadSeq: number; epoch: number; ciphertext: unknown }, signal?: AbortSignal) =>
      request<{ ok: boolean; seq: number }>('POST', `/v1/vaults/${encodeURIComponent(vaultId)}/spaces/${encodeURIComponent(spaceId)}/commits`, input, undefined, signal),
    getCommits: (vaultId: string, spaceId: string, sinceSeq: number, waitMs = 0, signal?: AbortSignal) =>
      request<{ commits: Record<string, unknown>[]; headSeq: number; timeout?: boolean }>(
        'GET',
        `/v1/vaults/${encodeURIComponent(vaultId)}/spaces/${encodeURIComponent(spaceId)}/commits?sinceSeq=${sinceSeq}&waitMs=${waitMs}`,
        undefined,
        waitMs + 15_000,
        signal,
      ),
    putCredential: (vaultId: string, credId: string, envelope: unknown, meta: Record<string, unknown>) =>
      request<{ ok: boolean }>('PUT', `/v1/vaults/${encodeURIComponent(vaultId)}/credentials/${encodeURIComponent(credId)}`, { envelope, meta }),
    getCredential: (vaultId: string, credId: string) =>
      request<{ credential: Record<string, unknown> }>('GET', `/v1/vaults/${encodeURIComponent(vaultId)}/credentials/${encodeURIComponent(credId)}`),
    listCredentials: (vaultId: string, signal?: AbortSignal) =>
      request<{ credentials: Record<string, unknown>[] }>('GET', `/v1/vaults/${encodeURIComponent(vaultId)}/credentials`, undefined, undefined, signal),
    postCommand: (vaultId: string, commandId: string, spaceId: string, payload: unknown, expiresAt?: string, targetDeviceIds?: string[]) =>
      request<{ ok: boolean; command: Record<string, unknown> }>('POST', `/v1/vaults/${encodeURIComponent(vaultId)}/commands`, {
        commandId,
        spaceId,
        payload,
        ...(expiresAt === undefined ? {} : { expiresAt }),
        ...(targetDeviceIds === undefined ? {} : { targetDeviceIds }),
      }),
    ackCommand: (vaultId: string, commandId: string, state: 'ack' | 'offline_not_applied', signal?: AbortSignal) =>
      request<{ ok: boolean }>('POST', `/v1/vaults/${encodeURIComponent(vaultId)}/commands/${encodeURIComponent(commandId)}/ack`, { state }, undefined, signal),
    getCommand: (vaultId: string, commandId: string) =>
      request<{ command: Record<string, unknown> }>('GET', `/v1/vaults/${encodeURIComponent(vaultId)}/commands/${encodeURIComponent(commandId)}`),
    listCommands: (vaultId: string, signal?: AbortSignal) =>
      request<{ commands: Record<string, unknown>[] }>('GET', `/v1/vaults/${encodeURIComponent(vaultId)}/commands`, undefined, undefined, signal),
    putStatus: (vaultId: string, deviceId: string, snapshot: unknown, signal?: AbortSignal) =>
      request<{ ok: boolean }>('PUT', `/v1/vaults/${encodeURIComponent(vaultId)}/status/${encodeURIComponent(deviceId)}`, { snapshot }, undefined, signal),
    listStatus: (vaultId: string) =>
      request<{ snapshots: Record<string, unknown>[] }>('GET', `/v1/vaults/${encodeURIComponent(vaultId)}/status`),
  };
}

export type PersonalStoreClient = ReturnType<typeof createPersonalStoreClient>;
